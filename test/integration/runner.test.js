import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import {
    createSqlane,
    defineConcurrencyLimit,
    defineLane,
    defineRateLimit,
    DrainTimeoutError,
    FatalJobError,
    JobTimeoutError,
    RateLimitedError,
    RetryJobError,
    ShutdownError,
} from '../../src/index.js';
import { createStore } from '../../src/store/store.js';
import { createTestAdapter } from './helpers/test_adapter.js';
import { connectTestDatabase } from '../support/test_database.js';
import { handle, testLane, runnerOf } from '../support/runners.js';

/** @typedef {import('../../src/types.js').Sqlane<any>} Sqlane */
/** @typedef {import('../../src/types.js').SqlaneEvent} SqlaneEvent */

/** Fast timers: the tests wait milliseconds, not minutes */
const TIMINGS = { leaseMs: 5000, renewIntervalMs: 500, recoveryIntervalMs: 500 };
const fixedBackoff = /** @type {const} */ ({ type: 'fixed', delay: 10, jitter: 0 });
/** @type {Record<'mysql' | 'postgres', (p: string) => string>} */
const DELETE_PAYLOAD_SQL = {
    mysql: p => `DELETE FROM ${p}payloads WHERE id = ?`,
    postgres: p => `DELETE FROM ${p}payloads WHERE id = $1`,
};
/** @type {Record<'mysql' | 'postgres', (p: string) => string>} */
const READ_LAST_ERROR_SQL = {
    mysql: p => `SELECT CAST(last_error AS CHAR) AS last_error FROM ${p}jobs WHERE id = ?`,
    postgres: p => `SELECT last_error::text AS last_error FROM ${p}jobs WHERE id = $1`,
};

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
 * @param {Partial<import('../../src/types.js').SqlaneOptions<any>> & { localMaxConcurrency?: number }} [options]
 * @returns {Promise<{ sqlane: Sqlane, p: string, events: SqlaneEvent[] }>}
 */
async function freshSqlane(options = {}) {
    prefixCount++;

    const p = `${database.tablePrefix}${prefixCount}_`;
    /** @type {SqlaneEvent[]} */
    const events = [];
    const { localMaxConcurrency, ...rest } = options;
    const sqlane = createSqlane(/** @type {any} */ ({
        adapter: testAdapter.adapter,
        tablePrefix: p,
        pollInterval: '100ms',
        onEvent: (/** @type {SqlaneEvent} */ event) => events.push(event),
        timings: TIMINGS,
        ...rest,
    }));

    instances.push(sqlane);
    runnerOf(sqlane, { localMaxConcurrency });
    await sqlane.schema.migrate();

    return { sqlane, p, events };
}

/**
 * @param {string} p
 * @returns {Promise<{ id: string, lane: string, status: string, attempts: number }[]>}
 */
async function readJobs(p) {
    return (await database.query(`SELECT id, lane, status, attempts FROM ${p}jobs ORDER BY created_at, id`))
        .map(row => ({
            id: String(row.id),
            lane: String(row.lane),
            status: String(row.status),
            attempts: Number(row.attempts),
        }));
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
 * A handler that throws on its first calls, then succeeds.
 * @param {number} failures
 * @param {(call: number) => unknown} makeError
 * @returns {{ handler: import('../../src/types.js').Handler, calls: () => number }}
 */
function failingFirst(failures, makeError) {
    let calls = 0;

    return {
        handler: () => {
            calls++;

            if (calls <= failures) {
                throw makeError(calls);
            }
        },
        calls: () => calls,
    };
}

/**
 * A handler whose first call ignores its signal for a while, then keeps the signal reason.
 * @param {number} ms
 * @returns {{ handler: import('../../src/types.js').Handler, reasons: unknown[] }}
 */
function slowFirst(ms) {
    /** @type {unknown[]} */
    const reasons = [];
    let calls = 0;

    return {
        handler: async ({ signal }) => {
            calls++;

            if (calls === 1) {
                await sleep(ms);
                reasons.push(signal.reason);
            }
        },
        reasons,
    };
}

/**
 * Counts the handlers that run at the same time.
 * @returns {{ enter: () => void, leave: () => void, max: () => number }}
 */
function concurrencyMeter() {
    let current = 0;
    let max = 0;

    return {
        enter: () => {
            current++;
            max = Math.max(max, current);
        },
        leave: () => {
            current--;
        },
        max: () => max,
    };
}

describe('start()', () => {
    test('runs a job: the handler gets the payload and the job; the job completes', async () => {
        const { sqlane, p, events } = await freshSqlane();
        /** @type {import('../../src/types.js').HandlerContext[]} */
        const contexts = [];

        runnerOf(sqlane).mount([handle('build_report', (context) => {
            contexts.push(context);
        })]);
        await runnerOf(sqlane).start();

        const { id } = await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('build_report'), payload: { reportId: 'r1' } });

        // The event comes after the write commits: wait for the event, not for the row
        await waitFor(() => events.some(event => event.type === 'completed'));
        await expect(readJobs(p)).resolves.toMatchObject([{ status: 'completed' }]);
        expect(contexts).toMatchObject([{
            payload: { reportId: 'r1' },
            job: { id, lane: 'build_report', attempt: 1, maxAttempts: 3, globalConcurrencyLimits: [] },
        }]);
        expect(contexts[0].signal.aborted).toBe(false);
        expect(events.map(event => event.type)).toStrictEqual(['claimed', 'completed']);
    });

    test('a job enqueued in this process starts at once, not at the next poll', async () => {
        const { sqlane, p } = await freshSqlane({ pollInterval: '10s' });

        runnerOf(sqlane).mount([handle('ping', () => {})]);
        await runnerOf(sqlane).start();
        // The first turn has probed nothing; the next poll is 10 s away
        await sleep(100);

        const connection = await testAdapter.connect();
        const startedAt = Date.now();

        try {
            await connection.begin();
            await sqlane.enqueue({ connection: connection.raw, lane: testLane('ping'), payload: {} });
            await sleep(30);
            await connection.commit();
        } finally {
            connection.release();
        }

        await waitFor(async () => (await readJobs(p))[0]?.status === 'completed', 3000);
        expect(Date.now() - startedAt).toBeLessThan(2000);
    });

    test('a job enqueued soon after another one starts at once too', async () => {
        const { sqlane, events } = await freshSqlane({ pollInterval: '10s' });
        /** @type {Map<string, number>} */
        const startedAt = new Map();

        runnerOf(sqlane).mount([handle('ping', ({ job }) => {
            startedAt.set(job.id, Date.now());
        })]);
        await runnerOf(sqlane).start();
        await sleep(100);
        await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('ping'), payload: {} });
        await waitFor(() => events.some(event => event.type === 'completed'));
        // The re-probes of the first enqueue are at 500 ms, then 1 s from it: the second one must not wait for them
        await sleep(250);

        const enqueuedAt = Date.now();
        const { id } = await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('ping'), payload: {} });

        await waitFor(() => startedAt.has(id), 3000);
        expect(Number(startedAt.get(id)) - enqueuedAt).toBeLessThan(150);
    });

    test('retries by the backoff, then completes', async () => {
        const { sqlane, p } = await freshSqlane();
        const flaky = failingFirst(2, call => new Error(`fail ${call}`));

        runnerOf(sqlane).mount([handle(defineLane({ name: 'flaky', backoff: fixedBackoff }), flaky.handler)]);
        await runnerOf(sqlane).start();
        await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('flaky'), payload: {} });
        await waitFor(async () => (await readJobs(p))[0]?.status === 'completed');

        expect(flaky.calls()).toBe(3);
        await expect(readJobs(p)).resolves.toMatchObject([{ attempts: 3 }]);
    });

    test('a backoff function: gets the payload and the attempt; its 0 retries at once', async () => {
        const { sqlane, p } = await freshSqlane({ pollInterval: '10s' });
        const flaky = failingFirst(1, () => new Error('503'));
        /** @type {unknown[]} */
        const seen = [];
        const lane = defineLane({
            name: 'webhook',
            backoff: ({ payload, job }) => {
                seen.push({ payload, attempt: job.attempt });

                return 0;
            },
        });

        runnerOf(sqlane).mount([handle(lane, flaky.handler)]);
        await runnerOf(sqlane).start();
        await sqlane.enqueue({ connection: testAdapter.pool, lane, payload: { url: 'https://example.com' } });
        // The poll is at 10 s: the retry runs by its own wake
        await waitFor(async () => (await readJobs(p))[0]?.status === 'completed', 3000);

        expect(seen).toStrictEqual([{ payload: { url: 'https://example.com' }, attempt: 1 }]);
        expect(flaky.calls()).toBe(2);
    });

    test.each([
        ['a list of waits: its entry', { backoff: { type: 'list', delays: ['1h', '2h'], jitter: 0 } }, {}, []],
        ['a backoff function that throws: the default backoff, an error event', {
            backoff: () => {
                throw new Error('bug');
            },
        }, { defaults: { backoff: { type: 'list', delays: ['1h'], jitter: 0 } } }, ['backoff']],
    ])('%s is the due time of the retry', async (_, laneOptions, sqlaneOptions, errorOperations) => {
        const { sqlane, events } = await freshSqlane(/** @type {any} */ (sqlaneOptions));
        /** @type {any} */
        const options = laneOptions;
        const lane = defineLane({ name: 'send_email', ...options });

        runnerOf(sqlane).mount([handle(lane, () => {
            throw new Error('smtp down');
        })]);
        await runnerOf(sqlane).start();

        const { id } = await sqlane.enqueue({ connection: testAdapter.pool, lane, payload: {} });

        await waitFor(() => events.some(event => event.type === 'retried'));

        const record = await sqlane.jobs.get({ jobId: id });

        expect(events.find(event => event.type === 'retried')).toMatchObject({ delayMs: 3_600_000 });
        expect(record).toMatchObject({ status: 'pending', attemptsMade: 1 });
        // The database's clock: within a few seconds of this one
        expect(Math.abs(Number(record?.runAt) - Date.now() - 3_600_000)).toBeLessThan(5000);
        expect(events.filter(event => event.type === 'error').map(event => /** @type {any} */ (event).operation))
            .toStrictEqual(errorOperations);
    });

    test('after the last attempt: failed, and its failure job runs with the failed job', async () => {
        const reportFailed = defineLane({ name: 'report_failed' });
        const build = defineLane({ name: 'build', maxAttempts: 2, backoff: fixedBackoff, failureLane: reportFailed });
        const { sqlane, p } = await freshSqlane();
        /** @type {unknown[]} */
        const failures = [];

        runnerOf(sqlane).mount([
            handle(build, () => {
                throw new Error('broken');
            }),
            handle(reportFailed, ({ payload }) => {
                failures.push(payload);
            }),
        ]);
        await runnerOf(sqlane).start();

        const { id } = await sqlane.enqueue({ connection: testAdapter.pool, lane: build, payload: { reportId: 'r1' } });

        await waitFor(() => failures.length === 1);
        expect(failures[0]).toMatchObject({
            job: { id, lane: 'build', payload: { reportId: 'r1' }, attempt: 2, maxAttempts: 2 },
            error: { name: 'Error', message: 'broken' },
        });
        await expect(readJobs(p)).resolves.toMatchObject([
            { lane: 'build', status: 'failed', attempts: 2 },
            { lane: 'report_failed', status: expect.stringMatching(/running|completed/) },
        ]);
    });

    test('FatalJobError: fails at once; RetryJobError: retries after its delay', async () => {
        const { sqlane, p, events } = await freshSqlane();

        runnerOf(sqlane).mount([handle('fatal', () => {
            throw new FatalJobError('no such report');
        })]);
        runnerOf(sqlane).mount([handle('limited', failingFirst(1, () => new RetryJobError('rate limited', { delay: '300ms' })).handler)]);
        await runnerOf(sqlane).start();
        await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('fatal'), payload: {} });
        await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('limited'), payload: {} });
        await waitFor(async () => (await readJobs(p)).every(job => ['failed', 'completed'].includes(job.status)));

        await expect(readJobs(p)).resolves.toMatchObject([
            { lane: 'fatal', status: 'failed', attempts: 1 },
            { lane: 'limited', status: 'completed', attempts: 2 },
        ]);
        expect(events.find(event => event.type === 'retried')).toMatchObject({ lane: 'limited', delayMs: 300 });
    });

    test('a job whose payload row was deleted: failed at once with MissingPayloadError, an attempt used, with its '
        + 'failure job; no pending round trip', async () => {
        const lostFailed = defineLane({ name: 'lost_failed' });
        const lost = defineLane({ name: 'lost', maxAttempts: 3, failureLane: lostFailed });
        const { sqlane, p, events } = await freshSqlane();
        /** @type {string[]} */
        const ran = [];
        const { id } = await sqlane.enqueue({ connection: testAdapter.pool, lane: lost, payload: { n: 1 } });

        await database.query(DELETE_PAYLOAD_SQL[database.family](p), [id]);
        runnerOf(sqlane).mount([handle(lost, ({ job }) => {
            ran.push(job.id);
        })]);
        await runnerOf(sqlane).start();
        await waitFor(() => events.some(event => event.type === 'failed'));

        expect(ran).toStrictEqual([]);
        await expect(readJobs(p)).resolves.toMatchObject([
            { id, lane: 'lost', status: 'failed', attempts: 1 },
            { lane: 'lost_failed' },
        ]);

        const [row] = await database.query(READ_LAST_ERROR_SQL[database.family](p), [id]);

        expect(JSON.parse(String(row.last_error))).toMatchObject({ name: 'MissingPayloadError', code: 'MISSING_PAYLOAD' });
        expect(events.filter(event => /** @type {{ jobId?: string }} */ (event).jobId === id))
            .toMatchObject([{ type: 'claimed' }, { type: 'failed', error: { code: 'MISSING_PAYLOAD' } }]);
    });
});

