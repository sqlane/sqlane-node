import { checkAdapterDialect, OWN_KEYS } from './dialect.js';
import { pgExecutor } from './executors.js';

/** @import { PgOwnOptions } from './adapter_types.js' */

/** @typedef {import('pg').Pool | import('pg').PoolClient | import('pg').Client} PgConnection */

/**
 * The options of the factory: `AdapterSettings` (`dialect`, `allowUnsupportedDbVersion`,
 * `allowUnsupportedDbConfiguration`), and its own (`notify`, `prepare`).
 * @typedef {import('../types.js').AdapterSettings<'postgres'> & PgOwnOptions} PgAdapterOptions
 */

/**
 * @param {PgConnection} connection
 * @returns {connection is import('pg').Pool}
 */
function isPool(connection) {
    return typeof (/** @type {{ totalCount?: unknown }} */ (connection).totalCount) === 'number';
}

/**
 * @param {import('pg').Pool} pool
 * @param {(error: Error) => void} onError
 * @returns {Promise<import('pg').PoolClient>} With the listener on. By the callback: the pool takes its own
 *     listener off first, and an error can come before an `await` of `connect()` goes on.
 */
function take(pool, onError) {
    return new Promise((resolve, reject) => {
        pool.connect((error, client) => {
            if (error || !client) {
                reject(error);

                return;
            }

            client.on('error', onError);
            resolve(client);
        });
    });
}

/**
 * Runs func on a client of the pool. pg emits `error` on a client that loses its connection, and the listener of the
 * pool covers only its idle clients: without one here, a restart of the server would end the process.
 * @template T
 * @param {import('pg').Pool} pool
 * @param {(client: import('pg').PoolClient, discard: () => void) => Promise<T>} func `discard`: the pool
 *     closes the client instead of taking it back.
 * @returns {Promise<T>}
 */
async function onClient(pool, func) {
    /** @type {Error | undefined} The first error of the connection */
    let lost;
    let broken = false;

    /** @param {Error} error */
    const onError = (error) => {
        lost ??= error;
        broken = true;
    };

    const client = await take(pool, onError);

    try {
        return await func(client, () => {
            broken = true;
        });
    } catch (error) {
        // The statements after the loss fail with "not queryable", without a code or its reason
        if (lost && error instanceof Error && !('code' in error)) {
            error.cause ??= lost;
        }

        throw error;
    } finally {
        // First the release, which adds the listener of the pool: the client is never without one
        client.release(broken);
        client.removeListener('error', onError);
    }
}

/**
 * Runs func in a transaction of its own, on a client of the pool.
 * @template T
 * @param {import('pg').Pool} pool
 * @param {(connection: PgConnection) => import('../types.js').Executor} toExecutor
 * @param {(executor: import('../types.js').Executor) => Promise<T>} func
 * @param {boolean} [readCommitted] Default: false: the isolation level of the session.
 * @returns {Promise<T>}
 */
function inOwnTransaction(pool, toExecutor, func, readCommitted = false) {
    return onClient(pool, async (client, discard) => {
        try {
            await client.query(readCommitted ? 'BEGIN ISOLATION LEVEL READ COMMITTED' : 'BEGIN');

            const result = await func(toExecutor(client));

            await client.query('COMMIT');

            return result;
        } catch (error) {
            try {
                await client.query('ROLLBACK');
            } catch {
                // The connection is lost, and the transaction with it: the first error says more
                discard();
            }

            throw error;
        }
    });
}

/**
 * LISTEN on a client of its own, taken from the pool; on an error of the client, listens again on a new one.
 * @param {import('pg').Pool} pool
 * @param {string} channel A safe identifier: `<tablePrefix>ready`.
 * @param {(message: string) => void} onMessage
 * @returns {Promise<() => Promise<void>>} Unlisten.
 */
