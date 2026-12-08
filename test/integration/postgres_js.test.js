import { setTimeout as sleep } from 'node:timers/promises';
import postgres4 from 'postgres';
import postgres3 from 'postgres-3';
import { afterAll, afterEach, beforeAll, describe, expect, inject, test } from 'vitest';
import { connectTestDatabase } from '../support/test_database.js';
import { postgresJsAdapter } from '../../src/adapters/postgres_js.js';
import { poolTransactionIsolation, readCommitted } from './helpers/isolation.js';
import { createSqlane, defineConcurrencyLimit, defineLane } from '../../src/index.js';
import { checkJobsBulk } from './helpers/jobs_bulk_checks.js';
import { checkScheduleWrites } from './helpers/schedule_write_checks.js';
import { checkJobsRead } from './helpers/jobs_read_checks.js';
import { checkForwardAndProgress, checkReplyEnd, checkReplyEnqueue } from './helpers/reply_checks.js';
import { checkSchemaChanges, checkSchemaNotReady, SCHEMA_CHANGES, SCHEMA_NOT_READY } from './helpers/schema_checks.js';
import { checkStartTimes } from './helpers/start_time_checks.js';
import { handle, testLane, runnerOf } from '../support/runners.js';

/** @typedef {import('../../src/adapters/postgres_js.js').PostgresJsConnection} PostgresJsConnection */
/** @typedef {import('../../src/types.js').Sqlane<PostgresJsConnection>} Sqlane */
/** @typedef {import('../../src/types.js').SqlaneEvent} SqlaneEvent */

/** @type {import('../support/test_database.js').TestDatabaseConnection} */
let database;
let prefixCount = 0;
/** @type {Sqlane[]} */
let instances = [];
/** @type {any[]} */
const pools = [];

beforeAll(async () => {
    database = await connectTestDatabase();
});

afterEach(async () => {
    await Promise.all(instances.map(sqlane => sqlane.close({ deadline: 0, mode: 'abandon' })));
    instances = [];
});

afterAll(async () => {
    await Promise.all(pools.map(sql => sql.end({ timeout: 1 })));
    await database?.close();
});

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

