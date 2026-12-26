// sqlane.jobs.retry(), rerun(), cancel() and remove(): through the public API, on each database. The hooks of
// hook_adapter.js run code between two statements of a call, for the races.
import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, inject, test } from 'vitest';
import {
    createSqlane,
    defineConcurrencyLimit,
    defineLane,
    FatalJobError,
    IgnoredJobsError,
    InvalidParamsError,
    JobCancelledError,
    RetryJobError,
} from '../../src/index.js';
import { pgAdapter } from '../../src/adapters/pg.js';
import { createStore } from '../../src/store/store.js';
import { hookAdapter } from './helpers/hook_adapter.js';
import { addScheduledJob } from './helpers/schedule_time.js';
import { createTestAdapter } from './helpers/test_adapter.js';
import { connectTestDatabase } from '../support/test_database.js';
import { handle, testLane, runnerOf, schedule } from '../support/runners.js';

/** @typedef {import('../../src/types.js').Sqlane<any>} Sqlane */
/** @typedef {import('../../src/types.js').SqlaneEvent} SqlaneEvent */

/** Fast timers: the tests wait milliseconds, not minutes */
const TIMINGS = { leaseMs: 5000, renewIntervalMs: 500, recoveryIntervalMs: 60_000 };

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
 * @returns {string} A table prefix of its own.
 */
function nextPrefix() {
    prefixCount++;

    return `${database.tablePrefix}${prefixCount}_`;
}

/**
 * A sqlane instance on the tables of a prefix.
 * @param {string} p
 * @param {Partial<import('../../src/types.js').SqlaneOptions<any>>} [options]
 * @returns {{ sqlane: Sqlane, events: SqlaneEvent[] }}
 */
function sqlaneOn(p, options = {}) {
    /** @type {SqlaneEvent[]} */
    const events = [];
    const sqlane = createSqlane(/** @type {any} */ ({
        adapter: testAdapter.adapter,
        tablePrefix: p,
        pollInterval: '100ms',
        timings: TIMINGS,
        onEvent: (/** @type {SqlaneEvent} */ event) => events.push(event),
        ...options,
    }));

    instances.push(sqlane);

    return { sqlane, events };
}

/**
 * An `onEvent` that reads the status of each cancelled job at once, with `jobs.get`: on the queue's pool, another
 * connection than the one of the cancel. Before the commit, it would read the job as it was.
 * @param {{ sqlane: Sqlane | null }} holder The instance, set once created.
 * @param {Promise<unknown>[]} reads Gets the status read for each event.
 * @returns {(event: SqlaneEvent) => void}
 */
function readStatusOnCancel(holder, reads) {
    /**
     * @param {string} jobId
     * @returns {Promise<unknown>}
     */
    const statusOf = async jobId => (await /** @type {Sqlane} */ (holder.sqlane).jobs.get({ jobId }))?.status;

    return (event) => {
        if (event.type === 'cancelled') {
            reads.push(statusOf(event.jobId));
        }
    };
}

/**
 * A migrated instance on tables of its own.
 * @param {Partial<import('../../src/types.js').SqlaneOptions<any>>} [options]
 * @returns {Promise<{ sqlane: Sqlane, events: SqlaneEvent[], p: string }>}
 */
async function fresh(options = {}) {
    const p = nextPrefix();
    const { sqlane, events } = sqlaneOn(p, options);

    await sqlane.schema.migrate();

    return { sqlane, events, p };
}

/**
 * Raw SQL of the test, with `?` placeholders, on either family.
 * @param {string} sql
 * @param {unknown[]} [params]
 * @returns {Promise<any[]>}
 */
function raw(sql, params = []) {
    let index = 0;

    return database.query(database.family === 'postgres' ? sql.replaceAll('?', () => `$${++index}`) : sql, params);
}

/**
 * Waits until the condition holds.
 * @param {() => Promise<boolean> | boolean} condition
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

/**
 * Failed jobs of a name: enqueued, then failed for good by a drain of an instance whose handler throws.
 * @param {string} p
 * @param {string} name
 * @param {unknown[]} payloads
 * @param {import('../../src/types.js').EnqueueSettings} [options]
 * @returns {Promise<string[]>} Their ids.
 */
async function failedJobs(p, name, payloads, options = {}) {
    const { sqlane } = sqlaneOn(p);

    runnerOf(sqlane).mount([handle(name, () => {
        throw new FatalJobError('boom');
    })]);

    const jobs = /** @type {any[]} */ (payloads.map(payload => ({ payload, ...options })));
    const results = await sqlane.enqueueMany({ connection: testAdapter.pool, lane: testLane(name), jobs });

    await runnerOf(sqlane).drain();
    await sqlane.close();

    return results.map(({ id }) => id);
}

/**
 * Completed jobs of a name: enqueued, then completed by a drain of an instance whose handler asks for a retry at once
 * on the first run of each job. So each completes at its second attempt, with a last error.
 * @param {string} p
 * @param {string} name
 * @param {unknown[]} payloads
 * @param {import('../../src/types.js').EnqueueSettings} [options]
 * @returns {Promise<string[]>} Their ids.
 */
async function completedJobs(p, name, payloads, options = {}) {
    const { sqlane } = sqlaneOn(p);
    const seen = new Set();

    runnerOf(sqlane).mount([handle(name, ({ job }) => {
        if (!seen.has(job.id)) {
            seen.add(job.id);
            throw new RetryJobError('again', { delay: 0 });
        }
    })]);

    const jobs = /** @type {any[]} */ (payloads.map(payload => ({ payload, ...options })));
    const results = await sqlane.enqueueMany({ connection: testAdapter.pool, lane: testLane(name), jobs });

    await runnerOf(sqlane).drain();
    await sqlane.close();

    return results.map(({ id }) => id);
}

/**
 * A handler that holds its first run until the returned release is called; the next runs end at once.
 * @param {string[]} ran The ids of the runs, in order.
 * @returns {{ handler: import('../../src/types.js').Handler, release: () => void }}
 */
function holdingFirst(ran) {
    const { promise: firstHeld, resolve } = Promise.withResolvers();

    return {
        handler: async ({ job }) => {
            ran.push(job.id);
            await (ran.length === 1 ? firstHeld : undefined);
        },
        release: () => resolve(undefined),
    };
}

/**
 * Settles after the next read of an unblock of concurrency keys through the hooks.
 * @param {ReturnType<typeof hookAdapter>} hooks
 * @returns {Promise<unknown>}
 */
function unblockRead(hooks) {
    return new Promise((resolve) => {
        hooks.afterStatement(/head\.max - \(SELECT count|WHERE s\.limit_key = h\.limit_key/, resolve);
    });
}

/**
 * A memory pub/sub, as Redis would be.
 * @returns {import('../../src/types.js').Hint & { published: string[] }}
 */
function memoryHint() {
    const bus = new EventEmitter();
    /** @type {string[]} */
    const published = [];

    return {
        published,
        publish: async (/** @type {string} */ channel, /** @type {string} */ message) => {
            published.push(message);
            bus.emit(channel, message);
        },
        subscribe: async (/** @type {string} */ channel, /** @type {(message: string) => void} */ onMessage) => {
            bus.on(channel, onMessage);

            return async () => {
                bus.off(channel, onMessage);
            };
        },
    };
}

describe('jobs.retry()', () => {
    test('a failed job: pending, due now; same id, enqueue time, last run, last error and payload; attempts 0',
        async () => {
            const { sqlane, p } = await fresh();
            const [id] = await failedJobs(p, 'ping', [{ n: 1 }]);
            const before = await sqlane.jobs.get({ jobId: id });
            const result = await sqlane.jobs.retry(
                { connection: testAdapter.pool, jobIds: [id], includeAffectedJobIds: true },
            );
            const after = await sqlane.jobs.get({ jobId: id });

            expect(result).toStrictEqual({ affectedCount: 1, affectedJobIds: [id], ignoredJobs: [] });
            expect(after).toMatchObject({
                status: 'pending',
                attemptsMade: 0,
                stalls: 0,
                maxAttempts: 3,
                finishedAt: null,
                expiresAt: null,
                blockedOn: null,
                enqueuedAt: before?.enqueuedAt,
                startedAt: before?.startedAt,
                lastError: { name: 'FatalJobError', message: 'boom' },
                payload: { n: 1 },
            });
            expect(Math.abs(Number(after?.runAt) - Date.now())).toBeLessThan(5000);
        });

    test('a retried job runs; when it fails again, it adds a second failure job, from attempt 1', async () => {
        const p = nextPrefix();
        const { sqlane } = sqlaneOn(p);
        /** @type {unknown[]} */
        const failures = [];
        const flaky = defineLane({ name: 'flaky', maxAttempts: 1, failureLane: testLane('flaky_failed') });

        runnerOf(sqlane).mount([handle(flaky, () => {
            throw new Error('again');
        })]);
        runnerOf(sqlane).mount([handle('flaky_failed', ({ payload }) => {
            failures.push(payload.job.attempt);
        })]);
        await sqlane.schema.migrate();

        const { id } = await sqlane.enqueue({ connection: testAdapter.pool, lane: flaky, payload: {} });

        await runnerOf(sqlane).drain();
        await sqlane.jobs.retry({ connection: testAdapter.pool, jobIds: [id] });
        await runnerOf(sqlane).drain();

        expect(failures).toStrictEqual([1, 1]);
        await expect(sqlane.jobs.get({ jobId: id })).resolves.toMatchObject({ status: 'failed', attemptsMade: 1 });
    });

    test('one_more: maxAttempts becomes attempts + 1, maxStalls max(maxStalls, stalls); a later reset keeps them',
        async () => {
            const { sqlane, p } = await fresh();
            const [byAttempts, byStalls] = await failedJobs(p, 'ping', [{}, {}], { maxAttempts: 2 });

            // A job that its stalls failed: stalls above its max
            await raw(`UPDATE ${p}jobs SET stalls = 3, max_stalls = 2, attempts = 0 WHERE id = ?`, [byStalls]);
            await sqlane.jobs.retry(
                { connection: testAdapter.pool, jobIds: [byAttempts, byStalls], budget: 'one_more' },
            );

            await expect(sqlane.jobs.get({ jobId: byAttempts })).resolves
                .toMatchObject({ status: 'pending', attemptsMade: 1, maxAttempts: 2, stalls: 0, maxStalls: 2 });
            await expect(sqlane.jobs.get({ jobId: byStalls })).resolves
                .toMatchObject({ status: 'pending', attemptsMade: 0, maxAttempts: 1, stalls: 3, maxStalls: 3 });

            await raw(`UPDATE ${p}jobs SET status = 'failed' WHERE id = ?`, [byStalls]);
            await sqlane.jobs.retry({ connection: testAdapter.pool, jobIds: [byStalls] });

            await expect(sqlane.jobs.get({ jobId: byStalls })).resolves
                .toMatchObject({ attemptsMade: 0, maxAttempts: 1, stalls: 0, maxStalls: 3 });
        });

    test('a cancelled job that never ran, then one_more: maxAttempts 1', async () => {
        const { sqlane } = await fresh();
        const { id } = await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('ping'), payload: {}, delay: '1h' });

        await sqlane.jobs.cancel({ connection: testAdapter.pool, jobIds: [id] });
        await sqlane.jobs.retry({ connection: testAdapter.pool, jobIds: [id], budget: 'one_more' });

        await expect(sqlane.jobs.get({ jobId: id })).resolves.toMatchObject({ status: 'pending', attemptsMade: 0, maxAttempts: 1 });
    });

    test('ignored: unknown and impossible ids, other statuses, no payload; a filter skips them silently', async () => {
        const { sqlane, p } = await fresh();
        const [failed, noPayload] = await failedJobs(p, 'ping', [{}, {}]);
        const { id: pending } = await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('ping'), payload: {}, delay: '1h' });

        await raw(`DELETE FROM ${p}payloads WHERE id = ?`, [noPayload]);

        await expect(sqlane.jobs.retry({
            connection: testAdapter.pool,
            jobIds: ['ping:none', noPayload, pending, 'x ', failed, 'ping:none'],
        }))
            .resolves.toStrictEqual({
                affectedCount: 1,
                ignoredJobs: [
                    { jobId: 'ping:none', reason: 'not_found' },
                    { jobId: noPayload, reason: 'no_payload', status: 'failed' },
                    { jobId: pending, reason: 'status', status: 'pending' },
                    { jobId: 'x ', reason: 'not_found' },
                ],
            });
        await raw(`UPDATE ${p}jobs SET status = 'failed' WHERE id = ?`, [failed]);
        await expect(sqlane.jobs.retry({ connection: testAdapter.pool, matching: { lane: 'ping' } })).resolves
            .toStrictEqual({ affectedCount: 1, ignoredJobs: [] });
        await expect(sqlane.jobs.get({ jobId: noPayload })).resolves.toMatchObject({ status: 'failed' });
    });

    test('a completed id is ignored by its status; completed in a filter rejects', async () => {
        const { sqlane } = await fresh();

        runnerOf(sqlane).mount([handle('ping', () => {})]);

        const { id } = await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('ping'), payload: { n: 1 } });

        await runnerOf(sqlane).drain();
        // It keeps its payload: the status ignores it
        await expect(sqlane.jobs.get({ jobId: id })).resolves.toHaveProperty('payload', { n: 1 });
        await expect(sqlane.jobs.retry({ connection: testAdapter.pool, jobIds: [id] })).resolves.toStrictEqual({
            affectedCount: 0,
            ignoredJobs: [{ jobId: id, reason: 'status', status: 'completed' }],
        });
        await expect(sqlane.jobs.retry({
            connection: testAdapter.pool,
            matching: { lane: 'ping', status: 'completed' },
        })).rejects
            .toBeInstanceOf(InvalidParamsError);
    });

    test('the retried jobs wake a started worker; the hint goes out from a process that cannot start them; no event',
        async () => {
            const p = nextPrefix();
            const hint = memoryHint();
            const { sqlane: worker } = sqlaneOn(p, { hint, pollInterval: '10s' });
            const { sqlane: producer, events } = sqlaneOn(p, { hint });

            await producer.schema.migrate();

            const [id] = await failedJobs(p, 'ping', [{}]);
            const ran = /** @type {string[]} */ ([]);

            runnerOf(worker).mount([handle('ping', ({ job }) => {
                ran.push(job.id);
            })]);
            await runnerOf(worker).start();
            await sleep(100);
            await producer.jobs.retry({ connection: testAdapter.pool, jobIds: [id] });
            await waitFor(() => ran.length === 1, 3000);

            expect(hint.published).toContain('ping');
            expect(events).toStrictEqual([]);
        });

    test('a retried job does not start before the linger of its last run ends; the linger stays', async () => {
        const p = nextPrefix();
        const { sqlane } = sqlaneOn(p);
        const order = defineConcurrencyLimit({ name: 'order', max: 1 });
        const sync = defineLane({ name: 'sync', timeout: '1m', globalConcurrencyLimits: () => [order] });
        const { promise: never } = Promise.withResolvers();

        runnerOf(sqlane).mount([handle(sync, () => never)]);
        await sqlane.schema.migrate();

        const { id } = await sqlane.enqueue({ connection: testAdapter.pool, lane: sync, payload: {} });

        await runnerOf(sqlane).start();
        await waitFor(async () => (await sqlane.jobs.get({ jobId: id }))?.status === 'running');
        // Released on close: its slot lingers until the process exits (exitsBy)
        await sqlane.close({ deadline: 0, mode: 'release', exitsBy: '20s' });

        const { sqlane: admin } = sqlaneOn(p);

        await admin.jobs.cancel({ connection: testAdapter.pool, jobIds: [id] });
        await admin.jobs.retry({ connection: testAdapter.pool, jobIds: [id] });

        const job = await admin.jobs.get({ jobId: id });

        expect(Number(job?.runAt) - Date.now()).toBeGreaterThan(10_000);
        await expect(raw(`SELECT job_id FROM ${p}concurrency_slots`)).resolves.toMatchObject([{ job_id: id }]);
        await admin.jobs.remove({ connection: testAdapter.pool, jobIds: [id] });
        await expect(raw(`SELECT job_id FROM ${p}concurrency_slots`)).resolves.toMatchObject([{ job_id: id }]);
    });
});

