// The progress of the runs: setProgress() in a handler, written by the runner every progressInterval, and read by
// sqlane.jobs while the job runs with the lock token of the run that wrote it.
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { createSqlane, defineLane } from '../../src/index.js';
import { createStore } from '../../src/store/store.js';
import { createTestAdapter } from './helpers/test_adapter.js';
import { connectTestDatabase } from '../support/test_database.js';
import { handle, runnerOf } from '../support/runners.js';

/** @typedef {import('../../src/types.js').Sqlane<any>} Sqlane */
/** @typedef {import('../../src/types.js').SqlaneEvent} SqlaneEvent */

/** Fast timers: the tests wait milliseconds, not minutes */
const TIMINGS = { leaseMs: 5000, renewIntervalMs: 500, recoveryIntervalMs: 500 };
const PROGRESS_INTERVAL_MS = 50;

/**
 * @param {{ id: string }} a
 * @param {{ id: string }} b
 * @returns {number} In the order of the ids, as the database sorts them.
 */
const byId = (a, b) => (a.id < b.id ? -1 : 1);

/** A log function that drops its message */
const ignore = () => {};

const convert = defineLane({ name: 'convert' });

/** @type {import('../support/test_database.js').TestDatabaseConnection} */
let database;
/** @type {import('./helpers/test_adapter.js').TestAdapter} */
let testAdapter;
let prefixCount = 0;
/** @type {Sqlane[]} */
let instances = [];
/** @type {(() => void)[]} */
let releases = [];

beforeAll(async () => {
    database = await connectTestDatabase();
    testAdapter = createTestAdapter();
});

afterEach(async () => {
    for (const release of releases) {
        release();
    }

    releases = [];
    await Promise.all(instances.map(sqlane => sqlane.close({ deadline: 0, mode: 'abandon' })));
    instances = [];
});

afterAll(async () => {
    await testAdapter?.close();
    await database?.close();
});

/**
 * Runs one statement of the tests: `?` placeholders, `$n` on PostgreSQL.
 * @param {string} sql
 * @param {unknown[]} [params]
 * @returns {Promise<Record<string, unknown>[]>}
 */
function raw(sql, params = []) {
    let index = 0;

    return database.query(database.family === 'postgres' ? sql.replaceAll('?', () => `$${++index}`) : sql, params);
}

/**
 * A sqlane instance on tables of its own, migrated.
 * @param {Record<string, unknown>} [options]
 * @returns {Promise<{ sqlane: Sqlane, p: string, events: SqlaneEvent[], warnings: unknown[][] }>}
 */
async function freshSqlane(options = {}) {
    prefixCount++;

    const p = `${database.tablePrefix}${prefixCount}_`;
    /** @type {SqlaneEvent[]} */
    const events = [];
    /** @type {unknown[][]} */
    const warnings = [];
    const sqlane = createSqlane(/** @type {any} */ ({
        adapter: testAdapter.adapter,
        tablePrefix: p,
        pollInterval: '100ms',
        progressInterval: PROGRESS_INTERVAL_MS,
        onEvent: (/** @type {SqlaneEvent} */ event) => events.push(event),
        logger: {
            debug: ignore, info: ignore, error: ignore, warn: (/** @type {unknown[]} */ ...args) => warnings.push(args),
        },
        timings: TIMINGS,
        ...options,
    }));

    instances.push(sqlane);
    await sqlane.schema.migrate();

    return { sqlane, p, events, warnings };
}

/**
 * The handler of `convert`, mounted, and the runner started: each run waits until released.
 * @param {Sqlane} sqlane
 * @returns {Promise<{ running: (id: string) => Promise<void>, set: (id: string, value: unknown) => void,
 *     release: () => void }>} `running`: the job runs. `set`: calls setProgress() in its run. `release`: every run
 *     ends.
 */
async function blockingRuns(sqlane) {
    /** @type {Map<string, (value: any) => void>} */
    const setters = new Map();
    /** @type {PromiseWithResolvers<void>} */
    const released = Promise.withResolvers();

    releases.push(released.resolve);
    runnerOf(sqlane).mount([handle(convert, async ({ job, setProgress }) => {
        setters.set(job.id, setProgress);
        await released.promise;
    })]);
    await runnerOf(sqlane).start();

    return {
        running: id => until(async () => setters.has(id)),
        set: (id, value) => setters.get(id)?.(value),
        release: released.resolve,
    };
}

/**
 * Waits until the check passes: at most 5 s.
 * @param {() => Promise<boolean>} check
 * @returns {Promise<void>}
 */
async function until(check) {
    const deadline = Date.now() + 5000;

    // oxlint-disable-next-line no-await-in-loop -- polls
    while (!(await check())) {
        if (Date.now() > deadline) {
            throw new Error('timed out');
        }

        // oxlint-disable-next-line no-await-in-loop -- polls
        await sleep(10);
    }
}

