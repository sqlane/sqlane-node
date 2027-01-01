// The run of a claimed job in this process: its handler, its timeout, then the write of its result (complete, retry,
// fail, wait for a rate limit, or release) and its event. See docs/design.md › Leases and stalls, Rate limits.
import { setTimeout as sleep } from 'node:timers/promises';
import { getBackoffMs } from './backoff.js';
import { splitConcurrencyKey } from './concurrency_keys.js';
import { parseDuration } from './duration.js';
import { STALLED_ERROR, toErrorJson } from './error_json.js';
import {
    ConfigError,
    FatalJobError,
    InvalidResultError,
    JobTimeoutError,
    MissingPayloadError,
    RateLimitedError,
    RetryJobError,
} from './errors.js';
import { isForwardedReply } from './forwarded_reply.js';
import { createForwardReply } from './forward_reply.js';
import { nowUs, pauseRate } from './local_rates.js';
import { serializePayload } from './payload.js';
import { parseRateKey, rateKeyOf } from './rate_limit_shape.js';
import { jobScheduleOf } from './schedule_ids.js';

/** @typedef {import('./store/store.js').ClaimedJob} ClaimedJob */
/** @typedef {import('./registry.js').HandlerEntry} HandlerEntry */

/** The completed jobs of one write */
const MAX_COMPLETE_BATCH = 100;

/**
 * @typedef {object} RunningJob
 * @property {string} key
 * @property {ClaimedJob} claimed
 * @property {HandlerEntry} entry
 * @property {AbortController} controller
 * @property {Promise<void>} done Resolves when the result is written (or given up).
 * @property {boolean} settled The handler settled.
 * @property {boolean} released Released or abandoned on close: the result is not written.
 * @property {boolean} timedOut
 * @property {boolean} leaseLost
 * @property {boolean} completionConfirmed The completion batch changed every owned row.
 * @property {number} leaseEndsAt
 * @property {number} startedAt
 * @property {string | null} progressJson The latest progress that the handler set, as JSON. Null: none.
 * @property {string | null} replyLane The lane of the address that the run holds; null: none (or it forwarded it).
 * @property {import('./forward_reply.js').ForwardCall | null} forward The latest forwardReply() call; null: none.
 * @property {unknown} payload The payload of the run, for a backoff function. Undefined: not read yet.
 */

/**
 * How the handler ended.
 * @typedef {object} HandlerOutcome
 * @property {unknown} error Null: it succeeded.
 * @property {unknown} value What it returned: undefined after an error.
 */

/**
 * The write of a completion, for its job.
 * @typedef {object} Completion
 * @property {boolean} confirmed The batch changed every owned row.
 * @property {import('./reply_payload.js').ReplyWriteResult | null} replyResult Null: no reply.
 */

/**
 * @typedef {object} JobRuns
 * @property {(job: RunningJob, payload: { found: boolean, payload: unknown }) => Promise<void>} runJob Runs the
 *     handler, then writes the result, retried while the lease is renewed. Nothing for a job released or with its lease
 *     lost. Counts the result in `counts`, and emits its event.
 */

/**
 * Waits for the promise, at most `ms`. The timer ends with the wait: it keeps no process alive after it.
 * @param {Promise<unknown>} promise
 * @param {number} ms
 * @param {{ ref?: boolean }} [options] `ref: false`: the timer alone does not keep the process alive.
 * @returns {Promise<void>}
 */
export async function waitAtMost(promise, ms, { ref = true } = {}) {
    /** @type {NodeJS.Timeout | undefined} */
    let timer;

    try {
        // A plain timer, cleared: an aborted sleep would build an error at each wait
        await Promise.race([promise, new Promise((resolve) => {
            timer = setTimeout(resolve, Math.max(ms, 0));

            if (!ref) {
                timer.unref();
            }
        })]);
    } finally {
        clearTimeout(timer);
    }
}

/**
 * What setProgress() of a run does with a value.
 * @typedef {object} ProgressSink
 * @property {number} maxBytes The largest value, in UTF-8 bytes of its JSON.
 * @property {(job: RunningJob) => void} set The run has a new value: to write.
 * @property {(job: RunningJob, error: unknown) => void} dropped A value that is not JSON, or too large: dropped.
 */

