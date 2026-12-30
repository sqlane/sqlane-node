// The adapter for Drizzle 0.45 and 1.0 (`@sqlane/core/adapter-drizzle`), with mysql2, node-postgres or postgres.js:
// `enqueue` takes a Drizzle database or a Drizzle transaction. The SQL of sqlane runs on the driver connection under
// Drizzle (its `session.client`), through the mysql2, pg and postgres.js adapters. No import of drizzle-orm: the
// adapter reads the kind that Drizzle gives its classes (a global symbol), and checks what it uses. Drizzle has no
// after-commit hook: after an enqueue in a transaction, sqlane re-probes.
import { ConfigError } from '../errors.js';
import { checkAdapterDialect, matchLibraryDialect, OWN_KEYS } from './dialect.js';
import { mysql2Adapter } from './mysql2.js';
import { pgAdapter } from './pg.js';
import { postgresJsAdapter } from './postgres_js.js';

/** @import { DrizzleOwnOptions } from './adapter_types.js' */

/** The kind of a Drizzle class: `MySql2Session`, `NodePgTransaction`, … */
const ENTITY_KIND = Symbol.for('drizzle:entityKind');
/** @type {Record<string, { driver: string, dialects: import('../types.js').Dialect[] }>} By the kind of the session */
const DRIVER_BY_SESSION = {
    MySql2Session: { driver: 'mysql2', dialects: ['mysql', 'mariadb'] },
    NodePgSession: { driver: 'node-postgres', dialects: ['postgres'] },
    PostgresJsSession: { driver: 'postgres.js', dialects: ['postgres'] },
};

/**
 * A Drizzle database or transaction, as far as its public types show it. The adapter also reads its `session`, which
 * Drizzle's types don't declare: `sessionOf` checks it at runtime.
 * @typedef {object} DrizzleDatabase
 * @property {(func: (tx: any) => Promise<any>, config?: any) => Promise<any>} transaction
 */

/**
 * The connections that `enqueue` takes: a Drizzle database (a transaction of its own) or a Drizzle transaction, of
 * mysql2, node-postgres or postgres.js.
 * @typedef {DrizzleDatabase} DrizzleConnection
 */

/**
 * The options of the factory: `AdapterSettings` (`dialect`, `allowUnsupportedDbVersion`,
 * `allowUnsupportedDbConfiguration`), and its own (`notify`).
 * @typedef {import('../types.js').AdapterSettings & DrizzleOwnOptions} DrizzleAdapterOptions
 */

/**
 * @param {unknown} value
 * @returns {string | undefined} The kind of its Drizzle class.
 */
function kindOf(value) {
    const constructor = /** @type {Record<symbol, unknown> | undefined} */ (
        /** @type {{ constructor?: unknown } | null | undefined} */ (value)?.constructor
    );
    const kind = constructor?.[ENTITY_KIND];

    return typeof kind === 'string' ? kind : undefined;
}

/**
 * @param {DrizzleConnection} connection
 * @returns {boolean} A Drizzle transaction (also nested): its client is the connection of the transaction.
 */
function isTransaction(connection) {
    return kindOf(connection)?.endsWith('Transaction') === true;
}

/**
 * @param {DrizzleConnection} connection
 * @returns {{ client?: any } | undefined} Its session: internal to Drizzle, so not in its types.
 */
function sessionOf(connection) {
    return /** @type {{ session?: { client?: any } } | undefined} */ (connection)?.session;
}

/**
 * @param {DrizzleConnection} connection
 * @returns {any} The driver client under Drizzle: a pool, a connection, a client.
 */
function clientOf(connection) {
    const client = sessionOf(connection)?.client;

    if (!client) {
        throw new ConfigError('drizzleAdapter: expects a Drizzle database or transaction (drizzle-orm 0.45 or 1.0)');
    }

    return client;
}

/**
 * The adapter for Drizzle (mysql2, node-postgres or postgres.js). `enqueue` then takes a Drizzle database (a
 * transaction of its own) or a Drizzle transaction, also nested (the caller's: the job commits with it).
 * @param {DrizzleDatabase} db The queue's own Drizzle database, over a pool: claims, leases, results. A small pool of
 *     its own is best.
 * @param {DrizzleAdapterOptions} options `dialect`: `'mysql'` or `'mariadb'` with mysql2, `'postgres'` with
 *     node-postgres or postgres.js.
 * @returns {import('../types.js').Adapter<DrizzleConnection>}
 */
