import { insertJobsMysql } from './mysql_enqueue.js';
export type Executor = import('../types.js').Executor;
export type ScheduleRow = import('./fire_slots.js').ScheduleRow;
export type ProblemWrite = import('./fire_slots.js').ProblemWrite;
/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {import('./fire_slots.js').ScheduleRow} ScheduleRow */
/** @typedef {import('./fire_slots.js').ProblemWrite} ProblemWrite */
/**
 * @param {number | null} ms
 * @returns {string | null} The UTC time, as DATETIME(3) reads it.
 */
export declare function toUtcDatetime(ms: number | null): string | null;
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
 * @param {{ lane: string, scope: string, sinceMs?: number }[]} scopes `sinceMs`: a coverage that starts (again)
 *     starts there.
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
export type FireSlots = (executor: Executor, p: string, params: import('./fire_slots.js').FireParams) => Promise<import('./fire_slots.js').FireResult>;
/**
 * @typedef {(executor: Executor, p: string, params: import('./fire_slots.js').FireParams)
 *     => Promise<import('./fire_slots.js').FireResult>} FireSlots Call it in a queue transaction.
 */
/**
 * The fire of the scheduled times, with the insert of the jobs of a dialect.
 * @param {typeof insertJobsMysql} insertJobs
 * @returns {FireSlots}
 */
export declare function fireSlotsWith(insertJobs: typeof insertJobsMysql): FireSlots;
/** @type {FireSlots} */
export declare const fireSlots: FireSlots;
export type FireDatabaseSlots = (executor: Executor, p: string, params: import('./fire_slots.js').DatabaseFireParams) => Promise<import('./fire_slots.js').FireResult>;
/**
 * @typedef {(executor: Executor, p: string, params: import('./fire_slots.js').DatabaseFireParams)
 *     => Promise<import('./fire_slots.js').FireResult>} FireDatabaseSlots Call it in a queue transaction.
 */
/**
 * The fire of the database-defined schedules of a lane, with the insert of the jobs of a dialect.
 * @param {typeof insertJobsMysql} insertJobs
 * @returns {FireDatabaseSlots}
 */
export declare function fireDatabaseSlotsWith(insertJobs: typeof insertJobsMysql): FireDatabaseSlots;
/** @type {FireDatabaseSlots} */
export declare const fireDatabaseSlots: FireDatabaseSlots;
export type ReadDatabaseLanes = (executor: Executor, p: string, lanes: string[]) => Promise<{
    dbNowMs: number | null;
    lanes: {
        lane: string;
        fireAtMs: number;
    }[];
}>;
/**
 * @typedef {(executor: Executor, p: string, lanes: string[])
 *     => Promise<{ dbNowMs: number | null, lanes: { lane: string, fireAtMs: number }[] }>} ReadDatabaseLanes
 */
/**
 * The soonest `fire_at` of the database-defined schedules of each lane: a loose index scan of (defined_in, lane,
 * fire_at), one dive per lane. The lanes without a row that fires (none, or all paused) are left out.
 * @param {number} maxLanes The most lanes of one statement. MariaDB turns an `IN` list of 1000 values or more
 *     (`in_predicate_conversion_threshold`) into a join that reads every database-defined row: 500 there.
 * @returns {ReadDatabaseLanes}
 */
export declare function readDatabaseLanesBy(maxLanes: number): ReadDatabaseLanes;
/** MySQL: no conversion of an `IN` list; its range optimizer takes thousands of values */
export declare const readDatabaseLanes: ReadDatabaseLanes;
/**
 * The soonest `fire_at` of the database-defined schedules of every lane that has a row that fires, of this runner or
 * not, without a list of lanes: a loose index scan of (defined_in, lane, fire_at), one dive per such lane. A dive costs
 * about a quarter of one of readDatabaseLanes (which sends and parses the list): worth it up to 4 times the handled
 * lanes. The cap is a literal, as the other limits.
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
 * Inserts the missing coverage rows of scopes, covered from the database time.
 * @param {Executor} executor
 * @param {string} p
 * @param {{ lane: string, scope: string, sinceMs?: number }[]} scopes `sinceMs`: a coverage that starts (again)
 *     starts there.
 * @returns {Promise<void>}
 */
export declare function insertCoverage(executor: Executor, p: string, scopes: {
    lane: string;
    scope: string;
    sinceMs?: number;
}[]): Promise<void>;
