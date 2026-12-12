// leaseDuration, end to end on each database: the job of a process that died runs again within the documented time;
// processes with different leases never take each other's live jobs; the keys of a stalled job stay held one lease.
// See docs/design.md › Leases and stalls.
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, expect, test } from 'vitest';
import { createSqlane, defineConcurrencyLimit, defineLane } from '../../src/index.js';
import { createTestAdapter } from './helpers/test_adapter.js';
import { connectTestDatabase } from '../support/test_database.js';
import { handle, runnerOf } from '../support/runners.js';

/** @typedef {import('../../src/types.js').Sqlane<any>} Sqlane */
/** @typedef {import('../../src/types.js').SqlaneEvent} SqlaneEvent */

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

/** @returns {string} A table prefix of its own. */
function nextPrefix() {
    prefixCount++;

    return `${database.tablePrefix}lease${prefixCount}_`;
}

/**
 * A process: an instance with a runner on the tables of a prefix.
 * @param {string} p
 * @param {Record<string, unknown>} options More options of createSqlane: `leaseDuration`, the undocumented `timings`.
 * @returns {{ sqlane: Sqlane, events: (SqlaneEvent & { at: number })[] }}
 */
function processOn(p, options) {
    /** @type {(SqlaneEvent & { at: number })[]} */
    const events = [];
    const sqlane = createSqlane(/** @type {any} */ ({
        adapter: testAdapter.adapter,
        tablePrefix: p,
        pollInterval: '100ms',
        onEvent: (/** @type {SqlaneEvent} */ event) => events.push({ ...event, at: Date.now() }),
        ...options,
    }));

    instances.push(sqlane);

    return { sqlane, events };
}

/**
 * @param {() => boolean} condition
 * @param {number} timeoutMs
 */
async function waitFor(condition, timeoutMs) {
    const until = Date.now() + timeoutMs;

    while (!condition()) {
        if (Date.now() > until) {
            throw new Error(`not within ${timeoutMs} ms`);
        }

        // oxlint-disable-next-line no-await-in-loop -- a poll
        await sleep(20);
    }
}

/**
 * A handler that runs until its signal aborts.
 * @param {{ signal: AbortSignal }} context
 * @returns {Promise<void>}
 */
function untilAborted({ signal }) {
    return new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve());
    });
}

test('leaseDuration \'10s\': the job of a process that died is due again within leaseDuration + 2.1 × C', async () => {
    const p = nextPrefix();
    const lane = defineLane({ name: 'crash' });
    const first = processOn(p, { leaseDuration: '10s' });

    await first.sqlane.schema.migrate();
    runnerOf(first.sqlane).mount([handle(lane, untilAborted)]);
    await runnerOf(first.sqlane).start();

    const { id } = await first.sqlane.enqueue({ connection: testAdapter.pool, lane, payload: {} });

    await waitFor(() => first.events.some(event => event.type === 'claimed'), 5000);

    const claimedAt = /** @type {number} */ (first.events.find(event => event.type === 'claimed')?.at);

    // Its process dies: the lease is not renewed any more
    await first.sqlane.close({ deadline: 0, mode: 'abandon' });

    const second = processOn(p, { leaseDuration: '10s' });

    runnerOf(second.sqlane).mount([handle(lane, () => {})]);
    await runnerOf(second.sqlane).start();
    await waitFor(() => second.events.some(event => event.type === 'completed'), 20_000);

    const stalled = second.events.find(event => event.type === 'stalled');
    const startedAt = /** @type {number} */ (second.events.find(event => event.type === 'claimed')?.at);

    // C = 2.5 s: the lease ends 10 s after the claim, the recovery finds it within 1.1 × C, due C later
    expect(stalled).toMatchObject({ jobId: id, delayMs: 2500 });
    expect(startedAt - claimedAt).toBeGreaterThanOrEqual(12_000);
    expect(startedAt - claimedAt).toBeLessThan(16_500);
}, 30_000);

test.each([
    ['a short lease, alive, and a long one recovering', { timings: { leaseMs: 2000, renewIntervalMs: 500 } },
        { timings: { recoveryIntervalMs: 100 } }],
    ['a long lease, alive, and a short one recovering', {},
        { timings: { leaseMs: 2000, renewIntervalMs: 500, recoveryIntervalMs: 100, stallDelayMs: 100 } }],
])('different leases: %s; no live job is taken', async (_, ownerOptions, otherOptions) => {
    const p = nextPrefix();
    const lane = defineLane({ name: 'mixed' });
    const owner = processOn(p, ownerOptions);

    await owner.sqlane.schema.migrate();
    runnerOf(owner.sqlane).mount([handle(lane, () => sleep(3000))]);
    await runnerOf(owner.sqlane).start();
    await owner.sqlane.enqueue({ connection: testAdapter.pool, lane, payload: {} });
    await waitFor(() => owner.events.some(event => event.type === 'claimed'), 5000);

    const other = processOn(p, otherOptions);

    runnerOf(other.sqlane).mount([handle(lane, () => {})]);
    await runnerOf(other.sqlane).start();
    await waitFor(() => owner.events.some(event => event.type === 'completed'), 10_000);

    expect([...owner.events, ...other.events].filter(event => ['stalled', 'lease_lost'].includes(event.type)))
        .toStrictEqual([]);
    expect(other.events.filter(event => event.type === 'claimed')).toStrictEqual([]);
}, 20_000);

