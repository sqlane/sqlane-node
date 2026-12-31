// The adapter for postgres.js 3.4 and 4 (`@sqlane/core/adapter-postgres-js`): `enqueue` takes the `sql` of postgres.js
// (a transaction of its own) or the `sql` of a transaction (`sql.begin(sql => …)`, also a savepoint). The SQL of sqlane
// runs through `sql.unsafe(query, parameters, { prepare: true })`, with `$1` placeholders. No import of postgres.js:
// the adapter uses the instance that it gets, and checks what it uses. postgres.js has no after-commit hook: after an
// enqueue in a transaction, sqlane re-probes; with `{ notify: true }`, NOTIFY wakes the workers at the commit.
import { setImmediate as nextTurn } from 'node:timers/promises';
import { ConfigError } from '../errors.js';
import { checkAdapterDialect, OWN_KEYS } from './dialect.js';

/** @import { PostgresJsOwnOptions, TransactionGuard } from './adapter_types.js' */

/**
 * The `sql` of postgres.js: a pool, a transaction or a reserved connection, as far as the adapter reads it.
 * @typedef {object} PostgresJsSql
 * @property {(query: string, parameters?: any[], options?: { prepare?: boolean }) => Promise<any>} unsafe Resolves
 *     to the rows, with `count`.
 * @property {(options: string, func: (sql: any) => Promise<any>) => Promise<any>} [begin]
 * @property {(func: (sql: any) => Promise<any>) => Promise<any>} [savepoint] A transaction: a savepoint in it.
 * @property {() => Promise<PostgresJsSql & { release: () => void }>} [reserve] The pool.
 * @property {() => void} [release] A reserved connection.
 * @property {(channel: string, onNotify: (payload: string) => void) => Promise<{ unlisten: () => Promise<void> }>}
 *     [listen] The pool.
 * @property {{ transform?: any }} [options] The pool.
 */

/**
 * The connections that `enqueue` takes: the `sql` of postgres.js (a transaction of its own) or the `sql` of a
 * transaction. A reserved connection must be in a transaction (`BEGIN`), as a client of pg.
 * @typedef {PostgresJsSql} PostgresJsConnection
 */

/**
 * The options of the factory: `AdapterSettings` (`dialect`, `allowUnsupportedDbVersion`,
 * `allowUnsupportedDbConfiguration`), and its own (`notify`).
 * @typedef {import('../types.js').AdapterSettings<'postgres'> & PostgresJsOwnOptions} PostgresJsAdapterOptions
 */

/**
 * Named prepared statements, as postgres.js prepares its tagged queries (`unsafe` does not by default): each SQL text
 * is parsed and planned once per connection. `postgres({ prepare: false })` turns them off, for `unsafe` too: behind a
 * pooler in transaction mode without prepared statement support.
 */
const PREPARE = Object.freeze({ prepare: true });

/** @type {TransactionGuard} The pool, or a transaction of the app */
const NO_GUARD = { check: () => {}, settle: func => func() };

/**
 * @param {PostgresJsSql} sql
 * @param {TransactionGuard} [guard]
 * @returns {import('../store/savepoint.js').SavepointExecutor} In a transaction, with `savepoint`: postgres.js fails a
 *     transaction at its end for a statement that failed in it, though SQL rolled back to a savepoint after it; a
 *     statement that fails under `sql.savepoint` only rolls back to it.
 */
function executorOf(sql, guard = NO_GUARD) {
    const { savepoint } = sql;
    /**
     * @param {string} query
     * @param {readonly unknown[]} params
     * @returns {Promise<any>} A RowList: an array with `count`.
     */
    const send = async (query, params) => {
        guard.check();

        return sql.unsafe(query, [...params], PREPARE);
    };

    return {
        query: async (query, params) => [...await send(query, params)],
        run: async (query, params) => Number((await send(query, params)).count ?? 0),
        ...savepoint && {
            savepoint: async (func) => {
                guard.check();
                await savepoint.call(sql, inner => guard.settle(() => func(executorOf(inner, guard))));
            },
        },
    };
}

/**
 * @param {PostgresJsSql} sql
 * @returns {boolean} The pool: the `sql` of `postgres(…)`.
 */
function isPool(sql) {
    return typeof sql.reserve === 'function' && typeof sql.release !== 'function';
}

