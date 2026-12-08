// The health of the schedules: the ends of their jobs (the streak of failures, the last job after cleanup), the
// firing problems (no runner, a job that sqlane refuses), how overdue they are, and the list by these and by the next
// time. See docs/design.md › Schedules.
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, inject, test, vi } from 'vitest';
import { createSqlane, defineLane, defineDatabaseScheduleFiring, FatalJobError, InvalidParamsError } from '../../src/index.js';
import { createMaintenance } from '../../src/maintenance.js';
import { createStore } from '../../src/store/store.js';
import { recordingAdapter, rowsReadBy } from './helpers/statements.js';
import { createTestAdapter } from './helpers/test_adapter.js';
import { connectTestDatabase } from '../support/test_database.js';
import { handle, runnerOf, schedule, testLane } from '../support/runners.js';

/** @typedef {import('../../src/types.js').Sqlane<any>} Sqlane */
/** @typedef {import('../../src/types.js').SqlaneEvent} SqlaneEvent */

const isPostgres = inject('databaseDialect') === 'postgres';
const KEY = isPostgres ? 'key' : '`key`';
const ANALYZE = isPostgres ? 'ANALYZE' : 'ANALYZE TABLE';
const HOUR = 3_600_000;

/** @type {import('../support/test_database.js').TestDatabaseConnection} */
let database;
/** @type {import('./helpers/test_adapter.js').TestAdapter} */
let testAdapter;
let prefixCount = 0;
/** @type {Sqlane[]} */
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
 * @param {string} p
 * @param {Record<string, unknown>} [options]
 * @returns {{ sqlane: Sqlane, events: SqlaneEvent[] }}
 */
function instanceOn(p, options = {}) {
    /** @type {SqlaneEvent[]} */
    const events = [];
    const sqlane = createSqlane(/** @type {any} */ ({
        adapter: testAdapter.adapter,
        tablePrefix: p,
        pollInterval: '100ms',
        onEvent: (/** @type {SqlaneEvent} */ event) => events.push(event),
        ...options,
    }));

    instances.push(sqlane);

    return { sqlane, events };
}

/**
 * @param {Record<string, unknown>} [options]
 * @returns {Promise<{ sqlane: Sqlane, p: string, events: SqlaneEvent[] }>}
 */
async function freshSqlane(options = {}) {
    prefixCount++;

    const p = `${database.tablePrefix}${prefixCount}_`;
    const { sqlane, events } = instanceOn(p, options);

    await sqlane.schema.migrate();

    return { sqlane, p, events };
}

/**
 * @param {string} sql With `?` placeholders: `$n` on PostgreSQL.
 * @param {unknown[]} [params]
 * @returns {Promise<Record<string, unknown>[]>}
 */
function query(sql, params = []) {
    let index = 0;

    return database.query(isPostgres ? sql.replaceAll('?', () => `$${++index}`) : sql, params);
}

/** @returns {Promise<number>} The database time, in ms. */
async function dbNow() {
    const [row] = await query(isPostgres
        ? 'SELECT floor(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint AS ms'
        : 'SELECT TIMESTAMPDIFF(MICROSECOND, \'1970-01-01\', UTC_TIMESTAMP(3)) DIV 1000 AS ms');

    return Number(row.ms);
}

/**
 * @param {number} ms
 * @returns {string} A time parameter.
 */
function sqlTime(ms) {
    const iso = new Date(ms).toISOString();

    return isPostgres ? iso : iso.replace('T', ' ').replace('Z', '');
}

/**
 * @param {string} p
 * @param {string} id `<lane>:<key>`.
 * @param {Record<string, number | null>} times Columns, by the ms from now (null: NULL).
 */
async function setTimes(p, id, times) {
    const now = await dbNow();
    const columns = Object.keys(times);

    await query(`UPDATE ${p}schedules SET ${columns.map(column => `${column} = ?`).join(', ')} WHERE id = ?`, [
        ...columns.map(column => (times[column] === null
            ? null
            : sqlTime(now + /** @type {number} */ (times[column])))),
        id,
    ]);
}

/**
 * Makes the next scheduled time of a schedule `every: '1h'` 300 ms from now, on the grid of its timing.
 * @param {string} p
 * @param {string} id
 */
async function dueSoon(p, id) {
    await setTimes(p, id, { every_from: 300 - HOUR, next_scheduled_at: 300, fire_at: 300 });
}

/**
 * @param {() => unknown} condition
 * @param {number} [timeoutMs]
 * @returns {Promise<void>}
 */
async function waitFor(condition, timeoutMs = 5000) {
    await vi.waitFor(async () => {
        await expect(Promise.resolve(condition())).resolves.toBe(true);
    }, { timeout: timeoutMs, interval: 20 });
}

/**
 * A handler that throws a FatalJobError while `mode.fail`.
 * @param {{ fail: boolean }} mode
 * @returns {() => void}
 */
function failingWhile(mode) {
    return () => {
        if (mode.fail) {
            throw new FatalJobError('broken');
        }
    };
}

/**
 * @param {string} lane
 * @param {string} key
 * @param {Record<string, unknown>} [fields]
 * @returns {import('../../src/types.js').ScheduleOptions<any>}
 */
function item(lane, key, fields = {}) {
    return /** @type {any} */ ({ lane: testLane(lane), key, timing: { every: '1h' }, payload: { key }, ...fields });
}

/**
 * @param {Sqlane} sqlane
 * @param {string} lane
 * @param {string} key
 * @returns {Promise<import('../../src/types.js').ScheduleRecord>}
 */
async function recordOf(sqlane, lane, key) {
    return /** @type {import('../../src/types.js').ScheduleRecord} */ (
        await sqlane.schedules.get({ schedule: { lane, key } }));
}

/**
 * @param {string} p
 * @returns {Promise<Record<string, unknown>[]>} The stored job ends.
 */
function storedEnds(p) {
    return query(`SELECT job_id, outcome FROM ${p}schedule_job_ends ORDER BY id`);
}

const NOW = isPostgres ? 'clock_timestamp()' : 'UTC_TIMESTAMP(3)';

/**
 * Stores failed ends of jobs of the lane 'spin', 'unc' or 'gone' by SQL, as a completion whose row was held does.
 * @param {string} p
 * @param {{ key: string, jobId: string, daysAgo: number }[]} ends Of the lane of the key's prefix: k0, k1 of 'unc';
 *     'gone' of 'unc'; kNNN of 'spin'.
 */
