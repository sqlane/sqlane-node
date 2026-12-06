import { underSavepoint } from './store/savepoint.js';
import { isQuickRetryError } from './transient_error.js';

/** @typedef {import('./types.js').Executor} Executor */

/** The tries of a write in a transaction of sqlane's own: a deadlock or a serialization failure runs it again */
const MAX_OWN_TRIES = 3;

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
export async function inScheduleTransaction(adapter, connection, step) {
    for (let tries = 1; ; tries++) {
        const ownRun = connection === undefined
            ? adapter.queueTransaction(step)
            : adapter.poolTransaction?.(/** @type {any} */ (connection), step) ?? null;

        if (!ownRun) {
            break;
        }

        try {
            // oxlint-disable-next-line no-await-in-loop -- one try after the other
            return { result: await ownRun, owned: true };
        } catch (error) {
            if (!isQuickRetryError(error) || tries >= MAX_OWN_TRIES) {
                throw error;
            }
        }
    }

    if (adapter.dialect !== 'postgres') {
        return { result: await adapter.inTransaction(/** @type {any} */ (connection), step), owned: false };
    }

    /** @type {{ value: T }} */
    let done = /** @type {any} */ (null);
    const error = await adapter.inTransaction(/** @type {any} */ (connection), executor => underSavepoint(
        executor,
        'sqlane_schedules',
        async (inner) => {
            done = { value: await step(inner) };
        },
    ));

    if (error) {
        throw error;
    }

    return { result: done.value, owned: false };
}