describe('the async context of a handler', () => {
    test('a job enqueued in this process runs in the context of start(), not in the context of the enqueue',
        async () => {
            const { sqlane, events } = await freshSqlane({ pollInterval: '10s' });
            /** @type {AsyncLocalStorage<{ owner: string }>} */
            const storage = new AsyncLocalStorage();
            /** @type {unknown[]} */
            const stores = [];

            runnerOf(sqlane).mount([handle('ping', () => {
                stores.push(storage.getStore());
            })]);
            await storage.run({ owner: 'worker' }, () => runnerOf(sqlane).start());
            // The first turn has probed nothing; the next poll is 10 s away: the enqueue wakes the handler
            await sleep(100);
            await storage.run({ owner: 'request' }, () => sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('ping'), payload: {} }));
            await waitFor(() => events.some(event => event.type === 'completed'), 3000);

            expect(stores).toStrictEqual([{ owner: 'worker' }]);
        });

    test('drain() runs the jobs in its own context', async () => {
        const { sqlane } = await freshSqlane();
        /** @type {AsyncLocalStorage<{ owner: string }>} */
        const storage = new AsyncLocalStorage();
        /** @type {unknown[]} */
        const stores = [];

        runnerOf(sqlane).mount([handle('ping', () => {
            stores.push(storage.getStore());
        })]);
        await storage.run({ owner: 'request' }, () => sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('ping'), payload: {} }));
        await storage.run({ owner: 'test' }, () => runnerOf(sqlane).drain());

        expect(stores).toStrictEqual([{ owner: 'test' }]);
    });
});