async function storeEnds(p, ends) {
    for (const { key, jobId, daysAgo } of ends) {
        const lane = /^k\d{3}$/.test(key) ? 'spin' : 'unc';
        const at = isPostgres ? `clock_timestamp() - interval '${daysAgo} days'` : `UTC_TIMESTAMP(3) - INTERVAL ${daysAgo} DAY`;

        // oxlint-disable-next-line no-await-in-loop -- a few rows
        await query(`INSERT INTO ${p}schedule_job_ends (lane, schedule_key, job_id, scheduled_at, outcome, ended_at)
            VALUES (?, ?, ?, ${at}, 'failed', ${at})`, [lane, key, jobId]);
    }
}

/**
 * @param {Sqlane} sqlane
 * @param {import('../../src/types.js').ScheduleListParams} options
 * @returns {Promise<string[][]>} The keys of each page, the pages read to the end.
 */
async function pagesOf(sqlane, options) {
    /** @type {string[][]} */
    const pages = [];
    /** @type {string | null} */
    let cursor = null;

    do {
        /** @type {import('../../src/types.js').SchedulePage} */
        // oxlint-disable-next-line no-await-in-loop -- one page after the other
        const page = await sqlane.schedules.list({ ...options, cursor });

        pages.push(page.schedules.map(({ key }) => key));
        cursor = page.nextCursor;
    } while (cursor);

    return pages;
}

/**
 * A fair group that is not a string (sqlane refuses the job) while `mode.refuse`.
 * @param {{ refuse: boolean }} mode
 * @returns {string}
 */
function groupWhile(mode) {
    return /** @type {any} */ (mode.refuse ? 5 : 'g');
}

