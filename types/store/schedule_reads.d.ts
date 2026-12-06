export type Executor = import('../types.js').Executor;
export type Family = 'mysql' | 'postgres';
export type FamilySql = {
    epochMs: (column: string) => string;
    /**
     * A JSON column as text.
     */
    json: (column: string) => string;
    /**
     * The key column, quoted when it must be.
     */
    key: string;
    placeholder: (index: number) => string;
    /**
     * The database time of the statement: stable, so an index bound on PostgreSQL.
     */
    now: string;
    /**
     * The database time minus `ms` milliseconds (SQL).
     */
    before: (ms: string) => string;
    /**
     * A time parameter.
     */
    time: (ms: number) => string;
};
/** A schedule shows `no_runner` when no runner that fires it stamped its coverage for this long */
export declare const NO_RUNNER_MS = 120000;
/**
 * One schedule, with its payload. Null: none.
 * @param {Executor} executor
 * @param {Family} family
 * @param {string} p
 * @param {{ lane: string, key: string }} schedule
 * @returns {Promise<import('../types.js').ScheduleRecord | null>}
 */
export declare function getSchedule(executor: Executor, family: Family, p: string, { lane, key }: {
    lane: string;
    key: string;
}): Promise<import('../types.js').ScheduleRecord | null>;
export type ListPosition = {
    lane: string;
    key: string;
} | {
    phase: 1;
    nextMs: number;
    lane: string;
    key: string;
} | {
    phase: 2;
    nextMs: null;
    lane: string;
    key: string;
};
export type ListSchedulesParams = {
    /**
     * Null: every lane.
     */
    lanes: readonly string[] | null;
    /**
     * Null: both.
     */
    definedIn: 'code' | 'database' | null;
    /**
     * Non-empty: the schedules with all of them. Null: any.
     */
    labels: Readonly<Record<string, string>> | null;
    /**
     * Null: both.
     */
    paused: boolean | null;
    minFailedJobsInARow: number | null;
    minOverdueMs: number | null;
    firingProblem: 'no_runner' | 'job_not_added' | null;
    orderBy: 'laneAndKey' | 'nextScheduledAt';
    limit: number;
    /**
     * The last schedule of the previous page.
     */
    after: ListPosition | null;
    includePayload: boolean;
};
export type SchedulesPage = {
    schedules: import('../types.js').ScheduleRecord[];
    /**
     * The last schedule of the page, when a next page may exist.
     */
    last: ListPosition | null;
};
/**
 * A position in a list: the last schedule of a page. With `phase`, in the order `'nextScheduledAt'`: phase 1, the
 * rows with a next time, by it; phase 2, the rows without (paused), by lane and key.
 * @typedef {{ lane: string, key: string } | { phase: 1, nextMs: number, lane: string, key: string }
 *     | { phase: 2, nextMs: null, lane: string, key: string }} ListPosition
 */
/**
 * @typedef {object} ListSchedulesParams
 * @property {readonly string[] | null} lanes Null: every lane.
 * @property {'code' | 'database' | null} definedIn Null: both.
 * @property {Readonly<Record<string, string>> | null} labels Non-empty: the schedules with all of them. Null: any.
 * @property {boolean | null} paused Null: both.
 * @property {number | null} minFailedJobsInARow
 * @property {number | null} minOverdueMs
 * @property {'no_runner' | 'job_not_added' | null} firingProblem
 * @property {'laneAndKey' | 'nextScheduledAt'} orderBy
 * @property {number} limit
 * @property {ListPosition | null} after The last schedule of the previous page.
 * @property {boolean} includePayload
 */
/**
 * @typedef {object} SchedulesPage
 * @property {import('../types.js').ScheduleRecord[]} schedules
 * @property {ListPosition | null} last The last schedule of the page, when a next page may exist.
 */
/**
 * A page of schedules. By lane, then key: the unique index `(lane, key)`. By the next time: phase 1 on
 * `(next_scheduled_at, lane, key)` (`(lane, next_scheduled_at, key)` for one lane), then phase 2, the rows without
 * one, on the same index by lane and key; a page that phase 1 does not fill goes on with phase 2. MySQL and MariaDB
 * sort NULL first, so the phases are two statements. A filter served by an index of its own drives the read instead,
 * its rows sorted: labels (the label index `(name, value, lane, key)` of one of them, the others joined by primary
 * key), `firingProblem: 'job_not_added'` (`(firing_problem_reason)`), `minFailedJobsInARow`
 * (`(failed_jobs_in_a_row)`), `minOverdue` (`(next_scheduled_at, lane, key)`: a due time is never before its next
 * time; `(defined_in, lane, fire_at)` with lanes). The others
 * filter the rows of the order index, `'no_runner'` by the coverage of each row. One row more than the limit tells
 * whether a next page exists. The keyset after the previous page: a row comparison on PostgreSQL (an index bound; an
 * OR there is a filter, then a sequential scan and a sort on every page), with `>=` on its first column for the
 * estimate of the rows (the planner reads the row comparison by its first column alone); an OR on MySQL and MariaDB
 * (a range there; a row comparison is not one).
 * @param {Executor} executor
 * @param {Family} family
 * @param {string} p
 * @param {ListSchedulesParams} params
 * @returns {Promise<SchedulesPage>}
 */
export declare function listSchedules(executor: Executor, family: Family, p: string, params: ListSchedulesParams): Promise<SchedulesPage>;
export type NoRunnerScopes = {
    /**
     * Sorted. Their database-defined schedules may show `no_runner`.
     */
    databaseLanes: string[];
    /**
     * Code-defined schedules (`<lane>:<key>`) that may show it.
     */
    codeIds: string[];
};
