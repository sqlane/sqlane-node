import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { createSqlane, defineConcurrencyLimit, defineLane } from '../../src/index.js';
import { createStore } from '../../src/store/store.js';
import { createTestAdapter } from './helpers/test_adapter.js';
import { connectTestDatabase } from '../support/test_database.js';
import { handle, runnerOf, testLane } from '../support/runners.js';

/** @typedef {import('../../src/types.js').Sqlane<any>} Sqlane */

const TIMINGS = { leaseMs: 5000, renewIntervalMs: 500, recoveryIntervalMs: 500 };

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

    return `${database.tablePrefix}${prefixCount}_`;
}

/**
 * An instance whose tie pointer starts at the first added lane.
 * @param {string} p
 * @param {Record<string, unknown>} [options]
 * @returns {Sqlane}
 */
function instanceOn(p, options = {}) {
    /** @type {{ timings?: object, localMaxConcurrency?: number }} */
    const { timings, localMaxConcurrency, ...rest } = options;
    const sqlane = createSqlane(/** @type {any} */ ({
        adapter: testAdapter.adapter,
        tablePrefix: p,
        pollInterval: '100ms',
        timings: { ...TIMINGS, random: () => 0, ...timings },
        ...rest,
    }));

    instances.push(sqlane);
    runnerOf(sqlane, { localMaxConcurrency });

    return sqlane;
}

/**
 * @param {Record<string, unknown>} [options]
 * @returns {Promise<{ sqlane: Sqlane, p: string }>} Migrated.
 */
async function freshSqlane(options = {}) {
    const p = nextPrefix();
    const sqlane = instanceOn(p, options);

    await sqlane.schema.migrate();

    return { sqlane, p };
}

/**
 * @param {() => boolean | Promise<boolean>} condition
 * @param {number} [timeoutMs]
 * @returns {Promise<void>}
 */
