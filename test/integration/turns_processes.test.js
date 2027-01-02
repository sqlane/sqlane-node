// Lanes with fair groups and global limits in several processes, each with other lanes: what one process does with a
// key must not cost the lanes of the others, and no limit may be passed between two statements
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, inject, test, vi } from 'vitest';
import {
    createRunner, createSqlane, defineConcurrencyLimit, defineHandler, defineLane, defineRateLimit,
} from '../../src/index.js';
import { createStore } from '../../src/store/store.js';
import { hookAdapter } from './helpers/hook_adapter.js';
import { recordingAdapter } from './helpers/statements.js';
import { createTestAdapter } from './helpers/test_adapter.js';
import { connectTestDatabase } from '../support/test_database.js';

const isPostgres = inject('databaseDialect') === 'postgres';
/** Each test waits for the thing itself, this long at most: also on a busy machine */
const PATIENCE_MS = 60_000;

vi.setConfig({ testTimeout: 90_000 });

const LATER = isPostgres ? 'now() + interval \'1 hour\'' : 'UTC_TIMESTAMP(3) + INTERVAL 1 HOUR';
const STARTED_MS = isPostgres
    ? '(extract(epoch FROM started_at) * 1000)::bigint'
    : 'TIMESTAMPDIFF(MICROSECOND, \'1970-01-01\', started_at) DIV 1000';
const NOW = isPostgres ? 'now()' : 'UTC_TIMESTAMP(3)';
/** A process that said nothing since then cannot start the job */
const GONE = isPostgres ? 'now() - interval \'1 second\'' : 'UTC_TIMESTAMP(3) - INTERVAL 1 SECOND';

/** @type {import('../support/test_database.js').TestDatabaseConnection} */
let database;
/** @type {import('./helpers/test_adapter.js').TestAdapter} */
let testAdapter;
/** @type {(() => Promise<unknown>)[]} */
const ends = [];
/** @type {unknown[]} */
let errors;
let p = '';

beforeEach(async () => {
    database = await connectTestDatabase();
    testAdapter = createTestAdapter();
    p = database.tablePrefix;
    errors = [];
    await createSqlane({ adapter: testAdapter.adapter, tablePrefix: p }).schema.migrate();
});

afterEach(async () => {
    for (const end of ends.splice(0).toReversed()) {
        // oxlint-disable-next-line no-await-in-loop -- one after the other
        await end();
    }

    await testAdapter.close();
    await database.close();
});

/**
 * A started process. By default with a poll of 1 minute: whoever is forgotten stays so.
 * @param {[import('../../src/types.js').LaneDefinition, import('../../src/types.js').Handler, object?][]} handlers
 * @param {{ adapter?: any, pollInterval?: import('../../src/types.js').Duration,
 *     timings?: object, slots?: number }} [options] `timings`: internal ones.
 * @returns {Promise<{ runner: ReturnType<typeof createRunner>, unmount: () => void }>}
 */
async function startProcess(handlers, {
    adapter = testAdapter.adapter, pollInterval = '1m', timings = {}, slots = 10,
} = {}) {
    const sqlane = createSqlane(/** @type {any} */ ({
        adapter, tablePrefix: p, pollInterval, timings,
        onEvent: (/** @type {any} */ event) => event.type === 'error' && errors.push(event.error),
    }));
    const runner = createRunner({ sqlane, localMaxConcurrency: slots });

    const { unmount } = runner.mount(
        handlers.map(([lane, handler, settings]) => defineHandler({ lane, handler, ...settings })));

    ends.push(async () => {
        await runner.close({ deadline: '2s' });
        await sqlane.close({ deadline: 0 });
    });
    await runner.start();

    return { runner, unmount };
}

const laneOf = (/** @type {string} */ name, /** @type {any} */ options) => defineLane({
    name, timeout: '5m', fairGroup: ({ payload }) => payload.g, ...options,
});
const add = async (/** @type {any} */ lane, /** @type {any[]} */ payloads, options = {}) => {
    const sqlane = createSqlane({ adapter: testAdapter.adapter, tablePrefix: p });
    const jobs = await sqlane.enqueueMany({
        connection: testAdapter.pool, lane, jobs: payloads.map(payload => ({ payload, ...options })),
    });

    return jobs.map(({ id }) => id);
};
const groups = (/** @type {number} */ count, /** @type {number} */ of) => Array.from(
    { length: count }, (_, n) => ({ g: `g${n % of}`, n }));
const waitFor = (/** @type {() => unknown} */ check) => vi.waitFor(
    async () => expect(Boolean(await check())).toBe(true), { timeout: PATIENCE_MS, interval: 10 });
