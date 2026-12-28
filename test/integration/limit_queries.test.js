// The search of candidates and the unblocks of the global limits: which jobs they give, against the same rules in
// JavaScript on random data, and how many rows they read behind a deep backlog, whatever the planner knows.
import { afterAll, beforeAll, describe, expect, inject, test } from 'vitest';
import { createSqlane, defineConcurrencyLimit, defineLane, defineRateLimit } from '../../src/index.js';
import { admitQueue, allowanceUs, incrementUs, nextUnblockMs, RATE_UNBLOCK_BATCH } from '../../src/gcra.js';
import { createStore } from '../../src/store/store.js';
import { LIMIT_WINDOW_SIZE } from '../../src/store/postgres_worker.js';
import { planWorkOf, recordingAdapter, rowsReadBy } from './helpers/statements.js';
import { createTestAdapter } from './helpers/test_adapter.js';
import { connectTestDatabase } from '../support/test_database.js';

/** @typedef {import('../../src/rate_keys.js').GlobalRateLimit} GlobalRateLimit */
/**
 * A job of the random data.
 * @typedef {object} ModelJob
 * @property {string} id
 * @property {string} lane
 * @property {number} runAtMs
 * @property {import('../../src/concurrency_keys.js').GlobalLimit[]} limits
 * @property {GlobalRateLimit[]} rates
 * @property {string | null} blockedOn
 * @property {boolean} stalledOut Past its maxStalls: its limits do not count.
 */
/**
 * Tables with a backlog, and a store that records its statements.
 * @typedef {{ p: string, store: import('../../src/store/store.js').Store,
 *     statements: import('./helpers/statements.js').Statement[] }} Backlog
 */
/**
 * @typedef {object} Model
 * @property {ModelJob[]} jobs In the order of (run_at, id).
 * @property {Set<string>} paused
 * @property {Map<string, number>} held The held slots of a key.
 * @property {Map<string, number>} debts µs.
 */

const isPostgres = inject('databaseDialect') === 'postgres';
const HOUR_US = 3_600_000_000;
const MINUTE_MS = 60_000;

/** @type {import('../support/test_database.js').TestDatabaseConnection} */
let database;
/** @type {import('./helpers/test_adapter.js').TestAdapter} */
let testAdapter;

beforeAll(async () => {
    database = await connectTestDatabase();
    testAdapter = createTestAdapter();
});

afterAll(async () => {
    await testAdapter?.close();
    await database?.close();
});

/**
 * @param {number} count
 * @returns {string} The placeholders of the dialect.
 */
const params = count => Array.from({ length: count }, (_, at) => (isPostgres ? `$${at + 1}` : '?')).join(', ');
/**
 * @param {number} seconds From now; whole.
 * @returns {string}
 */
const inSeconds = seconds => (isPostgres
    ? `clock_timestamp() + interval '${seconds} seconds'`
    : `UTC_TIMESTAMP(6) + INTERVAL ${seconds} SECOND`);

/**
 * @param {number} seed
 * @returns {() => number} A seeded random generator (LCG), in [0, 1).
 */
function seeded(seed) {
    let state = seed;

    return () => {
        state = ((state * 1_103_515_245) + 12_345) % 2_147_483_648;

        return state / 2_147_483_648;
    };
}

/**
 * @param {string} name
 * @returns {Promise<{ p: string, sqlane: import('../../src/types.js').Sqlane<any> }>} Migrated tables of their own.
 */
async function freshTables(name) {
    const p = `${database.tablePrefix}${name}_`;
    const sqlane = createSqlane({ adapter: testAdapter.adapter, tablePrefix: p });

    await sqlane.schema.migrate();

    return { p, sqlane };
}

