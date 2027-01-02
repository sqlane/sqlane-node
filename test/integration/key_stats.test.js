// sqlane.jobs.keyStats(): the keys with blocked jobs, or with held or lingering slots, on each database. Through the
// public API where it is cheap; raw SQL for the states that take time or volume (the convention of the store tests).
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, inject, test } from 'vitest';
import {
    createSqlane,
    defineConcurrencyLimit,
    defineLane,
    defineRateLimit,
    InvalidParamsError,
} from '../../src/index.js';
import { createTestAdapter } from './helpers/test_adapter.js';
import { connectTestDatabase } from '../support/test_database.js';
import { handle, runnerOf, testLane } from '../support/runners.js';

/** @typedef {import('../../src/types.js').Sqlane<any>} Sqlane */

/** Fast timers: the tests wait milliseconds, not minutes */
const TIMINGS = { leaseMs: 5000, renewIntervalMs: 500, recoveryIntervalMs: 60_000 };

/** @type {Record<'mysql' | 'postgres', (p: string) => string>} The index of 0008, dropped by hand */
const DROP_JOBS_LIST_SQL = {
    mysql: p => `ALTER TABLE ${p}jobs DROP KEY ${p}jobs_list`,
    postgres: p => `DROP INDEX ${p}jobs_list`,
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
 * @returns {string} A table prefix of its own.
 */
function nextPrefix() {
    prefixCount++;

    return `${database.tablePrefix}${prefixCount}_`;
}

/**
 * A sqlane instance on the tables of a prefix.
 * @param {string} p
 * @param {Record<string, unknown>} [options]
 * @returns {Sqlane}
 */
function sqlaneOn(p, options = {}) {
    const sqlane = createSqlane(/** @type {any} */ ({
        adapter: testAdapter.adapter,
        tablePrefix: p,
        pollInterval: '100ms',
        timings: TIMINGS,
        ...options,
    }));

    instances.push(sqlane);

    return sqlane;
}

/**
 * A migrated instance on tables of its own.
 * @param {Record<string, unknown>} [options]
 * @returns {Promise<{ sqlane: Sqlane, p: string }>}
 */
async function fresh(options = {}) {
    const p = nextPrefix();
    const sqlane = sqlaneOn(p, options);

    await sqlane.schema.migrate();

    return { sqlane, p };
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
 * @returns {string} SQL: the database time minus `?` milliseconds (negative: ahead).
 */
function msAgo() {
    return database.family === 'postgres'
        ? `clock_timestamp() - (? * interval '1 millisecond')`
        : 'UTC_TIMESTAMP(6) - INTERVAL (? * 1000) MICROSECOND';
}

/**
 * @returns {string} SQL: one database time for all the rows of a statement.
 */
function statementTime() {
    return database.family === 'postgres' ? 'statement_timestamp()' : 'UTC_TIMESTAMP(3)';
}

/**
 * @returns {Promise<number>} The database time, in epoch ms.
 */
async function dbNow() {
    const [row] = await raw(database.family === 'postgres'
        ? 'SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint AS ms'
        : 'SELECT TIMESTAMPDIFF(MICROSECOND, \'1970-01-01\', UTC_TIMESTAMP(3)) DIV 1000 AS ms');

    return Number(row.ms);
}

/** After the enqueue, as a claim that blocks a job writes it */
const LATER = inject('databaseDialect') === 'postgres'
    ? 'created_at + interval \'1 second\''
    : 'created_at + INTERVAL 1 SECOND';

/**
 * Blocks jobs on a key, due `ago` ms ago.
 * @param {string} p
 * @param {string[]} ids
 * @param {string} key The stored key: `<limit>[:<value>]`, or `@<limit>[:<value>]` for a rate key.
 * @param {number} ago
 * @returns {Promise<void>}
 */
async function block(p, ids, key, ago) {
    await raw(`UPDATE ${p}jobs SET status = 'blocked', blocked_on = ?, run_at = ${msAgo()}, updated_at = ${LATER} WHERE id IN (${
        ids.map(() => '?').join(', ')})`, [key, ago, ...ids]);
}

/**
 * A slot row.
 * @param {string} p
 * @param {{ key: string, slot: number, jobId: string, heldMs: number | null, takenAgo: number }} slot `heldMs`: the
 *     linger ends this many ms from now (negative: ended); null: held by a run.
 * @returns {Promise<void>}
 */
async function insertSlot(p, { key, slot, jobId, heldMs, takenAgo }) {
    await raw(`INSERT INTO ${p}concurrency_slots (limit_key, slot, job_id, lock_token, held_until, created_at)
        VALUES (?, ?, ?, 'raw', ${heldMs === null ? 'NULL' : msAgo()}, ${msAgo()})`,
    [key, slot, jobId, ...(heldMs === null ? [] : [-heldMs]), takenAgo]);
}

/**
 * Sets the tat of a rate key `ago` ms ago (negative: ahead).
 * @param {string} p
 * @param {string} key
 * @param {number} ago
 * @returns {Promise<void>}
 */
async function setTat(p, key, ago) {
    await raw(database.family === 'postgres'
        ? `INSERT INTO ${p}rate_limits (limit_key, tat) VALUES (?, ${msAgo()})
           ON CONFLICT (limit_key) DO UPDATE SET tat = EXCLUDED.tat`
        : `INSERT INTO ${p}rate_limits (limit_key, tat) VALUES (?, ${msAgo()})
           ON DUPLICATE KEY UPDATE tat = VALUES(tat)`, [key, ago]);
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
 * Jobs of a lane, with global limits from their definition or from their enqueue options.
 * @param {Sqlane} sqlane
 * @param {import('../../src/types.js').LaneDefinition | string} lane A definition, or the name of a lane of the tests.
 * @param {number} count
 * @param {import('../../src/types.js').EnqueueSettings} options
 * @returns {Promise<string[]>}
 */
async function enqueued(sqlane, lane, count, options) {
    const jobs = Array.from({ length: count }, () => ({ payload: {}, ...options }));
    const definition = typeof lane === 'string' ? testLane(lane) : lane;
    const results = await sqlane.enqueueMany({ connection: testAdapter.pool, lane: definition, jobs });

    return results.map(({ id }) => id);
}

const ORDER = defineConcurrencyLimit({ name: 'order', max: 2 });

/**
 * @param {import('../../src/types.js').KeyStats[]} keys
 * @returns {string[]} The stored key of each: `<limit>[:<key>]`, `@<limit>[:<key>]` for a rate key.
 */
function storedKeys(keys) {
    return keys.map((key) => {
        if (key.type !== 'rate') {
            return key.key === null ? key.limit : `${key.limit}:${key.key}`;
        }

        return key.key === null ? `@${key.limit}` : `@${key.limit}:${key.key}`;
    });
}

describe('keyStats', () => {
    test('nothing blocked or held: an empty page, before start() and after close()', async () => {
        const { sqlane } = await fresh();

        await expect(sqlane.jobs.keyStats()).resolves.toStrictEqual({ keys: [], truncated: false });
        await sqlane.close();
        await expect(sqlane.jobs.keyStats()).resolves.toStrictEqual({ keys: [], truncated: false });
    });

    test('a concurrency key with a running holder and two blocked jobs', async () => {
        const { sqlane } = await fresh();
        const one = defineConcurrencyLimit({ name: 'one', max: 1 });
        const sync = defineLane({ name: 'sync', timeout: '10s', globalConcurrencyLimits: () => [one.key('a')] });
        const { promise, resolve } = Promise.withResolvers();
        /** @type {Date[]} */
        const started = [];

        runnerOf(sqlane).mount([handle(sync, ({ job }) => {
            started.push(job.startedAt);

            return promise;
        })]);
        await runnerOf(sqlane).start();
        await sqlane.enqueue({ connection: testAdapter.pool, lane: sync, payload: {} });
        await waitFor(() => started.length === 1);

        const blocked = await enqueued(sqlane, sync, 2, {});

        await waitFor(async () => (await sqlane.jobs.list({ filter: { lane: 'sync', status: 'blocked' } })).jobs.length === 2);

        const before = await dbNow();
        const { keys, truncated } = /** @type {{ keys: any[], truncated: boolean }} */ (await sqlane.jobs.keyStats());
        const after = await dbNow();
        const heads = await Promise.all(blocked.map(id => sqlane.jobs.get({ jobId: id })));
        const headRunAt = Math.min(...heads.map(job => Number(job?.runAt)));

        resolve(undefined);
        expect(truncated).toBe(false);
        expect(keys).toStrictEqual([{
            type: 'concurrency',
            limit: 'one', key: 'a',
            max: 1,
            held: 1,
            lingering: 0,
            blocked: 2,
            blockedTruncated: false,
            oldestBlockedAgeMs: expect.any(Number),
            oldestHeldAgeMs: expect.any(Number),
        }]);
        // Bounds by the database time read before and after the call, ±1 ms
        expect(keys[0].oldestHeldAgeMs).toBeGreaterThanOrEqual(before - Number(started[0]) - 1);
        expect(keys[0].oldestHeldAgeMs).toBeLessThanOrEqual(after - Number(started[0]) + 1);
        expect(keys[0].oldestBlockedAgeMs).toBeGreaterThanOrEqual(before - headRunAt - 1);
        expect(keys[0].oldestBlockedAgeMs).toBeLessThanOrEqual(after - headRunAt + 1);
    });

    test('a lingering slot counts; an ended one does not; an orphan slot counts as held', async () => {
        const { sqlane, p } = await fresh();
        const [job] = await enqueued(sqlane, 'sync', 1, { globalConcurrencyLimits: [ORDER.key('a')] });

        await insertSlot(p, { key: 'order:a', slot: 0, jobId: job, heldMs: 60_000, takenAgo: 5000 });
        await insertSlot(p, { key: 'order:a', slot: 1, jobId: job, heldMs: -1000, takenAgo: 9000 });
        // An orphan: no running job holds it
        await insertSlot(p, { key: 'order:b', slot: 0, jobId: 'gone', heldMs: null, takenAgo: 1000 });
        // A key whose only slot is an ended linger: not listed
        await insertSlot(p, { key: 'order:c', slot: 0, jobId: job, heldMs: -1000, takenAgo: 3000 });

        const keys = /** @type {any[]} */ ((await sqlane.jobs.keyStats({ orderBy: 'held' })).keys);

        expect(storedKeys(keys)).toStrictEqual(['order:a', 'order:b']);

        expect(keys).toMatchObject([
            { type: 'concurrency', limit: 'order', key: 'a', held: 0, lingering: 1, blocked: 0, max: 2,
                oldestBlockedAgeMs: null },
            { type: 'concurrency', limit: 'order', key: 'b', held: 1, lingering: 0, blocked: 0, max: null },
        ]);
        expect(keys[0].oldestHeldAgeMs).toBeGreaterThanOrEqual(4999);
        expect(keys[0].oldestHeldAgeMs).toBeLessThan(9000);
    });

    test('a lingering slot after a release on close', async () => {
        const p = nextPrefix();
        const first = sqlaneOn(p);
        const sync = defineLane({ name: 'sync', timeout: '10s', globalConcurrencyLimits: () => [ORDER.key('a')] });

        await first.schema.migrate();
        runnerOf(first).mount([handle(sync, ({ signal }) => new Promise((resolve) => {
            signal.addEventListener('abort', resolve);
        }))]);
        await runnerOf(first).start();
        await first.enqueue({ connection: testAdapter.pool, lane: sync, payload: {} });
        await waitFor(async () => (await first.jobs.list({ filter: { lane: 'sync', status: 'running' } })).jobs.length === 1);
        await first.close({ deadline: '50ms', exitsBy: '5s' });

        await expect(first.jobs.keyStats()).resolves.toMatchObject({
            keys: [{ type: 'concurrency', limit: 'order', key: 'a', held: 0, lingering: 1, blocked: 0, max: 2 }],
        });
    });

    test('a concurrency row: the limit name and the key value; a keyless limit: key null; a value with ":" whole',
        async () => {
            const { sqlane, p } = await fresh();
            const tenant = defineConcurrencyLimit({ name: 'tenant', max: 3 });
            const whole = defineConcurrencyLimit({ name: 'whole', max: 4 });
            const [keyed] = await enqueued(sqlane, 'a', 1, { globalConcurrencyLimits: [tenant.key('a:b')] });
            const [keyless] = await enqueued(sqlane, 'b', 1, { globalConcurrencyLimits: [whole] });

            await block(p, [keyed], 'tenant:a:b', 2000);
            await block(p, [keyless], 'whole', 1000);

            const { keys } = await sqlane.jobs.keyStats();

            expect(keys).toStrictEqual([
                {
                    type: 'concurrency',
                    limit: 'tenant',
                    key: 'a:b',
                    max: 3,
                    held: 0,
                    lingering: 0,
                    blocked: 1,
                    blockedTruncated: false,
                    oldestBlockedAgeMs: expect.any(Number),
                    oldestHeldAgeMs: null,
                },
                {
                    type: 'concurrency',
                    limit: 'whole',
                    key: null,
                    max: 4,
                    held: 0,
                    lingering: 0,
                    blocked: 1,
                    blockedTruncated: false,
                    oldestBlockedAgeMs: expect.any(Number),
                    oldestHeldAgeMs: null,
                },
            ]);
            await expect(sqlane.jobs.get({ jobId: keyed })).resolves.toMatchObject({
                status: 'blocked',
                blockedOn: { type: 'concurrency', limit: 'tenant', key: 'a:b' },
                globalConcurrencyLimits: [{ limit: 'tenant', key: 'a:b', max: 3 }],
            });
            await expect(sqlane.jobs.get({ jobId: keyless })).resolves.toMatchObject({
                status: 'blocked',
                blockedOn: { type: 'concurrency', limit: 'whole', key: null },
                globalConcurrencyLimits: [{ limit: 'whole', key: null, max: 4 }],
            });
        });

    test('max: of the oldest blocked job; else of the newest slot\'s job; null when that job is gone', async () => {
        const { sqlane, p } = await fresh();
        const two = defineConcurrencyLimit({ name: 'k', max: 2 });
        const five = defineConcurrencyLimit({ name: 'k', max: 5 });
        const [older] = await enqueued(sqlane, 'a', 1, { globalConcurrencyLimits: [two.key('x')] });
        const [newer] = await enqueued(sqlane, 'b', 1, { globalConcurrencyLimits: [five.key('x')] });

        await block(p, [older], 'k:x', 2000);
        await block(p, [newer], 'k:x', 1000);
        const blocked = /** @type {any[]} */ ((await sqlane.jobs.keyStats()).keys);

        expect(blocked).toMatchObject([{ limit: 'k', key: 'x', max: 2, blocked: 2 }]);
        // The oldest of the two blocked jobs
        expect(blocked[0].oldestBlockedAgeMs).toBeGreaterThanOrEqual(1999);

        // Nothing blocked: the job of the newest slot
        const [oldHolder] = await enqueued(sqlane, 'c', 1, { globalConcurrencyLimits: [two.key('y')] });
        const [newHolder] = await enqueued(sqlane, 'd', 1, { globalConcurrencyLimits: [five.key('y')] });

        await insertSlot(p, { key: 'k:y', slot: 0, jobId: oldHolder, heldMs: null, takenAgo: 3000 });
        await insertSlot(p, { key: 'k:y', slot: 1, jobId: newHolder, heldMs: null, takenAgo: 1000 });

        const keys = /** @type {any[]} */ ((await sqlane.jobs.keyStats({ orderBy: 'held' })).keys);

        expect(keys.find(key => `${key.limit}:${key.key}` === 'k:y')).toMatchObject({ max: 5, held: 2 });

        // Two slots taken at one time: the higher job id
        const [first] = await enqueued(sqlane, 'e', 1, { globalConcurrencyLimits: [five.key('z')] });
        const [second] = await enqueued(sqlane, 'f', 1, { globalConcurrencyLimits: [two.key('z')] });

        await insertSlot(p, { key: 'k:z', slot: 0, jobId: first, heldMs: null, takenAgo: 1000 });
        await insertSlot(p, { key: 'k:z', slot: 1, jobId: second, heldMs: null, takenAgo: 1000 });
        await raw(`UPDATE ${p}concurrency_slots SET created_at = ${statementTime()} WHERE limit_key = 'k:z'`);

        const tied = /** @type {any[]} */ ((await sqlane.jobs.keyStats({ orderBy: 'held' })).keys);

        // ULIDs of one process grow: the second job has the higher id
        expect([second, first].toSorted()).toStrictEqual([first, second]);
        expect(tied.find(key => `${key.limit}:${key.key}` === 'k:z')).toMatchObject({ max: 2, held: 2 });

        // The newest slot's job is removed (its slot stays): null
        await sqlane.jobs.remove({ connection: testAdapter.pool, jobIds: [newHolder] });

        const after = /** @type {any[]} */ ((await sqlane.jobs.keyStats({ orderBy: 'held' })).keys);

        expect(after.find(key => `${key.limit}:${key.key}` === 'k:y')).toMatchObject({ max: null });
    });

    test('a rate key with blocked jobs: its limit, key and next start; 0 once its time has come', async () => {
        const { sqlane, p } = await fresh();
        const api = defineRateLimit({ name: 'api', max: 1, per: '2s' });
        const keyed = await enqueued(sqlane, 'call', 2, { globalRateLimits: [api.key('t1')] });
        const whole = await enqueued(sqlane, 'all', 1, { globalRateLimits: [api] });

        await block(p, keyed, '@api:t1', 1000);
        await block(p, whole, '@api', 500);
        await setTat(p, '@api:t1', -10_000);

        const keys = /** @type {any[]} */ ((await sqlane.jobs.keyStats()).keys);

        expect(keys).toStrictEqual([
            {
                type: 'rate',
                limit: 'api',
                key: 't1',
                blocked: 2,
                blockedTruncated: false,
                oldestBlockedAgeMs: expect.any(Number),
                nextStartInMs: expect.any(Number),
            },
            {
                type: 'rate',
                limit: 'api',
                key: null,
                blocked: 1,
                blockedTruncated: false,
                oldestBlockedAgeMs: expect.any(Number),
                // No row: no debt
                nextStartInMs: 0,
            },
        ]);
        expect(keys[0].nextStartInMs).toBeGreaterThan(5000);
        expect(keys[0].nextStartInMs).toBeLessThanOrEqual(10_000);
        expect(keys[0].oldestBlockedAgeMs).toBeGreaterThanOrEqual(999);

        await setTat(p, '@api:t1', 100);
        await expect(sqlane.jobs.keyStats({ type: 'rate' })).resolves.toMatchObject({
            keys: [{ key: 't1', nextStartInMs: 0 }, { key: null, nextStartInMs: 0 }],
        });
    });

    test('the next start of a rate key by its own settings: a burst, a cost; 0 within the allowance', async () => {
        const { sqlane, p } = await fresh();
        const bursty = defineRateLimit({ name: 'bursty', max: 3, per: '3s', burst: 3 });
        const points = defineRateLimit({ name: 'points', max: 4, per: '4s', burst: 4 });
        const [ahead] = await enqueued(sqlane, 'a', 1, { globalRateLimits: [bursty.key('x')] });
        const [within] = await enqueued(sqlane, 'b', 1, { globalRateLimits: [bursty.key('y')] });
        const [costly] = await enqueued(sqlane, 'c', 1, { globalRateLimits: [points.key('z', { cost: 2 })] });

        await block(p, [ahead], '@bursty:x', 1000);
        await block(p, [within], '@bursty:y', 1000);
        await block(p, [costly], '@points:z', 1000);

        /**
         * Sets the tat of a key, then reads its next start at once: the debt shrinks with the time between them.
         * @param {string} key
         * @param {number} debtMs
         * @returns {Promise<number>}
         */
        const nextStartOf = async (key, debtMs) => {
            await setTat(p, key, -debtMs);

            const keys = /** @type {any[]} */ ((await sqlane.jobs.keyStats({ type: 'rate' })).keys);

            return keys.find(entry => `@${entry.limit}:${entry.key}` === key).nextStartInMs;
        };
        // The debt minus the allowance: (burst − cost) × per / max
        const next = {
            'bursty:x': await nextStartOf('@bursty:x', 2500),
            'bursty:y': await nextStartOf('@bursty:y', 1000),
            'points:z': await nextStartOf('@points:z', 3000),
        };

        // 2.5 s − 2 × 1 s
        expect(next['bursty:x']).toBeGreaterThan(400);
        expect(next['bursty:x']).toBeLessThanOrEqual(500);
        // 1 s − 2 s: within the allowance
        expect(next['bursty:y']).toBe(0);
        // 3 s − (4 − 2) × 1 s
        expect(next['points:z']).toBeGreaterThan(900);
        expect(next['points:z']).toBeLessThanOrEqual(1000);
    });

    test('orderBy blocked: the oldest blocked job first; ties by the stored key in byte order', async () => {
        const { sqlane, p } = await fresh();
        const ids = await enqueued(sqlane, 'a', 6, {});

        await block(p, [ids[0]], 'b:1', 1000);
        await block(p, [ids[1]], 'a:1', 3000);
        // A newer job of a:1: its oldest one ranks it
        await block(p, [ids[5]], 'a:1', 500);
        await block(p, [ids[2]], '@r:1', 2000);
        // Two keys due at one time: in byte order, `@` first
        await raw(`UPDATE ${p}jobs SET status = 'blocked', updated_at = ${LATER}, blocked_on = CASE id WHEN ? THEN 'c:1' ELSE '@q' END,
            run_at = (SELECT run_at FROM (SELECT run_at FROM ${p}jobs WHERE id = ?) AS t) WHERE id IN (?, ?)`,
        [ids[3], ids[0], ids[3], ids[4]]);
        // Rows of the held keys only: they come after the blocked ones
        await insertSlot(p, { key: 'z:1', slot: 0, jobId: 'x', heldMs: null, takenAgo: 60_000 });

        const { keys } = await sqlane.jobs.keyStats();

        expect(storedKeys(keys)).toStrictEqual(['a:1', '@r:1', '@q', 'b:1', 'c:1', 'z:1']);
    });

    test('orderBy held: the held keys by their oldest slot, then the other concurrency keys, then the rate keys',
        async () => {
            const { sqlane, p } = await fresh();
            const ids = await enqueued(sqlane, 'a', 8, {});

            await block(p, [ids[0]], '@r', 9000);
            await block(p, [ids[1]], 'blocked:1', 8000);
            await block(p, [ids[2]], 'both:1', 1000);
            // In the tiers without slots, by age, against the order of the keys
            await block(p, [ids[3]], 'blk:a', 1000);
            await block(p, [ids[4]], 'blk:b', 5000);
            await block(p, [ids[5]], '@ra', 1000);
            await block(p, [ids[6]], '@rb', 5000);
            await insertSlot(p, { key: 'held:1', slot: 0, jobId: 'x', heldMs: null, takenAgo: 2000 });
            await insertSlot(p, { key: 'both:1', slot: 0, jobId: 'y', heldMs: null, takenAgo: 5000 });
            // Tier 0 by the oldest slot, against the order of the keys and of the blocked jobs: m:1 also has the
            // oldest blocked job of all
            await insertSlot(p, { key: 'a:1', slot: 0, jobId: 'x', heldMs: null, takenAgo: 1000 });
            await insertSlot(p, { key: 'z:1', slot: 0, jobId: 'x', heldMs: null, takenAgo: 6000 });
            await insertSlot(p, { key: 'm:1', slot: 0, jobId: 'x', heldMs: null, takenAgo: 3000 });
            await block(p, [ids[7]], 'm:1', 20_000);

            const { keys } = await sqlane.jobs.keyStats({ orderBy: 'held' });

            expect(storedKeys(keys))
                .toStrictEqual(['z:1', 'both:1', 'm:1', 'held:1', 'a:1', 'blocked:1', 'blk:b', 'blk:a', '@r', '@rb', '@ra']);
            await expect(sqlane.jobs.keyStats({ type: 'rate', orderBy: 'held' })).rejects.toThrow(InvalidParamsError);
        });

    test('type filters the keys', async () => {
        const { sqlane, p } = await fresh();
        const ids = await enqueued(sqlane, 'a', 2, {});

        await block(p, [ids[0]], '@r', 1000);
        await block(p, [ids[1]], 'c:1', 1000);

        await expect(sqlane.jobs.keyStats({ type: 'rate' })).resolves.toMatchObject({ keys: [{ type: 'rate' }] });
        await expect(sqlane.jobs.keyStats({ type: 'concurrency' })).resolves.toMatchObject({
            keys: [{ type: 'concurrency', limit: 'c', key: '1' }],
        });
    });

    test('blocked counts up to 1000: blockedTruncated above', async () => {
        const { sqlane, p } = await fresh();
        const many = await enqueued(sqlane, 'a', 1001, {});

        await block(p, many.slice(0, 1000), 'k:1000', 1000);
        await block(p, many.slice(1000), 'k:1001', 1000);
        await expect(sqlane.jobs.keyStats({ type: 'concurrency' })).resolves.toMatchObject({
            keys: [
                { limit: 'k', key: '1000', blocked: 1000, blockedTruncated: false },
                { limit: 'k', key: '1001', blocked: 1 },
            ],
        });
        await block(p, many.slice(1000), 'k:1000', 1000);
        await expect(sqlane.jobs.keyStats({ type: 'concurrency' })).resolves.toMatchObject({
            keys: [{ limit: 'k', key: '1000', blocked: 1000, blockedTruncated: true }],
        });
    });

    test('top and truncated', async () => {
        const { sqlane, p } = await fresh();
        const ids = await enqueued(sqlane, 'a', 3, {});

        await block(p, [ids[0]], 'k:1', 3000);
        await block(p, [ids[1]], 'k:2', 2000);
        await block(p, [ids[2]], 'k:3', 1000);
        await expect(sqlane.jobs.keyStats({ top: 2 })).resolves.toMatchObject({
            keys: [{ limit: 'k', key: '1' }, { limit: 'k', key: '2' }],
            truncated: true,
        });
        await expect(sqlane.jobs.keyStats({ top: 3 })).resolves.toMatchObject({ truncated: false });
        await expect(sqlane.jobs.keyStats({ top: 3 })).resolves.toHaveProperty('keys.length', 3);
    });

    test('not shown: a due job that no claim has seen; a job counts only on the key it is blocked on', async () => {
        const { sqlane, p } = await fresh();
        const other = defineConcurrencyLimit({ name: 'other', max: 1 });

        await enqueued(sqlane, 'unhandled', 1, { globalConcurrencyLimits: [ORDER.key('a')] });

        const [twoKeys] = await enqueued(sqlane, 'b', 1, { globalConcurrencyLimits: [ORDER.key('b'), other.key('b')] });

        await expect(sqlane.jobs.keyStats()).resolves.toStrictEqual({ keys: [], truncated: false });
        await block(p, [twoKeys], 'other:b', 1000);
        await expect(sqlane.jobs.keyStats()).resolves
            .toMatchObject({ keys: [{ limit: 'other', key: 'b', blocked: 1 }] });
        await expect(sqlane.jobs.keyStats()).resolves.toHaveProperty('keys.length', 1);
    });

    test('a missed unblock: a blocked job on a key with room; the recovery sweep repairs it', async () => {
        const p = nextPrefix();
        const sqlane = sqlaneOn(p);

        await sqlane.schema.migrate();

        const [job] = await enqueued(sqlane, 'unhandled', 1, { globalConcurrencyLimits: [ORDER.key('a')] });

        await block(p, [job], 'order:a', 1000);

        const { keys: [key] } = await sqlane.jobs.keyStats();

        expect(key).toMatchObject({ type: 'concurrency', limit: 'order', key: 'a', max: 2, held: 0, lingering: 0,
            blocked: 1 });

        // A process that does not handle the name sweeps: the job is pending, and the key is gone
        const sweeper = sqlaneOn(p, { timings: { ...TIMINGS, recoveryIntervalMs: 100 } });

        await runnerOf(sweeper).start();
        await waitFor(async () => (await sqlane.jobs.get({ jobId: job }))?.status === 'pending');
        await expect(sqlane.jobs.keyStats()).resolves.toStrictEqual({ keys: [], truncated: false });
    });

    test.each([
        [{ unknown: 1 }],
        [{ top: 0 }],
        [{ top: 1001 }],
        [{ top: 1.5 }],
        [{ top: '5' }],
        [{ limit: 20 }],
        [{ limit: 'ERP' }],
        [{ limit: ORDER.key('a') }],
        [{ limit: { name: 'order' } }],
        [{ limit: ORDER, type: 'rate' }],
        [{ type: 'mutex' }],
        [{ type: null }],
        [{ orderBy: 'age' }],
        [null],
        ['x'],
    ])('rejects %j with an InvalidParamsError', async (params) => {
        const { sqlane } = await fresh();

        await expect(sqlane.jobs.keyStats(/** @type {any} */ (params))).rejects.toThrow(InvalidParamsError);
    });

    test('without the index of 0008_job_list', async () => {
        const p = nextPrefix();
        const sqlane = sqlaneOn(p);

        await sqlane.schema.migrate();
        await raw(DROP_JOBS_LIST_SQL[database.family](p));

        const [job] = await enqueued(sqlane, 'a', 1, { globalConcurrencyLimits: [ORDER.key('a')] });

        await block(p, [job], 'order:a', 1000);
        await expect(sqlane.jobs.keyStats()).resolves
            .toMatchObject({ keys: [{ limit: 'order', key: 'a', blocked: 1, max: 2 }] });
    });

    test('undefined params count as absent', async () => {
        const { sqlane } = await fresh();

        await expect(sqlane.jobs.keyStats({ limit: undefined, type: undefined, top: undefined, orderBy: undefined }))
            .resolves.toStrictEqual({ keys: [], truncated: false });
        await expect(sqlane.jobs.keyStats(undefined)).resolves.toStrictEqual({ keys: [], truncated: false });
    });
});

/**
 * Blocks one job on each stored key, the first key the oldest.
 * @param {Sqlane} sqlane
 * @param {string} p
 * @param {string[]} keys
 * @returns {Promise<void>}
 */
async function blockEach(sqlane, p, keys) {
    const ids = await enqueued(sqlane, 'a', keys.length, {});

    for (const [at, key] of keys.entries()) {
        // oxlint-disable-next-line no-await-in-loop -- one key after the other
        await block(p, [ids[at]], key, 100_000 - at * 1000);
    }
}

/**
 * @param {Promise<import('../../src/types.js').JobKeyStatsResult>} result
 * @returns {Promise<string[]>} The stored keys of the result.
 */
async function keysOf(result) {
    return storedKeys((await result).keys);
}

describe('keyStats: the limit filter', () => {
    const erpTenant = defineConcurrencyLimit({ name: 'erp_tenant', max: 2 });
    const erpRate = defineRateLimit({ name: 'erp_tenant', max: 10, per: '1s' });

    test('by definition and by name, of each type: all the keys of the limit, its keyless one and its held keys too',
        async () => {
            const { sqlane, p } = await fresh();

            await blockEach(sqlane, p, ['erp_tenant:acme', 'erp_tenant', 'other:1', '@erp_tenant:acme', '@erp_tenant',
                '@other']);
            // A key that only a slot shows
            await insertSlot(p, { key: 'erp_tenant:held', slot: 0, jobId: 'x', heldMs: null, takenAgo: 1000 });

            const concurrency = ['erp_tenant:acme', 'erp_tenant', 'erp_tenant:held'];
            const rate = ['@erp_tenant:acme', '@erp_tenant'];

            await expect(keysOf(sqlane.jobs.keyStats({ limit: erpTenant }))).resolves.toStrictEqual(concurrency);
            await expect(keysOf(sqlane.jobs.keyStats({ limit: erpRate }))).resolves.toStrictEqual(rate);
            await expect(keysOf(sqlane.jobs.keyStats({ limit: 'erp_tenant', type: 'concurrency' })))
                .resolves.toStrictEqual(concurrency);
            await expect(keysOf(sqlane.jobs.keyStats({ limit: 'erp_tenant', type: 'rate' })))
                .resolves.toStrictEqual(rate);
            // A name of both types, without type: the keys of both, in one order
            await expect(keysOf(sqlane.jobs.keyStats({ limit: 'erp_tenant' }))).resolves.toStrictEqual([
                'erp_tenant:acme', 'erp_tenant', '@erp_tenant:acme', '@erp_tenant', 'erp_tenant:held',
            ]);
            await expect(sqlane.jobs.keyStats({ limit: erpTenant })).resolves.toMatchObject({
                keys: [
                    { type: 'concurrency', limit: 'erp_tenant', key: 'acme', blocked: 1 },
                    { type: 'concurrency', limit: 'erp_tenant', key: null, blocked: 1 },
                    { type: 'concurrency', limit: 'erp_tenant', key: 'held', blocked: 0, held: 1 },
                ],
                truncated: false,
            });
            await expect(sqlane.jobs.keyStats({ limit: 'other', type: 'rate' })).resolves.toMatchObject({
                keys: [{ type: 'rate', limit: 'other', key: null }],
            });
        });

    test('top cuts after the filter: 10 of the 11 keys of the limit, older keys of another limit not counted',
        async () => {
            const { sqlane, p } = await fresh();
            // The other limit's keys are the oldest: without the filter, they would take 5 of the 10 places
            const others = Array.from({ length: 5 }, (_, at) => `order:${at}`);
            const own = Array.from({ length: 11 }, (_, at) => `erp_tenant:t${String(at).padStart(2, '0')}`);

            await blockEach(sqlane, p, [...others, ...own]);

            const page = await sqlane.jobs.keyStats({ limit: erpTenant, top: 10 });

            expect(storedKeys(page.keys)).toStrictEqual(own.slice(0, 10));
            expect(page.truncated).toBe(true);
            await expect(keysOf(sqlane.jobs.keyStats({ top: 10 })))
                .resolves.toStrictEqual([...others, ...own.slice(0, 5)]);
            await expect(sqlane.jobs.keyStats({ limit: erpTenant, top: 11 }))
                .resolves.toMatchObject({ truncated: false });
            await expect(sqlane.jobs.keyStats({ limit: 'erp_tenant', top: 12 }))
                .resolves.toHaveProperty('keys.length', 11);
            await expect(sqlane.jobs.keyStats({ limit: 'order', top: 5 })).resolves.toMatchObject({ truncated: false });
            await expect(sqlane.jobs.keyStats({ limit: 'order', top: 4 })).resolves.toMatchObject({ truncated: true });
        });

    test('a name that no key uses: no key, not truncated', async () => {
        const { sqlane, p } = await fresh();

        await blockEach(sqlane, p, ['order:1', '@order']);
        await expect(sqlane.jobs.keyStats({ limit: 'nobody' })).resolves.toStrictEqual({ keys: [], truncated: false });
        await expect(sqlane.jobs.keyStats({ limit: 'nobody', top: 1 }))
            .resolves.toStrictEqual({ keys: [], truncated: false });
    });

    test('exact names: "_" is no wildcard; a name is no prefix of a longer one, of either type', async () => {
        const { sqlane, p } = await fresh();

        // `a_b` LIKE-matches `axb`; `erp` is a prefix of `erp_tenant`, `erp.x`, `erpx`; `@` keys are rate keys
        await blockEach(sqlane, p, ['axb:1', 'axb', 'a_b:1', 'erp_tenant:acme', 'erp_tenant', 'erpx:1', 'erp.x',
            'erp:1', 'erp', '@erp', '@erp_tenant:1', '@axb:1']);

        await expect(keysOf(sqlane.jobs.keyStats({ limit: 'a_b' }))).resolves.toStrictEqual(['a_b:1']);
        await expect(keysOf(sqlane.jobs.keyStats({ limit: 'axb' }))).resolves.toStrictEqual(['axb:1', 'axb', '@axb:1']);
        await expect(keysOf(sqlane.jobs.keyStats({ limit: 'erp' }))).resolves.toStrictEqual(['erp:1', 'erp', '@erp']);
        await expect(keysOf(sqlane.jobs.keyStats({ limit: 'erp', type: 'concurrency' })))
            .resolves.toStrictEqual(['erp:1', 'erp']);
        await expect(keysOf(sqlane.jobs.keyStats({ limit: 'erp', type: 'rate' }))).resolves.toStrictEqual(['@erp']);
        await expect(keysOf(sqlane.jobs.keyStats({ limit: erpTenant })))
            .resolves.toStrictEqual(['erp_tenant:acme', 'erp_tenant']);
        await expect(keysOf(sqlane.jobs.keyStats({ limit: erpRate }))).resolves.toStrictEqual(['@erp_tenant:1']);
        await expect(keysOf(sqlane.jobs.keyStats({ limit: 'erp.x' }))).resolves.toStrictEqual(['erp.x']);
    });

    test('orderBy held with the filter: the held keys of the limit first, then its other keys', async () => {
        const { sqlane, p } = await fresh();

        await blockEach(sqlane, p, ['erp_tenant:old', 'order:1', 'erp_tenant:new']);
        await insertSlot(p, { key: 'erp_tenant:slot', slot: 0, jobId: 'x', heldMs: null, takenAgo: 1000 });
        await insertSlot(p, { key: 'erp_tenant:new', slot: 0, jobId: 'y', heldMs: null, takenAgo: 5000 });
        await insertSlot(p, { key: 'order:2', slot: 0, jobId: 'z', heldMs: null, takenAgo: 9000 });

        await expect(keysOf(sqlane.jobs.keyStats({ limit: erpTenant, orderBy: 'held' }))).resolves
            .toStrictEqual(['erp_tenant:new', 'erp_tenant:slot', 'erp_tenant:old']);
        await expect(keysOf(sqlane.jobs.keyStats({ limit: 'erp_tenant', orderBy: 'held', top: 2 }))).resolves
            .toStrictEqual(['erp_tenant:new', 'erp_tenant:slot']);
        await expect(sqlane.jobs.keyStats({ limit: erpRate, orderBy: 'held' })).rejects.toThrow(InvalidParamsError);
    });
});