const shared = (max = 1) => defineConcurrencyLimit({ name: 'shared', max });
const customer = defineConcurrencyLimit({ name: 'customer', max: 1 });
// A handler whose jobs end with the test
const untilTheEnd = () => new Promise((resolve) => {
    ends.push(async () => resolve(undefined));
});

describe('the limits', () => {
    test('a rate limit per customer beside a full shared limit: no start before its time', async () => {
        const PER_MS = 400;
        const rate = defineRateLimit({ name: 'per', max: 1, per: PER_MS, burst: 1 });
        const busy = laneOf('busy', { globalConcurrencyLimits: () => [shared()] });
        const rated = laneOf('rated', { globalRateLimits: (/** @type {any} */ { payload }) => [rate.key(payload.g)] });
        let ran = 0;

        await add(busy, groups(4000, 3));
        await add(rated, groups(200, 20));
        await Promise.all([1, 2, 3].map(() => startProcess([[busy, () => sleep(5)], [rated, () => {
            ran++;
        }]])));
        await waitFor(() => ran === 200);

        const rows = await database.query(`
            SELECT ${STARTED_MS} AS at, lag(${STARTED_MS}) OVER (PARTITION BY fair_group ORDER BY started_at) AS before_it
              FROM ${p}jobs WHERE lane = 'rated' AND started_at IS NOT NULL`);
        const gaps = rows.filter(row => row.before_it !== null).map(row => Number(row.at) - Number(row.before_it));

        expect(gaps.length).toBeGreaterThan(100);
        // The times are cut to whole ms
        expect(Math.min(...gaps)).toBeGreaterThanOrEqual(PER_MS - 1);
        expect(errors).toStrictEqual([]);
    });

    test('a raised max, while a long job of the old one holds the only slot: the new jobs start beside it', async () => {
        const [old, raised] = [1, 5].map(max => laneOf('work', { globalConcurrencyLimits: () => [shared(max)] }));
        const handle = vi.fn().mockImplementationOnce(untilTheEnd);

        await add(old, [{ g: 'a' }]);
        await startProcess([[old, handle]], { pollInterval: '500ms' });
        await waitFor(() => handle.mock.calls.length === 1);
        await add(raised, [{ g: 'b' }, { g: 'c' }]);
        await waitFor(() => handle.mock.calls.length === 3);
        expect(errors).toStrictEqual([]);
    });
});

describe('lanes of two processes on one shared limit', () => {
    const other = laneOf('other', { globalConcurrencyLimits: () => [shared()] });
    const runItsJobs = async () => {
        const handle = vi.fn();

        await add(other, groups(60, 5));
        await startProcess([[other, handle]]);
        await waitFor(() => handle.mock.calls.length === 60);
    };

    test.each([1, 4])('the jobs of one lane wait for the quotas of their customers, %i: the other lane has the limit', async (
        customers,
    ) => {
        const hourly = defineRateLimit({ name: 'hourly', max: 1, per: '1h', burst: 1 });
        const stuck = laneOf('stuck', {
            globalConcurrencyLimits: () => [shared()],
            globalRateLimits: (/** @type {any} */ { payload }) => [hourly.key(payload.g)],
        });
        const handle = vi.fn();

        await add(stuck, groups(customers * 3, customers));
        await startProcess([[stuck, handle]]);
        await waitFor(() => handle.mock.calls.length === customers);
        // Its turns see that the others wait
        await sleep(1000);
        await runItsJobs();
        expect(handle).toHaveBeenCalledTimes(customers);
    });

    test('the job of one lane waits for the slot of its customer: the other lane has the limit', async () => {
        const long = laneOf('long', { globalConcurrencyLimits: () => [customer.key('x')] });
        const stuck = laneOf('stuck', { globalConcurrencyLimits: () => [shared(), customer.key('x')] });
        const [handleLong, handle] = [vi.fn(untilTheEnd), vi.fn()];

        await add(long, [{ g: 'x' }]);
        await startProcess([[long, handleLong]]);
        await waitFor(() => handleLong.mock.calls.length === 1);
        await add(stuck, [{ g: 'x' }]);
        await startProcess([[stuck, handle]]);
        await sleep(1000);
        await runItsJobs();
        expect(handle).not.toHaveBeenCalled();
    });
});

