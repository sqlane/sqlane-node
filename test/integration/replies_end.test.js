// The replies of the jobs that end: a job that holds a reply address adds one reply job when it completes (its result,
// or an InvalidResultError) or fails for good, for any cause, in the transaction of the end. Through a runner, and
// through the store's completeJobs and failJob.
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { resolveDefaults } from '../../src/defaults.js';
import { toErrorJson } from '../../src/error_json.js';
import { createSqlane, defineConcurrencyLimit, defineLane, FatalJobError } from '../../src/index.js';
import { markForwarded } from '../../src/forwarded_reply.js';
import { buildNewJob } from '../../src/new_job.js';
import { createStore } from '../../src/store/store.js';
import { createTestAdapter } from './helpers/test_adapter.js';
import { connectTestDatabase } from '../support/test_database.js';
import { handle, runnerOf } from '../support/runners.js';

/** @typedef {import('../../src/types.js').Sqlane<any>} Sqlane */
/** @typedef {import('../../src/types.js').SqlaneEvent} SqlaneEvent */
/** @typedef {import('../../src/store/store.js').ClaimedJob} ClaimedJob */

/** Fast timers: the tests wait milliseconds, not minutes */
const TIMINGS = { leaseMs: 5000, renewIntervalMs: 500, recoveryIntervalMs: 500 };
const fixedBackoff = /** @type {const} */ ({ type: 'fixed', delay: 10, jitter: 0 });

/** @type {Record<'mysql' | 'postgres', (p: string) => string>} */
const READ_REPLIES_SQL = {
    mysql: p => `
        SELECT j.id, j.lane, j.status, j.max_attempts, j.reply_lane, CAST(pl.payload AS CHAR) AS payload
          FROM ${p}jobs j JOIN ${p}payloads pl ON pl.id = j.id WHERE j.lane = ? ORDER BY j.id`,
    postgres: p => `
        SELECT j.id, j.lane, j.status, j.max_attempts, j.reply_lane, pl.payload::text AS payload
          FROM ${p}jobs j JOIN ${p}payloads pl ON pl.id = j.id WHERE j.lane = $1 ORDER BY j.id`,
};

/** @type {Record<'mysql' | 'postgres', (p: string) => string>} */
const READ_JOB_SQL = {
    mysql: p => `
        SELECT j.status, j.attempts, CAST(j.last_error AS CHAR) AS last_error, r.reply_count, r.last_reply_job_id
          FROM ${p}jobs j LEFT JOIN ${p}replies r ON r.id = j.id WHERE j.id = ?`,
    postgres: p => `
        SELECT j.status, j.attempts, j.last_error::text AS last_error, r.reply_count, r.last_reply_job_id
          FROM ${p}jobs j LEFT JOIN ${p}replies r ON r.id = j.id WHERE j.id = $1`,
};

/** A log function that drops its message */
const ignore = () => {};

/** The first parameter of a statement */
const FIRST_PARAM = { mysql: '?', postgres: '$1' };

const done = defineLane({ name: 'build_done', maxAttempts: 3 });
const buildFailed = defineLane({ name: 'build_failed' });
const build = defineLane({ name: 'build', maxAttempts: 2, backoff: fixedBackoff, failureLane: buildFailed });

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
 * A sqlane instance on tables of its own, migrated, and its runner.
 * @param {{ maxPayloadBytes?: number }} [options]
 * @returns {Promise<{ sqlane: Sqlane, p: string, events: SqlaneEvent[], warnings: unknown[][] }>} `warnings`: the
 *     arguments of each `logger.warn`.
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
        onEvent: (/** @type {SqlaneEvent} */ event) => events.push(event),
        logger: {
            debug: ignore, info: ignore, error: ignore, warn: (/** @type {unknown[]} */ ...args) => warnings.push(args),
        },
        timings: TIMINGS,
        ...options,
    }));

    instances.push(sqlane);
    runnerOf(sqlane);
    await sqlane.schema.migrate();

    return { sqlane, p, events, warnings };
}

/**
 * @param {string} p
 * @param {string} lane
 * @returns {Promise<{ id: string, status: string, maxAttempts: number, replyLane: unknown, payload: any }[]>} The jobs
 *     of the lane, with their payloads, by id.
 */
async function readLane(p, lane) {
    return (await database.query(READ_REPLIES_SQL[database.family](p), [lane])).map(row => ({
        id: String(row.id),
        status: String(row.status),
        maxAttempts: Number(row.max_attempts),
        replyLane: row.reply_lane,
        payload: JSON.parse(String(row.payload)),
    }));
}

/**
 * @param {string} p
 * @param {string} id
 * @returns {Promise<{ status: string, attempts: number, lastError: any, replyCount: number | null,
 *     lastReplyJobId: string | null }>}
 */
async function readJob(p, id) {
    const [row] = await database.query(READ_JOB_SQL[database.family](p), [id]);

    return {
        status: String(row.status),
        attempts: Number(row.attempts),
        lastError: row.last_error === null ? null : JSON.parse(String(row.last_error)),
        replyCount: row.reply_count === null ? null : Number(row.reply_count),
        lastReplyJobId: row.last_reply_job_id === null ? null : String(row.last_reply_job_id),
    };
}