test('a stalled job with a global limit: its key stays held one lease after the recovery, for it and the others',
    async () => {
        const p = nextPrefix();
        const order = defineConcurrencyLimit({ name: `order_${p}`, max: 1 });
        const lane = defineLane({ name: 'keyed', timeout: '10s', globalConcurrencyLimits: () => [order.key(1)] });
        const timings = { leaseMs: 1000, renewIntervalMs: 250, recoveryIntervalMs: 100, stallDelayMs: 100 };
        // A longer lease than the recovering process's: the linger is the recovering process's lease
        const first = processOn(p, { timings: { ...timings, leaseMs: 3000, recoveryIntervalMs: 60_000 } });

        await first.sqlane.schema.migrate();
        runnerOf(first.sqlane).mount([handle(lane, untilAborted)]);
        await runnerOf(first.sqlane).start();

        const { id } = await first.sqlane.enqueue({ connection: testAdapter.pool, lane, payload: {} });

        await waitFor(() => first.events.some(event => event.type === 'claimed'), 5000);
        await first.sqlane.enqueue({ connection: testAdapter.pool, lane, payload: {} });
        await first.sqlane.close({ deadline: 0, mode: 'abandon' });

        const second = processOn(p, { timings });

        runnerOf(second.sqlane).mount([handle(lane, () => {})]);
        await runnerOf(second.sqlane).start();
        await waitFor(() => second.events.filter(event => event.type === 'completed').length === 2, 10_000);

        const stalled = /** @type {SqlaneEvent & { at: number }} */ (second.events.find(event => event.type === 'stalled'));
        const firstStart = Math.min(...second.events.filter(event => event.type === 'claimed').map(event => event.at));

        expect(stalled).toMatchObject({ jobId: id, delayMs: 100 });
        // The linger of one lease (1 s), not the stall delay (100 ms); the clocks of the database and of the test
        // differ by a little
        expect(firstStart - stalled.at).toBeGreaterThanOrEqual(900);
        expect(firstStart - stalled.at).toBeLessThan(2500);
    }, 20_000);

test('a runner that starts after a lease ended recovers the job at once, not after its first interval', async () => {
    const p = nextPrefix();
    const lane = defineLane({ name: 'late' });
    const first = processOn(p, { leaseDuration: '10s' });

    await first.sqlane.schema.migrate();
    runnerOf(first.sqlane).mount([handle(lane, untilAborted)]);
    await runnerOf(first.sqlane).start();

    const { id } = await first.sqlane.enqueue({ connection: testAdapter.pool, lane, payload: {} });

    await waitFor(() => first.events.some(event => event.type === 'claimed'), 5000);
    await first.sqlane.close({ deadline: 0, mode: 'abandon' });
    // Past the lease of 10 s
    await sleep(11_000);

    // A recovery every 30 s: only the one at start() finds the job this soon
    const second = processOn(p, { leaseDuration: '4m' });
    const startedAt = Date.now();

    runnerOf(second.sqlane).mount([handle(lane, () => {})]);
    await runnerOf(second.sqlane).start();
    await waitFor(() => second.events.some(event => event.type === 'stalled'), 5000);

    expect(second.events.find(event => event.type === 'stalled')).toMatchObject({ jobId: id, delayMs: 30_000 });
    expect(/** @type {number} */ (second.events.find(event => event.type === 'stalled')?.at) - startedAt)
        .toBeLessThan(2000);
}, 30_000);

test('leaseDuration \'10s\': a handler that runs longer than the lease keeps its job; no other runner takes it',
    async () => {
        const p = nextPrefix();
        const lane = defineLane({ name: 'long' });
        const owner = processOn(p, { leaseDuration: '10s' });
        const other = processOn(p, { leaseDuration: '10s' });

        await owner.sqlane.schema.migrate();
        runnerOf(owner.sqlane).mount([handle(lane, () => sleep(14_000))]);
        await runnerOf(owner.sqlane).start();
        await owner.sqlane.enqueue({ connection: testAdapter.pool, lane, payload: {} });
        await waitFor(() => owner.events.some(event => event.type === 'claimed'), 5000);
        runnerOf(other.sqlane).mount([handle(lane, () => {})]);
        await runnerOf(other.sqlane).start();
        await waitFor(() => owner.events.some(event => event.type === 'completed'), 20_000);

        expect([...owner.events, ...other.events].filter(event => ['stalled', 'lease_lost'].includes(event.type)))
            .toStrictEqual([]);
        expect(other.events.filter(event => event.type === 'claimed')).toStrictEqual([]);
    }, 30_000);

test('leaseDuration \'10s\': close() in release mode, the default exitsBy: the job is due 12 s later', async () => {
    const p = nextPrefix();
    const lane = defineLane({ name: 'released' });
    const { sqlane, events } = processOn(p, { leaseDuration: '10s' });

    await sqlane.schema.migrate();
    runnerOf(sqlane).mount([handle(lane, untilAborted)]);
    await runnerOf(sqlane).start();

    const { id } = await sqlane.enqueue({ connection: testAdapter.pool, lane, payload: {} });

    await waitFor(() => events.some(event => event.type === 'claimed'), 5000);

    const closedAt = Date.now();

    await runnerOf(sqlane).close({ deadline: 0 });

    const reader = processOn(p, {});
    const job = await reader.sqlane.jobs.get({ jobId: id });

    expect(job?.status).toBe('pending');

    const dueInMs = Number(job?.runAt) - closedAt;

    // deadline (0) + leaseDuration (10 s) + 2 s
    expect(dueInMs).toBeGreaterThan(11_000);
    expect(dueInMs).toBeLessThan(13_000);
}, 20_000);