describe('jobs.rerun()', () => {
    test('a completed job: pending, due now; same id, enqueue time, last error, payload and dedupe key; attempts 0; '
        + 'it runs again with its payload', async () => {
        const { sqlane, p } = await fresh();
        const [id] = await completedJobs(p, 'ping', [{ n: 1 }], { dedupeKey: 'k' });
        const before = await sqlane.jobs.get({ jobId: id });
        /** @type {unknown[]} */
        const payloads = [];

        expect(before).toMatchObject({
            status: 'completed',
            attemptsMade: 2,
            lastError: { name: 'RetryJobError', message: 'again' },
            payload: { n: 1 },
        });

        const result = await sqlane.jobs.rerun(
            { connection: testAdapter.pool, jobIds: [id], includeAffectedJobIds: true },
        );
        const after = await sqlane.jobs.get({ jobId: id });

        expect(result).toStrictEqual({ affectedCount: 1, affectedJobIds: [id], ignoredJobs: [] });
        expect(after).toMatchObject({
            id,
            status: 'pending',
            attemptsMade: 0,
            stalls: 0,
            maxAttempts: before?.maxAttempts,
            finishedAt: null,
            expiresAt: null,
            blockedOn: null,
            enqueuedAt: before?.enqueuedAt,
            startedAt: before?.startedAt,
            lastError: before?.lastError,
            payload: { n: 1 },
        });
        expect(Math.abs(Number(after?.runAt) - Date.now())).toBeLessThan(5000);
        await expect(sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('ping'), payload: { n: 2 }, dedupeKey: 'k' })).resolves
            .toMatchObject({ id, created: false });

        runnerOf(sqlane).mount([handle('ping', ({ payload }) => {
            payloads.push(payload);
        })]);

        await expect(runnerOf(sqlane).drain()).resolves.toStrictEqual({ completed: 1, retried: 0, failed: 0 });
        expect(payloads).toStrictEqual([{ n: 1 }]);
        await expect(sqlane.jobs.get({ jobId: id })).resolves.toMatchObject({ status: 'completed', attemptsMade: 1 });
    });

    test('ignored: unknown ids, other statuses, no payload, in the order of the ids; ifIgnored: \'throw\' rejects, nothing changes',
        async () => {
            const { sqlane, p } = await fresh();
            const [completed, noPayload] = await completedJobs(p, 'ping', [{}, {}]);
            const [failed] = await failedJobs(p, 'ping', [{}]);
            const { id: pending } = await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('ping'), payload: {}, delay: '1h' });
            const ids = [failed, 'ping:none', noPayload, pending, completed];
            const ignoredJobs = [
                { jobId: failed, reason: 'status', status: 'failed' },
                { jobId: 'ping:none', reason: 'not_found' },
                { jobId: noPayload, reason: 'no_payload', status: 'completed' },
                { jobId: pending, reason: 'status', status: 'pending' },
            ];

            await raw(`DELETE FROM ${p}payloads WHERE id = ?`, [noPayload]);

            const call = sqlane.jobs.rerun({ connection: testAdapter.pool, jobIds: ids, ifIgnored: 'throw' });

            await expect(call).rejects.toBeInstanceOf(IgnoredJobsError);
            await expect(call).rejects.toMatchObject({ ignoredJobs });
            await expect(sqlane.jobs.get({ jobId: completed })).resolves.toMatchObject({ status: 'completed' });
            await expect(sqlane.jobs.rerun({ connection: testAdapter.pool, jobIds: ids })).resolves
                .toStrictEqual({ affectedCount: 1, ignoredJobs });
            await expect(sqlane.jobs.get({ jobId: completed })).resolves.toMatchObject({ status: 'pending' });
            await expect(sqlane.jobs.get({ jobId: failed })).resolves.toMatchObject({ status: 'failed' });
        });

    test('a filter reruns the completed jobs of its lane only, and skips those without a payload; failed rejects',
        async () => {
            const { sqlane, p } = await fresh();
            const [completed, noPayload] = await completedJobs(p, 'ping', [{}, {}]);
            const [other] = await completedJobs(p, 'pong', [{}]);
            const [failed] = await failedJobs(p, 'ping', [{}]);

            await raw(`DELETE FROM ${p}payloads WHERE id = ?`, [noPayload]);

            await expect(sqlane.jobs.rerun({
                connection: testAdapter.pool,
                matching: { lane: 'ping' },
                includeAffectedJobIds: true,
            })).resolves
                .toStrictEqual({ affectedCount: 1, affectedJobIds: [completed], ignoredJobs: [] });
            await expect(sqlane.jobs.get({ jobId: noPayload })).resolves.toMatchObject({ status: 'completed' });
            await expect(sqlane.jobs.get({ jobId: other })).resolves.toMatchObject({ status: 'completed' });
            await expect(sqlane.jobs.get({ jobId: failed })).resolves.toMatchObject({ status: 'failed' });
            await expect(sqlane.jobs.rerun({
                connection: testAdapter.pool,
                matching: { lane: 'ping', status: 'failed' },
            })).rejects
                .toBeInstanceOf(InvalidParamsError);
        });

    test('in a caller\'s transaction: rerun at its commit, unchanged at its rollback', async () => {
        const { sqlane, p } = await fresh();
        const [id] = await completedJobs(p, 'ping', [{}]);
        const connection = await testAdapter.connect();

        try {
            await connection.begin();
            await expect(sqlane.jobs.rerun({ connection: connection.raw, jobIds: [id] })).resolves
                .toMatchObject({ affectedCount: 1 });
            await connection.rollback();
            await expect(sqlane.jobs.get({ jobId: id })).resolves.toMatchObject({ status: 'completed' });

            await connection.begin();
            await sqlane.jobs.rerun({ connection: connection.raw, jobIds: [id] });
            await connection.commit();
        } finally {
            connection.release();
        }

        await expect(sqlane.jobs.get({ jobId: id })).resolves.toMatchObject({ status: 'pending', attemptsMade: 0 });
    });

    test('the rerun jobs wake a started worker; the hint goes out from a process that cannot start them; no event',
        async () => {
            const p = nextPrefix();
            const hint = memoryHint();
            const { sqlane: worker } = sqlaneOn(p, { hint, pollInterval: '10s' });
            const { sqlane: producer, events } = sqlaneOn(p, { hint });

            await producer.schema.migrate();

            const [id] = await completedJobs(p, 'ping', [{}]);
            const ran = /** @type {string[]} */ ([]);

            runnerOf(worker).mount([handle('ping', ({ job }) => {
                ran.push(job.id);
            })]);
            await runnerOf(worker).start();
            await sleep(100);
            await producer.jobs.rerun({ connection: testAdapter.pool, jobIds: [id] });
            await waitFor(() => ran.length === 1, 3000);

            expect(hint.published).toContain('ping');
            expect(events).toStrictEqual([]);
        });

    test('a rerun job does not start before a linger of an earlier run ends', async () => {
        const p = nextPrefix();
        const { sqlane } = sqlaneOn(p);
        const order = defineConcurrencyLimit({ name: 'order', max: 2 });
        const sync = defineLane({ name: 'sync', timeout: '1m', globalConcurrencyLimits: () => [order] });
        const { promise: never } = Promise.withResolvers();

        runnerOf(sqlane).mount([handle(sync, () => never)]);
        await sqlane.schema.migrate();

        const { id } = await sqlane.enqueue({ connection: testAdapter.pool, lane: sync, payload: {} });

        await runnerOf(sqlane).start();
        await waitFor(async () => (await sqlane.jobs.get({ jobId: id }))?.status === 'running');
        // Released on close: its slot lingers until the process exits (exitsBy)
        await sqlane.close({ deadline: 0, mode: 'release', exitsBy: '20s' });
        // As a later run of another lock token would leave it: completed, the linger of the released run still held
        await raw(`UPDATE ${p}jobs SET status = 'completed' WHERE id = ?`, [id]);

        const { sqlane: admin } = sqlaneOn(p);

        await admin.jobs.rerun({ connection: testAdapter.pool, jobIds: [id] });

        expect(Number((await admin.jobs.get({ jobId: id }))?.runAt) - Date.now()).toBeGreaterThan(10_000);
    });
});

