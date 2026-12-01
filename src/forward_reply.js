// forwardReply() of a run: the next step of a pipeline, enqueued with a dedupe key derived from the job, and the job's
// reply address moved to it, in a short transaction of its own on the queue's pool. The runner waits for a pending
// call before it writes the run's end, and reads then whether the run still holds an address.
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { InvalidOptionsError, LeaseLostError } from './errors.js';
import { markForwarded } from './forwarded_reply.js';
import { buildNewJob } from './new_job.js';
import { isTransientDbError } from './transient_error.js';
import { isPlainObject } from './validate.js';

/** The options of enqueue() that a forward refuses: the forward sets them itself */
const OWN_OPTIONS = ['replyTo', 'dedupeKey'];

/**
 * The latest forwardReply() call of a run.
 * @typedef {object} ForwardCall
 * @property {'pending' | 'resolved' | 'rejected'} state
 * @property {unknown} error Of a rejected call.
 * @property {Promise<void>} settled Resolves when the call settles, never rejects: the runner's own handler of its
 *     promise, attached at the call, so that a rejection the handler never awaits is handled.
 */

/**
 * @typedef {object} ForwardDeps
 * @property {import('./store/store.js').Store} store
 * @property {import('./defaults.js').ResolvedDefaults} defaults
 * @property {number} maxPayloadBytes Of the instance: the largest payload of the next job.
 * @property {number} maxFinalizingMs A transient database error (a deadlock, a serialization failure) of the forward's
 *     transaction is retried, with a backoff, until this long from the call.
 * @property {(lane: string) => void} onCommitted The next job of the lane committed (created or not).
 * @property {(job: import('./job_runs.js').RunningJob, refused: { replyLane: string, error: unknown }) => void}
 *     onRefused The job held an address without its row (a hand edit): the forward cleared it, and no next job got it.
 *     After the commit.
 */

/**
 * Follows a call to its end: attached at the call, so a rejection that the handler never awaits is handled.
 * @param {ForwardCall} call
 * @param {Promise<unknown>} promise
 * @returns {Promise<void>}
 */
async function settle(call, promise) {
    try {
        await promise;
        call.state = 'resolved';
    } catch (error) {
        call.state = 'rejected';
        call.error = error;
    }
}

/**
 * The dedupe key of the next job of a forward: `fwd:` and the base64url SHA-256 of the job's id and enqueue time (47
 * characters). Every run of the job derives the same one.
 * @param {string} jobId
 * @param {number} enqueuedAtMs
 * @returns {string}
 */
export function forwardDedupeKey(jobId, enqueuedAtMs) {
    return `fwd:${createHash('sha256').update(`${jobId}\n${enqueuedAtMs}`).digest('base64url')}`;
}

/**
 * The `forwardReply` of a run's context. Not an async function: its checks throw at once (a second call that is not
 * awaited fails the attempt, not the process); then it returns a promise, kept as `job.forward`.
 * @param {import('./job_runs.js').RunningJob} job
 * @param {ForwardDeps} deps
 * @returns {import('./types.js').HandlerContext['forwardReply']}
 */
export function createForwardReply(job, {
    store, defaults, maxPayloadBytes, maxFinalizingMs, onCommitted, onRefused,
}) {
    const { claimed } = job;

    /**
     * @param {import('./new_job.js').NewJob} nextJob
     * @returns {Promise<import('./types.js').ForwardedReply>}
     */
    async function forward(nextJob) {
        const { signal } = job.controller;
        const since = Date.now();
        /** @type {import('./reply_payload.js').ForwardResult} */
        let result;

        for (let attempt = 0; ; attempt++) {
            signal.throwIfAborted();

            try {
                // The abort is checked again before the commit: an aborted run writes nothing
                // oxlint-disable-next-line no-await-in-loop -- a retry waits for the previous try
                result = await store.forwardJob(claimed, { nextJob, beforeCommit: () => signal.throwIfAborted() });

                break;
            } catch (error) {
                // The transaction rolled back, and the dedupe key is derived: a retry is safe
                if (!isTransientDbError(error) || signal.aborted || Date.now() - since >= maxFinalizingMs) {
                    throw error;
                }
            }

            // oxlint-disable-next-line no-await-in-loop -- a retry waits for the previous try
            await sleep(Math.min(100 * (2 ** attempt), 2000));
        }

        if (!result.owned) {
            throw new LeaseLostError(`forwardReply(): the run no longer owns job "${claimed.id}"`);
        }

        if (result.moved) {
            job.replyLane = null;
        }

        if (result.refused) {
            onRefused(job, result.refused);
        }

        onCommitted(nextJob.lane);

        const forwarded = Object.freeze({ nextJob: Object.freeze({ id: nextJob.id, created: result.created }) });

        markForwarded(forwarded);

        return /** @type {import('./types.js').ForwardedReply} */ (/** @type {unknown} */ (forwarded));
    }

    return (lane, payload, options) => {
        const where = 'forwardReply()';

        if (job.settled) {
            // The runner no longer waits for a call: its end may be written already
            throw new InvalidOptionsError(`${where}: the run has ended`);
        }

        if (job.forward && job.forward.state !== 'rejected') {
            throw new InvalidOptionsError(`${where}: another call of this run is pending or has resolved: a run `
                + 'forwards once');
        }

        if (!isPlainObject(lane) || typeof lane.name !== 'string') {
            throw new InvalidOptionsError(`${where}: the lane must be a lane definition, from defineLane()`);
        }

        if (options !== undefined && !isPlainObject(options)) {
            throw new InvalidOptionsError(`${where}: options must be an object`);
        }

        /** @type {Record<string, unknown>} */
        const given = options ?? {};
        const own = OWN_OPTIONS.filter(name => given[name] !== undefined);

        if (own.length) {
            throw new InvalidOptionsError(`${where}: unknown options: ${own.join(', ')}`);
        }

        if (job.replyLane !== null && lane.name === job.replyLane) {
            throw new InvalidOptionsError(`${where}: the next lane ${JSON.stringify(lane.name)} is the reply lane of `
                + 'this job\'s address');
        }

        const definition = /** @type {import('./types.js').LaneDefinition} */ (lane);
        const nextJob = buildNewJob({
            lane: definition.name,
            definition,
            defaults,
            payload,
            options: { ...given, dedupeKey: forwardDedupeKey(claimed.id, claimed.enqueuedAt.getTime()) },
            maxPayloadBytes,
        });
        const promise = forward(nextJob);
        /** @type {ForwardCall} */
        const call = { state: 'pending', error: undefined, settled: Promise.resolve() };

        call.settled = settle(call, promise);
        job.forward = call;

        return promise;
    };
}
