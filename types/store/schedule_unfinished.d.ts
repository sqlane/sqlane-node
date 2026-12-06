export type Executor = import('../types.js').Executor;
export type Family = 'mysql' | 'postgres';
/**
 * Deletes the rows of the jobs among these that are no longer pending, blocked or running (or are gone). Call it in
 * the transaction of the write that ended them, after it.
 * @param {Executor} executor
 * @param {Family} family
 * @param {string} p
 * @param {readonly string[]} jobIds
 * @returns {Promise<void>} No statement when no id is that of a schedule's job.
 */
export declare function deleteEndedUnfinished(executor: Executor, family: Family, p: string, jobIds: readonly string[]): Promise<void>;
/**
 * Inserts the rows of the jobs among these that are pending, blocked or running again (a retry, a rerun). Call it in
 * the transaction of that write, after it.
 * @param {Executor} executor
 * @param {Family} family
 * @param {string} p
 * @param {readonly string[]} jobIds
 * @returns {Promise<void>} No statement when no id is that of a schedule's job.
 */
export declare function insertUnfinished(executor: Executor, family: Family, p: string, jobIds: readonly string[]): Promise<void>;
