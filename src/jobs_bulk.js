// The bulk methods of sqlane.jobs: retry, rerun, cancel and remove. The checks of their arguments, then one
// transaction (atomic) or one per batch: read the candidates without a lock, decide the ignored ids, lock the rest by
// primary key in id order with their status checked again, write guarded by the status; a cancel or a remove adds the
// replies of the waiting jobs that hold an address. After the commit: the events, the wakes and the unblocks. The SQL
// is in store/job_writes.js.
import { IgnoredJobsError, InvalidParamsError, JobCancelledError, JobRemovedError } from './errors.js';
import { toErrorJson } from './error_json.js';
import { isPossibleJobId, laneFilterOf, shown, statusesOf } from './jobs_api.js';
import {
    cancelJobs,
    lockJobs,
    notifyLanes,
    readBatch,
    readByFilter,
    readByIds,
    removeJobs,
    retryJobs,
} from './store/job_writes.js';
import { isRateKey } from './rate_keys.js';
import { withSchemaError } from './schema_error.js';
import { isQuickRetryError } from './transient_error.js';
import { checkObject, checkWriteMode, isPlainObject } from './validate.js';

/** @typedef {import('./types.js').JobStatus} JobStatus */
/** @typedef {import('./types.js').BulkIgnoredJob} BulkIgnoredJob */
/** @typedef {import('./types.js').BulkResult} BulkResult */
/** @typedef {import('./types.js').Executor} Executor */
/** @typedef {'retry' | 'rerun' | 'cancel' | 'remove'} Operation */

/** @type {Record<Operation, readonly JobStatus[]>} The statuses that each operation changes, and its default */
export const ACCEPTED = {
    retry: ['failed'],
    rerun: ['completed'],
    cancel: ['pending', 'blocked'],
    remove: ['pending', 'blocked', 'completed', 'failed'],
};
const MAX_IDS = 1000;
/** The fields of `matching`: at the top level, a filter that throws */
const FILTER_FIELDS = new Set(['lane', 'replyLane', 'status']);
/** The jobs of a batch */
const BATCH_SIZE = 1000;
/** The retries of an owned transaction after a deadlock, a serialization failure or a 1020, as the sweep's */
const MAX_TRANSIENT_RETRIES = 3;
/** The `last_error` of a cancelled job, and the error of its reply: no stack, the same for every job */
const CANCEL_ERROR = noStack(toErrorJson(new JobCancelledError('Cancelled by jobs.cancel()')));
/** The `last_error` of a waiting job of a removed schedule */
const REMOVE_SCHEDULE_ERROR = noStack(toErrorJson(new JobCancelledError('Cancelled by schedules.remove()')));
/** The error of the reply of a removed job */
const REMOVE_ERROR = noStack(toErrorJson(new JobRemovedError('Removed by jobs.remove()')));

/**
 * @param {import('./error_json.js').ErrorJson} error
 * @returns {import('./error_json.js').ErrorJson} Its name, message and code.
 */
function noStack({ name, message, code }) {
    return { name, message, code };
}

/**
 * @param {Operation} operation
 * @returns {boolean} Whether it runs the jobs again: only those with a payload, and their lanes wake after the commit.
 */
function runsAgain(operation) {
    return operation === 'retry' || operation === 'rerun';
}

/**
 * Runs func in a transaction of sqlane's own, again after a deadlock, a serialization failure or a 1020.
 * @template T
 * @param {(func: (executor: Executor) => Promise<T>) => Promise<T>} transaction
 * @param {(executor: Executor) => Promise<T>} func
 * @returns {Promise<T>}
 */
async function owned(transaction, func) {
    for (let retries = 0; ; retries++) {
        try {
            // oxlint-disable-next-line no-await-in-loop -- one try after the other
            return await transaction(func);
        } catch (error) {
            if (!isQuickRetryError(error) || retries >= MAX_TRANSIENT_RETRIES) {
                throw error;
            }
        }
    }
}

/**
 * The arguments of a call, checked.
 * @typedef {object} BulkCall
 * @property {string[] | null} ids The distinct ids, in the order of their first appearance. Null: a filter.
 * @property {import('./store/job_writes.js').Filter | null} filter
 * @property {'atomic' | 'batches'} mode
 * @property {'report' | 'throw'} ifIgnored `'throw'`: an ignored id rejects the call, which changes nothing.
 * @property {boolean} includeAffectedJobIds
 * @property {'reset' | 'one_more'} budget
 * @property {unknown} connection
 * @property {import('./error_json.js').ErrorJson} [error] Of a cancel: the `last_error` of the jobs.
 */