/**
 * Random jobs: a few lanes, some paused; up to 4 concurrency keys with maxes that differ, and 3 rate keys with settings
 * that differ, per job; many with the same run_at; some blocked, some past their maxStalls. And held slots, ended
 * lingers, and debts.
 * @param {string} p
 * @param {import('../../src/types.js').Sqlane<any>} sqlane
 * @param {() => number} random
 * @returns {Promise<Model>}
 */
async function seedRandom(p, sqlane, random) {
    /**
     * @param {number} most
     * @returns {number} An integer from 0 to most.
     */
    const int = most => Math.floor(random() * (most + 1));
    /**
     * @template T
     * @param {T[]} list
     * @returns {T}
     */
    const pick = list => list[int(list.length - 1)];
    const lanes = Array.from({ length: 1 + int(3) }, (_, at) => `lane_${at}`);
    const paused = new Set(lanes.filter(() => random() < 0.3));
    const keys = Array.from({ length: pick([1, 4, 200]) }, (_, at) => (at ? String(at) : 'a "quoted\\ key'));
    const rateKeys = Array.from({ length: pick([1, 3, 20]) }, (_, at) => String(at));
    const spreadMs = pick([1, 50, 5000]);
    const size = pick([20, 300, 900]);
    const now = Date.now();
    /** @type {ModelJob[]} */
    const jobs = [];

    for (let at = 0; at < size; at++) {
        const limits = new Map(Array.from({ length: int(4) }, () => [pick(keys), 1 + int(5)]));
        const rates = new Map(random() < 0.5
            ? Array.from({ length: 1 + int(2) }, () => {
                    const max = pick([3, 6, 60]);
                    const cost = 1 + int(2);

                    return [pick(rateKeys), { max, burst: Math.min(cost + pick([0, 4, 40]), max), cost }];
                })
            : []);
        const lane = pick(lanes);
        const all = [...[...limits.keys()].map(key => `key:${key}`), ...[...rates.keys()].map(key => `@rate:${key}`)];

        jobs.push({
            // In no order of the enqueue, so that a tie of run_at is broken by the id
            id: `${lane}:${String(int(1_000_000)).padStart(7, '0')}-${at}`,
            lane,
            runAtMs: now - 60_000 - int(spreadMs) + (random() < 0.05 ? 3_600_000 : 0),
            limits: [...limits].map(([key, max]) => ({ key: `key:${key}`, max })),
            rates: [...rates].map(([key, { max, burst, cost }]) => (
                { key: `@rate:${key}`, max, per_us: HOUR_US, burst, cost })),
            blockedOn: all.length && random() < 0.4 ? pick(all) : null,
            stalledOut: random() < 0.05,
        });
    }

    for (const lane of lanes) {
        // oxlint-disable-next-line no-await-in-loop -- one lane after the other
        await sqlane.enqueueMany({
            connection: testAdapter.pool,
            lane: defineLane({ name: lane, timeout: '1m' }),
            jobs: jobs.filter(job => job.lane === lane).map(job => ({
                payload: {},
                dedupeKey: job.id.slice(lane.length + 1),
                runAt: new Date(job.runAtMs),
                globalConcurrencyLimits: job.limits.map(({ key, max }) => (
                    defineConcurrencyLimit({ name: 'key', max }).key(key.slice('key:'.length)))),
                globalRateLimits: job.rates.map(({ key, max, burst, cost }) => (
                    defineRateLimit({ name: 'rate', max, per: '1h', burst }).key(key.slice('@rate:'.length), { cost }))),
            })),
        });
    }

    for (const key of new Set(jobs.map(job => job.blockedOn).filter(on => on !== null))) {
        const ids = jobs.filter(job => job.blockedOn === key).map(job => job.id);

        // oxlint-disable-next-line no-await-in-loop -- one key after the other
        await database.query(`
            UPDATE ${p}jobs SET status = 'blocked', blocked_on = ${isPostgres ? '$1' : '?'}
             WHERE id IN (${isPostgres ? ids.map((_, at) => `$${at + 2}`).join(', ') : params(ids.length)})
        `, [key, ...ids]);
    }

    const stalled = jobs.filter(job => job.stalledOut).map(job => job.id);

    if (stalled.length) {
        await database.query(`UPDATE ${p}jobs SET stalls = max_stalls + 1 WHERE id IN (${params(stalled.length)})`, stalled);
    }

    const held = new Map(keys.slice(0, 20).map(key => [`key:${key}`, int(4)]));
    // Half a minute off the increments, so that the time that the test takes changes no answer
    const debts = new Map(rateKeys.filter(() => random() < 0.6)
        .map(key => [`@rate:${key}`, pick([0, 1830, 7230, 86_430]) * 1_000_000]));

    for (const [key, slots] of held) {
        // Slot 9: a linger that ended, not held
        for (const [slot, until] of [...Array.from({ length: slots }, (_, at) => [at, at ? 'NULL' : inSeconds(600)]),
            [9, inSeconds(-600)]]) {
            // oxlint-disable-next-line no-await-in-loop -- one row after the other
            await database.query(`
                INSERT INTO ${p}concurrency_slots (limit_key, slot, job_id, lock_token, held_until, created_at)
                VALUES (${params(1)}, ${slot}, 'other', 't', ${until}, ${inSeconds(0)})
            `, [key]);
        }
    }

    for (const [key, debtUs] of debts) {
        // oxlint-disable-next-line no-await-in-loop -- one row after the other
        await database.query(`INSERT INTO ${p}rate_limits (limit_key, tat) VALUES (${params(1)}, ${
            inSeconds(debtUs / 1_000_000)})`, [key]);
    }

    for (const lane of paused) {
        // oxlint-disable-next-line no-await-in-loop -- one row after the other
        await sqlane.lanes.pauseGlobally({ connection: testAdapter.pool, lane });
    }

    jobs.sort((a, b) => a.runAtMs - b.runAtMs || (a.id < b.id ? -1 : 1));

    return { jobs, paused, held, debts };
}