/**
 * Waits until the condition holds.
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

/**
 * Starts the runner with the handler of `build`, enqueues one job of it with an address, and waits for its `failed`
 * event.
 * @param {import('../../src/types.js').Handler} handler
 * @param {{ before?: (p: string, id: string) => Promise<void>, lane?: import('../../src/types.js').LaneDefinition,
 *     replyLane?: import('../../src/types.js').LaneDefinition }} [options] before: after the enqueue, before the start.
 * @returns {Promise<{ sqlane: Sqlane, p: string, events: SqlaneEvent[], id: string }>}
 */
async function failOnce(handler, { before, lane = build, replyLane = done } = {}) {
    const { sqlane, p, events } = await freshSqlane();
    const { id } = await sqlane.enqueue({
        connection: testAdapter.pool,
        lane,
        payload: { n: 1 },
        dedupeKey: 'r1',
        replyTo: { lane: replyLane, correlation: { orderId: 'o1' } },
    });

    await before?.(p, id);
    runnerOf(sqlane).mount([handle(lane, handler)]);
    await runnerOf(sqlane).start();
    await waitFor(() => events.some(event => event.type === 'failed'));

    return { sqlane, p, events, id };
}

describe('a job that fails for good replies with its error, in the transaction of the fail', () => {
    test('after its last attempt: one error reply, due on the reply lane with the address\'s settings; its failure job '
        + 'too; the address counts it', async () => {
        const { p, id, events } = await failOnce(() => {
            throw new Error('broken');
        });
        const replies = await readLane(p, 'build_done');

        expect(replies).toStrictEqual([{
            id: expect.any(String),
            status: 'pending',
            maxAttempts: 3,
            replyLane: null,
            payload: {
                requestJob: { id, lane: 'build' },
                correlation: { orderId: 'o1' },
                replyNumber: 1,
                outcome: 'error',
                // No stack
                error: { name: 'Error', message: 'broken' },
            },
        }]);
        await expect(readJob(p, id)).resolves.toMatchObject({
            status: 'failed',
            attempts: 2,
            lastError: { name: 'Error', message: 'broken', stack: expect.any(String) },
            replyCount: 1,
            lastReplyJobId: replies[0].id,
        });
        await expect(readLane(p, 'build_failed')).resolves.toMatchObject([{ payload: { job: { id } } }]);
        expect(events.filter(event => event.type === 'reply_not_added')).toStrictEqual([]);
    });

    test('FatalJobError with details: in lastError, in the failure job and in the reply', async () => {
        const details = { fields: [{ name: 'email', problem: 'missing' }] };
        const { p, id } = await failOnce(() => {
            throw new FatalJobError('invalid input', { details });
        });

        await expect(readLane(p, 'build_done')).resolves.toMatchObject([{
            payload: { error: { name: 'FatalJobError', message: 'invalid input', code: 'FATAL_JOB', details } },
        }]);
        expect((await readLane(p, 'build_done'))[0].payload.error).not.toHaveProperty('stack');
        await expect(readJob(p, id)).resolves.toMatchObject({ status: 'failed', attempts: 1, lastError: { details } });
        await expect(readLane(p, 'build_failed')).resolves.toMatchObject([{ payload: { error: { details } } }]);
    });

    test('details that are not JSON: dropped, with an error event (error_details); the job still fails, and replies',
        async () => {
            const { p, id, events } = await failOnce(() => {
                throw new FatalJobError('invalid input', { details: { big: 1n } });
            });
            const [reply] = await readLane(p, 'build_done');

            expect(reply.payload.error).toStrictEqual({
                name: 'FatalJobError', message: 'invalid input', code: 'FATAL_JOB',
            });
            expect((await readJob(p, id)).lastError).not.toHaveProperty('details');
            expect(events.filter(event => event.type === 'error')).toMatchObject([
                { operation: 'error_details', error: { name: 'FatalJobError' } },
            ]);
        });

    test('a timeout at the last attempt: a JobTimeoutError reply', async () => {
        const timed = defineLane({ name: 'timed', maxAttempts: 1, timeout: '50ms' });
        const { p, id } = await failOnce(({ signal }) => new Promise((resolve) => {
            signal.addEventListener('abort', resolve);
        }), { lane: timed });

        await expect(readLane(p, 'build_done')).resolves.toMatchObject([{
            payload: { requestJob: { id, lane: 'timed' }, error: { name: 'JobTimeoutError', code: 'JOB_TIMEOUT' } },
        }]);
    });

    test('past its maxStalls: failed at its claim, without a run: a StalledError reply', async () => {
        const stalling = defineLane({ name: 'stalling', maxStalls: 1 });
        /** @type {string[]} */
        const ran = [];
        const { p, id } = await failOnce(({ job }) => {
            ran.push(job.id);
        }, {
            lane: stalling,
            before: async (prefix, jobId) => {
                await database.query(`UPDATE ${prefix}jobs SET stalls = 2 WHERE id = ${FIRST_PARAM[database.family]}`,
                    [jobId]);
            },
        });

        expect(ran).toStrictEqual([]);
        await expect(readLane(p, 'build_done')).resolves.toMatchObject([{
            payload: { replyNumber: 1, error: { name: 'StalledError' } },
        }]);
        await expect(readJob(p, id)).resolves.toMatchObject({ status: 'failed', attempts: 0, replyCount: 1 });
    });

    test('its payload deleted: a MissingPayloadError reply at once', async () => {
        /** @type {string[]} */
        const ran = [];
        const startedAt = Date.now();
        const { p, id } = await failOnce(({ job }) => {
            ran.push(job.id);
        }, {
            before: async (prefix, jobId) => {
                await database.query(`DELETE FROM ${prefix}payloads WHERE id = ${FIRST_PARAM[database.family]}`,
                    [jobId]);
            },
        });

        expect(ran).toStrictEqual([]);
        expect(Date.now() - startedAt).toBeLessThan(3000);
        await expect(readLane(p, 'build_done')).resolves.toMatchObject([{
            payload: { error: { name: 'MissingPayloadError', code: 'MISSING_PAYLOAD' } },
        }]);
        await expect(readJob(p, id)).resolves.toMatchObject({
            status: 'failed', attempts: 1, lastError: { code: 'MISSING_PAYLOAD' },
        });
    });

    test('a reply that the database refuses: the job still fails, with its failure job; reply_not_added and error '
        + 'events', async () => {
        const refused = defineLane({ name: 'refused_done' });
        const { p, id, events } = await failOnce(() => {
            throw new FatalJobError('broken');
        }, {
            replyLane: refused,
            before: async (prefix) => {
                await database.query(`ALTER TABLE ${prefix}jobs ADD CONSTRAINT ${prefix}no_refused
                    CHECK (lane <> 'refused_done')`);
            },
        });

        await expect(readLane(p, 'refused_done')).resolves.toStrictEqual([]);
        await expect(readJob(p, id)).resolves.toMatchObject({ status: 'failed', replyCount: 0, lastReplyJobId: null });
        await expect(readLane(p, 'build_failed')).resolves.toHaveLength(1);
        expect(events.filter(event => event.type === 'reply_not_added')).toStrictEqual([{
            type: 'reply_not_added',
            jobId: id,
            lane: 'build',
            attempt: 1,
            fairGroup: null,
            schedule: null,
            replyLane: 'refused_done',
            error: expect.any(Error),
        }]);
        expect(events.filter(event => event.type === 'error')).toMatchObject([{ operation: 'reply_job' }]);
    });

    test('a job that holds an address without its row (deleted by hand): reply_not_added, the job fails', async () => {
        const { p, id, events } = await failOnce(() => {
            throw new FatalJobError('broken');
        }, {
            before: async (prefix, jobId) => {
                await database.query(`DELETE FROM ${prefix}replies WHERE id = ${FIRST_PARAM[database.family]}`,
                    [jobId]);
            },
        });

        await expect(readLane(p, 'build_done')).resolves.toStrictEqual([]);
        await expect(readJob(p, id)).resolves.toMatchObject({ status: 'failed' });
        expect(events.filter(event => event.type === 'reply_not_added')).toMatchObject([{
            jobId: id,
            replyLane: 'build_done',
            error: { message: expect.stringContaining('reply address') },
        }]);
        expect(events.filter(event => event.type === 'error')).toMatchObject([{ operation: 'reply_job' }]);
    });

    test('retried by jobs.retry(), it fails again: a second reply, replyNumber 2', async () => {
        const { sqlane, p, id, events } = await failOnce(() => {
            throw new FatalJobError('broken');
        });

        await sqlane.jobs.retry({ connection: testAdapter.pool, jobIds: [id] });
        await waitFor(() => events.filter(event => event.type === 'failed').length === 2);

        const replies = await readLane(p, 'build_done');

        expect(replies.map(reply => reply.payload.replyNumber)).toStrictEqual([1, 2]);
        expect(replies.map(reply => reply.payload.requestJob.id)).toStrictEqual([id, id]);
        await expect(readJob(p, id)).resolves.toMatchObject({ replyCount: 2, lastReplyJobId: replies[1].id });
    });

    test('a reply job runs on its lane: its handler gets the reply payload', async () => {
        const { sqlane, events } = await freshSqlane();
        /** @type {unknown[]} */
        const payloads = [];

        runnerOf(sqlane).mount([
            handle(build, () => {
                throw new FatalJobError('broken');
            }),
            handle(done, ({ payload }) => {
                payloads.push(payload);
            }),
        ]);
        await runnerOf(sqlane).start();

        const { id } = await sqlane.enqueue({
            connection: testAdapter.pool,
            lane: build,
            payload: {},
            replyTo: { lane: done },
        });

        await waitFor(() => payloads.length === 1);
        expect(payloads).toStrictEqual([{
            requestJob: { id, lane: 'build' },
            correlation: null,
            replyNumber: 1,
            outcome: 'error',
            error: { name: 'FatalJobError', message: 'broken', code: 'FATAL_JOB' },
        }]);
        await waitFor(() => events.some(event => event.type === 'completed'));
        expect(events.filter(event => event.type === 'completed')).toMatchObject([{ lane: 'build_done' }]);
    });
});