async function waitFor(condition, timeoutMs = 10_000) {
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
 * Handlers that hold their jobs until the test releases them, and count the running jobs of each name.
 * @returns {{
 *     handler: (name: string) => import('../../src/types.js').Handler,
 *     running: Record<string, number>,
 *     started: string[],
 *     release: (name: string, count?: number) => void,
 *     releaseAll: () => void,
 *     samples: Record<string, number>[],
 * }}
 */
function holdingHandlers() {
    /** @type {{ lane: string, release: () => void }[]} */
    const held = [];
    /** @type {Record<string, number>} */
    const running = {};
    /** @type {string[]} */
    const started = [];
    /** @type {Record<string, number>[]} */
    const samples = [];

    return {
        running,
        started,
        samples,
        handler: name => async () => {
            const { promise, resolve } = Promise.withResolvers();

            running[name] = (running[name] ?? 0) + 1;
            started.push(name);
            samples.push({ ...running });
            held.push({ lane: name, release: () => resolve(undefined) });
            await promise;
            running[name]--;
        },
        release: (name, count = 1) => {
            for (let index = 0; index < count; index++) {
                const at = held.findIndex(job => job.lane === name);

                held.splice(at, 1)[0]?.release();
            }
        },
        releaseAll: () => {
            for (const job of held.splice(0)) {
                job.release();
            }
        },
    };
}

/**
 * @param {Sqlane} sqlane
 * @param {string} name
 * @param {number} count
 * @returns {Promise<void>}
 */
async function enqueue(sqlane, name, count) {
    await sqlane.enqueueMany({
        connection: testAdapter.pool,
        lane: testLane(name),
        jobs: Array.from({ length: count }, () => ({ payload: {} })),
    });
}

/**
 * @param {Record<string, number>[]} samples The running counts at each start.
 * @param {string[]} names
 * @returns {number} The most jobs of the names that ran at once.
 */
function maxRunning(samples, names) {
    let most = 0;

    for (const sample of samples) {
        let sum = 0;

        for (const name of names) {
            sum += sample[name] ?? 0;
        }

        most = Math.max(most, sum);
    }

    return most;
}

/**
 * Releases one held job of the name, and waits for the next start.
 * @param {ReturnType<typeof holdingHandlers>} jobs
 * @param {string} name
 * @returns {Promise<string | undefined>} The name that started.
 */
async function releaseOne(jobs, name) {
    const count = jobs.started.length;

    jobs.release(name);
    await waitFor(() => jobs.started.length === count + 1);

    return jobs.started.at(-1);
}

describe('the worked examples', () => {
    test('weights 3:1 on 8 slots: 6 and 2 running; a release goes back to its name', async () => {
        const { sqlane } = await freshSqlane({ localMaxConcurrency: 8 });
        const jobs = holdingHandlers();

        runnerOf(sqlane).mount([handle('a', jobs.handler('a'), { fairShareWeight: 3 })]);
        runnerOf(sqlane).mount([handle('b', jobs.handler('b'))]);
        await enqueue(sqlane, 'a', 20);
        await enqueue(sqlane, 'b', 20);
        await runnerOf(sqlane).start();
        await waitFor(() => jobs.started.length === 8);
        expect(jobs.running).toStrictEqual({ a: 6, b: 2 });

        jobs.release('a');
        await waitFor(() => jobs.started.length === 9);
        expect(jobs.running).toStrictEqual({ a: 6, b: 2 });
        jobs.release('b');
        await waitFor(() => jobs.started.length === 10);
        expect(jobs.running).toStrictEqual({ a: 6, b: 2 });
        jobs.releaseAll();
    });

    test('A\'s 10 jobs then B\'s 3, maxConcurrency 4, one completion at a time: B takes the next two slots', async () => {
        const { sqlane } = await freshSqlane({ localMaxConcurrency: 4 });
        const jobs = holdingHandlers();

        runnerOf(sqlane).mount([handle('a', jobs.handler('a'))]);
        runnerOf(sqlane).mount([handle('b', jobs.handler('b'))]);
        await enqueue(sqlane, 'a', 10);
        await runnerOf(sqlane).start();
        await waitFor(() => jobs.started.length === 4);
        await enqueue(sqlane, 'b', 3);

        for (let index = 0; index < 4; index++) {
            jobs.release(/** @type {string} */ (jobs.started[index]));
            // oxlint-disable-next-line no-await-in-loop -- one completion at a time
            await waitFor(() => jobs.started.length === 5 + index);
        }

        jobs.releaseAll();

        expect(jobs.started.slice(4, 8)).toStrictEqual(['b', 'b', 'a', 'a']);
    });

    test('the claim sets when the slots free together: {A, B, A, B}, then {B, A, A, A}', async () => {
        const p = nextPrefix();
        const sqlane = instanceOn(p);
        const store = createStore(testAdapter.adapter, p);

        await sqlane.schema.migrate();
        await enqueue(sqlane, 'a', 10);
        await enqueue(sqlane, 'b', 3);

        const claim = (/** @type {number} */ tieOfA, /** @type {string} */ token) => store.claimDue({
            requests: [
                { name: 'a', maxJobs: 4, running: 0, weight: 1, limits: [], tie: tieOfA },
                { name: 'b', maxJobs: 4, running: 0, weight: 1, limits: [], tie: 1 - tieOfA },
            ],
            limitRooms: [],
            free: 4,
            lockToken: token,
            lockedBy: `test:${token}`,
            leaseMs: 60_000,
            choose: locked => chooseByShare(locked, tieOfA),
        });
        // The pointer at A: the ties go to A, and then to B
        expect(counts((await claim(0, 'T1')).jobs)).toStrictEqual({ a: 2, b: 2 });
        expect(counts((await claim(1, 'T2')).jobs)).toStrictEqual({ a: 3, b: 1 });
    });

    test('long and short jobs, equal weights, 4 slots: 2 running of each; a short one that ends gives its slot back', async () => {
        const { sqlane } = await freshSqlane({ localMaxConcurrency: 4 });
        const jobs = holdingHandlers();

        runnerOf(sqlane).mount([handle('long', jobs.handler('long'))]);
        runnerOf(sqlane).mount([handle('short', jobs.handler('short'))]);
        await enqueue(sqlane, 'long', 10);
        await enqueue(sqlane, 'short', 20);
        await runnerOf(sqlane).start();
        await waitFor(() => jobs.started.length === 4);
        expect(jobs.running).toStrictEqual({ long: 2, short: 2 });

        // The short jobs end, one at a time, while the long ones run: each slot goes back to short
        for (const name of ['short', 'short', 'short', 'long', 'short', 'long']) {
            // oxlint-disable-next-line no-await-in-loop -- one completion at a time
            await expect(releaseOne(jobs, name)).resolves.toBe(name);
            expect(jobs.running).toStrictEqual({ long: 2, short: 2 });
        }

        expect(maxRunning(jobs.samples, ['long'])).toBe(2);
        expect(maxRunning(jobs.samples, ['short'])).toBe(2);
        jobs.releaseAll();
    });

    test('local limits: never above a cap, and the steady state 1 / 1 / 8', async () => {
        const heavy = defineConcurrencyLimit({ name: 'heavy', max: 2 });
        const tOnly = defineConcurrencyLimit({ name: 't_only', max: 1 });
        const { sqlane } = await freshSqlane({ localMaxConcurrency: 10 });
        const jobs = holdingHandlers();

        runnerOf(sqlane).mount([handle('t', jobs.handler('t'), { fairShareWeight: 2, localConcurrencyLimits: [tOnly, heavy] })]);
        runnerOf(sqlane).mount([handle('r', jobs.handler('r'), { localConcurrencyLimits: [heavy] })]);
        runnerOf(sqlane).mount([handle('e', jobs.handler('e'), { fairShareWeight: 3 })]);

        for (const name of ['t', 'r', 'e']) {
            // oxlint-disable-next-line no-await-in-loop -- a few enqueues
            await enqueue(sqlane, name, 20);
        }

        await runnerOf(sqlane).start();
        await waitFor(() => jobs.started.length === 10);
        expect(jobs.running).toStrictEqual({ t: 1, r: 1, e: 8 });

        // A freed slot goes back to its name: the caps leave no other choice, or the shares do
        for (const name of ['r', 't', 'e', 'r', 'e', 't']) {
            // oxlint-disable-next-line no-await-in-loop -- one completion at a time
            await expect(releaseOne(jobs, name)).resolves.toBe(name);
            expect(jobs.running).toStrictEqual({ t: 1, r: 1, e: 8 });
        }

        expect(maxRunning(jobs.samples, ['t'])).toBe(1);
        expect(maxRunning(jobs.samples, ['t', 'r'])).toBe(2);

        jobs.releaseAll();
    });

    test('a limit of 1, two equal names, a roomy instance: they take turns', async () => {
        const one = defineConcurrencyLimit({ name: 'one', max: 1 });
        const { sqlane } = await freshSqlane({ localMaxConcurrency: 5 });
        const jobs = holdingHandlers();

        for (const name of ['a', 'b']) {
            runnerOf(sqlane).mount([handle(name, jobs.handler(name), { localConcurrencyLimits: [one] })]);
            // oxlint-disable-next-line no-await-in-loop -- a few enqueues
            await enqueue(sqlane, name, 5);
        }

        await runnerOf(sqlane).start();

        for (let count = 1; count <= 6; count++) {
            // oxlint-disable-next-line no-await-in-loop -- one start at a time
            await waitFor(() => jobs.started.length === count);
            jobs.releaseAll();
        }

        expect(jobs.started.join('')).toBe('ababab');
    });

    test('a local limit with a plain name and a name with global limits: they share it', async () => {
        const pair = defineConcurrencyLimit({ name: 'pair', max: 2 });
        const keyed = defineLane({
            name: 'k',
            timeout: '10s',
            globalConcurrencyLimits: ({ payload }) => [defineConcurrencyLimit({ name: 'n', max: 1 }).key(payload.n)],
        });
        const { sqlane } = await freshSqlane({ localMaxConcurrency: 10 });
        const jobs = holdingHandlers();

        runnerOf(sqlane).mount([handle('p', jobs.handler('p'), { localConcurrencyLimits: [pair] })]);
        runnerOf(sqlane).mount([handle(keyed, jobs.handler('k'), { localConcurrencyLimits: [pair] })]);
        await enqueue(sqlane, 'p', 20);
        await sqlane.enqueueMany({
            connection: testAdapter.pool,
            lane: keyed,
            jobs: Array.from({ length: 10 }, (_, n) => ({ payload: { n } })),
        });
        await runnerOf(sqlane).start();
        await waitFor(() => jobs.started.length === 2);
        expect(jobs.running).toStrictEqual({ p: 1, k: 1 });

        // A freed slot goes back to its name: the other one runs already
        for (const name of ['p', 'k', 'k', 'p']) {
            const count = jobs.started.length;

            jobs.release(name);
            // oxlint-disable-next-line no-await-in-loop -- one start at a time
            await waitFor(() => jobs.started.length === count + 1);
        }

        expect(jobs.started.slice(2)).toStrictEqual(['p', 'k', 'k', 'p']);
        jobs.releaseAll();
    });
});

/**
 * @param {{ lane: string }[]} claimed
 * @returns {{ a: number, b: number }} The claimed jobs of each lane.
 */
function counts(claimed) {
    return { a: claimed.filter(job => job.lane === 'a').length, b: claimed.filter(job => job.lane === 'b').length };
}

/**
 * Counts the claim statements of an adapter: the statements that lock due jobs with SKIP LOCKED.
 * @returns {{ adapter: import('../../src/types.js').Adapter<any>, counter: { claims: number } }}
 */
function countingClaims() {
    const counter = { claims: 0 };
    const { adapter } = testAdapter;
    /** @param {string} sql */
    const count = (sql) => {
        counter.claims += Number(sql.includes('SKIP LOCKED') && !sql.includes('concurrency_slots'));
    };

    return {
        counter,
        adapter: {
            ...adapter,
            queue: {
                ...adapter.queue,
                query: (sql, params) => {
                    count(sql);

                    return adapter.queue.query(sql, params);
                },
            },
            queueTransaction: func => adapter.queueTransaction(executor => func({
                ...executor,
                query: (sql, params) => {
                    count(sql);

                    return executor.query(sql, params);
                },
            })),
        },
    };
}

/**
 * The choice of the runner over locked rows: names a and b, equal weights, nothing running.
 * @param {import('../../src/store/store.js').StartableJob[]} locked
 * @param {number} tieOfA
 * @returns {import('../../src/store/store.js').StartableJob[]}
 */
function chooseByShare(locked, tieOfA) {
    const rows = { a: locked.filter(job => job.lane === 'a'), b: locked.filter(job => job.lane === 'b') };
    const order = tieOfA === 0 ? ['a', 'b'] : ['b', 'a'];
    /** @type {import('../../src/store/store.js').StartableJob[]} */
    const chosen = [];

    // Equal shares at each step: alternate, from the name of the pointer
    for (let step = 0; chosen.length < 4 && (rows.a.length || rows.b.length); step++) {
        const next = rows[/** @type {'a' | 'b'} */ (order[step % 2])].shift();

        chosen.push(...(next ? [next] : []));
    }

    return chosen;
}

describe('ties and processes', () => {
    test('round robin: 3 equal names, 1 slot: 30 starts, 10 each', async () => {
        const { sqlane } = await freshSqlane({ localMaxConcurrency: 1 });
        /** @type {string[]} */
        const started = [];

        for (const name of ['a', 'b', 'c']) {
            runnerOf(sqlane).mount([handle(name, () => {
                started.push(name);
            })]);
            // oxlint-disable-next-line no-await-in-loop -- a few enqueues
            await enqueue(sqlane, name, 12);
        }

        await runnerOf(sqlane).start();
        await waitFor(() => started.length >= 30);

        const firstThirty = started.slice(0, 30);

        expect(['a', 'b', 'c'].map(name => firstThirty.filter(other => other === name).length))
            .toStrictEqual([10, 10, 10]);
    });

    test('two processes, a burst of 20 equal names with 1 job each: all 20 start', async () => {
        const p = nextPrefix();
        const { adapter: counting, counter } = countingClaims();
        const names = Array.from({ length: 20 }, (_, index) => `n${String(index).padStart(2, '0')}`);
        /** @type {string[]} */
        const started = [];
        const all = [0.1, 0.7].map(seed => instanceOn(p, {
            adapter: counting,
            localMaxConcurrency: 10,
            timings: { random: () => seed },
        }));

        await all[0].schema.migrate();

        for (const sqlane of all) {
            for (const name of names) {
                runnerOf(sqlane).mount([handle(name, () => {
                    started.push(name);
                })]);
            }
        }

        for (const name of names) {
            // oxlint-disable-next-line no-await-in-loop -- a few enqueues
            await enqueue(all[0], name, 1);
        }

        await Promise.all(all.map(sqlane => runnerOf(sqlane).start()));
        await waitFor(() => started.length === 20);

        expect(started.toSorted()).toStrictEqual(names);
        // A claim statement starts several jobs: fewer claims than jobs
        expect(counter.claims).toBeLessThan(20);
    });

    test('global limits: the slots of a blocked name go to the others; its jobs keep their FIFO per key', async () => {
        const k = defineConcurrencyLimit({ name: 'k', max: 1 });
        const keyed = defineLane({ name: 'keyed', timeout: '10s', globalConcurrencyLimits: () => [k] });
        const { sqlane } = await freshSqlane({ localMaxConcurrency: 3 });
        const jobs = holdingHandlers();
        /** @type {unknown[]} */
        const keyedOrder = [];

        runnerOf(sqlane).mount([handle(keyed, async (context) => {
            keyedOrder.push(context.payload.n);
            await jobs.handler('keyed')(context);
        })]);
        runnerOf(sqlane).mount([handle('plain', jobs.handler('plain'))]);
        await sqlane.enqueueMany({
            connection: testAdapter.pool,
            lane: keyed,
            jobs: [1, 2, 3].map(n => ({ payload: { n } })),
        });
        await enqueue(sqlane, 'plain', 10);
        await runnerOf(sqlane).start();
        // keyed 1 holds the key: the 2 other slots go to plain
        await waitFor(() => jobs.started.length === 3);
        expect(jobs.running).toStrictEqual({ keyed: 1, plain: 2 });

        jobs.release('keyed');
        await waitFor(() => keyedOrder.length === 2);
        jobs.release('keyed');
        await waitFor(() => keyedOrder.length === 3);
        jobs.releaseAll();

        expect(keyedOrder).toStrictEqual([1, 2, 3]);
    });

    test('a name with global limits and a plain name, 1 slot: their starts alternate', async () => {
        const wide = defineConcurrencyLimit({ name: 'wide', max: 100 });
        const keyed = defineLane({ name: 'keyed', timeout: '10s', globalConcurrencyLimits: () => [wide] });
        const { sqlane } = await freshSqlane({ localMaxConcurrency: 1 });
        const jobs = holdingHandlers();

        runnerOf(sqlane).mount([handle(keyed, jobs.handler('keyed'))]);
        runnerOf(sqlane).mount([handle('plain', jobs.handler('plain'))]);
        await sqlane.enqueueMany({
            connection: testAdapter.pool,
            lane: keyed,
            jobs: Array.from({ length: 12 }, () => ({ payload: {} })),
        });
        await enqueue(sqlane, 'plain', 12);
        await runnerOf(sqlane).start();
        await waitFor(() => jobs.started.length === 1);

        for (let start = 1; start < 20; start++) {
            // The turn ends: its other claim does not take the slot of the next release
            // oxlint-disable-next-line no-await-in-loop -- one start after the other
            await sleep(50);
            // oxlint-disable-next-line no-await-in-loop -- one start after the other
            await releaseOne(jobs, /** @type {string} */ (jobs.started.at(-1)));
        }

        jobs.releaseAll();

        expect(jobs.started.slice(1).every((name, at) => name !== jobs.started[at])).toBe(true);
    });

    test('2 plain names and a name with global limits, 2 slots freed together: every name keeps starting', async () => {
        const wide = defineConcurrencyLimit({ name: 'wide', max: 100 });
        const keyed = defineLane({ name: 'keyed', timeout: '10s', globalConcurrencyLimits: () => [wide] });
        const { sqlane } = await freshSqlane({ localMaxConcurrency: 2 });
        const jobs = holdingHandlers();

        runnerOf(sqlane).mount([handle('p1', jobs.handler('p1'))]);
        runnerOf(sqlane).mount([handle('p2', jobs.handler('p2'))]);
        runnerOf(sqlane).mount([handle(keyed, jobs.handler('keyed'))]);
        await enqueue(sqlane, 'p1', 12);
        await enqueue(sqlane, 'p2', 12);
        await sqlane.enqueueMany({
            connection: testAdapter.pool,
            lane: keyed,
            jobs: Array.from({ length: 12 }, () => ({ payload: {} })),
        });
        await runnerOf(sqlane).start();

        for (let round = 0; round < 9; round++) {
            // oxlint-disable-next-line no-await-in-loop -- one round after the other
            await waitFor(() => jobs.started.length === 2 * (round + 1));
            jobs.releaseAll();
        }

        await waitFor(() => jobs.started.length === 20);

        jobs.releaseAll();

        // 20 starts, by share about 7 each: none starves (under load, a slot freed late shifts a start or two)
        for (const name of ['p1', 'p2', 'keyed']) {
            expect(jobs.started.filter(other => other === name).length).toBeGreaterThanOrEqual(4);
        }
    });
});

describe('drain(), start()', () => {
    test('drain() shares the free slots by weight', async () => {
        const { sqlane } = await freshSqlane({ localMaxConcurrency: 4 });
        /** @type {string[]} */
        const started = [];

        runnerOf(sqlane).mount([handle('a', async () => {
            started.push('a');
            await sleep(50);
        }, { fairShareWeight: 3 })]);
        runnerOf(sqlane).mount([handle('b', async () => {
            started.push('b');
            await sleep(50);
        })]);
        await enqueue(sqlane, 'a', 8);
        await enqueue(sqlane, 'b', 8);

        await expect(runnerOf(sqlane).drain()).resolves.toMatchObject({ completed: 16 });
        expect(started.slice(0, 4).toSorted()).toStrictEqual(['a', 'a', 'a', 'b']);
    });

    test('names with several shared local limits: never above any of them, and the instance full', async () => {
        const left = defineConcurrencyLimit({ name: 'left', max: 3 });
        const right = defineConcurrencyLimit({ name: 'right', max: 3 });
        const { sqlane } = await freshSqlane({ localMaxConcurrency: 6 });
        const jobs = holdingHandlers();

        // l and r hold one limit each, b holds both: at most 3 of l + b and 3 of r + b
        runnerOf(sqlane).mount([handle('l', jobs.handler('l'), { localConcurrencyLimits: [left] })]);
        runnerOf(sqlane).mount([handle('b', jobs.handler('b'), { localConcurrencyLimits: [left, right] })]);
        runnerOf(sqlane).mount([handle('r', jobs.handler('r'), { localConcurrencyLimits: [right] })]);
        runnerOf(sqlane).mount([handle(defineLane({ name: 'x' }), jobs.handler('x'))]);

        for (const [name, count] of [['l', 10], ['b', 10], ['r', 10], ['x', 20]]) {
            // oxlint-disable-next-line no-await-in-loop -- a few enqueues
            await enqueue(sqlane, /** @type {string} */ (name), /** @type {number} */ (count));
        }

        await runnerOf(sqlane).start();
        await waitFor(() => jobs.started.length === 6);

        for (let round = 0; round < 12; round++) {
            // oxlint-disable-next-line no-await-in-loop -- one completion at a time
            await releaseOne(jobs, /** @type {string} */ (jobs.started.at(-1)));
        }

        expect(maxRunning(jobs.samples, ['l', 'b'])).toBeLessThanOrEqual(3);
        expect(maxRunning(jobs.samples, ['r', 'b'])).toBeLessThanOrEqual(3);
        expect(maxRunning(jobs.samples, ['l', 'b', 'r', 'x'])).toBe(6);
        jobs.releaseAll();
    });
});