/**
 * @param {Model} model
 * @param {string} key
 * @returns {ModelJob[]} The jobs blocked on the key, oldest first, without those of paused lanes.
 */
const lineOf = ({ jobs, paused }, key) => jobs.filter(job => job.blockedOn === key && !paused.has(job.lane));

/**
 * The rules of `findCandidates`.
 * @param {Model} model
 * @param {Map<string, number>} maxByLane
 * @returns {{ startable: string[], full: string[] }}
 */
function expectedCandidates(model, maxByLane) {
    const now = Date.now();
    const found = new Set([...maxByLane.keys()].filter(lane => !model.paused.has(lane)).flatMap(lane => model.jobs
        .filter(job => job.lane === lane && job.blockedOn === null && job.runAtMs <= now).slice(0, LIMIT_WINDOW_SIZE)));
    const debts = new Map(model.debts);
    /** @type {Map<string, number>} */
    const taken = new Map();
    /** @type {{ startable: string[], full: string[] }} */
    const expected = { startable: [], full: [] };

    for (const job of model.jobs.filter(row => found.has(row))) {
        let full = !job.stalledOut && job.limits.some(({ key, max }) => (model.held.get(key) ?? 0) >= max);

        for (const rate of job.stalledOut ? [] : job.rates) {
            const debt = (debts.get(rate.key) ?? 0) + incrementUs(rate);
            const [head] = lineOf(model, rate.key);

            debts.set(rate.key, debt);
            full ||= debt > allowanceUs(rate) || (head && model.jobs.indexOf(head) < model.jobs.indexOf(job));
        }

        const rank = (taken.get(job.lane) ?? 0) + 1;

        if (full) {
            expected.full.push(job.id);
        } else if (rank <= Number(maxByLane.get(job.lane))) {
            expected.startable.push(job.id);
            taken.set(job.lane, rank);
        }
    }

    return expected;
}

