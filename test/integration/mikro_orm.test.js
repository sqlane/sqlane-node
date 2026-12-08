import { setTimeout as sleep } from 'node:timers/promises';
import { MikroORM as MariaDbMikroORM } from '@mikro-orm/mariadb';
import { MikroORM as MySqlMikroORM } from '@mikro-orm/mysql';
import { MikroORM as PostgreSqlMikroORM } from '@mikro-orm/postgresql';
import {
    MariaDbMikroORM as MariaDbMikroORM6,
    MySqlMikroORM as MySqlMikroORM6,
    PostgreSqlMikroORM as PostgreSqlMikroORM6,
} from '../mikro_orm_6/index.js';
import { afterAll, afterEach, beforeAll, describe, expect, inject, test } from 'vitest';
import { connectTestDatabase } from '../support/test_database.js';
import { mikroOrmAdapter } from '../../src/adapters/mikro_orm.js';
import { createSqlane, defineConcurrencyLimit, defineLane } from '../../src/index.js';
import { poolTransactionIsolation, readCommitted, readsAcrossCommit } from './helpers/isolation.js';
import { preparedAfterAJob } from './helpers/prepared_statements.js';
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
const orms = [];

beforeAll(async () => {
    database = await connectTestDatabase();
});

afterEach(async () => {
    await Promise.all(instances.map(sqlane => sqlane.close({ deadline: 0, mode: 'abandon' })));
    instances = [];
});

