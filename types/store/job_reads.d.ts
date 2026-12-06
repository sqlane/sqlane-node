export type Executor = import('../types.js').Executor;
export type JobRecord = import('../types.js').JobRecord;
export type Family = 'mysql' | 'postgres';
export type FamilySql = {
    /**
     * A time as epoch ms, whatever the time zone of the session.
     */
    epochMs: (column: string) => string;
    /**
     * A JSON column as text.
     */
    json: (column: string) => string;
    /**
     * An array of keys or maxes as JSON text.
     */
    array: (column: string) => string;
    /**
     * A time parameter, typed as the column.
     */
    time: (ms: number, param: (value: unknown) => string) => string;
    placeholder: (index: number) => string;
};
/**
 * One job by its full id, with its payload. Null: no such job.
 * @param {Executor} executor
 * @param {Family} family
 * @param {string} p
 * @param {string} id
 * @returns {Promise<JobRecord | null>}
 */
export declare function getJob(executor: Executor, family: Family, p: string, id: string): Promise<JobRecord | null>;
export type ListParams = {
    /**
     * Null: every lane; then `replyLane` is set.
     */
    lane: string | null;
    /**
     * The jobs whose reply address has this lane. Null: with an address or without.
     */
    replyLane: string | null;
    /**
     * With `lane`: the jobs of this schedule of the lane. Null or absent: any job.
     */
    scheduleKey?: string | null;
    /**
     * Null: every status.
     */
    statuses: readonly import('../types.js').JobStatus[] | null;
    limit: number;
    /**
     * The last job of the previous page.
     */
    after: {
        enqueuedAtMs: number;
        id: string;
    } | null;
    includePayload: boolean;
};
/**
 * @typedef {object} ListParams
 * @property {string | null} lane Null: every lane; then `replyLane` is set.
 * @property {string | null} replyLane The jobs whose reply address has this lane. Null: with an address or without.
 * @property {string | null} [scheduleKey] With `lane`: the jobs of this schedule of the lane. Null or absent: any job.
 * @property {readonly import('../types.js').JobStatus[] | null} statuses Null: every status.
 * @property {number} limit
 * @property {{ enqueuedAtMs: number, id: string } | null} after The last job of the previous page.
 * @property {boolean} includePayload
 */
/**
 * A page of the jobs of a lane, newest first: by enqueue time, then by id. One row more than the limit tells whether
 * a next page exists. Both families seek in the index `(lane, created_at, id)` of 0008_job_list: PostgreSQL with
 * a row comparison, which it does not do with an OR; MySQL and MariaDB with the OR, which they turn into ranges, and an
 * index hint, without which MariaDB 10.11 filters the rows of the lane, and MySQL 8.4 and MariaDB 11.8 sort the rows of
 * a status.
 *
 * With `replyLane`: with a lane, the same walk, each job joined to its address by primary key (MySQL and MariaDB: in
 * that order, `STRAIGHT_JOIN`). Without a lane, the walk is on the index `(reply_lane, created_at, id)` of
 * `replies`, each address joined to its job by primary key: the same order, since an address has the `created_at` of
 * its job. It reads every address of the reply lane until the page fills: a status filter reads past the jobs of other
 * statuses.
 * @param {Executor} executor
 * @param {Family} family
 * @param {string} p
 * @param {ListParams} params
 * @returns {Promise<{ jobs: JobRecord[], last: { enqueuedAtMs: number, id: string } | null }>} `last`: the last job of
 *     the page, when a next page may exist.
 */
export declare function listJobs(executor: Executor, family: Family, p: string, { lane, replyLane, scheduleKey, statuses, limit, after, includePayload, }: ListParams): Promise<{
    jobs: JobRecord[];
    last: {
        enqueuedAtMs: number;
        id: string;
    } | null;
}>;