/**
 * The rules of `unblock` and `unblockRates`.
 * @param {Model} model
 * @param {string[]} keys
 * @param {Set<string>} locked The ids of the jobs that another transaction holds.
 * @returns {{ ids: string[], waits: { key: string, minutes: number, left: boolean }[] }}
 */
function expectedUnblock(model, keys, locked) {
    /** @type {string[]} */
    const ids = [];
    /** @type {{ key: string, minutes: number, left: boolean }[]} */
    const waits = [];

    for (const key of keys) {
        const line = lineOf(model, key);
        const free = line.filter(job => !locked.has(job.id));
        const [head] = line;

        if (head && !key.startsWith('@')) {
            const max = Number(head.limits.find(limit => limit.key === key)?.max);

            ids.push(...free.slice(0, Math.max(max - (model.held.get(key) ?? 0), 0)).map(job => job.id));
        } else if (head) {
            const rateOf = (/** @type {ModelJob} */ job) => (
                /** @type {GlobalRateLimit} */ (job.rates.find(rate => rate.key === key)));
            const debt = model.debts.get(key) ?? 0;
            const fit = Math.floor((allowanceUs(rateOf(head)) - debt) / incrementUs(rateOf(head)));
            const most = Math.min(Math.max(fit, 0), RATE_UNBLOCK_BATCH);
            const queue = most ? free.slice(0, most + 1) : [head];
            const admitted = admitQueue(debt, queue.map(rateOf), most);

            ids.push(...queue.slice(0, admitted.count).map(job => job.id));
            waits.push({
                key,
                minutes: Math.floor(nextUnblockMs(admitted.waitUs ?? 0, admitted.left) / MINUTE_MS),
                left: admitted.left,
            });
        }
    }

    return { ids: ids.toSorted(), waits };
}

/**
 * Locks the jobs in a transaction of their own, as the unblock of another process does.
 * @param {string} p
 * @param {Set<string>} ids
 * @returns {Promise<{ release: () => Promise<void> }>}
 */
async function holdJobs(p, ids) {
    const connection = await testAdapter.connect();

    await connection.begin();
    await connection.execute(`SELECT id FROM ${p}jobs WHERE id IN (${
        ['', ...ids].map(id => `'${id}'`).join(', ')}) FOR UPDATE`);

    return {
        release: async () => {
            await connection.rollback();
            connection.release();
        },
    };
}

/**
 * @param {{ key: string }} a
 * @param {{ key: string }} b
 * @returns {number}
 */
const byKey = (a, b) => (a.key < b.key ? -1 : 1);

describe('the jobs that they give, on random data', () => {
    test.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])('seed %i', async (seed) => {
        const { p, sqlane } = await freshTables(`r${seed}`);
        const random = seeded(seed * 7919);
        const model = await seedRandom(p, sqlane, random);
        const store = createStore(testAdapter.adapter, p);
        const lanes = [...new Set(model.jobs.map(job => job.lane))];
        const maxByLane = new Map(lanes.map(lane => [lane, [1, 10, 2000][Math.floor(random() * 3)]]));
        const found = await store.findCandidates(maxByLane);

        expect({ startable: found.startable.map(job => job.id), full: found.full.map(job => job.id) })
            .toStrictEqual(expectedCandidates(model, maxByLane));

        const blocked = model.jobs.filter(job => job.blockedOn !== null);
        const keys = [...new Set(blocked.map(job => String(job.blockedOn)))].toSorted();
        // Held by another transaction, as by the unblock of another process: skipped
        const locked = new Set(blocked.filter(() => random() < 0.2).map(job => job.id));
        const holder = await holdJobs(p, locked);

        try {
            const slotKeys = keys.filter(key => !key.startsWith('@'));
            const rateKeys = keys.filter(key => key.startsWith('@'));
            const expected = expectedUnblock(model, keys, locked);
            const laneOf = new Map(model.jobs.map(job => [job.id, job.lane]));
            const unblockedLanes = await store.unblock(slotKeys);
            const { lanes: ratedLanes, waits } = await store.unblockRates(rateKeys, new Map());
            const stillBlocked = new Set((await database.query(`SELECT id FROM ${p}jobs WHERE status = 'blocked'`))
                .map(row => String(row.id)));

            expect(blocked.map(job => job.id).filter(id => !stillBlocked.has(id)).toSorted())
                .toStrictEqual(expected.ids);
            expect(new Set([...unblockedLanes, ...ratedLanes])).toStrictEqual(new Set(expected.ids
                .map(id => laneOf.get(id))));
            // A key whose line is all locked asks for a check in a second
            expect(waits.map(({ key, delayMs, left }) => ({ key, minutes: Math.floor(delayMs / MINUTE_MS), left }))
                .toSorted(byKey)).toStrictEqual(expected.waits);
        } finally {
            await holder.release();
        }
    });
});

