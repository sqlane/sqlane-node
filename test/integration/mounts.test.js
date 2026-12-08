// The runner of a process and its mounts, on each database: mounts after start(), unmounts with jobs in flight, local
// pauses, schedules without their handler.
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, expect, test } from 'vitest';
import { createSqlane, defineHandler, defineLane, defineSchedule, FatalJobError } from '../../src/index.js';
import { createRunner } from '../../src/create_runner.js';
import { connectTestDatabase } from '../support/test_database.js';
import { createTestAdapter } from './helpers/test_adapter.js';
import { addScheduledJob } from './helpers/schedule_time.js';

/** @type {import('../support/test_database.js').TestDatabaseConnection} */
let database;
/** @type {import('./helpers/test_adapter.js').TestAdapter} */
let testAdapter;
let prefixCount = 0;
/** @type {import('../../src/types.js').Sqlane<any>[]} */
let instances = [];

beforeAll(async () => {
    database = await connectTestDatabase();
    testAdapter = createTestAdapter();
});

afterEach(async () => {
    await Promise.all(instances.map(sqlane => sqlane.close({ deadline: 0, mode: 'abandon' })));
    instances = [];
});

afterAll(async () => {
    await testAdapter?.close();
    await database?.close();
});

/**
 * A sqlane on tables of its own, migrated, and its runner.
 * @returns {Promise<{ sqlane: import('../../src/types.js').Sqlane<any>, runner: import('../../src/sqlane.js').Runner,
 *     p: string, events: import('../../src/types.js').SqlaneEvent[] }>}
 */
async function freshRunner() {
    prefixCount++;

    const p = `${database.tablePrefix}m${prefixCount}_`;
    /** @type {import('../../src/types.js').SqlaneEvent[]} */
    const events = [];
    const sqlane = createSqlane({
        adapter: testAdapter.adapter,
        tablePrefix: p,
        pollInterval: '60s',
        onEvent: event => events.push(event),
    });

    instances.push(sqlane);
    await sqlane.schema.migrate();

    return { sqlane, runner: createRunner({ sqlane }), p, events };
}

/**
 * @param {() => boolean | Promise<boolean>} condition
 * @param {number} [timeoutMs]
 * @returns {Promise<void>}
 */
async function waitFor(condition, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;

    // oxlint-disable-next-line no-await-in-loop -- polls
    while (!(await condition())) {
        if (Date.now() > deadline) {
            throw new Error('waitFor: timed out');
        }

        // oxlint-disable-next-line no-await-in-loop -- polls
        await sleep(10);
    }
}

/** Moves the cursors of the schedules 2 hours back */
const BACK_2_HOURS = {
    postgres: (/** @type {string} */ p) => `UPDATE ${p}schedules SET created_at = created_at - interval '2 hours'`,
    mysql: (/** @type {string} */ p) => `UPDATE ${p}schedules SET created_at = created_at - INTERVAL 2 HOUR`,
};

/**
 * @param {string} p
 * @returns {Promise<{ id: string, lane: string, status: string }[]>}
 */
async function readJobs(p) {
    return (await database.query(`SELECT id, lane, status FROM ${p}jobs ORDER BY created_at, id`))
        .map(row => ({ id: String(row.id), lane: String(row.lane), status: String(row.status) }));
}

test('a mount after start() claims the due jobs of its lane at once, before the next poll', async () => {
    const { sqlane, runner } = await freshRunner();
    const report = defineLane({ name: 'report' });
    /** @type {string[]} */
    const ran = [];

    await sqlane.enqueue({ connection: testAdapter.pool, lane: report, payload: {}, dedupeKey: 'r1' });
    await runner.start();
    await sleep(100);
    runner.mount([defineHandler({
        lane: report,
        handler: ({ job }) => {
            ran.push(job.id);
        },
    })]);
    await waitFor(() => ran.length === 1, 3000);
    expect(ran).toStrictEqual(['report:r1']);
});

test('a job that fails for good after the unmount of its handler: the failure lane of the old definition', async () => {
    const { sqlane, runner, p } = await freshRunner();
    const oldFailed = defineLane({ name: 'old_failed' });
    const newFailed = defineLane({ name: 'new_failed' });
    const oldReport = defineLane({ name: 'report', failureLane: oldFailed, maxAttempts: 1 });
    const newReport = defineLane({ name: 'report', failureLane: newFailed, maxAttempts: 1 });
    const held = Promise.withResolvers();
    let started = false;
    const mount = runner.mount([defineHandler({
        lane: oldReport,
        handler: async () => {
            started = true;
            await held.promise;
            throw new FatalJobError('no');
        },
    })]);

    await runner.start();
    await sqlane.enqueue({ connection: testAdapter.pool, lane: oldReport, payload: {}, dedupeKey: 'r1' });
    await waitFor(() => started);
    mount.unmount();
    runner.mount([defineHandler({ lane: newReport, handler: () => {} })]);
    expect(runner.getLaneStatus({ lane: newReport })).toMatchObject({ mounted: true, running: 1 });
    held.resolve(undefined);
    await waitFor(async () => (await readJobs(p)).some(job => job.lane === 'old_failed'));
    expect((await readJobs(p)).map(job => job.lane)).not.toContain('new_failed');
});

