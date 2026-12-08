export type Executor = import('../types.js').Executor;
export type ScheduleRow = import('./fire_slots.js').ScheduleRow;
/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {import('./fire_slots.js').ScheduleRow} ScheduleRow */
/**
 * @param {Record<string, unknown>} row
 * @returns {ScheduleRow}
 */
export declare function toScheduleRow(row: Record<string, unknown>): ScheduleRow;
/**
 * @param {Record<string, unknown>} row
 * @returns {ScheduleRow['problem']} The stored firing problem; null: none, or not read.
 */
export declare function problemOf(row: Record<string, unknown>): ScheduleRow['problem'];
/**
 * Inserts the jobs of scheduled times of several lanes, in one statement, with the rows of their unfinished jobs and
 * one NOTIFY per lane that got a job. The CTE of `insertJobsPostgres` with more steps: the enqueue statement stays as
 * it is.
 * @param {Executor} executor
 * @param {string} p The table prefix.
 * @param {import('../new_job.js').NewJob[]} jobs Their ids are distinct, of the form of a scheduled time.
 * @param {{ enqueueToken: string, notifyChannel: string | null }} options
 * @returns {Promise<Set<string>>} The ids that this call created.
 */
export declare function insertScheduledJobsPostgres(executor: Executor, p: string, jobs: import('../new_job.js').NewJob[], { enqueueToken, notifyChannel }: {
    enqueueToken: string;
    notifyChannel: string | null;
}): Promise<Set<string>>;
/**
 * Reads rows of schedules, without a lock, and the database clock: also when no row matches.
 * @param {Executor} executor
 * @param {string} p
 * @param {string[]} ids
 * @param {() => number} now The clock of the process.
 * @returns {Promise<{ clock: import('./fire_slots.js').ClockSample, rows: ScheduleRow[] }>} Sorted by id.
 */
export declare function readSchedules(executor: Executor, p: string, ids: string[], now: () => number): Promise<{
    clock: import('./fire_slots.js').ClockSample;
    rows: ScheduleRow[];
}>;
/**
 * @param {{ executor: Executor, p: string, inTransaction: <T>(func: (executor: Executor) => Promise<T>)
 *     => Promise<T> }} db `executor`: the queue's pool; `inTransaction`: a queue transaction.
 * @param {import('../schedule.js').ScheduleEntry[]} entries
 * @param {() => number} now
 * @returns {Promise<{ clock: import('./fire_slots.js').ClockSample, rows: ScheduleRow[] }>}
 */
export declare function registerSchedules({ executor, p, inTransaction }: {
    executor: Executor;
    p: string;
    inTransaction: <T>(func: (executor: Executor) => Promise<T>) => Promise<T>;
}, entries: import('../schedule.js').ScheduleEntry[], now: () => number): Promise<{
    clock: import('./fire_slots.js').ClockSample;
    rows: ScheduleRow[];
}>;
/**
 * Stamps the coverage of scopes that a runner fires: the rows that no other transaction holds and that no runner
 * stamped in the last `minAgeMs`. A row last stamped more than `gapMs` ago starts a new continuous coverage.
 * @param {Executor} executor In a queue transaction.
 * @param {string} p
 * @param {{ lane: string, scope: string, sinceMs?: number }[]} scopes `sinceMs`: a row that starts a new coverage
 *     starts there (not after now).
 * @param {{ gapMs: number, minAgeMs: number }} limits
 * @returns {Promise<void>}
 */
export declare function stampCoverage(executor: Executor, p: string, scopes: {
    lane: string;
    scope: string;
    sinceMs?: number;
}[], { gapMs, minAgeMs }: {
    gapMs: number;
    minAgeMs: number;
}): Promise<void>;
/**
 * @param {Executor} executor In a queue transaction.
 * @param {string} p
 * @param {import('./fire_slots.js').FireParams} params
 * @returns {Promise<import('./fire_slots.js').FireResult>}
 */
export declare function fireSlots(executor: Executor, p: string, params: import('./fire_slots.js').FireParams): Promise<import('./fire_slots.js').FireResult>;
/**
 * @param {Executor} executor In a queue transaction.
 * @param {string} p
 * @param {import('./fire_slots.js').DatabaseFireParams} params
 * @returns {Promise<import('./fire_slots.js').FireResult>}
 */
export declare function fireDatabaseSlots(executor: Executor, p: string, params: import('./fire_slots.js').DatabaseFireParams): Promise<import('./fire_slots.js').FireResult>;
/**
 * The soonest `fire_at` of the database-defined schedules of each lane: one index descent per lane. The lanes without
 * a row that fires (none, or all paused) are left out.
 * @param {Executor} executor
 * @param {string} p
 * @param {string[]} lanes
 * @returns {Promise<{ dbNowMs: number | null, lanes: { lane: string, fireAtMs: number }[] }>}
 */
export declare function readDatabaseLanes(executor: Executor, p: string, lanes: string[]): Promise<{
    dbNowMs: number | null;
    lanes: {
        lane: string;
        fireAtMs: number;
    }[];
}>;
/**
 * The soonest `fire_at` of the database-defined schedules of every lane that has a row that fires, of this runner or
 * not, without a list of lanes: a recursive CTE skips from one lane with database-defined rows to the next on
 * (defined_in, lane, fire_at), one descent per lane, and takes the lane's first entry. `fire_at` sorts NULLs last: the
 * soonest, or NULL when the lane has no row that fires (all paused), which is left out. No `fire_at IS NOT NULL` in the
 * descent: after `lane >`, PostgreSQL before 18 walks a lane's NULL entries one by one, here only the first. The cap
 * counts the lanes stepped on, paused ones too. A descent costs about 4 of those of readDatabaseLanes: worth it up to a
 * quarter of the handled lanes. The cap is a literal: with a `$n` limit, PostgreSQL plans the prepared statement again
 * at each read.
 * @param {Executor} executor
 * @param {string} p
 * @param {number} handled The lanes that the runner reads.
 * @returns {Promise<{ dbNowMs: number | null, lanes: { lane: string, fireAtMs: number }[] } | null>} Null: more lanes
 *     than the cap of `handled`.
 */
export declare function readAllDatabaseLanes(executor: Executor, p: string, handled: number): Promise<{
    dbNowMs: number | null;
    lanes: {
        lane: string;
        fireAtMs: number;
    }[];
} | null>;
/**
 * Inserts the missing coverage rows of scopes, covered from the database time, or from `sinceMs` when given.
 * @param {Executor} executor
 * @param {string} p
 * @param {{ lane: string, scope: string, sinceMs?: number }[]} scopes
 * @returns {Promise<void>}
 */
export declare function insertCoverage(executor: Executor, p: string, scopes: {
    lane: string;
    scope: string;
    sinceMs?: number;
}[]): Promise<void>;