test('a lane whose jobs come while another one keeps the shared limit busy has its part soon', async () => {
    const [first, late] = ['first', 'late'].map(name => laneOf(name, { globalConcurrencyLimits: () => [shared()] }));
    /** @type {string[]} */
    const ran = [];
    const handle = (/** @type {string} */ name) => async () => {
        ran.push(name);
        await sleep(200);
    };

    await add(first, groups(200, 5));
    await startProcess([[first, handle('first')]]);
    await waitFor(() => ran.length > 2);
    // Before its process starts: without hints, an idle one would see them a minute later
    await add(late, groups(20, 5));
    await startProcess([[late, handle('late')]]);

    const before = ran.length;

    await waitFor(() => ran.length >= before + 25);
    expect(ran.slice(before, before + 25).filter(name => name === 'late').length).toBeGreaterThan(5);
});

const counted = (/** @type {Map<string, number>} */ counts, /** @type {string} */ name, ms = 20) => async () => {
    counts.set(name, (counts.get(name) ?? 0) + 1);
    await sleep(ms);
};
const ofX = (/** @type {number} */ count) => Array.from({ length: count }, (_, n) => ({ g: 'x', n }));

describe('each lane and each group has its part, whatever its process does and the jobs before it wait for', () => {
    /** @type {Map<string, number>} */
    let counts;
    const countOf = (/** @type {string} */ name) => counts.get(name) ?? 0;

    beforeEach(() => {
        counts = new Map();
    });

    test('a lane at a busy shared limit, in a process with one slot and other work', async () => {
        const [own, busy] = ['own', 'busy'].map(name => laneOf(name, { globalConcurrencyLimits: () => [shared()] }));
        const wide = defineConcurrencyLimit({ name: 'wide', max: 100 });
        const other = laneOf('other', { globalConcurrencyLimits: () => [wide] });

        await add(own, groups(100, 3));
        await add(busy, groups(2000, 3));
        await add(other, groups(1000, 3));
        await startProcess([[own, counted(counts, 'own')], [other, counted(counts, 'other', 100)]], { slots: 1 });
        await startProcess([[busy, counted(counts, 'busy', 50)]]);
        await waitFor(() => countOf('busy') > 200);

        // It had one start, or none
        expect(countOf('own')).toBeGreaterThan(8);
        expect(countOf('other')).toBeGreaterThan(20);
    });

    test('a job with a busy shared limit and a busy limit of its customer', async () => {
        const both = laneOf('both', { globalConcurrencyLimits: () => [shared(), customer.key('x')] });
        const atShared = laneOf('at_shared', { globalConcurrencyLimits: () => [shared()] });
        const atCustomer = laneOf('at_customer', { globalConcurrencyLimits: () => [customer.key('x')] });

        await add(both, ofX(100));
        await add(atShared, groups(3000, 3));
        await add(atCustomer, ofX(3000));

        for (const [lane, name] of /** @type {const} */ ([[both, 'both'], [atShared, 'shared'], [atCustomer, 'customer']])) {
            // oxlint-disable-next-line no-await-in-loop -- one after the other
            await startProcess([[lane, counted(counts, name)]]);
        }

        await waitFor(() => countOf('both') >= 5);
        expect(countOf('shared')).toBeLessThan(1000);
    });

    test('the jobs behind older ones of their customer that wait for another key, where others start all the time', async () => {
        const token = defineConcurrencyLimit({ name: 'token', max: 1 });
        const lane = laneOf('work', { globalConcurrencyLimits: (/** @type {any} */ { payload }) => [
            shared(5), token.key(payload.t)] });
        const holder = laneOf('holder', { globalConcurrencyLimits: () => [token.key('held')] });
        const handleHolder = vi.fn(untilTheEnd);

        await add(holder, [{ g: 'z' }]);
        await startProcess([[holder, handleHolder]]);
        await waitFor(() => handleHolder.mock.calls.length === 1);
        await add(lane, Array.from({ length: 3000 }, (_, n) => ({ g: `b${n % 3}`, t: `v${n % 60}` })));
        await add(lane, Array.from({ length: 30 }, () => ({ g: 'x', t: 'held' })));
        await add(lane, Array.from({ length: 6 }, (_, n) => ({ g: 'x', t: `free${n}` })));
        await startProcess([[lane, async ({ payload }) => counted(counts, /** @type {any} */ (payload).g)()]]);
        await waitFor(() => countOf('x') === 6);
        // Before, none of them, after all of the others
        expect(countOf('b0')).toBeLessThan(900);
    });
});