describe('jobs.cancel()', () => {
    test('pending and blocked jobs fail at once, with JobCancelledError, without a failure job; events after commit',
        async () => {
            const p = nextPrefix();
            const { sqlane, events } = sqlaneOn(p);
            const withFailure = defineLane({ name: 'report', failureLane: testLane('report_failed') });

            runnerOf(sqlane).mount([handle('report_failed', () => {})]);
            await sqlane.schema.migrate();

            const { id } = await sqlane.enqueue({ connection: testAdapter.pool, lane: withFailure, payload: { n: 1 }, delay: '1h' });
            const { id: blocked } = await sqlane.enqueue({
                connection: testAdapter.pool,
                lane: withFailure,
                payload: { n: 2 },
            });

            await raw(`UPDATE ${p}jobs SET status = 'blocked', blocked_on = 'order:1' WHERE id = ?`, [blocked]);

            const before = await sqlane.jobs.get({ jobId: id });

            await expect(sqlane.jobs.cancel({ connection: testAdapter.pool, matching: { lane: withFailure } })).resolves
                .toStrictEqual({ affectedCount: 2, ignoredJobs: [] });

            const job = await sqlane.jobs.get({ jobId: id });

            expect(job).toMatchObject({
                status: 'failed',
                attemptsMade: 0,
                runAt: before?.runAt,
                blockedOn: null,
                lastError: { name: 'JobCancelledError', message: 'Cancelled by jobs.cancel()', code: 'JOB_CANCELLED' },
                payload: { n: 1 },
            });
            // Two clock readings, each rounded to the millisecond on PostgreSQL
            expect(Math.abs(Number(job?.expiresAt) - Number(job?.finishedAt) - (30 * 24 * 3600 * 1000)))
                .toBeLessThanOrEqual(1);
            await expect(sqlane.jobs.get({ jobId: blocked })).resolves.toMatchObject({ status: 'failed', blockedOn: null });
            await expect(runnerOf(sqlane).drain()).resolves.toStrictEqual({ completed: 0, retried: 0, failed: 0 });
            expect(events.filter(event => event.type === 'cancelled').map(event => /** @type {any} */ (event).jobId)
                .toSorted()).toStrictEqual([id, blocked].toSorted());
            expect(events.find(event => event.type === 'cancelled')).toMatchObject({ lane: 'report', attempt: 1 });
        });

    test('a running job is not changed: its id is ignored; running in a filter rejects', async () => {
        const { sqlane, p } = await fresh();
        const { id } = await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('ping'), payload: {} });

        await raw(`UPDATE ${p}jobs SET status = 'running' WHERE id = ?`, [id]);
        await expect(sqlane.jobs.cancel({ connection: testAdapter.pool, jobIds: [id] })).resolves.toStrictEqual({
            affectedCount: 0,
            ignoredJobs: [{ jobId: id, reason: 'status', status: 'running' }],
        });
        await expect(sqlane.jobs.cancel({
            connection: testAdapter.pool,
            matching: { lane: 'ping', status: 'running' },
        })).rejects
            .toBeInstanceOf(InvalidParamsError);
        await expect(sqlane.jobs.get({ jobId: id })).resolves.toMatchObject({ status: 'running' });
    });

    test('a cancelled job keeps blocking its dedupe key until it is removed', async () => {
        const { sqlane } = await fresh();
        const { id } = await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('ping'), payload: {}, dedupeKey: 'k', delay: '1h' });

        await sqlane.jobs.cancel({ connection: testAdapter.pool, jobIds: [id] });
        await expect(sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('ping'), payload: {}, dedupeKey: 'k' })).resolves
            .toMatchObject({ created: false });
        await sqlane.jobs.remove({ connection: testAdapter.pool, jobIds: [id] });
        await expect(sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('ping'), payload: {}, dedupeKey: 'k' })).resolves
            .toMatchObject({ created: true });
    });
});

describe('jobs.remove()', () => {
    test('each accepted status is deleted with its payload; a running job is not', async () => {
        const { sqlane, p } = await fresh();
        const ids = (await sqlane.enqueueMany({
            connection: testAdapter.pool,
            lane: testLane('ping'),
            jobs: [0, 1, 2, 3, 4].map(n => ({
                payload: { n },
                delay: '1h',
            })),
        })).map(({ id }) => id);
        const statuses = ['pending', 'blocked', 'completed', 'failed', 'running'];

        for (const [at, status] of statuses.entries()) {
            // oxlint-disable-next-line no-await-in-loop -- setup
            await raw(`UPDATE ${p}jobs SET status = ? WHERE id = ?`, [status, ids[at]]);
        }

        await expect(sqlane.jobs.remove({ connection: testAdapter.pool, jobIds: ids })).resolves.toStrictEqual({
            affectedCount: 4,
            ignoredJobs: [{ jobId: ids[4], reason: 'status', status: 'running' }],
        });
        await expect(raw(`SELECT id FROM ${p}jobs`)).resolves.toStrictEqual([{ id: ids[4] }]);
        await expect(raw(`SELECT id FROM ${p}payloads`)).resolves.toStrictEqual([{ id: ids[4] }]);
    });

    test('removing a pending job that an unblock made due lets the next blocked job of its key start at once',
        async () => {
            const p = nextPrefix();
            const order = defineConcurrencyLimit({ name: 'order', max: 1 });
            const a = defineLane({ name: 'job_a', timeout: '1m', globalConcurrencyLimits: () => [order] });
            const b = defineLane({ name: 'job_b', timeout: '1m', globalConcurrencyLimits: () => [order] });
            const workerHooks = hookAdapter(testAdapter.adapter);
            const otherHooks = hookAdapter(testAdapter.adapter);
            const { sqlane: worker } = sqlaneOn(p, { adapter: workerHooks.adapter });
            const { sqlane: other } = sqlaneOn(p, { adapter: otherHooks.adapter });
            /** @type {string[]} */
            const ran = [];
            const { handler, release } = holdingFirst(ran);

            await worker.schema.migrate();
            runnerOf(worker).mount([handle(a, handler)]);
            runnerOf(other).mount([handle(b, () => {})]);

            const { id: a1 } = await worker.enqueue({ connection: testAdapter.pool, lane: a, payload: {} });

            await runnerOf(worker).start();
            await waitFor(() => ran.length === 1);

            // B1 is blocked first, by a process that handles it, then that process stops
            const { id: b1 } = await worker.enqueue({ connection: testAdapter.pool, lane: b, payload: {} });
            const otherUnblocked = unblockRead(otherHooks);

            await runnerOf(other).start();
            await waitFor(async () => (await worker.jobs.get({ jobId: b1 }))?.status === 'blocked');
            await otherUnblocked;
            await other.close({ deadline: 0 });

            // The unblock that the claim runs after it blocked A2 ends while A1 holds the slot. A later one sees the
            // key with room (B1, pending, holds none) and makes A2 pending too, as it should
            const workerUnblocked = unblockRead(workerHooks);
            const { id: a2 } = await worker.enqueue({ connection: testAdapter.pool, lane: a, payload: {} });

            await waitFor(async () => (await worker.jobs.get({ jobId: a2 }))?.status === 'blocked');
            await workerUnblocked;
            release();
            // A1 ends: its key unblocks B1, the head, which no started process handles
            await waitFor(async () => (await worker.jobs.get({ jobId: b1 }))?.status === 'pending');
            await expect(worker.jobs.get({ jobId: a2 })).resolves.toMatchObject({ status: 'blocked' });

            const { sqlane: admin } = sqlaneOn(p);

            await admin.jobs.remove({ connection: testAdapter.pool, jobIds: [b1] });
            await waitFor(() => ran.length === 2, 3000);

            expect(ran).toStrictEqual([a1, a2]);
        });

    test('a failure of the unblock is an error event; the call resolves', async () => {
        const p = nextPrefix();
        const hooks = hookAdapter(testAdapter.adapter);
        const { sqlane, events } = sqlaneOn(p, { adapter: hooks.adapter });
        const order = defineConcurrencyLimit({ name: 'order', max: 1 });

        await sqlane.schema.migrate();

        const { id } = await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('ping'), payload: {}, globalConcurrencyLimits: [order] });
        const { id: blocked } = await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('ping'), payload: {}, globalConcurrencyLimits: [order] });

        await raw(`UPDATE ${p}jobs SET status = 'blocked', blocked_on = 'order' WHERE id = ?`, [blocked]);
        hooks.rejectOn(/head\.max - \(SELECT count|SET status = 'pending', blocked_on = NULL, updated_at/,
            () => new Error('unblock down'));

        await expect(sqlane.jobs.remove({ connection: testAdapter.pool, jobIds: [id] })).resolves
            .toMatchObject({ affectedCount: 1 });
        await waitFor(() => events.some(event => event.type === 'error'));

        expect(events).toMatchObject([{ type: 'error', operation: 'unblock', error: { message: 'unblock down' } }]);
    });
});