describe('concurrency', () => {
    test('the local limit of a name, a shared local limit and the cap of the instance', async () => {
        const { sqlane, p } = await freshSqlane({ localMaxConcurrency: 3 });
        const solo = defineConcurrencyLimit({ name: 'solo', max: 1 });
        const shared = defineConcurrencyLimit({ name: 'shared', max: 2 });
        const privateMeter = concurrencyMeter();
        const sharedMeter = concurrencyMeter();
        const allMeter = concurrencyMeter();
        /**
         * @param {ReturnType<typeof concurrencyMeter>} meter
         * @returns {() => Promise<void>}
         */
        const slowHandler = meter => async () => {
            meter.enter();
            allMeter.enter();
            await sleep(50);
            meter.leave();
            allMeter.leave();
        };

        runnerOf(sqlane).mount([handle('solo', slowHandler(privateMeter), { localConcurrencyLimits: [solo] })]);
        runnerOf(sqlane).mount([handle('shared_a', slowHandler(sharedMeter), { localConcurrencyLimits: [shared] })]);
        runnerOf(sqlane).mount([handle('shared_b', slowHandler(sharedMeter), { localConcurrencyLimits: [shared] })]);
        runnerOf(sqlane).mount([handle('free', slowHandler(concurrencyMeter()))]);

        for (const name of ['solo', 'shared_a', 'shared_b', 'free']) {
            // oxlint-disable-next-line no-await-in-loop -- a few enqueues
            await sqlane.enqueueMany({
                connection: testAdapter.pool,
                lane: testLane(name),
                jobs: [1, 2, 3, 4].map(() => ({ payload: {} })),
            });
        }

        await runnerOf(sqlane).start();
        await waitFor(async () => (await readJobs(p)).every(job => job.status === 'completed'), 10_000);

        expect(privateMeter.max()).toBe(1);
        expect(sharedMeter.max()).toBe(2);
        expect(allMeter.max()).toBe(3);
    });

    test('a busy name and a wake of more than 100 other names: each job runs once (the probe of all names gives the '
        + 'names of the claim too)', async () => {
        const { sqlane, p, events } = await freshSqlane({ localMaxConcurrency: 8, pollInterval: '10s' });
        const names = Array.from({ length: 150 }, (_, at) => `n${String(at).padStart(3, '0')}`);
        /** @type {string[]} The ids of the jobs that started */
        const runs = [];
        /** @type {import('../../src/types.js').Handler} */
        const count = ({ job }) => {
            runs.push(job.id);
        };

        // The busy name fills the instance: its claims fill the free slots, so it stays in the backlog, claimed at once
        runnerOf(sqlane).mount([handle('busy', async (context) => {
            count(context);
            await sleep(20);
        })]);

        for (const name of names) {
            runnerOf(sqlane).mount([handle(name, count)]);
        }

        await runnerOf(sqlane).start();
        await sqlane.enqueueMany({ connection: testAdapter.pool, lane: testLane('busy'), jobs: Array.from({ length: 300 }, () => ({ payload: {} })) });

        // Enqueues of 150 names in this process: their re-probes wake them all at once, a probe of more than 100
        // names, which reads all names
        for (const name of names) {
            // oxlint-disable-next-line no-await-in-loop -- one enqueue after the other
            await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane(name), payload: {} });
        }

        await waitFor(async () => (await readJobs(p)).every(job => job.status === 'completed'), 30_000);

        // The ids that started more than once
        expect(runs.filter((id, at) => runs.indexOf(id) !== at)).toStrictEqual([]);
        expect(runs).toHaveLength(300 + names.length);
        expect(events.filter(event => event.type === 'error')).toStrictEqual([]);
    }, 40_000);

    test('a global limit of 1: the jobs of a key run one at a time, other keys in parallel', async () => {
        const { sqlane, p } = await freshSqlane();
        const perKey = new Map([['order:1', concurrencyMeter()], ['order:2', concurrencyMeter()]]);
        const allMeter = concurrencyMeter();
        const order = defineConcurrencyLimit({ name: 'order', max: 1 });
        const sync = defineLane({
            name: 'sync',
            globalConcurrencyLimits: ({ payload }) => [order.key(payload.orderId)],
            timeout: '5s',
        });

        runnerOf(sqlane).mount([handle(sync, async ({ job }) => {
            const { limit, key } = job.globalConcurrencyLimits[0];
            const meter = /** @type {ReturnType<typeof concurrencyMeter>} */ (perKey.get(`${limit}:${key}`));

            meter.enter();
            allMeter.enter();
            await sleep(40);
            meter.leave();
            allMeter.leave();
        })]);
        await sqlane.enqueueMany({
            connection: testAdapter.pool,
            lane: sync,
            jobs: [1, 2, 1, 2, 1, 2].map(orderId => ({ payload: { orderId } })),
        });
        await runnerOf(sqlane).start();
        await waitFor(async () => (await readJobs(p)).every(job => job.status === 'completed'), 10_000);

        expect(perKey.get('order:1')?.max()).toBe(1);
        expect(perKey.get('order:2')?.max()).toBe(1);
        expect(allMeter.max()).toBe(2);
    });

    test('a backlog of 600 jobs on a full key, more than a search reads: the jobs of another key still run', async () => {
        const { sqlane, p } = await freshSqlane();
        const client = defineConcurrencyLimit({ name: 'client', max: 1 });
        const send = defineLane({
            name: 'send',
            globalConcurrencyLimits: ({ payload }) => [client.key(payload.clientId)],
            timeout: '30s',
        });
        const held = Promise.withResolvers();
        /** @type {Record<string, Promise<unknown>>} The flood waits; the other key runs at once */
        const gates = { flood: held.promise, other: Promise.resolve() };
        /** @type {string[]} */
        const done = [];

        runnerOf(sqlane).mount([handle(send, async ({ payload }) => {
            await gates[payload.clientId];
            done.push(payload.clientId);
        })]);
        await sqlane.enqueueMany({
            connection: testAdapter.pool,
            lane: send,
            jobs: Array.from({ length: 600 }, () => ({
                payload: { clientId: 'flood' },
            })),
        });
        await sqlane.enqueueMany({ connection: testAdapter.pool, lane: send, jobs: [1, 2, 3].map(() => ({ payload: { clientId: 'other' } })) });
        const countsOf = async () => (await database.query(
            `SELECT status, count(*) AS count FROM ${p}jobs GROUP BY status ORDER BY status`,
        )).map(row => [row.status, Number(row.count)]);

        await runnerOf(sqlane).start();
        // The completions commit before their events: wait for the rows
        await waitFor(async () => JSON.stringify(await countsOf()).includes('["completed",3]'), 10_000);

        expect(done).toStrictEqual(['other', 'other', 'other']);
        await expect(countsOf()).resolves.toStrictEqual([
            ['blocked', 599], ['completed', 3], ['running', 1],
        ]);
        held.resolve(undefined);
        await sqlane.close({ deadline: '1s' });
    });
});

/** No poll and no sweep comes to help within a test: a job starts by the wakes alone */
const WAKES_ONLY = { pollInterval: '1m', timings: { ...TIMINGS, recoveryIntervalMs: 600_000 } };

/**
 * A lane whose payloads give the keys of its jobs: `keys` of the concurrency limit `k` (max 1), `rates` of the given
 * rate limits. A job runs until `release(n)`, one with `hold: false` ends at once.
 * @param {string} name
 * @param {Record<string, any>} [rates]
 * @returns {{ lane: any, handler: import('../../src/types.js').LaneHandler, started: string[],
 *     release: (n: string) => void,
 *     add: (sqlane: Sqlane, payload: Record<string, unknown>) => Promise<{ id: string }> }}
 */
function keyedLane(name, rates = {}) {
    const k = defineConcurrencyLimit({ name: 'k', max: 1 });
    /** @type {string[]} */
    const started = [];
    /** @type {Map<string, PromiseWithResolvers<void>>} */
    const gates = new Map();
    const gateOf = (/** @type {string} */ n) => {
        const gate = gates.get(n) ?? Promise.withResolvers();

        gates.set(n, gate);

        return gate;
    };
    const lane = defineLane({
        name,
        globalConcurrencyLimits: ({ payload }) => (payload.keys ?? []).map((/** @type {string} */ key) => k.key(key)),
        globalRateLimits: ({ payload }) => (payload.rates ?? []).map((/** @type {string} */ rate) => rates[rate]),
        timeout: '1m',
    });

    return {
        lane,
        started,
        release: (/** @type {string} */ n) => gateOf(n).resolve(),
        handler: handle(lane, async ({ payload }) => {
            started.push(payload.n);

            if (payload.hold !== false) {
                await gateOf(payload.n).promise;
            }
        }),
        add: (/** @type {Sqlane} */ sqlane, /** @type {Record<string, unknown>} */ payload) => sqlane.enqueue({
            connection: testAdapter.pool, lane, payload: /** @type {any} */ (payload),
        }),
    };
}

/**
 * @param {string} p
 * @param {number} count
 * @returns {Promise<void>} Once so many jobs are blocked.
 */
const untilBlocked = (p, count) => waitFor(async () => (await statusCounts(p)).blocked === count, 10_000);

