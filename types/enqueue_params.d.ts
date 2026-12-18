export type CheckedEnqueue = {
    /**
     * Not undefined or null: one of the adapter's connections, as given.
     */
    connection: any;
    lane: import('./types.js').LaneDefinition;
    /**
     * Not undefined.
     */
    payload: unknown;
    /**
     * The other keys: the job's settings.
     */
    settings: import('./types.js').EnqueueSettings;
};
export type CheckedEnqueueMany = {
    /**
     * Not undefined or null: one of the adapter's connections, as given.
     */
    connection: any;
    /**
     * The jobs: each its lane (the one at the top, or its own), its
     * payload and its settings apart, and the prefix of its errors (`enqueueMany("<lane>"): jobs[i]`).
     */
    items: import('./enqueue.js').EnqueueItem[];
};
export type CheckedForward = {
    lane: import('./types.js').LaneDefinition;
    /**
     * Not undefined.
     */
    payload: unknown;
    /**
     * The other keys: the job's settings.
     */
    settings: import('./types.js').JobSettings;
};
/**
 * The params of `sqlane.enqueue()`.
 * @param {unknown} params
 * @param {number} extra The count of the arguments after the params.
 * @returns {CheckedEnqueue}
 */
export declare function checkEnqueue(params: unknown, extra: number): CheckedEnqueue;
/**
 * The params of `sqlane.enqueueMany()`: `connection` is checked before the jobs, so also for `jobs: []`. Two forms: one
 * `lane` at the top for all the jobs, or a `lane` on each job (none at the top); a lane at both places throws.
 * @param {unknown} params
 * @param {number} extra The count of the arguments after the params.
 * @returns {CheckedEnqueueMany}
 */
export declare function checkEnqueueMany(params: unknown, extra: number): CheckedEnqueueMany;
/**
 * The params of a run's `forwardReply()`. `dedupeKey` and `replyTo` are unknown keys: the forward sets them.
 * @param {unknown} params
 * @param {number} extra The count of the arguments after the params.
 * @returns {CheckedForward}
 */
export declare function checkForwardReply(params: unknown, extra: number): CheckedForward;
