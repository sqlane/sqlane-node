// Lanes with fair groups and global limits, with what the other lanes have too: drain(), weights, RateLimitedError,
// retries, schedules, replies, and the cleanup of their rows
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
    createRunner, createSqlane, defineConcurrencyLimit, defineHandler, defineLane, defineRateLimit, defineSchedule,
    RateLimitedError,
} from '../../src/index.js';
import { createStore } from '../../src/store/store.js';
import { createTestAdapter } from './helpers/test_adapter.js';
import { connectTestDatabase } from '../support/test_database.js';

// Each test waits for the thing itself, also on a busy machine
vi.setConfig({ testTimeout: 90_000 });

/** @type {import('../support/test_database.js').TestDatabaseConnection} */
let database;
/** @type {import('./helpers/test_adapter.js').TestAdapter} */
let testAdapter;
/** @type {any} */
let sqlane;
/** @type {any} */
let runner;
/** @type {any[]} */
let events;
let p = '';

beforeEach(async () => {
    database = await connectTestDatabase();
    testAdapter = createTestAdapter();
    p = database.tablePrefix;
    events = [];
    sqlane = createSqlane({
        adapter: testAdapter.adapter, tablePrefix: p, onEvent: event => events.push(event),
        defaults: { timeout: '1m', backoff: { type: 'fixed', delay: 10, jitter: 0 } },
    });
    await sqlane.schema.migrate();
    runner = createRunner({ sqlane, localMaxConcurrency: 20 });
});

afterEach(async () => {
    await runner.close({ deadline: '2s' });
    await sqlane.close({ deadline: 0 });
    await testAdapter.close();
    await database.close();
});

const shared = defineConcurrencyLimit({ name: 'shared', max: 3 });
const wide = defineConcurrencyLimit({ name: 'wide', max: 100 });
const own = defineConcurrencyLimit({ name: 'own', max: 1 });
const groupOf = (/** @type {any} */ { payload }) => String(payload.g);
const limited = (/** @type {string} */ name, /** @type {any} */ options = {}) => defineLane({
    name, fairGroup: groupOf, globalConcurrencyLimits: ({ payload }) => [shared, own.key(String(payload.g))],
    ...options,
});
const add = (/** @type {any} */ lane, /** @type {any[]} */ payloads, options = {}) => sqlane.enqueueMany({
    connection: testAdapter.pool, lane, jobs: payloads.map(payload => ({ payload, ...options })),
});
// Held by another process
const holdSlot = (/** @type {string} */ key) => database.query(`
    INSERT INTO ${p}concurrency_slots (limit_key, slot, job_id, lock_token, created_at)
    VALUES ('${key}', 0, 'other', 'other', CURRENT_TIMESTAMP)`);
const groups = (/** @type {number} */ count, of = 6) => Array.from({ length: count }, (_, n) => ({ g: n % of, n }));
const waitFor = (/** @type {() => unknown} */ check) => vi.waitFor(
    async () => expect(Boolean(await check())).toBe(true), { timeout: 60_000, interval: 10 });
const errorsOf = () => events.filter(event => event.type === 'error');