describe('jobs with global limits: no wait for the poll or the sweep', () => {
    test('a flood on a full key, over many searches: the next one comes at once, not at the poll', async () => {
        const { sqlane } = await freshSqlane(/** @type {any} */ (WAKES_ONLY));
        const { lane, handler, started, add, release } = keyedLane('l');

        runnerOf(sqlane).mount([handler]);
        // Three searches of 500 find jobs of the full key only
        await sqlane.enqueueMany({
            connection: testAdapter.pool,
            lane,
            jobs: Array.from({ length: 1700 }, () => ({ payload: { n: 'flood', keys: ['a'] } })),
        });
        await sleep(5);
        await add(sqlane, { n: 'other', keys: ['b'], hold: false });
        await runnerOf(sqlane).start();
        await waitFor(() => started.includes('other'), 8000);

        expect(started).toStrictEqual(['flood', 'other']);
        release('flood');
    }, 30_000);

    test('jobs that a claim found but did not start: the next one starts after the first one', async () => {
        const { sqlane } = await freshSqlane(/** @type {any} */ (WAKES_ONLY));
        const { lane, handler, started, add } = keyedLane('l');

        runnerOf(sqlane).mount([handler]);
        await runnerOf(sqlane).start();
        runnerOf(sqlane).pauseLocally({ lane });

        for (const n of ['a', 'b', 'c']) {
            // oxlint-disable-next-line no-await-in-loop -- in order
            await add(sqlane, { n, keys: ['1'], hold: false });
        }

        // One claim finds all three. None of them is blocked on the key: its release has no job to unblock
        await sleep(300);
        runnerOf(sqlane).resumeLocally({ lane });
        await waitFor(() => started.length === 3);
        expect(started).toStrictEqual(['a', 'b', 'c']);
    });

    test('drain(): rounds that only block jobs are not quiet', async () => {
        const { sqlane, p } = await freshSqlane(/** @type {any} */ (WAKES_ONLY));
        const holder = createSqlane(/** @type {any} */ ({
            adapter: testAdapter.adapter, tablePrefix: p, ...WAKES_ONLY,
        }));
        const { lane, handler, started, add, release } = keyedLane('l');

        instances.push(holder);
        runnerOf(sqlane).mount([handler]);
        // One slot: once it holds the key, it claims no other job
        runnerOf(holder, { localMaxConcurrency: 1 }).mount([handler]);
        await add(sqlane, { n: 'holder', keys: ['a'] });
        await runnerOf(holder).start();
        await waitFor(() => started.includes('holder'));
        await sqlane.enqueueMany({
            connection: testAdapter.pool,
            lane,
            jobs: Array.from({ length: 1700 }, () => ({ payload: { n: 'flood', keys: ['a'] } })),
        });
        await sleep(5);
        await add(sqlane, { n: 'other', keys: ['b'], hold: false });

        await expect(runnerOf(sqlane).drain()).resolves.toStrictEqual({ completed: 1, retried: 0, failed: 0 });
        expect(started).toStrictEqual(['holder', 'other']);
        release('holder');
    }, 30_000);

    test.each([
        ['one process', []],
        ['two processes', ['other']],
    ])('a job goes on to wait for its other key: the next job of the first key starts, %s', async (_, others) => {
        const { sqlane, p } = await freshSqlane(/** @type {any} */ (WAKES_ONLY));
        const { handler, started, add, release } = keyedLane('l');
        const all = [sqlane, ...others.map(() => createSqlane(/** @type {any} */ ({
            adapter: testAdapter.adapter, tablePrefix: p, ...WAKES_ONLY,
        })))];

        instances.push(...all.slice(1));
        await Promise.all(all.map((each) => {
            runnerOf(each).mount([handler]);

            return runnerOf(each).start();
        }));

        await add(sqlane, { n: 'holds 1', keys: ['1'] });
        await add(sqlane, { n: 'holds 2', keys: ['2'] });
        await waitFor(() => started.length === 2);
        await add(sqlane, { n: 'both', keys: ['1', '2'], hold: false });
        await untilBlocked(p, 1);
        await add(sqlane, { n: 'first', keys: ['1'], hold: false });
        await untilBlocked(p, 2);
        release('holds 1');
        await waitFor(() => started.includes('first'));
        expect(started).not.toContain('both');
        release('holds 2');
        await waitFor(() => started.includes('both'));
    });

    test('a line of jobs that go on to wait for another key: the job behind them starts', async () => {
        const { sqlane, p } = await freshSqlane(/** @type {any} */ (WAKES_ONLY));
        const { lane, handler, started, add, release } = keyedLane('l');

        runnerOf(sqlane).mount([handler]);
        await runnerOf(sqlane).start();
        await add(sqlane, { n: 'holds 1', keys: ['1'] });
        await add(sqlane, { n: 'holds 2', keys: ['2'] });
        await waitFor(() => started.length === 2);
        // Blocked on the first of their full keys
        await sqlane.enqueueMany({
            connection: testAdapter.pool,
            lane,
            jobs: Array.from({ length: 20 }, () => ({ payload: { n: 'both', keys: ['1', '2'], hold: false } })),
        });
        await untilBlocked(p, 20);
        await add(sqlane, { n: 'behind', keys: ['1'], hold: false });
        await untilBlocked(p, 21);
        release('holds 1');
        await waitFor(() => started.includes('behind'), 10_000);
        expect(started).not.toContain('both');
        release('holds 2');
        await waitFor(async () => (await statusCounts(p)).completed === 23, 10_000);
    }, 30_000);

    test.each([
        ['a few jobs with another full key: the job behind them runs', 5, 2],
        ['a long line of them: left as it is, without a timeout', 150, 1],
    ])('drain(), %s', async (_, length, completed) => {
        const { sqlane, p } = await freshSqlane(/** @type {any} */ (WAKES_ONLY));
        const holder = createSqlane(/** @type {any} */ ({
            adapter: testAdapter.adapter, tablePrefix: p, ...WAKES_ONLY,
        }));
        const { lane, handler, started, add, release } = keyedLane('l');

        instances.push(holder);
        runnerOf(sqlane).mount([handler]);
        // One slot: once it holds the key, it claims no other job
        runnerOf(holder, { localMaxConcurrency: 1 }).mount([handler]);
        await add(sqlane, { n: 'holds 2', keys: ['2'] });
        await runnerOf(holder).start();
        await waitFor(() => started.includes('holds 2'));
        await add(sqlane, { n: 'holds 1', keys: ['1'] });

        const drained = runnerOf(sqlane).drain();

        // Both keys are full: the others are blocked on the first one
        await waitFor(() => started.includes('holds 1'));
        await sqlane.enqueueMany({
            connection: testAdapter.pool,
            lane,
            jobs: Array.from({ length }, () => ({ payload: { n: 'both', keys: ['1', '2'], hold: false } })),
        });
        await sleep(5);
        await add(sqlane, { n: 'behind', keys: ['1'], hold: false });
        await untilBlocked(p, length + 1);
        release('holds 1');
        await expect(drained).resolves.toStrictEqual({ completed, retried: 0, failed: 0 });
        expect(started).not.toContain('both');
        release('holds 2');

        // Nothing is lost: a start goes on where the drain stopped
        await runnerOf(sqlane).start();
        await waitFor(() => started.includes('both'), 20_000);
        await waitFor(() => started.includes('behind'), 20_000);
    }, 40_000);

    test('a job goes on to wait for its rate key: the next job of its concurrency key starts', async () => {
        const once = defineRateLimit({ name: 'once', max: 1, per: '1h' });
        const { sqlane, p } = await freshSqlane(/** @type {any} */ (WAKES_ONLY));
        const { handler, started, add, release } = keyedLane('l', { once });

        runnerOf(sqlane).mount([handler]);
        await runnerOf(sqlane).start();
        await add(sqlane, { n: 'holds 1', keys: ['1'], rates: ['once'] });
        await waitFor(() => started.length === 1);
        await add(sqlane, { n: 'both', keys: ['1'], rates: ['once'] });
        await untilBlocked(p, 1);
        await add(sqlane, { n: 'first', keys: ['1'], hold: false });
        await untilBlocked(p, 2);
        release('holds 1');
        await waitFor(() => started.includes('first'));
        expect(started).toStrictEqual(['holds 1', 'first']);
    });
});

/**
 * @param {string} p
 * @returns {Promise<Record<string, number>>} The jobs by status.
 */
async function statusCounts(p) {
    const rows = await database.query(`SELECT status, count(*) AS count FROM ${p}jobs GROUP BY status`);

    return Object.fromEntries(rows.map(row => [String(row.status), Number(row.count)]));
}

