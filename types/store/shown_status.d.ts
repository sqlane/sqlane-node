export type Family = 'mysql' | 'postgres';
export type JobStatus = import('../types.js').JobStatus;
export type Executor = import('../types.js').Executor;
export type LaneCounts = import('./store.js').LaneCounts;
/** @typedef {'mysql' | 'postgres'} Family */
/** @typedef {import('../types.js').JobStatus} JobStatus */
/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {import('./store.js').LaneCounts} LaneCounts */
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
     * The stored status of such a job.
     */
    homeStatus: JobStatus;
    useIndex: (index: string) => string;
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
 * @returns {string} The condition of the due waiting jobs `j` whose status is computed.
 */
export declare const isComputed: (family: Family) => string;
/**
 * @param {Family} family
 * @param {string} p
 * @param {string} key SQL.
 * @returns {string} The condition that the job `j` waits at the key by its turns, and that the key has room now.
 */
export declare function waitsWithRoom(family: Family, p: string, key: string): string;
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
 * The lanes whose jobs may show a computed status. Nothing tells it by the name, and a look at each waiting job costs
 * other lanes more than their read. So a few jobs of the lane tell it: the oldest, the newest, and those that wait
 * where the jobs of a shared limit do. If none of them has a group and a limit, though others do, the lane shows its
 * stored statuses.
 * @param {Executor} executor
 * @param {Family} family
 * @param {string} p
 * @param {readonly string[]} lanes
 * @returns {Promise<string[]>}
 */
export declare function lanesInTurns(executor: Executor, family: Family, p: string, lanes: readonly string[]): Promise<string[]>;
/**
 * The jobs with the status that they show, for a statement that reads `<p>jobs` else.
 * @param {Family} family
 * @param {string} p
 * @param {string} filter A condition on `j`.
 * @returns {string} A FROM item. PostgreSQL: the computed jobs apart. In one read, it expects the computing for each
 *     row, and compiles the statement (JIT) from some thousand jobs on.
 */
export declare function shownJobs(family: Family, p: string, filter: string): string;
/**
 * The counts of the lanes by the status that their jobs show.
 * @param {Executor} executor
 * @param {Family} family
 * @param {string} p
 * @param {(source?: string, params?: unknown[]) => Promise<LaneCounts[]>} read The counts by the status of a source.
 * @returns {Promise<LaneCounts[]>}
 */
export declare function shownLaneCounts(executor: Executor, family: Family, p: string, read: (source?: string, params?: unknown[]) => Promise<LaneCounts[]>): Promise<LaneCounts[]>;
/**
 * Some jobs may have started between the two reads: the number of the waiting jobs is that of the first, so that each
 * job is counted once. The second splits them.
 * @param {LaneCounts} row The stored counts of the lane.
 * @param {LaneCounts} [shown] Of its waiting jobs.
 * @returns {LaneCounts}
 */
export declare function withShown(row: LaneCounts, shown?: LaneCounts): LaneCounts;
/**
 * @param {readonly JobStatus[]} statuses
 * @returns {boolean} It has one of the two statuses of a waiting job: their stored status does not tell which.
 */
export declare const splitsWaiting: (statuses: readonly JobStatus[]) => boolean;
/**
 * The condition of a filter by status, on the shown one. Each stored status by its name: so each has its index, and the
 * finished jobs are not read. Only the waiting jobs of a lane with fair groups and limits are computed.
 * @param {Executor} executor
 * @param {Family} family
 * @param {string} p
 * @param {{ lane: string | null, statuses: readonly JobStatus[],
 *     isStored: (statuses: readonly JobStatus[]) => string }} filter `lane`: null for none. `isStored`: the condition
 *     that `j.status` is one of them.
 * @returns {Promise<string>}
 */
export declare function shownFilter(executor: Executor, family: Family, p: string, { lane, statuses, isStored }: {
    lane: string | null;
    statuses: readonly JobStatus[];
    isStored: (statuses: readonly JobStatus[]) => string;
}): Promise<string>;
