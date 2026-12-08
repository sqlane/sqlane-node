import { setTimeout as sleep } from 'node:timers/promises';
import * as typeorm1 from 'typeorm';
import * as typeorm03 from 'typeorm-0.3';
import { afterAll, afterEach, beforeAll, describe, expect, inject, test } from 'vitest';
import { connectTestDatabase } from '../support/test_database.js';
import { checkSchedules } from './helpers/schedule_checks.js';
import { typeOrmAdapter } from '../../src/adapters/typeorm.js';
import { createSqlane, defineConcurrencyLimit, defineLane } from '../../src/index.js';
import { poolTransactionIsolation, readCommitted, readsAcrossCommit } from './helpers/isolation.js';
import { dialectOptions } from './helpers/test_adapter.js';
import { checkJobsBulk } from './helpers/jobs_bulk_checks.js';
import { checkScheduleWrites } from './helpers/schedule_write_checks.js';
import { checkJobsRead } from './helpers/jobs_read_checks.js';
import { checkForwardAndProgress, checkReplyEnd, checkReplyEnqueue } from './helpers/reply_checks.js';
import { checkSchemaChanges, checkSchemaNotReady, SCHEMA_CHANGES, SCHEMA_NOT_READY } from './helpers/schema_checks.js';
import { checkStartTimes } from './helpers/start_time_checks.js';
import { handle, testLane, runnerOf } from '../support/runners.js';

/** @typedef {import('../../src/types.js').Sqlane<any>} Sqlane */
/** @typedef {import('../../src/types.js').SqlaneEvent} SqlaneEvent */

/** @type {import('../support/test_database.js').TestDatabaseConnection} */
let database;
let prefixCount = 0;
/** @type {Sqlane[]} */
let instances = [];
/** @type {any[]} */
const dataSources = [];

beforeAll(async () => {
    database = await connectTestDatabase();
});

afterEach(async () => {
    await Promise.all(instances.map(sqlane => sqlane.close({ deadline: 0, mode: 'abandon' })));
    instances = [];
});

afterAll(async () => {
    await Promise.all(dataSources.map(dataSource => dataSource.destroy()));
    await database?.close();
});

/**
 * An initialized DataSource on the test database.
 * @param {any} module The module of TypeORM.
 * @param {string} [url] Default: the test database.
 * @returns {Promise<any>}
 */
