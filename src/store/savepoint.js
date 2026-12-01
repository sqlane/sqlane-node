// A savepoint in a transaction on PostgreSQL: by SQL, or by the driver when its executor runs them (postgres.js fails a
// transaction at its end for any statement that failed in it, though SQL rolled back to a savepoint after it; under
// its own `sql.savepoint`, it does not). By SQL, each savepoint is released; a driver's may stay open until the commit
// (postgres.js does not release its own), so they nest: one level per write under a savepoint.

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
export async function underSavepoint(executor, name, func, { rethrow = () => false } = {}) {
    const { savepoint } = executor;

    if (savepoint) {
        try {
            await savepoint(func);

            return null;
        } catch (error) {
            if (rethrow(error)) {
                throw error;
            }

            return error;
        }
    }

    await executor.run(`SAVEPOINT ${name}`, []);

    try {
        await func(executor);
    } catch (error) {
        if (rethrow(error)) {
            throw error;
        }

        // Released too: by SQL, the savepoints of many refused writes do not nest
        await executor.run(`ROLLBACK TO SAVEPOINT ${name}`, []);
        await executor.run(`RELEASE SAVEPOINT ${name}`, []);

        return error;
    }

    await executor.run(`RELEASE SAVEPOINT ${name}`, []);

    return null;
}