describe('selectors, results and ifIgnored', () => {
    test('1000 distinct ids with duplicates: accepted; ignored ids once, in the order of their first appearance',
        async () => {
            const { sqlane } = await fresh();
            const ids = Array.from({ length: 1000 }, (_, n) => `ping:none${n}`);
            const result = await sqlane.jobs.remove({ connection: testAdapter.pool, jobIds: [...ids, ...ids] });

            expect(result.affectedCount).toBe(0);
            expect(result.ignoredJobs.map(job => job.jobId)).toStrictEqual(ids);
            await expect(sqlane.jobs.remove({ connection: testAdapter.pool, jobIds: [...ids, 'ping:more'] })).rejects
                .toBeInstanceOf(InvalidParamsError);
        });

    test('ifIgnored: \'throw\': any ignored id rejects with IgnoredJobsError, and nothing changes; \'report\' (the '
        + 'default) changes the others and reports it', async () => {
        const { sqlane } = await fresh();
        const pool = testAdapter.pool;
        const [{ id }, { id: other }] = await sqlane.enqueueMany({
            connection: pool,
            lane: testLane('ping'),
            jobs: [{ payload: {}, delay: '1h' }, { payload: {}, delay: '1h' }],
        });
        const call = sqlane.jobs.cancel({ connection: pool, jobIds: [id, 'ping:none'], ifIgnored: 'throw' });

        await expect(call).rejects.toBeInstanceOf(IgnoredJobsError);
        await expect(call).rejects.toMatchObject({
            code: 'IGNORED_JOBS',
            message: 'jobs.cancel: ifIgnored: \'throw\', and 1 of its ids would be ignored: ping:none (not_found)',
            ignoredJobs: [{ jobId: 'ping:none', reason: 'not_found' }],
        });
        await expect(sqlane.jobs.get({ jobId: id })).resolves.toMatchObject({ status: 'pending' });
        await expect(sqlane.jobs.cancel({ connection: pool, jobIds: [id], ifIgnored: 'throw' })).resolves
            .toMatchObject({ affectedCount: 1 });
        await expect(sqlane.jobs.cancel({ connection: pool, jobIds: [other, 'ping:none'], ifIgnored: 'report' }))
            .resolves.toMatchObject({ affectedCount: 1, ignoredJobs: [{ jobId: 'ping:none', reason: 'not_found' }] });
        await expect(sqlane.jobs.get({ jobId: other })).resolves.toMatchObject({ status: 'failed' });
    });

    test('ifIgnored: \'throw\': a status changed between the read and the lock rejects, nothing changes', async () => {
        const p = nextPrefix();
        const hooks = hookAdapter(testAdapter.adapter);
        const { sqlane } = sqlaneOn(p, { adapter: hooks.adapter });

        await sqlane.schema.migrate();

        const [{ id: first }, { id: second }] = await sqlane.enqueueMany({
            connection: testAdapter.pool,
            lane: testLane('ping'),
            jobs: [
                { payload: {}, delay: '1h' },
                { payload: {}, delay: '1h' },
            ],
        });

        hooks.afterStatement(/AS found FROM \S+jobs j LEFT JOIN/, () => raw(
            `UPDATE ${p}jobs SET status = 'running' WHERE id = ?`,
            [second],
        ));
        await expect(sqlane.jobs.cancel({ connection: testAdapter.pool, jobIds: [first, second], ifIgnored: 'throw' }))
            .rejects.toMatchObject({
                code: 'IGNORED_JOBS',
                ignoredJobs: [{ jobId: second, reason: 'status', status: 'running' }],
            });
        await expect(sqlane.jobs.get({ jobId: first })).resolves.toMatchObject({ status: 'pending' });
    });

    test('the ignored ids keep the order of the ids, also those that changed between the read and the lock', async () => {
        const p = nextPrefix();
        const hooks = hookAdapter(testAdapter.adapter);
        const { sqlane } = sqlaneOn(p, { adapter: hooks.adapter });

        await sqlane.schema.migrate();

        const { id } = await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('ping'), payload: {}, delay: '1h' });

        hooks.afterStatement(/AS found FROM \S+jobs j LEFT JOIN/, () => raw(
            `UPDATE ${p}jobs SET status = 'running' WHERE id = ?`,
            [id],
        ));
        await expect(sqlane.jobs.cancel({ connection: testAdapter.pool, jobIds: [id, 'ping:none'] }))
            .resolves.toStrictEqual({
                affectedCount: 0,
                ignoredJobs: [
                    { jobId: id, reason: 'status', status: 'running' },
                    { jobId: 'ping:none', reason: 'not_found' },
                ],
            });
    });

    test.each([
        // 'batches' runs on sqlane's own pool: no connection
        {
            mode: 'atomic',
            read: /AS found FROM \S+jobs j LEFT JOIN/,
            paramsOf: () => ({ connection: testAdapter.pool, mode: 'atomic' }),
        },
        { mode: 'batches', read: /AS ms\s+FROM \S+jobs j/, paramsOf: () => ({ mode: 'batches' }) },
    ])('$mode: the statuses of a filter are checked again under the lock', async ({ read, paramsOf }) => {
        const p = nextPrefix();
        const hooks = hookAdapter(testAdapter.adapter);
        const { sqlane, events } = sqlaneOn(p, { adapter: hooks.adapter });
        // The ids and the events too: on MySQL and MariaDB they come from the lock, not from the write
        const options = /** @type {any} */ ({ ...paramsOf(), includeAffectedJobIds: true });

        await sqlane.schema.migrate();

        // Blocked, then made pending between the read and the lock: a cancel of blocked jobs leaves it
        const { id: blocked } = await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('ping'), payload: {}, delay: '1h' });

        await raw(`UPDATE ${p}jobs SET status = 'blocked', blocked_on = 'order:1' WHERE id = ?`, [blocked]);
        hooks.afterStatement(read, () => raw(
            `UPDATE ${p}jobs SET status = 'pending', blocked_on = NULL WHERE id = ?`,
            [blocked],
        ));
        await expect(sqlane.jobs.cancel({ ...options, matching: { lane: 'ping', status: 'blocked' } })).resolves
            .toStrictEqual({ affectedCount: 0, affectedJobIds: [], ignoredJobs: [] });
        await expect(sqlane.jobs.get({ jobId: blocked })).resolves.toMatchObject({ status: 'pending' });

        // Failed, then retried to pending between the read and the lock: a remove of failed jobs leaves it
        const [failed] = await failedJobs(p, 'flop', [{}]);

        hooks.afterStatement(read, () => raw(`UPDATE ${p}jobs SET status = 'pending' WHERE id = ?`, [failed]));
        await expect(sqlane.jobs.remove({ ...options, matching: { lane: 'flop', status: 'failed' } })).resolves
            .toStrictEqual({ affectedCount: 0, affectedJobIds: [], ignoredJobs: [] });
        await expect(sqlane.jobs.get({ jobId: failed })).resolves.toMatchObject({ status: 'pending' });
        expect(events.filter(event => event.type === 'cancelled')).toStrictEqual([]);
    });

    test('a job whose status changes between the read and the lock is ignored with its new status', async () => {
        const p = nextPrefix();
        const hooks = hookAdapter(testAdapter.adapter);
        const { sqlane } = sqlaneOn(p, { adapter: hooks.adapter });

        await sqlane.schema.migrate();

        const { id } = await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('ping'), payload: {}, delay: '1h' });

        hooks.afterStatement(/AS found FROM \S+jobs j LEFT JOIN/, () => raw(
            `UPDATE ${p}jobs SET status = 'running' WHERE id = ?`,
            [id],
        ));
        await expect(sqlane.jobs.cancel({ connection: testAdapter.pool, jobIds: [id] })).resolves.toStrictEqual({
            affectedCount: 0,
            ignoredJobs: [{ jobId: id, reason: 'status', status: 'running' }],
        });
    });
});

describe('transactions', () => {
    test('in a caller\'s transaction: visible at its commit, gone at its rollback; no cancelled event', async () => {
        const { sqlane, events } = await fresh();
        const { id } = await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('ping'), payload: {}, delay: '1h' });
        const connection = await testAdapter.connect();

        try {
            await connection.begin();
            await sqlane.jobs.cancel({ connection: connection.raw, jobIds: [id] });
            await connection.rollback();
            await expect(sqlane.jobs.get({ jobId: id })).resolves.toMatchObject({ status: 'pending' });

            await connection.begin();
            await sqlane.jobs.cancel({ connection: connection.raw, jobIds: [id] });
            await connection.commit();
        } finally {
            connection.release();
        }

        await expect(sqlane.jobs.get({ jobId: id })).resolves.toMatchObject({ status: 'failed' });
        expect(events).toStrictEqual([]);
    });

    test('a pool as connection: a transaction of sqlane\'s own; the cancelled event after its commit', async () => {
        const { sqlane, events } = await fresh();
        const { id } = await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('ping'), payload: {}, delay: '1h' });
        /** @type {unknown[]} */
        const seen = [];

        events.push = (/** @type {SqlaneEvent[]} */ ...pushed) => {
            seen.push(...pushed.map(event => event.type));

            return Array.prototype.push.apply(events, pushed);
        };

        await expect(sqlane.jobs.cancel({ connection: testAdapter.pool, jobIds: [id] })).resolves
            .toMatchObject({ affectedCount: 1 });
        expect(seen).toStrictEqual(['cancelled']);
    });

    test.each([
        ['in batches, on sqlane\'s own pool', () => ({ mode: 'batches', matching: { lane: 'ping' } })],
        ['with a pool as connection', (/** @type {string} */ id) => ({ connection: testAdapter.pool, jobIds: [id] })],
    ])('%s: the cancelled event comes after the commit: another connection then reads the job failed', async (
        _,
        paramsOf,
    ) => {
        const p = nextPrefix();
        /** @type {{ sqlane: Sqlane | null }} */
        const holder = { sqlane: null };
        /** @type {Promise<unknown>[]} */
        const reads = [];
        const { sqlane } = sqlaneOn(p, { onEvent: readStatusOnCancel(holder, reads) });

        holder.sqlane = sqlane;
        await sqlane.schema.migrate();

        const { id } = await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('ping'), payload: {}, delay: '1h' });

        await expect(sqlane.jobs.cancel(/** @type {any} */ (paramsOf(id)))).resolves
            .toMatchObject({ affectedCount: 1 });
        await expect(Promise.all(reads)).resolves.toStrictEqual(['failed']);
    });

    test('an owned call whose write fails changes nothing', async () => {
        const p = nextPrefix();
        const hooks = hookAdapter(testAdapter.adapter);
        const { sqlane, events } = sqlaneOn(p, { adapter: hooks.adapter });

        await sqlane.schema.migrate();

        const [{ id: first }, { id: second }] = await sqlane.enqueueMany({
            connection: testAdapter.pool,
            lane: testLane('ping'),
            jobs: [
                { payload: {}, delay: '1h' },
                { payload: {}, delay: '1h' },
            ],
        });

        // The jobs DELETE runs, then the payloads DELETE fails (MySQL); PostgreSQL: one statement, then a failure
        hooks.afterStatement(/^\s*(DELETE|WITH) /, () => {
            throw new Error('down after the write');
        });
        await expect(sqlane.jobs.remove({ connection: testAdapter.pool, jobIds: [first, second] })).rejects
            .toThrow('down after the write');
        await expect(sqlane.jobs.get({ jobId: first })).resolves.toMatchObject({ status: 'pending' });
        await expect(sqlane.jobs.get({ jobId: second })).resolves.toMatchObject({ status: 'pending' });
        expect(events).toStrictEqual([]);
    });

    test('a job locked by a caller\'s transaction is not run by a worker; after the commit it is cancelled', async () => {
        const p = nextPrefix();
        const { sqlane } = sqlaneOn(p);
        const { sqlane: worker } = sqlaneOn(p);
        /** @type {string[]} */
        const ran = [];

        await sqlane.schema.migrate();
        runnerOf(worker).mount([handle('ping', ({ job }) => {
            ran.push(job.id);
        })]);

        const { id } = await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('ping'), payload: {} });
        const connection = await testAdapter.connect();

        try {
            await connection.begin();
            await sqlane.jobs.cancel({ connection: connection.raw, jobIds: [id] });
            await expect(runnerOf(worker).drain({ timeout: '300ms' })).resolves.toStrictEqual({ completed: 0, retried: 0, failed: 0 });
            await connection.commit();
        } finally {
            connection.release();
        }

        await expect(sqlane.jobs.get({ jobId: id })).resolves.toMatchObject({ status: 'failed', attemptsMade: 0 });
        expect(ran).toStrictEqual([]);
    });
});

