import { afterAll, beforeAll, expect, test } from 'vitest';
import {
    createSqlane,
    defineConcurrencyLimit,
    defineLane,
    defineRateLimit,
    InvalidParamsError,
} from '../../src/index.js';
import { createTestAdapter } from './helpers/test_adapter.js';
import { connectTestDatabase } from '../support/test_database.js';
import { testLane } from '../support/runners.js';

/** @type {Record<'mysql' | 'postgres', (p: string) => string>} */
const READ_JOB_SQL = {
    mysql: p => `
        SELECT j.id, j.lane, j.status, j.attempts, j.max_attempts, j.stalls, j.max_stalls, j.limit_keys,
               j.limit_maxes, j.rate_limits, j.failure_lane, j.completed_retention_ms, j.failed_retention_ms, j.enqueue_token, pl.payload,
               TIMESTAMPDIFF(MICROSECOND, UTC_TIMESTAMP(3), j.run_at) DIV 1000 AS run_in_ms,
               TIMESTAMPDIFF(MICROSECOND, '1970-01-01', j.run_at) DIV 1000 AS run_at_ms
          FROM ${p}jobs j LEFT JOIN ${p}payloads pl ON pl.id = j.id WHERE j.id = ?`,
    postgres: p => `
        SELECT j.id, j.lane, j.status, j.attempts, j.max_attempts, j.stalls, j.max_stalls, j.limit_keys,
               j.limit_maxes, j.rate_limits, j.failure_lane, j.completed_retention_ms, j.failed_retention_ms, j.enqueue_token, pl.payload,
               (EXTRACT(EPOCH FROM j.run_at - clock_timestamp()) * 1000)::bigint AS run_in_ms,
               (EXTRACT(EPOCH FROM j.run_at) * 1000)::bigint AS run_at_ms
          FROM ${p}jobs j LEFT JOIN ${p}payloads pl ON pl.id = j.id WHERE j.id = $1`,
};

/** A session time zone far from UTC: the stored times must not depend on it. */
const SET_TIME_ZONE_SQL = {
    mysql: 'SET time_zone = \'+05:00\'',
    postgres: 'SET TIME ZONE \'Asia/Tokyo\'',
};

const report = defineConcurrencyLimit({ name: 'report', max: 1 });
const reports = defineConcurrencyLimit({ name: 'reports', max: 3 });
const buildReport = defineLane({
    name: 'build_report',
    maxAttempts: 5,
    retention: { completed: '10m' },
    globalConcurrencyLimits: ({ payload }) => [reports, report.key(payload.reportId)],
    failureLane: defineLane({ name: 'report_failed' }),
});

/** @type {import('../support/test_database.js').TestDatabaseConnection} */
let database;
/** @type {import('./helpers/test_adapter.js').TestAdapter} */
let testAdapter;
/** @type {import('../../src/types.js').Sqlane<any>} */
let sqlane;

beforeAll(async () => {
    database = await connectTestDatabase();
    testAdapter = createTestAdapter();
    sqlane = createSqlane({ adapter: testAdapter.adapter, tablePrefix: database.tablePrefix });
    await sqlane.schema.migrate();
});

afterAll(async () => {
    await testAdapter?.close();
    await database?.close();
});

/**
 * @param {string} id
 * @returns {Promise<Record<string, unknown> | undefined>} The job and its payload, as the other connections see them.
 */
async function readJob(id) {
    const [row] = await database.query(READ_JOB_SQL[database.family](database.tablePrefix), [id]);

    return row && {
        ...row,
        completed_retention_ms: Number(row.completed_retention_ms),
        failed_retention_ms: Number(row.failed_retention_ms),
        run_in_ms: Number(row.run_in_ms),
        run_at_ms: Number(row.run_at_ms),
    };
}

/**
 * Runs func in a transaction of a pool connection, with a session time zone far from UTC.
 * @template T
 * @param {(connection: any) => Promise<T>} func Gets the raw connection.
 * @param {boolean} [commit] Default: true. False: rolls back.
 * @returns {Promise<T>}
 */
async function inTransaction(func, commit = true) {
    const connection = await testAdapter.connect();

    try {
        await connection.execute(SET_TIME_ZONE_SQL[database.family]);
        await connection.begin();

        const result = await func(connection.raw);

        await (commit ? connection.commit() : connection.rollback());

        return result;
    } finally {
        connection.release();
    }
}

test('adds the job in the caller\'s transaction, with the values frozen at enqueue', async () => {
    const result = await inTransaction(connection => sqlane.enqueue({
        connection,
        lane: buildReport,
        payload: { reportId: 'r1' },
        dedupeKey: 'r1',
        delay: '1m',
    }));

    expect(result).toStrictEqual({ id: 'build_report:r1', created: true });

    const job = await readJob('build_report:r1');

    expect(job).toMatchObject({
        id: 'build_report:r1',
        lane: 'build_report',
        status: 'pending',
        attempts: 0,
        max_attempts: 5,
        stalls: 0,
        max_stalls: 2,
        limit_keys: ['report:r1', 'reports'],
        limit_maxes: [1, 3],
        rate_limits: null,
        // Not stored: the definition of the process that fails the job decides its failure lane
        failure_lane: null,
        completed_retention_ms: 600_000,
        failed_retention_ms: 2_592_000_000,
        payload: { reportId: 'r1' },
    });
    expect(job?.run_in_ms).toBeGreaterThan(55_000);
    expect(job?.run_in_ms).toBeLessThanOrEqual(60_000);
});

