// Lanes with fair groups and global limits (turns.js): what only a database shows
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, inject, test, vi } from 'vitest';
import { createRunner, createSqlane, defineConcurrencyLimit, defineHandler, defineLane, defineRateLimit } from '../../src/index.js';
import { hookAdapter } from './helpers/hook_adapter.js';
import { recordingAdapter } from './helpers/statements.js';
import { createTestAdapter } from './helpers/test_adapter.js';
import { readTurn } from '../../src/store/postgres_turns.js';
import { connectTestDatabase } from '../support/test_database.js';

// Each test waits for the thing itself, also on a busy machine
vi.setConfig({ testTimeout: 90_000 });

/** @type {import('../support/test_database.js').TestDatabaseConnection} */
let database;
/** @type {import('./helpers/test_adapter.js').TestAdapter} */
let testAdapter;
/** @type {(() => Promise<unknown>)[]} */
const ends = [];
let p = '';

beforeEach(async () => {
    database = await connectTestDatabase();
    testAdapter = createTestAdapter();
    p = database.tablePrefix;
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
 * A process with a runner, not started.
 * @param {[import('../../src/types.js').LaneOptions, import('../../src/types.js').Handler, object?][]} handlers
 * @param {{ slots?: number, adapter?: any }} [options]
 * @returns {any}
 */
function process(handlers, { slots = 10, adapter = testAdapter.adapter } = {}) {
    /** @type {unknown[]} */
    const errors = [];
    // No poll and no sweep: whoever is forgotten stays so
    const sqlane = createSqlane(/** @type {any} */ ({
        adapter, tablePrefix: p, pollInterval: '10m', timings: { recoveryIntervalMs: 1e9 },
        onEvent: (/** @type {any} */ event) => event.type === 'error' && errors.push(event.error),
    }));
    const lanes = handlers.map(([options]) => defineLane(options));
    const runner = createRunner({ sqlane, localMaxConcurrency: slots });

    runner.mount(handlers.map(([, handler, settings], n) => defineHandler({ lane: lanes[n], handler, ...settings })));
    ends.push(async () => {
        await runner.close({ deadline: '2s' });
        await sqlane.close({ deadline: 0 });
    });

    const add = async (/** @type {number} */ lane, /** @type {any[]} */ payloads, delay = '0ms') => (
        await sqlane.enqueueMany({ connection: testAdapter.pool, lane: lanes[lane], jobs: payloads.map(payload => (
            { payload, delay: /** @type {any} */ (delay) })) })).map(({ id }) => id);

    return { sqlane, runner, lanes, add, errors };
}

const isPostgres = inject('databaseDialect') === 'postgres';
const waitFor = (/** @type {() => unknown} */ check) => vi.waitFor(
    async () => expect(Boolean(await check())).toBe(true), { timeout: 60_000, interval: 10 });
const laneOf = (/** @type {string} */ name, /** @type {(payload: any) => any[]} */ limits, more = {}) => ({
    name, timeout: /** @type {const} */ ('1m'), fairGroup: (/** @type {any} */ { payload }) => payload.g,
    globalConcurrencyLimits: (/** @type {any} */ { payload }) => limits(payload), ...more,
});

/** SQL: the first key of a job */
const FIRST_KEY = isPostgres ? 'limit_keys[1]' : 'JSON_UNQUOTE(JSON_EXTRACT(limit_keys, \'$[0]\'))';

/**
 * @param {any} base The adapter.
 * @param {(jobs: number) => void} onMove Gets the number of the jobs that a statement moves to another key.
 * @returns {any}
 */
function movesAdapter(base, onMove) {
    const counting = (/** @type {any} */ executor) => Object.assign(Object.create(executor), {
        run: async (/** @type {string} */ sql, /** @type {unknown[]} */ params) => {
            const changed = await executor.run(sql, params);

            if (/WITH m AS MATERIALIZED|turn:move/u.test(sql)) {
                onMove(changed);
            }

            return changed;
        },
    });

    return {
        ...base,
        queue: counting(base.queue),
        queueTransaction: (/** @type {any} */ func) => base.queueTransaction(
            (/** @type {any} */ executor) => func(counting(executor))),
    };
}

describe('turns', () => {
    test('a statement after the commit of a turn fails: its jobs run, and the lane goes on', async () => {
        const { adapter, rejectOn } = hookAdapter(testAdapter.adapter);
        const token = defineConcurrencyLimit({ name: 'token', max: 1 });
        /** @type {number[]} */
        const ran = [];
        const { runner, add, errors } = process([[laneOf('l', ({ k }) => [token.key(k)]), async ({ payload }) => {
            ran.push(payload.n);
            await sleep(20);
        }]], { adapter });

        // Every move and every look fails, for the whole test
        rejectOn(/look AS MATERIALIZED|turn:look/u, () => new Error('connection lost'));
        rejectOn(/WITH m AS MATERIALIZED|turn:to_move/u, () => new Error('connection lost'));
        // More groups than a turn reads, at three full keys: a turn that starts nothing has to move some
        await add(0, Array.from({ length: 300 }, (_, n) => ({ g: `g${n % 60}`, k: `k${n % 3}`, n })));
        await runner.start();
        await waitFor(() => ran.length === 300);
        expect(new Set(ran).size).toBe(300);
        expect(errors.length).toBeGreaterThan(0);
    });

    test.each([
        ['one group', 1, laneOf('l', () => [defineConcurrencyLimit({ name: 'k', max: 1 })])],
        ['the oldest job of each of ten groups', 10, laneOf('l', () => [defineConcurrencyLimit({ name: 'k', max: 4 })])],
        ['a rate limit', 1, laneOf('l', () => [], {
            globalRateLimits: () => [defineRateLimit({ name: 'r', max: 50, per: '1s', burst: 1 })],
        })],
    ])('the app holds the oldest job, %s: the others start, and only they take quota', async (_name, groups, lane) => {
        let ran = 0;
        const { runner, add } = process([[lane, () => {
            ran++;
        }]]);
        const ids = await add(0, Array.from({ length: 200 }, (_, n) => ({ g: `g${n % groups}` })));
        const app = await testAdapter.connect();

        await app.begin();
        await app.execute(`SELECT id FROM ${p}jobs WHERE id IN (${ids.slice(0, groups).map((/** @type {string} */ id) => `'${id}'`).join(', ')}) FOR UPDATE`);

        try {
            await runner.start();
            await waitFor(() => ran >= 40);
        } finally {
            await app.rollback();
            app.release();
        }

        await waitFor(() => ran === 200);
        expect(ran).toBe(200);
    });

    test('the app holds the last job of a lane without a shared limit, and rolls back: it starts soon', async () => {
        /** @type {string[]} */
        const ran = [];
        const { runner, add } = process([[laneOf('l', ({ g }) => [defineConcurrencyLimit({ name: 'own', max: 2 }).key(g)]), ({ job }) => {
            ran.push(job.id);
        }]]);
        const [held] = await add(0, [{ g: 'a' }, { g: 'b' }]);
        const app = await testAdapter.connect();

        await app.begin();
        await app.execute(`SELECT id FROM ${p}jobs WHERE id = '${held}' FOR UPDATE`);
        await runner.start();
        await waitFor(() => ran.length === 1);
        await sleep(1200);
        await app.rollback();
        app.release();
        await waitFor(() => ran.includes(held));
        expect(ran).toHaveLength(2);
    });

    test('a plain lane at its local limit beside an idle lane with turns: no turn after the other', async () => {
        /** @type {import('./helpers/statements.js').Statement[]} */
        const statements = [];
        const { runner, add } = process([
            [laneOf('turns', () => [defineConcurrencyLimit({ name: 'k', max: 1 })]), () => {}],
            [{ name: 'plain' }, () => sleep(1500), { localConcurrencyLimits: [defineConcurrencyLimit({ name: 'one', max: 1 })] }],
        ], { adapter: recordingAdapter(testAdapter.adapter, statements) });

        await add(1, Array.from({ length: 5 }, () => ({})));
        await runner.start();
        await sleep(1500);
        statements.length = 0;
        await sleep(500);
        expect(statements.length).toBeLessThan(10);
    });

    test('more than 64 shared limits: the job of the last one starts too', async () => {
        const limits = Array.from({ length: 70 }, (_, n) => defineConcurrencyLimit({ name: `k${String(n).padStart(2, '0')}`, max: 1 }));
        /** @type {number[]} */
        const ran = [];
        const { runner, add } = process([[laneOf('l', ({ n }) => [limits[n]]), async ({ payload }) => {
            ran.push(payload.n);
            await sleep(3000);
        }]], { slots: 80 });

        // Each of the first 69 is full, and has a job that waits
        await add(0, Array.from({ length: 138 }, (_, n) => ({ g: `g${n % 5}`, n: n % 69 })));
        await runner.start();
        await waitFor(() => ran.length === 69);
        await add(0, [{ g: 'g', n: 69 }]);
        await waitFor(() => ran.includes(69));
        expect(ran).toHaveLength(70);
    });

    test('the lines of a paused lane are no work: no turn after the other', async () => {
        /** @type {import('./helpers/statements.js').Statement[]} */
        const statements = [];
        const token = defineConcurrencyLimit({ name: 'token', max: 1 });
        const { runner, add, lanes, sqlane } = process([
            [laneOf('l', ({ k }) => [token.key(k)]), () => {}], [laneOf('other', () => []), () => {}],
        ], { adapter: recordingAdapter(testAdapter.adapter, statements) });

        await add(0, Array.from({ length: 300 }, (_, n) => ({ g: `g${n}`, k: `k${n}` })));
        await database.query(`UPDATE ${p}jobs SET status = 'blocked', blocked_on = ${FIRST_KEY}`);
        await sqlane.lanes.pauseGlobally({ connection: testAdapter.pool, lane: lanes[0] });
        await runner.start();
        await sleep(1500);
        statements.length = 0;
        await sleep(1000);
        expect(statements.length).toBeLessThan(20);
    });

    test('a lane with limits only beside a lane with turns: jobs that the app held during the unblock are found', async () => {
        const limit = defineConcurrencyLimit({ name: 'k', max: 1 });
        /** @type {number[]} */
        const ran = [];
        const { runner, add } = process([
            [{ name: 'limits', timeout: '1m', globalConcurrencyLimits: () => [limit] }, async ({ payload }) => {
                ran.push(payload.n);
                await sleep(payload.ms);
            }],
            [laneOf('turns', () => [defineConcurrencyLimit({ name: 'other', max: 1 })]), () => {}],
        ]);

        await add(0, [{ n: 0, ms: 800 }]);
        await runner.start();
        await waitFor(() => ran.length === 1);
        await add(0, [{ n: 1, ms: 0 }]);
        await waitFor(async () => (await database.query(`SELECT 1 FROM ${p}jobs WHERE status = 'blocked'`)).length);

        const app = await testAdapter.connect();

        await app.begin();
        await app.execute(`SELECT id FROM ${p}jobs WHERE status = 'blocked' FOR UPDATE`);
        await sleep(1200);
        await app.rollback();
        app.release();
        await waitFor(() => ran.length === 2);
        expect(ran).toStrictEqual([0, 1]);
    });

    test('a lane with limits only behind a lane with turns, on one rate limit: its jobs start as the quota allows', async () => {
        const rate = { globalRateLimits: () => [defineRateLimit({ name: 'api', max: 100, per: '1s', burst: 10 })] };
        const ran = { turns: 0, limits: 0 };
        const { runner, add } = process([
            [laneOf('turns', () => [], rate), () => {
                ran.turns++;
            }],
            [{ name: 'limits', timeout: '1m', ...rate }, () => {
                ran.limits++;
            }],
        ]);

        await add(0, Array.from({ length: 60 }, (_, n) => ({ g: `g${n % 3}` })));
        await add(1, Array.from({ length: 40 }, () => ({})));
        await runner.start();
        await waitFor(() => ran.turns + ran.limits === 100);
        expect(ran).toStrictEqual({ turns: 60, limits: 40 });
    });

    test.each([
        ['rate limit', { globalRateLimits: () => [defineRateLimit({ name: 'r', max: 50, per: '1s', burst: 5 }).key('x')] }],
        ['concurrency limit', { globalConcurrencyLimits: () => [defineConcurrencyLimit({ name: 'c', max: 2 }).key('x')] }],
    ])('several groups wait at one %s with a value: a new group has its turn, also the last one by name', async (_kind, limits) => {
        /** @type {string[]} */
        const ran = [];
        const { runner, add } = process([[laneOf('l', () => [], limits), async ({ payload }) => {
            ran.push(payload.g);
            await sleep(20);
        }]]);

        await add(0, Array.from({ length: 600 }, (_, n) => ({ g: ['a', 'b'][n % 2] })));
        await runner.start();
        await waitFor(() => ran.length > 20);
        await add(0, Array.from({ length: 5 }, () => ({ g: 'z' })));
        // Each third start. Else z waits for all jobs of a and b
        await waitFor(() => ran.filter(g => g === 'z').length === 5);
        expect(ran.length).toBeLessThan(200);
    });

    test('several lanes with turns beside plain lanes: the free slots go by the weights', async () => {
        const count = { turns: 0, plain: 0 };
        const { runner, add } = process([
            [laneOf('turns', () => [defineConcurrencyLimit({ name: 'k', max: 100 })]), async () => {
                count.turns++;
                await sleep(20);
            }, { fairShareWeight: 3 }],
            [{ name: 'plain' }, async () => {
                count.plain++;
                await sleep(20);
            }],
        ], { slots: 20 });

        await add(0, Array.from({ length: 5000 }, (_, n) => ({ g: `g${n % 50}` })));
        await add(1, Array.from({ length: 5000 }, () => ({})));
        await runner.start();
        await waitFor(() => count.turns + count.plain >= 1500);

        // 0.75 by the weights, 0.5 without them
        expect(count.turns / (count.turns + count.plain)).toBeGreaterThan(0.55);
        expect(count.turns / (count.turns + count.plain)).toBeLessThan(0.9);
    });

    test('a plain lane beside busy lanes with turns: its job starts with the next free slot', async () => {
        const limit = defineConcurrencyLimit({ name: 'k', max: 100 });
        let busyStarts = 0;
        /** @type {number[]} The starts of the busy lanes while a plain job waited */
        const passed = [];
        const busy = async () => {
            busyStarts++;
            await sleep(20);
        };
        const { runner, add } = process([
            [{ name: 'plain' }, ({ payload }) => {
                passed.push(busyStarts - payload.at);
            }],
            ...['a', 'b', 'c'].map(name => /** @type {any} */ ([laneOf(name, () => [limit]), busy])),
        ], { slots: 4 });

        await Promise.all([1, 2, 3].map(lane => add(lane, Array.from({ length: 1000 }, (_, n) => ({ g: `g${n % 20}` })))));
        await runner.start();
        await waitFor(() => busyStarts > 50);

        for (let i = 0; i < 20; i++) {
            // oxlint-disable-next-line no-await-in-loop -- one job after the other
            await add(0, [{ at: busyStarts }]);
            // oxlint-disable-next-line no-await-in-loop -- the same
            await waitFor(() => passed.length === i + 1);
        }

        // The jobs that the 4 slots start during the enqueue, and until one is free. Else all 3,000
        expect(passed.toSorted((a, b) => a - b)[10]).toBeLessThan(40);
        expect(Math.max(...passed)).toBeLessThan(400);
    });

    test('a max that a deploy raised holds for the new jobs, also with old ones in the first group', async () => {
        let running = 0;
        let most = 0;
        let fresh = 0;
        /** @type {Set<number>} The starts of the slow jobs of the raised max that run */
        const slow = new Set();
        let besideSlow = 0;
        const work = {
            20: () => sleep(20),
            400: async (/** @type {number} */ n) => {
                // One of its own for each
                const at = Date.now() + (n / 1000);

                slow.add(at);
                await sleep(400);
                slow.delete(at);
            },
        };
        const { runner, add } = process([[laneOf('l', ({ max }) => [defineConcurrencyLimit({ name: 'k', max })]), async ({
            payload: { max, ms, n },
        }) => {
            running++;
            most = Math.max(most, running);
            besideSlow += Number([...slow].some(at => Date.now() - at > 100));
            await work[/** @type {20 | 400} */ (ms)](n);
            running--;
            fresh += max - 1;
        }]]);

        await add(0, Array.from({ length: 300 }, (_, n) => ({ g: 'a', max: 1, ms: 20, n })));
        await add(0, Array.from({ length: 300 }, (_, n) => (
            { g: `b${n % 9}`, max: 8, ms: [400, 20][Math.min(n % 8, 1)], n })));
        await runner.start();
        await waitFor(() => fresh === 300 * 7);
        expect(most).toBeLessThanOrEqual(8);
        // Were the key closed until it is empty, none would start beside a slow one that runs
        expect(besideSlow).toBeGreaterThan(50);
    });

    test.runIf(isPostgres)('the read of a turn is not compiled (JIT), whatever the statistics', async () => {
        const { add } = process([[laneOf('l', ({ g }) => [
            defineConcurrencyLimit({ name: 'customer', max: 1 }).key(g), defineConcurrencyLimit({ name: 'k', max: 9 }),
        ]), () => {}]]);
        /** @type {number[]} */
        const costs = [];
        const explain = /** @type {any} */ ({
            query: async (/** @type {string} */ sql, /** @type {unknown[]} */ params) => {
                const [row] = await database.query(`EXPLAIN (FORMAT JSON) ${sql}`, params);

                costs.push(/** @type {any} */ (row)['QUERY PLAN'][0].Plan['Total Cost']);

                return [];
            },
        });
        const read = async () => {
            await add(0, Array.from({ length: 2000 }, (_, n) => ({ g: `g${n % 500}` })));
            await readTurn(explain, p, {
                lanes: ['l'], held: ['k'], want: 10, wide: false,
                places: ['', 'k'].map(key => ({ status: 'pending', lane: 'l', key, after: null })),
            });
        };

        await read();
        await database.query(`ANALYZE ${p}jobs`);
        await read();

        // jit_above_cost: 100,000
        expect(costs).toHaveLength(2);
        expect(Math.max(...costs)).toBeLessThan(30_000);
    });

    test('keys that are full in turn: a waiting job is not moved to and fro', async () => {
        const shared = defineConcurrencyLimit({ name: 'shared', max: 4 });
        const second = defineConcurrencyLimit({ name: 'second', max: 4 });
        const customer = defineConcurrencyLimit({ name: 'customer', max: 2 });
        const token = defineConcurrencyLimit({ name: 'token', max: 2 });
        let ran = 0;
        /** @type {Parameters<typeof process>[0]} */
        const handlers = [[laneOf('l', ({ g, k, both }) => [
            customer.key(g), shared, token.key(`${g}-${k}`), ...[second].slice(both),
        ]), async () => {
            ran++;
            await sleep(2 + (Math.random() * 15));
        }]];
        let moves = 0;
        const adapter = movesAdapter(testAdapter.adapter, (jobs) => {
            moves += jobs;
        });
        const processes = [1, 2, 3].map(() => process(handlers, { adapter }));
        const [{ add }] = processes;

        await add(0, Array.from({ length: 1800 }, (_, n) => {
            const i = Math.floor(n / 6);

            return { g: `g${n % 6}`, k: i % 3, both: i % 2 };
        }));
        await Promise.all(processes.map(({ runner }) => runner.start()));
        await waitFor(() => ran === 1800);

        expect(moves).toBeGreaterThan(0);
        expect(moves / 1800).toBeLessThan(15);
    });
});
