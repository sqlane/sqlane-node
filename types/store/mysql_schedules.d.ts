import { insertJobsMysql } from './mysql_enqueue.js';
export type Executor = import('../types.js').Executor;
export type ScheduleRow = import('./fire_slots.js').ScheduleRow;
/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {import('./fire_slots.js').ScheduleRow} ScheduleRow */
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
 * @param {Executor} executor
 * @param {string} p
 * @param {import('../schedule.js').ScheduleEntry[]} entries
 * @param {() => number} now
 * @returns {Promise<{ clock: import('./fire_slots.js').ClockSample, rows: ScheduleRow[] }>}
 */
export declare function registerSchedules(executor: Executor, p: string, entries: import('../schedule.js').ScheduleEntry[], now: () => number): Promise<{
    clock: import('./fire_slots.js').ClockSample;
    rows: ScheduleRow[];
}>;
/**
 * Stamps the coverage of scopes that a runner fires: the rows that no other transaction holds and that no runner
 * stamped in the last `minAgeMs`. A row last stamped more than `gapMs` ago starts a new continuous coverage.
 * @param {Executor} executor In a queue transaction.
 * @param {string} p
 * @param {{ lane: string, scope: string }[]} scopes
 * @param {{ gapMs: number, minAgeMs: number }} limits
 * @returns {Promise<void>}
 */
export declare function stampCoverage(executor: Executor, p: string, scopes: {
    lane: string;
    scope: string;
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
