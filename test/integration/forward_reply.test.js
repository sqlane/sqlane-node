// forwardReply(): a pipeline step enqueues the next one and moves its reply address to it, in a transaction of its own;
// the runner waits for the forward before it writes the run's end. Through a runner, on every dialect.
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { createSqlane, defineLane, FatalJobError, InvalidParamsError, LeaseLostError } from '../../src/index.js';
import { JobTimeoutError } from '../../src/errors.js';
import { forwardDedupeKey } from '../../src/forward_reply.js';
import { createTestAdapter } from './helpers/test_adapter.js';
import { connectTestDatabase } from '../support/test_database.js';
import { handle, runnerOf } from '../support/runners.js';

/** @typedef {import('../../src/types.js').Sqlane<any>} Sqlane */
/** @typedef {import('../../src/types.js').SqlaneEvent} SqlaneEvent */
/** @typedef {import('../../src/types.js').Handler} Handler */

/** Fast timers: the tests wait milliseconds, not minutes */
const TIMINGS = { leaseMs: 5000, renewIntervalMs: 500, recoveryIntervalMs: 500 };
const fixedBackoff = /** @type {const} */ ({ type: 'fixed', delay: 10, jitter: 0 });

/** @type {Record<'mysql' | 'postgres', (p: string) => string>} */
const READ_LANE_SQL = {
    mysql: p => `
        SELECT j.id, j.status, j.attempts, j.reply_lane, CAST(pl.payload AS CHAR) AS payload
          FROM ${p}jobs j JOIN ${p}payloads pl ON pl.id = j.id WHERE j.lane = ? ORDER BY j.id`,
    postgres: p => `
        SELECT j.id, j.status, j.attempts, j.reply_lane, pl.payload::text AS payload
          FROM ${p}jobs j JOIN ${p}payloads pl ON pl.id = j.id WHERE j.lane = $1 ORDER BY j.id`,
};

/** @type {Record<'mysql' | 'postgres', (p: string) => string>} */
const READ_ADDRESS_SQL = {
    mysql: p => `
        SELECT j.status, j.reply_lane, CAST(j.last_error AS CHAR) AS last_error, r.reply_lane AS address_lane,
               CAST(r.correlation AS CHAR) AS correlation, r.request_job_id, r.request_lane, r.reply_count,
               r.max_attempts, r.forwarded_to_job_id, r.last_reply_job_id, r.created_at = j.created_at AS same_time
          FROM ${p}jobs j LEFT JOIN ${p}replies r ON r.id = j.id WHERE j.id = ?`,
    postgres: p => `
        SELECT j.status, j.reply_lane, j.last_error::text AS last_error, r.reply_lane AS address_lane,
               r.correlation::text AS correlation, r.request_job_id, r.request_lane, r.reply_count, r.max_attempts,
               r.forwarded_to_job_id, r.last_reply_job_id, r.created_at = j.created_at AS same_time
          FROM ${p}jobs j LEFT JOIN ${p}replies r ON r.id = j.id WHERE j.id = $1`,
};

/** A log function that drops its message */
const ignore = () => {};

/** The first and second parameters of a statement */
const PARAMS = { mysql: ['?', '?'], postgres: ['$1', '$2'] };

const done = defineLane({ name: 'fwd_done', maxAttempts: 5 });
const first = defineLane({ name: 'fwd_first', maxAttempts: 3, backoff: fixedBackoff });
const second = defineLane({ name: 'fwd_second', maxAttempts: 2, backoff: fixedBackoff });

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
 * A sqlane instance on tables of its own, migrated.
 * @param {Record<string, number>} [timings]
 * @returns {Promise<{ sqlane: Sqlane, p: string, events: SqlaneEvent[], warnings: unknown[][] }>}
 */
async function freshSqlane(timings = {}) {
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
        timings: { ...TIMINGS, ...timings },
    }));

    instances.push(sqlane);
    runnerOf(sqlane);
    await sqlane.schema.migrate();

    return { sqlane, p, events, warnings };
}

/**
 * Enqueues a job of `first` with an address on `done`, then starts the runner with the handlers.
 * @param {Sqlane} sqlane
 * @param {Record<string, Handler>} handlers By lane name.
 * @param {{ before?: (id: string) => Promise<void>, replyTo?: boolean }} [options] before: after the enqueue, before
 *     the start. replyTo: false: the job has no address.
 * @returns {Promise<string>} The id of the job.
 */
