export type JobStatus = import('./types.js').JobStatus;
export type ListCursor = {
    /**
     * Null: every lane, with a `replyLane`.
     */
    lane: string | null;
    /**
     * Null: no filter by reply lane.
     */
    replyLane: string | null;
    /**
     * Null: no filter by schedule.
     */
    scheduleKey: string | null;
    /**
     * Sorted; null: every status.
     */
    statuses: readonly JobStatus[] | null;
    enqueuedAtMs: number;
    id: string;
};
/**
 * @typedef {object} ListCursor The filter of a list and the last job of its page: the next page starts after it.
 * @property {string | null} lane Null: every lane, with a `replyLane`.
 * @property {string | null} replyLane Null: no filter by reply lane.
 * @property {string | null} scheduleKey Null: no filter by schedule.
 * @property {readonly JobStatus[] | null} statuses Sorted; null: every status.
 * @property {number} enqueuedAtMs
 * @property {string} id
 */
/**
 * @param {unknown} id
 * @returns {boolean} A string that can be the id of a job: printable ASCII, no space at the ends, at most 255
 *     characters. Other strings have no job, on every database.
 */
export declare function isPossibleJobId(id: unknown): boolean;
/**
 * @param {ListCursor} cursor
 * @returns {string} Opaque: base64url of a JSON array. A later field of the filter goes at its end, only when it is
 *     not its default, so that older versions of the major read the cursors of the default filters.
 */
export declare function encodeCursor({ lane, replyLane, scheduleKey, statuses, enqueuedAtMs, id }: ListCursor): string;
/**
 * @param {unknown} value
 * @returns {ListCursor}
 * @throws {InvalidOptionsError} The value is not a cursor of `list`.
 */
export declare function decodeCursor(value: unknown): ListCursor;
/**
 * @param {unknown} value
 * @returns {string} The value for an error message, whatever it is: JSON.stringify throws on a BigInt or a cycle.
 */
export declare function shown(value: unknown): string;
/**
 * @param {unknown} status
 * @param {string} where The method, for the message.
 * @returns {readonly JobStatus[] | null} The set, sorted. Null: every status.
 */
export declare function statusesOf(status: unknown, where: string): readonly JobStatus[] | null;
/**
 * The lanes of a filter: a lane, a reply lane, or both.
 * @param {unknown} lane A lane definition or a name; undefined: every lane, when `replyLane` is given.
 * @param {unknown} replyLane A lane definition or a name; undefined: none.
 * @param {string} where The method, for the message.
 * @returns {{ lane: string | null, replyLane: string | null }} The names. `lane` null: every lane, with a `replyLane`.
 * @throws {InvalidOptionsError} A lane that is neither a definition nor a valid name; neither of them.
 */
export declare function laneFilterOf(lane: unknown, replyLane: unknown, where: string): {
    lane: string | null;
    replyLane: string | null;
};
/**
 * @param {import('./store/store.js').Store} store
 * @param {(operation: 'retry' | 'rerun' | 'cancel' | 'remove', params: unknown, extra: number)
 *     => Promise<import('./types.js').BulkResult>} bulk The bulk methods (jobs_bulk.js): the params, and the count of
 *     the arguments after them.
 * @returns {import('./sqlane.js').SqlaneJobs}
 */
export declare function createJobsApi(store: import('./store/store.js').Store, bulk: (operation: 'retry' | 'rerun' | 'cancel' | 'remove', params: unknown, extra: number) => Promise<import('./types.js').BulkResult>): import('./sqlane.js').SqlaneJobs;
