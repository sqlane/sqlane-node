export type Family = 'mysql' | 'postgres';
export type JobStatus = import('../types.js').JobStatus;
/** @typedef {'mysql' | 'postgres'} Family */
/** @typedef {import('../types.js').JobStatus} JobStatus */
/** The stored statuses of a waiting job */
export declare const WAITING: readonly JobStatus[];
export type FamilySql = {
    now: string;
    /**
     * The job waits since its enqueue at a shared limit, where a lane with limits only never puts
     * one: a claim blocks a job later, which changes its `updated_at`.
     */
    atHome: string;
    /**
     * The concurrency limits of the job, a FROM item: `l`.
     */
    limits: string;
    /**
     * Of `l`.
     */
    max: string;
    /**
     * The held slots of the key of `l`.
     */
    held: (p: string) => string;
    /**
     * The same, for a statement that reads many jobs.
     */
    heldInScan: (p: string) => string;
    /**
     * The rate limits of the job with their rows, FROM items: `e` and `r`.
     */
    rates: (p: string) => string;
    rateKey: string;
    /**
     * There is no quota for the job now.
     */
    isRateFull: string;
};
/**
 * @param {Family} family
 * @returns {string} The condition of the due waiting jobs `j` whose status is computed. A job with a group and limits
 *     is of a lane with both; one without a group shows it by its place.
 */
export declare function isComputed(family: Family): string;
/**
 * The columns that `shownStatusOf` reads, of the job `j`. One word each: no driver renames them.
 * @param {Family} family
 * @param {string} p
 * @returns {string} `status`; `computed`; the first full limit of a computed job: `fullat`, its place among the
 *     concurrency limits, from 1, or `fullrate`, its key.
 */
export declare function statusColumns(family: Family, p: string): string;
/**
 * @param {Record<string, unknown>} row With `statusColumns`.
 * @param {readonly string[]} [keys] The concurrency keys of the job, as stored: for `blockedOn`.
 * @returns {{ status: JobStatus, blockedOn: string | null }} `blockedOn`: the full limit of a computed job, as stored.
 *     Null: none, or the status is the stored one.
 */
export declare function shownStatusOf(row: Record<string, unknown>, keys?: readonly string[]): {
    status: JobStatus;
    blockedOn: string | null;
};
/**
 * The counts of the jobs by their shown status. Two scans: one costs as much as counting the stored status, and only
 * the other one computes. In one scan, PostgreSQL expects the computing for each row, and compiles the statement (JIT)
 * from some thousand jobs on, also without such a job.
 * @param {Family} family
 * @param {string} p
 * @param {'lane' | 'fair_group'} by
 * @param {string} [filter] A condition on `j`.
 * @returns {string} A query with two rows at most for each value of `by`, to be added up: `pending`, `due`, `blocked`,
 *     `running`, `stuck`, `failed`, `completed`, and `oldest_due`, the first `run_at` of a due pending job.
 */
export declare function shownCounts(family: Family, p: string, by: 'lane' | 'fair_group', filter?: string): string;
/**
 * @param {readonly JobStatus[]} statuses
 * @returns {boolean} It has one of the two statuses of a waiting job: their stored status does not tell which.
 */
export declare const splitsWaiting: (statuses: readonly JobStatus[]) => boolean;
/**
 * The condition of a filter by status, on the shown one.
 * @param {Family} family
 * @param {string} p
 * @param {readonly JobStatus[]} statuses
 * @param {string} stored The condition on the stored status `j.status`.
 * @returns {string}
 */
export declare function hasShownStatus(family: Family, p: string, statuses: readonly JobStatus[], stored: string): string;
