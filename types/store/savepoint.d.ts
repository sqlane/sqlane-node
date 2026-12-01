export type Executor = import('../types.js').Executor;
export type SavepointExecutor = Executor & {
    savepoint?: (func: (executor: Executor) => Promise<void>) => Promise<void>;
};
/** @typedef {import('../types.js').Executor} Executor */
/**
 * An executor that may run savepoints itself: `savepoint` runs func on an executor under a new savepoint and rolls back
 * to it when func throws (then throws that error). It may not release the savepoint, which then stays open until the
 * commit: the next ones nest under it, up to one per write.
 * @typedef {Executor & { savepoint?: (func: (executor: Executor) => Promise<void>) => Promise<void> }}
 *     SavepointExecutor
 */
/**
 * Runs func under a savepoint: the writes of func stay, or none of them when it throws. By SQL, the savepoint is
 * released after; by the executor's own `savepoint`, it may stay open until the commit (nested, up to one per write).
 * @param {SavepointExecutor} executor In a transaction.
 * @param {string} name The SQL name of the savepoint, without a driver's own.
 * @param {(executor: Executor) => Promise<void>} func Runs its statements on the executor that it gets.
 * @param {{ rethrow?: (error: unknown) => boolean }} [options] rethrow: an error that is thrown as it is, without a
 *     rollback to the savepoint by SQL (the whole transaction rolls back). Default: none.
 * @returns {Promise<unknown>} The error that func threw, rolled back to the savepoint; null: func's writes stay.
 */
export declare function underSavepoint(executor: SavepointExecutor, name: string, func: (executor: Executor) => Promise<void>, { rethrow }?: {
    rethrow?: (error: unknown) => boolean;
}): Promise<unknown>;