async function listen(pool, channel, onMessage) {
    /** @type {{ client: import('pg').PoolClient, release: (broken: boolean) => void } | null} */
    let current = null;
    let stopped = false;

    /** @param {import('pg').Notification} notification */
    const onNotification = (notification) => {
        if (notification.channel === channel) {
            onMessage(notification.payload ?? '');
        }
    };

    /** @returns {Promise<void>} Rejects: it does not listen, and the client is released. */
    const connect = async () => {
        /** @type {Error | undefined} */
        let lost;
        let released = false;
        /** @type {import('pg').PoolClient | null} */
        let client = null;

        /** @param {boolean} broken */
        const release = (broken) => {
            if (released) {
                return;
            }

            released = true;
            client?.release(broken);
            client?.removeListener('notification', onNotification);
            client?.removeListener('error', onError);
        };

        /** @param {Error} error */
        function onError(error) {
            lost = error;

            // Lost while the pool hands it over
            if (!client) {
                return;
            }

            release(true);

            // Else connect() rejects, or the unlisten runs
            if (current?.client === client) {
                current = null;
                reconnectLater();
            }
        }

        client = await take(pool, onError);
        client.on('notification', onNotification);

        try {
            await client.query(`LISTEN "${channel}"`);
        } catch (error) {
            // Also a server that is up but refuses LISTEN: a standby during a failover
            release(true);

            throw error;
        }

        if (lost) {
            release(true);

            throw lost;
        }

        if (stopped) {
            release(true);

            return;
        }

        current = { client, release };
    };

    /** Listens again in 1 s, until it works or the listener stops. */
    function reconnectLater() {
        setTimeout(async () => {
            if (stopped) {
                return;
            }

            try {
                await connect();
            } catch {
                reconnectLater();
            }
        }, 1000).unref();
    }

    await connect();

    return async () => {
        stopped = true;

        const last = current;

        current = null;

        if (last) {
            try {
                await last.client.query(`UNLISTEN "${channel}"`);
            } catch (error) {
                last.release(true);

                throw error;
            }

            last.release(false);
        }
    };
}

/**
 * The adapter for pg. `enqueue` then takes a `Client`, a `PoolClient` (in a transaction) or a `Pool`.
 * @param {import('pg').Pool} pool The queue's own pool: claims, leases, results.
 * @param {PgAdapterOptions} options `dialect`: `'postgres'`, PostgreSQL 15 or later.
 * @returns {import('../types.js').Adapter<PgConnection>}
 */
export function pgAdapter(pool, options) {
    const { dialect, allowUnsupportedDbVersion, allowUnsupportedDbConfiguration } = checkAdapterDialect(
        options,
        'pgAdapter',
        ['postgres'],
        OWN_KEYS.pg,
    );
    const prepare = options.prepare ?? true;
    /**
     * @param {PgConnection} connection
     * @returns {import('../types.js').Executor}
     */
    const toExecutor = connection => pgExecutor(connection, { prepare });

    return {
        dialect,
        allowUnsupportedDbVersion,
        allowUnsupportedDbConfiguration,
        wrap: toExecutor,
        queue: toExecutor(pool),
        withConnection: func => onClient(pool, async (client, discard) => {
            try {
                return await func(toExecutor(client));
            } catch (error) {
                // It may be lost already, or keep a setting or a lock of the session
                discard();

                throw error;
            }
        }),
        queueTransaction: func => inOwnTransaction(pool, toExecutor, func, true),
        inTransaction: (connection, func) => (isPool(connection)
            ? inOwnTransaction(connection, toExecutor, func)
            : func(toExecutor(connection))),
        // A pool: a READ COMMITTED transaction of sqlane's own on it
        poolTransaction: (connection, func) => (isPool(connection)
            ? inOwnTransaction(connection, toExecutor, func, true)
            : null),
        inStatement: (connection, func) => func(toExecutor(connection)),
        // A pool: the enqueue ran in a transaction of its own, committed when it returned
        afterCommit: (connection, onCommit) => {
            if (!isPool(connection)) {
                return false;
            }

            onCommit();

            return true;
        },
        notify: options.notify ?? false,
        listen: (channel, onMessage) => listen(pool, channel, onMessage),
    };
}