describe('drain()', () => {
    test('runs the jobs that wait for a full limit too, within the limits', async () => {
        const lane = limited('work');
        /** @type {Set<string>} */
        const running = new Set();
        let most = 0;
        let overOwn = 0;

        runner.mount([defineHandler({
            lane,
            handler: async ({ payload }) => {
                overOwn += Number(running.has(payload.g));
                running.add(payload.g);
                most = Math.max(most, running.size);
                await sleep(5);
                running.delete(payload.g);
            },
        })]);
        await add(lane, groups(120));

        await expect(runner.drain({ timeout: '60s' })).resolves.toMatchObject({ completed: 120, failed: 0 });
        expect(most).toBe(3);
        expect(overOwn).toBe(0);
        expect(errorsOf()).toStrictEqual([]);
    });

    test('jobs whose limit another process holds: it ends, without them', async () => {
        const lane = limited('work');

        runner.mount([defineHandler({ lane, handler: () => {} })]);
        await add(lane, [{ g: 'held' }, { g: 'free' }]);
        await holdSlot('own:held');
        await expect(runner.drain({ timeout: '60s' })).resolves.toMatchObject({ completed: 1 });
    });

    test('a lane at a local rate limit: its jobs run before it ends', async () => {
        const lane = limited('work', { globalConcurrencyLimits: () => [wide] });
        const local = defineRateLimit({ name: 'local', max: 10, per: '1s', burst: 1 });

        runner.mount([defineHandler({ lane, handler: () => {}, localRateLimits: [local] })]);
        await add(lane, groups(8));
        await expect(runner.drain({ timeout: '60s' })).resolves.toMatchObject({ completed: 8 });
    });

    test.each([['with fair groups', { fairGroup: groupOf }], ['without', {}]])(
        'jobs that wait for quota, %s: the same as in a lane with limits only', async (_name, options) => {
            const rate = defineRateLimit({ name: 'rate', max: 100, per: '1s', burst: 5 });
            const hourly = defineRateLimit({ name: 'hourly', max: 1, per: '1h' });
            const soon = defineLane({ name: 'soon', globalRateLimits: () => [rate], ...options });
            const late = defineLane({ name: 'late', globalRateLimits: () => [hourly], ...options });

            runner.mount([soon, late].map(lane => defineHandler({ lane, handler: () => {} })));
            await add(soon, groups(30));
            await add(late, groups(3));

            await expect(runner.drain({ timeout: '6s' })).resolves.toMatchObject({ completed: 31 });
        },
    );
});

test('two such lanes share the slots of a process by their weights', async () => {
    const count = { heavy: 0, light: 0 };
    const [heavy, light] = ['heavy', 'light'].map(name => limited(name, { globalConcurrencyLimits: () => [wide] }));

    runner.mount([
        defineHandler({ lane: heavy, fairShareWeight: 3, handler: async () => {
            count.heavy++;
            await sleep(20);
        } }),
        defineHandler({ lane: light, handler: async () => {
            count.light++;
            await sleep(20);
        } }),
    ]);
    await add(heavy, groups(5000, 50));
    await add(light, groups(5000, 50));
    await runner.start();
    // The first turns do not know yet that both lanes have more jobs than slots
    await waitFor(() => count.heavy + count.light >= 600);
    Object.assign(count, { heavy: 0, light: 0 });
    await waitFor(() => count.heavy + count.light >= 1000);

    // 0.75 by the weights. Without them the lane with the older jobs has nearly all
    expect(count.heavy / (count.heavy + count.light)).toBeGreaterThan(0.55);
    expect(count.heavy / (count.heavy + count.light)).toBeLessThan(0.9);
});

test('a RateLimitedError: the job waits without an attempt, its key starts no job before retryAfter, others do', async () => {
    const api = defineRateLimit({ name: 'api', max: 1000, per: '1s', burst: 100 });
    const lane = defineLane({
        name: 'call', fairGroup: groupOf, globalRateLimits: ({ payload }) => [api.key(payload.k)] });
    /** @type {{ k: string, n: number, at: number }[]} */
    const starts = [];
    let limitedAt = 0;
    const fail = vi.fn().mockImplementationOnce((k) => {
        limitedAt = Date.now();
        throw new RateLimitedError({ limit: api.key(k), retryAfter: '4s' });
    });

    runner.mount([defineHandler({
        lane,
        handler: ({ payload }) => {
            starts.push({ ...payload, at: Date.now() });

            fail(payload.k);
        },
    })]);
    await runner.start();
    await add(lane, [{ g: 1, k: 'a', n: 0 }]);
    await waitFor(() => events.some(event => event.type === 'rate_limited'));
    await add(lane, [{ g: 2, k: 'a', n: 1 }, { g: 1, k: 'b', n: 2 }]);
    await waitFor(async () => (await sqlane.jobs.list({ filter: { lane, status: 'completed' } })).jobs.length === 3);

    const afterMs = (/** @type {string} */ k) => (
        starts.slice(1).filter(start => start.k === k).map(({ at }) => at - limitedAt));

    expect(afterMs('a')).toHaveLength(2);
    expect(Math.min(...afterMs('a'))).toBeGreaterThanOrEqual(3900);
    expect(Math.max(...afterMs('b'))).toBeLessThan(3900);
    await expect(database.query(`SELECT attempts FROM ${p}jobs`))
        .resolves.toStrictEqual([{ attempts: 1 }, { attempts: 1 }, { attempts: 1 }]);
    expect(errorsOf()).toStrictEqual([]);
});