test('a schedule mounted without the handler of its lane fires: its jobs wait for a process that handles the lane',
    async () => {
        const { runner, p } = await freshRunner();
        const tick = defineSchedule({ lane: defineLane({ name: 'tick' }), key: 'a', timing: { every: '1s' }, payload: {} });

        runner.mount([tick]);
        await runner.start();
        await waitFor(async () => (await readJobs(p)).length > 0, 5000);
        expect((await readJobs(p))[0]).toMatchObject({ lane: 'tick', status: 'pending' });
    }, 10_000);

test('a local pause: this process claims none of its jobs, until resumeLocally()', async () => {
    const { sqlane, runner, p } = await freshRunner();
    const report = defineLane({ name: 'report' });
    /** @type {string[]} */
    const ran = [];

    runner.pauseLocally({ lane: report });
    runner.mount([defineHandler({
        lane: report,
        handler: ({ job }) => {
            ran.push(job.id);
        },
    })]);
    await runner.start();
    await sqlane.enqueue({ connection: testAdapter.pool, lane: report, payload: {}, dedupeKey: 'r1' });
    await sleep(300);
    expect(ran).toStrictEqual([]);
    await expect(readJobs(p)).resolves.toMatchObject([{ status: 'pending' }]);
    runner.resumeLocally({ lane: report });
    await waitFor(() => ran.length === 1, 3000);
    await expect(runner.drain()).rejects.toThrow('drain() after start()');
});

test('drain(): runs the jobs of the mounted lanes that no pause holds', async () => {
    const { sqlane, runner } = await freshRunner();
    const report = defineLane({ name: 'report' });
    const other = defineLane({ name: 'other' });

    runner.mount([
        defineHandler({ lane: report, handler: () => {} }),
        defineHandler({ lane: other, handler: () => {} }),
    ]);
    runner.pauseLocally({ lane: other });
    await sqlane.enqueue({ connection: testAdapter.pool, lane: report, payload: {} });
    await sqlane.enqueue({ connection: testAdapter.pool, lane: other, payload: {} });
    await expect(runner.drain()).resolves.toStrictEqual({ completed: 1, retried: 0, failed: 0 });
    runner.resumeLocally({ lane: other });
    await expect(runner.drain()).resolves.toStrictEqual({ completed: 1, retried: 0, failed: 0 });
});

test('the job of a time added before its fire: one job, which the row records as its last',
    async () => {
        const { sqlane, runner, p, events } = await freshRunner();
        // An hourly time at minute now+30 (UTC): the latest one is 29-30 minutes old (late: > 60 s), the next is ~30
        // minutes away. A time at the top of the hour is not late in its first minute, and rolls over at HH:59.
        const minuteMs = ((new Date().getUTCMinutes() + 30) % 60) * 60_000;
        const hourly = defineSchedule({
            lane: defineLane({ name: 'tick' }),
            key: 'a',
            timing: { cron: `${minuteMs / 60_000} * * * *` },
            payload: {},
        });
        // A process that registered the schedule before: its row was created 2 hours back, the latest time is due
        const before = createSqlane({ adapter: testAdapter.adapter, tablePrefix: p });
        const beforeRunner = createRunner({ sqlane: before });

        instances.push(before);
        beforeRunner.mount([hourly]);
        await beforeRunner.start();
        await before.close({ deadline: 0 });
        await database.query(BACK_2_HOURS[database.family](p));

        const slot = Math.floor((Date.now() - minuteMs) / 3_600_000) * 3_600_000 + minuteMs;
        const jobId = `tick:schedule:a:${new Date(slot).toISOString()}`;

        await expect(addScheduledJob(sqlane, hourly)).resolves.toStrictEqual({ id: jobId, created: true });
        runner.mount([hourly]);
        await runner.start();
        await waitFor(() => events.some(event => event.type === 'schedule_fired'));
        expect(events.filter(event => event.type === 'schedule_fired')).toMatchObject([{ jobId, late: true }]);
        await expect(database.query(`SELECT last_job_id FROM ${p}schedules`)).resolves.toStrictEqual([
            { last_job_id: jobId },
        ]);
        await expect(addScheduledJob(sqlane, hourly, { at: new Date(slot) })).resolves.toStrictEqual({
            id: jobId,
            created: false,
        });
        await expect(readJobs(p)).resolves.toStrictEqual([{ id: jobId, lane: 'tick', status: 'pending' }]);
    });

test('the job of a schedule, then drain(): it runs, with the payload of the schedule', async () => {
    const { sqlane, runner } = await freshRunner();
    const report = defineLane({ name: 'report' });
    const daily = defineSchedule({ lane: report, key: 'daily', timing: { cron: '0 6 * * *' }, payload: { kind: 'full' } });
    /** @type {unknown[]} */
    const payloads = [];

    runner.mount([defineHandler({
        lane: report,
        handler: ({ payload }) => {
            payloads.push(payload);
        },
    })]);
    await addScheduledJob(sqlane, daily, { connection: testAdapter.pool });
    await expect(runner.drain()).resolves.toStrictEqual({ completed: 1, retried: 0, failed: 0 });
    expect(payloads).toStrictEqual([{ kind: 'full' }]);
});