/**
 * The statements of the searches, without and with rate keys, and of the unblocks, as a runner sends them.
 * @param {Backlog} backlog
 * @returns {Promise<{ searches: import('./helpers/statements.js').Statement[],
 *     unblocks: import('./helpers/statements.js').Statement[] }>}
 */
async function statementsOf({ p, store, statements }) {
    // MySQL and MariaDB: the search knows the paused lanes from the probe
    await store.probe(null);
    await store.findCandidates(new Map([['by_customer', 20]]), new Set());
    await store.findCandidates(new Map([['rated', 20]]));

    const searches = statements.filter(({ sql }) => sql.includes(`${p}concurrency_slots`));

    statements.length = 0;
    await expect(store.unblock(['shared'])).resolves.toStrictEqual(['by_customer']);
    await expect(store.unblockRates(['@api'], new Map())).resolves.toMatchObject({ lanes: ['rated'] });

    const unblocks = statements.filter(({ sql }) => sql.includes('SKIP LOCKED') || sql.includes(`${p}jobs_blocked`));

    return { searches, unblocks };
}

/**
 * PostgreSQL: the statistics of the tables, as they are now.
 * @param {string} p
 * @param {string[]} names
 */
async function analyze(p, names) {
    for (const table of names) {
        // oxlint-disable-next-line no-await-in-loop -- one table after the other
        await database.query(`ANALYZE ${p}${table}`);
    }
}