describe('job ends', () => {
    test('the streak: failures add up, the failed event carries it; a cancel and a remove never count; a completion '
        + 'resets it; lastJob keeps its status and error after cleanup', async () => {
        const { sqlane, p } = await freshSqlane();
        const store = createStore(testAdapter.adapter, p);
        const mode = { fail: true };
        // A runner that fires, and one that runs the jobs
        const firing = runnerOf(sqlane);
        const { sqlane: worker, events } = instanceOn(p);
        const running = runnerOf(worker);

        await sqlane.schedules.create({ connection: testAdapter.pool, schedule: item('health', 'a') });
        firing.mount([defineDatabaseScheduleFiring({ lane: testLane('health') })]);
        running.mount([handle('health', failingWhile(mode))]);
        await firing.start();
        await running.start();

        const failed = () => events.filter(event => event.type === 'failed');

        for (const count of [1, 2]) {
            // oxlint-disable-next-line no-await-in-loop -- in order
            await dueSoon(p, 'health:a');
            // oxlint-disable-next-line no-await-in-loop -- in order
            await waitFor(() => failed().length === count);
            expect(failed().at(-1)).toMatchObject({ failedJobsInARow: count, schedule: { key: 'a' } });
        }

        await expect(recordOf(sqlane, 'health', 'a')).resolves.toMatchObject({
            failedJobsInARow: 2,
            lastJob: { status: 'failed', error: { name: 'FatalJobError', message: 'broken' } },
        });

        // A cancelled job: not counted; lastJob is failed with JobCancelledError
        running.pauseLocally({ lane: 'health' });
        await dueSoon(p, 'health:a');
        await waitFor(async () => (await recordOf(sqlane, 'health', 'a')).lastJob?.status === 'pending');

        const cancelled = /** @type {string} */ ((await recordOf(sqlane, 'health', 'a')).lastJob?.id);

        await sqlane.jobs.cancel({ connection: testAdapter.pool, jobIds: [cancelled] });
        // Stored by the cancel (an application's transaction never locks the schedule), folded by a sweep
        await expect(storedEnds(p)).resolves.toStrictEqual([{ job_id: cancelled, outcome: 'cancelled' }]);
        await expect(store.foldEnds(100, null)).resolves.toMatchObject({ folded: 1, waiting: 0 });
        await expect(storedEnds(p)).resolves.toStrictEqual([]);
        await query(`DELETE FROM ${p}jobs WHERE id = ?`, [cancelled]);
        await expect(recordOf(sqlane, 'health', 'a')).resolves.toMatchObject({
            failedJobsInARow: 2,
            lastJob: { id: cancelled, status: 'failed', error: { name: 'JobCancelledError' } },
        });

        // A removed job: not counted; 'removed'
        await dueSoon(p, 'health:a');
        await waitFor(async () => (await recordOf(sqlane, 'health', 'a')).lastJob?.id !== cancelled);

        const removed = /** @type {string} */ ((await recordOf(sqlane, 'health', 'a')).lastJob?.id);

        await sqlane.jobs.remove({ connection: testAdapter.pool, jobIds: [removed] });
        await store.foldEnds(100, null);
        await expect(recordOf(sqlane, 'health', 'a')).resolves.toMatchObject({
            failedJobsInARow: 2,
            lastJob: { id: removed, status: 'removed', finishedAt: null, error: null },
        });

        // A completion resets it; after the cleanup of the job, its end stays
        mode.fail = false;
        running.resumeLocally({ lane: 'health' });
        await dueSoon(p, 'health:a');
        await waitFor(async () => (await recordOf(sqlane, 'health', 'a')).lastJob?.status === 'completed');

        const completed = await recordOf(sqlane, 'health', 'a');

        expect(completed.failedJobsInARow).toBe(0);
        await query(`DELETE FROM ${p}jobs`);
        await expect(recordOf(sqlane, 'health', 'a')).resolves.toMatchObject({
            failedJobsInARow: 0,
            lastJob: { id: completed.lastJob?.id, status: 'completed', finishedAt: completed.lastJob?.finishedAt,
                error: null },
        });

        // A failed job deleted by retention: its status and error still show
        mode.fail = true;
        await dueSoon(p, 'health:a');
        await waitFor(() => failed().length === 3);
        expect(failed().at(-1)).toMatchObject({ failedJobsInARow: 1 });

        const live = /** @type {import('../../src/types.js').ScheduleLastJob} */ (
            (await recordOf(sqlane, 'health', 'a')).lastJob);

        await query(`DELETE FROM ${p}jobs`);
        await expect(recordOf(sqlane, 'health', 'a')).resolves.toMatchObject({
            failedJobsInARow: 1,
            lastJob: { status: 'failed', finishedAt: live.finishedAt, error: live.error },
        });
        expect(live.error).toMatchObject({ name: 'FatalJobError' });
        // A run-now job never counts, nor shows as lastJob
        await sqlane.schedules.runNow({ connection: testAdapter.pool, schedule: { lane: testLane('health'), key: 'a' } });
        await waitFor(() => failed().length === 4);
        expect(failed().at(-1)).toMatchObject({ failedJobsInARow: null });
        await expect(recordOf(sqlane, 'health', 'a')).resolves.toMatchObject({ failedJobsInARow: 1 });
    }, 30_000);

    test('the fast path never waits on a schedule row: a row held by a transaction gets its ends from the sweep',
        async () => {
            const { sqlane, p } = await freshSqlane();
            const mode = { fail: true };
            const runner = runnerOf(sqlane);
            const { sqlane: worker, events: workerEvents } = instanceOn(p);
            const running = runnerOf(worker);

            await sqlane.schedules.create({ connection: testAdapter.pool, schedule: item('held', 'a') });
            runner.mount([defineDatabaseScheduleFiring({ lane: testLane('held') })]);
            running.mount([handle('held', failingWhile(mode))]);
            await runner.start();
            running.pauseLocally({ lane: 'held' });
            await running.start();
            await dueSoon(p, 'held:a');
            await waitFor(async () => (await recordOf(sqlane, 'held', 'a')).lastJob?.status === 'pending');

            // An application's transaction holds the row; the job fails meanwhile
            const holder = await testAdapter.connect();

            try {
                await holder.begin();
                await holder.execute(`SELECT id FROM ${p}schedules WHERE id = 'held:a' FOR UPDATE`);
                running.resumeLocally({ lane: 'held' });
                await waitFor(() => workerEvents.some(event => event.type === 'failed'));
                // Its count replays the stored ends, with the row's
                expect(workerEvents.find(event => event.type === 'failed')).toMatchObject({ failedJobsInARow: 1 });
                await expect(storedEnds(p)).resolves.toMatchObject([{ outcome: 'failed' }]);
            } finally {
                await holder.commit();
                holder.release();
            }

            // The sweep of the process that stored it, 5 s later
            await waitFor(async () => (await recordOf(sqlane, 'held', 'a')).failedJobsInARow === 1, 12_000);
            await expect(storedEnds(p)).resolves.toStrictEqual([]);

            // A completion, the row held: stored, folded; the streak ends
            mode.fail = false;
            running.pauseLocally({ lane: 'held' });
            await dueSoon(p, 'held:a');
            await waitFor(async () => (await recordOf(sqlane, 'held', 'a')).lastJob?.status === 'pending');

            const again = await testAdapter.connect();

            try {
                await again.begin();
                await again.execute(`SELECT id FROM ${p}schedules WHERE id = 'held:a' FOR UPDATE`);
                running.resumeLocally({ lane: 'held' });
                await waitFor(() => workerEvents.some(event => event.type === 'completed'));
                await expect(storedEnds(p)).resolves.toMatchObject([{ outcome: 'completed' }]);
            } finally {
                await again.commit();
                again.release();
            }

            await waitFor(async () => (await recordOf(sqlane, 'held', 'a')).failedJobsInARow === 0, 12_000);
            await expect(recordOf(sqlane, 'held', 'a')).resolves.toMatchObject({ lastJob: { status: 'completed' } });
            await expect(storedEnds(p)).resolves.toStrictEqual([]);
        }, 40_000);

    test('a sweep while 120 schedules with ends are held: each batch after the last, no tight loop; folded after the '
        + 'commit', async () => {
        const { sqlane, p } = await freshSqlane();
        const keys = Array.from({ length: 120 }, (_, index) => `k${String(index).padStart(3, '0')}`);

        await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: keys.map(key => item('spin', key)) });
        await storeEnds(p, keys.map(key => ({ key, jobId: `j-${key}`, daysAgo: 0 })));

        const store = createStore(testAdapter.adapter, p);
        let calls = 0;
        const counted = { ...store, foldEnds: (/** @type {number} */ limit, /** @type {any} */ after) => {
            calls++;

            return store.foldEnds(limit, after);
        } };
        let state = 'started';
        const maintenance = createMaintenance(/** @type {any} */ ({
            store: counted, running: new Map(), cleanup: false, state: () => state,
            timings: { leaseMs: 30_000, recoveryIntervalMs: 1e9, cleanupIntervalMs: 1e9, foldEndsMs: 500 },
            setTimer: (/** @type {() => void} */ func, /** @type {number} */ ms) => setTimeout(func, ms),
            emit: () => {}, reportError: () => {}, armRateWake: () => {}, wake: () => {}, hintChannel: {},
        }));
        const holder = await testAdapter.connect();

        try {
            await holder.begin();
            await holder.execute(`SELECT id FROM ${p}schedules WHERE lane = 'spin' ORDER BY id FOR UPDATE`);
            maintenance.foldEndsSoon();
            await sleep(2000);
            // A pass of 2 batches every 500 ms, not hundreds of calls
            expect(calls).toBeGreaterThanOrEqual(2);
            expect(calls).toBeLessThanOrEqual(10);
            await expect(storedEnds(p)).resolves.toHaveLength(120);
        } finally {
            await holder.commit();
            holder.release();
        }

        await waitFor(async () => (await storedEnds(p)).length === 0);
        state = 'closed';
        await expect(recordOf(sqlane, 'spin', 'k119')).resolves.toMatchObject({ failedJobsInARow: 1 });
    });

    test('an end that a transaction inserted and has not committed: the sweep and the delete of old ends do not wait '
        + 'on it, and the transaction then writes a folded schedule without a deadlock', async () => {
        const { sqlane, p } = await freshSqlane();

        await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: ['k0', 'k1']
            .map(key => item('unc', key)) });
        // A committed end of k0, and an end of a schedule removed 2 days ago
        await storeEnds(p, [{ key: 'k0', jobId: 'c0', daysAgo: 0 }, { key: 'gone', jobId: 'old', daysAgo: 2 }]);

        const store = createStore(testAdapter.adapter, p);
        const holder = await testAdapter.connect();

        try {
            await holder.begin();
            // The application's transaction: jobs.cancel stored an end of k1
            await holder.execute(`INSERT INTO ${p}schedule_job_ends (lane, schedule_key, job_id, scheduled_at, outcome,
                ended_at) VALUES ('unc', 'k1', 'unc', ${NOW}, 'cancelled', ${NOW})`);

            const started = Date.now();

            await expect(store.foldEnds(100, null)).resolves.toMatchObject({ folded: 1, waiting: 0 });
            await expect(store.deleteOrphanEnds(1000)).resolves.toBe(1);
            expect(Date.now() - started).toBeLessThan(2000);
            // Then the transaction writes k0, folded just before
            await holder.execute(`UPDATE ${p}schedules SET updated_at = updated_at WHERE id = 'unc:k0'`);
        } finally {
            await holder.commit();
            holder.release();
        }

        await expect(storedEnds(p)).resolves.toStrictEqual([{ job_id: 'unc', outcome: 'cancelled' }]);
        await expect(recordOf(sqlane, 'unc', 'k0')).resolves.toMatchObject({ failedJobsInARow: 1 });
    });

    test('no end of a schedule without a row: remove with cancelWaitingJobs, then jobs of removed and moved schedules '
        + 'that complete or fail store none; a young orphan makes no sweep', async () => {
        const { sqlane, p } = await freshSqlane();
        const store = createStore(testAdapter.adapter, p);
        const firing = runnerOf(sqlane);
        const ids = ['orph:a', 'orph:b', 'orph:c', 'orph:e', 'orph2:d'];

        await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: ['a', 'b', 'c', 'e']
            .map(key => item('orph', key)) });
        await sqlane.schedules.create({ connection: testAdapter.pool, schedule: item('orph2', 'd') });
        firing.mount([defineDatabaseScheduleFiring({ lane: testLane('orph') }), defineDatabaseScheduleFiring({ lane: testLane('orph2') })]);
        await firing.start();

        for (const id of ids) {
            // oxlint-disable-next-line no-await-in-loop -- a few rows
            await dueSoon(p, id);
        }

        await waitFor(async () => Number((await query(`SELECT COUNT(*) AS n FROM ${p}jobs`))[0].n) === ids.length);

        // The waiting jobs of a and b, cancelled by their remove: the same transaction deletes the rows
        await expect(sqlane.schedules.remove({ connection: testAdapter.pool, schedules: ['a', 'b']
            .map(key => ({ lane: testLane('orph'), key })), cancelWaitingJobs: true })).resolves
            .toMatchObject({ affectedCount: 2 });
        const [cancelled] = await query(`SELECT COUNT(*) AS n FROM ${p}jobs WHERE status = 'failed'`);

        expect(Number(cancelled.n)).toBe(2);
        await expect(storedEnds(p)).resolves.toStrictEqual([]);

        // c removed, d moved to another lane; then the jobs of c and e fail, d's completes
        await sqlane.schedules.remove({ connection: testAdapter.pool, schedule: { lane: testLane('orph'), key: 'c' } });
        await sqlane.schedules.moveToLane({ connection: testAdapter.pool, from: testLane('orph2'),
            to: testLane('orph2_moved') });

        const { sqlane: worker } = instanceOn(p);
        const running = runnerOf(worker);
        /** @type {string[]} */
        const ran = [];

        running.mount([
            handle('orph', (/** @type {any} */ { job }) => {
                ran.push(job.id);

                throw new FatalJobError('broken');
            }),
            handle('orph2', (/** @type {any} */ { job }) => {
                ran.push(job.id);
            }),
        ]);
        await running.start();
        await waitFor(async () => (await recordOf(sqlane, 'orph', 'e')).lastJob?.status === 'failed');
        await waitFor(() => ran.length === 3);
        await expect(storedEnds(p)).resolves.toStrictEqual([]);

        // An orphan end a day old makes the recovery sweep; a younger one does not, an end of a row does
        await storeEnds(p, [{ key: 'gone', jobId: 'young', daysAgo: 0 }]);
        await expect(store.findRecoveryWork(100)).resolves.toMatchObject({ jobEnds: false });
        await sqlane.schedules.create({ connection: testAdapter.pool, schedule: item('unc', 'k0') });
        await storeEnds(p, [{ key: 'k0', jobId: 'of_a_row', daysAgo: 0 }]);
        await expect(store.findRecoveryWork(100)).resolves.toMatchObject({ jobEnds: true });
        await query(`DELETE FROM ${p}schedule_job_ends WHERE job_id = 'of_a_row'`);
        await storeEnds(p, [{ key: 'gone', jobId: 'old', daysAgo: 2 }]);
        await expect(store.findRecoveryWork(100)).resolves.toMatchObject({ jobEnds: true });
    });
});