/**
 * @param {number} count
 * @returns {{ payload: { i: number }, replyTo?: { lane: typeof done, correlation: { i: number } } }[]} Jobs of
 *     enqueueMany: the even ones with an address to `done`, their correlation `{ i }`.
 */
function halfWithAddress(count) {
    return Array.from({ length: count }, (_, i) => ({
        payload: { i },
        ...(i % 2 === 0 && { replyTo: { lane: done, correlation: { i } } }),
    }));
}

/**
 * Starts the runner with the handler of `build`, enqueues one job of it with an address, and waits for its
 * `completed` event.
 * @param {import('../../src/types.js').Handler} handler
 * @param {{ maxPayloadBytes?: number, replyLane?: import('../../src/types.js').LaneDefinition,
 *     before?: (p: string) => Promise<void> }} [options] before: after the enqueue, before the start.
 * @returns {Promise<{ sqlane: Sqlane, p: string, events: SqlaneEvent[], warnings: unknown[][], id: string }>}
 */
async function completeOnce(handler, { replyLane = done, before, ...options } = {}) {
    const { sqlane, p, events, warnings } = await freshSqlane(options);
    const { id } = await sqlane.enqueue({
        connection: testAdapter.pool,
        lane: build,
        payload: { n: 1 },
        replyTo: { lane: replyLane, correlation: { orderId: 'o1' } },
    });

    await before?.(p);

    runnerOf(sqlane).mount([handle(build, handler)]);
    await runnerOf(sqlane).start();
    await waitFor(() => events.some(event => event.type === 'completed' || event.type === 'failed'));

    return { sqlane, p, events, warnings, id };
}