/**
 * @param {Operation} operation
 * @param {unknown} params `{ connection, jobIds | matching, ... }`, or `{ mode: 'batches', matching, ... }`.
 * @param {number} [extra] The count of the arguments after the params: a positional (selector, options) call.
 * @returns {BulkCall}
 * @throws {InvalidParamsError}
 */
export function checkBulk(operation, params, extra = 0) {
    const where = `jobs.${operation}`;
    const scope = { where, ErrorClass: InvalidParamsError };

    if (extra > 0) {
        throw new InvalidParamsError(`${where}: takes one object, { connection, jobIds } or { connection, matching }, `
            + 'not (selector, options)');
    }

    const names = ['connection', 'mode', 'jobIds', 'matching', 'ifIgnored', 'includeAffectedJobIds',
        ...(operation === 'retry' ? ['budget'] : [])];

    if (isPlainObject(params)) {
        const filterFields = Object.keys(params).filter(key => FILTER_FIELDS.has(key));

        // A filter at the top level
        if (filterFields.length) {
            throw new InvalidParamsError(`${where}: move ${filterFields.map(key => `"${key}"`).join(', ')} into `
                + `"matching": { connection, matching: { ${filterFields.join(', ')} } }`);
        }
    }

    const {
        connection,
        mode: givenMode,
        jobIds,
        matching,
        ifIgnored,
        includeAffectedJobIds = false,
        budget = 'reset',
    } = checkObject(params, names, 'params', scope);

    if ((jobIds === undefined) === (matching === undefined)) {
        throw new InvalidParamsError(`${where}: takes "jobIds" or "matching": one of them`);
    }

    if (givenMode === 'batches' && jobIds !== undefined) {
        throw new InvalidParamsError(`${where}: mode 'batches' takes "matching", not "jobIds"`);
    }

    const mode = checkWriteMode({ connection, mode: givenMode }, scope);

    if (budget !== 'reset' && budget !== 'one_more') {
        throw new InvalidParamsError(`${where}: "budget" must be 'reset' or 'one_more', got ${shown(budget)}`);
    }

    if (ifIgnored !== undefined && ifIgnored !== 'report' && ifIgnored !== 'throw') {
        throw new InvalidParamsError(`${where}: "ifIgnored" must be 'report' or 'throw', got ${shown(ifIgnored)}`);
    }

    if (typeof includeAffectedJobIds !== 'boolean') {
        throw new InvalidParamsError(`${where}: "includeAffectedJobIds" must be a boolean, got ${
            shown(includeAffectedJobIds)}`);
    }

    const ids = jobIds === undefined ? null : idsOf(jobIds, where);
    const filter = matching === undefined ? null : filterOf(operation, matching, where);

    if (ifIgnored !== undefined && filter) {
        throw new InvalidParamsError(`${where}: "ifIgnored" is for "jobIds": "matching" reports no ignored job`);
    }

    return { ids, filter, mode, ifIgnored: ifIgnored ?? 'report', includeAffectedJobIds, budget, connection };
}

/**
 * @param {unknown} jobIds
 * @param {string} where
 * @returns {string[]} Distinct, in the order of their first appearance.
 */
function idsOf(jobIds, where) {
    if (!Array.isArray(jobIds)) {
        throw new InvalidParamsError(`${where}: "jobIds" must be an array of strings`);
    }

    // A loop, not Array#some: it skips the holes of a sparse array
    for (const id of jobIds) {
        if (typeof id !== 'string') {
            throw new InvalidParamsError(`${where}: "jobIds" must be an array of strings`);
        }
    }

    const ids = [...new Set(/** @type {string[]} */ (jobIds))];

    if (!ids.length || ids.length > MAX_IDS) {
        throw new InvalidParamsError(`${where}: "jobIds" must have 1 to ${MAX_IDS} distinct ids, got ${ids.length}`);
    }

    return ids;
}

/**
 * @param {Operation} operation
 * @param {unknown} matching `lane`, `replyLane`: a lane, or its definition; at least one of them. `status`.
 * @param {string} where
 * @returns {import('./store/job_writes.js').Filter}
 */