describe.runIf(inject('databaseDialect') === 'postgres').each([
    { version: '4', postgres: postgres4 },
    { version: '3.4', postgres: postgres3 },
])('postgres.js $version', ({ postgres }) => {
    /**
     * @param {object} [options]
     * @param {string} [url] Default: the test database.
     * @returns {any} A pool of postgres.js on the test database.
     */
    function createSql(options = {}, url = inject('databaseUrl')) {
        const sql = /** @type {any} */ (postgres)(url, { max: 4, onnotice: () => {}, ...options });

        pools.push(sql);

        return sql;
    }

    /** @type {any} The app's postgres.js */
    let sql;
    /** @type {any} The queue's own postgres.js */
    let queueSql;

    beforeAll(() => {
        sql = createSql();
        queueSql = createSql();
    });

    /**
     * A sqlane instance over postgres.js, on tables of its own, migrated.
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
            adapter: postgresJsAdapter(queueSql, { dialect: 'postgres' }),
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

        await expect(checkJobsRead(sqlane, sql)).resolves.toHaveLength(3);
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
            sql,
            func => sql.begin((/** @type {any} */ tx) => func(tx)),
        )).resolves.toStrictEqual(SCHEMA_NOT_READY);
    });

    test('the start time of a run: the event, JobInfo, JobRecord and its slots agree', async () => {
        const { sqlane, p, events } = await freshSqlane();

        await expect(checkStartTimes(sqlane, sql, { p, database, events })).resolves.toBeUndefined();
    });

    test('an enqueue with replyTo through the adapter: the address row, the job\'s created_at', async () => {
        const { sqlane, p } = await freshSqlane();

        await expect(checkReplyEnqueue(
            sqlane,
            sql,
            func => sql.begin((/** @type {any} */ tx) => func(tx)),
            { p, database },
        )).resolves.toBe(2);
    });

    test('the runner\'s end through the adapter: a result reply, an error reply, a refused reply', async () => {
        const { sqlane, p } = await freshSqlane();

        await expect(checkReplyEnd(sqlane, sql, { p, database })).resolves.toBeUndefined();
    });

    test('a forward and progress through the adapter: the next job takes the address, one reply; progress read '
        + 'back', async () => {
        const { sqlane, p } = await freshSqlane({ progressInterval: 20 });

        await expect(checkForwardAndProgress(sqlane, sql, { p, database })).resolves.toBeUndefined();
    });

    test('sqlane.jobs: retry, cancel and remove through the adapter', async () => {
        const { sqlane } = await freshSqlane();

        await expect(checkJobsBulk(
            sqlane,
            sql,
            func => sql.begin((/** @type {any} */ tx) => func(tx)),
        )).resolves.toBeUndefined();
    });

    test('sqlane.schedules: writes through the adapter; a refusal in its transaction leaves it usable', async () => {
        const { sqlane } = await freshSqlane();

        await expect(checkScheduleWrites(
            sqlane,
            sql,
            func => sql.begin((/** @type {any} */ tx) => func(tx)),
        )).resolves.toBeUndefined();
    });

    test('poolTransaction: a transaction of its own at READ COMMITTED on the pool; null in a transaction', async () => {
        const adapter = postgresJsAdapter(queueSql, { dialect: 'postgres' });

        // Ended with the others, after the tests
        await expect(poolTransactionIsolation(adapter, database, sql, async url => ({
            pool: createSql({}, url),
            close: async () => {},
        }))).resolves.toStrictEqual(readCommitted(database));
        await sql.begin(async (/** @type {any} */ tx) => {
            expect(adapter.poolTransaction?.(tx, async () => 1)).toBeNull();
        });
    });

    test('enqueue in sql.begin(): the job commits with it, and rolls back with it', async () => {
        const { sqlane, p } = await freshSqlane();

        await sql.begin(async (/** @type {any} */ tx) => {
            await expect(sqlane.enqueue({ connection: tx, lane: testLane('ping'), payload: { n: 1 }, dedupeKey: 'a' }))
                .resolves.toStrictEqual({ id: 'ping:a', created: true });
            await expect(statuses(p)).resolves.toStrictEqual([]);
        });
        await expect(sql.begin(async (/** @type {any} */ tx) => {
            await sqlane.enqueue({ connection: tx, lane: testLane('ping'), payload: { n: 2 }, dedupeKey: 'b' });
            throw new Error('rollback');
        })).rejects.toThrow('rollback');

        await expect(statuses(p)).resolves.toStrictEqual(['pending']);
        await expect(sqlane.enqueue({ connection: sql, lane: testLane('ping'), payload: { n: 3 }, dedupeKey: 'a' })).resolves.toMatchObject({ created: false });
    });

    test('a savepoint rolls back with the outer transaction; the pool: a transaction of its own', async () => {
        const { sqlane, p } = await freshSqlane();

        await expect(sql.begin(async (/** @type {any} */ tx) => {
            await tx.savepoint(async (/** @type {any} */ inner) => {
                await sqlane.enqueue({ connection: inner, lane: testLane('ping'), payload: {}, dedupeKey: 'rolled_back' });
            });
            throw new Error('outer rollback');
        })).rejects.toThrow('outer rollback');
        await sqlane.enqueueMany({ connection: sql, lane: testLane('ping'), jobs: [{ payload: { n: 1 } }, { payload: { n: 2 } }] });

        await expect(statuses(p)).resolves.toStrictEqual(['pending', 'pending']);
    });

    test('drain: retries, global limits, a failure job and the stats', async () => {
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
        const payloads = [];

        runnerOf(sqlane).mount([handle(report, ({ payload }) => {
            payloads.push(payload);
        })]);
        runnerOf(sqlane).mount([handle(failing, () => {
            throw new Error('always');
        })]);
        runnerOf(sqlane).mount([handle(reportFailed, ({ payload }) => {
            payloads.push(payload.job.lane);
        })]);
        await sqlane.enqueueMany({
            connection: sql,
            lane: report,
            jobs: [{ payload: { id: 1 } }, { payload: { id: 1 } }],
        });
        await sqlane.enqueue({ connection: sql, lane: failing, payload: {} });

        await expect(runnerOf(sqlane).drain({ includeDelayed: true }))
            .resolves.toStrictEqual({ completed: 3, retried: 1, failed: 1 });
        expect(payloads).toStrictEqual([{ id: 1 }, { id: 1 }, 'failing']);
        await expect(sqlane.lanes.stats()).resolves.toMatchObject({ lanes: [
            { lane: 'failing', pending: 0, failed: 1, completed: 0 },
            { lane: 'report', pending: 0, completed: 2 },
            { lane: 'report_failed', pending: 0, completed: 1 },
        ] });
        expect((await statuses(p)).toSorted()).toStrictEqual(['completed', 'completed', 'completed', 'failed']);
    });

    test('notify: another process wakes at the commit of the transaction', async () => {
        const { sqlane: producer, p } = await freshSqlane({ adapter: postgresJsAdapter(queueSql, { dialect: 'postgres', notify: true }) });
        const { sqlane: worker, events } = await freshSqlane({
            adapter: postgresJsAdapter(queueSql, { dialect: 'postgres', notify: true }),
            pollInterval: '10s',
        }, p);

        runnerOf(worker).mount([handle('ping', () => {})]);
        await runnerOf(worker).start();
        await sleep(200);
        await sql.begin(async (/** @type {any} */ tx) => {
            await producer.enqueue({ connection: tx, lane: testLane('ping'), payload: {} });
            // The re-probes of the producer are for its own process: they cannot wake the worker
            await sleep(300);
        });

        const committedAt = Date.now();

        await waitFor(() => events.some(event => event.type === 'claimed'));
        expect(Date.now() - committedAt).toBeLessThan(150);
    });

    test('a transform of results: an error for the queue\'s postgres.js, none for the app\'s', async () => {
        const camel = createSql({ transform: /** @type {any} */ (postgres).camel });

        expect(() => postgresJsAdapter(camel, { dialect: 'postgres' })).toThrow('must not transform results');

        const { sqlane, p } = await freshSqlane();

        await camel.begin(async (/** @type {any} */ tx) => {
            await expect(sqlane.enqueue({ connection: tx, lane: testLane('ping'), payload: { someKey: 1 }, dedupeKey: 'a' }))
                .resolves.toStrictEqual({ id: 'ping:a', created: true });
        });
        await expect(statuses(p)).resolves.toStrictEqual(['pending']);
    });

    test('a transform of results: the bulk methods on the app\'s postgres.js, its pool and its transaction', async () => {
        const camel = createSql({ transform: /** @type {any} */ (postgres).camel });
        const { sqlane } = await freshSqlane();

        await expect(checkJobsBulk(
            sqlane,
            camel,
            func => camel.begin((/** @type {any} */ tx) => func(tx)),
        )).resolves.toBeUndefined();
    });
});