describe('batches', () => {
    test('a filter in batches: every job once; a job enqueued during the walk is newer, so not visited', async () => {
        const p = nextPrefix();
        const hooks = hookAdapter(testAdapter.adapter);
        const { sqlane } = sqlaneOn(p, { adapter: hooks.adapter });
        /** @type {string[]} */
        const late = [];

        await sqlane.schema.migrate();

        for (let at = 0; at < 5; at++) {
            // oxlint-disable-next-line no-await-in-loop -- 2500 jobs
            await sqlane.enqueueMany({
                connection: testAdapter.pool,
                lane: testLane('ping'),
                jobs: Array.from({ length: 500 }, () => ({
                    payload: {},
                    delay: '1h',
                })),
            });
        }

        // After the first write of the first batch
        hooks.afterStatement(/SET status = 'failed', finished_at/, async () => {
            late.push((await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('ping'), payload: {}, delay: '1h' })).id);
        });
        await expect(sqlane.jobs.cancel({ mode: 'batches', matching: { lane: 'ping' } })).resolves
            .toStrictEqual({ affectedCount: 2500, ignoredJobs: [] });
        expect(late).toHaveLength(1);
        await expect(sqlane.jobs.get({ jobId: late[0] })).resolves.toMatchObject({ status: 'pending' });
    });

    test('a retry in batches of jobs that fail again during the walk counts each job once', async () => {
        const p = nextPrefix();
        const hooks = hookAdapter(testAdapter.adapter);
        const { sqlane } = sqlaneOn(p, { adapter: hooks.adapter });

        await sqlane.schema.migrate();
        await failedJobs(p, 'flaky', Array.from({ length: 1500 }, () => ({})));
        // After the first retry write, and before the next batch is read (the first batch has committed): its jobs fail
        // again, so a walk without its keyset would read them again
        hooks.afterStatement(/SET (?:j\.)?status = 'pending'/, () => {
            hooks.beforeStatement(/AS ms\s+FROM \S+jobs j/, () => raw(
                `UPDATE ${p}jobs SET status = 'failed' WHERE lane = 'flaky' AND status = 'pending'`,
            ));
        });

        await expect(sqlane.jobs.retry({ mode: 'batches', matching: { lane: 'flaky' } })).resolves
            .toStrictEqual({ affectedCount: 1500, ignoredJobs: [] });
    }, 20_000);

    test('a rerun in batches: every completed job of the lane once, except one without a payload', async () => {
        const { sqlane, p } = await fresh();
        /** @type {string[]} */
        const ids = [];

        for (let at = 0; at < 3; at++) {
            // oxlint-disable-next-line no-await-in-loop -- 1500 jobs
            const results = await sqlane.enqueueMany({
                connection: testAdapter.pool,
                lane: testLane('ping'),
                jobs: Array.from({ length: 500 },
                    () => ({ payload: {} })),
            });

            ids.push(...results.map(({ id }) => id));
        }

        // As drained: faster than 1500 runs
        await raw(`UPDATE ${p}jobs SET status = 'completed' WHERE lane = 'ping'`);
        // A batch reads no payload: the lock skips this one
        await raw(`DELETE FROM ${p}payloads WHERE id = ?`, [ids[700]]);

        await expect(sqlane.jobs.rerun({ mode: 'batches', matching: { lane: 'ping' } })).resolves
            .toStrictEqual({ affectedCount: 1499, ignoredJobs: [] });
        await expect(sqlane.jobs.get({ jobId: ids[700] })).resolves.toMatchObject({ status: 'completed' });
        await expect(sqlane.jobs.rerun({ mode: 'batches', matching: { lane: 'ping' } })).resolves
            .toStrictEqual({ affectedCount: 0, ignoredJobs: [] });
    });
});

describe('schedules', () => {
    test('overlap skip, with the scheduler: a cancel or a remove of the pending last job lets the next slot add one; '
        + 'a retry of it makes the skip apply again', async () => {
        const { sqlane, events } = await fresh();
        const fired = () => events.filter(event => event.type === 'schedule_fired');
        let seen = 0;

        /**
         * The job id of the next slot that the scheduler decides.
         * @returns {Promise<string | null>}
         */
        async function nextSlot() {
            await waitFor(() => fired().length > seen, 10_000);

            return /** @type {import('../../src/types.js').ScheduleFiredEvent} */ (fired()[seen++]).jobId;
        }

        // No handler: the job of a slot stays pending
        runnerOf(sqlane).mount([schedule('slow', { every: '1s', overlap: 'prevent' })]);
        await runnerOf(sqlane).start();

        const first = /** @type {string} */ (await nextSlot());

        expect(first).toMatch(/^slow:schedule:/);
        // Skipped while the last job is pending
        await expect(nextSlot()).resolves.toBeNull();

        // Cancelled: the next slot adds a job
        await sqlane.jobs.cancel({ connection: testAdapter.pool, jobIds: [first] });

        const second = /** @type {string} */ (await nextSlot());

        expect(second).toMatch(/^slow:schedule:/);

        // Cancelled, then retried, in one transaction: the scheduler never sees it cancelled; pending again, so the
        // skip applies again
        const connection = await testAdapter.connect();

        try {
            await connection.begin();
            await sqlane.jobs.cancel({ connection: connection.raw, jobIds: [second] });
            await sqlane.jobs.retry({ connection: connection.raw, jobIds: [second] });
            await connection.commit();
        } finally {
            connection.release();
        }

        await expect(sqlane.jobs.get({ jobId: second })).resolves.toMatchObject({ status: 'pending' });
        await expect(nextSlot()).resolves.toBeNull();

        // Removed: the next slot adds a job
        await sqlane.jobs.remove({ connection: testAdapter.pool, jobIds: [second] });
        await expect(nextSlot()).resolves.toMatch(/^slow:schedule:/);
    }, 30_000);

    test('after a remove, the job of a scheduled time can be added again; its unfinished row goes and comes back',
        async () => {
            const { sqlane, p } = await fresh();
            const at = new Date('2026-01-01T00:00:00.000Z');
            const nightly = schedule('nightly', { cron: '0 0 * * *' });
            const { id } = await addScheduledJob(sqlane, nightly, { at });
            const unfinished = () => raw(`SELECT job_id FROM ${p}schedule_unfinished_jobs`);

            await expect(addScheduledJob(sqlane, nightly, { at })).resolves.toMatchObject({ created: false });
            await expect(unfinished()).resolves.toStrictEqual([{ job_id: id }]);
            await sqlane.jobs.remove({ connection: testAdapter.pool, jobIds: [id] });
            await expect(unfinished()).resolves.toStrictEqual([]);
            await expect(addScheduledJob(sqlane, nightly, { at })).resolves.toMatchObject({ id, created: true });
            await expect(unfinished()).resolves.toStrictEqual([{ job_id: id }]);
        });
});

describe('wakes, hints and the work after the commit', () => {
    test('a retry wakes this process at once, without a hint', async () => {
        const { sqlane, p } = await fresh({ pollInterval: '10s' });
        const [id] = await failedJobs(p, 'ping', [{}]);
        /** @type {string[]} */
        const ran = [];

        runnerOf(sqlane).mount([handle('ping', ({ job }) => {
            ran.push(job.id);
        })]);
        await runnerOf(sqlane).start();
        await sleep(100);

        const retriedAt = Date.now();

        await sqlane.jobs.retry({ connection: testAdapter.pool, jobIds: [id] });
        await waitFor(() => ran.length === 1, 3000);

        expect(Date.now() - retriedAt).toBeLessThan(2000);
    });

    test('a rerun wakes this process at once, without a hint', async () => {
        const { sqlane, p } = await fresh({ pollInterval: '10s' });
        const [id] = await completedJobs(p, 'ping', [{}]);
        /** @type {string[]} */
        const ran = [];

        runnerOf(sqlane).mount([handle('ping', ({ job }) => {
            ran.push(job.id);
        })]);
        await runnerOf(sqlane).start();
        await sleep(100);

        const rerunAt = Date.now();

        await sqlane.jobs.rerun({ connection: testAdapter.pool, jobIds: [id] });
        await waitFor(() => ran.length === 1, 3000);

        expect(Date.now() - rerunAt).toBeLessThan(2000);
    });

    test('a retry in a caller\'s transaction wakes this process at once after its commit', async () => {
        const { sqlane, p } = await fresh({ pollInterval: '10s' });
        const [id] = await failedJobs(p, 'ping', [{}]);
        /** @type {string[]} */
        const ran = [];

        runnerOf(sqlane).mount([handle('ping', ({ job }) => {
            ran.push(job.id);
        })]);
        await runnerOf(sqlane).start();
        await sleep(100);

        const connection = await testAdapter.connect();
        const retriedAt = Date.now();

        try {
            await connection.begin();
            await sqlane.jobs.retry({ connection: connection.raw, jobIds: [id] });
            await connection.commit();
        } finally {
            connection.release();
        }

        await waitFor(() => ran.length === 1, 3000);

        expect(Date.now() - retriedAt).toBeLessThan(2000);
    });

    test('a rerun in a caller\'s transaction wakes this process at once after its commit', async () => {
        const { sqlane, p } = await fresh({ pollInterval: '10s' });
        const [id] = await completedJobs(p, 'ping', [{}]);
        /** @type {string[]} */
        const ran = [];

        runnerOf(sqlane).mount([handle('ping', ({ job }) => {
            ran.push(job.id);
        })]);
        await runnerOf(sqlane).start();
        await sleep(100);

        const connection = await testAdapter.connect();
        const rerunAt = Date.now();

        try {
            await connection.begin();
            await sqlane.jobs.rerun({ connection: connection.raw, jobIds: [id] });
            await connection.commit();
        } finally {
            connection.release();
        }

        await waitFor(() => ran.length === 1, 3000);

        expect(Date.now() - rerunAt).toBeLessThan(2000);
    });

    test('a cancel in a caller\'s transaction unblocks the key of the pending job it cancelled', async () => {
        const p = nextPrefix();
        const order = defineConcurrencyLimit({ name: 'order', max: 1 });
        const a = defineLane({ name: 'job_a', timeout: '1m', globalConcurrencyLimits: () => [order] });
        const b = defineLane({ name: 'job_b', timeout: '1m', globalConcurrencyLimits: () => [order] });
        const { sqlane: worker } = sqlaneOn(p);
        const { sqlane: other } = sqlaneOn(p);
        /** @type {string[]} */
        const ran = [];
        const { handler, release } = holdingFirst(ran);

        await worker.schema.migrate();
        runnerOf(worker).mount([handle(a, handler)]);
        runnerOf(other).mount([handle(b, () => {})]);

        const { id: a1 } = await worker.enqueue({ connection: testAdapter.pool, lane: a, payload: {} });

        await runnerOf(worker).start();
        await waitFor(() => ran.length === 1);

        // B1 is blocked first, by a process that handles it, then that process stops
        const { id: b1 } = await worker.enqueue({ connection: testAdapter.pool, lane: b, payload: {} });

        await runnerOf(other).start();
        await waitFor(async () => (await worker.jobs.get({ jobId: b1 }))?.status === 'blocked');
        await other.close({ deadline: 0 });

        const { id: a2 } = await worker.enqueue({ connection: testAdapter.pool, lane: a, payload: {} });

        await waitFor(async () => (await worker.jobs.get({ jobId: a2 }))?.status === 'blocked');
        release();
        // A1 ends: its key unblocks B1, the head, which no started process handles
        await waitFor(async () => (await worker.jobs.get({ jobId: b1 }))?.status === 'pending');

        const { sqlane: admin } = sqlaneOn(p);
        const connection = await testAdapter.connect();

        try {
            await connection.begin();
            await admin.jobs.cancel({ connection: connection.raw, jobIds: [b1] });
            await connection.commit();
        } finally {
            connection.release();
        }

        // Before the recovery sweep (60 s here): the unblock after the call
        await waitFor(() => ran.length === 2, 3000);

        expect(ran).toStrictEqual([a1, a2]);
    });

    test('after close(), a retry sends no hint', async () => {
        const hint = memoryHint();
        const { sqlane, p } = await fresh({ hint });
        const [id] = await failedJobs(p, 'ping', [{}]);

        await sqlane.close();
        await expect(sqlane.jobs.retry({ connection: testAdapter.pool, jobIds: [id] })).resolves
            .toMatchObject({ affectedCount: 1 });
        await sleep(200);

        expect(hint.published).toStrictEqual([]);
    });

    test.runIf(inject('databaseDialect') === 'postgres')(
        'with the notify option, the NOTIFY of a retry goes with its transaction',
        async () => {
            const p = nextPrefix();
            const { sqlane } = sqlaneOn(p, { adapter: pgAdapter(testAdapter.pool, { dialect: 'postgres', notify: true }) });

            await sqlane.schema.migrate();

            const [id] = await failedJobs(p, 'ping', [{}]);
            const client = await testAdapter.pool.connect();
            /** @type {string[]} */
            const got = [];

            try {
                client.on('notification', (/** @type {{ payload?: string }} */ notification) => got.push(String(notification.payload)));
                await client.query(`LISTEN ${p}ready`);
                await sqlane.jobs.retry({ connection: testAdapter.pool, jobIds: [id] });
                await waitFor(() => got.length > 0, 3000);
            } finally {
                client.release();
            }

            expect(got).toStrictEqual(['ping']);
        },
    );

    test.runIf(inject('databaseDialect') === 'postgres')(
        'a pool as connection runs at READ COMMITTED, also when the pool defaults to REPEATABLE READ',
        async () => {
            const pool = new Pool({
                connectionString: inject('databaseUrl'),
                max: 2,
                options: '-c default_transaction_isolation=repeatable\\ read',
            });

            try {
                const adapter = pgAdapter(pool, { dialect: 'postgres' });
                const plain = await pool.query('SELECT current_setting(\'default_transaction_isolation\') AS level');
                const level = await adapter.poolTransaction?.(pool, async executor => String(
                    (await executor.query('SHOW transaction_isolation', []))[0].transaction_isolation,
                ));

                expect(plain.rows[0].level).toBe('repeatable read');
                expect(level).toBe('read committed');
            } finally {
                await pool.end();
            }
        },
    );

    test('cancelling a pending job that an unblock made due lets the next blocked job of its key start', async () => {
        const p = nextPrefix();
        const order = defineConcurrencyLimit({ name: 'order', max: 1 });
        const a = defineLane({ name: 'job_a', timeout: '1m', globalConcurrencyLimits: () => [order] });
        const b = defineLane({ name: 'job_b', timeout: '1m', globalConcurrencyLimits: () => [order] });
        const { sqlane: worker } = sqlaneOn(p);
        const { sqlane: other } = sqlaneOn(p);
        /** @type {string[]} */
        const ran = [];
        const { handler, release } = holdingFirst(ran);

        await worker.schema.migrate();
        runnerOf(worker).mount([handle(a, handler)]);
        runnerOf(other).mount([handle(b, () => {})]);

        const { id: a1 } = await worker.enqueue({ connection: testAdapter.pool, lane: a, payload: {} });

        await runnerOf(worker).start();
        await waitFor(() => ran.length === 1);

        const { id: b1 } = await worker.enqueue({ connection: testAdapter.pool, lane: b, payload: {} });

        await runnerOf(other).start();
        await waitFor(async () => (await worker.jobs.get({ jobId: b1 }))?.status === 'blocked');
        await other.close({ deadline: 0 });

        const { id: a2 } = await worker.enqueue({ connection: testAdapter.pool, lane: a, payload: {} });

        await waitFor(async () => (await worker.jobs.get({ jobId: a2 }))?.status === 'blocked');
        release();
        await waitFor(async () => (await worker.jobs.get({ jobId: b1 }))?.status === 'pending');

        const { sqlane: admin } = sqlaneOn(p);

        await admin.jobs.cancel({ connection: testAdapter.pool, jobIds: [b1] });
        await waitFor(() => ran.length === 2, 3000);

        expect(ran).toStrictEqual([a1, a2]);
    });
});