/**
 * @param {string} p
 * @returns {Promise<{ id: string, lockToken: string, value: unknown, updatedAtMs: number }[]>} The rows of progress.
 */
async function progressRows(p) {
    const sql = {
        mysql: `SELECT id, lock_token, CAST(value AS CHAR) AS value,
                       TIMESTAMPDIFF(MICROSECOND, '1970-01-01', updated_at) DIV 1000 AS ms
                  FROM ${p}progress ORDER BY id`,
        postgres: `SELECT id, lock_token, value::text AS value, (EXTRACT(EPOCH FROM updated_at) * 1000)::bigint AS ms
                     FROM ${p}progress ORDER BY id`,
    }[database.family];

    return (await raw(sql)).map(row => ({
        id: String(row.id),
        lockToken: String(row.lock_token),
        value: JSON.parse(String(row.value)),
        updatedAtMs: Number(row.ms),
    }));
}

/**
 * @param {string} p
 * @param {string} id
 * @returns {Promise<string | null>}
 */
async function lockTokenOf(p, id) {
    const [row] = await raw(`SELECT lock_token FROM ${p}jobs WHERE id = ?`, [id]);

    return row.lock_token === null ? null : String(row.lock_token);
}

describe('progress', () => {
    test('jobs.get and jobs.list show the latest value while the job runs, with the database time of its write; null '
        + 'after the completion, and before any write', async () => {
        const { sqlane, p } = await freshSqlane();
        const { id } = await sqlane.enqueue({ connection: testAdapter.pool, lane: convert, payload: {} });
        const { running, set, release } = await blockingRuns(sqlane);

        await running(id);
        await expect(sqlane.jobs.get({ jobId: id })).resolves.toMatchObject({ status: 'running', progress: null });

        const before = Date.now();

        set(id, { percent: 10 });
        set(id, { percent: 20, step: 'encode', nested: [1, null, 'é'] });
        await until(async () => (await sqlane.jobs.get({ jobId: id }))?.progress !== null);

        const job = await sqlane.jobs.get({ jobId: id });
        const [row] = await progressRows(p);

        expect(job?.progress).toStrictEqual({
            value: { percent: 20, step: 'encode', nested: [1, null, 'é'] },
            updatedAt: new Date(row.updatedAtMs),
        });
        expect(row).toMatchObject({ id, lockToken: await lockTokenOf(p, id) });
        // The database time: near the time of this process
        expect(row.updatedAtMs).toBeGreaterThan(before - 2000);
        expect(row.updatedAtMs).toBeLessThan(Date.now() + 2000);
        await expect(sqlane.jobs.list({ filter: { lane: convert } })).resolves.toMatchObject({
            jobs: [{ id, progress: job?.progress }],
        });

        set(id, null);
        await until(async () => (await progressRows(p))[0].value === null);
        await expect(sqlane.jobs.get({ jobId: id })).resolves.toMatchObject({ progress: { value: null } });

        release();
        await until(async () => (await sqlane.jobs.get({ jobId: id }))?.status === 'completed');
        await expect(sqlane.jobs.get({ jobId: id })).resolves.toMatchObject({ progress: null });
        // The row stays, hidden, until the job is deleted
        await expect(progressRows(p)).resolves.toHaveLength(1);
    });

    test('another lock token (a stall, and a claim by another process): the progress of the old run is not seen, and '
        + 'its writes change nothing', async () => {
        const { sqlane, p } = await freshSqlane();
        const { id } = await sqlane.enqueue({ connection: testAdapter.pool, lane: convert, payload: {} });
        const { running, set } = await blockingRuns(sqlane);

        await running(id);
        set(id, 1);
        await until(async () => (await progressRows(p)).length === 1);

        const token = await lockTokenOf(p, id);

        await raw(`UPDATE ${p}jobs SET lock_token = 'NEWTOKEN000000000000000000' WHERE id = ?`, [id]);
        await expect(sqlane.jobs.get({ jobId: id })).resolves.toMatchObject({ status: 'running', progress: null });

        set(id, 2);
        await sleep(4 * PROGRESS_INTERVAL_MS);
        await expect(progressRows(p)).resolves.toMatchObject([{ id, lockToken: token, value: 1 }]);
        await expect(sqlane.jobs.get({ jobId: id })).resolves.toMatchObject({ progress: null });
    });

    test('the store writes only for a job that runs with the token: none for a pending job, a stale token, or a job '
        + 'that is gone; the next run overwrites a row of an earlier one', async () => {
        const { sqlane, p } = await freshSqlane();
        const store = createStore(testAdapter.adapter, p);
        const { id } = await sqlane.enqueue({ connection: testAdapter.pool, lane: convert, payload: {} });
        const { id: pending } = await sqlane.enqueue({ connection: testAdapter.pool, lane: defineLane({ name: 'other' }), payload: {} });

        await raw(`UPDATE ${p}jobs SET status = 'running', lock_token = 'T1' WHERE id = ?`, [id]);
        await raw(`UPDATE ${p}jobs SET lock_token = 'T1' WHERE id = ?`, [pending]);
        await store.writeProgress([
            { id, lockToken: 'T0', valueJson: '"stale"' },
            { id: pending, lockToken: 'T1', valueJson: '"pending"' },
            { id: 'convert:gone', lockToken: 'T1', valueJson: '"gone"' },
        ]);
        await expect(progressRows(p)).resolves.toStrictEqual([]);

        await store.writeProgress([{ id, lockToken: 'T1', valueJson: '{"a":1}' }]);
        await expect(progressRows(p)).resolves.toMatchObject([{ id, lockToken: 'T1', value: { a: 1 } }]);
        await expect(sqlane.jobs.get({ jobId: id })).resolves.toMatchObject({ progress: { value: { a: 1 } } });

        // A new run: the old row is hidden, then overwritten by its first write
        await raw(`UPDATE ${p}jobs SET lock_token = 'T2' WHERE id = ?`, [id]);
        await expect(sqlane.jobs.get({ jobId: id })).resolves.toMatchObject({ progress: null });
        await store.writeProgress([
            { id, lockToken: 'T1', valueJson: '"old run"' },
            { id, lockToken: 'T2', valueJson: '"new run"' },
        ]);
        await expect(progressRows(p)).resolves.toMatchObject([{ id, lockToken: 'T2', value: 'new run' }]);
        await expect(sqlane.jobs.get({ jobId: id })).resolves.toMatchObject({ progress: { value: 'new run' } });
    });

    test('a write of many runs: every row by its own token and value (MySQL, MariaDB: chunks of 500)', async () => {
        const { sqlane, p } = await freshSqlane();
        const store = createStore(testAdapter.adapter, p);
        const results = await sqlane.enqueueMany({
            connection: testAdapter.pool,
            lane: convert,
            jobs: Array.from({ length: 601 }, () => ({
                payload: {},
            })),
        });
        const ids = results.map(result => result.id);

        await raw(`UPDATE ${p}jobs SET status = 'running', lock_token = id`);
        await store.writeProgress(ids.map((id, at) => ({ id, lockToken: id, valueJson: String(at) })));

        const rows = await progressRows(p);

        expect(rows).toHaveLength(601);
        expect(rows).toStrictEqual(ids.map((id, at) => ({
            id, lockToken: id, value: at, updatedAtMs: expect.any(Number),
        })).toSorted(byId));
    });

    test('a value that is not JSON or too large: dropped, a progress_value error and a warning; the last valid value '
        + 'stays', async () => {
        const { sqlane, p, events, warnings } = await freshSqlane({ maxProgressBytes: 10 });
        const { id } = await sqlane.enqueue({ connection: testAdapter.pool, lane: convert, payload: {} });
        const { running, set } = await blockingRuns(sqlane);

        await running(id);
        set(id, 'ok');
        set(id, 1n);
        set(id, 'a long value');
        await until(async () => (await progressRows(p)).length === 1);
        await expect(sqlane.jobs.get({ jobId: id })).resolves.toMatchObject({ progress: { value: 'ok' } });
        expect(events.filter(event => event.type === 'error')).toMatchObject([
            { operation: 'progress_value', error: { name: 'InvalidParamsError' } },
            { operation: 'progress_value', error: { name: 'PayloadTooLargeError' } },
        ]);
        expect(warnings).toMatchObject([
            [{ operation: 'progress_value', jobId: id, lane: 'convert' }, 'sqlane: dropped a progress value'],
            [{ operation: 'progress_value', jobId: id, lane: 'convert' }, 'sqlane: dropped a progress value'],
        ]);
    });

    test('jobs.remove and the cleanup delete the row of progress with the job', async () => {
        const { sqlane, p } = await freshSqlane({ cleanup: false });
        const store = createStore(testAdapter.adapter, p);
        const results = await sqlane.enqueueMany({
            connection: testAdapter.pool,
            lane: convert,
            jobs: [{ payload: {} }, { payload: {} }],
        });
        const ids = results.map(result => result.id);
        const { running, set, release } = await blockingRuns(sqlane);

        await Promise.all(ids.map(id => running(id)));
        set(ids[0], 0);
        set(ids[1], 1);
        await until(async () => (await progressRows(p)).length === 2);
        release();
        await until(async () => (await sqlane.jobs.list({ filter: { lane: convert, status: 'completed' } })).jobs.length === 2);

        await sqlane.jobs.remove({ connection: testAdapter.pool, jobIds: [ids[0]] });
        await expect(progressRows(p)).resolves.toMatchObject([{ id: ids[1] }]);
        await raw(`UPDATE ${p}jobs SET expires_at = CURRENT_TIMESTAMP WHERE id = ?`, [ids[1]]);
        await sleep(5);
        await expect(store.deleteExpiredJobs(100)).resolves.toBe(1);
        await expect(progressRows(p)).resolves.toStrictEqual([]);
    });
});