describe('a job that completes replies with its result, in the transaction of the completion', () => {
    test('its result, as JSON: one reply, due on the reply lane; the address counts it', async () => {
        const result = { url: 'https://cdn/é/😀', sizes: [1, 2.5, -3e-7], ok: true, none: null, nested: { a: [{}] } };
        const { p, id, events, warnings } = await completeOnce(() => result);
        const replies = await readLane(p, 'build_done');

        expect(replies).toStrictEqual([{
            id: expect.any(String),
            status: 'pending',
            maxAttempts: 3,
            replyLane: null,
            payload: {
                requestJob: { id, lane: 'build' },
                correlation: { orderId: 'o1' },
                replyNumber: 1,
                outcome: 'result',
                result,
            },
        }]);
        await expect(readJob(p, id)).resolves.toStrictEqual({
            status: 'completed', attempts: 1, lastError: null, replyCount: 1, lastReplyJobId: replies[0].id,
        });
        expect(events.map(event => event.type)).toStrictEqual(['claimed', 'completed']);
        expect(warnings).toStrictEqual([]);
    });

    test('a handler that returns nothing: result null', async () => {
        const { p } = await completeOnce(() => {});

        await expect(readLane(p, 'build_done')).resolves.toMatchObject([{
            payload: { replyNumber: 1, outcome: 'result', result: null },
        }]);
    });

    test.each([
        ['a bigint inside', () => ({ size: 1n }), 'is not JSON'],
        ['a function', () => () => 1, 'is not JSON'],
        ['larger than maxPayloadBytes', () => 'x'.repeat(2000), 'at most 1024'],
        ['a ForwardedReply of another run', () => {
            const forwarded = { nextJob: { id: 'other', created: true } };

            markForwarded(forwarded);

            return forwarded;
        }, 'a ForwardedReply of another run'],
    ])('an invalid result (%s): the job completes; its reply and its lastError are an InvalidResultError, with a '
        + 'warning; no failure job', async (_, handler, message) => {
        const { p, id, events, warnings } = await completeOnce(handler, { maxPayloadBytes: 1024 });
        const invalid = { name: 'InvalidResultError', message: expect.stringContaining(message), code: 'INVALID_RESULT' };

        await expect(readLane(p, 'build_done')).resolves.toMatchObject([{
            payload: { requestJob: { id }, replyNumber: 1, outcome: 'error', error: invalid },
        }]);
        expect((await readLane(p, 'build_done'))[0].payload).not.toHaveProperty('result');
        await expect(readJob(p, id)).resolves.toStrictEqual({
            status: 'completed', attempts: 1, lastError: invalid, replyCount: 1, lastReplyJobId: expect.any(String),
        });
        await expect(readLane(p, 'build_failed')).resolves.toStrictEqual([]);
        expect(events.map(event => event.type)).toStrictEqual(['claimed', 'completed']);
        expect(warnings).toMatchObject([[
            { err: expect.any(Error), jobId: id, lane: 'build', replyLane: 'build_done' },
            expect.stringContaining('invalid result'),
        ]]);
    });

    test.each([
        ['a valid', { ok: true }],
        ['an invalid', { size: 1n }],
    ])('its address moved in the run (reply_lane cleared by SQL), then %s result: no reply nor warning, lastError kept',
        async (_, result) => {
            const { p, id, warnings } = await completeOnce(async ({ job }) => {
                // The tables of completeOnce's instance: the last made
                const jobs = `${database.tablePrefix}${prefixCount}_jobs`;

                await database.query(`UPDATE ${jobs} SET reply_lane = NULL WHERE id = ${FIRST_PARAM[database.family]}`,
                    [job.id]);

                return result;
            });

            await expect(readLane(p, 'build_done')).resolves.toStrictEqual([]);
            await expect(readJob(p, id)).resolves.toMatchObject({
                status: 'completed', lastError: null, replyCount: 0, lastReplyJobId: null,
            });
            expect(warnings).toStrictEqual([]);
        });

    test('a reply that the database refuses: the job still completes; reply_not_added and error events, a warning',
        async () => {
            const { p, id, events, warnings } = await completeOnce(() => ({ ok: true }), {
                replyLane: defineLane({ name: 'refused_done' }),
                before: async (prefix) => {
                    await database.query(`ALTER TABLE ${prefix}jobs ADD CONSTRAINT ${prefix}no_refused
                        CHECK (lane <> 'refused_done')`);
                },
            });

            await expect(readLane(p, 'refused_done')).resolves.toStrictEqual([]);
            await expect(readJob(p, id)).resolves.toMatchObject({ status: 'completed', lastError: null, replyCount: 0 });
            expect(events.map(event => event.type)).toStrictEqual(['claimed', 'error', 'reply_not_added', 'completed']);
            expect(events.find(event => event.type === 'reply_not_added')).toStrictEqual({
                type: 'reply_not_added',
                jobId: id,
                lane: 'build',
                attempt: 1,
                fairGroup: null,
                schedule: null,
                replyLane: 'refused_done',
                error: expect.any(Error),
            });
            expect(warnings).toMatchObject([[{ operation: 'reply_job', jobId: id }, expect.any(String)]]);
        });

    test('many jobs, half with an address: one reply each, with its own result; none for the others', async () => {
        const { sqlane, p, events } = await freshSqlane();
        const items = halfWithAddress(100);

        runnerOf(sqlane).mount([handle(build, ({ payload }) => ({ doubled: payload.i * 2 }))]);
        await sqlane.enqueueMany({ connection: testAdapter.pool, lane: build, jobs: items });
        await runnerOf(sqlane).start();
        await waitFor(() => events.filter(event => event.type === 'completed').length === 100, 15_000);

        const replies = await readLane(p, 'build_done');

        expect(replies).toHaveLength(50);
        expect(replies.map(reply => reply.payload.result.doubled).toSorted((a, b) => a - b))
            .toStrictEqual(Array.from({ length: 50 }, (_, i) => i * 4));

        for (const { payload } of replies) {
            expect(payload.result.doubled).toBe(payload.correlation.i * 2);
        }
    });

    test('a reply job runs on its lane: its handler gets the result', async () => {
        const { sqlane, events } = await freshSqlane();
        /** @type {unknown[]} */
        const payloads = [];

        runnerOf(sqlane).mount([
            handle(build, () => ({ url: 'u' })),
            handle(done, ({ payload }) => {
                payloads.push(payload);
            }),
        ]);
        await runnerOf(sqlane).start();

        const { id } = await sqlane.enqueue({
            connection: testAdapter.pool,
            lane: build,
            payload: {},
            replyTo: { lane: done },
        });

        await waitFor(() => payloads.length === 1);
        expect(payloads).toStrictEqual([{
            requestJob: { id, lane: 'build' },
            correlation: null,
            replyNumber: 1,
            outcome: 'result',
            result: { url: 'u' },
        }]);
        await waitFor(() => events.filter(event => event.type === 'completed').length === 2);
        expect(events.filter(event => event.type === 'completed').map(event => event.lane).toSorted())
            .toStrictEqual(['build', 'build_done']);
    });

    test('rerun of a completed job and retry of a failed one: the next end replies again, with the next replyNumber',
        async () => {
            const { sqlane, p, events } = await freshSqlane();
            /** @type {Map<number, () => unknown>} By the payload's `n`: what its run does */
            const runs = new Map([[1, () => ({ n: 1 })], [2, () => {
                throw new FatalJobError('broken');
            }]]);

            runnerOf(sqlane).mount([handle(build, ({ payload }) => runs.get(payload.n)?.())]);

            const a = await sqlane.enqueue({
                connection: testAdapter.pool,
                lane: build,
                payload: { n: 1 },
                replyTo: { lane: done },
            });
            const b = await sqlane.enqueue({
                connection: testAdapter.pool,
                lane: build,
                payload: { n: 2 },
                replyTo: { lane: done },
            });

            await runnerOf(sqlane).start();
            await waitFor(() => events.filter(event => ['completed', 'failed'].includes(event.type)).length === 2);
            runs.set(2, () => ({ n: 2 }));
            await sqlane.jobs.rerun({ connection: testAdapter.pool, jobIds: [a.id] });
            await sqlane.jobs.retry({ connection: testAdapter.pool, jobIds: [b.id] });
            await waitFor(() => events.filter(event => event.type === 'completed').length === 3);

            const replies = await readLane(p, 'build_done');
            /**
             * @param {string} id
             * @returns {unknown[][]} The replies of the job: `[replyNumber, outcome]` each.
             */
            const of = id => replies.filter(reply => reply.payload.requestJob.id === id)
                .map(reply => [reply.payload.replyNumber, reply.payload.outcome]);

            expect(of(a.id)).toStrictEqual([[1, 'result'], [2, 'result']]);
            expect(of(b.id)).toStrictEqual([[1, 'error'], [2, 'result']]);
            await expect(readJob(p, a.id)).resolves.toMatchObject({ status: 'completed', replyCount: 2 });
            await expect(readJob(p, b.id)).resolves.toMatchObject({ status: 'completed', replyCount: 2 });
        });
});

