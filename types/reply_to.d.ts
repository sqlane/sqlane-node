/** The largest correlation, in UTF-8 bytes of its JSON. */
export declare const MAX_CORRELATION_BYTES = 4096;
export type CheckedReplyTo = {
    /**
     * The reply lane.
     */
    lane: import('./types.js').LaneDefinition;
    /**
     * The correlation as JSON: `null` when not given.
     */
    correlationJson: string;
};
/**
 * A checked `replyTo`.
 * @typedef {object} CheckedReplyTo
 * @property {import('./types.js').LaneDefinition} lane The reply lane.
 * @property {string} correlationJson The correlation as JSON: `null` when not given.
 */
/**
 * Checks the `replyTo` option of an enqueue.
 * @param {unknown} replyTo
 * @param {string} jobLane The lane of the job.
 * @param {string} where For the error message.
 * @returns {CheckedReplyTo | null} Null: no address.
 */
export declare function checkReplyTo(replyTo: unknown, jobLane: string, where: string): CheckedReplyTo | null;