describe('firing problems', () => {
    test('job_not_added: events with the tries, no error event; the row keeps its time, so a runner that can build '
        + 'the job adds it on time; then the problem clears', async () => {
        const { sqlane, p, events } = await freshSqlane();
        // This release's lane refuses the payload (a fairGroup that throws); the next release's accepts it
        const strict = defineLane({ name: 'refusing', fairGroup: (/** @type {any} */ { payload }) => payload.group });
        const lenient = defineLane({ name: 'refusing' });

        await sqlane.schedules.create({ connection: testAdapter.pool,
            schedule: /** @type {any} */ ({ lane: lenient, key: 'a', timing: { every: '1h' }, payload: { group: 5 } }) });
        runnerOf(sqlane).mount([handle(strict, () => {})]);
        await runnerOf(sqlane).start();
        await dueSoon(p, 'refusing:a');

        const refused = () => events.filter(event => event.type === 'schedule_job_not_added');

        await waitFor(() => refused().length === 1);
        expect(refused()[0]).toMatchObject({ lane: 'refusing', scheduleKey: 'a', failedTriesInARow: 1,
            error: { name: 'InvalidParamsError' } });

        const record = await recordOf(sqlane, 'refusing', 'a');
        const due = /** @type {Date} */ (record.nextScheduledAt);

        expect(record.firingProblem).toStrictEqual({
            reason: 'job_not_added', since: expect.any(Date), scheduledAt: due, failedTriesInARow: 1,
            error: expect.objectContaining({ name: 'InvalidParamsError' }),
        });
        await expect(sqlane.schedules.list({ filter: { firingProblem: 'job_not_added' } })).resolves.toMatchObject({
            schedules: [{ key: 'a' }],
        });
        await expect(sqlane.schedules.list({ filter: { firingProblem: 'job_not_added', lane: 'other' } }))
            .resolves.toMatchObject({ schedules: [] });

        // The back-off of this runner (5 s) does not delay the runner of the next release
        const { sqlane: next } = instanceOn(p);
        const startedAt = Date.now();

        runnerOf(next).mount([handle(lenient, () => {})]);
        await runnerOf(next).start();
        await waitFor(async () => (await recordOf(sqlane, 'refusing', 'a')).lastJob !== null, 4000);
        expect(Date.now() - startedAt).toBeLessThan(4000);
        await expect(recordOf(sqlane, 'refusing', 'a')).resolves.toMatchObject({
            firingProblem: null,
            lastJob: { scheduledAt: due },
            lastScheduledAt: due,
        });
        expect(events.filter(event => event.type === 'error')).toStrictEqual([]);
    }, 20_000);

    test('job_not_added backs off 5 s, then 10 s, in each runner; the tries count across the runners', async () => {
        const { sqlane, p, events } = await freshSqlane();
        const strict = defineLane({ name: 'refusing2', fairGroup: (/** @type {any} */ { payload }) => payload.group });

        await sqlane.schedules.create({ connection: testAdapter.pool, schedule: /** @type {any} */ ({
            lane: defineLane({ name: 'refusing2' }), key: 'a', timing: { every: '1h' }, payload: { group: 5 } }) });
        runnerOf(sqlane).mount([handle(strict, () => {})]);
        await runnerOf(sqlane).start();
        await dueSoon(p, 'refusing2:a');

        const refused = () => events.filter(event => event.type === 'schedule_job_not_added');

        await waitFor(() => refused().length === 1);

        const first = Date.now();

        await waitFor(() => refused().length === 2, 8000);
        expect(Date.now() - first).toBeGreaterThan(4000);
        expect(refused()[1]).toMatchObject({ failedTriesInARow: 2 });
        await expect(recordOf(sqlane, 'refusing2', 'a')).resolves.toMatchObject({
            firingProblem: { reason: 'job_not_added', failedTriesInARow: 2 },
        });

        // Paused: no problem shows
        await sqlane.schedules.pause({ connection: testAdapter.pool, schedule: { lane: 'refusing2', key: 'a' },
            reason: 'ops' });
        await expect(recordOf(sqlane, 'refusing2', 'a')).resolves.toMatchObject({ firingProblem: null,
            overdueMs: null });
        // Resumed: its next time is after the refused one; the problem is over
        await sqlane.schedules.resume({ connection: testAdapter.pool, schedule: { lane: 'refusing2', key: 'a' },
            reason: 'ops' });
        await expect(recordOf(sqlane, 'refusing2', 'a')).resolves.toMatchObject({ paused: false, firingProblem: null });
        await expect(sqlane.schedules.list({ filter: { firingProblem: 'job_not_added' } }))
            .resolves.toMatchObject({ schedules: [] });
    }, 20_000);

    test('job_not_added over: a timing update moves the next time past the refused one; a payload over the '
        + 'maxPayloadBytes of the runner\'s instance is refused too', async () => {
        const { sqlane, p, events } = await freshSqlane();
        const lane = testLane('big');

        await sqlane.schedules.create({ connection: testAdapter.pool, schedule: { lane, key: 'a', timing: { every: '1h' },
            payload: { text: 'x'.repeat(2000) } } });

        // A runner of an instance whose maxPayloadBytes is below the stored payload
        const { sqlane: small, events: smallEvents } = instanceOn(p, { maxPayloadBytes: 1000 });

        runnerOf(small).mount([handle(lane, () => {})]);
        await runnerOf(small).start();
        await dueSoon(p, 'big:a');
        await waitFor(() => smallEvents.some(event => event.type === 'schedule_job_not_added'));
        expect(smallEvents.find(event => event.type === 'schedule_job_not_added')).toMatchObject({
            lane: 'big', scheduleKey: 'a', failedTriesInARow: 1, error: { name: 'PayloadTooLargeError' },
        });
        await expect(recordOf(sqlane, 'big', 'a')).resolves.toMatchObject({
            firingProblem: { reason: 'job_not_added', error: { name: 'PayloadTooLargeError' } },
        });
        await runnerOf(small).close({ deadline: 0 });

        // A new timing: the next time moves, the refused time is not tried again
        await sqlane.schedules.update({ connection: testAdapter.pool, schedule: { lane, key: 'a',
            timing: { every: '2h' } } });
        await expect(recordOf(sqlane, 'big', 'a')).resolves.toMatchObject({ firingProblem: null });
        expect(events.filter(event => event.type === 'error')).toStrictEqual([]);
    });

    test('job_not_added of a code-defined schedule (its lane refuses the job after the check of the mount): the event '
        + 'and the record, no error event', async () => {
        const { sqlane, events } = await freshSqlane();
        const mode = { refuse: false };
        const strict = defineLane({ name: 'refusing3', fairGroup: () => groupWhile(mode) });

        runnerOf(sqlane).mount([schedule(/** @type {any} */ (strict), { key: 'c', every: '1s', payload: {} })]);
        mode.refuse = true;
        await runnerOf(sqlane).start();
        await waitFor(() => events.some(event => event.type === 'schedule_job_not_added'));
        expect(events.find(event => event.type === 'schedule_job_not_added')).toMatchObject({
            lane: 'refusing3', scheduleKey: 'c', failedTriesInARow: 1, error: { name: 'InvalidParamsError' },
        });
        await expect(recordOf(sqlane, 'refusing3', 'c')).resolves.toMatchObject({
            definedIn: 'code', firingProblem: { reason: 'job_not_added', failedTriesInARow: 1 }, lastJob: null,
        });
        expect(events.filter(event => event.type === 'error')).toStrictEqual([]);
    });

    test('no_runner: none for 2 minutes after the creation; then lastRunnerSeenAt null, or the last stamp; none '
        + 'while paused or once a runner stamps', async () => {
        const { sqlane, p } = await freshSqlane();

        await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: [
            item('nobody', 'a'), item('nobody', 'b'),
        ] });
        await sqlane.schedules.create({ connection: testAdapter.pool, schedule: item('somebody', 'c') });
        await expect(recordOf(sqlane, 'nobody', 'a')).resolves.toMatchObject({ firingProblem: null });

        // Created 3 minutes ago, never fired
        await query(`UPDATE ${p}schedules SET created_at = ?`, [sqlTime((await dbNow()) - 180_000)]);
        await expect(recordOf(sqlane, 'nobody', 'a')).resolves.toMatchObject({
            firingProblem: { reason: 'no_runner', lastRunnerSeenAt: null },
        });

        // A runner last stamped the lane 150 s ago
        const seen = (await dbNow()) - 150_000;

        await query(`INSERT INTO ${p}schedule_coverage (lane, scope, covered_since, last_fired_at) VALUES (?, '', ?, ?)`,
            ['nobody', sqlTime(seen - 1000), sqlTime(seen)]);
        await expect(recordOf(sqlane, 'nobody', 'a')).resolves.toMatchObject({
            firingProblem: { reason: 'no_runner', lastRunnerSeenAt: new Date(seen) },
        });
        await expect(pagesOf(sqlane, { filter: { firingProblem: 'no_runner' }, pageSize: 1 }))
            .resolves.toStrictEqual([['a'], ['b'], ['c']]);
        await expect(pagesOf(sqlane, { filter: { firingProblem: 'no_runner', lane: 'nobody' } }))
            .resolves.toStrictEqual([['a', 'b']]);

        // Paused: none
        await sqlane.schedules.pause({ connection: testAdapter.pool, schedule: { lane: 'nobody', key: 'b' },
            reason: 'ops' });
        await expect(recordOf(sqlane, 'nobody', 'b')).resolves.toMatchObject({ firingProblem: null });
        await expect(pagesOf(sqlane, { filter: { firingProblem: 'no_runner' } })).resolves.toStrictEqual([['a', 'c']]);

        // A runner mounts the lane: it stamps, the problem goes
        runnerOf(sqlane).mount([handle('nobody', () => {})]);
        await runnerOf(sqlane).start();
        await waitFor(async () => (await recordOf(sqlane, 'nobody', 'a')).firingProblem === null);
        await expect(pagesOf(sqlane, { filter: { firingProblem: 'no_runner' } })).resolves.toStrictEqual([['c']]);
    }, 20_000);

    test('no_runner of code-defined schedules: by the coverage of their key; with the database-defined ones, by lane '
        + 'and key and by the next time, filtered by definedIn', async () => {
        const { sqlane, p } = await freshSqlane();
        const runner = runnerOf(sqlane);

        // Two code-defined schedules of a lane that also has database-defined ones, mounted once
        runner.mount([schedule('mixed', { key: 'c1', every: '1h' }), schedule('mixed', { key: 'c2', every: '2h' })]);
        await runner.start();
        await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: [item('mixed', 'd1')] });
        await waitFor(async () => (await query(`SELECT 1 FROM ${p}schedule_coverage WHERE scope = 'c2'`)).length > 0);
        await runner.close({ deadline: 0 });

        const old = sqlTime((await dbNow()) - 180_000);

        // c1 and the lane's database-defined rows: no stamp for 3 minutes; c2: stamped now
        await query(`UPDATE ${p}schedules SET created_at = ?`, [old]);
        await query(`UPDATE ${p}schedule_coverage SET last_fired_at = ? WHERE scope <> 'c2'`, [old]);
        await query(`DELETE FROM ${p}schedule_coverage WHERE scope = ''`);
        await query(`UPDATE ${p}schedule_coverage SET last_fired_at = ${NOW} WHERE scope = 'c2'`);

        const { sqlane: reader } = instanceOn(p);

        await expect(recordOf(reader, 'mixed', 'c1')).resolves.toMatchObject({
            definedIn: 'code', firingProblem: { reason: 'no_runner' },
        });
        await expect(recordOf(reader, 'mixed', 'c2')).resolves.toMatchObject({ firingProblem: null });
        await expect(pagesOf(reader, { filter: { firingProblem: 'no_runner' }, pageSize: 1 }))
            .resolves.toStrictEqual([['c1'], ['d1']]);
        await expect(pagesOf(reader, { filter: { firingProblem: 'no_runner', definedIn: 'code' } }))
            .resolves.toStrictEqual([['c1']]);
        await expect(pagesOf(reader, { filter: { firingProblem: 'no_runner', definedIn: 'database', lane: 'mixed' } }))
            .resolves.toStrictEqual([['d1']]);

        // By the next time: the soonest first
        await setTimes(p, 'mixed:d1', { next_scheduled_at: HOUR, fire_at: HOUR });
        await setTimes(p, 'mixed:c1', { next_scheduled_at: 2 * HOUR, fire_at: 2 * HOUR });
        await expect(pagesOf(reader, { filter: { firingProblem: 'no_runner' }, orderBy: 'nextScheduledAt', pageSize: 1 }))
            .resolves.toStrictEqual([['d1'], ['c1']]);
        await expect(pagesOf(reader, { filter: { firingProblem: 'no_runner', paused: true } }))
            .resolves.toStrictEqual([[]]);
    });
});