async function startPipeline(sqlane, handlers, { before, replyTo = true } = {}) {
    const { id } = await sqlane.enqueue({
        connection: testAdapter.pool,
        lane: first,
        payload: { n: 1 },
        ...(replyTo ? { replyTo: { lane: done, correlation: { orderId: 'o1' } } } : {}),
    });

    await before?.(id);
    runnerOf(sqlane).mount(Object.entries(handlers).map(([name, handler]) => handle(
        /** @type {Record<string, import('../../src/types.js').LaneDefinition>} */ ({
            fwd_first: first, fwd_second: second, fwd_done: done,
        })[name],
        handler,
    )));
    await runnerOf(sqlane).start();

    return id;
}

/**
 * @param {string} p
 * @param {string} lane
 * @returns {Promise<{ id: string, status: string, attempts: number, replyLane: unknown, payload: any }[]>}
 */
async function readLane(p, lane) {
    return (await database.query(READ_LANE_SQL[database.family](p), [lane])).map(row => ({
        id: String(row.id),
        status: String(row.status),
        attempts: Number(row.attempts),
        replyLane: row.reply_lane,
        payload: JSON.parse(String(row.payload)),
    }));
}

/**
 * @param {string} p
 * @param {string} id
 * @returns {Promise<Record<string, unknown>>} The job's status, `reply_lane`, `last_error`, and its address row (null
 *     columns without one).
 */
async function readAddress(p, id) {
    const [row] = await database.query(READ_ADDRESS_SQL[database.family](p), [id]);

    return {
        status: row.status,
        replyLane: row.reply_lane,
        lastError: row.last_error === null ? null : JSON.parse(String(row.last_error)),
        addressLane: row.address_lane,
        correlation: row.correlation === null ? null : JSON.parse(String(row.correlation)),
        requestJobId: row.request_job_id,
        requestLane: row.request_lane,
        replyCount: row.reply_count === null ? null : Number(row.reply_count),
        maxAttempts: row.max_attempts === null ? null : Number(row.max_attempts),
        forwardedToJobId: row.forwarded_to_job_id,
        lastReplyJobId: row.last_reply_job_id,
        sameTime: row.same_time === null ? null : Boolean(Number(row.same_time)),
    };
}

/**
 * @param {string} sql With `{1}` and `{2}` for the parameters.
 * @param {unknown[]} params
 * @returns {Promise<any[]>}
 */
function query(sql, params) {
    const [one, two] = PARAMS[database.family];

    return database.query(sql.replace('{1}', one).replace('{2}', two), params);
}

/**
 * A handler that runs `firstRun` at the first attempt, `later` at the next ones.
 * @param {Handler} firstRun
 * @param {Handler} [later] Default: returns null.
 * @returns {Handler}
 */
function byAttempt(firstRun, later = () => null) {
    return context => (context.job.attempt === 1 ? firstRun(context) : later(context));
}

/**
 * @param {Sqlane} sqlane
 * @param {string} id
 * @returns {Promise<string>} The id of the next job of a forward of the job: its derived dedupe key.
 */
async function nextJobIdOf(sqlane, id) {
    const record = await sqlane.jobs.get({ jobId: id });

    return `fwd_second:${forwardDedupeKey(id, record?.enqueuedAt.getTime() ?? 0)}`;
}

/**
 * Changes the job's lock token by SQL.
 * @param {string} p
 * @param {string} id
 * @param {string} token
 * @returns {Promise<string>} The token before.
 */
async function swapLockToken(p, id, token) {
    const [{ lock_token: before }] = await query(`SELECT lock_token FROM ${p}jobs WHERE id = {1}`, [id]);

    await query(`UPDATE ${p}jobs SET lock_token = {1} WHERE id = {2}`, [token, id]);

    return String(before);
}

/**
 * Locks the job's row in a transaction of another connection, held until its ROLLBACK.
 * @param {import('../support/test_database.js').TestDatabaseConnection} other
 * @param {string} p
 * @param {string} id
 */
async function holdRow(other, p, id) {
    await other.query(database.family === 'postgres' ? 'BEGIN' : 'START TRANSACTION');
    await other.query(`SELECT id FROM ${p}jobs WHERE id = ${PARAMS[database.family][0]} FOR UPDATE`, [id]);
}

/**
 * @param {string} p
 * @param {string} id
 * @returns {Promise<string>} The job's `locked_until`, as text.
 */