describe('a slot that is kept for a job with two limits', () => {
    const other = defineConcurrencyLimit({ name: 'other', max: 1 });
    const both = laneOf('both', { globalConcurrencyLimits: () => [shared(), other] });
    const holder = laneOf('holder', { globalConcurrencyLimits: () => [shared()] });
    const plain = laneOf('plain', { globalConcurrencyLimits: () => [other] });

    /**
     * A job holds `shared`: the one of `both` waits, and `other` keeps its slot for it, for an hour from now.
     * @returns {Promise<any>}
     */
    async function keepForAnHour() {
        const ran = { both: 0, plain: 0 };
        const { promise: held, resolve: free } = Promise.withResolvers();

        ends.push(async () => free(undefined));
        await add(holder, groups(1, 1));
        await startProcess([[holder, () => held]]);
        await waitFor(async () => (await database.query(`SELECT 1 FROM ${p}concurrency_slots`)).length === 1);

        const [id] = await add(both, groups(1, 1));
        const process = await startProcess([[both, () => {
            ran.both++;
        }]]);
        const ofJob = `WHERE kept_for = '${id}'`;

        // Its process goes on to say that it lives. Again, if it was too slow for the first time
        await waitFor(async () => {
            await database.query(`UPDATE ${p}limit_turns
                SET kept_from = ${NOW}, kept_seen_at = ${NOW}, kept_until = ${LATER} ${ofJob} AND kept_seen_at < ${GONE}`);

            return (await database.query(
                `SELECT 1 FROM ${p}limit_turns ${ofJob} AND kept_seen_at > kept_from AND kept_until > ${NOW}`)).length === 2;
        });
        await add(plain, groups(1, 1));
        await startProcess([[plain, () => {
            ran.plain++;
        }]]);

        return { ran, process, free, id };
    }

    test('the last of its limits gets free: it starts, and the slot goes to the others after it', async () => {
        const { ran, free } = await keepForAnHour();

        free(undefined);
        await waitFor(() => ran.both + ran.plain === 2);
        await expect(database.query(`SELECT 1 FROM ${p}limit_turns WHERE kept_for IS NOT NULL`)).resolves.toStrictEqual([]);
        expect(errors).toStrictEqual([]);
    });

    test.each(/** @type {[string, (kept: any, sqlane: any) => unknown][]} */ ([
        ['the job is cancelled', ({ id }, sqlane) => (
            sqlane.jobs.cancel({ connection: testAdapter.pool, jobIds: [id] }))],
        ['its lane is paused', (_kept, sqlane) => (
            sqlane.lanes.pauseGlobally({ connection: testAdapter.pool, lane: both }))],
        ['its lane is unmounted', ({ process }) => process.unmount()],
        ['its process ends', ({ process }) => process.runner.close({ deadline: '2s' })],
    ]))('%s: the others have the slot at once', async (_name, end) => {
        const kept = await keepForAnHour();

        await end(kept, createSqlane({ adapter: testAdapter.adapter, tablePrefix: p }));
        await waitFor(() => kept.ran.plain === 1);
        expect(kept.ran.both).toBe(0);
        expect(errors).toStrictEqual([]);
    });
});