/**
 * The job of a run, as its handler and its backoff function see it.
 * @param {ClaimedJob} claimed
 * @returns {import('./types.js').JobInfo}
 */
function jobInfoOf(claimed) {
    return {
        id: claimed.id,
        lane: claimed.lane,
        attempt: claimed.attempts + 1,
        maxAttempts: claimed.maxAttempts,
        enqueuedAt: claimed.enqueuedAt,
        globalConcurrencyLimits: claimed.limits.map(({ key: stored, max }) => {
            const { limit, key } = splitConcurrencyKey(stored);

            return { limit, key, max };
        }),
        schedule: jobScheduleOf(claimed.id),
        runAt: claimed.runAt,
        startedAt: claimed.startedAt,
        fairGroup: claimed.fairGroup,
    };
}

/**
 * The context of a run, but its payload.
 * @param {RunningJob} job
 * @param {ProgressSink} progress
 * @param {import('./types.js').HandlerContext['forwardReply']} forwardReply Of the run (forward_reply.js).
 * @returns {import('./types.js').HandlerContext}
 */
export function contextOf(job, progress, forwardReply) {
    return {
        payload: undefined,
        job: jobInfoOf(job.claimed),
        signal: job.controller.signal,
        setProgress(value) {
            // After the run's end, or once the signal has aborted (timeout, close, lease lost): ignored
            if (job.settled || job.controller.signal.aborted) {
                return;
            }

            try {
                job.progressJson = serializePayload(value, progress.maxBytes, 'setProgress()', 'the progress');
            } catch (error) {
                // Never throws: the value is dropped
                progress.dropped(job, error);

                return;
            }

            progress.set(job);
        },
        forwardReply,
    };
}

/**
 * @param {object} params
 * @param {import('./store/store.js').Store} params.store
 * @param {import('./defaults.js').ResolvedDefaults} params.defaults
 * @param {import('./types.js').Logger | undefined} params.logger
 * @param {(event: import('./internal_types.js').EmittedEvent) => void} params.emit
 * @param {(operation: import('./types.js').ErrorOperation, error: unknown) => void} params.reportError
 * @param {(lane: string) => void} params.onReplyAdded A reply job of the lane was added: its commit is to come.
 * @param {(lane: string) => void} params.onForwarded The next job of a forward, of the lane, committed.
 * @param {number} params.maxPayloadBytes Of the instance: the largest result of a run that holds an address.
 * @param {number} params.maxProgressBytes Of the instance: the largest progress value.
 * @param {import('./progress.js').ProgressWriter} params.progressWriter
 * @param {{ completed: number, retried: number, failed: number }} params.counts The results, counted for drain().
 * @param {{ leaseMs: number, maxFinalizingMs: number, timeoutGraceMs?: number }} params.timings
 * @param {() => import('./runner.js').RunnerState} params.state
 * @param {import('./failure_lanes.js').FailureLanes} params.failureLanes
 * @param {(key: string, delayMs: number) => void} params.armRateWake The timer of a rate key with a job blocked on it.
 * @param {(entry: HandlerEntry, now?: number) => void} params.wakeAfterRates Its local rate limits that admit no start
 *     at `now` (µs; default: now): a wake of their lanes when one may start.
 * @param {import('./hint_channel.js').HintChannel} params.hintChannel
 * @param {() => void} [params.onEndsDeferred] Ends of jobs of scheduled times were stored for the sweep: their
 *     schedule's row was held (store/schedule_ends.js).
 * @returns {JobRuns}
 */