export function drizzleAdapter(db, options) {
    const sessionKind = kindOf(sessionOf(db));
    const pool = clientOf(db);

    if (typeof db.transaction !== 'function' || isTransaction(db)) {
        throw new ConfigError('drizzleAdapter: expects a Drizzle database, not a transaction');
    }

    if (sessionKind !== 'MySql2Session' && sessionKind !== 'NodePgSession' && sessionKind !== 'PostgresJsSession') {
        throw new ConfigError(`drizzleAdapter: Drizzle must use mysql2, node-postgres or postgres.js, not ${
            JSON.stringify(sessionKind ?? null)
        }`);
    }

    const checked = checkAdapterDialect(options, 'drizzleAdapter', ['mysql', 'mariadb', 'postgres'], OWN_KEYS.drizzle);
    const { driver, dialects } = DRIVER_BY_SESSION[sessionKind];
    const dialect = matchLibraryDialect(checked.dialect, dialects, 'drizzleAdapter', `Drizzle uses ${driver}`);
    const { allowUnsupportedDbVersion, allowUnsupportedDbConfiguration } = checked;
    const hatches = { allowUnsupportedDbVersion, allowUnsupportedDbConfiguration };

    const isMysql = sessionKind === 'MySql2Session';
    /** @type {Record<string, (client: any) => boolean>} The client is a pool */
    const isPoolByKind = {
        MySql2Session: client => typeof client.getConnection === 'function',
        NodePgSession: client => typeof client.totalCount === 'number',
        PostgresJsSession: client => typeof client.reserve === 'function' && typeof client.release !== 'function',
    };
    const isPool = isPoolByKind[sessionKind];

    if (!isPool(pool)) {
        throw new ConfigError('drizzleAdapter: the queue\'s Drizzle database must be over a pool');
    }

    if (isMysql && options.notify) {
        throw new ConfigError('drizzleAdapter: "notify" is for PostgreSQL');
    }

    // The queue's pool: claims, leases, results
    const notify = options.notify ?? false;
    /** @type {Record<string, () => import('../types.js').Adapter<any>>} */
    const baseByKind = {
        MySql2Session: () => mysql2Adapter(pool, {
            dialect: /** @type {'mysql' | 'mariadb'} */ (dialect),
            ...hatches,
        }),
        NodePgSession: () => pgAdapter(pool, { dialect: 'postgres', ...hatches, notify }),
        PostgresJsSession: () => postgresJsAdapter(pool, { dialect: 'postgres', ...hatches, notify }),
    };
    const base = baseByKind[sessionKind]();

    /**
     * @param {DrizzleConnection} connection
     * @param {(executor: import('../types.js').Executor) => Promise<any>} func
     * @param {boolean} readCommitted
     * @returns {Promise<any>} A transaction of its own. Over a pool, as the driver's adapter runs it: Drizzle 0.45 does
     *     not listen for the errors of the pg client that it takes, so a lost connection would end the process. Over
     *     one connection, Drizzle's.
     */
    function inOwnTransaction(connection, func, readCommitted) {
        const client = clientOf(connection);

        if (isPool(client)) {
            return readCommitted
                ? /** @type {Promise<any>} */ (base.poolTransaction?.(client, func))
                : base.inTransaction(client, func);
        }

        return connection.transaction(
            tx => func(base.wrap(clientOf(tx))),
            ...readCommitted ? [{ isolationLevel: 'read committed' }] : [],
        );
    }

    return {
        ...base,
        wrap: connection => base.wrap(clientOf(connection)),
        // A database: in a transaction of its own, on whatever client it has (a pool, or one connection)
        inTransaction: (connection, func) => (isTransaction(connection)
            ? func(base.wrap(clientOf(connection)))
            : inOwnTransaction(connection, func, false)),
        // A database: a READ COMMITTED transaction of sqlane's own on it (`...base` would carry the member of the
        // driver's adapter, which takes no Drizzle database)
        poolTransaction: (connection, func) => (isTransaction(connection)
            ? null
            : inOwnTransaction(connection, func, true)),
        // A database: on its pool, outside a transaction. A transaction: on its client.
        inStatement: (connection, func) => func(base.wrap(clientOf(connection))),
        // A database: the enqueue ran in a transaction of its own, committed when it returned. A transaction: Drizzle
        // has no hook.
        afterCommit: (connection, onCommit) => {
            if (isTransaction(connection)) {
                return false;
            }

            onCommit();

            return true;
        },
    };
}