/**
 * Runs func in a transaction of its own. When the connection is lost, postgres.js 3 rejects `begin`, but its
 * transaction goes on: the next statement, also its own COMMIT or ROLLBACK, writes to a socket that is gone, in a
 * timer, and the TypeError ends the process. So after the loss, no statement of func reaches it, and it never learns
 * how func ended.
 * @template T
 * @param {PostgresJsSql} pool
 * @param {string} mode The options of BEGIN.
 * @param {(executor: import('../types.js').Executor) => Promise<T>} func
 * @returns {Promise<T>}
 */
async function inOwnTransaction(pool, mode, func) {
    /** @type {{ error: unknown } | null} `begin` rejected. While func still runs, only a lost connection does that */
    let ended = null;
    /** @type {TransactionGuard} */
    const guard = {
        check: () => {
            if (ended) {
                throw ended.error;
            }
        },
        settle: async (callback) => {
            try {
                return await callback();
            } catch (error) {
                // A statement that fails with its connection rejects just before `begin` does
                await nextTurn();

                throw error;
            } finally {
                if (ended) {
                    await new Promise(() => {});
                }
            }
        },
    };

    try {
        return await /** @type {NonNullable<PostgresJsSql['begin']>} */ (pool.begin)(
            mode,
            tx => guard.settle(() => func(executorOf(tx, guard))),
        );
    } catch (error) {
        ended = { error };

        throw error;
    }
}

/**
 * @param {unknown} transform The `transform` of the options of postgres.js.
 * @returns {boolean} It changes the column names, the values or the rows of results.
 */
function transformsResults(transform) {
    const parts = /** @type {Record<string, { from?: unknown } | undefined> | undefined} */ (transform);

    return ['column', 'value', 'row'].some(part => typeof parts?.[part]?.from === 'function');
}

/**
 * The adapter for postgres.js. `enqueue` then takes the `sql` of postgres.js (a transaction of its own) or the `sql` of
 * a transaction (the caller's: the job commits with it).
 * @param {PostgresJsSql} sql The queue's own `postgres(…)`: claims, leases, results. A small pool of its own is best,
 *     without a `transform` of results (sqlane reads its own columns).
 * @param {PostgresJsAdapterOptions} options `dialect`: `'postgres'`, PostgreSQL 15 or later.
 * @returns {import('../types.js').Adapter<PostgresJsConnection>}
 */
export function postgresJsAdapter(sql, options) {
    if (typeof sql?.unsafe !== 'function' || typeof sql.begin !== 'function' || !isPool(sql)) {
        throw new ConfigError('postgresJsAdapter: expects the sql of postgres(…) (postgres.js 3.4 or 4), not a transaction');
    }

    if (transformsResults(sql.options?.transform)) {
        throw new ConfigError('postgresJsAdapter: the queue\'s postgres.js must not transform results: give it its own');
    }

    const { dialect, allowUnsupportedDbVersion, allowUnsupportedDbConfiguration } = checkAdapterDialect(
        options,
        'postgresJsAdapter',
        ['postgres'],
        OWN_KEYS.postgresJs,
    );

    return {
        dialect,
        allowUnsupportedDbVersion,
        allowUnsupportedDbConfiguration,
        wrap: connection => executorOf(connection),
        queue: executorOf(sql),
        withConnection: async (func) => {
            const reserved = await /** @type {NonNullable<PostgresJsSql['reserve']>} */ (sql.reserve)();

            try {
                return await func(executorOf(reserved));
            } finally {
                reserved.release();
            }
        },
        queueTransaction: func => inOwnTransaction(sql, 'isolation level read committed', func),
        // A transaction, or a reserved connection in one: as it is
        inTransaction: (connection, func) => (isPool(connection)
            ? inOwnTransaction(connection, '', func)
            : func(executorOf(connection))),
        // The pool: a READ COMMITTED transaction of sqlane's own on it
        poolTransaction: (connection, func) => (isPool(connection)
            ? inOwnTransaction(connection, 'isolation level read committed', func)
            : null),
        inStatement: (connection, func) => func(executorOf(connection)),
        // The pool: the enqueue ran in a transaction of its own, committed when it returned
        afterCommit: (connection, onCommit) => {
            if (!isPool(connection)) {
                return false;
            }

            onCommit();

            return true;
        },
        notify: options.notify ?? false,
        listen: async (channel, onMessage) => {
            // postgres.js listens on a connection of its own, and again after a reconnect
            const { unlisten } = await /** @type {NonNullable<PostgresJsSql['listen']>} */ (sql.listen)(
                channel,
                payload => onMessage(payload ?? ''),
            );

            return unlisten;
        },
    };
}
