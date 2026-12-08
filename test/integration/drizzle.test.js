import { setTimeout as sleep } from 'node:timers/promises';
import * as drizzle1Mysql from 'drizzle-orm-1/mysql2';
import * as drizzle1Pg from 'drizzle-orm-1/node-postgres';
import * as drizzle1PgJs from 'drizzle-orm-1/postgres-js';
import * as drizzleMysql from 'drizzle-orm/mysql2';
import * as drizzlePg from 'drizzle-orm/node-postgres';
import * as drizzlePgJs from 'drizzle-orm/postgres-js';
import { createPool } from 'mysql2/promise';
import { Pool } from 'pg';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, describe, expect, inject, test } from 'vitest';
import { connectTestDatabase } from '../support/test_database.js';
import { dialectOptions } from './helpers/test_adapter.js';
import { drizzleAdapter } from '../../src/adapters/drizzle.js';
import { createSqlane, defineConcurrencyLimit, defineLane } from '../../src/index.js';
import { poolTransactionIsolation, readCommitted, readsAcrossCommit } from './helpers/isolation.js';
import { checkJobsBulk } from './helpers/jobs_bulk_checks.js';
import { checkScheduleWrites } from './helpers/schedule_write_checks.js';
import { checkJobsRead } from './helpers/jobs_read_checks.js';
import { checkForwardAndProgress, checkReplyEnd, checkReplyEnqueue } from './helpers/reply_checks.js';
import { checkSchemaChanges, checkSchemaNotReady, SCHEMA_CHANGES, SCHEMA_NOT_READY } from './helpers/schema_checks.js';
import { checkStartTimes } from './helpers/start_time_checks.js';
import { handle, testLane, runnerOf } from '../support/runners.js';

/** @typedef {import('../../src/adapters/drizzle.js').DrizzleConnection} DrizzleConnection */
/** @typedef {import('../../src/types.js').Sqlane<DrizzleConnection>} Sqlane */
/** @typedef {import('../../src/types.js').SqlaneEvent} SqlaneEvent */
/** @typedef {(options: { client: any }) => any} DrizzleFactory */

/** @type {import('../support/test_database.js').TestDatabaseConnection} */
let database;
let prefixCount = 0;
/** @type {Sqlane[]} */
let instances = [];
/** @type {{ end: () => Promise<void> }[]} */
const pools = [];

beforeAll(async () => {
    database = await connectTestDatabase();
});

afterEach(async () => {
    await Promise.all(instances.map(sqlane => sqlane.close({ deadline: 0, mode: 'abandon' })));
    instances = [];
});

afterAll(async () => {
    await Promise.all(pools.map(pool => pool.end()));
    await database?.close();
});

/**
 * A Drizzle database on a pool of its own.
 * @param {{ mysql: DrizzleFactory, postgres: DrizzleFactory }} factories
 * @param {boolean} postgresJs PostgreSQL through postgres.js, not node-postgres.
 * @param {string} [url] Default: the test database.
 * @returns {DrizzleConnection}
 */
function createDb(factories, postgresJs, url = inject('databaseUrl')) {
    const isMysql = inject('databaseDialect') !== 'postgres';
    if (isMysql) {
        const pool = createPool({ uri: url, connectionLimit: 4 });

        pools.push(pool);

        return factories.mysql({ client: pool });
    }

    const pool = postgresJs
        ? postgres(url, { max: 4, onnotice: () => {} })
        : new Pool({ connectionString: url, max: 4 });

    pools.push(pool);

    return factories.postgres({ client: pool });
}

/**
 * @param {string} p
 * @returns {Promise<string[]>} The statuses, in the order of the ids.
 */
async function statuses(p) {
    return (await database.query(`SELECT status FROM ${p}jobs ORDER BY id`)).map(row => String(row.status));
}

/**
 * Waits until the condition holds.
 * @param {() => boolean} condition
 * @returns {Promise<void>}
 */
async function waitFor(condition) {
    const deadline = Date.now() + 5000;

    // oxlint-disable-next-line no-await-in-loop -- polls
    while (!condition()) {
        if (Date.now() > deadline) {
            throw new Error('waitFor: timed out');
        }

        // oxlint-disable-next-line no-await-in-loop -- polls
        await sleep(10);
    }
}

const isPostgres = inject('databaseDialect') === 'postgres';