describe('retry, further', () => {
    test('in a caller\'s transaction: retried at its commit, unchanged at its rollback', async () => {
        const { sqlane, p } = await fresh();
        const [id] = await failedJobs(p, 'ping', [{}]);
        const connection = await testAdapter.connect();

        try {
            await connection.begin();
            await expect(sqlane.jobs.retry({ connection: connection.raw, jobIds: [id] })).resolves
                .toMatchObject({ affectedCount: 1 });
            await connection.rollback();
            await expect(sqlane.jobs.get({ jobId: id })).resolves.toMatchObject({ status: 'failed' });

            await connection.begin();
            await sqlane.jobs.retry({ connection: connection.raw, jobIds: [id] });
            await connection.commit();
        } finally {
            connection.release();
        }

        await expect(sqlane.jobs.get({ jobId: id })).resolves.toMatchObject({ status: 'pending', attemptsMade: 0 });
    });

    test('one_more gives exactly one more attempt', async () => {
        const { sqlane, p } = await fresh();
        const [id] = await failedJobs(p, 'flaky', [{}], { maxAttempts: 1 });
        let runs = 0;

        runnerOf(sqlane).mount([handle('flaky', () => {
            runs++;
            throw new Error('again');
        })]);
        await sqlane.jobs.retry({ connection: testAdapter.pool, jobIds: [id], budget: 'one_more' });

        await expect(runnerOf(sqlane).drain({ includeDelayed: true })).resolves
            .toStrictEqual({ completed: 0, retried: 0, failed: 1 });
        expect(runs).toBe(1);
        await expect(sqlane.jobs.get({ jobId: id })).resolves.toMatchObject({ status: 'failed', attemptsMade: 2, maxAttempts: 2 });
    });

    test('a retried job keeps its keys', async () => {
        const { sqlane, p } = await fresh();
        const perOrder = defineConcurrencyLimit({ name: 'order', max: 2 });
        const [id] = await failedJobs(p, 'sync', [{}], { globalConcurrencyLimits: [perOrder.key(7)] });

        await sqlane.jobs.retry({ connection: testAdapter.pool, jobIds: [id] });

        await expect(sqlane.jobs.get({ jobId: id })).resolves.toMatchObject({
            status: 'pending',
            globalConcurrencyLimits: [{ limit: 'order', key: '7', max: 2 }],
        });
    });

    test('a handler that throws JobCancelledError throws an ordinary error: retried, not cancelled', async () => {
        const { sqlane, events } = await fresh();
        const outcomes = [() => {
            throw new JobCancelledError('not a cancel');
        }, () => {}];
        const quits = defineLane({ name: 'quits', maxAttempts: 2, backoff: { type: 'fixed', delay: 0, jitter: 0 } });

        runnerOf(sqlane).mount([handle(quits, () => /** @type {() => void} */ (outcomes.shift())())]);

        const { id } = await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('quits'), payload: {} });

        await expect(runnerOf(sqlane).drain({ includeDelayed: true })).resolves
            .toStrictEqual({ completed: 1, retried: 1, failed: 0 });
        await expect(sqlane.jobs.get({ jobId: id })).resolves.toMatchObject({ status: 'completed', attemptsMade: 2 });
        expect(events.some(event => event.type === 'cancelled')).toBe(false);
    });
});

describe('lifecycle', () => {
    test('before start(), after close(), and in an instance without handlers', async () => {
        const { sqlane, p } = await fresh();
        const ids = (await sqlane.enqueueMany({ connection: testAdapter.pool, lane: testLane('ping'), jobs: [{ payload: {} }, { payload: {} }] }))
            .map(({ id }) => id);

        await expect(sqlane.jobs.cancel({ connection: testAdapter.pool, jobIds: [ids[0]] })).resolves
            .toMatchObject({ affectedCount: 1 });
        await sqlane.close();
        await expect(sqlane.jobs.remove({ connection: testAdapter.pool, jobIds: ids })).resolves
            .toMatchObject({ affectedCount: 2 });
        await expect(raw(`SELECT id FROM ${p}jobs`)).resolves.toStrictEqual([]);
    });

    test('the params are checked before any query', async () => {
        const { sqlane } = await fresh();
        const pool = testAdapter.pool;
        const anyJobs = /** @type {any} */ (sqlane.jobs);
        const unknownKey = 'order';

        for (const call of [
            () => anyJobs.cancel({ connection: pool }),
            () => anyJobs.cancel({ jobIds: ['a'] }),
            () => anyJobs.cancel({ mode: 'batches', jobIds: ['a'] }),
            () => anyJobs.cancel({ mode: 'batches', connection: pool, matching: { lane: 'ping' } }),
            () => anyJobs.cancel({ connection: pool, matching: { lane: 'ping' }, ifIgnored: 'throw' }),
            () => anyJobs.cancel({ connection: pool, jobIds: ['a'], [unknownKey]: true }),
            () => anyJobs.cancel({ connection: pool, matching: { lane: 'ping' }, budget: 'reset' }),
            () => anyJobs.rerun({ connection: pool, matching: { lane: 'ping' }, budget: 'reset' }),
            () => anyJobs.cancel({ lane: 'ping', status: 'blocked' }),
            () => anyJobs.cancel({ jobIds: ['a'] }, { connection: pool }),
            () => sqlane.jobs.rerun({ connection: testAdapter.pool, matching: { lane: 'ping', status: 'failed' } }),
            () => sqlane.jobs.remove({
                connection: testAdapter.pool,
                matching: { lane: 'ping', status: /** @type {any} */ ('running') },
            }),
        ]) {
            // oxlint-disable-next-line no-await-in-loop -- one call after the other
            await expect(call()).rejects.toBeInstanceOf(InvalidParamsError);
        }
    });
});

/**
 * A handler that fails for good.
 * @returns {never}
 */
function failFatal() {
    throw new FatalJobError('boom');
}

describe('the replyLane filter', () => {
    test('retry({ replyLane }): the failed jobs of that reply lane across lanes; with a lane, only its jobs; in batches',
        async () => {
            const { sqlane, p } = await fresh();
            const built = defineLane({ name: 'built' });
            const [a1] = await failedJobs(p, 'step_a', [{}], { replyTo: { lane: built } });
            const [b1] = await failedJobs(p, 'step_b', [{}], { replyTo: { lane: built } });
            const [otherReply] = await failedJobs(p, 'step_a', [{}], { replyTo: { lane: defineLane({ name: 'other' }) } });
            const [none] = await failedJobs(p, 'step_a', [{}]);
            const failAgain = async () => {
                const { sqlane: failing } = sqlaneOn(p);

                runnerOf(failing).mount([handle('step_a', failFatal), handle('step_b', failFatal)]);
                await runnerOf(failing).drain();
                await failing.close();
            };

            const atomic = await sqlane.jobs.retry(
                { connection: testAdapter.pool, matching: { replyLane: built }, includeAffectedJobIds: true },
            );

            expect(atomic.affectedJobIds?.toSorted()).toStrictEqual([a1, b1].toSorted());
            await failAgain();
            await expect(sqlane.jobs.retry({
                connection: testAdapter.pool,
                matching: { lane: 'step_a', replyLane: 'built' },
                includeAffectedJobIds: true,
            }))
                .resolves.toStrictEqual({ affectedCount: 1, affectedJobIds: [a1], ignoredJobs: [] });
            await failAgain();
            await expect(sqlane.jobs.retry(
                { mode: 'batches', matching: { lane: 'step_b', replyLane: built }, includeAffectedJobIds: true },
            )).resolves.toStrictEqual({ affectedCount: 1, affectedJobIds: [b1], ignoredJobs: [] });
            await failAgain();

            const batches = await sqlane.jobs.retry(
                { mode: 'batches', matching: { replyLane: built }, includeAffectedJobIds: true },
            );

            expect(batches.affectedJobIds?.toSorted()).toStrictEqual([a1, b1].toSorted());

            // The others stay failed; the reply jobs on the reply lane (one per end, 6) were never selected
            for (const id of [otherReply, none]) {
                // oxlint-disable-next-line no-await-in-loop -- one after the other
                await expect(sqlane.jobs.get({ jobId: id })).resolves.toMatchObject({ status: 'failed' });
            }

            await expect(sqlane.jobs.list({ filter: { lane: built } })).resolves.toMatchObject({
                jobs: Array.from({ length: 6 }, () => ({ status: 'pending', replyTo: null })),
            });
        });
});

