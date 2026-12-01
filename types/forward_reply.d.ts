export type ForwardCall = {
    state: 'pending' | 'resolved' | 'rejected';
    /**
     * Of a rejected call.
     */
    error: unknown;
    /**
     * Resolves when the call settles, never rejects: the runner's own handler of its
     * promise, attached at the call, so that a rejection the handler never awaits is handled.
     */
    settled: Promise<void>;
};
export type ForwardDeps = {
    store: import('./store/store.js').Store;
    defaults: import('./defaults.js').ResolvedDefaults;
    /**
     * Of the instance: the largest payload of the next job.
     */
    maxPayloadBytes: number;
    /**
     * A transient database error (a deadlock, a serialization failure) of the forward's
     * transaction is retried, with a backoff, until this long from the call.
     */
    maxFinalizingMs: number;
    /**
     * The next job of the lane committed (created or not).
     */
    onCommitted: (lane: string) => void;
    /**
     * The job held an address without its row (a hand edit): the forward cleared it, and no next job got it.
     * After the commit.
     */
    onRefused: (job: import('./job_runs.js').RunningJob, refused: {
        replyLane: string;
        error: unknown;
    }) => void;
};
/**
 * The dedupe key of the next job of a forward: `fwd:` and the base64url SHA-256 of the job's id and enqueue time (47
 * characters). Every run of the job derives the same one.
 * @param {string} jobId
 * @param {number} enqueuedAtMs
 * @returns {string}
 */
export declare function forwardDedupeKey(jobId: string, enqueuedAtMs: number): string;
/**
 * The `forwardReply` of a run's context. Not an async function: its checks throw at once (a second call that is not
 * awaited fails the attempt, not the process); then it returns a promise, kept as `job.forward`.
 * @param {import('./job_runs.js').RunningJob} job
 * @param {ForwardDeps} deps
 * @returns {import('./types.js').HandlerContext['forwardReply']}
 */
export declare function createForwardReply(job: import('./job_runs.js').RunningJob, { store, defaults, maxPayloadBytes, maxFinalizingMs, onCommitted, onRefused, }: ForwardDeps): import('./types.js').HandlerContext['forwardReply'];