describe('overdue and the filters', () => {
    test('overdueMs: database time minus the due time; minOverdue and minFailedJobsInARow, alone and with a lane, '
        + 'paged', async () => {
        const { sqlane, p } = await freshSqlane();

        await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: [
            item('late', 'a'), item('late', 'b'), item('late', 'c'),
        ] });
        await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: [
            item('other', 'd'), item('other', 'e'),
        ] });
        await setTimes(p, 'late:a', { next_scheduled_at: -2 * HOUR, fire_at: -2 * HOUR });
        await setTimes(p, 'late:b', { next_scheduled_at: -10 * 60_000, fire_at: -10 * 60_000 });
        await setTimes(p, 'other:d', { next_scheduled_at: -3 * HOUR, fire_at: -3 * HOUR });
        await query(`UPDATE ${p}schedules SET failed_jobs_in_a_row = CASE ${KEY}
            WHEN 'a' THEN 3 WHEN 'c' THEN 1 WHEN 'e' THEN 2 ELSE 0 END`);

        const a = await recordOf(sqlane, 'late', 'a');

        expect(a.overdueMs).toBeGreaterThanOrEqual(2 * HOUR);
        expect(a.overdueMs).toBeLessThan((2 * HOUR) + 60_000);
        expect(a.failedJobsInARow).toBe(3);
        await expect(recordOf(sqlane, 'late', 'c')).resolves.toMatchObject({ overdueMs: null });

        await expect(pagesOf(sqlane, { filter: { minOverdue: '1h' }, pageSize: 1 })).resolves.toStrictEqual([['a'], ['d']]);
        await expect(pagesOf(sqlane, { filter: { minOverdue: '5m' }, pageSize: 2 }))
            .resolves.toStrictEqual([['a', 'b'], ['d']]);
        await expect(pagesOf(sqlane, { filter: { minOverdue: 60_000, lane: 'late' } }))
            .resolves.toStrictEqual([['a', 'b']]);
        await expect(pagesOf(sqlane, { filter: { minFailedJobsInARow: 1 }, pageSize: 2 }))
            .resolves.toStrictEqual([['a', 'c'], ['e']]);
        await expect(pagesOf(sqlane, { filter: { minFailedJobsInARow: 2 } })).resolves.toStrictEqual([['a', 'e']]);
        await expect(pagesOf(sqlane, { filter: { minFailedJobsInARow: 2, lane: ['other'] } }))
            .resolves.toStrictEqual([['e']]);
        await expect(pagesOf(sqlane, { filter: { minFailedJobsInARow: 1, minOverdue: '1h' } }))
            .resolves.toStrictEqual([['a']]);

        // Paused: not overdue
        await sqlane.schedules.pause({ connection: testAdapter.pool, schedule: { lane: 'late', key: 'a' },
            reason: 'ops' });
        await expect(recordOf(sqlane, 'late', 'a')).resolves.toMatchObject({ overdueMs: null });
        await expect(pagesOf(sqlane, { filter: { minOverdue: '1h' } })).resolves.toStrictEqual([['d']]);
    });

    test('the arguments of the filters and of the order are checked', async () => {
        const { sqlane } = await freshSqlane();
        const refused = [
            { filter: { minFailedJobsInARow: 0 } },
            { filter: { minFailedJobsInARow: 1.5 } },
            { filter: { minOverdue: 'soon' } },
            { filter: { minOverdue: -1 } },
            { filter: { firingProblem: 'paused' } },
            { orderBy: 'lastScheduledAt' },
        ];

        for (const options of refused) {
            // oxlint-disable-next-line no-await-in-loop -- one after the other
            await expect(sqlane.schedules.list(/** @type {any} */ (options))).rejects.toThrow(InvalidParamsError);
        }

        await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: [item('x', 'a'), item('x', 'b')] });

        const byKey = await sqlane.schedules.list({ pageSize: 1 });
        const byNext = await sqlane.schedules.list({ pageSize: 1, orderBy: 'nextScheduledAt' });

        // A cursor of one order is no cursor of the other
        await expect(sqlane.schedules.list({ cursor: byKey.nextCursor, orderBy: 'nextScheduledAt' }))
            .rejects.toThrow(InvalidParamsError);
        await expect(sqlane.schedules.list({ cursor: byNext.nextCursor })).rejects.toThrow(InvalidParamsError);
    });

    test('orderBy nextScheduledAt: the soonest first, then the paused by lane and key; pages across the phases while '
        + 'rows are created and removed', async () => {
        const { sqlane, p } = await freshSqlane();

        await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: ['a', 'b', 'c']
            .map(key => item('one', key)) });
        await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: ['d', 'e', 'f', 'g']
            .map(key => item('two', key)) });
        // Ties on the time: by lane, then key
        const times = { 'one:a': 50, 'one:b': 10, 'one:c': 30, 'two:d': 30, 'two:e': 20 };

        for (const [id, minutes] of Object.entries(times)) {
            // oxlint-disable-next-line no-await-in-loop -- in order
            await setTimes(p, id, { next_scheduled_at: minutes * 60_000, fire_at: minutes * 60_000 });
        }

        await sqlane.schedules.pause({ connection: testAdapter.pool, schedules: [{ lane: 'two', key: 'g' },
            { lane: 'two', key: 'f' }], reason: 'ops' });

        const all = await sqlane.schedules.list({ orderBy: 'nextScheduledAt' });

        expect(all.schedules.map(({ key }) => key)).toStrictEqual(['b', 'e', 'c', 'd', 'a', 'f', 'g']);
        expect(all.nextCursor).toBeNull();

        // Paged by 2, rows created and removed between the pages
        /** @type {string[][]} */
        const pages = [];
        let page = await sqlane.schedules.list({ orderBy: 'nextScheduledAt', pageSize: 2 });

        pages.push(page.schedules.map(({ key }) => key));
        // Before the cursor: not seen; after it: seen. The removed one: gone
        await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: [item('one', 'h'),
            item('one', 'i')] });
        await setTimes(p, 'one:h', { next_scheduled_at: 60_000, fire_at: 60_000 });
        await setTimes(p, 'one:i', { next_scheduled_at: 40 * 60_000, fire_at: 40 * 60_000 });
        await sqlane.schedules.remove({ connection: testAdapter.pool, schedule: { lane: 'two', key: 'd' } });

        while (page.nextCursor) {
            // oxlint-disable-next-line no-await-in-loop -- one page after the other
            page = await sqlane.schedules.list({ orderBy: 'nextScheduledAt', pageSize: 2, cursor: page.nextCursor });
            pages.push(page.schedules.map(({ key }) => key));
        }

        expect(pages).toStrictEqual([['b', 'e'], ['c', 'i'], ['a', 'f'], ['g']]);
        await expect(pagesOf(sqlane, { orderBy: 'nextScheduledAt', filter: { lane: 'two' }, pageSize: 1 }))
            .resolves.toStrictEqual([['e'], ['f'], ['g']]);
        await expect(pagesOf(sqlane, { orderBy: 'nextScheduledAt', filter: { paused: false }, pageSize: 10 }))
            .resolves.toStrictEqual([['h', 'b', 'e', 'c', 'i', 'a']]);
    });
});