test('a failed attempt frees the slots; the retry takes a turn again, and the last failure adds the failure job', async () => {
    const failed = limited('work_failed', { fairGroup: (/** @type {any} */ { payload }) => String(payload.job.payload.g),
        globalConcurrencyLimits: () => [shared] });
    const lane = limited('work', { maxAttempts: 2, failureLane: failed });
    let attempts = 0;
    let failures = 0;

    runner.mount([
        defineHandler({ lane, handler: () => {
            attempts++;
            throw new Error('broken');
        } }),
        defineHandler({ lane: failed, handler: () => {
            failures++;
        } }),
    ]);
    await add(lane, groups(30));
    await runner.start();
    await waitFor(() => failures === 30);
    expect(attempts).toBe(60);
    await waitFor(async () => !(await database.query(`SELECT job_id FROM ${p}concurrency_slots`)).length);
    expect(errorsOf()).toStrictEqual([]);
});

test('the jobs of schedules wait for the limits, and start in turns', async () => {
    const lane = limited('report');
    const keys = ['a', 'b', 'c', 'd', 'e'];
    /** @type {string[]} */
    const ran = [];
    let running = 0;
    let most = 0;

    runner.mount([
        defineHandler({
            lane,
            handler: async ({ payload }) => {
                ran.push(payload.g);
                most = Math.max(most, ++running);
                await sleep(100);
                running--;
            },
        }),
        ...keys.map(key => defineSchedule({ lane, key, timing: { every: '1s' }, payload: { g: key } })),
    ]);
    await runner.start();
    await waitFor(() => ran.length >= 15);
    expect([...new Set(ran)].toSorted()).toStrictEqual(keys);
    expect(most).toBe(3);
    expect(errorsOf()).toStrictEqual([]);
});

test('the jobs of such a lane reply', async () => {
    const replies = defineLane({ name: 'replies' });
    const requests = limited('requests');
    /** @type {any[]} */
    const got = [];

    runner.mount([
        defineHandler({ lane: requests, handler: ({ payload }) => ({ double: payload.n * 2 }) }),
        defineHandler({ lane: replies, handler: ({ payload }) => {
            got.push([payload.correlation.n, payload.outcome, payload.result?.double]);
        } }),
    ]);
    await sqlane.enqueueMany({
        connection: testAdapter.pool, lane: requests,
        jobs: groups(20).map(payload => ({ payload, replyTo: { lane: replies, correlation: payload } })),
    });
    await runner.start();
    await waitFor(() => got.length === 20);
    expect(got.toSorted(([a], [b]) => a - b)).toStrictEqual(groups(20).map(({ n }) => [n, 'result', n * 2]));
    expect(errorsOf()).toStrictEqual([]);
});