// The replies of cancel and remove

/** A log function that drops its message */
const ignore = () => {};

/**
 * @param {{ id: string }} a
 * @param {{ id: string }} b
 * @returns {number} By id.
 */
const byId = (a, b) => (a.id < b.id ? -1 : 1);

/**
 * An `onEvent` that keeps the events, and reads the status of the job of each `reply_not_added` at once, with
 * `jobs.get`: on the queue's pool, another connection than the one of the cancel.
 * @param {{ sqlane: Sqlane | null }} holder The instance, set once created.
 * @param {SqlaneEvent[]} events
 * @param {Promise<unknown>[]} reads Gets the status read for each event.
 * @returns {(event: SqlaneEvent) => void}
 */
function readStatusOnRefused(holder, events, reads) {
    return (event) => {
        events.push(event);

        if (event.type === 'reply_not_added') {
            const { jobs } = /** @type {Sqlane} */ (holder.sqlane);

            reads.push((async () => (await jobs.get({ jobId: event.jobId }))?.status)());
        }
    };
}

/** The error of the reply of a cancelled job */
const CANCELLED = { name: 'JobCancelledError', message: 'Cancelled by jobs.cancel()', code: 'JOB_CANCELLED' };
/** The error of the reply of a removed job */
const REMOVED = { name: 'JobRemovedError', message: 'Removed by jobs.remove()', code: 'JOB_REMOVED' };

/**
 * Jobs of `ping`, due in an hour, each with a reply address.
 * @param {Sqlane} sqlane
 * @param {number} count
 * @param {string} [replyLane]
 * @returns {Promise<string[]>} Their ids.
 */
async function addressed(sqlane, count, replyLane = 'ping_done') {
    const items = Array.from({ length: count }, (_, n) => ({
        payload: { n },
        delay: '1h',
        replyTo: { lane: testLane(replyLane), correlation: { n } },
    }));

    return (await sqlane.enqueueMany({ connection: testAdapter.pool, lane: testLane('ping'), jobs: items }))
        .map(({ id }) => id);
}

/**
 * @param {Sqlane} sqlane
 * @param {string} [lane]
 * @returns {Promise<{ id: string, status: string, replyTo: unknown, payload: any }[]>} The reply jobs of the lane,
 *     by the id of the job that replied.
 */
async function repliesOn(sqlane, lane = 'ping_done') {
    const { jobs } = await sqlane.jobs.list({ filter: { lane }, includePayload: true, pageSize: 1000 });

    return jobs
        .map(({ id, status, replyTo, payload }) => ({ id, status, replyTo, payload: /** @type {any} */ (payload) }))
        .toSorted((a, b) => byId(a.payload.requestJob, b.payload.requestJob));
}

/**
 * @param {string} p
 * @returns {Promise<{ id: string, count: number, last: string | null }[]>} The address rows, by job id.
 */
async function addresses(p) {
    return (await raw(`SELECT id, reply_count, last_reply_job_id FROM ${p}replies ORDER BY id`)).map(row => ({
        id: String(row.id),
        count: Number(row.reply_count),
        last: row.last_reply_job_id === null ? null : String(row.last_reply_job_id),
    }));
}

/**
 * The reply payload of a job of `ping` with the address of `addressed`.
 * @param {string} id
 * @param {number} n
 * @param {object} error
 * @param {number} [replyNumber]
 * @returns {object}
 */
function replyOf(id, n, error, replyNumber = 1) {
    return {
        requestJob: { id, lane: 'ping' },
        correlation: { n },
        replyNumber,
        outcome: 'error',
        error,
    };
}

/**
 * Refuses every job of the lane `refused_done`: so its reply jobs.
 * @param {string} p
 * @returns {Promise<void>}
 */
async function refuseLane(p) {
    await raw(`ALTER TABLE ${p}jobs ADD CONSTRAINT ${p}no_refused CHECK (lane <> 'refused_done')`);
}

/**
 * @returns {{ logger: import('../../src/types.js').Logger, warnings: any[][] }}
 */
function warnLogger() {
    /** @type {any[][]} */
    const warnings = [];

    return {
        logger: { debug: ignore, info: ignore, error: ignore, warn: (...args) => warnings.push(args) },
        warnings,
    };
}

/**
 * MySQL, MariaDB: a cancel in a caller's REPEATABLE READ transaction whose snapshot is older than a reply that
 * another connection added: a cancel (reply 1), then a retry that makes the job pending again. The caller's
 * transaction commits after a cancel that resolves, else rolls back.
 * @param {'ON' | 'OFF'} snapshotIsolation MariaDB's `innodb_snapshot_isolation` of the session; MySQL has none.
 * @returns {Promise<{ sqlane: Sqlane, p: string, id: string, cancel: Promise<unknown> }>}
 */
async function cancelOnOlderSnapshot(snapshotIsolation) {
    const mariadb = inject('databaseDialect') === 'mariadb';
    const { sqlane, p } = await fresh();
    const [id] = await addressed(sqlane, 1);
    const connection = await testAdapter.connect();
    /** @type {Promise<unknown>} */
    let cancel;

    try {
        if (mariadb) {
            await connection.execute(`SET SESSION innodb_snapshot_isolation = ${snapshotIsolation}`);
        }

        await connection.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        await connection.begin();
        // The snapshot: the job pending, its address without a reply
        await connection.execute(`SELECT count(*) FROM ${p}jobs`);
        await sqlane.jobs.cancel({ connection: testAdapter.pool, jobIds: [id] });
        await sqlane.jobs.retry({ connection: testAdapter.pool, jobIds: [id] });
        cancel = sqlane.jobs.cancel({ connection: connection.raw, jobIds: [id] });

        try {
            await cancel;
            await connection.commit();
        } catch {
            await connection.rollback();
        }
    } finally {
        if (mariadb) {
            await connection.execute('SET SESSION innodb_snapshot_isolation = DEFAULT');
        }

        connection.release();
    }

    return { sqlane, p, id, cancel };
}

