import { runScheduleWrite } from './schedule_writes.js';
export type Executor = import('../types.js').Executor;
export type StoredSchedule = import('../schedule_changes.js').StoredSchedule;
export type RowValues = import('../schedule_changes.js').RowValues;
/**
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {import('./schedule_writes.js').WriteCall} call
 * @returns {ReturnType<typeof runScheduleWrite>}
 */
export declare function writeSchedules(executor: Executor, p: string, call: import('./schedule_writes.js').WriteCall): ReturnType<typeof runScheduleWrite>;