test('the cleanup deletes the rows of keys and lanes that no turn used for a day, and only them', async () => {
    const lane = limited('work');
    const store = createStore(testAdapter.adapter, p);
    const rows = async () => [
        (await database.query(`SELECT limit_key FROM ${p}limit_turns ORDER BY limit_key`)).map(row => row.limit_key),
        (await database.query(`SELECT limit_key FROM ${p}limit_lanes ORDER BY limit_key`)).map(row => row.limit_key),
    ];
    const ago = { mysql: 'UTC_TIMESTAMP(3) - INTERVAL 25 HOUR', postgres: 'now() - interval \'25 hours\'' }[database.family];
    let ran = 0;

    runner.mount([defineHandler({ lane, handler: async () => {
        ran++;
        await sleep(10);
    } })]);
    await add(lane, groups(30));
    await runner.start();
    await waitFor(() => ran === 30);
    await expect(store.deleteIdleTurns(10)).resolves.toBe(0);

    const [keys] = await rows();

    expect(keys).toContain('shared');

    // Old rows: more than a batch. The one of the shared key was used now
    for (let n = 0; n < 15; n++) {
        // oxlint-disable-next-line no-await-in-loop -- one after the other
        await database.query(`INSERT INTO ${p}limit_turns (limit_key, used_at) VALUES ('old:${n}', ${ago})`);
        // oxlint-disable-next-line no-await-in-loop -- the same
        await database.query(`INSERT INTO ${p}limit_lanes (limit_key, lane, seen_at) VALUES ('old:${n}', 'gone', ${ago})`);
    }

    await expect(store.deleteIdleTurns(10)).resolves.toBe(20);
    await expect(store.deleteIdleTurns(10)).resolves.toBe(10);
    await expect(rows().then(([left]) => left)).resolves.toStrictEqual(keys);

    // The row of a key in use goes too when it is old: the next turn creates it again. Not at once: the last turns of
    // the runner may still hold some, and the delete passes over these
    await waitFor(async () => {
        await database.query(`UPDATE ${p}limit_turns SET used_at = ${ago}`);
        await store.deleteIdleTurns(100);

        return (await rows())[0].length === 0;
    });
    await add(lane, groups(30));
    await waitFor(() => ran === 60);
    expect(errorsOf()).toStrictEqual([]);
});

test('the deletes of idle rows wait for no row that a turn holds, however few rows there are', async () => {
    const store = createStore(testAdapter.adapter, p);
    const { now, ago, long } = {
        mysql: { now: 'UTC_TIMESTAMP(6)', ago: 'UTC_TIMESTAMP(6) - INTERVAL 25 HOUR', long: 'UTC_TIMESTAMP(6) + INTERVAL 1 HOUR' },
        postgres: { now: 'now()', ago: 'now() - interval \'25 hours\'', long: 'now() + interval \'1 hour\'' },
    }[database.family];
    const turn = await testAdapter.connect();

    const idle = Array.from({ length: 14 }, (_, n) => `t${n}`);

    await database.query(`INSERT INTO ${p}rate_limits (limit_key, tat)
        VALUES ('@c', ${long}), ('@held', ${ago}), ${idle.map(key => `('@${key}', ${ago})`).join(', ')}`);
    await database.query(`INSERT INTO ${p}limit_turns (limit_key, used_at)
        VALUES ('c', ${now}), ('held', ${ago}), ${idle.map(key => `('${key}', ${ago})`).join(', ')}`);
    await turn.begin();

    for (const [table, keys] of [['rate_limits', ['@c', '@held']], ['limit_turns', ['c', 'held']]]) {
        for (const key of keys) {
            // oxlint-disable-next-line no-await-in-loop -- one after the other
            await turn.execute(`SELECT limit_key FROM ${p}${table} WHERE limit_key = '${key}' FOR UPDATE`);
        }
    }

    try {
        const deleted = Promise.all([store.deleteIdleRateKeys(100), store.deleteIdleTurns(100)]);

        await expect(Promise.race([deleted, sleep(20_000, 'waits')])).resolves.toStrictEqual([14, 14]);
    } finally {
        await turn.rollback();
        await turn.release();
    }

    await expect(store.deleteIdleRateKeys(100)).resolves.toBe(1);
});