describe('between the statements of a turn', () => {
    const FIRST_LOCK = /locked AS \(|turn:jobs|turn:slots/u;
    const own = laneOf('own', { globalConcurrencyLimits: (/** @type {any} */ { payload }) => [customer.key(payload.g)] });

    test('a chosen job ran elsewhere, failed, and waits for its retry: it does not start before', async () => {
        const { adapter, beforeStatement } = hookAdapter(testAdapter.adapter);
        /** @type {number[]} */
        const ran = [];

        const [id] = await add(own, [{ g: 'a', n: 1 }]);

        beforeStatement(FIRST_LOCK, () => database.query(
            `UPDATE ${p}jobs SET run_at = ${LATER}, attempts = 1 WHERE id = '${id}'`));
        await startProcess([[own, ({ payload }) => {
            ran.push(payload.n);
        }]], { adapter, pollInterval: '500ms' });
        await add(own, [{ g: 'b', n: 2 }]);
        await waitFor(() => ran.includes(2));
        expect(ran).toStrictEqual([2]);
        await waitFor(async () => !(await database.query(`SELECT slot FROM ${p}concurrency_slots`)).length);
        await expect(database.query(`SELECT status FROM ${p}jobs WHERE run_at > ${NOW}`))
            .resolves.toStrictEqual([{ status: 'pending' }]);
    });

    test('a job to move to its key waits for its retry by now: it stays, and is not blocked', async () => {
        const store = createStore(hookAdapter(testAdapter.adapter).adapter, p);
        const [id] = await add(own, [{ g: 'a' }]);
        const move = {
            status: /** @type {const} */ ('pending'), lane: 'own', place: '', group: 'a', key: 'customer:a', home: false,
            most: 10,
        };

        await expect(store.moveJobs([move])).resolves.toMatchObject({ moved: 1 });
        await database.query(`UPDATE ${p}jobs SET status = 'pending', blocked_on = NULL WHERE id = '${id}'`);

        const { adapter, beforeStatement } = hookAdapter(testAdapter.adapter);

        beforeStatement(/turn:lock_moved|picked AS MATERIALIZED/u, () => database.query(
            `UPDATE ${p}jobs SET run_at = ${LATER}`));
        await expect(createStore(adapter, p).moveJobs([move])).resolves.toMatchObject({ moved: 0 });
        await expect(database.query(`SELECT status, blocked_on FROM ${p}jobs`))
            .resolves.toStrictEqual([{ status: 'pending', blocked_on: null }]);
    });

    test('a job gets due between the reads of a turn: it starts, though nobody wakes the process again', async () => {
        const { adapter, beforeStatement } = hookAdapter(testAdapter.adapter);
        const handle = vi.fn();

        await add(own, [{ g: 'a' }], { delay: '1500ms' });
        // MySQL and MariaDB: one connection is late
        beforeStatement(/turn:scout/u, () => sleep(2500));
        await startProcess([[own, handle]], { adapter });
        await waitFor(() => handle.mock.calls.length === 1);
        expect(errors).toStrictEqual([]);
    });
});

test('the slot of a job that lost its lease belongs to another one by now: its completion leaves it', async () => {
    const store = createStore(testAdapter.adapter, p);
    const lane = laneOf('work', { globalConcurrencyLimits: () => [shared(2)] });
    const [late, holder, last] = await add(lane, groups(3, 3));

    // Of one process: `late` ran by the token t1 in slot 0, lost its lease, and waits again. A later turn (t2) gave the
    // slots to the other two
    for (const [id, slot] of [[holder, 0], [last, 1]]) {
        // oxlint-disable-next-line no-await-in-loop -- one after the other
        await database.query(`UPDATE ${p}jobs SET status = 'running', lock_token = 't2', locked_until = ${LATER},
            started_at = ${NOW}, blocked_on = NULL WHERE id = '${id}'`);
        // oxlint-disable-next-line no-await-in-loop -- the same
        await database.query(`INSERT INTO ${p}concurrency_slots (limit_key, slot, job_id, lock_token, created_at)
            VALUES ('shared', ${slot}, '${id}', 't2', ${NOW})`);
    }

    await store.completeJobs([[late, 't1', 0], [last, 't2', 1]].map(([id, lockToken, slot]) => /** @type {any} */ ({
        id, lockToken, lane: 'work', limits: [{ key: 'shared', max: 2, slot }], rateLimits: [], resultJson: null,
    })));
    await expect(database.query(`SELECT job_id FROM ${p}concurrency_slots`)).resolves.toStrictEqual([{ job_id: holder }]);
});

test('a job of tomorrow at a shared limit: an idle process does not look for it', async () => {
    /** @type {import('./helpers/statements.js').Statement[]} */
    const statements = [];
    const lane = laneOf('work', { globalConcurrencyLimits: () => [shared()] });

    await add(lane, [{ g: 'a' }], { delay: '1d' });
    await startProcess([[lane, () => {}]], { adapter: recordingAdapter(testAdapter.adapter, statements) });
    await sleep(1500);

    const before = statements.length;

    await sleep(3000);
    // A look now and then is fine. With the fault, PostgreSQL got over 20
    expect(statements.length - before).toBeLessThanOrEqual(8);
});

test('a lane with limits only, alone: a blocked job that the app holds when its key gets free starts soon after', async () => {
    const limited = defineLane({ name: 'limited', timeout: '5m', globalConcurrencyLimits: () => [shared()] });
    /** @type {(() => void)[]} */
    const running = [];
    const ids = await add(limited, [{ n: 0 }, { n: 1 }]);

    // No sweep: it would find the job too
    await startProcess([[limited, () => new Promise((resolve) => {
        running.push(() => resolve(undefined));
    })]], { timings: { recoveryIntervalMs: 1e9 } });
    ends.push(async () => {
        for (const end of running) {
            end();
        }
    });
    await waitFor(async () => (await database.query(`SELECT id FROM ${p}jobs WHERE status = 'blocked'`)).length === 1);

    const app = await testAdapter.connect();

    await app.begin();
    await app.execute(`SELECT id FROM ${p}jobs WHERE id = '${ids[1]}' FOR UPDATE`);

    try {
        running[0]();
        await waitFor(async () => !(await database.query(`SELECT slot FROM ${p}concurrency_slots`)).length);
        // The unblock passed over it
        await sleep(300);
    } finally {
        await app.rollback();
        app.release();
    }

    await waitFor(() => running.length === 2);
    expect(errors).toStrictEqual([]);
});