function filterOf(operation, matching, where) {
    if (!isPlainObject(matching)) {
        throw new InvalidParamsError(`${where}: "matching" must be an object`);
    }

    const { lane: givenLane, replyLane: givenReply, status } = checkObject(
        matching,
        ['lane', 'replyLane', 'status'],
        'fields of "matching"',
        { where, ErrorClass: InvalidParamsError },
    );

    if (givenLane === undefined && givenReply === undefined) {
        throw new InvalidParamsError(`${where}: "matching" needs "lane" or "replyLane"`);
    }

    const { lane, replyLane } = laneFilterOf(givenLane, givenReply, where);

    const accepted = ACCEPTED[operation];
    const statuses = statusesOf(status, where) ?? accepted;
    const others = statuses.filter(item => !accepted.includes(item));

    if (others.length) {
        throw new InvalidParamsError(`${where}: "status" takes ${accepted.join(', ')}; it does not change ${
            others.join(', ')} jobs`);
    }

    return { lane, replyLane, statuses };
}

/**
 * A reply that the database refused, for its events.
 * @typedef {object} RefusedReply
 * @property {string} jobId
 * @property {string} lane
 * @property {number} attempt As on `cancelled`: the attempt that the job would have run next.
 * @property {string | null} fairGroup
 * @property {string} replyLane
 * @property {unknown} error
 */

/**
 * What a transaction changed, for the result and for the work after its commit.
 * @typedef {object} Outcome
 * @property {number} count
 * @property {string[]} ids The changed ids.
 * @property {BulkIgnoredJob[]} ignored
 * @property {{ id: string, lane: string, attempts: number }[]} cancelled
 * @property {string[]} lanes The lanes of the retried or rerun jobs, and of the reply jobs added.
 * @property {string[]} keys The concurrency keys of the pending jobs cancelled or removed.
 * @property {RefusedReply[]} refused
 */

/**
 * @typedef {object} BulkDeps
 * @property {import('./store/store.js').Store} store
 * @property {import('./types.js').Adapter<any>} adapter
 * @property {string} tablePrefix
 * @property {(lane: string, committed: boolean) => void} wakeFor
 * @property {(keys: string[]) => Promise<void>} unblockKeys Never rejects.
 * @property {(event: import('./internal_types.js').EmittedEvent) => void} emit
 * @property {(operation: import('./types.js').ErrorOperation, error: unknown) => void} reportError
 * @property {import('./types.js').Logger | undefined} logger
 * @property {string | null} notifyChannel
 */

/**
 * The cancel of the waiting jobs of removed schedules (`schedules.remove` with `cancelWaitingJobs`), as `jobs.cancel`
 * does it, in the transaction of the remove; then the events, wakes and unblocks of its commit.
 * @typedef {object} WaitingCancel
 * @property {(executor: Executor, jobIds: readonly string[]) => Promise<Outcome>} cancelWaiting Locks the jobs that
 *     are pending or blocked, by primary key, and cancels them.
 * @property {(outcome: Outcome) => void} afterOwnedCommit
 * @property {(connection: unknown, outcome: Outcome) => void} afterCallerCall
 */

/**
 * @param {BulkDeps} deps
 * @returns {((operation: Operation, params: unknown, extra: number) => Promise<BulkResult>) & WaitingCancel}
 */