afterAll(async () => {
    await Promise.all(orms.map(orm => orm.close()));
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

/**
 * The drivers of MikroORM for the database: MariaDB through @mikro-orm/mysql and through @mikro-orm/mariadb.
 * @param {string} version
 * @param {{ mysql: any, mariadb: any, postgres: any }} orms The MikroORM class of each driver.
 * @returns {{ version: string, driver: string, MikroORM: any }[]}
 */
function casesOf(version, { mysql, mariadb, postgres }) {
    const byDialect = {
        mysql: [{ driver: 'mysql', MikroORM: mysql }],
        mariadb: [{ driver: 'mysql', MikroORM: mysql }, { driver: 'mariadb', MikroORM: mariadb }],
        postgres: [{ driver: 'postgresql', MikroORM: postgres }],
    };

    return byDialect[inject('databaseDialect')].map(({ driver, MikroORM }) => ({ version, driver, MikroORM }));
}

describe.each([
    ...casesOf('7', { mysql: MySqlMikroORM, mariadb: MariaDbMikroORM, postgres: PostgreSqlMikroORM }),
    ...casesOf('6', { mysql: MySqlMikroORM6, mariadb: MariaDbMikroORM6, postgres: PostgreSqlMikroORM6 }),
])('mikro-orm $version, @mikro-orm/$driver', ({ MikroORM }) => {
    const dialect = inject('databaseDialect');
    /** @type {any} The app's MikroORM */
    let orm;
    /** @type {any} The queue's own MikroORM */
    let queueOrm;

    /**
     * @param {number} [max] The connections of its pool. Default: 4.
     * @param {string} [url] Default: the test database.
     * @returns {Promise<any>} An initialized MikroORM on the test database.
     */
    async function createOrm(max = 4, url = inject('databaseUrl')) {
        const created = await MikroORM.init({
            clientUrl: url,
            entities: [],
            discovery: { warnWhenNoEntities: false },
            pool: { min: 0, max },
        });

        orms.push(created);

        return created;
    }

    beforeAll(async () => {
        orm = await createOrm();
        queueOrm = await createOrm();
    });

    /**
     * A sqlane instance over MikroORM, on tables of its own, migrated.
     * @param {Partial<import('../../src/types.js').SqlaneOptions<any>>} [options]
     * @returns {Promise<{ sqlane: Sqlane, p: string, events: SqlaneEvent[] }>}
     */
    async function freshSqlane(options = {}) {
        prefixCount++;

        const p = `${database.tablePrefix}${prefixCount}_`;
        /** @type {SqlaneEvent[]} */
        const events = [];
        const sqlane = createSqlane({
            adapter: mikroOrmAdapter(queueOrm.em, { dialect }),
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

        await expect(checkJobsRead(sqlane, orm.em)).resolves.toHaveLength(3);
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
            orm.em,
            func => orm.em.transactional((/** @type {any} */ em) => func(em)),
        )).resolves.toStrictEqual(SCHEMA_NOT_READY);
    });

    test('the start time of a run: the event, JobInfo, JobRecord and its slots agree', async () => {
        const { sqlane, p, events } = await freshSqlane();

        await expect(checkStartTimes(sqlane, orm.em, { p, database, events })).resolves.toBeUndefined();
    });

    test('an enqueue with replyTo through the adapter: the address row, the job\'s created_at', async () => {
        const { sqlane, p } = await freshSqlane();

        await expect(checkReplyEnqueue(
            sqlane,
            orm.em,
            func => orm.em.transactional((/** @type {any} */ em) => func(em)),
            { p, database },
        )).resolves.toBe(2);
    });

    test('the runner\'s end through the adapter: a result reply, an error reply, a refused reply', async () => {
        const { sqlane, p } = await freshSqlane();

        await expect(checkReplyEnd(sqlane, orm.em, { p, database })).resolves.toBeUndefined();
    });

    test('a forward and progress through the adapter: the next job takes the address, one reply; progress read '
        + 'back', async () => {
        const { sqlane, p } = await freshSqlane({ progressInterval: 20 });

        await expect(checkForwardAndProgress(sqlane, orm.em, { p, database })).resolves.toBeUndefined();
    });

    test('sqlane.jobs: retry, cancel and remove through the adapter', async () => {
        const { sqlane } = await freshSqlane();

        await expect(checkJobsBulk(
            sqlane,
            orm.em,
            func => orm.em.transactional((/** @type {any} */ em) => func(em)),
        )).resolves.toBeUndefined();
    });

    test('sqlane.schedules: writes through the adapter; a refusal in its transaction leaves it usable', async () => {
        const { sqlane } = await freshSqlane();

        await expect(checkScheduleWrites(
            sqlane,
            orm.em,
            func => orm.em.transactional((/** @type {any} */ em) => func(em)),
        )).resolves.toBeUndefined();
    });

    test('the queue transaction is READ COMMITTED', async () => {
        await expect(readsAcrossCommit(mikroOrmAdapter(queueOrm.em, { dialect }), database))
            .resolves.toStrictEqual([0, 1]);
    });

    test('poolTransaction: a transaction of its own at READ COMMITTED on a pool; null in a transaction', async () => {
        const adapter = mikroOrmAdapter(queueOrm.em, { dialect });

        // Closed with the others, after the tests
        await expect(poolTransactionIsolation(adapter, database, orm.em, async url => ({
            pool: (await createOrm(4, url)).em,
            close: async () => {},
        })))
            .resolves.toStrictEqual(readCommitted(database));
        await orm.em.transactional(async (/** @type {any} */ em) => {
            expect(adapter.poolTransaction?.(em, async () => 1)).toBeNull();
        });
    });

    test.runIf(dialect === 'postgres')('prepare: the queue transaction is READ COMMITTED', async () => {
        await expect(readsAcrossCommit(mikroOrmAdapter(queueOrm.em, { dialect, prepare: true }), database))
            .resolves.toStrictEqual([0, 1]);
    });

    test('enqueue with the EntityManager of a transaction: the job commits with it, and rolls back with it', async () => {
        const { sqlane, p } = await freshSqlane();

        await orm.em.transactional(async (/** @type {any} */ em) => {
            await expect(sqlane.enqueue({ connection: em, lane: testLane('ping'), payload: { n: 1 }, dedupeKey: 'a' }))
                .resolves.toStrictEqual({ id: 'ping:a', created: true });
            await expect(statuses(p)).resolves.toStrictEqual([]);
        });
        await expect(orm.em.transactional(async (/** @type {any} */ em) => {
            await sqlane.enqueue({ connection: em, lane: testLane('ping'), payload: { n: 2 }, dedupeKey: 'b' });
            throw new Error('rollback');
        })).rejects.toThrow('rollback');

        await expect(statuses(p)).resolves.toStrictEqual(['pending']);
        await expect(sqlane.enqueue({ connection: orm.em, lane: testLane('ping'), payload: { n: 3 }, dedupeKey: 'a' }))
            .resolves.toMatchObject({ created: false });
    });

    test('the global EntityManager inside em.transactional(): its transaction', async () => {
        const { sqlane, p } = await freshSqlane();

        await expect(orm.em.transactional(async () => {
            await sqlane.enqueue({ connection: orm.em, lane: testLane('ping'), payload: {}, dedupeKey: 'rolled_back' });
            throw new Error('rollback');
        })).rejects.toThrow('rollback');
        await orm.em.transactional(async () => {
            await sqlane.enqueue({ connection: orm.em, lane: testLane('ping'), payload: {}, dedupeKey: 'committed' });
            await expect(statuses(p)).resolves.toStrictEqual([]);
        });

        await expect(statuses(p)).resolves.toStrictEqual(['pending']);
    });

    test('an EntityManager outside a transaction: a transaction of its own', async () => {
        const { sqlane, p } = await freshSqlane();

        await sqlane.enqueue({ connection: orm.em, lane: testLane('ping'), payload: {} });
        await sqlane.enqueueMany({ connection: orm.em.fork(), lane: testLane('ping'), jobs: [{ payload: { n: 1 } }, { payload: { n: 2 } }] });
        await expect(statuses(p)).resolves.toStrictEqual(['pending', 'pending', 'pending']);
    });

    test.each([
        {
            how: 'em.transactional()',
            /**
             * @param {(em: any) => Promise<void>} func
             * @returns {Promise<void>}
             */
            run: func => orm.em.transactional(func),
        },
        {
            how: 'the global EntityManager in em.transactional()',
            /**
             * @param {(em: any) => Promise<void>} func
             * @returns {Promise<void>}
             */
            run: func => orm.em.transactional(() => func(orm.em)),
        },
        {
            how: 'begin() and commit() of a fork',
            /** @param {(em: any) => Promise<void>} func */
            run: async (func) => {
                const fork = orm.em.fork();

                await fork.begin();
                await func(fork);
                await fork.commit();
            },
        },
    ])('the commit wakes the worker at once: $how', async ({ run }) => {
        const { sqlane, events } = await freshSqlane({ pollInterval: '10s' });

        runnerOf(sqlane).mount([handle('ping', () => {})]);
        await runnerOf(sqlane).start();
        await sleep(100);
        await run(async (em) => {
            await sqlane.enqueue({ connection: em, lane: testLane('ping'), payload: {} });
            // The re-probes after the enqueue: 20, 50, 100, 200, then 500 ms
            await sleep(300);
        });

        const committedAt = Date.now();

        await waitFor(() => events.some(event => event.type === 'claimed'));
        expect(Date.now() - committedAt).toBeLessThan(150);
    });

    test('a nested transaction (a savepoint): the job runs after the outer commit, never after an outer rollback', async () => {
        const { sqlane, p, events } = await freshSqlane();

        runnerOf(sqlane).mount([handle('ping', () => {})]);
        await runnerOf(sqlane).start();

        await expect(orm.em.transactional(async (/** @type {any} */ outer) => {
            await outer.transactional(async (/** @type {any} */ inner) => {
                await sqlane.enqueue({ connection: inner, lane: testLane('ping'), payload: {}, dedupeKey: 'rolled_back' });
            });
            throw new Error('rollback');
        })).rejects.toThrow('rollback');
        await orm.em.transactional(async (/** @type {any} */ outer) => {
            await outer.transactional(async (/** @type {any} */ inner) => {
                await sqlane.enqueue({ connection: inner, lane: testLane('ping'), payload: {}, dedupeKey: 'committed' });
            });
        });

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
            connection: orm.em,
            lane: report,
            jobs: [{ payload: { id: 1 } }, { payload: { id: 1 } }],
        });
        await sqlane.enqueue({ connection: orm.em, lane: failing, payload: {} });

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

    // MikroORM 6: all of sqlane's SQL through knex; MikroORM 7: the queue's own SQL on the pg pool under Kysely
    test.runIf(dialect === 'postgres').each([
        { prepare: true, named: true },
        { prepare: false, named: false },
        { prepare: undefined, named: false },
    ])('prepare: $prepare: named prepared statements on the queue\'s connection: $named', async ({ prepare, named }) => {
        // One connection: pg_prepared_statements is of the session that reads it
        const queueOne = await createOrm(1);

        prefixCount++;

        const sqlane = createSqlane({
            adapter: mikroOrmAdapter(queueOne.em, { dialect, prepare }),
            tablePrefix: `${database.tablePrefix}${prefixCount}_`,
        });

        try {
            /**
             * @param {string} sql
             * @returns {Promise<Record<string, unknown>[]>}
             */
            const query = sql => queueOne.em.getConnection().execute(sql);
            const statements = await preparedAfterAJob(sqlane, queueOne.em, query);

            expect(statements > 0).toBe(named);
        } finally {
            await sqlane.close({ deadline: 0, mode: 'abandon' });
        }
    });
});
