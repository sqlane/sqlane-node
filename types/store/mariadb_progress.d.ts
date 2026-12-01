export type Executor = import('../types.js').Executor;
export type ProgressItem = import('./store.js').ProgressItem;
/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {import('./store.js').ProgressItem} ProgressItem */
/**
 * Writes the latest progress of the runs, in the order of the ids: the row locks of two writes come in one order. The
 * time is the database's, of the write.
 * @param {Executor} executor In a queue transaction.
 * @param {string} p
 * @param {readonly ProgressItem[]} items Sorted by id.
 * @returns {Promise<void>}
 */
export declare function writeProgress(executor: Executor, p: string, items: readonly ProgressItem[]): Promise<void>;