export function createBulk({
    adapter,
    tablePrefix: p,
    wakeFor,
    unblockKeys,
    emit,
    reportError,
    logger,
    notifyChannel,
}) {
    const { dialect } = adapter;
    const family = dialect === 'postgres' ? 'postgres' : 'mysql';

    /**
     * Steps 1 and 2: the candidates, and the ignored ids. No lock.
     * @param {Executor} executor
     * @param {Operation} operation
     * @param {BulkCall} call
     * @returns {Promise<{ candidates: string[], ignored: BulkIgnoredJob[] }>}
     */
    async function readCandidates(executor, operation, call) {
        const accepted = ACCEPTED[operation];

        if (!call.ids) {
            const rows = await readByFilter(
                { executor, family, dialect, p },
                /** @type {NonNullable<BulkCall['filter']>} */ (call.filter),
            );

            // A filter reports nothing: a retry or a rerun skips the jobs without a payload
            return {
                candidates: rows.filter(row => !runsAgain(operation) || row.found).map(row => row.id),
                ignored: [],
            };
        }

        const possible = call.ids.filter(isPossibleJobId);
        const rows = possible.length ? await readByIds({ executor, family, dialect, p }, possible) : [];
        const byId = new Map(rows.map(row => [row.id, row]));
        /** @type {string[]} */
        const candidates = [];
        /** @type {BulkIgnoredJob[]} */
        const ignored = [];

        for (const jobId of call.ids) {
            const row = byId.get(jobId);

            if (!row) {
                ignored.push({ jobId, reason: 'not_found' });
            } else if (!accepted.includes(row.status)) {
                ignored.push({ jobId, reason: 'status', status: row.status });
            } else if (runsAgain(operation) && !row.found) {
                ignored.push({ jobId, reason: 'no_payload', status: row.status });
            } else {
                candidates.push(jobId);
            }
        }

        return { candidates, ignored };
    }

    /**
     * The write of an operation on the locked jobs, guarded by the status.
     * @param {Executor} executor
     * @param {Operation} operation
     * @param {BulkCall} call
     * @param {import('./store/job_writes.js').LockedJob[]} jobs
     * @returns {Promise<import('./store/job_writes.js').Written & {
     *     replies?: Map<string, import('./reply_payload.js').ReplyWriteResult> }>}
     */
    function write(executor, operation, call, jobs) {
        // Those that the lock found: a filter is on the shown status (shown_status.js)
        const statuses = [...new Set(jobs.map(job => job.status))];
        const ids = jobs.map(job => job.id);

        if (operation === 'retry') {
            return retryJobs({ executor, family, dialect, p }, { ids, from: 'failed', budget: call.budget });
        }

        if (operation === 'rerun') {
            return retryJobs({ executor, family, dialect, p }, { ids, from: 'completed', budget: 'reset' });
        }

        if (operation === 'cancel') {
            return cancelJobs({ executor, family, dialect, p }, { jobs, statuses, error: call.error ?? CANCEL_ERROR });
        }

        return removeJobs({ executor, family, dialect, p }, { jobs, statuses, error: REMOVE_ERROR });
    }

    /**
     * Steps 3 to 5 on the candidates: lock, write, collect.
     * @param {Executor} executor
     * @param {{ operation: Operation, call: BulkCall, candidates: string[], ignored: BulkIgnoredJob[] }} step
     *     `ignored`: the ids ignored at the read; the result adds the candidates that changed meanwhile (ids only),
     *     all in the order of the ids.
     * @returns {Promise<Outcome>}
     */
    async function apply(executor, { operation, call, candidates, ignored: early }) {
        // The statuses of the filter, else of the operation: checked again under the lock and in the write
        const statuses = statusesOfCall(operation, call);
        // Byte order: the ids are printable ASCII, compared as the columns are (ascii_bin, COLLATE "C")
        const sorted = candidates.toSorted();
        const locked = sorted.length
            ? await lockJobs({ executor, family, dialect, p }, { ids: sorted, statuses })
            : [];
        const lockedIds = new Set(locked.map(job => job.id));
        const usable = locked.filter(job => !runsAgain(operation) || job.found);
        /** @type {BulkIgnoredJob[]} */
        let ignored = early;

        if (call.ids) {
            const changed = candidates.filter(id => !lockedIds.has(id));
            const reread = changed.length ? await readByIds({ executor, family, dialect, p }, changed) : [];
            const byId = new Map(reread.map(row => [row.id, row]));
            /** @type {Map<string, BulkIgnoredJob>} */
            const reasons = new Map(early.map(entry => [entry.jobId, entry]));

            for (const jobId of changed) {
                const row = byId.get(jobId);

                // A job that left its status and came back to it before this read (a claim, then a release) is
                // reported with that status: the lock did not see it in it
                reasons.set(jobId, row ? { jobId, reason: 'status', status: row.status } : { jobId, reason: 'not_found' });
            }

            for (const job of locked) {
                if (!usable.includes(job)) {
                    reasons.set(job.id, { jobId: job.id, reason: 'no_payload', status: job.status });
                }
            }

            // In the order of the ids: the early and the late ones together
            ignored = call.ids.filter(id => reasons.has(id)).map(id => /** @type {BulkIgnoredJob} */ (reasons.get(id)));

            if (call.ifIgnored === 'throw' && ignored.length) {
                throw ignoredError(operation, ignored);
            }
        }

        if (!usable.length) {
            return { count: 0, ids: [], ignored, cancelled: [], lanes: [], keys: [], refused: [] };
        }

        const written = await write(executor, operation, call, usable);
        const changedIds = new Set(written.ids ?? usable.map(job => job.id));
        const changed = usable.filter(job => changedIds.has(job.id));
        const { added, refused } = repliesOf(changed, written.replies);
        const lanes = [...new Set([...runsAgain(operation) ? changed.map(job => job.lane) : [], ...added])];

        if (lanes.length && notifyChannel) {
            // The NOTIFY goes with the commit
            await notifyLanes(executor, notifyChannel, lanes);
        }

        return {
            count: written.count,
            ids: changed.map(job => job.id),
            ignored,
            cancelled: operation === 'cancel'
                ? changed.map(job => ({ id: job.id, lane: job.lane, attempts: job.attempts }))
                : [],
            lanes,
            // A retry or a rerun removes no pending job
            keys: runsAgain(operation)
                ? []
                : [...new Set(changed.filter(job => job.status === 'pending')
                        .flatMap(job => job.keys.filter(key => !isRateKey(key))))],
            refused,
        };
    }

    /**
     * The replies of the changed jobs: the lanes of those added; those refused, warned of at once, in any transaction.
     * @param {import('./store/job_writes.js').LockedJob[]} changed
     * @param {Map<string, import('./reply_payload.js').ReplyWriteResult> | undefined} replies
     * @returns {{ added: string[], refused: RefusedReply[] }}
     */
    function repliesOf(changed, replies) {
        /** @type {string[]} */
        const added = [];
        /** @type {RefusedReply[]} */
        const refused = [];

        for (const job of replies?.size ? changed : []) {
            const reply = replies?.get(job.id);

            if (reply?.added) {
                added.push(reply.replyLane);
            } else if (reply) {
                logger?.warn({
                    err: reply.error, operation: 'reply_job', jobId: job.id, lane: job.lane, replyLane: reply.replyLane,
                }, 'sqlane: the reply job was not added');
                refused.push({
                    jobId: job.id,
                    lane: job.lane,
                    attempt: job.attempts + 1,
                    fairGroup: job.fairGroup,
                    replyLane: reply.replyLane,
                    error: reply.error,
                });
            }
        }

        return { added, refused };
    }

    /**
     * After an owned commit: the events, the wakes and the unblocks. Never throws.
     * @param {Outcome} outcome
     */
    function afterOwnedCommit(outcome) {
        try {
            for (const { error, ...job } of outcome.refused) {
                emit({ type: 'error', operation: 'reply_job', error });
                emit({ type: 'reply_not_added', ...job, error });
            }

            for (const job of outcome.cancelled) {
                emit({ type: 'cancelled', jobId: job.id, lane: job.lane, attempt: job.attempts + 1 });
            }

            for (const lane of outcome.lanes) {
                wakeFor(lane, true);
            }
        } catch (error) {
            reportError('after_commit', error);
        }

        if (outcome.keys.length) {
            void unblockKeys(outcome.keys);
        }
    }

    /**
     * After a call in the caller's transaction: no event (a refused reply was warned of); the wakes and the unblocks at
     * the adapter's after-commit
     * hook, else at once. Never throws.
     * @param {unknown} connection
     * @param {Outcome} outcome
     */
    function afterCallerCall(connection, outcome) {
        if (!outcome.lanes.length && !outcome.keys.length) {
            return;
        }

        const work = (/** @type {boolean} */ committed) => {
            try {
                for (const lane of outcome.lanes) {
                    wakeFor(lane, committed);
                }
            } catch (error) {
                reportError('after_commit', error);
            }

            if (outcome.keys.length) {
                void unblockKeys(outcome.keys);
            }
        };
        let hooked = false;

        try {
            hooked = adapter.afterCommit?.(/** @type {any} */ (connection), () => work(true)) ?? false;
        } catch (error) {
            reportError('after_commit', error);
        }

        if (!hooked) {
            work(false);
        }
    }

    /**
     * @param {Operation} operation
     * @param {BulkCall} call
     * @returns {Promise<Outcome>}
     */
    async function runAtomic(operation, call) {
        const work = async (/** @type {Executor} */ executor) => {
            const { candidates, ignored } = await readCandidates(executor, operation, call);

            if (call.ifIgnored === 'throw' && ignored.length) {
                throw ignoredError(operation, ignored);
            }

            return apply(executor, { operation, call, candidates, ignored });
        };

        // Atomic: checkBulk required the connection
        const connection = /** @type {any} */ (call.connection);
        const ownedRun = adapter.poolTransaction?.(connection, work) ?? null;

        if (ownedRun) {
            let first = true;
            const outcome = await owned((func) => {
                // The first try is the one already running
                const running = first
                    ? ownedRun
                    : /** @type {Promise<Outcome>} */ (adapter.poolTransaction?.(connection, func));

                first = false;

                return running;
            }, work);

            afterOwnedCommit(outcome);

            return outcome;
        }

        const outcome = await adapter.inTransaction(connection, work);

        afterCallerCall(connection, outcome);

        return outcome;
    }

    /**
     * A filter in short transactions on the queue's pool, in the order of `jobs.list`: each job is read at most once.
     * @param {Operation} operation
     * @param {BulkCall} call
     * @returns {Promise<Outcome>}
     */
    async function runBatches(operation, call) {
        const filter = /** @type {NonNullable<BulkCall['filter']>} */ (call.filter);
        /** @type {Outcome} */
        const total = { count: 0, ids: [], ignored: [], cancelled: [], lanes: [], keys: [], refused: [] };
        /** @type {{ ms: number, id: string } | null} */
        let after = null;

        for (;;) {
            // oxlint-disable-next-line no-await-in-loop -- one batch after the other
            const batch = await readBatch(
                { executor: adapter.queue, family, dialect, p },
                { ...filter, after, limit: BATCH_SIZE },
            );

            if (!batch.length) {
                break;
            }

            after = /** @type {{ ms: number, id: string }} */ (batch.at(-1));

            const ids = batch.map(row => row.id);
            // oxlint-disable-next-line no-await-in-loop -- one batch after the other
            const outcome = await owned(
                func => adapter.queueTransaction(func),
                executor => apply(executor, { operation, call, candidates: ids, ignored: [] }),
            );

            afterOwnedCommit(outcome);
            total.count += outcome.count;
            total.ids.push(...outcome.ids);

            if (batch.length < BATCH_SIZE) {
                break;
            }
        }

        return total;
    }

    /** @type {BulkCall} The call of a cancel by `schedules.remove`: candidates given, no filter */
    const removeCall = {
        ids: null,
        filter: null,
        mode: 'atomic',
        ifIgnored: 'report',
        includeAffectedJobIds: false,
        budget: 'reset',
        connection: undefined,
        error: REMOVE_SCHEDULE_ERROR,
    };

    return Object.assign(async (
        /** @type {Operation} */ operation,
        /** @type {unknown} */ params,
        /** @type {number} */ extra,
    ) => {
        const call = checkBulk(operation, params, extra);
        const outcome = await withSchemaError(`jobs.${operation}`, () => call.mode === 'batches'
            ? runBatches(operation, call)
            : runAtomic(operation, call));

        return {
            affectedCount: outcome.count,
            ...(call.includeAffectedJobIds && { affectedJobIds: outcome.ids }),
            ignoredJobs: outcome.ignored,
        };
    }, {
        cancelWaiting: (/** @type {Executor} */ executor, /** @type {readonly string[]} */ jobIds) => apply(executor, {
            operation: 'cancel',
            call: removeCall,
            candidates: [...jobIds],
            ignored: [],
        }),
        afterOwnedCommit,
        afterCallerCall,
    });
}

/**
 * @param {Operation} operation
 * @param {BulkCall} call
 * @returns {readonly JobStatus[]} The statuses of its filter, else all those that the operation changes.
 */
function statusesOfCall(operation, call) {
    return call.filter?.statuses ?? ACCEPTED[operation];
}

/**
 * @param {Operation} operation
 * @param {BulkIgnoredJob[]} ignored
 * @returns {IgnoredJobsError}
 */
function ignoredError(operation, ignored) {
    const listed = ignored.map(job => `${job.jobId} (${job.reason})`).join(', ');

    return new IgnoredJobsError(`jobs.${operation}: ifIgnored: 'throw', and ${ignored.length} of its ids would be `
        + `ignored: ${listed}`, { ignoredJobs: [...ignored] });
}
