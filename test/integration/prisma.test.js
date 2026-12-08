import { existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { PrismaMariaDb } from '@prisma/adapter-mariadb';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, afterEach, beforeAll, expect, inject, test } from 'vitest';
import { connectTestDatabase } from '../support/test_database.js';
import { checkSchedules } from './helpers/schedule_checks.js';
import { prismaAdapter } from '../../src/adapters/prisma.js';
import { createSqlane, defineConcurrencyLimit, defineLane, MigrationLockTimeoutError } from '../../src/index.js';
import { poolTransactionIsolation, readCommitted, readsAcrossCommit } from './helpers/isolation.js';
import { checkJobsBulk } from './helpers/jobs_bulk_checks.js';
import { checkScheduleWrites } from './helpers/schedule_write_checks.js';
import { checkJobsRead } from './helpers/jobs_read_checks.js';
import { checkForwardAndProgress, checkReplyEnd, checkReplyEnqueue } from './helpers/reply_checks.js';
import { checkSchemaChanges, checkSchemaNotReady, SCHEMA_CHANGES, SCHEMA_NOT_READY } from './helpers/schema_checks.js';
import { checkStartTimes } from './helpers/start_time_checks.js';
import { handle, testLane, runnerOf } from '../support/runners.js';

/** @typedef {import('../../src/adapters/prisma.js').PrismaClientLike} PrismaClientLike */
/** @typedef {import('../../src/types.js').Sqlane<PrismaClientLike>} Sqlane */
/** @typedef {import('../../src/types.js').SqlaneEvent} SqlaneEvent */

const dialect = inject('databaseDialect');

/** @type {import('../support/test_database.js').TestDatabaseConnection} */
let database;
/** @type {any} The app's Prisma client */
let prisma;
/** @type {any} The queue's own Prisma client */
let queuePrisma;
let prefixCount = 0;
/** @type {Sqlane[]} */
let instances = [];

/**
 * @param {string} [connectionUrl] Default: the test database.
 * @returns {Promise<any>} A Prisma client of the generated client of the dialect.
 */
async function createPrisma(connectionUrl = inject('databaseUrl')) {
    // MariaDB: the client of the mysql provider
    const provider = dialect === 'postgres' ? 'postgres' : 'mysql';
    const clientPath = new URL(`../prisma/${provider}/generated/client.ts`, import.meta.url);

    if (!existsSync(clientPath)) {
        throw new Error('The Prisma client of the tests is missing: run `pnpm prisma:generate`');
    }

    const { PrismaClient } = await import(clientPath.href);
    const url = new URL(connectionUrl);
    const adapter = dialect !== 'postgres'
        ? new PrismaMariaDb({
                host: url.hostname,
                port: Number(url.port),
                user: url.username,
                password: url.password,
                database: url.pathname.slice(1),
                // MySQL 8 authentication without TLS
                allowPublicKeyRetrieval: true,
                connectionLimit: 4,
            })
        : new PrismaPg({ connectionString: url.href, max: 4 });

    return new PrismaClient({ adapter });
}

beforeAll(async () => {
    database = await connectTestDatabase();
    prisma = await createPrisma();
    queuePrisma = await createPrisma();
});

afterEach(async () => {
    await Promise.all(instances.map(sqlane => sqlane.close({ deadline: 0, mode: 'abandon' })));
    instances = [];
});

afterAll(async () => {
    await prisma?.$disconnect();
    await queuePrisma?.$disconnect();
    await database?.close();
});

/**
 * A sqlane instance over Prisma, on tables of its own, migrated through Prisma.
 * @param {Partial<import('../../src/types.js').SqlaneOptions<any>>} [options]
 * @returns {Promise<{ sqlane: Sqlane, p: string, events: SqlaneEvent[] }>}
 */
async function freshSqlane(options = {}) {
    prefixCount++;

    const p = `${database.tablePrefix}${prefixCount}_`;
    /** @type {SqlaneEvent[]} */
    const events = [];
    const sqlane = createSqlane({
        adapter: prismaAdapter(queuePrisma, { dialect }),
        tablePrefix: p,
        onEvent: event => events.push(event),
        ...options,
    });

    instances.push(sqlane);
    await sqlane.schema.migrate();

    return { sqlane, p, events };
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

test('schedules: start() without the table asks for schema.migrate(); a slot adds its job', async () => {
    const { sqlane, p } = await freshSqlane();

    await expect(checkSchedules(sqlane, p, database)).resolves.toMatch(/^tick:schedule:k:\d{4}-/);
});

test('schema.migrate() through Prisma: the tables, once', async () => {
    const { sqlane } = await freshSqlane();

    await expect(sqlane.schema.migrate()).resolves.toStrictEqual({ applied: [] });
});

/**
 * The migrations that a rollback to 6.0.0 reverts after one that timed out on the lock of the jobs. PostgreSQL rolls
 * back the whole timed-out run: all of them. On MySQL and MariaDB each DDL commits: the timed-out run reverted 0014 and
 * 0013 (tables the app did not read) and dropped the table of 0012, then timed out on its ALTER of the jobs, record
 * kept.
 */
const REVERTED_AFTER_TIMEOUT = [
    ...(dialect === 'postgres' ? ['0014_schedules_as_data', '0013_progress'] : []),
    '0012_replies', '0011_fair_groups', '0010_pause', '0009_lanes', '0008_job_list',
];

test('schema.rollback() through Prisma: a table lock held longer than lockTimeout, a MigrationLockTimeoutError', async () => {
    const { sqlane, p } = await freshSqlane();
    const locked = Promise.withResolvers();
    const released = Promise.withResolvers();
    // A transaction of the app that read the table: it holds its lock until it ends
    const holder = prisma.$transaction(async (/** @type {any} */ tx) => {
        await tx.$queryRawUnsafe(`SELECT count(*) AS n FROM ${p}jobs`);
        locked.resolve(undefined);
        await released.promise;
    }, { timeout: 30_000 });

    await locked.promise;

    try {
        await expect(sqlane.schema.rollback({ targetVersion: '6.0.0', lockTimeout: '1s' }))
            .rejects.toThrow(MigrationLockTimeoutError);
    } finally {
        released.resolve(undefined);
        await holder;
    }

    await expect(sqlane.schema.rollback({ targetVersion: '6.0.0' }))
        .resolves.toStrictEqual({ reverted: REVERTED_AFTER_TIMEOUT });
});

test('sqlane.jobs: get and list through the adapter', async () => {
    const { sqlane } = await freshSqlane();

    await expect(checkJobsRead(sqlane, prisma)).resolves.toHaveLength(3);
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
        prisma,
        func => prisma.$transaction((/** @type {any} */ tx) => func(tx)),
    )).resolves.toStrictEqual(SCHEMA_NOT_READY);
});

