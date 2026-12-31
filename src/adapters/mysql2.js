import { checkAdapterDialect } from './dialect.js';
import { mysql2Executor as toExecutor } from './executors.js';

/**
 * @typedef {import('mysql2/promise').Pool
 *     | import('mysql2/promise').PoolConnection
 *     | import('mysql2/promise').Connection} Mysql2Connection
 */

/**
 * The options of the factory: `AdapterSettings` (`dialect`, `allowUnsupportedDbVersion`,
 * `allowUnsupportedDbConfiguration`).
 * @typedef {import('../types.js').AdapterSettings<'mysql' | 'mariadb'>} Mysql2AdapterOptions
 */

/**
 * @param {Mysql2Connection} connection
 * @returns {connection is import('mysql2/promise').Pool}
 */
function isPool(connection) {
    return typeof (/** @type {{ getConnection?: unknown }} */ (connection).getConnection) === 'function';
}

/**
 * Runs func on a connection of the pool. mysql2 emits `error` on a connection that is lost. Its pool listens once, and
 * takes the connection out; the listener here covers a second error, and keeps the reason of the first.
 * @template T
 * @param {import('mysql2/promise').Pool} pool
 * @param {(connection: import('mysql2/promise').PoolConnection) => Promise<T>} func
 * @returns {Promise<T>}
 */
async function onConnection(pool, func) {
    const connection = await pool.getConnection();
    /** @type {Error | undefined} The first error of the connection */
    let lost;

    /** @param {Error} error */
    const onError = (error) => {
        lost ??= error;
    };

    connection.on('error', onError);

    try {
        return await func(connection);
    } catch (error) {
        // The statements after the loss fail with "closed state", without a code or its reason
        if (lost && error instanceof Error && !('code' in error)) {
            error.cause ??= lost;
        }

        throw error;
    } finally {
        connection.release();

        // A lost connection never returns to the pool: it keeps the listener
        if (!lost) {
            connection.removeListener('error', onError);
        }
    }
}

/**
 * Runs func in a transaction of its own, on a connection of the pool.
 * @template T
 * @param {import('mysql2/promise').Pool} pool
 * @param {(executor: import('../types.js').Executor) => Promise<T>} func
 * @param {boolean} [readCommitted] Default: false: the isolation level of the session.
 * @returns {Promise<T>}
 */
function inOwnTransaction(pool, func, readCommitted = false) {
    return onConnection(pool, async (connection) => {
        if (readCommitted) {
            // For the next transaction only
            await connection.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
        }

        await connection.beginTransaction();

        try {
            const result = await func(toExecutor(connection));

            await connection.commit();

            return result;
        } catch (error) {
            try {
                await connection.rollback();
            } catch {
                // The connection is lost, and the transaction with it: the first error says more
                connection.destroy();
            }

            throw error;
        }
    });
}

/**
 * The adapter for mysql2 (its promise API). `enqueue` then takes a `Connection`, a `PoolConnection` (in a
 * transaction) or a `Pool`.
 * @param {import('mysql2/promise').Pool} pool The queue's own pool: claims, leases, results.
 * @param {Mysql2AdapterOptions} options `dialect`: `'mysql'` (MySQL 8.4 or later) or `'mariadb'` (MariaDB 10.11 or
 *     later): mysql2 speaks to both, so the app tells which.
 * @returns {import('../types.js').Adapter<Mysql2Connection>}
 */
export function mysql2Adapter(pool, options) {
    const { dialect, allowUnsupportedDbVersion, allowUnsupportedDbConfiguration } = checkAdapterDialect(
        options,
        'mysql2Adapter',
        ['mysql', 'mariadb'],
    );

    return {
        dialect,
        allowUnsupportedDbVersion,
        allowUnsupportedDbConfiguration,
        wrap: toExecutor,
        queue: toExecutor(pool),
        withConnection: func => onConnection(pool, connection => func(toExecutor(connection))),
        queueTransaction: func => inOwnTransaction(pool, func, true),
        inTransaction: (connection, func) => (isPool(connection)
            ? inOwnTransaction(connection, func)
            : func(toExecutor(connection))),
        // A pool: a READ COMMITTED transaction of sqlane's own on it
        poolTransaction: (connection, func) => (isPool(connection) ? inOwnTransaction(connection, func, true) : null),
        // A pool: the enqueue ran in a transaction of its own, committed when it returned
        afterCommit: (connection, onCommit) => {
            if (!isPool(connection)) {
                return false;
            }

            onCommit();

            return true;
        },
    };
}
