// The server ends a connection that sqlane has taken from a pool: a restart, a failover, `pg_terminate_backend`,
// `KILL`, `idle_in_transaction_session_timeout`. The process lives on, the caller gets an error, and the pool gives a
// working connection next. Here are the adapters whose own code takes the connection; the other ORMs listen themselves,
// or cannot be helped from here (Kysely on pg: docs/adapters.md).
import { setTimeout as sleep } from 'node:timers/promises';
import * as drizzle1Pg from 'drizzle-orm-1/node-postgres';
import * as drizzleMysql from 'drizzle-orm/mysql2';
import * as drizzlePg from 'drizzle-orm/node-postgres';
import { createPool } from 'mysql2/promise';
import { Pool } from 'pg';
import postgres4 from 'postgres';
import postgres3 from 'postgres-3';
import { afterAll, afterEach, beforeAll, describe, expect, inject, test } from 'vitest';
import { drizzleAdapter } from '../../src/adapters/drizzle.js';
import { mysql2Adapter } from '../../src/adapters/mysql2.js';
import { pgAdapter } from '../../src/adapters/pg.js';
import { postgresJsAdapter } from '../../src/adapters/postgres_js.js';
import { createSqlane, defineConcurrencyLimit, defineLane } from '../../src/index.js';
import { handle, runnerOf } from '../support/runners.js';
import { connectTestDatabase } from '../support/test_database.js';
import { dialectOptions } from './helpers/test_adapter.js';

/** @typedef {import('../../src/types.js').Adapter<any>} Adapter */
/** @typedef {import('../../src/types.js').Executor} Executor */

/**
 * @typedef {object} Library
 * @property {string} name
 * @property {(url: string) => any} createPool What the adapter takes.
 * @property {(pool: any) => Adapter} adapterOf
 * @property {(pool: any) => Promise<unknown>} end
 */

const isPostgres = inject('databaseDialect') === 'postgres';
const CONNECTION_ID_SQL = isPostgres ? 'SELECT pg_backend_pid() AS id' : 'SELECT CONNECTION_ID() AS id';
const SLOW_SQL = isPostgres ? 'SELECT 1 FROM pg_sleep(10)' : 'SELECT SLEEP(10)';
// With a global limit, a claim is a transaction on PostgreSQL too
const limit = defineConcurrencyLimit({ name: 'lost_connection', max: 5 });
const limitedLane = defineLane({ name: 'limited', timeout: '1m', globalConcurrencyLimits: () => [limit] });

/**
 * @param {string} url
 * @returns {Pool} With the listener that pg asks of the app: the errors of the idle clients.
 */
function createPgPool(url) {
    const pool = new Pool({ connectionString: url, max: 3 });

    pool.on('error', () => {});

    return pool;
}

/** @type {Library[]} */
const LIBRARIES = isPostgres
    ? [
            {
                name: 'pg',
                createPool: createPgPool,
                adapterOf: pool => pgAdapter(pool, { dialect: 'postgres', notify: true }),
                end: pool => pool.end(),
            },
            ...[{ version: '0.45', module: drizzlePg }, { version: '1.0 rc', module: drizzle1Pg }]
                .map(({ version, module }) => ({
                    name: `drizzle ${version}, node-postgres`,
                    createPool: (/** @type {string} */ url) => /** @type {any} */ (module).drizzle({
                        client: createPgPool(url),
                    }),
                    adapterOf: (/** @type {any} */ db) => drizzleAdapter(db, { dialect: 'postgres', notify: true }),
                    end: (/** @type {any} */ db) => db.$client.end(),
                })),
            ...[{ version: '3.4', postgres: postgres3 }, { version: '4', postgres: postgres4 }]
                .map(({ version, postgres }) => ({
                    name: `postgres.js ${version}`,
                    createPool: (/** @type {string} */ url) => /** @type {any} */ (postgres)(url, {
                        max: 3,
                        onnotice: () => {},
                    }),
                    adapterOf: (/** @type {any} */ sql) => postgresJsAdapter(sql, { dialect: 'postgres', notify: true }),
                    end: (/** @type {any} */ sql) => sql.end({ timeout: 1 }),
                })),
        ]
    : [
            {
                name: 'mysql2',
                createPool: url => createPool({ uri: url, connectionLimit: 3 }),
                adapterOf: pool => mysql2Adapter(pool, /** @type {any} */ (dialectOptions())),
                end: pool => pool.end(),
            },
            {
                name: 'drizzle 0.45, mysql2',
                createPool: url => drizzleMysql.drizzle({ client: createPool({ uri: url, connectionLimit: 3 }) }),
                adapterOf: db => drizzleAdapter(db, dialectOptions()),
                end: db => db.$client.end(),
            },
        ];