describe('the cost of the reads', () => {
    test('each filter and order on its index: a page reads its rows, not the others, the second page too', async () => {
        const { sqlane, p } = await freshSqlane();
        const now = await dbNow();
        const rows = Array.from({ length: 4000 }, (_, index) => {
            const lane = `lane${index % 40}`;

            return [`${lane}:k${index}`, lane, `k${index}`];
        });

        for (let start = 0; start < rows.length; start += 1000) {
            const chunk = rows.slice(start, start + 1000);

            // oxlint-disable-next-line no-await-in-loop -- in order
            await query(`INSERT INTO ${p}schedules (id, lane, ${KEY}, defined_in, timing_every_ms, every_from, payload,
                    catch_up, overlap, jitter_offset_ms, created_at, updated_at, next_scheduled_at, fire_at)
                VALUES ${chunk.map(() => `(?, ?, ?, 'database', 3600000, ?, '{}', 'latest', 'allow', 0, ?, ?, ?, ?)`)
                    .join(', ')}`, chunk.flatMap(([id, lane, key], index) => {
                const next = sqlTime(now + ((start + index + 1) * 1000));

                return [id, lane, key, sqlTime(now), sqlTime(now - HOUR), sqlTime(now), next, next];
            }));
        }

        // A few rows of each: overdue, failing, refused
        await query(`UPDATE ${p}schedules SET next_scheduled_at = ?, fire_at = ?
            WHERE ${KEY} IN ('k7', 'k47', 'k87', 'k127', 'k167')`, [sqlTime(now - (2 * HOUR)), sqlTime(now - (2 * HOUR))]);
        await query(`UPDATE ${p}schedules SET failed_jobs_in_a_row = 2 WHERE ${KEY} IN ('k3', 'k43', 'k83', 'k123')`);
        await query(`UPDATE ${p}schedules SET firing_problem_reason = 'job_not_added', firing_problem_tries = 1,
            firing_problem_since = ?, firing_problem_scheduled_at = ? WHERE ${KEY} IN ('k5', 'k45', 'k85')`,
        [sqlTime(now), sqlTime(now)]);
        // Recent coverage of every lane: no runner problem
        await query(`INSERT INTO ${p}schedule_coverage (lane, scope, covered_since, last_fired_at)
            VALUES ${Array.from({ length: 40 }, (_, index) => `('lane${index}', '', ?, ?)`).join(', ')}`,
        Array.from({ length: 40 }, () => [sqlTime(now), sqlTime(now)]).flat());
        await query(`${ANALYZE} ${p}schedules`);

        /** @type {{ sql: string, params: unknown[] }[]} */
        const statements = [];
        const { sqlane: recorded } = instanceOn(p, { adapter: recordingAdapter(testAdapter.adapter, statements) });
        /**
         * @param {import('../../src/types.js').ScheduleListParams} options
         * @param {number} pages
         * @returns {Promise<{ sql: string, params: unknown[] }[]>} The statements of the pages.
         */
        const statementsOf = async (options, pages) => {
            statements.length = 0;

            let cursor = null;

            for (let index = 0; index < pages; index++) {
                /** @type {import('../../src/types.js').SchedulePage} */
                // oxlint-disable-next-line no-await-in-loop -- one page after the other
                const page = await recorded.schedules.list({ ...options, cursor });

                cursor = page.nextCursor;
            }

            return statements.filter(({ sql }) => sql.includes('ORDER BY'));
        };
        const cases = [
            { options: { filter: { minOverdue: '1h' }, pageSize: 2 }, pages: 2 },
            { options: { filter: { minOverdue: '1h', lane: 'lane7' } }, pages: 1 },
            { options: { filter: { minFailedJobsInARow: 1 }, pageSize: 2 }, pages: 2 },
            { options: { filter: { minFailedJobsInARow: 2, lane: ['lane3', 'lane4'] } }, pages: 1 },
            { options: { filter: { firingProblem: 'job_not_added' }, pageSize: 2 }, pages: 2 },
            { options: { orderBy: 'nextScheduledAt', pageSize: 10 }, pages: 2 },
            { options: { orderBy: 'nextScheduledAt', filter: { lane: 'lane9' }, pageSize: 10 }, pages: 2 },
            { options: { pageSize: 10 }, pages: 2 },
            { options: { filter: { paused: true }, pageSize: 2 }, pages: 2 },
        ];

        for (const { options, pages } of cases) {
            // oxlint-disable-next-line no-await-in-loop -- one after the other
            for (const statement of await statementsOf(/** @type {any} */ (options), pages)) {
                // A page of 10 and its index entries, coverage and jobs: never the 4000 rows
                // oxlint-disable-next-line no-await-in-loop -- one after the other
                await expect(rowsReadBy(database, statement)).resolves.toBeLessThan(200);
            }
        }

        // no_runner: none in a healthy table, from the coverage; then a lane stamped 3 minutes ago and one never
        // stamped: their rows, a page at a time
        /** @type {import('../../src/types.js').ScheduleListParams} */
        const healthy = { filter: { firingProblem: 'no_runner' }, pageSize: 10 };
        /** @param {{ options: import('../../src/types.js').ScheduleListParams, pages: number }[]} reads */
        const expectFewRowsRead = async (reads) => {
            for (const { options, pages } of reads) {
                // oxlint-disable-next-line no-await-in-loop -- one after the other
                for (const statement of await statementsOf(options, pages)) {
                    // A page and the nodes of its plan (PostgreSQL counts each); never the 1100 rows of a lane
                    // oxlint-disable-next-line no-await-in-loop -- one after the other
                    await expect(rowsReadBy(database, statement)).resolves.toBeLessThan(400);
                }
            }
        };

        await expect(recorded.schedules.list(healthy)).resolves.toMatchObject({ schedules: [], nextCursor: null });
        await expectFewRowsRead([{ options: healthy, pages: 1 },
            { options: { ...healthy, orderBy: 'nextScheduledAt' }, pages: 1 }]);

        // 1000 rows more in each of the two lanes: a read of a whole lane would show
        for (const lane of ['lane11', 'lane12']) {
            // oxlint-disable-next-line no-await-in-loop -- one lane after the other
            await query(`INSERT INTO ${p}schedules (id, lane, ${KEY}, defined_in, timing_every_ms, every_from, payload,
                    catch_up, overlap, jitter_offset_ms, created_at, updated_at, next_scheduled_at, fire_at)
                VALUES ${Array.from({ length: 1000 }, () => `(?, ?, ?, 'database', 3600000, ?, '{}', 'latest', 'allow',
                    0, ?, ?, ?, ?)`).join(', ')}`, Array.from({ length: 1000 }, (_, index) => {
                const next = sqlTime(now + HOUR + (index * 1000));

                return [`${lane}:x${index}`, lane, `x${index}`, sqlTime(now), sqlTime(now - HOUR), sqlTime(now), next,
                    next];
            }).flat());
        }

        await query(`${ANALYZE} ${p}schedules`);
        await query(`UPDATE ${p}schedule_coverage SET last_fired_at = ? WHERE lane = 'lane11'`, [sqlTime(now - 180_000)]);
        await query(`DELETE FROM ${p}schedule_coverage WHERE lane = 'lane12'`);
        await expectFewRowsRead([
            { options: healthy, pages: 3 },
            { options: { ...healthy, orderBy: 'nextScheduledAt' }, pages: 3 },
            { options: { ...healthy, filter: { firingProblem: 'no_runner', lane: 'lane12' } }, pages: 2 },
        ]);

        // Every row of the two lanes, once
        const all = (await pagesOf(sqlane, { filter: { firingProblem: 'no_runner' }, pageSize: 1000 })).flat();

        expect(all).toHaveLength(2200);
        // The keys k… of each lane, and x0 to x999 in both
        expect(new Set(all).size).toBe(1200);

        // The pages after a phase: phase 2 alone, from its cursor
        await sqlane.schedules.pause({ mode: 'batches', matching: { lane: 'lane1' }, reason: 'ops' });
        await query(`${ANALYZE} ${p}schedules`);

        const phase2 = await statementsOf({ orderBy: 'nextScheduledAt', filter: { paused: true }, pageSize: 10 }, 3);

        for (const statement of phase2) {
            // oxlint-disable-next-line no-await-in-loop -- one after the other
            await expect(rowsReadBy(database, statement)).resolves.toBeLessThan(400);
        }
    }, 60_000);
});