test('the global rate limits: a JSON array sorted by key, with their settings in µs; the option replaces them', async () => {
    const api = defineRateLimit({ name: 'report_api', max: 100, per: '1m', burst: 5 });
    const limited = defineLane({
        name: 'limited_report',
        globalRateLimits: ({ payload }) => [api.key(payload.tenant, { cost: 2 }), api],
        globalConcurrencyLimits: () => [reports],
    });
    const { id } = await inTransaction(connection => sqlane.enqueue({ connection, lane: limited, payload: { tenant: 't1' } }));
    const [many, cleared] = await sqlane.enqueueMany({
        connection: testAdapter.pool,
        lane: limited,
        jobs: [
            { payload: { tenant: 't2' }, globalRateLimits: [api.cost(5)] },
            { payload: { tenant: 't3' }, globalRateLimits: [] },
        ],
    });
    const settings = { max: 100, per_us: 60_000_000, burst: 5 };

    await expect(readJob(id)).resolves.toMatchObject({
        limit_keys: ['reports'],
        rate_limits: [{ key: '@report_api', ...settings, cost: 1 }, { key: '@report_api:t1', ...settings, cost: 2 }],
    });
    await expect(readJob(many.id)).resolves.toMatchObject({ rate_limits: [{ key: '@report_api', ...settings, cost: 5 }] });
    await expect(readJob(cleared.id)).resolves.toMatchObject({ limit_keys: ['reports'], rate_limits: null });
});

test('a rollback adds no job', async () => {
    await inTransaction(connection => sqlane.enqueue({ connection, lane: buildReport, payload: { reportId: 'r2' }, dedupeKey: 'r2' }), false);

    await expect(readJob('build_report:r2')).resolves.toBeUndefined();
});

test('a dedupeKey adds one job while its row exists: a duplicate changes nothing', async () => {
    const first = await sqlane.enqueue({ connection: testAdapter.pool, lane: buildReport, payload: { reportId: 'r3' }, dedupeKey: 'r3' });
    const second = await sqlane.enqueue({
        connection: testAdapter.pool,
        lane: buildReport,
        payload: { reportId: 'other' },
        dedupeKey: 'r3',
        globalConcurrencyLimits: [report.key('other')],
    });

    expect([first, second]).toStrictEqual([
        { id: 'build_report:r3', created: true },
        { id: 'build_report:r3', created: false },
    ]);
    await expect(readJob('build_report:r3')).resolves.toMatchObject({
        payload: { reportId: 'r3' },
        limit_keys: ['report:r3', 'reports'],
        limit_maxes: [1, 3],
    });
});

test('a duplicate in a concurrent transaction waits for it, then is not created', async () => {
    const first = await testAdapter.connect();
    const second = await testAdapter.connect();

    try {
        await first.begin();
        await second.begin();
        await sqlane.enqueue({ connection: first.raw, lane: buildReport, payload: { reportId: 'first' }, dedupeKey: 'r4' });

        const secondEnqueue = sqlane.enqueue({ connection: second.raw, lane: buildReport, payload: { reportId: 'second' }, dedupeKey: 'r4' });

        await first.commit();

        await expect(secondEnqueue).resolves.toStrictEqual({ id: 'build_report:r4', created: false });
        await second.commit();
    } finally {
        first.release();
        second.release();
    }

    await expect(readJob('build_report:r4')).resolves.toMatchObject({ payload: { reportId: 'first' } });
});

test('a runAt is stored as that instant, whatever the session time zone', async () => {
    const runAt = new Date('2031-03-04T05:06:07.089Z');
    const { id } = await inTransaction(connection => sqlane.enqueue({
        connection,
        lane: buildReport,
        payload: { reportId: 'r5' },
        runAt,
    }));

    await expect(readJob(id)).resolves.toMatchObject({ run_at_ms: runAt.getTime() });
});

test('enqueueMany: the results in the order of the items; a dedupeKey repeated in the call is added once', async () => {
    const items = [
        { payload: { reportId: 'm1' }, dedupeKey: 'm1' },
        { payload: { reportId: 'm2' }, dedupeKey: 'm2' },
        { payload: { reportId: 'again' }, dedupeKey: 'm1' },
        { payload: { reportId: 'none' } },
    ];
    const results = await inTransaction(connection => sqlane.enqueueMany({
        connection,
        lane: buildReport,
        jobs: items,
    }));

    expect(results.map(result => result.created)).toStrictEqual([true, true, false, true]);
    expect(results.slice(0, 3).map(result => result.id))
        .toStrictEqual(['build_report:m1', 'build_report:m2', 'build_report:m1']);
    await expect(readJob('build_report:m1')).resolves.toMatchObject({ payload: { reportId: 'm1' } });
    await expect(readJob(results[3].id)).resolves.toMatchObject({ payload: { reportId: 'none' } });
});