async function leaseOf(p, id) {
    const [row] = await query(`SELECT locked_until FROM ${p}jobs WHERE id = {1}`, [id]);

    return String(row.locked_until);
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
 * @param {SqlaneEvent[]} events
 * @param {string} type
 * @param {string} [jobId]
 * @returns {boolean}
 */
const hasEvent = (events, type, jobId) => events.some(event => event.type === type
    && (jobId === undefined || ('jobId' in event && event.jobId === jobId)));

/**
 * @param {SqlaneEvent[]} events
 * @param {string} operation
 * @returns {SqlaneEvent[]} The `error` events of the operation.
 */
const errorsOf = (events, operation) => events.filter(event => event.type === 'error' && event.operation === operation);

describe('a pipeline', () => {
    test('two steps: the last one replies once, with the requestJob of the first and the replyNumber continued; '
        + 'the first completes without a reply; jobs.list({ filter: { replyLane } }) sees both; '
        + 'forwardedToJobId', async () => {
        const { sqlane, p, events, warnings } = await freshSqlane();
        /** @type {unknown[]} */
        const forwarded = [];
        const id = await startPipeline(sqlane, {
            fwd_first: async ({ forwardReply }) => {
                const result = await forwardReply({ lane: second, payload: { rows: 2 }, maxAttempts: 4 });

                forwarded.push(result);

                return result;
            },
            fwd_second: ({ payload }) => ({ imported: payload.rows }),
        }, {
            // Two replies already added (earlier ends of the request): the numbers go on
            before: async (jobId) => {
                await query(`UPDATE ${p}replies SET reply_count = 2 WHERE id = {1}`, [jobId]);
            },
        });

        await waitFor(async () => (await readLane(p, 'fwd_done')).length > 0);
        await waitFor(() => events.filter(event => event.type === 'completed').length === 2);

        const [next] = await readLane(p, 'fwd_second');
        const replies = await readLane(p, 'fwd_done');

        await expect(nextJobIdOf(sqlane, id)).resolves.toBe(next.id);
        expect(forwarded).toStrictEqual([{ nextJob: { id: next.id, created: true } }]);
        expect(replies).toStrictEqual([{
            id: expect.any(String),
            status: 'pending',
            attempts: 0,
            replyLane: null,
            payload: {
                requestJob: { id, lane: 'fwd_first' },
                correlation: { orderId: 'o1' },
                replyNumber: 3,
                outcome: 'result',
                result: { imported: 2 },
            },
        }]);
        await expect(readAddress(p, id)).resolves.toMatchObject({
            status: 'completed',
            replyLane: null,
            lastError: null,
            addressLane: 'fwd_done',
            replyCount: 2,
            forwardedToJobId: next.id,
            lastReplyJobId: null,
        });
        await expect(readAddress(p, next.id)).resolves.toMatchObject({
            status: 'completed',
            // A completed job keeps it: only a forward clears it
            replyLane: 'fwd_done',
            addressLane: 'fwd_done',
            correlation: { orderId: 'o1' },
            requestJobId: id,
            requestLane: 'fwd_first',
            replyCount: 3,
            maxAttempts: 5,
            forwardedToJobId: null,
            lastReplyJobId: replies[0].id,
            sameTime: true,
        });
        expect(hasEvent(events, 'reply_not_added')).toBe(false);
        expect(warnings).toStrictEqual([]);

        const { jobs } = await sqlane.jobs.list({ filter: { replyLane: done } });

        expect(jobs.map(job => job.id).toSorted()).toStrictEqual([id, next.id].toSorted());
        await expect(sqlane.jobs.get({ jobId: id })).resolves.toMatchObject({
            replyTo: {
                type: 'lane',
                lane: 'fwd_done',
                correlation: { orderId: 'o1' },
                requestJob: { id, lane: 'fwd_first' },
                forwardedToJobId: next.id,
                lastReplyJobId: null,
            },
        });
        await expect(sqlane.jobs.get({ jobId: next.id })).resolves.toMatchObject({
            maxAttempts: 4,
            replyTo: { requestJob: { id, lane: 'fwd_first' }, forwardedToJobId: null, lastReplyJobId: replies[0].id },
        });
    });

    test('a retry after a committed forward: created: false, the same next job, no second pipeline; a rerun of the '
        + 'job: created: false again', async () => {
        const { sqlane, p, events } = await freshSqlane();
        /** @type {{ attempt: number, result: any }[]} */
        const forwarded = [];
        const id = await startPipeline(sqlane, {
            fwd_first: byAttempt(async ({ job, forwardReply }) => {
                forwarded.push({
                    attempt: job.attempt,
                    result: await forwardReply({ lane: second, payload: { rows: 1 } }),
                });

                throw new Error('after the forward');
            }, async ({ job, forwardReply }) => {
                const result = await forwardReply({ lane: second, payload: { rows: 1 } });

                forwarded.push({ attempt: job.attempt, result });

                return result;
            }),
        });

        await waitFor(() => hasEvent(events, 'completed', id));

        const [next] = await readLane(p, 'fwd_second');

        expect(forwarded).toStrictEqual([
            { attempt: 1, result: { nextJob: { id: next.id, created: true } } },
            { attempt: 2, result: { nextJob: { id: next.id, created: false } } },
        ]);
        await expect(readLane(p, 'fwd_second')).resolves.toHaveLength(1);
        await expect(readLane(p, 'fwd_done')).resolves.toStrictEqual([]);
        await expect(readAddress(p, next.id)).resolves.toMatchObject({ replyLane: 'fwd_done', requestJobId: id });

        await sqlane.jobs.rerun({ connection: testAdapter.pool, jobIds: [id] });
        await waitFor(() => forwarded.length === 3);
        expect(forwarded[2]).toStrictEqual({ attempt: 1, result: { nextJob: { id: next.id, created: false } } });
        await waitFor(() => events.filter(event => event.type === 'completed').length === 2);
        await expect(readLane(p, 'fwd_second')).resolves.toHaveLength(1);
        await expect(readLane(p, 'fwd_done')).resolves.toStrictEqual([]);
    });

    test('a job without an address: a plain enqueue with the derived dedupe key (47 characters)', async () => {
        const { sqlane, p, events } = await freshSqlane();
        /** @type {unknown[]} */
        const forwarded = [];
        const id = await startPipeline(sqlane, {
            fwd_first: async ({ forwardReply }) => {
                forwarded.push(await forwardReply({ lane: second, payload: { rows: 1 } }));

                return 'any value';
            },
        }, { replyTo: false });

        await waitFor(() => hasEvent(events, 'completed', id));

        const [next] = await readLane(p, 'fwd_second');
        const key = next.id.slice('fwd_second:'.length);

        expect(key).toHaveLength(47);
        expect(key.startsWith('fwd:')).toBe(true);
        expect(forwarded).toStrictEqual([{ nextJob: { id: next.id, created: true } }]);
        await expect(readAddress(p, next.id)).resolves.toMatchObject({ replyLane: null, addressLane: null });
        await expect(readAddress(p, id)).resolves.toMatchObject({ status: 'completed', addressLane: null });
    });

    test('its address row deleted by SQL: the next job without an address, reply_lane cleared, reply_not_added; '
        + 'the job completes without an InvalidResultError', async () => {
        const { sqlane, p, events, warnings } = await freshSqlane();
        const id = await startPipeline(sqlane, {
            fwd_first: ({ forwardReply }) => forwardReply({ lane: second, payload: { rows: 1 } }),
        }, {
            before: async (jobId) => {
                await query(`DELETE FROM ${p}replies WHERE id = {1}`, [jobId]);
            },
        });

        await waitFor(() => hasEvent(events, 'completed', id));

        const [next] = await readLane(p, 'fwd_second');

        await expect(readAddress(p, next.id)).resolves.toMatchObject({ replyLane: null, addressLane: null });
        await expect(readAddress(p, id)).resolves.toMatchObject({
            status: 'completed', replyLane: null, lastError: null,
        });
        expect(events.filter(event => event.type === 'reply_not_added')).toStrictEqual([{
            type: 'reply_not_added',
            jobId: id,
            lane: 'fwd_first',
            attempt: 1,
            fairGroup: null,
            schedule: null,
            replyLane: 'fwd_done',
            error: expect.objectContaining({ message: expect.stringContaining('is missing') }),
        }]);
        expect(events.filter(event => event.type === 'error')).toMatchObject([{ operation: 'reply_job' }]);
        expect(warnings.map(([, message]) => message)).toStrictEqual(['sqlane: the reply job was not added']);
        await expect(readLane(p, 'fwd_done')).resolves.toStrictEqual([]);
    });
});

describe('the errors of forwardReply()', () => {
    test('a second call: InvalidParamsError, pending or resolved; the next lane is the reply lane: '
        + 'InvalidParamsError', async () => {
        const { sqlane, events } = await freshSqlane();
        /** @type {unknown[]} */
        const errors = [];
        const id = await startPipeline(sqlane, {
            fwd_first: async ({ forwardReply }) => {
                try {
                    await forwardReply({ lane: done, payload: {} });
                } catch (error) {
                    errors.push(error);
                }

                const call = forwardReply({ lane: second, payload: {} });
                const again = () => {
                    try {
                        forwardReply({ lane: second, payload: {} });
                    } catch (error) {
                        errors.push(error);
                    }
                };

                // Pending, then resolved
                again();
                await call;
                again();

                return call;
            },
        });

        await waitFor(() => hasEvent(events, 'completed', id));
        expect(errors).toHaveLength(3);
        expect(errors.every(error => error instanceof InvalidParamsError)).toBe(true);
        expect(errors[0]).toHaveProperty('message', expect.stringContaining('is the reply lane of this job'));
        expect(errors[1]).toHaveProperty('message', expect.stringContaining('pending or has resolved'));
    });

    test('a second call that is not awaited throws at once: the attempt fails, no unhandledRejection', async () => {
        const unhandled = vi.fn();

        process.on('unhandledRejection', unhandled);

        try {
            const { sqlane, p, events } = await freshSqlane();
            const id = await startPipeline(sqlane, {
                fwd_first: byAttempt(({ forwardReply }) => {
                    forwardReply({ lane: second, payload: {} });
                    forwardReply({ lane: second, payload: {} });
                }),
            });

            await waitFor(() => hasEvent(events, 'completed', id));
            expect(events.find(event => event.type === 'retried')).toMatchObject({
                jobId: id, error: expect.any(InvalidParamsError),
            });
            // The first call committed: the second attempt holds no address, so it does not reply
            await expect(readLane(p, 'fwd_second')).resolves.toHaveLength(1);
            await expect(readLane(p, 'fwd_done')).resolves.toStrictEqual([]);
            expect(unhandled).not.toHaveBeenCalled();
        } finally {
            process.off('unhandledRejection', unhandled);
        }
    });

    test('a forward that rejects (its lease changed by SQL), not awaited: the attempt is retried, no reply, no '
        + 'unhandledRejection', async () => {
        const unhandled = vi.fn();

        process.on('unhandledRejection', unhandled);

        try {
            const { sqlane, p, events } = await freshSqlane({ renewIntervalMs: 60_000 });
            const id = await startPipeline(sqlane, {
                fwd_first: byAttempt(async ({ job, forwardReply }) => {
                    const token = await swapLockToken(p, job.id, 'other');

                    forwardReply({ lane: second, payload: {} });
                    await sleep(300);
                    // The lease back, so that the attempt's end is written
                    await swapLockToken(p, job.id, token);

                    return { ok: 1 };
                }, () => ({ ok: 2 })),
            });

            await waitFor(() => hasEvent(events, 'completed', id));
            expect(events.find(event => event.type === 'retried')).toMatchObject({
                jobId: id, error: expect.any(LeaseLostError),
            });
            await expect(readLane(p, 'fwd_second')).resolves.toStrictEqual([]);
            // One reply only: of the second attempt
            await expect(readLane(p, 'fwd_done')).resolves.toMatchObject([
                { payload: { replyNumber: 1, outcome: 'result', result: { ok: 2 } } },
            ]);
            expect(unhandled).not.toHaveBeenCalled();
        } finally {
            process.off('unhandledRejection', unhandled);
        }
    });

    test('its lease lost (lock token changed by SQL): LeaseLostError, no next job; caught by the handler, it still '
        + 'fails the attempt', async () => {
        const { sqlane, p, events } = await freshSqlane({ renewIntervalMs: 60_000 });
        /** @type {unknown[]} */
        const errors = [];
        const id = await startPipeline(sqlane, {
            fwd_first: byAttempt(async ({ job, forwardReply }) => {
                const token = await swapLockToken(p, job.id, 'other');

                try {
                    await forwardReply({ lane: second, payload: {} });
                } catch (error) {
                    errors.push(error);
                }

                await swapLockToken(p, job.id, token);

                return 'done';
            }, () => 'done'),
        });

        await waitFor(() => hasEvent(events, 'completed', id));
        expect(errors).toStrictEqual([expect.any(LeaseLostError)]);
        expect(events.find(event => event.type === 'retried')).toMatchObject({ jobId: id, error: errors[0] });
        await expect(readLane(p, 'fwd_second')).resolves.toStrictEqual([]);
        await expect(readAddress(p, id)).resolves.toMatchObject({ replyLane: 'fwd_done', forwardedToJobId: null });
    });

    test('an aborted signal: rejects with signal.reason, writes nothing', async () => {
        const timed = defineLane({ name: 'fwd_timed', maxAttempts: 1, timeout: '100ms' });
        const { sqlane, p, events } = await freshSqlane();
        /** @type {unknown[]} */
        const errors = [];
        const { id } = await sqlane.enqueue({
            connection: testAdapter.pool,
            lane: timed,
            payload: {},
            replyTo: { lane: done },
        });

        runnerOf(sqlane).mount([handle(timed, async ({ signal, forwardReply }) => {
            await new Promise((resolve) => {
                signal.addEventListener('abort', resolve);
            });

            try {
                await forwardReply({ lane: second, payload: {} });
            } catch (error) {
                errors.push(error);
            }
        })]);
        await runnerOf(sqlane).start();
        await waitFor(() => hasEvent(events, 'failed', id));
        expect(errors).toStrictEqual([expect.any(JobTimeoutError)]);
        await expect(readLane(p, 'fwd_second')).resolves.toStrictEqual([]);
        // The job still held its address: its timeout replies
        await expect(readLane(p, 'fwd_done')).resolves.toMatchObject([{ payload: { error: { name: 'JobTimeoutError' } } }]);
    });
});

describe('the end of a run waits for its forward', () => {
    test('the handler throws while a forward is pending: the end is written after it settles; no reply from the '
        + 'forwarding job', async () => {
        const { sqlane, p, events } = await freshSqlane();
        const id = await startPipeline(sqlane, {
            fwd_first: ({ forwardReply }) => {
                forwardReply({ lane: second, payload: {} });

                throw new FatalJobError('after the call');
            },
        });

        await waitFor(() => hasEvent(events, 'failed', id));

        const [next] = await readLane(p, 'fwd_second');

        // Written after the forward: else the forward would have found its lock token cleared
        expect(next).toBeDefined();
        await expect(readAddress(p, next.id)).resolves.toMatchObject({ replyLane: 'fwd_done', requestJobId: id });
        await expect(readAddress(p, id)).resolves.toMatchObject({
            status: 'failed', replyLane: null, replyCount: 0, forwardedToJobId: next.id,
        });
        await expect(readLane(p, 'fwd_done')).resolves.toStrictEqual([]);
    });

    test('a forward held by a row lock past maxFinalizingMs: a write_result error event, and the job is left to the '
        + 'stall recovery', async () => {
        const { sqlane, p, events } = await freshSqlane({ maxFinalizingMs: 300, leaseMs: 60_000 });
        const other = await connectTestDatabase();

        try {
            const id = await startPipeline(sqlane, {
                fwd_first: async ({ job, forwardReply }) => {
                    // Another transaction holds the job's row: the forward waits on it
                    await holdRow(other, p, job.id);

                    // Not awaited: the handler ends while the forward waits
                    forwardReply({ lane: second, payload: {} });

                    return null;
                },
            });

            await waitFor(() => errorsOf(events, 'write_result').length > 0);
            expect(errorsOf(events, 'write_result')).toMatchObject([
                { error: { message: expect.stringContaining('did not settle within 300 ms') } },
            ]);
            expect(hasEvent(events, 'completed', id)).toBe(false);
            await expect(readAddress(p, id)).resolves.toMatchObject({ status: 'running', replyLane: 'fwd_done' });
            await other.query('ROLLBACK');
            // The forward goes on, and commits: a later run finds its next job
            await waitFor(async () => (await readLane(p, 'fwd_second')).length > 0);

            const lease = await leaseOf(p, id);

            // No more renewals (every 500 ms): the lease ends, and the stall recovery takes the job
            await sleep(1200);
            await expect(leaseOf(p, id)).resolves.toBe(lease);
            await expect(readAddress(p, id)).resolves.toMatchObject({ status: 'running', replyLane: null });
            expect(hasEvent(events, 'completed', id)).toBe(false);
        } finally {
            await other.query('ROLLBACK');
            await other.close();
        }
    });
});