describe('the replies of cancel and remove', () => {
    test('a cancel: pending and blocked jobs with an address reply with JobCancelledError, counted on the address; '
        + 'a job without one does not', async () => {
        const { sqlane, events, p } = await fresh();
        const [first, second] = await addressed(sqlane, 2);
        const { id: plain } = await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('ping'), payload: {}, delay: '1h' });

        await raw(`UPDATE ${p}jobs SET status = 'blocked', blocked_on = 'order:1' WHERE id = ?`, [second]);
        await expect(sqlane.jobs.cancel({ connection: testAdapter.pool, matching: { lane: 'ping' } })).resolves
            .toStrictEqual({ affectedCount: 3, ignoredJobs: [] });

        const replies = await repliesOn(sqlane);

        expect(replies).toStrictEqual([
            { id: expect.any(String), status: 'pending', replyTo: null, payload: replyOf(first, 0, CANCELLED) },
            { id: expect.any(String), status: 'pending', replyTo: null, payload: replyOf(second, 1, CANCELLED) },
        ]);
        await expect(addresses(p)).resolves.toStrictEqual([
            { id: first, count: 1, last: replies[0].id },
            { id: second, count: 1, last: replies[1].id },
        ].toSorted(byId));
        await expect(sqlane.jobs.get({ jobId: plain })).resolves.toMatchObject({ status: 'failed', lastError: CANCELLED });
        expect(events.map(event => event.type)).toStrictEqual(['cancelled', 'cancelled', 'cancelled']);
    });

    test('a remove: pending and blocked jobs with an address reply with JobRemovedError; completed and failed ones '
        + 'do not; the jobs go with their payloads, addresses and progress', async () => {
        const { sqlane, p } = await fresh();
        const ids = await addressed(sqlane, 4);
        const statuses = ['pending', 'blocked', 'completed', 'failed'];

        for (const [at, status] of statuses.entries()) {
            // oxlint-disable-next-line no-await-in-loop -- setup
            await raw(`UPDATE ${p}jobs SET status = ? WHERE id = ?`, [status, ids[at]]);
            // oxlint-disable-next-line no-await-in-loop -- setup
            await raw(`INSERT INTO ${p}progress (id, lock_token, value, updated_at) VALUES (?, 'T', '1', `
                + 'CURRENT_TIMESTAMP)', [ids[at]]);
        }

        await expect(sqlane.jobs.remove({ connection: testAdapter.pool, jobIds: ids })).resolves
            .toStrictEqual({ affectedCount: 4, ignoredJobs: [] });
        await expect(repliesOn(sqlane)).resolves.toStrictEqual([
            { id: expect.any(String), status: 'pending', replyTo: null, payload: replyOf(ids[0], 0, REMOVED) },
            { id: expect.any(String), status: 'pending', replyTo: null, payload: replyOf(ids[1], 1, REMOVED) },
        ]);
        await expect(raw(`SELECT id FROM ${p}jobs WHERE lane = 'ping'`)).resolves.toStrictEqual([]);
        await expect(raw(`SELECT id FROM ${p}payloads WHERE id IN (?, ?, ?, ?)`, ids)).resolves.toStrictEqual([]);
        await expect(addresses(p)).resolves.toStrictEqual([]);
        await expect(raw(`SELECT id FROM ${p}progress`)).resolves.toStrictEqual([]);
    });

    test('a remove of only completed and failed jobs with an address reads no address', async () => {
        const hooks = hookAdapter(testAdapter.adapter);
        const { sqlane, p } = await fresh({ adapter: hooks.adapter });
        const ids = await addressed(sqlane, 2);

        await raw(`UPDATE ${p}jobs SET status = 'completed' WHERE id = ?`, [ids[0]]);
        await raw(`UPDATE ${p}jobs SET status = 'failed' WHERE id = ?`, [ids[1]]);
        // The read of lockAddresses
        hooks.rejectOn(/r\.request_job_id AS requestid/, () => new Error('an address read'));
        await expect(sqlane.jobs.remove({ connection: testAdapter.pool, jobIds: ids })).resolves
            .toStrictEqual({ affectedCount: 2, ignoredJobs: [] });
        await expect(repliesOn(sqlane)).resolves.toStrictEqual([]);
        await expect(addresses(p)).resolves.toStrictEqual([]);
    });

    test('a pending job that forwarded its address (no reply lane, its address row kept): removed without a reply; '
        + 'its address row goes too', async () => {
        const { sqlane, events, p } = await fresh();
        const [id] = await addressed(sqlane, 1);

        await raw(`UPDATE ${p}jobs SET reply_lane = NULL WHERE id = ?`, [id]);
        await expect(sqlane.jobs.remove({ connection: testAdapter.pool, jobIds: [id] })).resolves
            .toStrictEqual({ affectedCount: 1, ignoredJobs: [] });
        await expect(repliesOn(sqlane)).resolves.toStrictEqual([]);
        await expect(raw(`SELECT id FROM ${p}jobs`)).resolves.toStrictEqual([]);
        await expect(addresses(p)).resolves.toStrictEqual([]);
        expect(events).toStrictEqual([]);
    });

    test('in a caller\'s transaction: the replies at its commit, none at its rollback; no event', async () => {
        const { sqlane, events, p } = await fresh();
        const [id] = await addressed(sqlane, 1);
        const connection = await testAdapter.connect();

        try {
            await connection.begin();
            await sqlane.jobs.cancel({ connection: connection.raw, jobIds: [id] });
            await connection.rollback();
            await expect(repliesOn(sqlane)).resolves.toStrictEqual([]);
            await expect(addresses(p)).resolves.toStrictEqual([{ id, count: 0, last: null }]);

            await connection.begin();
            await sqlane.jobs.cancel({ connection: connection.raw, jobIds: [id] });
            await connection.commit();
        } finally {
            connection.release();
        }

        await expect(repliesOn(sqlane)).resolves.toMatchObject([{ payload: replyOf(id, 0, CANCELLED) }]);
        await expect(addresses(p)).resolves.toMatchObject([{ id, count: 1 }]);
        expect(events).toStrictEqual([]);
    });

    test('a refused reply, owned: the job is cancelled and counted; a warning; error and reply_not_added events after '
        + 'the commit, with the attempt as on cancelled and the job\'s fair group; the other reply is added', async () => {
        const p = nextPrefix();
        /** @type {{ sqlane: Sqlane | null }} */
        const holder = { sqlane: null };
        /** @type {Promise<unknown>[]} */
        const reads = [];
        const { logger, warnings } = warnLogger();
        /** @type {SqlaneEvent[]} */
        const events = [];
        const { sqlane } = sqlaneOn(p, { logger, onEvent: readStatusOnRefused(holder, events, reads) });

        holder.sqlane = sqlane;
        await sqlane.schema.migrate();

        const [refused] = await addressed(sqlane, 1, 'refused_done');
        const [other] = await addressed(sqlane, 1);

        await refuseLane(p);
        await raw(`UPDATE ${p}jobs SET attempts = 2, fair_group = 'g1' WHERE id = ?`, [refused]);
        await expect(sqlane.jobs.cancel({ connection: testAdapter.pool, jobIds: [refused, other] })).resolves
            .toStrictEqual({ affectedCount: 2, ignoredJobs: [] });

        await expect(sqlane.jobs.get({ jobId: refused })).resolves.toMatchObject({ status: 'failed', lastError: CANCELLED });
        await expect(repliesOn(sqlane)).resolves.toMatchObject([{ payload: replyOf(other, 0, CANCELLED) }]);
        await expect(raw(`SELECT id FROM ${p}jobs WHERE lane = 'refused_done'`)).resolves.toStrictEqual([]);
        await expect(addresses(p)).resolves.toStrictEqual([
            { id: refused, count: 0, last: null },
            { id: other, count: 1, last: expect.any(String) },
        ].toSorted(byId));
        expect(events.map(event => event.type)).toStrictEqual(['error', 'reply_not_added', 'cancelled', 'cancelled']);
        expect(events[0]).toStrictEqual({ type: 'error', operation: 'reply_job', error: expect.any(Error) });
        expect(events[1]).toStrictEqual({
            type: 'reply_not_added',
            jobId: refused,
            lane: 'ping',
            attempt: 3,
            fairGroup: 'g1',
            schedule: null,
            replyLane: 'refused_done',
            error: /** @type {any} */ (events[0]).error,
        });
        // After the commit: another connection reads the job failed
        await expect(Promise.all(reads)).resolves.toStrictEqual(['failed']);
        expect(warnings).toStrictEqual([[
            expect.objectContaining({
                err: expect.any(Error), operation: 'reply_job', jobId: refused, lane: 'ping', replyLane: 'refused_done',
            }),
            'sqlane: the reply job was not added',
        ]]);
    });

    test('a refused reply in a caller\'s transaction: the job is removed and counted; only its own reply is lost; a '
        + 'warning, no event', async () => {
        const { logger, warnings } = warnLogger();
        const { sqlane, events, p } = await fresh({ logger });
        const [refused] = await addressed(sqlane, 1, 'refused_done');
        const [other] = await addressed(sqlane, 1);
        const connection = await testAdapter.connect();

        await refuseLane(p);

        try {
            await connection.begin();
            await expect(sqlane.jobs.remove({ connection: connection.raw, jobIds: [refused, other] })).resolves
                .toStrictEqual({ affectedCount: 2, ignoredJobs: [] });
            await connection.commit();
        } finally {
            connection.release();
        }

        await expect(raw(`SELECT id FROM ${p}jobs WHERE lane <> 'ping_done'`)).resolves.toStrictEqual([]);
        await expect(repliesOn(sqlane)).resolves.toMatchObject([{ payload: replyOf(other, 0, REMOVED) }]);
        expect(events).toStrictEqual([]);
        expect(warnings).toMatchObject([[{ operation: 'reply_job', jobId: refused }, 'sqlane: the reply job was not added']]);
    });

    test('a job whose address row was deleted: cancelled, its reply not added', async () => {
        const { sqlane, events, p } = await fresh();
        const [id] = await addressed(sqlane, 1);

        await raw(`DELETE FROM ${p}replies WHERE id = ?`, [id]);
        await expect(sqlane.jobs.cancel({ connection: testAdapter.pool, jobIds: [id] })).resolves
            .toStrictEqual({ affectedCount: 1, ignoredJobs: [] });
        await expect(sqlane.jobs.get({ jobId: id })).resolves.toMatchObject({ status: 'failed' });
        await expect(repliesOn(sqlane)).resolves.toStrictEqual([]);
        expect(events.map(event => event.type)).toStrictEqual(['error', 'reply_not_added', 'cancelled']);
        expect(events[1]).toMatchObject({
            jobId: id,
            replyLane: 'ping_done',
            error: expect.objectContaining({ message: `sqlane: the reply address of job "${id}" is missing` }),
        });
    });

    test('a reply wakes this process at once', async () => {
        const { sqlane } = await fresh({ pollInterval: '10s' });
        const [id] = await addressed(sqlane, 1);
        /** @type {unknown[]} */
        const ran = [];

        runnerOf(sqlane).mount([handle('ping_done', ({ payload }) => {
            ran.push(payload);
        })]);
        await runnerOf(sqlane).start();
        await sleep(100);

        const cancelledAt = Date.now();

        await sqlane.jobs.cancel({ connection: testAdapter.pool, jobIds: [id] });
        await waitFor(() => ran.length === 1, 3000);

        expect(Date.now() - cancelledAt).toBeLessThan(2000);
        expect(ran).toStrictEqual([replyOf(id, 0, CANCELLED)]);
    });

    test.runIf(inject('databaseDialect') === 'postgres')(
        'with the notify option, the NOTIFY of the reply lane goes with the transaction of a cancel',
        async () => {
            const p = nextPrefix();
            const { sqlane } = sqlaneOn(p, { adapter: pgAdapter(testAdapter.pool, { dialect: 'postgres', notify: true }) });

            await sqlane.schema.migrate();

            const [id] = await addressed(sqlane, 1);
            const client = await testAdapter.pool.connect();
            /** @type {string[]} */
            const got = [];

            try {
                client.on('notification', (/** @type {{ payload?: string }} */ notification) => got.push(String(notification.payload)));
                await client.query(`LISTEN ${p}ready`);
                await sqlane.jobs.cancel({ connection: testAdapter.pool, jobIds: [id] });
                await waitFor(() => got.length > 0, 3000);
            } finally {
                client.release();
            }

            expect(got).toStrictEqual(['ping_done']);
        },
    );

    test('the cleanup deletes the address and progress rows with the job; no reply', async () => {
        const { sqlane, p } = await fresh();
        const [id] = await addressed(sqlane, 1);

        await raw(`UPDATE ${p}jobs SET status = 'completed', finished_at = CURRENT_TIMESTAMP, `
            + 'expires_at = CURRENT_TIMESTAMP WHERE id = ?', [id]);
        await raw(`INSERT INTO ${p}progress (id, lock_token, value, updated_at) VALUES (?, 'T', '1', CURRENT_TIMESTAMP)`,
            [id]);
        await sleep(5);
        await expect(createStore(testAdapter.adapter, p).deleteExpiredJobs(100)).resolves.toBe(1);
        await expect(raw(`SELECT id FROM ${p}jobs`)).resolves.toStrictEqual([]);
        await expect(addresses(p)).resolves.toStrictEqual([]);
        await expect(raw(`SELECT id FROM ${p}progress`)).resolves.toStrictEqual([]);
    });

    test.runIf(inject('databaseDialect') !== 'postgres')('MySQL, MariaDB without innodb_snapshot_isolation: a cancel '
        + 'in a caller\'s REPEATABLE READ transaction with an older snapshot reads the address current: reply 2',
    async () => {
        const { sqlane, p, id, cancel } = await cancelOnOlderSnapshot('OFF');

        await expect(cancel).resolves.toStrictEqual({ affectedCount: 1, ignoredJobs: [] });
        // Both of the same request job: by number
        expect((await repliesOn(sqlane)).map(({ payload }) => payload.replyNumber).toSorted()).toStrictEqual([1, 2]);
        await expect(addresses(p)).resolves.toMatchObject([{ id, count: 2 }]);
    });

    test.runIf(inject('databaseDialect') === 'mariadb')('MariaDB with innodb_snapshot_isolation: a cancel in a '
        + 'caller\'s REPEATABLE READ transaction with an older snapshot rejects with 1020; nothing written', async () => {
        const { sqlane, p, id, cancel } = await cancelOnOlderSnapshot('ON');

        await expect(cancel).rejects.toMatchObject({ errno: 1020 });
        await expect(repliesOn(sqlane)).resolves.toMatchObject([{ payload: { replyNumber: 1 } }]);
        await expect(sqlane.jobs.get({ jobId: id })).resolves.toMatchObject({ status: 'pending' });
        await expect(addresses(p)).resolves.toMatchObject([{ id, count: 1 }]);
    });

    test.runIf(inject('databaseDialect') !== 'postgres')(
        'MySQL, MariaDB: 600 jobs: the addresses locked by chunks of 500 by primary key, the replies inserted by chunks',
        async () => {
            const p = nextPrefix();
            /** @type {{ sql: string, params: readonly unknown[] }[]} */
            const sent = [];
            const capture = (/** @type {import('../../src/types.js').Executor} */ executor) => ({
                query: (/** @type {string} */ sql, /** @type {readonly unknown[]} */ params) => {
                    sent.push({ sql, params });

                    return executor.query(sql, params);
                },
                run: (/** @type {string} */ sql, /** @type {readonly unknown[]} */ params) => {
                    sent.push({ sql, params });

                    return executor.run(sql, params);
                },
            });
            const sentSql = (/** @type {RegExp} */ pattern) => sent.filter(({ sql }) => pattern.test(sql));
            const { adapter } = testAdapter;
            // The pool given as connection: a transaction of sqlane's own on it
            const poolTransaction = /** @type {NonNullable<typeof adapter.poolTransaction>} */ (
                adapter.poolTransaction
            );
            const { sqlane } = sqlaneOn(p, {
                adapter: {
                    ...adapter,
                    poolTransaction: (connection, func) => poolTransaction(
                        connection,
                        executor => func(capture(executor)),
                    ),
                },
            });

            await sqlane.schema.migrate();

            await addressed(sqlane, 500);
            await addressed(sqlane, 100);
            await expect(sqlane.jobs.cancel({ connection: testAdapter.pool, matching: { lane: 'ping' } })).resolves
                .toStrictEqual({ affectedCount: 600, ignoredJobs: [] });

            const locks = sentSql(/LEFT JOIN \S+replies r/);

            expect(locks.map(({ params }) => params.length)).toStrictEqual([502, 102]);

            for (const { sql, params } of locks) {
                // oxlint-disable-next-line no-await-in-loop -- one after the other
                const plan = await database.query(`EXPLAIN ${sql}`, [...params]);

                // Each job and each address by primary key
                expect(plan.map(row => [row.table, row.key])).toStrictEqual([['j', 'PRIMARY'], ['r', 'PRIMARY']]);
            }

            expect(sentSql(/INSERT INTO \S+jobs\s/)).toHaveLength(2);
            expect(sentSql(/INSERT INTO \S+payloads\s/)).toHaveLength(2);
            expect(sentSql(/UPDATE \S+replies\s/)).toHaveLength(2);
            await expect(raw(`SELECT count(*) AS n FROM ${p}jobs WHERE lane = 'ping_done'`)).resolves
                .toStrictEqual([{ n: 600 }]);
        },
    );
});