const order = defineConcurrencyLimit({ name: 'order', max: 5 });
const limited = defineLane({
    name: 'sync',
    globalConcurrencyLimits: () => [order.key('o1')],
    timeout: '1m',
});
/** @type {import('../../src/store/store.js').FailureJobBuilder} */
const noFailureJob = {
    lane: null,
    build: () => {
        throw new Error('none');
    },
};
const failedLane = defineLane({ name: 'sync_failed' });
/** @type {import('../../src/store/store.js').FailureJobBuilder} */
const failureJob = {
    lane: 'sync_failed',
    build: failed => buildNewJob({
        lane: 'sync_failed',
        definition: failedLane,
        defaults: resolveDefaults(),
        payload: { job: failed, error: failed.error },
        options: undefined,
        maxPayloadBytes: Infinity,
    }),
};
const error = toErrorJson(new Error('broken'));

/**
 * Tables of their own, migrated, and a store whose transactions record their statements.
 * @param {string[]} [sent] The statements that the store sends in its transactions, recorded.
 * @returns {Promise<{ p: string, sqlane: Sqlane, store: import('../../src/store/store.js').Store }>}
 */
async function freshTables(sent = []) {
    prefixCount++;

    const p = `${database.tablePrefix}${prefixCount}_`;
    const sqlane = createSqlane({ adapter: testAdapter.adapter, tablePrefix: p });
    const inner = testAdapter.adapter;
    /**
     * @param {import('../../src/types.js').Executor} executor
     * @returns {import('../../src/types.js').Executor}
     */
    const recorded = executor => ({
        /** @type {import('../../src/types.js').Executor['query']} */
        query: (sql, params) => {
            sent.push(sql);

            return executor.query(sql, params);
        },
        /** @type {import('../../src/types.js').Executor['run']} */
        run: (sql, params) => {
            sent.push(sql);

            return executor.run(sql, params);
        },
    });
    const adapter = {
        ...inner,
        queue: recorded(inner.queue),
        queueTransaction: (/** @type {any} */ func) => inner.queueTransaction(executor => func(recorded(executor))),
    };

    instances.push(sqlane);
    await sqlane.schema.migrate();

    return { p, sqlane, store: createStore(/** @type {any} */ (adapter), p) };
}