describe('global rate limits', () => {
    test('the jobs blocked on a rate key start at their time, by its timer, without a poll', async () => {
        const { sqlane, p } = await freshSqlane(/** @type {any} */ ({
            pollInterval: '10s',
            timings: { ...TIMINGS, recoveryIntervalMs: 60_000 },
        }));
        // One start each 100 ms
        const smooth = defineRateLimit({ name: 'smooth', max: 10, per: '1s' });
        const tick = defineLane({ name: 'tick', globalRateLimits: () => [smooth] });
        /** @type {number[]} */
        const starts = [];

        runnerOf(sqlane).mount([handle(tick, () => {
            starts.push(Date.now());
        })]);
        await sqlane.enqueueMany({
            connection: testAdapter.pool,
            lane: tick,
            jobs: [1, 2, 3, 4].map(n => ({ payload: { n } })),
        });
        await runnerOf(sqlane).start();
        await waitFor(async () => (await statusCounts(p)).completed === 4, 3000);

        for (const [at, start] of starts.slice(1).entries()) {
            // The database clock spaces the claims by 100 ms; the handlers start a few ms after them
            expect(start - starts[at]).toBeGreaterThanOrEqual(85);
        }

        // The timer, not the poll
        expect(/** @type {number} */ (starts.at(-1)) - starts[0]).toBeLessThan(2000);
    });

    test('a flood on one rate key does not hold the other keys of the name', async () => {
        const { sqlane, p } = await freshSqlane();
        const account = defineRateLimit({ name: 'account', max: 3, per: '1h', burst: 3 });
        const call = defineLane({ name: 'call', globalRateLimits: ({ payload }) => [account.key(payload.account)] });
        /** @type {string[]} */
        const done = [];

        runnerOf(sqlane).mount([handle(call, ({ payload }) => {
            done.push(payload.account);
        })]);
        // More than a search reads
        await sqlane.enqueueMany({
            connection: testAdapter.pool,
            lane: call,
            jobs: Array.from({ length: 600 }, () => ({
                payload: { account: 'flood' },
            })),
        });
        await sqlane.enqueueMany({ connection: testAdapter.pool, lane: call, jobs: [1, 2, 3].map(() => ({ payload: { account: 'other' } })) });
        await runnerOf(sqlane).start();
        await waitFor(async () => (await statusCounts(p)).completed === 6, 10_000);

        expect(done.filter(key => key === 'other')).toHaveLength(3);
        await expect(statusCounts(p)).resolves.toStrictEqual({ blocked: 597, completed: 6 });
    });

    test('two processes never start more than the quota', async () => {
        const { sqlane, p } = await freshSqlane();
        const other = createSqlane(/** @type {any} */ ({
            adapter: testAdapter.adapter,
            tablePrefix: p,
            pollInterval: '100ms',
            timings: TIMINGS,
        }));
        const quota = defineRateLimit({ name: 'quota', max: 3, per: '1h', burst: 3 });
        const call = defineLane({ name: 'call', globalRateLimits: () => [quota] });

        instances.push(other);

        for (const each of [sqlane, other]) {
            runnerOf(each).mount([handle(call, () => {})]);
        }

        await sqlane.enqueueMany({
            connection: testAdapter.pool,
            lane: call,
            jobs: Array.from({ length: 12 }, (_, n) => ({ payload: { n } })),
        });
        await Promise.all([runnerOf(sqlane).start(), runnerOf(other).start()]);
        await waitFor(async () => (await statusCounts(p)).completed === 3, 3000);
        await sleep(300);
        await expect(statusCounts(p)).resolves.toStrictEqual({ blocked: 9, completed: 3 });
    });

    test('a process that stopped with its timer: the sweep of another one unblocks the jobs', async () => {
        const { sqlane, p } = await freshSqlane();
        const other = createSqlane(/** @type {any} */ ({
            adapter: testAdapter.adapter,
            tablePrefix: p,
            pollInterval: '10s',
            timings: TIMINGS,
        }));
        const smooth = defineRateLimit({ name: 'smooth', max: 10, per: '1s' });
        const tick = defineLane({ name: 'tick', globalRateLimits: () => [smooth] });

        instances.push(other);

        for (const each of [sqlane, other]) {
            runnerOf(each).mount([handle(tick, () => {})]);
        }

        await sqlane.enqueueMany({
            connection: testAdapter.pool,
            lane: tick,
            jobs: [1, 2, 3].map(n => ({ payload: { n } })),
        });
        await runnerOf(sqlane).start();
        await waitFor(async () => (await statusCounts(p)).completed === 1, 3000);
        await sqlane.close();
        await runnerOf(other).start();
        // The sweep runs each 500 ms here; then the timer of the other process
        await waitFor(async () => (await statusCounts(p)).completed === 3, 5000);
        await expect(statusCounts(p)).resolves.toStrictEqual({ completed: 3 });
    });

    test('drain() waits for the jobs blocked on a rate key of this process', async () => {
        const { sqlane } = await freshSqlane();
        // One start each 50 ms
        const smooth = defineRateLimit({ name: 'smooth', max: 20, per: '1s' });
        const tick = defineLane({ name: 'tick', globalRateLimits: () => [smooth] });

        runnerOf(sqlane).mount([handle(tick, () => {})]);
        await sqlane.enqueueMany({
            connection: testAdapter.pool,
            lane: tick,
            jobs: [1, 2, 3, 4].map(n => ({ payload: { n } })),
        });
        await expect(runnerOf(sqlane).drain()).resolves.toStrictEqual({ completed: 4, retried: 0, failed: 0 });
    });
});

describe('local rate limits', () => {
    test('two names share a limit: its burst at once, then one start per per / max, by a timer, without a poll', async () => {
        const { sqlane, p } = await freshSqlane(/** @type {any} */ ({
            pollInterval: '10s',
            timings: { ...TIMINGS, recoveryIntervalMs: 60_000 },
        }));
        // 10 per s, bursts of 2: one each 100 ms after the burst
        const disk = defineRateLimit({ name: 'disk', max: 10, per: '1s', burst: 2 });
        /** @type {{ name: string, at: number }[]} */
        const starts = [];

        for (const name of ['read', 'write']) {
            runnerOf(sqlane).mount([handle(name, ({ job }) => {
                starts.push({ name: job.lane, at: Date.now() });
            }, { localRateLimits: [disk] })]);
            // oxlint-disable-next-line no-await-in-loop -- two names
            await sqlane.enqueueMany({
                connection: testAdapter.pool,
                lane: testLane(name),
                jobs: [1, 2, 3].map(n => ({ payload: { n } })),
            });
        }

        await runnerOf(sqlane).start();
        await waitFor(async () => (await statusCounts(p)).completed === 6, 3000);

        const times = starts.map(start => start.at).toSorted((a, b) => a - b);

        expect(new Set(starts.map(start => start.name))).toStrictEqual(new Set(['read', 'write']));
        // The burst
        expect(times[1] - times[0]).toBeLessThan(50);

        // Then one each 100 ms: the k-th start is not before the first + (k - 1) × 100 ms. Not the gap between two
        // starts: a start that its claim delays makes the next gap shorter, and the quota allows it
        for (let at = 2; at < times.length; at++) {
            expect(times[at] - times[0]).toBeGreaterThanOrEqual(((at - 1) * 100) - 15);
        }

        // The timer, not the poll
        expect(/** @type {number} */ (times.at(-1)) - times[0]).toBeLessThan(1500);
    });

    test('a name over its limit is not claimed: its jobs stay pending, for the other processes', async () => {
        const { sqlane, p } = await freshSqlane();
        const other = createSqlane(/** @type {any} */ ({
            adapter: testAdapter.adapter,
            tablePrefix: p,
            pollInterval: '100ms',
            timings: TIMINGS,
        }));
        const hourly = defineRateLimit({ name: 'hourly', max: 1, per: '1h' });
        const report = defineLane({ name: 'report' });

        instances.push(other);
        runnerOf(sqlane).mount([handle(report, () => {}, { localRateLimits: [hourly] })]);
        runnerOf(other).mount([handle(report, () => {}, { localRateLimits: [hourly] })]);
        await sqlane.enqueueMany({
            connection: testAdapter.pool,
            lane: report,
            jobs: [1, 2, 3].map(n => ({ payload: { n } })),
        });
        await runnerOf(sqlane).start();
        await waitFor(async () => (await statusCounts(p)).completed === 1);
        await sleep(300);
        await expect(statusCounts(p)).resolves.toStrictEqual({ completed: 1, pending: 2 });

        // Each process counts its own starts
        await runnerOf(other).start();
        await waitFor(async () => (await statusCounts(p)).completed === 2);
        await sleep(300);
        await expect(statusCounts(p)).resolves.toStrictEqual({ completed: 2, pending: 1 });
    });

    test('drain() waits for a local rate limit that admits the due jobs before its timeout', async () => {
        const { sqlane } = await freshSqlane();
        // One start each 50 ms
        const disk = defineRateLimit({ name: 'disk', max: 20, per: '1s' });
        const scan = defineLane({ name: 'scan' });

        runnerOf(sqlane).mount([handle(scan, () => {}, { localRateLimits: [disk] })]);
        await sqlane.enqueueMany({
            connection: testAdapter.pool,
            lane: scan,
            jobs: [1, 2, 3, 4].map(n => ({ payload: { n } })),
        });
        await expect(runnerOf(sqlane).drain()).resolves.toStrictEqual({ completed: 4, retried: 0, failed: 0 });
    });
});

