import { runScheduleWrite } from './schedule_writes.js';
/** The columns of a stored row, as storedOf reads them */
export declare const STORED_COLUMNS: string;
export type Executor = import('../types.js').Executor;
export type StoredSchedule = import('../schedule_changes.js').StoredSchedule;
export type RowValues = import('../schedule_changes.js').RowValues;
/**
 * @param {Record<string, unknown>} row With STORED_COLUMNS.
 * @returns {StoredSchedule}
 */
export declare function storedOf(row: Record<string, unknown>): StoredSchedule;
/**
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {import('./schedule_writes.js').WriteCall} call
 * @returns {ReturnType<typeof runScheduleWrite>}
 */
export declare function writeSchedules(executor: Executor, p: string, call: import('./schedule_writes.js').WriteCall): ReturnType<typeof runScheduleWrite>;
