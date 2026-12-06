export type Executor = import('./types.js').Executor;
/**
 * Runs a write of `sqlane.schedules` in a transaction: sqlane's own on a pool (again after a deadlock), else the
 * caller's. PostgreSQL: under a savepoint, so that a failed statement leaves the transaction usable. MySQL and MariaDB:
 * none (a driver may refuse SAVEPOINT), as a refusal is decided before any write.
 * @template T
 * @param {import('./types.js').Adapter<any>} adapter
 * @param {unknown} connection Undefined: the queue's pool.
 * @param {(executor: Executor) => Promise<T>} step
 * @returns {Promise<{ result: T, owned: boolean }>} `owned`: the step ran in a transaction of sqlane's own.
 */
export declare function inScheduleTransaction<T>(adapter: import('./types.js').Adapter<any>, connection: unknown, step: (executor: Executor) => Promise<T>): Promise<{
    result: T;
    owned: boolean;
}>;