/**
 * @param {SqlaneEvent[]} events
 * @returns {Extract<SqlaneEvent, { type: 'rate_limited' }> | undefined}
 */
function rateLimitedEvent(events) {
    return /** @type {Extract<SqlaneEvent, { type: 'rate_limited' }> | undefined} */ (
        events.find(event => event.type === 'rate_limited')
    );
}

/**
 * Handles the jobs: the first call of all throws the error; each call records its start.
 * @param {Sqlane} sqlane
 * @param {import('../../src/types.js').LaneDefinition<any>[]} jobs
 * @param {() => Error} makeError
 * @param {import('../../src/types.js').HandlerSettings} [settings] The local settings of the handlers.
 * @returns {{ name: string, payload: any, at: number }[]} The starts.
 */
function throwFirst(sqlane, jobs, makeError, settings = {}) {
    /** @type {{ name: string, payload: any, at: number }[]} */
    const starts = [];

    for (const job of jobs) {
        runnerOf(sqlane).mount([handle(job, ({ job: { lane }, payload }) => {
            starts.push({ name: lane, payload, at: Date.now() });

            if (starts.length === 1) {
                throw makeError();
            }
        }, settings)]);
    }

    return starts;
}

describe('RateLimitedError', () => {
    // Plenty of quota: only the error holds the key
    const api = defineRateLimit({ name: 'api', max: 100, per: '1s', burst: 100 });
    const call = defineLane({
        name: 'call',
        globalRateLimits: ({ payload }) => [api.key(payload.account)],
        timeout: '5s',
    });

    test('on a global key: the job is blocked on it, without an attempt; the key starts no job before retryAfter, '
        + 'other keys run', async () => {
        const { sqlane, p, events } = await freshSqlane();
        const starts = throwFirst(sqlane, [call], () => new RateLimitedError({ limit: api.key('a1'), retryAfter: '300ms' }));

        await runnerOf(sqlane).start();
        await sqlane.enqueue({ connection: testAdapter.pool, lane: call, payload: { account: 'a1', n: 1 } });
        await waitFor(() => Boolean(rateLimitedEvent(events)));

        const limitedAt = Date.now();
        const event = /** @type {{ retryAt: Date }} */ (rateLimitedEvent(events));

        expect(event).toMatchObject({
            lane: 'call',
            attempt: 1,
            limit: 'api',
            key: 'a1',
            scope: 'global',
            durationMs: expect.any(Number),
            error: expect.any(RateLimitedError),
        });
        expect(event.retryAt.getTime() - limitedAt).toBeGreaterThan(250);
        expect(event.retryAt.getTime() - limitedAt).toBeLessThanOrEqual(310);
        await expect(readJobs(p)).resolves.toMatchObject([{ status: 'blocked', attempts: 0 }]);
        await sqlane.enqueue({ connection: testAdapter.pool, lane: call, payload: { account: 'a1', n: 2 } });
        await sqlane.enqueue({ connection: testAdapter.pool, lane: call, payload: { account: 'a2', n: 3 } });
        await waitFor(async () => (await statusCounts(p)).completed === 3, 3000);

        const late = starts.slice(1).filter(start => start.payload.account === 'a1');

        // The job again first, then the other one of the key
        expect(late.map(start => start.payload.n)).toStrictEqual([1, 2]);

        for (const start of late) {
            expect(start.at - limitedAt).toBeGreaterThanOrEqual(250);
        }

        expect(/** @type {{ at: number }} */ (starts.find(start => start.payload.account === 'a2')).at - limitedAt)
            .toBeLessThan(250);
        await expect(readJobs(p)).resolves.toMatchObject([
            { status: 'completed', attempts: 1 },
            { status: 'completed', attempts: 1 },
            { status: 'completed', attempts: 1 },
        ]);
        expect(events.map(each => each.type)).not.toContain('retried');
    });

    test('without a limit: all the global keys of the job wait; it is blocked on the first', async () => {
        const { sqlane, p, events } = await freshSqlane();
        const starts = throwFirst(sqlane, [call], () => new RateLimitedError({ retryAfter: '200ms' }));

        await runnerOf(sqlane).start();
        await sqlane.enqueue({
            connection: testAdapter.pool,
            lane: call,
            payload: { account: 'a1', n: 1 },
            globalRateLimits: [api.key('a1'), api.key('a0')],
        });
        await waitFor(() => Boolean(rateLimitedEvent(events)));

        const limitedAt = Date.now();

        expect(rateLimitedEvent(events)).toMatchObject({ limit: 'api', key: 'a0', scope: 'global' });
        await expect(readJobs(p)).resolves.toMatchObject([{ status: 'blocked', attempts: 0 }]);
        await waitFor(async () => (await statusCounts(p)).completed === 1);
        expect(/** @type {{ at: number }} */ (starts[1]).at - limitedAt).toBeGreaterThanOrEqual(150);
    });

    test('on a local limit: paused in this process; the job is pending at once, without an attempt', async () => {
        const { sqlane, p, events } = await freshSqlane();
        const disk = defineRateLimit({ name: 'disk', max: 100, per: '1s', burst: 100 });
        const starts = throwFirst(
            sqlane,
            ['scan', 'index'].map(name => testLane(name)),
            () => new RateLimitedError({ limit: disk, retryAfter: '300ms' }),
            { localRateLimits: [disk] },
        );

        await runnerOf(sqlane).start();
        await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('scan'), payload: {} });
        await waitFor(() => Boolean(rateLimitedEvent(events)));

        const limitedAt = Date.now();

        expect(rateLimitedEvent(events)).toMatchObject({ lane: 'scan', attempt: 1, limit: 'disk', key: null, scope: 'local' });
        await expect(readJobs(p)).resolves.toMatchObject([{ status: 'pending', attempts: 0 }]);
        // Another name of the limit waits too
        await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('index'), payload: {} });
        await waitFor(async () => (await statusCounts(p)).completed === 2, 3000);

        for (const start of starts.slice(1)) {
            expect(start.at - limitedAt).toBeGreaterThanOrEqual(250);
        }

        await expect(readJobs(p)).resolves.toMatchObject([
            { status: 'completed', attempts: 1 },
            { status: 'completed', attempts: 1 },
        ]);
    });

    test('on a limit that is not the job\'s, or a job without rate limits: retried after retryAfter, with an attempt',
        async () => {
            const { sqlane, p, events } = await freshSqlane();
            const elsewhere = defineRateLimit({ name: 'elsewhere', max: 1, per: '1s' });

            throwFirst(sqlane, [call], () => new RateLimitedError({ limit: elsewhere, retryAfter: '100ms' }));
            runnerOf(sqlane).mount([handle('plain', failingFirst(1, () => new RateLimitedError({ retryAfter: '50ms' })).handler)]);
            await runnerOf(sqlane).start();
            await sqlane.enqueue({ connection: testAdapter.pool, lane: call, payload: { account: 'a1', n: 1 } });
            await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('plain'), payload: {} });
            await waitFor(async () => (await statusCounts(p)).completed === 2, 3000);

            await expect(readJobs(p)).resolves.toMatchObject([
                { lane: 'call', status: 'completed', attempts: 2 },
                { lane: 'plain', status: 'completed', attempts: 2 },
            ]);
            // The two jobs run at once: their events come in either order
            const retried = events.filter(event => event.type === 'retried')
                .toSorted((a, b) => a.lane.localeCompare(b.lane));

            expect(retried).toMatchObject([
                { lane: 'call', delayMs: 100 },
                { lane: 'plain', delayMs: 50 },
            ]);
            expect(rateLimitedEvent(events)).toBeUndefined();
        });
});

/**
 * The adapter of the tests, whose claim statements fail with a deadlock while `failures.left` is above 0.
 * @param {{ left: number }} failures
 * @returns {import('../../src/types.js').Adapter<any>}
 */