export function createJobRuns({
    store,
    defaults,
    logger,
    emit,
    reportError,
    onReplyAdded,
    onForwarded,
    maxPayloadBytes,
    maxProgressBytes,
    progressWriter,
    counts,
    timings: t,
    state,
    failureLanes,
    armRateWake,
    wakeAfterRates,
    hintChannel,
    onEndsDeferred = () => {},
}) {
    /** @type {{ job: import('./store/store.js').FinishedJob, written: PromiseWithResolvers<Completion> }[]} */
    let toComplete = [];
    /** @type {ProgressSink} */
    const progress = {
        maxBytes: maxProgressBytes,
        set: progressWriter.set,
        dropped: (job, error) => warn('progress_value', error, 'dropped a progress value', {
            jobId: job.claimed.id, lane: job.claimed.lane,
        }),
    };
    let completing = false;
    /** @type {import('./forward_reply.js').ForwardDeps} */
    const forwards = {
        store,
        defaults,
        maxPayloadBytes,
        maxFinalizingMs: t.maxFinalizingMs,
        onCommitted: onForwarded,
        onRefused: (job, { replyLane, error }) => reportReply({
            jobId: job.claimed.id, lane: job.claimed.lane, attempt: job.claimed.attempts + 1,
            fairGroup: job.claimed.fairGroup,
        }, { added: false, replyLane, error }),
    };

    /**
     * Completes the job in the next write. One write at a time: the jobs that finish during a write go together in the
     * next one, in one transaction. The first write waits for the jobs that finish in the same turn of the event loop
     * (the jobs of one claim, with short handlers): one commit for them, and their slots free together for one claim.
     * @param {import('./store/store.js').FinishedJob} job
     * @returns {Promise<Completion>} Rejects with the error of its write.
     */
    function completeJob(job) {
        /** @type {PromiseWithResolvers<Completion>} */
        const written = Promise.withResolvers();

        toComplete.push({ job, written });

        if (!completing) {
            completing = true;
            setImmediate(() => void writeCompletions());
        }

        return written.promise;
    }

    async function writeCompletions() {
        while (toComplete.length) {
            const batch = toComplete.slice(0, MAX_COMPLETE_BATCH);

            toComplete = toComplete.slice(MAX_COMPLETE_BATCH);

            try {
                // In the order of the ids: the row locks of two writes come in one order
                // oxlint-disable-next-line no-await-in-loop -- one write at a time
                const { changed, replies, deferredEnds } = await store.completeJobs(
                    batch.map(entry => entry.job).toSorted((a, b) => (a.id < b.id ? -1 : 1)),
                );

                if (deferredEnds) {
                    onEndsDeferred();
                }

                for (const { job, written } of batch) {
                    // The count cannot identify stale entries in a partial batch: keep all their wakes.
                    written.resolve({ confirmed: changed === batch.length, replyResult: replies.get(job.id) ?? null });
                }
            } catch (error) {
                for (const { written } of batch) {
                    written.reject(error);
                }
            }
        }

        completing = false;
    }

    /**
     * A warning, and an `error` event: the job still ends.
     * @param {import('./types.js').ErrorOperation} operation
     * @param {unknown} error
     * @param {string} message
     * @param {Record<string, unknown>} fields
     */
    function warn(operation, error, message, fields) {
        logger?.warn({ err: error, operation, ...fields }, `sqlane: ${message}`);
        emit({ type: 'error', operation, error });
    }

    /**
     * The JSON of the error of an attempt: the `details` of a FatalJobError that are not JSON, or too large, are
     * dropped, with a warning and an `error` event (operation `error_details`).
     * @param {RunningJob} job
     * @param {unknown} error
     * @returns {import('./error_json.js').ErrorJson}
     */
    function errorJsonOf(job, error) {
        return toErrorJson(error, {
            onDroppedDetails: dropped => warn('error_details', dropped, 'dropped the details of a FatalJobError', {
                jobId: job.claimed.id, lane: job.claimed.lane,
            }),
        });
    }

    /**
     * Runs a write of the result until it succeeds; on errors, it retries with a backoff while the lease is renewed,
     * until `maxFinalizingMs` from `since`.
     * @param {RunningJob} job
     * @param {() => Promise<unknown>} write
     * @param {number} since When the run's end began (the handler's end): the wait for a forward shares its budget.
     * @returns {Promise<void>}
     */
    async function writeResult(job, write, since) {
        for (let attempt = 0; ; attempt++) {
            try {
                // oxlint-disable-next-line no-await-in-loop -- a retry waits for the previous try
                await write();

                return;
            } catch (error) {
                reportError('write_result', error);

                if (Date.now() - since >= t.maxFinalizingMs || job.released || state() === 'closed') {
                    // The lease ends, and the stall recovery takes the job.
                    return;
                }

                // oxlint-disable-next-line no-await-in-loop -- a retry waits for the previous try
                await sleep(Math.min(100 * (2 ** attempt), 2000));
            }
        }
    }

    /**
     * The reply of a run that completes: none when it holds no address (its value is not looked at); else its result,
     * or an InvalidResultError for a value that is not JSON, larger than `maxPayloadBytes`, or a ForwardedReply that
     * this run did not make by a move of its address.
     * @param {RunningJob} job
     * @param {unknown} value The handler's return value.
     * @returns {{ reply: import('./reply_payload.js').CompletionReply | null, invalid?: unknown }} invalid: the error
     *     of an invalid result, for the warning once the database adds its reply.
     */
    function completionReplyOf(job, value) {
        if (job.replyLane === null) {
            return { reply: null };
        }

        const heldLane = job.replyLane;
        /** @type {unknown} */
        let invalid;

        if (isForwardedReply(value)) {
            // Its own forward moved the address (replyLane null): this one is of another run
            invalid = new InvalidResultError('The handler: its result is a ForwardedReply of another run');
        } else {
            try {
                return {
                    reply: {
                        heldLane,
                        outcome: {
                            outcome: 'result',
                            resultJson: value === undefined
                                ? undefined
                                : serializePayload(value, maxPayloadBytes, 'The handler', 'its result'),
                        },
                    },
                };
            } catch (error) {
                invalid = error;
            }
        }

        const message = invalid instanceof Error ? invalid.message : String(invalid);

        return {
            reply: {
                heldLane,
                outcome: { outcome: 'error', error: { name: 'InvalidResultError', message, code: 'INVALID_RESULT' } },
            },
            invalid,
        };
    }

    /**
     * Waits for a pending forwardReply() call of the run, at most `maxFinalizingMs` from `since` (the budget of the
     * end's write too): whether the run still holds an address is known once it settles. A call that rejected fails an
     * attempt whose handler succeeded.
     * @param {RunningJob} job
     * @param {HandlerOutcome} outcome
     * @param {number} since The handler's end.
     * @returns {Promise<HandlerOutcome | null>} Null: the call did not settle in time, the run no longer owns its job,
     *     or the runner closed meanwhile: no end is written, and the stall recovery takes the job.
     */
    async function afterForward(job, outcome, since) {
        const call = job.forward;

        if (call === null) {
            return outcome;
        }

        if (call.state === 'pending') {
            // Unref'd: the run's lease timer keeps the process alive while it matters
            await waitAtMost(call.settled, since + t.maxFinalizingMs - Date.now(), { ref: false });

            if (call.state === 'pending') {
                // As a write of the result that fails until maxFinalizingMs: the lease ends
                reportError('write_result', new Error(`sqlane: the forwardReply() of job "${job.claimed.id}" did not `
                    + `settle within ${t.maxFinalizingMs} ms`));

                return null;
            }

            if (job.released || job.leaseLost || state() === 'closed') {
                return null;
            }
        }

        return call.state === 'rejected' && outcome.error === null ? { error: call.error, value: undefined } : outcome;
    }

    /**
     * @param {RunningJob} job
     * @param {HandlerOutcome} outcome
     * @returns {Promise<void>}
     */
    async function finalize(job, outcome) {
        // One budget of maxFinalizingMs for the wait for a forward and the end's write
        const since = Date.now();
        const settled = await afterForward(job, outcome, since);

        if (settled === null) {
            return;
        }

        const { error, value } = settled;
        const { claimed } = job;
        const base = {
            jobId: claimed.id, lane: claimed.lane, attempt: claimed.attempts + 1, fairGroup: claimed.fairGroup,
        };
        const durationMs = Date.now() - job.startedAt;

        if (error === null && !job.timedOut) {
            const { reply, invalid } = completionReplyOf(job, value);
            const finished = reply === null ? claimed : { ...claimed, reply };

            await writeResult(job, async () => {
                const { confirmed, replyResult } = await completeJob(finished);

                job.completionConfirmed = confirmed;

                // The database locked the address: the job completed with the InvalidResultError as its lastError
                if (replyResult !== null && reply?.outcome.outcome === 'error') {
                    logger?.warn(
                        { err: invalid, jobId: claimed.id, lane: claimed.lane, replyLane: replyResult.replyLane },
                        'sqlane: the handler returned an invalid result; the job completes, its reply is an '
                        + 'InvalidResultError',
                    );
                }

                reportReply(base, replyResult);
            }, since);
            counts.completed++;
            emit({ type: 'completed', ...base, durationMs });

            return;
        }

        if (error instanceof RateLimitedError && await waitForRate(job, error, durationMs, since)) {
            return;
        }

        const fatal = error instanceof FatalJobError || error instanceof MissingPayloadError;
        const attemptsLeft = claimed.attempts + 1 < claimed.maxAttempts;

        if (!fatal && attemptsLeft) {
            const delayMs = retryDelayMs(job, error);

            await writeResult(job, () => store.retryJob(claimed, { delayMs, error: errorJsonOf(job, error) }), since);
            counts.retried++;
            emit({ type: 'retried', ...base, durationMs, delayMs, error });

            return;
        }

        await failForGood(job, { error, errorJson: errorJsonOf(job, error), attemptUsed: true, durationMs, since });
    }

    /**
     * The job fails for good, with its failure job: by the definition of its lane in this process; and with its reply,
     * when the run holds an address.
     * @param {RunningJob} job
     * @param {{ error: unknown, errorJson: import('./error_json.js').ErrorJson, attemptUsed: boolean,
     *     durationMs: number, since: number }} params since: when the run's end began, for writeResult.
     * @returns {Promise<void>}
     */
    async function failForGood(job, { error, errorJson, attemptUsed, durationMs, since }) {
        const { claimed } = job;
        const base = {
            jobId: claimed.id, lane: claimed.lane, attempt: claimed.attempts + 1, fairGroup: claimed.fairGroup,
        };

        logger?.error({ err: error, jobId: claimed.id, lane: claimed.lane }, 'sqlane: job failed');

        /** @type {number | null} The streak of its schedule, from the write that committed */
        let failedJobsInARow = null;

        await writeResult(job, async () => {
            const { failureResult, replyResult, failedJobsInARow: streak, endDeferred } = await store.failJob(claimed, {
                error: errorJson,
                failureJob: failureLanes.builderOf(job.entry.definition),
                attemptUsed,
                reply: job.replyLane === null ? null : { error: errorJson },
            });

            failedJobsInARow = streak ?? null;

            if (endDeferred) {
                onEndsDeferred();
            }

            failureLanes.report({
                id: claimed.id, lane: claimed.lane, attempt: base.attempt, fairGroup: claimed.fairGroup,
                definition: job.entry.definition,
            }, failureResult);
            reportReply(base, replyResult);
        }, since);
        counts.failed++;
        emit({ type: 'failed', ...base, durationMs, error, failedJobsInARow });
    }

    /**
     * An added reply job wakes its lane here and in the other processes; one that the database refused is a warning,
     * an `error` event (operation `reply_job`) and a `reply_not_added` event.
     * @param {{ jobId: string, lane: string, attempt: number, fairGroup: string | null }} base
     * @param {import('./reply_payload.js').ReplyWriteResult | null} result
     */
    function reportReply(base, result) {
        if (result === null) {
            return;
        }

        if (result.added) {
            onReplyAdded(result.replyLane);

            return;
        }

        warn('reply_job', result.error, 'the reply job was not added', {
            jobId: base.jobId, lane: base.lane, replyLane: result.replyLane,
        });
        emit({ type: 'reply_not_added', ...base, replyLane: result.replyLane, error: result.error });
    }

    /**
     * @param {RunningJob} job
     * @param {unknown} error Of a failed attempt that is retried.
     * @returns {number} The delay of a RetryJobError, or the `retryAfter` of a RateLimitedError on no rate limit of
     *     the job; else the backoff.
     */
    function retryDelayMs(job, error) {
        // A valid wait of the handler: the backoff is not computed (a function is not called)
        const ownMs = error instanceof RetryJobError ? parseDuration(error.delay) : null;
        const rateMs = error instanceof RateLimitedError ? parseDuration(error.retryAfter) : null;

        if ((ownMs ?? rateMs) !== null) {
            return /** @type {number} */ (ownMs ?? rateMs);
        }

        const backoff = job.entry.definition.backoff ?? defaults.backoff;
        const attempt = job.claimed.attempts + 1;

        return typeof backoff === 'function' ? backoffFunctionMs(job, backoff, error) : getBackoffMs(backoff, attempt);
    }

    /**
     * The wait that a backoff function returns, rounded to the millisecond; when it throws or returns no duration, the
     * default backoff, with a warning and an `error` event (operation `backoff`).
     * @param {RunningJob} job
     * @param {import('./types.js').BackoffFunction} backoff
     * @param {unknown} error
     * @returns {number}
     */
    function backoffFunctionMs(job, backoff, error) {
        const { claimed } = job;
        /** @type {unknown} */
        let failure;

        try {
            /** @type {unknown} */
            const wait = backoff(Object.freeze({ payload: job.payload, job: jobInfoOf(claimed), error }));
            const ms = parseDuration(typeof wait === 'number' ? Math.round(wait) : wait);

            if (ms !== null) {
                return ms;
            }

            // Not awaited: a rejection of it is no unhandled rejection
            void ignoreRejection(wait);

            const where = job.entry.definition.backoff === undefined
                ? 'createSqlane: "defaults.backoff"'
                : `defineLane("${claimed.lane}")`;

            failure = new ConfigError(`${where}: the backoff function returned ${describeReturn(wait)} for job "${claimed.id
            }", not a duration ('5s', '4m30s', or milliseconds)`);
        } catch (error_) {
            failure = error_;
        }

        warn('backoff', failure, 'the backoff function failed; the job retries after the default backoff', {
            jobId: claimed.id, lane: claimed.lane,
        });

        return getBackoffMs(defaults.fallbackBackoff, claimed.attempts + 1);
    }

    /**
     * A RateLimitedError on rate limits of the job (`limit`, or all of them without it), without an attempt used: a
     * global key gets its next start at `retryAfter` from now at the earliest, and the job is blocked on it, its slots
     * freed; a local limit pauses in this process until then, and a job without a global key to wait on is pending
     * again at once, for any process.
     * @param {RunningJob} job
     * @param {RateLimitedError} error
     * @param {number} durationMs
     * @param {number} since When the run's end began, for writeResult.
     * @returns {Promise<boolean>} False: `limit` is not a rate limit of the job, or it has none.
     */
    async function waitForRate(job, error, durationMs, since) {
        const { claimed, entry } = job;
        const key = error.limit === undefined ? null : rateKeyOf(error.limit);
        const globalLimits = claimed.rateLimits.filter(limit => key === null || limit.key === key);
        const localRates = entry.rates.filter(rate => key === null || rate.settings.key === key);

        if (!globalLimits.length && !localRates.length) {
            return false;
        }

        // Checked by the constructor
        const retryAfterMs = parseDuration(error.retryAfter) ?? 0;
        const now = nowUs();
        let waitMs = retryAfterMs;

        for (const rate of localRates) {
            pauseRate(rate, now, retryAfterMs * 1000);
        }

        wakeAfterRates(entry);

        if (globalLimits.length) {
            await writeResult(job, async () => {
                const result = await store.rateLimited(claimed, {
                    limits: globalLimits,
                    retryAfterMs,
                    error: toErrorJson(error),
                });

                if (result.changed) {
                    // Blocked on its first key: the timer of this process unblocks it
                    armRateWake(globalLimits[0].key, result.delayMs);
                    waitMs = Math.max(waitMs, result.delayMs);
                }
            }, since);
        } else {
            await writeResult(job, () => store.releaseJob(claimed, { delayMs: 0, lingerMs: 0 }), since);
            // The other processes may run it now
            hintChannel.publish(claimed.lane);
        }

        emit({
            type: 'rate_limited',
            jobId: claimed.id,
            lane: claimed.lane,
            attempt: claimed.attempts + 1,
            fairGroup: claimed.fairGroup,
            ...(globalLimits.length
                ? { ...parseRateKey(globalLimits[0].key), scope: 'global' }
                : { limit: localRates[0].limit.name, key: null, scope: 'local' }),
            retryAt: new Date(Date.now() + waitMs),
            durationMs,
            error,
        });

        return true;
    }

    /** @type {JobRuns['runJob']} */
    async function runJob(job, payload) {
        const { claimed, entry } = job;
        /** @type {unknown} */
        let error = null;

        if (claimed.stalls > claimed.maxStalls) {
            // Its last stall was past its max: it fails without a run, and without an attempt used, as fatal
            job.settled = true;
            await failForGood(job, {
                error: STALLED_ERROR,
                errorJson: STALLED_ERROR,
                attemptUsed: false,
                durationMs: 0,
                since: Date.now(),
            });

            return;
        }

        /** @type {unknown} */
        let value;

        if (!payload.found) {
            // A job commits with its payload (an enqueue runs in a transaction): a hand edit. It fails at once.
            error = new MissingPayloadError(`The payload of job "${claimed.id}" is missing`);
        } else if (claimed.limits.length && entry.timeoutMs === null) {
            error = new FatalJobError(
                'A job with global concurrency limits needs a timeout: set one in the definition or "defaults"',
            );
        } else {
            job.payload = payload.payload;
            ({ error, value } = await runHandler(job, payload.payload));
        }

        job.settled = true;
        // Its last value is not written: the end hides it anyway
        progressWriter.drop(job);

        if (job.released || job.leaseLost) {
            return;
        }

        await finalize(job, { error, value });
    }

    /**
     * @param {RunningJob} job
     * @param {unknown} payload
     * @returns {Promise<HandlerOutcome>}
     */
    async function runHandler(job, payload) {
        const { entry } = job;
        /** @type {Promise<HandlerOutcome>} */
        const handlerDone = (async () => {
            try {
                const context = contextOf(job, progress, createForwardReply(job, forwards));

                return { error: null, value: await entry.handler({ ...context, payload }) };
            } catch (error) {
                return { error: error ?? new Error('The handler threw no error object'), value: undefined };
            }
        })();

        if (entry.timeoutMs === null) {
            return handlerDone;
        }

        /** @type {NodeJS.Timeout | undefined} */
        let timer;
        /** @type {Promise<'timeout'>} */
        const timedOut = new Promise((resolve) => {
            timer = setTimeout(() => resolve('timeout'), entry.timeoutMs ?? 0);
        });
        const first = await Promise.race([handlerDone, timedOut]);

        clearTimeout(timer);

        if (first !== 'timeout') {
            return first;
        }

        const timeoutError = new JobTimeoutError(`The job timed out after ${entry.timeoutMs} ms`);

        job.timedOut = true;
        job.controller.abort(timeoutError);
        emit({
            type: 'timed_out',
            jobId: job.claimed.id,
            lane: job.claimed.lane,
            attempt: job.claimed.attempts + 1,
            fairGroup: job.claimed.fairGroup,
            durationMs: Date.now() - job.startedAt,
        });

        try {
            await store.markTimedOut(job.claimed);
        } catch (error) {
            reportError('mark_timed_out', error);
        }

        // The job keeps its keys and its slot until the handler settles, at most one more lease (4 minutes at least)
        await waitAtMost(handlerDone, t.timeoutGraceMs ?? t.leaseMs, { ref: false });

        return { error: timeoutError, value: undefined };
    }

    return { runJob };
}

/**
 * Settles a value that may be a promise, and ignores its rejection.
 * @param {unknown} value
 * @returns {Promise<void>}
 */
async function ignoreRejection(value) {
    try {
        await value;
    } catch {
        // Reported already: the function returned no duration
    }
}

/**
 * A returned value in a message.
 * @param {unknown} value
 * @returns {string}
 */
function describeReturn(value) {
    if (typeof value === 'number' || value === undefined || typeof value === 'function') {
        return String(value);
    }

    if (typeof (/** @type {any} */ (value)?.then) === 'function') {
        return 'a promise (a backoff function is synchronous)';
    }

    try {
        return JSON.stringify(value) ?? String(value);
    } catch {
        return String(value);
    }
}