/**
 * Enqueues a due job of `sync` and claims it.
 * @param {{ sqlane: Sqlane, store: import('../../src/store/store.js').Store }} tables
 * @param {Record<string, unknown>} [options] Enqueue options.
 * @returns {Promise<ClaimedJob>}
 */
async function claimedJob({ sqlane, store }, options = {}) {
    const { id } = await sqlane.enqueue({
        connection: testAdapter.pool,
        lane: limited,
        payload: {},
        runAt: new Date(Date.now() - 1000),
        ...options,
    });
    const { jobs: [job] } = await store.claim({
        candidateIds: [id],
        fullIds: [],
        lockToken: `T${Date.now()}${Math.random()}`.slice(0, 26),
        lockedBy: 'test',
        leaseMs: 60_000,
        pick: locked => locked,
    });

    return job;
}

/**
 * @param {string[]} statements
 * @returns {string[]} The first two words of each.
 */
function heads(statements) {
    return statements.map(sql => sql.trim().split(/\s+/).slice(0, 2).join(' '));
}

describe('store.failJob', () => {
    test('a lost lease: nothing written, no reply', async () => {
        const tables = await freshTables();
        const job = await claimedJob(tables, { replyTo: { lane: done } });

        expect(job.replyLane).toBe('build_done');
        await expect(tables.store.failJob({ ...job, lockToken: 'other' }, {
            error, failureJob: noFailureJob, attemptUsed: true, reply: { error },
        })).resolves.toStrictEqual({ changed: false, failureResult: null, replyResult: null });
        await expect(readLane(tables.p, 'build_done')).resolves.toStrictEqual([]);
        await expect(readJob(tables.p, job.id)).resolves.toMatchObject({ status: 'running', replyCount: 0 });
    });

    test('a replayed fail (an ack lost): one reply', async () => {
        const tables = await freshTables();
        const job = await claimedJob(tables, { replyTo: { lane: done } });
        const params = { error, failureJob, attemptUsed: true, reply: { error } };
        const first = await tables.store.failJob(job, params);

        expect(first).toMatchObject({
            changed: true,
            failureResult: { added: { lane: 'sync_failed' } },
            replyResult: { added: true, replyLane: 'build_done', replyJobId: expect.any(String) },
        });
        await expect(tables.store.failJob(job, params))
            .resolves.toStrictEqual({ changed: false, failureResult: null, replyResult: null });

        const replies = await readLane(tables.p, 'build_done');

        expect(replies).toMatchObject([{ id: /** @type {any} */ (first.replyResult).replyJobId }]);
        await expect(readJob(tables.p, job.id)).resolves.toMatchObject({ replyCount: 1 });
    });

    test('reply: null (a run that holds no address): no reply, though the job holds one', async () => {
        const tables = await freshTables();
        const job = await claimedJob(tables, { replyTo: { lane: done } });

        await expect(tables.store.failJob(job, { error, failureJob: noFailureJob, attemptUsed: true, reply: null }))
            .resolves.toStrictEqual({ changed: true, failureResult: null, replyResult: null });
        await expect(readLane(tables.p, 'build_done')).resolves.toStrictEqual([]);
    });

    test('a job without an address: the statements without addresses, none of the replies; with one: the address read and '
        + 'locked, then the reply after the failure job', async () => {
        /** @type {string[]} */
        const sent = [];
        const tables = await freshTables(sent);
        const plain = await claimedJob(tables);
        const addressed = await claimedJob(tables, { replyTo: { lane: done } });
        const params = { error, failureJob, attemptUsed: true, reply: { error } };

        sent.length = 0;
        await tables.store.failJob(plain, params);
        expect(sent.filter(sql => /replies|sqlane_reply/.test(sql))).toStrictEqual([]);

        const plainHeads = heads(sent);

        sent.length = 0;
        await tables.store.failJob(addressed, params);
        // The fail's own statements, the same; the address read second, the reply's last
        const extra = heads(sent).slice(0, 1).concat(heads(sent).slice(2, 2 + plainHeads.length - 1));

        expect(extra).toStrictEqual(plainHeads);
        expect(sent[1]).toContain(`${tables.p}replies`);
        await expect(readLane(tables.p, 'build_done')).resolves.toHaveLength(1);
    });
});