async function createDataSource(module, url = inject('databaseUrl')) {
    const dialect = inject('databaseDialect');
    const isMysql = dialect !== 'postgres';
    const dataSource = new module.DataSource({
        type: dialect,
        url,
        ...(isMysql ? { connectorPackage: 'mysql2', extra: { connectionLimit: 4 } } : { extra: { max: 4 } }),
        logging: false,
    });

    await dataSource.initialize();
    dataSources.push(dataSource);

    return dataSource;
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

describe.each([
    { version: '1.x', module: typeorm1 },
    { version: '0.3', module: typeorm03 },
])('typeorm $version', ({ module }) => {
    /** @type {any} The app's DataSource */
    let dataSource;
    /** @type {any} The queue's own DataSource */
    let queueDataSource;

    beforeAll(async () => {
        dataSource = await createDataSource(module);
        queueDataSource = await createDataSource(module);
    });

    /**
     * A sqlane instance over TypeORM, on tables of its own, migrated.
     * @param {Partial<import('../../src/types.js').SqlaneOptions<any>>} [options]
     * @returns {Promise<{ sqlane: Sqlane, p: string, events: SqlaneEvent[] }>}
     */
    async function freshSqlane(options = {}) {
        prefixCount++;

        const p = `${database.tablePrefix}${prefixCount}_`;
        /** @type {SqlaneEvent[]} */
        const events = [];
        const sqlane = createSqlane({
            adapter: typeOrmAdapter(queueDataSource, dialectOptions()),
            tablePrefix: p,
            onEvent: event => events.push(event),
            ...options,
        });

        instances.push(sqlane);
        await sqlane.schema.migrate();

        return { sqlane, p, events };
    }

    test('schedules: start() without the table asks for schema.migrate(); a slot adds its job', async () => {
        const { sqlane, p } = await freshSqlane();

        await expect(checkSchedules(sqlane, p, database)).resolves.toMatch(/^tick:schedule:k:\d{4}-/);
    });

    test('sqlane.jobs: get and list through the adapter', async () => {
        const { sqlane } = await freshSqlane();

        await expect(checkJobsRead(sqlane, dataSource)).resolves.toHaveLength(3);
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
            dataSource,
            func => dataSource.transaction((/** @type {any} */ manager) => func(manager)),
        )).resolves.toStrictEqual(SCHEMA_NOT_READY);
    });

    test('the start time of a run: the event, JobInfo, JobRecord and its slots agree', async () => {
        const { sqlane, p, events } = await freshSqlane();

        await expect(checkStartTimes(sqlane, dataSource, { p, database, events })).resolves.toBeUndefined();
    });

    test('an enqueue with replyTo through the adapter: the address row, the job\'s created_at', async () => {
        const { sqlane, p } = await freshSqlane();

        await expect(checkReplyEnqueue(
            sqlane,
            dataSource,
            func => dataSource.transaction((/** @type {any} */ manager) => func(manager)),
            { p, database },
        )).resolves.toBe(2);
    });

    test('the runner\'s end through the adapter: a result reply, an error reply, a refused reply', async () => {
        const { sqlane, p } = await freshSqlane();

        await expect(checkReplyEnd(sqlane, dataSource, { p, database })).resolves.toBeUndefined();
    });

    test('a forward and progress through the adapter: the next job takes the address, one reply; progress read '
        + 'back', async () => {
        const { sqlane, p } = await freshSqlane({ progressInterval: 20 });

        await expect(checkForwardAndProgress(sqlane, dataSource, { p, database })).resolves.toBeUndefined();
    });

    test('sqlane.jobs: retry, cancel and remove through the adapter', async () => {
        const { sqlane } = await freshSqlane();

        await expect(checkJobsBulk(
            sqlane,
            dataSource,
            func => dataSource.transaction((/** @type {any} */ manager) => func(manager)),
        )).resolves.toBeUndefined();
    });

    test('sqlane.schedules: writes through the adapter; a refusal in its transaction leaves it usable', async () => {
        const { sqlane } = await freshSqlane();

        await expect(checkScheduleWrites(
            sqlane,
            dataSource,
            func => dataSource.transaction((/** @type {any} */ manager) => func(manager)),
        )).resolves.toBeUndefined();
    });

    test('the queue transaction is READ COMMITTED', async () => {
        await expect(readsAcrossCommit(typeOrmAdapter(queueDataSource, dialectOptions()), database))
            .resolves.toStrictEqual([0, 1]);
    });

    test('poolTransaction: a transaction of its own at READ COMMITTED on a pool; null in a transaction', async () => {
        const adapter = typeOrmAdapter(queueDataSource, dialectOptions());

        // Destroyed with the others, after the tests
        await expect(poolTransactionIsolation(adapter, database, dataSource, async url => ({
            pool: await createDataSource(module, url),
            close: async () => {},
        })))
            .resolves.toStrictEqual(readCommitted(database));
        await dataSource.transaction(async (/** @type {any} */ manager) => {
            expect(adapter.poolTransaction?.(manager, async () => 1)).toBeNull();
        });
    });

    test('enqueue with the EntityManager of a transaction: the job commits with it, and rolls back with it', async () => {
        const { sqlane, p } = await freshSqlane();

        await dataSource.transaction(async (/** @type {any} */ manager) => {
            await expect(sqlane.enqueue({ connection: manager, lane: testLane('ping'), payload: { n: 1 }, dedupeKey: 'a' }))
                .resolves.toStrictEqual({ id: 'ping:a', created: true });
            await expect(statuses(p)).resolves.toStrictEqual([]);
        });
        await expect(dataSource.transaction(async (/** @type {any} */ manager) => {
            await sqlane.enqueue({ connection: manager, lane: testLane('ping'), payload: { n: 2 }, dedupeKey: 'b' });
            throw new Error('rollback');
        })).rejects.toThrow('rollback');

        await expect(statuses(p)).resolves.toStrictEqual(['pending']);
        await expect(sqlane.enqueue({ connection: dataSource, lane: testLane('ping'), payload: { n: 3 }, dedupeKey: 'a' }))
            .resolves.toMatchObject({ created: false });
    });

    test('a DataSource and its manager: a transaction of their own', async () => {
        const { sqlane, p } = await freshSqlane();

        await sqlane.enqueue({ connection: dataSource, lane: testLane('ping'), payload: {} });
        await sqlane.enqueueMany({ connection: dataSource.manager, lane: testLane('ping'), jobs: [{ payload: { n: 1 } }, { payload: { n: 2 } }] });
        await expect(statuses(p)).resolves.toStrictEqual(['pending', 'pending', 'pending']);
    });

    test('the commit wakes the worker at once: the job does not wait for a re-probe', async () => {
        const { sqlane, events } = await freshSqlane({ pollInterval: '10s' });

        runnerOf(sqlane).mount([handle('ping', () => {})]);
        await runnerOf(sqlane).start();
        await sleep(100);
        await dataSource.transaction(async (/** @type {any} */ manager) => {
            await sqlane.enqueue({ connection: manager, lane: testLane('ping'), payload: {} });
            // The re-probes after the enqueue: 20, 50, 100, 200, then 500 ms
            await sleep(300);
        });

        const committedAt = Date.now();

        await waitFor(() => events.some(event => event.type === 'claimed'));
        expect(Date.now() - committedAt).toBeLessThan(150);
    });

    test('a QueryRunner, with a savepoint: the job runs after the outer commit, never after an outer rollback', async () => {
        const { sqlane, p, events } = await freshSqlane({ pollInterval: '10s' });
        const rolledBack = dataSource.createQueryRunner();
        const committed = dataSource.createQueryRunner();

        runnerOf(sqlane).mount([handle('ping', () => {})]);
        await runnerOf(sqlane).start();

        try {
            await rolledBack.startTransaction();
            await rolledBack.startTransaction();
            await sqlane.enqueue({ connection: rolledBack, lane: testLane('ping'), payload: {}, dedupeKey: 'rolled_back' });
            // The release of the savepoint: not the commit
            await rolledBack.commitTransaction();
            await rolledBack.rollbackTransaction();

            await committed.startTransaction();
            await committed.startTransaction();
            await sqlane.enqueue({ connection: committed, lane: testLane('ping'), payload: {}, dedupeKey: 'committed' });
            await committed.commitTransaction();
            await committed.commitTransaction();
        } finally {
            await rolledBack.release();
            await committed.release();
        }

        await waitFor(() => events.some(event => event.type === 'completed'));
        await expect(statuses(p)).resolves.toStrictEqual(['completed']);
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
            connection: dataSource,
            lane: report,
            jobs: [{ payload: { id: 1 } }, { payload: { id: 1 } }],
        });
        await sqlane.enqueue({ connection: dataSource, lane: failing, payload: {} });

        await expect(runnerOf(sqlane).drain({ includeDelayed: true }))
            .resolves.toStrictEqual({ completed: 3, retried: 1, failed: 1 });
        expect(failures).toStrictEqual(['failing']);
        await expect(sqlane.lanes.stats()).resolves.toMatchObject({ lanes: [
            { lane: 'failing', pending: 0, failed: 1, completed: 0 },
            { lane: 'report', pending: 0, completed: 2 },
            { lane: 'report_failed', pending: 0, completed: 1 },
        ] });
        expect((await statuses(p)).toSorted()).toStrictEqual(['completed', 'completed', 'completed', 'failed']);
    });
});