describe('the rows that they read behind a deep backlog', () => {
    const BLOCKED = 20_000;
    const DUE = 3000;
    /** PostgreSQL: `jit_above_cost`. Above it, each run of the statement compiles its expressions, for tens of ms */
    const JIT_COST = 100_000;
    const shared = defineConcurrencyLimit({ name: 'shared', max: 1 });
    const customer = defineConcurrencyLimit({ name: 'customer', max: 5 });
    const api = defineRateLimit({ name: 'api', max: 1000, per: '1s', burst: 5 });
    const byCustomer = defineLane({
        name: 'by_customer',
        timeout: '1m',
        globalConcurrencyLimits: ({ payload }) => [shared, customer.key(/** @type {any} */ (payload).customer)],
    });
    const rated = defineLane({ name: 'rated', globalRateLimits: () => [api] });
    const paused = defineLane({ name: 'paused', timeout: '1m', globalConcurrencyLimits: () => [shared] });
    const TABLES = ['jobs', 'concurrency_slots', 'rate_limits', 'paused_lanes'];

    /**
     * 20,000 jobs blocked on each of a concurrency key and a rate key, and 3000 due jobs in each of their lanes. Then
     * 10,000 jobs of a paused lane, blocked on the concurrency key.
     * @param {string} name
     * @param {(p: string) => Promise<void>} [prepare] On the empty tables.
     * @returns {Promise<Backlog>}
     */
    const seedBacklog = async (name, prepare) => {
        const { p, sqlane } = await freshTables(name);
        /**
         * @param {import('../../src/types.js').LaneDefinition<any>[]} lanes
         * @param {number} count
         */
        const add = async (lanes, count) => {
            for (let at = 0; at < count; at += 1000) {
                const jobs = Array.from({ length: 1000 }, (_, index) => (
                    { payload: { customer: (at + index) % 2000 } }));

                for (const lane of lanes) {
                    // oxlint-disable-next-line no-await-in-loop -- one batch after the other
                    await sqlane.enqueueMany({ connection: testAdapter.pool, lane, jobs });
                }
            }
        };

        await prepare?.(p);
        await add([byCustomer, rated], BLOCKED);
        await add([paused], BLOCKED / 2);
        await sqlane.lanes.pauseGlobally({ connection: testAdapter.pool, lane: paused });
        await database.query(`UPDATE ${p}jobs SET status = 'blocked',
            blocked_on = CASE lane WHEN 'rated' THEN '@api' ELSE 'shared' END`);
        await add([byCustomer, rated], DUE);

        /** @type {import('./helpers/statements.js').Statement[]} */
        const statements = [];

        return { p, store: createStore(recordingAdapter(testAdapter.adapter, statements), p), statements };
    };

    /** The rows and index entries that a search of 500 jobs may read: tens per job, not one per job and key */
    const SEARCH_ROWS = 50 * LIMIT_WINDOW_SIZE;
    /** Those of an unblock of one job */
    const UNBLOCK_ROWS = 1000;

    test.runIf(isPostgres).each([
        // As autovacuum leaves a queue that drained; the tables of a test have no statistics before it runs
        { statistics: 'none', empty: [], full: [] },
        { statistics: 'of the empty tables', empty: TABLES, full: [] },
        { statistics: 'fresh', empty: [], full: TABLES },
    ])('postgres, statistics: $statistics: each plan, custom and generic, reads a few rows, below the cost of JIT', async ({
        statistics, empty, full,
    }) => {
        const backlog = await seedBacklog(statistics.slice(0, 2), async (p) => {
            for (const table of TABLES) {
                // oxlint-disable-next-line no-await-in-loop -- one table after the other
                await database.query(`ALTER TABLE ${p}${table} SET (autovacuum_enabled = false)`);
            }

            await analyze(p, empty);
        });

        await analyze(backlog.p, full);

        const { searches, unblocks } = await statementsOf(backlog);

        expect([searches.length, unblocks.length]).toStrictEqual([2, 2]);

        for (const mode of /** @type {const} */ (['force_custom_plan', 'force_generic_plan'])) {
            for (const [list, most] of /** @type {const} */ ([[searches, SEARCH_ROWS], [unblocks, UNBLOCK_ROWS]])) {
                for (const statement of list) {
                    // oxlint-disable-next-line no-await-in-loop -- one plan after the other
                    const { rows, cost } = await planWorkOf(database, statement, mode);

                    // Soft: a failure shows each statement that reads too much
                    expect.soft(rows, `${mode}, rows: ${statement.sql}`).toBeLessThan(most);
                    expect.soft(cost, `${mode}, cost: ${statement.sql}`).toBeLessThan(JIT_COST);
                }
            }
        }
    }, 60_000);

    test.runIf(!isPostgres)('mysql, mariadb: each statement reads a few rows', async () => {
        const { searches, unblocks } = await statementsOf(await seedBacklog('backlog'));

        // An unblock reads the heads of its keys, then locks the jobs
        expect([searches.length, unblocks.length]).toStrictEqual([2, 4]);

        for (const [list, most] of /** @type {const} */ ([[searches, SEARCH_ROWS], [unblocks, UNBLOCK_ROWS]])) {
            for (const statement of list) {
                // oxlint-disable-next-line no-await-in-loop -- one statement after the other
                await expect(rowsReadBy(database, statement)).resolves.toBeLessThan(most);
            }
        }
    }, 60_000);
});