const many = defineConcurrencyLimit({ name: 'many', max: 500 });
const wide = defineLane({ name: 'wide', globalConcurrencyLimits: () => [many.key('k')], timeout: '1m' });
const refusedDone = defineLane({ name: 'refused_done' });
/** A statement of the handling of a refused reply in a completion: a delete of the payloads written */
const REFUSED_CLEANUP = { postgres: /ROLLBACK TO SAVEPOINT sqlane_reply/, mysql: /DELETE \w* ?FROM \w+payloads/ };

/**
 * Enqueues due jobs of `wide` and claims them, with one lock token.
 * @param {{ sqlane: Sqlane, store: import('../../src/store/store.js').Store }} tables
 * @param {{ payload: unknown, replyTo?: unknown }[]} items Jobs of `enqueueMany`.
 * @returns {Promise<ClaimedJob[]>} By id.
 */
async function claimedJobs({ sqlane, store }, items) {
    const runAt = new Date(Date.now() - 1000);
    const enqueued = await sqlane.enqueueMany({
        connection: testAdapter.pool,
        lane: wide,
        jobs: items.map(item => /** @type {any} */ ({ ...item, runAt })),
    });
    const { jobs } = await store.claim({
        candidateIds: enqueued.map(job => job.id),
        fullIds: [],
        lockToken: `T${Date.now()}${Math.random()}`.slice(0, 26),
        lockedBy: 'test',
        leaseMs: 60_000,
        pick: locked => locked,
    });

    return jobs.toSorted((a, b) => (a.id < b.id ? -1 : 1));
}

/**
 * @param {ClaimedJob} job
 * @returns {import('../../src/store/store.js').FinishedJob} The job with its result `{ id }` to reply, when it holds
 *     an address.
 */
function withResult(job) {
    if (job.replyLane === null) {
        return job;
    }

    return {
        ...job,
        reply: { heldLane: job.replyLane, outcome: { outcome: 'result', resultJson: JSON.stringify({ id: job.id }) } },
    };
}

const invalidResult = { name: 'InvalidResultError', message: 'The handler: its result is not JSON', code: 'INVALID_RESULT' };

/**
 * @param {ClaimedJob} job
 * @returns {import('../../src/store/store.js').FinishedJob} The job with an invalid result to reply.
 */
function withInvalidResult(job) {
    return { ...job, reply: { heldLane: String(job.replyLane), outcome: { outcome: 'error', error: invalidResult } } };
}

