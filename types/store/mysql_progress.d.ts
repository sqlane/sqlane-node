export type Executor = import('../types.js').Executor;
export type ProgressItem = import('./store.js').ProgressItem;
/**
 * @param {readonly ProgressItem[]} items
 * @returns {ProgressItem[][]} Of at most CHUNK_SIZE runs, and of at most CHUNK_VALUE_BYTES of values, but one.
 */
export declare function progressChunksOf(items: readonly ProgressItem[]): ProgressItem[][];
/**
 * The SELECT of the rows of a chunk, and its parameters: the jobs that run with the token of their item, by primary
 * key, each with the value of its item (by id and token: two runs of one job may be in one write).
 * @param {string} p
 * @param {readonly ProgressItem[]} chunk
 * @param {(param: string) => string} value The value from its parameter.
 * @returns {{ select: string, params: unknown[] }} Its columns: `id`, `token`, `v`, `at`.
 */
export declare function progressRowsOf(p: string, chunk: readonly ProgressItem[], value: (param: string) => string): {
    select: string;
    params: unknown[];
};
/**
 * Writes the latest progress of the runs, in the order of the ids: the row locks of two writes come in one order. The
 * time is the database's, of the write.
 * @param {Executor} executor In a queue transaction.
 * @param {string} p
 * @param {readonly ProgressItem[]} items Sorted by id.
 * @returns {Promise<void>}
 */
export declare function writeProgress(executor: Executor, p: string, items: readonly ProgressItem[]): Promise<void>;