/** @type {import('../support/test_database.js').TestDatabaseConnection} */
let database;

/** @type {unknown[]} An `error` without a listener: in an app, each ends the process */
const uncaught = [];

/** @param {unknown} error */
function onUncaught(error) {
    uncaught.push(error);
}

beforeAll(async () => {
    process.on('uncaughtException', onUncaught);
    database = await connectTestDatabase();
});

afterEach(() => {
    const [error] = uncaught.splice(0);

    if (error) {
        throw new Error('An uncaught exception: in an app, it ends the process', { cause: error });
    }
});

afterAll(async () => {
    process.removeListener('uncaughtException', onUncaught);
    await database?.close();
});

/**
 * @param {Executor} executor
 * @returns {Promise<number>} The id of its connection on the server.
 */
async function connectionId(executor) {
    const [{ id }] = await executor.query(CONNECTION_ID_SQL, []);

    return Number(id);
}

/**
 * The server ends the connection. Returns after the client had the time to notice it.
 * @param {number} id
 * @returns {Promise<void>}
 */
async function endConnection(id) {
    await database.query(isPostgres ? 'SELECT pg_terminate_backend($1)' : 'KILL ?', [id]);
    await sleep(100);
}

/**
 * @param {Adapter} inner
 * @returns {Adapter} The first 8 transactions of the queue, then each third, lose their connection after their last
 *     statement: before the COMMIT.
 */
function losingAdapter(inner) {
    let count = 0;

    return {
        ...inner,
        queueTransaction: func => inner.queueTransaction(async (executor) => {
            const result = await func(executor);

            count++;

            if (count <= 8 || count % 3 === 0) {
                await endConnection(await connectionId(executor));
            }

            return result;
        }),
    };
}

/**
 * @param {Adapter} adapter
 * @param {string} channel
 * @param {(message: string) => void} onMessage
 * @returns {Promise<() => Promise<void>>} Unlisten.
 */
async function listenOn(adapter, channel, onMessage) {
    if (!adapter.listen) {
        throw new Error('The adapter has no listen');
    }

    return adapter.listen(channel, onMessage);
}

/**
 * Waits until the condition holds.
 * @param {() => boolean | Promise<boolean>} condition
 * @returns {Promise<void>}
 */
async function waitFor(condition) {
    const deadline = Date.now() + 10_000;

    // oxlint-disable-next-line no-await-in-loop -- polls
    while (!(await condition())) {
        if (Date.now() > deadline) {
            throw new Error('waitFor: timed out');
        }

        // oxlint-disable-next-line no-await-in-loop -- polls
        await sleep(20);
    }
}