test('enqueueMany with a lane on each job: one call over several lanes, each job with its lane\'s settings, the '
    + 'results in the order of the jobs; a dedupeKey is per lane', async () => {
    const other = defineLane({ name: 'many_lanes_other', maxAttempts: 9 });
    const results = await inTransaction(connection => sqlane.enqueueMany({
        connection,
        jobs: [
            { lane: buildReport, payload: { reportId: 'x1' }, dedupeKey: 'x' },
            { lane: other, payload: { n: 1 }, dedupeKey: 'x' },
            { lane: buildReport, payload: { reportId: 'x2' }, dedupeKey: 'x' },
            { lane: other, payload: { n: 2 } },
        ],
    }));

    expect(results.map(result => result.created)).toStrictEqual([true, true, false, true]);
    expect(results.slice(0, 3).map(result => result.id))
        .toStrictEqual(['build_report:x', 'many_lanes_other:x', 'build_report:x']);
    await expect(readJob('build_report:x')).resolves.toMatchObject({
        lane: 'build_report', max_attempts: 5, limit_keys: ['report:x1', 'reports'], payload: { reportId: 'x1' },
    });
    await expect(readJob('many_lanes_other:x')).resolves.toMatchObject({
        lane: 'many_lanes_other', max_attempts: 9, payload: { n: 1 },
    });
    await expect(readJob(results[3].id)).resolves.toMatchObject({ lane: 'many_lanes_other', payload: { n: 2 } });
});

test('enqueueMany with a lane on each job: a rollback adds no job of any lane', async () => {
    const other = defineLane({ name: 'many_lanes_rolled_back' });

    await inTransaction(connection => sqlane.enqueueMany({
        connection,
        jobs: [
            { lane: buildReport, payload: { reportId: 'y1' }, dedupeKey: 'y1' },
            { lane: other, payload: {}, dedupeKey: 'y2' },
        ],
    }), false);

    await expect(readJob('build_report:y1')).resolves.toBeUndefined();
    await expect(readJob('many_lanes_rolled_back:y2')).resolves.toBeUndefined();
});

test('enqueueMany with a lane on each job: a bad job of one lane adds no job of the call', async () => {
    const other = defineLane({ name: 'many_lanes_bad' });
    const rejection = sqlane.enqueueMany({
        connection: testAdapter.pool,
        jobs: [
            { lane: buildReport, payload: { reportId: 'z1' }, dedupeKey: 'z1' },
            { lane: other, payload: {}, dedupeKey: 'z2', delay: /** @type {any} */ ('soon') },
        ],
    });

    await expect(rejection).rejects.toThrow(InvalidParamsError);
    await expect(rejection).rejects.toThrow('enqueueMany("many_lanes_bad"): jobs[1]: "delay" must be a duration');
    await expect(readJob('build_report:z1')).resolves.toBeUndefined();
});

test('a JSON scalar payload is stored as it is: null, a number, a boolean, a string', async () => {
    const payloads = [null, 0, false, '', 'text', []];
    const results = await sqlane.enqueueMany({ connection: testAdapter.pool, lane: testLane('scalar_payload'), jobs: payloads.map(payload => ({ payload })) });

    expect(results.map(result => result.created)).toStrictEqual(payloads.map(() => true));

    const jobs = await Promise.all(results.map(result => readJob(result.id)));

    expect(jobs.map(job => job?.payload)).toStrictEqual(payloads);
});

test('enqueueMany adds 1,200 jobs at once', async () => {
    const jobs = Array.from({ length: 1200 }, (_, index) => ({ payload: { index }, dedupeKey: `bulk-${index}` }));
    const results = await sqlane.enqueueMany({ connection: testAdapter.pool, lane: testLane('send_email'), jobs });

    expect(results.filter(result => result.created)).toHaveLength(1200);

    const [{ count }] = await database.query(
        `SELECT COUNT(*) AS count FROM ${database.tablePrefix}jobs WHERE lane = 'send_email'`,
    );

    expect(Number(count)).toBe(1200);
});

test('a bad item adds no job of the call', async () => {
    const items = [
        { payload: { reportId: 'b1' }, dedupeKey: 'b1' },
        { payload: { reportId: 'b2' }, dedupeKey: 'b2', delay: 'soon' },
    ];

    await expect(sqlane.enqueueMany({ connection: testAdapter.pool, lane: buildReport, jobs: items }))
        .rejects.toThrow(InvalidParamsError);
    await expect(readJob('build_report:b1')).resolves.toBeUndefined();
});