test('the start time of a run: the event, JobInfo, JobRecord and its slots agree', async () => {
    const { sqlane, p, events } = await freshSqlane();

    await expect(checkStartTimes(sqlane, prisma, { p, database, events })).resolves.toBeUndefined();
});

test('an enqueue with replyTo through the adapter: the address row, the job\'s created_at', async () => {
    const { sqlane, p } = await freshSqlane();

    await expect(checkReplyEnqueue(
        sqlane,
        prisma,
        func => prisma.$transaction((/** @type {any} */ tx) => func(tx)),
        { p, database },
    )).resolves.toBe(2);
});

test('the runner\'s end through the adapter: a result reply, an error reply, a refused reply', async () => {
    const { sqlane, p } = await freshSqlane();

    await expect(checkReplyEnd(sqlane, prisma, { p, database })).resolves.toBeUndefined();
});

test('a forward and progress through the adapter: the next job takes the address, one reply; progress read '
    + 'back', async () => {
    const { sqlane, p } = await freshSqlane({ progressInterval: 20 });

    await expect(checkForwardAndProgress(sqlane, prisma, { p, database })).resolves.toBeUndefined();
});

test('sqlane.jobs: retry, cancel and remove through the adapter', async () => {
    const { sqlane } = await freshSqlane();

    await expect(checkJobsBulk(
        sqlane,
        prisma,
        func => prisma.$transaction((/** @type {any} */ tx) => func(tx)),
    )).resolves.toBeUndefined();
});

test('sqlane.schedules: writes through the adapter; a refusal in its transaction leaves it usable', async () => {
    const { sqlane } = await freshSqlane();

    await expect(checkScheduleWrites(
        sqlane,
        prisma,
        func => prisma.$transaction((/** @type {any} */ tx) => func(tx)),
    )).resolves.toBeUndefined();
});

test('the queue transaction is READ COMMITTED', async () => {
    await expect(readsAcrossCommit(prismaAdapter(queuePrisma, { dialect }), database)).resolves.toStrictEqual([0, 1]);
});

test('poolTransaction: a transaction of its own at READ COMMITTED on a client; null in a transaction', async () => {
    const adapter = prismaAdapter(queuePrisma, { dialect });

    await expect(poolTransactionIsolation(adapter, database, prisma, async (url) => {
        const other = await createPrisma(url);

        return { pool: other, close: () => other.$disconnect() };
    })).resolves.toStrictEqual(readCommitted(database));
    await prisma.$transaction(async (/** @type {any} */ tx) => {
        expect(adapter.poolTransaction?.(tx, async () => 1)).toBeNull();
    });
});

test('enqueue in an interactive transaction: the job commits with it, and rolls back with it', async () => {
    const { sqlane, p } = await freshSqlane();

    await prisma.$transaction(async (/** @type {any} */ tx) => {
        await expect(sqlane.enqueue({ connection: tx, lane: testLane('ping'), payload: { n: 1 }, dedupeKey: 'a' }))
            .resolves.toStrictEqual({ id: 'ping:a', created: true });
        await expect(statuses(p)).resolves.toStrictEqual([]);
    });
    await expect(prisma.$transaction(async (/** @type {any} */ tx) => {
        await sqlane.enqueue({ connection: tx, lane: testLane('ping'), payload: { n: 2 }, dedupeKey: 'b' });
        throw new Error('rollback');
    })).rejects.toThrow('rollback');

    await expect(statuses(p)).resolves.toStrictEqual(['pending']);
    await expect(sqlane.enqueue({ connection: prisma, lane: testLane('ping'), payload: { n: 3 }, dedupeKey: 'a' })).resolves.toMatchObject({ created: false });
});

test('a client: a transaction of its own', async () => {
    const { sqlane, p } = await freshSqlane();

    await sqlane.enqueueMany({ connection: prisma, lane: testLane('ping'), jobs: [{ payload: { n: 1 } }, { payload: { n: 2 } }] });
    await expect(statuses(p)).resolves.toStrictEqual(['pending', 'pending']);
});

test('a worker runs a job enqueued in a transaction', async () => {
    const { sqlane, p, events } = await freshSqlane({ pollInterval: '10s' });

    runnerOf(sqlane).mount([handle('ping', () => {})]);
    await runnerOf(sqlane).start();
    await prisma.$transaction(async (/** @type {any} */ tx) => {
        await sqlane.enqueue({ connection: tx, lane: testLane('ping'), payload: {} });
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
        connection: prisma,
        lane: report,
        jobs: [{ payload: { id: 1 } }, { payload: { id: 1 } }],
    });
    await sqlane.enqueue({ connection: prisma, lane: failing, payload: {} });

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
