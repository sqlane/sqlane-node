export type Executor = import('../types.js').Executor;
export type Family = 'mysql' | 'postgres';
export type Db = {
    executor: Executor;
    family: Family;
    p: string;
};
export type ScheduleName = {
    lane: string;
    key: string;
};
export type EndOutcome = 'completed' | 'failed' | 'cancelled' | 'removed';
export type ScheduledJob = {
    /**
     * The id of its schedule's row: `<lane>:<key>`.
     */
    scheduleId: string;
    lane: string;
    key: string;
    jobId: string;
    scheduledAtMs: number;
};
export type JobEnd = ScheduledJob & EndDetails & {
    endedAtMs: number;
    endId?: string;
};
export type EndDetails = {
    outcome: EndOutcome;
    errorJson: string | null;
    /**
     * The error is the job's `last_error`, read in SQL: a completion.
     */
    errorFromJob?: boolean;
};
export type EndState = {
    /**
     * `failed_jobs_in_a_row`.
     */
    failed: number;
    /**
     * The latest end that counted for the streak.
     */
    lastEndAtMs: number | null;
    lastJobId: string | null;
    /**
     * An end of a job of an earlier schedule with this lane and key (scheduled before the
     * row was created) does not count.
     */
    createdAtMs: number;
};
export type LastJobEnd = {
    status: 'completed' | 'failed' | 'removed';
    finishedAtMs: number | null;
    errorJson: string | null;
    /**
     * The error is the job's `last_error`.
     */
    errorFromJob: boolean;
};
/** An end without its schedule's row (removed, moved): deleted after this long */
export declare const ORPHAN_END_MS: number;
/**
 * The jobs of scheduled times among some jobs: no run-now job, no job without a schedule.
 * @param {readonly string[]} jobIds
 * @returns {ScheduledJob[]}
 */
export declare function scheduledJobsOf(jobIds: readonly string[]): ScheduledJob[];
/**
 * Applies ends to a row, in the order of their ends. A completion resets the streak and a failure adds one, unless
 * the row has a later end already: then a completion changes nothing, and a failure counts only while the row's
 * streak runs (a later completion supersedes it). A cancel or a remove only ends the last job. An end of a job
 * scheduled before the row was created, but its last job, belongs to an earlier schedule of that lane and key (one
 * removed, then created again): skipped. So `schedules.remove` deletes no end (a delete there would lock the gaps of
 * the index in a transaction of the application on MySQL).
 * @param {EndState} state
 * @param {readonly JobEnd[]} ends
 * @returns {{ failed: number, lastEndAtMs: number | null, lastJob: LastJobEnd | null }} `lastJob` null: unchanged.
 */
export declare function applyEnds(state: EndState, ends: readonly JobEnd[]): {
    failed: number;
    lastEndAtMs: number | null;
    lastJob: LastJobEnd | null;
};
export type FamilySql = {
    placeholder: (index: number) => string;
    epochMs: (column: string) => string;
    nowMs: string;
    now: string;
    key: string;
    /**
     * A JSON column as text.
     */
    json: (column: string) => string;
};
/**
 * Inserts ends into `<p>schedule_job_ends`: no lock of a schedule's row.
 * @param {Db} db
 * @param {readonly (Omit<JobEnd, 'endedAtMs'> & { endedAtMs: number | null })[]} ends `endedAtMs` null: the
 *     `finished_at` of the job, or now (a removed job).
 * @returns {Promise<void>}
 */
export declare function insertEnds({ executor, family, p }: Db, ends: readonly (Omit<JobEnd, 'endedAtMs'> & {
    endedAtMs: number | null;
})[]): Promise<void>;
export type RowUpdate = {
    id: string;
    failed: number;
    lastEndAtMs: number | null;
    /**
     * Null: unchanged.
     */
    lastJob: LastJobEnd | null;
};
/**
 * Writes ends of jobs that this transaction ended now: to their schedules' rows that it can lock (`SKIP LOCKED`), else
 * to `<p>schedule_job_ends`. Call it in a queue transaction (READ COMMITTED), after the write that ended the jobs.
 * @param {Db} db
 * @param {readonly (ScheduledJob & EndDetails)[]} jobs
 * @param {{ exact: boolean }} options `exact` (a failure): the stored ends of a locked row are folded with them, and
 *     the streak of a row that it could not lock is read (its stored count, then its stored ends). Else (a completion)
 *     the ends apply alone: the fewest statements.
 * @returns {Promise<{ deferred: number, failed: Map<string, number> }>} `deferred`: the ends stored for later.
 *     `failed`: the streak of each schedule after these ends, by schedule id; a schedule without a row is missing.
 */
export declare function writeEnds(db: Db, jobs: readonly (ScheduledJob & EndDetails)[], { exact }: {
    exact: boolean;
}): Promise<{
    deferred: number;
    failed: Map<string, number>;
}>;
/**
 * Folds the stored ends into their schedules' rows, under the rows' locks (`SKIP LOCKED`: a held row waits for the
 * next fold), in the order of the ends; deletes exactly the ends it applied. Call it in a queue transaction.
 * @param {Db} db
 * @param {{ limit: number, after: ScheduleName | null }} options `limit`: the most schedules. `after`: the last
 *     schedule of the previous batch: a keyset, so that held schedules are not read again in the same sweep.
 * @returns {Promise<{ folded: number, waiting: number, last: ScheduleName | null }>} `folded`: the ends applied.
 *     `waiting`: schedules with ends whose row another transaction held. `last`: the last schedule of a full batch,
 *     after which the next one starts; null: no more.
 */
export declare function foldEnds(db: Db, { limit, after }: {
    limit: number;
    after: ScheduleName | null;
}): Promise<{
    folded: number;
    waiting: number;
    last: ScheduleName | null;
}>;
/**
 * Deletes the ends of removed or moved schedules, a day after their end. In a transaction of its own, under no lock of
 * a schedule: the ids come from a plain read, which never waits on an end that a transaction inserted and has not
 * committed (a locking delete by a scan would, on MySQL and MariaDB), then a delete by primary key.
 * @param {Db} db
 * @param {{ limit: number }} options The most ends.
 * @returns {Promise<number>} The ends deleted.
 */
export declare function deleteOrphanEnds(db: Db, { limit }: {
    limit: number;
}): Promise<number>;
/**
 * The end of a job that failed for good, in the transaction of the failure: written as `writeEnds` does, exactly.
 * @param {Db} db
 * @param {string} jobId
 * @param {import('../error_json.js').ErrorJson} error
 * @returns {Promise<{ failedJobsInARow: number | null, deferred: boolean }>} `failedJobsInARow`: the schedule's
 *     failures in a row after it, for the `failed` event; null: not the job of a scheduled time, or its schedule has
 *     no row. `deferred`: the end was stored for the sweep.
 */
export declare function endFailed(db: Db, jobId: string, error: import('../error_json.js').ErrorJson): Promise<{
    failedJobsInARow: number | null;
    deferred: boolean;
}>;
/**
 * Stores the ends of jobs that a write of `sqlane.jobs` cancelled or removed while unfinished: no lock of a schedule's
 * row (the caller's transaction may hold rows of schedules, or be REPEATABLE READ). The sweep folds them.
 * @param {Db} db
 * @param {readonly string[]} jobIds
 * @param {{ outcome: 'cancelled' | 'removed', errorJson: string | null }} end
 * @returns {Promise<number>} The ends stored: none without a job of a scheduled time.
 */
export declare function storeEnds(db: Db, jobIds: readonly string[], { outcome, errorJson }: {
    outcome: 'cancelled' | 'removed';
    errorJson: string | null;
}): Promise<number>;