function failingClaims(failures) {
    const { adapter } = testAdapter;
    /**
     * @param {import('../../src/types.js').Executor} executor
     * @returns {import('../../src/types.js').Executor}
     */
    const wrap = executor => ({
        ...executor,
        query: async (sql, params) => {
            if (failures.left > 0 && sql.includes('SKIP LOCKED') && sql.includes('\'pending\'')) {
                failures.left--;

                throw Object.assign(new Error('Deadlock found when trying to get lock'), {
                    code: 'ER_LOCK_DEADLOCK',
                    errno: 1213,
                });
            }

            return executor.query(sql, params);
        },
    });

    return {
        ...adapter,
        queue: wrap(adapter.queue),
        queueTransaction: func => adapter.queueTransaction(executor => func(wrap(executor))),
    };
}

describe('a transient error of a claim', () => {
    test('retried at once: no error event, no back-off', async () => {
        const failures = { left: 2 };
        /** @type {string[]} The retries at once (their debug logs) and the errors (their error logs), in order */
        const logged = [];
        const logger = {
            debug: () => logged.push('retry'),
            info: () => {},
            warn: () => {},
            error: () => logged.push('error'),
        };
        const { sqlane, events } = await freshSqlane({ adapter: failingClaims(failures), logger });

        runnerOf(sqlane).mount([handle('a', () => {})]);
        await runnerOf(sqlane).start();
        await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('a'), payload: {} });
        await waitFor(() => events.some(event => event.type === 'completed'));

        expect(failures.left).toBe(0);
        // A back-off comes only after an error: none here
        expect(logged).toStrictEqual(['retry', 'retry']);
        expect(events.filter(event => event.type === 'error')).toStrictEqual([]);
    });

    test('still failing after 3 retries: an error event, the back-off, then the job runs', async () => {
        const failures = { left: 4 };
        const { sqlane, events } = await freshSqlane({ adapter: failingClaims(failures) });

        runnerOf(sqlane).mount([handle('a', () => {})]);
        await runnerOf(sqlane).start();
        await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('a'), payload: {} });
        await waitFor(() => events.some(event => event.type === 'completed'));

        expect(failures.left).toBe(0);
        expect(events.filter(event => event.type === 'error')).toMatchObject([
            { operation: 'dispatch', error: { errno: 1213 } },
        ]);
    });
});

test('a timeout: the signal aborts; the job keeps running until the handler settles, then it is retried', async () => {
    const { sqlane, p, events } = await freshSqlane();
    const slow = slowFirst(300);

    runnerOf(sqlane).mount([handle(defineLane({ name: 'slow', backoff: fixedBackoff, timeout: '50ms' }), slow.handler)]);
    await runnerOf(sqlane).start();
    await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('slow'), payload: {} });
    await waitFor(() => events.some(event => event.type === 'timed_out'));

    await expect(readJobs(p)).resolves.toMatchObject([{ status: 'running' }]);
    await waitFor(async () => (await readJobs(p))[0]?.status === 'completed');
    expect(slow.reasons[0]).toBeInstanceOf(JobTimeoutError);
    await expect(readJobs(p)).resolves.toMatchObject([{ attempts: 2 }]);
});

test('a timeout: a handler that never settles keeps the job for timeoutGraceMs, then the attempt fails', async () => {
    const { sqlane, events } = await freshSqlane(/** @type {any} */ ({ timings: { ...TIMINGS, timeoutGraceMs: 300 } }));

    runnerOf(sqlane).mount([handle(defineLane({ name: 'hung', backoff: fixedBackoff, timeout: '50ms', maxAttempts: 1 }),
        () => new Promise(() => {}))]);
    await runnerOf(sqlane).start();
    await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('hung'), payload: {} });
    await waitFor(() => events.some(event => event.type === 'timed_out'));

    const timedOutAt = Date.now();

    await waitFor(() => events.some(event => event.type === 'failed'));
    // The grace, not the lease (5 s)
    expect(Date.now() - timedOutAt).toBeGreaterThanOrEqual(250);
    expect(Date.now() - timedOutAt).toBeLessThan(TIMINGS.leaseMs);
    expect(events.find(event => event.type === 'failed')).toMatchObject({ error: expect.any(JobTimeoutError) });
});

describe('close()', () => {
    test('release: a handler that does not finish by the deadline is released, without an attempt', async () => {
        const { sqlane, p, events } = await freshSqlane();
        /** @type {unknown[]} */
        const reasons = [];

        runnerOf(sqlane).mount([handle('long', async ({ signal }) => {
            await new Promise((resolve) => {
                signal.addEventListener('abort', resolve);
            });
            reasons.push(signal.reason);
            throw signal.reason;
        })]);
        await runnerOf(sqlane).start();
        await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('long'), payload: {} });
        await waitFor(async () => (await readJobs(p))[0]?.status === 'running');
        await sqlane.close({ deadline: '100ms', exitsBy: '200ms' });

        expect(reasons[0]).toBeInstanceOf(ShutdownError);
        await expect(readJobs(p)).resolves.toMatchObject([{ status: 'pending', attempts: 0 }]);
        expect(events.map(event => event.type)).toContain('released');
    });

    test('abandon: nothing is written; the lease ends', async () => {
        const { sqlane, p } = await freshSqlane();

        runnerOf(sqlane).mount([handle('long', () => sleep(1000))]);
        await runnerOf(sqlane).start();
        await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('long'), payload: {} });
        await waitFor(async () => (await readJobs(p))[0]?.status === 'running');
        await sqlane.close({ deadline: '50ms', mode: 'abandon' });

        await expect(readJobs(p)).resolves.toMatchObject([{ status: 'running', attempts: 0 }]);
    });

    test('waits for the running handlers until the deadline', async () => {
        const { sqlane, p } = await freshSqlane();

        runnerOf(sqlane).mount([handle('short', () => sleep(100))]);
        await runnerOf(sqlane).start();
        await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('short'), payload: {} });
        await waitFor(async () => (await readJobs(p))[0]?.status === 'running');
        await sqlane.close({ deadline: '5s' });

        await expect(readJobs(p)).resolves.toMatchObject([{ status: 'completed' }]);
    });
});

describe('drain()', () => {
    test('runs the due jobs of the added lanes until none is left', async () => {
        const { sqlane, p } = await freshSqlane();
        let calls = 0;

        runnerOf(sqlane).mount([handle('ping', () => {
            calls++;
        })]);
        await sqlane.enqueueMany({ connection: testAdapter.pool, lane: testLane('ping'), jobs: [{ payload: {} }, { payload: {} }] });
        await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('ping'), payload: {}, delay: '1h' });
        await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('not_handled'), payload: {} });

        await expect(runnerOf(sqlane).drain()).resolves.toStrictEqual({ completed: 2, retried: 0, failed: 0 });
        expect(calls).toBe(2);
        await expect(readJobs(p)).resolves.toMatchObject([
            { status: 'completed' },
            { status: 'completed' },
            { status: 'pending' },
            { status: 'pending' },
        ]);
    });

    test('includeDelayed: "fails 3 times, then the failure job runs"', async () => {
        const failed = defineLane({ name: 'build_failed' });
        const build = defineLane({ name: 'build', failureLane: failed });
        const { sqlane } = await freshSqlane();
        let failureRuns = 0;

        runnerOf(sqlane).mount([
            handle(build, () => {
                throw new Error('broken');
            }),
            handle(failed, () => {
                failureRuns++;
            }),
        ]);
        await sqlane.enqueue({ connection: testAdapter.pool, lane: build, payload: {} });

        await expect(runnerOf(sqlane).drain({ includeDelayed: true }))
            .resolves.toStrictEqual({ completed: 1, retried: 2, failed: 1 });
        expect(failureRuns).toBe(1);
    });

    test('rejects with DrainTimeoutError when it does not finish in time', async () => {
        const { sqlane } = await freshSqlane();

        runnerOf(sqlane).mount([handle('long', () => sleep(500))]);
        await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('long'), payload: {} });

        await expect(runnerOf(sqlane).drain({ timeout: '100ms' })).rejects.toThrow(DrainTimeoutError);
    });
});

/**
 * Another instance on the tables of the prefix.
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
        onEvent: (/** @type {SqlaneEvent} */ event) => events.push(event),
        timings: TIMINGS,
        ...options,
    }));

    instances.push(sqlane);

    return { sqlane, events };
}

/**
 * @param {string} p
 * @returns {Promise<{ id: string, lane: string, status: string, attempts: number, stalls: number,
 *     failureLane: string | null, due: boolean }[]>}
 */