describe('store.completeJobs', () => {
    test('100 jobs, half with a reply: one write; one reply each, with its result; the others none', async () => {
        const tables = await freshTables();
        const jobs = await claimedJobs(tables, halfWithAddress(100));

        expect(jobs).toHaveLength(100);

        const { changed, replies } = await tables.store.completeJobs(jobs.map(withResult));
        const addressed = jobs.filter(job => job.replyLane !== null);

        expect(changed).toBe(100);
        expect([...replies.keys()].toSorted()).toStrictEqual(addressed.map(job => job.id));
        expect(new Set([...replies.values()].map(result => `${result.added} ${result.replyLane}`)))
            .toStrictEqual(new Set(['true build_done']));

        const rows = await readLane(tables.p, 'build_done');

        expect(rows).toHaveLength(50);
        expect(rows.every(row => row.payload.result.id === row.payload.requestJob.id)).toBe(true);
        await expect(readJob(tables.p, addressed[7].id)).resolves.toMatchObject({
            status: 'completed', replyCount: 1, lastReplyJobId: expect.any(String),
        });
    });

    test('a lost lease: completed by no one, no reply; a replayed completion (an ack lost): no second reply',
        async () => {
            const tables = await freshTables();
            const [owned, lost] = await claimedJobs(tables, halfWithAddress(3).filter(item => item.payload.i !== 1));
            const first = await tables.store.completeJobs([withResult(owned), withResult({ ...lost, lockToken: 'x' })]);

            expect(first).toStrictEqual({
                changed: 1,
                replies: new Map([[owned.id, { added: true, replyLane: 'build_done', replyJobId: expect.any(String) }]]),
            });
            await expect(tables.store.completeJobs([withResult(owned)]))
                .resolves.toStrictEqual({ changed: 0, replies: new Map() });
            await expect(readLane(tables.p, 'build_done')).resolves.toMatchObject([{
                payload: { requestJob: { id: owned.id }, result: { id: owned.id } },
            }]);
            await expect(readJob(tables.p, lost.id)).resolves.toMatchObject({ status: 'running', replyCount: 0 });
            await expect(readJob(tables.p, owned.id)).resolves.toMatchObject({ status: 'completed', replyCount: 1 });
        });

    test('an invalid result: the lastError of the job that it completed, none for a lost lease', async () => {
        const tables = await freshTables();
        const [owned, lost] = await claimedJobs(tables, halfWithAddress(3).filter(item => item.payload.i !== 1));
        const { changed, replies } = await tables.store.completeJobs([
            withInvalidResult(owned),
            withInvalidResult({ ...lost, lockToken: 'x' }),
        ]);

        expect(changed).toBe(1);
        expect([...replies.keys()]).toStrictEqual([owned.id]);
        await expect(readJob(tables.p, owned.id)).resolves.toMatchObject({
            status: 'completed', lastError: invalidResult, replyCount: 1,
        });
        await expect(readJob(tables.p, lost.id)).resolves.toMatchObject({ status: 'running', lastError: null });
        await expect(readLane(tables.p, 'build_done')).resolves.toMatchObject([{
            payload: { outcome: 'error', error: invalidResult },
        }]);
    });

    test('one reply refused in a batch: every job completes, the other replies are added', async () => {
        /** @type {string[]} */
        const sent = [];
        const tables = await freshTables(sent);
        const jobs = await claimedJobs(tables, [
            { payload: { i: 0 }, replyTo: { lane: done } },
            { payload: { i: 1 }, replyTo: { lane: refusedDone } },
            { payload: { i: 2 }, replyTo: { lane: done } },
        ]);
        const refused = jobs.find(job => job.replyLane === 'refused_done');

        await database.query(`ALTER TABLE ${tables.p}jobs ADD CONSTRAINT ${tables.p}no_refused
            CHECK (lane <> 'refused_done')`);
        sent.length = 0;

        const { changed, replies } = await tables.store.completeJobs(jobs.map(withResult));

        expect(changed).toBe(3);
        expect(replies.get(String(refused?.id))).toStrictEqual({
            added: false, replyLane: 'refused_done', error: expect.any(Error),
        });
        expect([...replies.values()].filter(result => result.added)).toHaveLength(2);
        await expect(readLane(tables.p, 'build_done')).resolves.toHaveLength(2);
        await expect(readLane(tables.p, 'refused_done')).resolves.toStrictEqual([]);

        /** @type {{ status: string, replyCount: number | null }[]} */
        const ends = [];

        // One after the other: one client of pg runs one query at a time
        for (const job of jobs) {
            // oxlint-disable-next-line no-await-in-loop -- one connection
            const { status, replyCount } = await readJob(tables.p, job.id);

            ends.push({ status, replyCount });
        }

        expect(ends).toStrictEqual(jobs.map(job => ({
            status: 'completed', replyCount: Number(job.replyLane === 'build_done'),
        })));
        // PostgreSQL: rolled back, then again with a savepoint per reply; MySQL, MariaDB: the refused chunk deleted
        expect(sent.some(sql => REFUSED_CLEANUP[database.family].test(sql))).toBe(true);
    });

    test('jobs without a reply: the statements without addresses; with one: the address locked first, the completion, then the '
        + 'reply last', async () => {
        /** @type {string[]} */
        const sent = [];
        const tables = await freshTables(sent);
        const plain = await claimedJob(tables);
        const addressedNoReply = await claimedJob(tables, { replyTo: { lane: done } });
        const addressed = await claimedJob(tables, { replyTo: { lane: done } });

        sent.length = 0;
        await tables.store.completeJobs([plain]);
        expect(sent.filter(sql => /replies|sqlane_reply/.test(sql))).toStrictEqual([]);

        const plainHeads = heads(sent);

        sent.length = 0;
        // A run that does not reply (it forwarded): the same statements
        await tables.store.completeJobs([addressedNoReply]);
        expect(heads(sent)).toStrictEqual(plainHeads);

        sent.length = 0;
        await tables.store.completeJobs([withResult(addressed)]);
        expect(sent[0]).toContain(`${tables.p}replies`);
        expect(heads(sent).slice(1, 1 + plainHeads.length)).toStrictEqual(plainHeads);
        expect(sent.slice(1 + plainHeads.length).join('\n')).toContain(`${tables.p}payloads`);
        await expect(readLane(tables.p, 'build_done')).resolves.toHaveLength(1);
        await expect(readJob(tables.p, addressedNoReply.id)).resolves.toMatchObject({
            status: 'completed', replyCount: 0,
        });
    });
});