describe.each(LIBRARIES)('$name', ({ name, createPool: createLibraryPool, adapterOf, end }) => {
    /** @type {any} The queue's own */
    let queuePool;
    /** @type {any} The app's, as `connection` */
    let appPool;
    /** @type {Adapter} */
    let adapter;

    beforeAll(() => {
        queuePool = createLibraryPool(inject('databaseUrl'));
        appPool = createLibraryPool(inject('databaseUrl'));
        adapter = adapterOf(queuePool);
    });

    afterAll(async () => {
        await Promise.all([queuePool, appPool].map(pool => end(pool)));
    });

    /** @type {{ where: string, run: (func: (executor: Executor) => Promise<any>) => Promise<any> }[]} */
    const transactions = [
        { where: 'the queue\'s transaction', run: func => adapter.queueTransaction(func) },
        { where: 'a transaction on the app\'s pool', run: func => adapter.inTransaction(appPool, func) },
        {
            where: 'a READ COMMITTED transaction on the app\'s pool',
            run: async func => adapter.poolTransaction?.(appPool, func),
        },
    ];

    test.each(transactions)('$where: lost between two statements', async ({ run }) => {
        let lostId = 0;
        let after = 'not run';

        await expect(run(async (executor) => {
            lostId = await connectionId(executor);
            await endConnection(lostId);

            try {
                await connectionId(executor);
                after = 'resolved';
            } catch (error) {
                after = 'rejected';

                throw error;
            }
        })).rejects.toThrow(Error);
        await waitFor(() => after !== 'not run');
        // Longer than a turn of the event loop: postgres.js 3 fails in a timer
        await sleep(50);

        expect(after).toBe('rejected');
        await expect(run(connectionId)).resolves.not.toBe(lostId);
    });

    test.each(transactions)('$where: lost before the COMMIT', async ({ run }) => {
        let lostId = 0;

        await expect(run(async (executor) => {
            lostId = await connectionId(executor);
            await endConnection(lostId);
        })).rejects.toThrow(Error);
        await sleep(50);

        await expect(run(connectionId)).resolves.not.toBe(lostId);
    });

    test.each(transactions)('$where: lost during a statement', async ({ run }) => {
        let lostId = 0;

        await expect(run(async (executor) => {
            lostId = await connectionId(executor);

            const slow = executor.query(SLOW_SQL, []);

            await Promise.all([slow, endConnection(lostId)]);
            // MySQL and MariaDB may answer a killed SLEEP() before the connection ends
            await connectionId(executor);
        })).rejects.toThrow(Error);
        await sleep(50);

        await expect(run(connectionId)).resolves.not.toBe(lostId);
    });

    // postgres.js rejects with the loss itself, before func ends
    test.skipIf(name.startsWith('postgres.js'))('the error of func, not that of the ROLLBACK', async () => {
        await expect(adapter.queueTransaction(async (executor) => {
            await endConnection(await connectionId(executor));

            throw new Error('the first error');
        })).rejects.toThrow('the first error');
    });

    test('a runner goes on: no job is lost', async () => {
        const events = /** @type {import('../../src/types.js').SqlaneEvent[]} */ ([]);
        const prefix = `${database.tablePrefix}${LIBRARIES.findIndex(library => library.name === name)}_`;
        const sqlane = createSqlane({
            adapter: losingAdapter(adapterOf(queuePool)),
            tablePrefix: prefix,
            pollInterval: '200ms',
            onEvent: event => events.push(event),
        });

        await sqlane.schema.migrate();
        await sqlane.enqueueMany({
            connection: appPool,
            lane: limitedLane,
            jobs: Array.from({ length: 30 }, () => ({ payload: {} })),
        });
        runnerOf(sqlane, { localMaxConcurrency: 5 }).mount([handle(limitedLane, () => {})]);
        await runnerOf(sqlane).start();

        try {
            await waitFor(async () => {
                const rows = await database.query(`SELECT status FROM ${prefix}jobs WHERE status <> 'completed'`);

                return rows.length === 0;
            });
        } finally {
            await sqlane.close({ deadline: 0, mode: 'abandon' });
        }

        expect(events.some(({ type }) => type === 'error')).toBe(true);
        await expect(database.query(`SELECT id FROM ${prefix}jobs`)).resolves.toHaveLength(30);
    });

    test.runIf(isPostgres)('LISTEN: lost twice, it listens again once', async () => {
        const channel = `${database.tablePrefix}lost_ready`;
        /** @type {string[]} */
        const messages = [];
        const listenerIds = async () => (await database.query(
            'SELECT pid FROM pg_stat_activity WHERE query ILIKE $1',
            [`listen "${channel}"%`],
        )).map(({ pid }) => Number(pid));
        const unlisten = await listenOn(adapter, channel, message => messages.push(message));

        for (const round of ['first', 'second']) {
            // oxlint-disable-next-line no-await-in-loop -- one round after the other
            const [lostId] = await listenerIds();

            // oxlint-disable-next-line no-await-in-loop -- one round after the other
            await endConnection(lostId);
            // oxlint-disable-next-line no-await-in-loop -- one round after the other
            await waitFor(async () => (await listenerIds()).length > 0);
            // oxlint-disable-next-line no-await-in-loop -- one round after the other
            await database.query('SELECT pg_notify($1, $2)', [channel, round]);
            // oxlint-disable-next-line no-await-in-loop -- one round after the other
            await waitFor(() => messages.includes(round));
        }

        await unlisten();
        expect(messages).toStrictEqual(['first', 'second']);
    });
});

describe.runIf(isPostgres)('pg, the clients of the pool', () => {
    test('no listener stays on a client, and a lost one leaves the pool', async () => {
        const pool = createPgPool(inject('databaseUrl'));
        const adapter = pgAdapter(pool, { dialect: 'postgres' });
        /** @type {Set<import('pg').PoolClient>} */
        const clients = new Set();

        pool.on('connect', client => clients.add(client));

        try {
            await adapter.queueTransaction(connectionId);

            const [client] = clients;
            const counts = () => ['error', 'notification'].map(name => client.listenerCount(name));
            const before = counts();

            await adapter.queueTransaction(connectionId);
            await adapter.withConnection(connectionId);
            await expect(adapter.queueTransaction(executor => executor.query('SELECT nope', []))).rejects.toThrow('nope');

            const unlisten = await listenOn(adapter, 'lost_connection_test', () => {});

            await unlisten();

            expect(clients.size).toBe(1);
            expect(counts()).toStrictEqual(before);

            await expect(adapter.queueTransaction(async (executor) => {
                await endConnection(await connectionId(executor));
                await connectionId(executor);
            })).rejects.toMatchObject({ cause: { code: '57P01' } });

            expect(pool.totalCount).toBe(0);
        } finally {
            await pool.end();
        }
    });
});