async function readStalls(p) {
    const due = { mysql: 'run_at <= UTC_TIMESTAMP(3)', postgres: 'run_at <= clock_timestamp()' }[database.family];

    return (await database.query(`
        SELECT id, lane, status, attempts, stalls, failure_lane, ${due} AS due FROM ${p}jobs ORDER BY created_at, id
    `)).map(row => ({
        id: String(row.id),
        lane: String(row.lane),
        status: String(row.status),
        attempts: Number(row.attempts),
        stalls: Number(row.stalls),
        failureLane: row.failure_lane === null ? null : String(row.failure_lane),
        due: Boolean(Number(row.due)),
    }));
}

/**
 * @param {SqlaneEvent[]} events
 * @param {string} type
 * @returns {string[]} The job ids of the events of the type.
 */
function jobIdsOf(events, type) {
    return /** @type {any[]} */ (events).filter(event => event.type === type).map(event => String(event.jobId));
}

describe('the failure lane: the definition of the process that fails the job decides', () => {
    const aFailed = defineLane({ name: 'a_failed' });
    const bFailed = defineLane({ name: 'b_failed' });

    test.each([
        {
            title: 'its failure lane, not the one of the enqueue',
            definition: defineLane({ name: 'build', maxAttempts: 1, failureLane: bFailed }),
            expected: ['b_failed'],
        },
        {
            title: 'a definition without one: no failure job',
            definition: defineLane({ name: 'build', maxAttempts: 1 }),
            expected: [],
        },
    ])('$title', async ({ definition, expected }) => {
        const { p } = await freshSqlane();
        const producer = sqlaneOn(p).sqlane;
        const worker = sqlaneOn(p).sqlane;
        const { id } = await producer.enqueue({ connection: testAdapter.pool, lane: defineLane({ name: 'build', failureLane: aFailed }), payload: {} });

        runnerOf(worker).mount([handle(definition, () => {
            throw new FatalJobError('broken');
        })]);

        await expect(runnerOf(worker).drain()).resolves.toMatchObject({ failed: 1 });

        const jobs = await readStalls(p);

        // The column is no longer written
        expect(jobs[0]).toMatchObject({ id, status: 'failed', failureLane: null });
        expect(jobs.slice(1).map(job => job.lane)).toStrictEqual(expected);
    });
});

describe('a job past its maxStalls', () => {
    const order = defineConcurrencyLimit({ name: 'order', max: 1 });
    const once = defineRateLimit({ name: 'once', max: 1, per: '1h' });
    /** The SQL of the family: a full key, a rate key without quota (an hour ahead), and how far it is ahead */
    const SQL = {
        mysql: {
            now: 'UTC_TIMESTAMP(3)',
            hourAhead: 'UTC_TIMESTAMP(6) + INTERVAL 1 HOUR',
            aheadMs: 'TIMESTAMPDIFF(MICROSECOND, UTC_TIMESTAMP(6), tat) DIV 1000',
        },
        postgres: {
            now: 'clock_timestamp()',
            hourAhead: 'clock_timestamp() + interval \'1 hour\'',
            aheadMs: '(EXTRACT(EPOCH FROM tat - clock_timestamp()) * 1000)::bigint',
        },
    };

    test.each([
        { path: 'lanes without limits', limits: {} },
        {
            path: 'lanes with limits',
            limits: { globalConcurrencyLimits: () => [order], globalRateLimits: () => [once], timeout: '1m' },
        },
    ])('$path: its claim fails it at once, with its failure job: no handler, no slot, no quota, no attempt used; '
        + 'claimed, then failed', async ({ limits }) => {
        const { sqlane, p, events } = await freshSqlane();
        const buildFailed = defineLane({ name: 'build_failed' });
        const build = defineLane({ name: 'build', failureLane: buildFailed, ...limits });
        /** @type {unknown[]} */
        const failures = [];
        let runs = 0;
        const { id } = await sqlane.enqueue({
            connection: testAdapter.pool,
            lane: build,
            payload: { reportId: 'r1' },
            // Lanes without limits: the limits of the enqueue options
            globalConcurrencyLimits: [order],
            globalRateLimits: [once],
        });

        const sql = SQL[database.family];

        // A full key and a rate key without quota
        await database.query(`
            INSERT INTO ${p}concurrency_slots (limit_key, slot, job_id, lock_token, held_until, created_at)
            VALUES ('order', 0, 'other', 'other', NULL, ${sql.now})
        `);
        await database.query(`
            INSERT INTO ${p}rate_limits (limit_key, tat)
            VALUES ('@once', ${sql.hourAhead})
        `);
        // As the stall recovery leaves it
        await database.query(`UPDATE ${p}jobs SET stalls = max_stalls + 1 WHERE id = '${id}'`);
        runnerOf(sqlane).mount([
            handle(build, () => {
                runs++;
            }),
            handle(buildFailed, ({ payload }) => {
                failures.push(payload);
            }),
        ]);

        await expect(runnerOf(sqlane).drain()).resolves.toStrictEqual({ completed: 1, retried: 0, failed: 1 });
        expect(runs).toBe(0);
        expect(failures).toMatchObject([{
            job: { id, lane: 'build', payload: { reportId: 'r1' }, attempt: 1 },
            error: { name: 'StalledError' },
        }]);
        await expect(readStalls(p)).resolves.toMatchObject([
            { id, status: 'failed', attempts: 0, stalls: 3 },
            { lane: 'build_failed', status: 'completed' },
        ]);
        await expect(database.query(`SELECT job_id FROM ${p}concurrency_slots`)).resolves
            .toStrictEqual([{ job_id: 'other' }]);

        const [rate] = await database.query(`SELECT ${sql.aheadMs} AS ahead_ms FROM ${p}rate_limits`);

        // Its quota untouched: an hour ahead, less the time of the test
        expect(Number(rate.ahead_ms)).toBeLessThanOrEqual(3_600_000);
        expect(/** @type {any[]} */ (events).filter(event => event.jobId === id).map(event => event.type))
            .toStrictEqual(['claimed', 'failed']);
        expect(events.find(event => event.type === 'failed')).toMatchObject({ attempt: 1, error: { name: 'StalledError' } });
    });

    test('a lane that no process adds: its jobs stay pending past their last stall, their slots freed after the '
        + 'linger; a process that adds the lane later fails them at once', async () => {
        const timings = { ...TIMINGS, leaseMs: 1000, renewIntervalMs: 200, recoveryIntervalMs: 200 };
        const { sqlane, p, events } = await freshSqlane(/** @type {any} */ ({ timings }));
        const store = createStore(testAdapter.adapter, p);
        const orphans = await sqlane.enqueueMany({
            connection: testAdapter.pool,
            lane: testLane('orphan'),
            jobs: Array.from({ length: 100 }, () => ({
                payload: {},
                maxStalls: 0,
            })),
        });
        const keyed = await sqlane.enqueue({
            connection: testAdapter.pool,
            lane: testLane('orphan'),
            payload: {},
            maxStalls: 0,
            globalConcurrencyLimits: [order],
        });
        const orphanIds = [...orphans.map(job => job.id), keyed.id];

        // Their process is gone: their leases end at once
        await store.claim({
            candidateIds: orphanIds,
            fullIds: [],
            lockToken: 'GONE1',
            lockedBy: 'gone',
            leaseMs: 1,
            pick: locked => locked,
        });
        await runnerOf(sqlane).start();
        await waitFor(() => jobIdsOf(events, 'stalled').length === orphanIds.length);
        // The linger of the slot ends after one lease; then the sweep deletes it
        await waitFor(async () => !(await database.query(`SELECT job_id FROM ${p}concurrency_slots`)).length);

        expect(new Set(jobIdsOf(events, 'stalled'))).toStrictEqual(new Set(orphanIds));
        expect((await readStalls(p)).map(({ status, stalls, attempts, due }) => ({ status, stalls, attempts, due })))
            .toStrictEqual(orphanIds.map(() => ({ status: 'pending', stalls: 1, attempts: 0, due: true })));
        expect(jobIdsOf(events, 'failed')).toStrictEqual([]);

        const later = sqlaneOn(p).sqlane;
        const orphanFailed = defineLane({ name: 'orphan_failed' });
        let runs = 0;

        runnerOf(later).mount([
            handle(defineLane({ name: 'orphan', failureLane: orphanFailed }), () => {
                runs++;
            }),
            handle(orphanFailed, () => {}),
        ]);
        await expect(runnerOf(later).drain()).resolves.toStrictEqual({ completed: 101, retried: 0, failed: 101 });
        expect(runs).toBe(0);
    }, 15_000);
});