describe.each([
    { version: '0.45', factories: { mysql: drizzleMysql.drizzle, postgres: drizzlePg.drizzle }, postgresJs: false },
    { version: '1.0 rc', factories: { mysql: drizzle1Mysql.drizzle, postgres: drizzle1Pg.drizzle }, postgresJs: false },
    // postgres.js: PostgreSQL only
    ...[
        { version: '0.45, postgres.js', factories: { postgres: drizzlePgJs.drizzle }, postgresJs: true },
        { version: '1.0 rc, postgres.js', factories: { postgres: drizzle1PgJs.drizzle }, postgresJs: true },
    ].filter(() => isPostgres),
])('drizzle $version', ({ factories, postgresJs }) => {
    /** @type {DrizzleConnection} The app's Drizzle */
    let db;
    /** @type {DrizzleConnection} The queue's own Drizzle */
    let queueDb;

    beforeAll(() => {
        db = createDb(/** @type {any} */ (factories), postgresJs);
        queueDb = createDb(/** @type {any} */ (factories), postgresJs);
    });

    /**
     * A sqlane instance over Drizzle, on tables of its own, migrated.
     * @param {Partial<import('../../src/types.js').SqlaneOptions<any>>} [options]
     * @param {string} [prefix] The tables of another instance.
     * @returns {Promise<{ sqlane: Sqlane, p: string, events: SqlaneEvent[] }>}
     */
    async function freshSqlane(options = {}, prefix = undefined) {
        prefixCount++;

        const p = prefix ?? `${database.tablePrefix}${prefixCount}_`;
        /** @type {SqlaneEvent[]} */
        const events = [];
        const sqlane = createSqlane({
            adapter: drizzleAdapter(queueDb, dialectOptions()),
            tablePrefix: p,
            onEvent: event => events.push(event),
            ...options,
        });

        instances.push(sqlane);
        await sqlane.schema.migrate();

        return { sqlane, p, events };
    }

    test('sqlane.jobs: get and list through the adapter', async () => {
        const { sqlane } = await freshSqlane();

        await expect(checkJobsRead(sqlane, db)).resolves.toHaveLength(3);
    });

    test('the schema through the adapter: rollback(), migrate() again, drop()', async () => {
        const { sqlane, p } = await freshSqlane();

        await expect(checkSchemaChanges(sqlane, p)).resolves.toStrictEqual(SCHEMA_CHANGES);
    });

    test('without the tables: enqueue, in a transaction too, and jobs.get reject with a SchemaNotReadyError, the error '
        + 'of the driver as its cause', async () => {
        const { sqlane } = await freshSqlane();

        await expect(checkSchemaNotReady(
            sqlane,
            db,
            func => db.transaction(tx => func(tx)),
        )).resolves.toStrictEqual(SCHEMA_NOT_READY);
    });

    test('the start time of a run: the event, JobInfo, JobRecord and its slots agree', async () => {
        const { sqlane, p, events } = await freshSqlane();

        await expect(checkStartTimes(sqlane, db, { p, database, events })).resolves.toBeUndefined();
    });

    test('an enqueue with replyTo through the adapter: the address row, the job\'s created_at', async () => {
        const { sqlane, p } = await freshSqlane();

        await expect(checkReplyEnqueue(
            sqlane,
            db,
            func => db.transaction(tx => func(tx)),
            { p, database },
        )).resolves.toBe(2);
    });

    test('the runner\'s end through the adapter: a result reply, an error reply, a refused reply', async () => {
        const { sqlane, p } = await freshSqlane();

        await expect(checkReplyEnd(sqlane, db, { p, database })).resolves.toBeUndefined();
    });

    test('a forward and progress through the adapter: the next job takes the address, one reply; progress read '
        + 'back', async () => {
        const { sqlane, p } = await freshSqlane({ progressInterval: 20 });

        await expect(checkForwardAndProgress(sqlane, db, { p, database })).resolves.toBeUndefined();
    });

    test('sqlane.jobs: retry, cancel and remove through the adapter', async () => {
        const { sqlane } = await freshSqlane();

        await expect(checkJobsBulk(
            sqlane,
            db,
            func => db.transaction(tx => func(tx)),
        )).resolves.toBeUndefined();
    });

    test('sqlane.schedules: writes through the adapter; a refusal in its transaction leaves it usable', async () => {
        const { sqlane } = await freshSqlane();

        await expect(checkScheduleWrites(
            sqlane,
            db,
            func => db.transaction(tx => func(tx)),
        )).resolves.toBeUndefined();
    });

    test('the queue transaction is READ COMMITTED', async () => {
        await expect(readsAcrossCommit(drizzleAdapter(queueDb, dialectOptions()), database))
            .resolves.toStrictEqual([0, 1]);
    });

    test('poolTransaction: a transaction of its own at READ COMMITTED on a pool; null in a transaction', async () => {
        const adapter = drizzleAdapter(queueDb, dialectOptions());

        // Ended with the others, after the tests
        await expect(poolTransactionIsolation(adapter, database, db, async url => ({
            pool: createDb(/** @type {any} */ (factories), postgresJs, url),
            close: async () => {},
        })))
            .resolves.toStrictEqual(readCommitted(database));
        await db.transaction(async (/** @type {any} */ tx) => {
            expect(adapter.poolTransaction?.(tx, async () => 1)).toBeNull();
        });
    });

    test('enqueue in a transaction: the job commits with it, and rolls back with it', async () => {
        const { sqlane, p } = await freshSqlane();

        await db.transaction(async (tx) => {
            await expect(sqlane.enqueue({ connection: tx, lane: testLane('ping'), payload: { n: 1 }, dedupeKey: 'a' }))
                .resolves.toStrictEqual({ id: 'ping:a', created: true });
            await expect(statuses(p)).resolves.toStrictEqual([]);
        });
        await expect(db.transaction(async (tx) => {
            await sqlane.enqueue({ connection: tx, lane: testLane('ping'), payload: { n: 2 }, dedupeKey: 'b' });
            throw new Error('rollback');
        })).rejects.toThrow('rollback');

        await expect(statuses(p)).resolves.toStrictEqual(['pending']);
        await expect(sqlane.enqueue({ connection: db, lane: testLane('ping'), payload: { n: 3 }, dedupeKey: 'a' })).resolves.toMatchObject({ created: false });
    });

    test('a nested transaction rolls back with the outer one; a database: a transaction of its own', async () => {
        const { sqlane, p } = await freshSqlane();

        await expect(db.transaction(async (outer) => {
            await outer.transaction(async (/** @type {DrizzleConnection} */ inner) => {
                await sqlane.enqueue({ connection: inner, lane: testLane('ping'), payload: {}, dedupeKey: 'rolled_back' });
            });
            throw new Error('outer rollback');
        })).rejects.toThrow('outer rollback');
        await sqlane.enqueueMany({ connection: db, lane: testLane('ping'), jobs: [{ payload: { n: 1 } }, { payload: { n: 2 } }] });

        await expect(statuses(p)).resolves.toStrictEqual(['pending', 'pending']);
    });

    test('drain: retries, global limits and a failure job', async () => {
        const reportLimit = defineConcurrencyLimit({ name: 'r', max: 1 });
        const report = defineLane({
            name: 'report',
            globalConcurrencyLimits: ({ payload }) => [reportLimit.key(payload.id)],
            timeout: '5s',
        });
        const reportFailed = defineLane({ name: 'report_failed' });
        const failing = defineLane({
            name: 'failing',
            maxAttempts: 2,
            backoff: { type: 'fixed', delay: 10, jitter: 0 },
            failureLane: reportFailed,
        });
        const { sqlane, p } = await freshSqlane();
        /** @type {unknown[]} */
        const failures = [];

        runnerOf(sqlane).mount([handle(report, () => {})]);
        runnerOf(sqlane).mount([handle(failing, () => {
            throw new Error('always');
        })]);
        runnerOf(sqlane).mount([handle(reportFailed, ({ payload }) => {
            failures.push(payload.job.lane);
        })]);
        await sqlane.enqueueMany({
            connection: db,
            lane: report,
            jobs: [{ payload: { id: 1 } }, { payload: { id: 1 } }],
        });
        await sqlane.enqueue({ connection: db, lane: failing, payload: {} });

        await expect(runnerOf(sqlane).drain({ includeDelayed: true }))
            .resolves.toStrictEqual({ completed: 3, retried: 1, failed: 1 });
        expect(failures).toStrictEqual(['failing']);
        expect((await statuses(p)).toSorted()).toStrictEqual(['completed', 'completed', 'completed', 'failed']);
    });

    test.runIf(inject('databaseDialect') === 'postgres')('notify: another process wakes on the commit', async () => {
        const { sqlane: producer, p } = await freshSqlane({ adapter: drizzleAdapter(queueDb, { dialect: 'postgres', notify: true }) });
        const { sqlane: worker, events } = await freshSqlane({
            adapter: drizzleAdapter(queueDb, { dialect: 'postgres', notify: true }),
            pollInterval: '10s',
        }, p);

        runnerOf(worker).mount([handle('ping', () => {})]);
        await runnerOf(worker).start();
        await sleep(200);
        await db.transaction(async (tx) => {
            await producer.enqueue({ connection: tx, lane: testLane('ping'), payload: {} });
        });

        const committedAt = Date.now();

        await waitFor(() => events.some(event => event.type === 'claimed'));
        expect(Date.now() - committedAt).toBeLessThan(1000);
    });
});
