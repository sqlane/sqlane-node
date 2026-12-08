import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, inject, test } from 'vitest';
import {
    createSqlane,
    defineConcurrencyLimit,
    defineLane,
    defineRateLimit,
    defineSchedule,
    nextScheduledTimes,
    SchemaNotReadyError,
} from '../../src/index.js';
import { pgAdapter } from '../../src/adapters/pg.js';
import { resolveDefaults } from '../../src/defaults.js';
import { scheduleEntryOf } from '../../src/define_schedule.js';
import { buildNewJob } from '../../src/new_job.js';
import { DEFAULT_DECISION_LIMITS } from '../../src/schedule_decision.js';
import { candidateOf } from '../../src/scheduler.js';
import { insertScheduledJobsPostgres } from '../../src/store/postgres_schedules.js';
import { createStore } from '../../src/store/store.js';
import { addScheduledJob, fireTimes, registerSchedules } from './helpers/schedule_time.js';
import { createTestAdapter } from './helpers/test_adapter.js';
import { connectTestDatabase } from '../support/test_database.js';
import { handle, testLane, runnerOf, schedule } from '../support/runners.js';

/** @typedef {import('../../src/types.js').Sqlane<any>} Sqlane */
/** @typedef {import('../../src/types.js').SqlaneEvent} SqlaneEvent */
/** @typedef {import('../../src/types.js').ScheduleFiredEvent} ScheduleFiredEvent */
/** @typedef {import('../../src/store/fire_slots.js').SlotCandidate} SlotCandidate */
/** @typedef {import('../../src/store/fire_slots.js').FireResult} FireResult */

const TIMINGS = { leaseMs: 5000, renewIntervalMs: 500, recoveryIntervalMs: 500 };
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const defaults = resolveDefaults();
const isPostgres = inject('databaseDialect') === 'postgres';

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

/** @returns {string} A table prefix of its own, under the prefix of the file. */
function nextPrefix() {
    prefixCount++;

    return `${database.tablePrefix}${prefixCount}_`;
}

/**
 * A sqlane instance on the given tables.
 * @param {string} p
 * @param {Record<string, unknown>} [options]
 * @returns {{ sqlane: Sqlane, events: SqlaneEvent[] }}
 */
function instanceOn(p, options = {}) {
    /** @type {SqlaneEvent[]} */
    const events = [];
    const { timings, ...rest } = /** @type {{ timings?: object }} */ (options);
    const sqlane = createSqlane(/** @type {any} */ ({
        adapter: testAdapter.adapter,
        tablePrefix: p,
        pollInterval: '100ms',
        onEvent: (/** @type {SqlaneEvent} */ event) => events.push(event),
        timings: { ...TIMINGS, ...timings },
        ...rest,
    }));

    instances.push(sqlane);

    return { sqlane, events };
}

/**
 * @param {Record<string, unknown>} [options]
 * @returns {Promise<{ sqlane: Sqlane, p: string, events: SqlaneEvent[] }>} Migrated.
 */
async function freshSqlane(options = {}) {
    const p = nextPrefix();
    const { sqlane, events } = instanceOn(p, options);

    await sqlane.schema.migrate();

    return { sqlane, p, events };
}

/**
 * @param {string} sql With `?` placeholders: `$n` on PostgreSQL.
 * @param {unknown[]} [params]
 * @returns {Promise<Record<string, unknown>[]>}
 */
function query(sql, params = []) {
    let index = 0;

    return database.query(isPostgres ? sql.replaceAll('?', () => `$${++index}`) : sql, params);
}

/**
 * @param {unknown} value A JSON column: a text or parsed, by the driver.
 * @returns {unknown}
 */
function parsedJson(value) {
    return typeof value === 'string' ? JSON.parse(value) : value;
}

/**
 * @param {string} column
 * @returns {string} The column in ms since 1970, by the dialect.
 */
function epochMs(column) {
    return isPostgres
        ? `floor(EXTRACT(EPOCH FROM ${column}) * 1000)::bigint`
        : `TIMESTAMPDIFF(MICROSECOND, '1970-01-01', ${column}) DIV 1000`;
}

/**
 * @param {number} ms
 * @returns {string} A time parameter of the dialect.
 */
function sqlTime(ms) {
    const at = new Date(ms).toISOString();

    return isPostgres ? at : at.replace('T', ' ').replace('Z', '');
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function msOrNull(value) {
    return value === null ? null : Number(value);
}

/**
 * @param {string} p
 * @param {string} [like]
 * @returns {Promise<{ id: string, status: string, runAtMs: number }[]>}
 */
async function readJobs(p, like = '%') {
    const rows = await query(
        `SELECT id, status, ${epochMs('run_at')} AS run_at_ms FROM ${p}jobs WHERE id LIKE ? ORDER BY id`,
        [like],
    );

    return rows.map(row => ({ id: String(row.id), status: String(row.status), runAtMs: Number(row.run_at_ms) }));
}

/**
 * @param {string} p
 * @returns {Promise<{ id: string, lastSlotMs: number | null, nextMs: number | null, hash: string | null }[]>}
 */
async function readSchedules(p) {
    const rows = await query(`
        SELECT id, definition_hash, ${epochMs('last_slot_at')} AS last_slot_ms,
               ${epochMs('next_scheduled_at')} AS next_ms
          FROM ${p}schedules ORDER BY id`);

    return rows.map(row => ({
        id: String(row.id),
        lastSlotMs: msOrNull(row.last_slot_ms),
        nextMs: msOrNull(row.next_ms),
        hash: row.definition_hash === null ? null : String(row.definition_hash),
    }));
}

/**
 * Sets columns of the row of a schedule.
 * @param {string} p
 * @param {string} id `<lane>:<key>`.
 * @param {{ lastSlotMs?: number | null, createdMs?: number, pausedMs?: number, definedIn?: string,
 *     nextMs?: number | null }} columns
 */
async function setRow(p, id, { lastSlotMs, createdMs, pausedMs, definedIn, nextMs }) {
    /** @type {[string, unknown][]} */
    const sets = [];

    if (nextMs !== undefined) {
        sets.push(['next_scheduled_at', nextMs === null ? null : sqlTime(nextMs)]);
    }

    if (lastSlotMs !== undefined) {
        sets.push(['last_slot_at', lastSlotMs === null ? null : sqlTime(lastSlotMs)]);
    }

    if (createdMs !== undefined) {
        sets.push(['created_at', sqlTime(createdMs)]);
    }

    if (pausedMs !== undefined) {
        sets.push(['paused_at', sqlTime(pausedMs)]);
    }

    if (definedIn !== undefined) {
        sets.push(['defined_in', definedIn]);
    }

    await query(`UPDATE ${p}schedules SET ${sets.map(([column]) => `${column} = ?`).join(', ')} WHERE id = ?`, [
        ...sets.map(([, value]) => value),
        id,
    ]);
}

/**
 * Sets the coverage of a schedule (of its key).
 * @param {string} p
 * @param {string} lane
 * @param {{ coveredMs: number, lastFiredMs?: number | null }} times
 */
async function setCoverage(p, lane, { coveredMs, lastFiredMs = null }) {
    await query(`UPDATE ${p}schedule_coverage SET covered_since = ?, last_fired_at = ? WHERE lane = ? AND scope = ?`, [
        sqlTime(coveredMs),
        lastFiredMs === null ? null : sqlTime(lastFiredMs),
        lane,
        'k',
    ]);
}

/**
 * @param {string} p
 * @returns {Promise<{ lane: string, coveredMs: number, lastFiredMs: number | null }[]>}
 */
async function readCoverage(p) {
    const rows = await query(`
        SELECT lane, ${epochMs('covered_since')} AS covered_ms, ${epochMs('last_fired_at')} AS last_fired_ms
          FROM ${p}schedule_coverage ORDER BY lane`);

    return rows.map(row => ({
        lane: String(row.lane),
        coveredMs: Number(row.covered_ms),
        lastFiredMs: msOrNull(row.last_fired_ms),
    }));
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
        await sleep(20);
    }
}

/** @returns {Promise<number>} The database clock. */
async function dbNow() {
    const [row] = await query(isPostgres
        ? 'SELECT floor(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint AS now_ms'
        : 'SELECT TIMESTAMPDIFF(MICROSECOND, \'1970-01-01\', UTC_TIMESTAMP(3)) DIV 1000 AS now_ms');

    return Number(row.now_ms);
}

/**
 * Waits until the latest hourly time is late (more than 1 minute old), and the next one is not near.
 * @returns {Promise<number>} The database clock then.
 */
async function awayFromSlot() {
    const now = await dbNow();
    const intoHour = now % HOUR_MS;
    let waitMs = 0;

    if (intoHour < 70_000) {
        waitMs = 70_000 - intoHour;
    } else if (intoHour > HOUR_MS - 30_000) {
        waitMs = HOUR_MS - intoHour + 70_000;
    }

    await sleep(waitMs);

    return dbNow();
}

/**
 * The entry of a code-defined schedule of the lane, key `k`.
 * @param {string} lane
 * @param {Record<string, unknown>} [options] Of `defineSchedule()`: default `timing: { every: '1h' }`.
 * @returns {import('../../src/schedule.js').ScheduleEntry}
 */
function entryOf(lane, options = {}) {
    return scheduleEntryOf(defineSchedule(/** @type {any} */ ({
        lane: defineLane({ name: lane }),
        key: 'k',
        timing: { every: '1h' },
        payload: {},
        ...options,
    })));
}

/**
 * The job of a time, as the scheduler builds it.
 * @param {SlotCandidate} candidate
 * @param {boolean} [late]
 * @returns {import('../../src/new_job.js').NewJob}
 */
function slotJob(candidate, late = false) {
    return buildNewJob({
        lane: candidate.lane,
        definition: defineLane({ name: candidate.lane }),
        defaults,
        payload: {},
        options: late ? {} : { runAt: new Date(candidate.due) },
        maxPayloadBytes: 1024,
        slot: { at: candidate.slot, key: candidate.key },
    });
}

/**
 * The fire of the store, as the scheduler calls it.
 * @param {string} p
 * @param {{ lane: string, slot: number, options?: Record<string, unknown>, insertMissing?: boolean }[]} slots
 * @param {Partial<import('../../src/store/fire_slots.js').FireParams>} [params]
 * @param {import('../../src/store/store.js').Store} [store]
 * @returns {Promise<FireResult>}
 */
function fire(p, slots, params = {}, store = createStore(testAdapter.adapter, p)) {
    const candidates = slots.map(({ lane, slot, options, insertMissing }) => ({
        ...candidateOf(entryOf(lane, options), slot),
        ...(insertMissing ? { insertMissing } : {}),
    })).toSorted((a, b) => (a.id < b.id ? -1 : 1));

    return store.fireSlots({
        candidates,
        buildJob: slotJob,
        notifyChannel: null,
        now: Date.now,
        limits: DEFAULT_DECISION_LIMITS,
        ...params,
    });
}

/**
 * Registers schedules as start() does (row and coverage), with the latest handled time moved back.
 * @param {string} p
 * @param {string[]} lanes
 * @param {number} lastSlotMs
 * @param {Record<string, unknown>} [options]
 */
async function register(p, lanes, lastSlotMs, options) {
    await createStore(testAdapter.adapter, p).registerSchedules(lanes.map(lane => entryOf(lane, options)), Date.now);

    for (const lane of lanes) {
        // oxlint-disable-next-line no-await-in-loop -- one row after the other
        await setRow(p, `${lane}:k`, { lastSlotMs });
    }
}

/**
 * Moves the creation and the coverage of a registered schedule back: its times since then are covered.
 * @param {string} p
 * @param {string} lane
 * @param {number} sinceMs
 */
async function coveredSince(p, lane, sinceMs) {
    await setRow(p, `${lane}:k`, { createdMs: sinceMs });
    await setCoverage(p, lane, { coveredMs: sinceMs, lastFiredMs: await dbNow() });
}

/**
 * @param {FireResult[]} results
 * @returns {string[]} The outcomes of all results, sorted.
 */
function outcomes(results) {
    return results.flatMap(result => [...result.decided.map(({ outcome }) => outcome), ...result.busy.map(() => 'busy')])
        .toSorted();
}

/**
 * @param {SqlaneEvent[]} events
 * @returns {ScheduleFiredEvent[]}
 */
function firedOf(events) {
    return /** @type {ScheduleFiredEvent[]} */ (events.filter(({ type }) => type === 'schedule_fired'));
}

/**
 * An adapter whose statements on the schedules fail with a connection error while `down` is set.
 * @returns {{ adapter: import('../../src/types.js').Adapter<any>, state: { down: boolean } }}
 */
function flakyAdapter() {
    const state = { down: true };
    const { queue } = testAdapter.adapter;

    return {
        state,
        adapter: {
            ...testAdapter.adapter,
            queue: {
                ...queue,
                query: (sql, params) => (state.down && sql.includes('schedules')
                    ? Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }))
                    : queue.query(sql, params)),
            },
        },
    };
}

/**
 * An adapter that counts the inserts of jobs in its queue transactions.
 * @param {string} p
 * @returns {{ adapter: import('../../src/types.js').Adapter<any>, counts: { inserts: number } }}
 */
function countingAdapter(p) {
    const counts = { inserts: 0 };
    const { adapter } = testAdapter;

    return {
        counts,
        adapter: {
            ...adapter,
            queueTransaction: func => adapter.queueTransaction(executor => func({
                ...executor,
                query: (sql, params) => {
                    counts.inserts += Number(sql.includes(`INSERT INTO ${p}jobs `));

                    return executor.query(sql, params);
                },
            })),
        },
    };
}

/**
 * The adapter of the tests, whose queue runs a function before the write of a definition copy.
 * @param {string} p
 * @param {() => Promise<void>} before
 * @returns {import('../../src/types.js').Adapter<any>}
 */
function adapterBeforeCopy(p, before) {
    const { adapter } = testAdapter;

    return {
        ...adapter,
        queue: {
            ...adapter.queue,
            query: async (sql, params) => {
                if (sql.includes(`UPDATE ${p}schedules`) && sql.includes('timing_cron = ')) {
                    await before();
                }

                return adapter.queue.query(sql, params);
            },
        },
    };
}

/**
 * @param {string[]} lanes
 * @param {number} round
 * @param {number} even
 * @param {number} odd
 * @returns {{ lane: string, slot: number }[]} The time of each lane: even or odd, by its index and the round.
 */
function alternating(lanes, round, even, odd) {
    return lanes.map((lane, index) => ({ lane, slot: (index + round) % 2 ? odd : even }));
}

/**
 * The handler of a scheduled job: the first time fails its first attempt, then runs for 1.3 s; the second time fails
 * both attempts; the later ones run 100 ms.
 * @returns {{ handler: import('../../src/types.js').Handler, calls: object[], slots: Date[], startedAt: number[],
 *     maxActive: number }}
 */
function scheduledRuns() {
    const state = {
        /** @type {object[]} */
        calls: [],
        /** @type {Date[]} */
        slots: [],
        /** @type {number[]} */
        startedAt: [],
        maxActive: 0,
        active: 0,
        /** @type {import('../../src/types.js').Handler} */
        handler: async ({ payload, job }) => {
            const { scheduledAt } = /** @type {import('../../src/types.js').JobSchedule} */ (job.schedule);

            if (!state.slots.some(slot => slot.getTime() === scheduledAt.getTime())) {
                state.slots.push(scheduledAt);
            }

            const index = state.slots.findIndex(slot => slot.getTime() === scheduledAt.getTime());

            state.calls.push({ id: job.id, payload, schedule: job.schedule, attempt: job.attempt });
            state.startedAt.push(Date.now());
            state.active++;
            state.maxActive = Math.max(state.maxActive, state.active);

            try {
                if ((index === 0 && job.attempt === 1) || index === 1) {
                    throw new Error('fails');
                }

                await sleep(index === 0 ? 1300 : 100);
            } finally {
                state.active--;
            }
        },
    };

    return state;
}

/**
 * @param {number} now The database time.
 * @returns {{ slot: number, options: { every: string, jitter: string, key: string } }} The next time of
 *     `every: '10s'` at least 1.5 s away, and a key whose jitter of `9s` puts the job of the time 3 s or more after it.
 */
function slotWithOffset(now) {
    const slot = (Math.floor((now + 1500) / 10_000) + 1) * 10_000;

    for (let index = 0; ; index++) {
        const options = { every: '10s', jitter: '9s', key: `k${index}` };

        if (candidateOf(scheduleEntryOf(schedule('tick', options)), slot).due - slot >= 3000) {
            return { slot, options };
        }
    }
}

/**
 * The wake of another process: NOTIFY on PostgreSQL, a hint in memory on MySQL and MariaDB.
 * @returns {Record<string, unknown>}
 */
function wakeOptions() {
    if (isPostgres) {
        return { adapter: pgAdapter(testAdapter.pool, { dialect: 'postgres', notify: true }), pollInterval: '1m' };
    }

    /** @type {Set<(message: string) => void>} */
    const subscribers = new Set();

    return {
        pollInterval: '1m',
        hint: {
            publish: async (/** @type {string} */ _, /** @type {string} */ message) => {
                for (const onMessage of subscribers) {
                    onMessage(message);
                }
            },
            subscribe: async (/** @type {string} */ _, /** @type {(message: string) => void} */ onMessage) => {
                subscribers.add(onMessage);

                return async () => {
                    subscribers.delete(onMessage);
                };
            },
        },
    };
}

/**
 * @param {string} jobId
 * @returns {import('../../src/types.js').Handler} Throws for that job.
 */
function failingOn(jobId) {
    return ({ job }) => {
        if (job.id === jobId) {
            throw new Error('fails');
        }
    };
}

/**
 * @param {{ lane: string }} a
 * @param {{ lane: string }} b
 * @returns {number}
 */
function byLane(a, b) {
    return a.lane < b.lane ? -1 : 1;
}

/** @returns {import('../../src/types.js').ScheduleDefinition[]} Every 1 h: catchUp latest, none, none. */
function missedSchedules() {
    return [
        schedule('once', { every: '1h' }),
        schedule('skip', { every: '1h', catchUp: 'none' }),
        schedule('covered', { every: '1h', catchUp: 'none' }),
    ];
}

/**
 * @param {Date} at
 * @param {number} attempt
 * @returns {object} A call of the handler of `scheduledRuns()`, for the lane nightly.
 */
function nightlyCall(at, attempt) {
    return {
        id: `nightly:schedule:k:${at.toISOString()}`,
        payload: { region: 'eu' },
        schedule: { key: 'k', scheduledAt: at, addedBy: 'scheduled_time' },
        attempt,
    };
}

describe('start()', () => {
    test('without the migration: a SchemaNotReadyError that says to run schema.migrate(), and no timer', async () => {
        const p = nextPrefix();
        const { sqlane } = instanceOn(p);

        runnerOf(sqlane).mount([schedule('tick', { every: '1s' })]);

        await expect(runnerOf(sqlane).start()).rejects.toThrow(SchemaNotReadyError);
        await expect(runnerOf(sqlane).start()).rejects.toThrow(new SchemaNotReadyError(
            `start(): the table ${p}migrations is missing: run schema.migrate()`,
            { reason: 'missing_migrations' },
        ));
    });

    test('a database that is down: start() resolves, reports the error, and registers when it is back', async () => {
        const { p } = await freshSqlane();
        const { adapter, state } = flakyAdapter();
        const { sqlane, events } = instanceOn(p, { adapter, timings: { schedules: { retryMs: 200 } } });

        runnerOf(sqlane).mount([schedule('tick', { every: '1s' })]);
        await runnerOf(sqlane).start();
        expect(events).toMatchObject([{ type: 'error', operation: 'schedule_fire' }]);
        state.down = false;
        await waitFor(async () => (await readJobs(p)).length > 0);
    });
});

describe('the fire of the store', () => {
    test('10 concurrent fires of one on-time time: one job; the others are busy or lost, and never wait', async () => {
        const { p } = await freshSqlane();
        const slot = Math.floor((await dbNow()) / 1000) * 1000;

        await register(p, ['tick'], slot - HOUR_MS);

        const results = await Promise.all(Array.from({ length: 10 }, () => fire(p, [{ lane: 'tick', slot }])));

        expect(outcomes(results).filter(outcome => outcome === 'add')).toHaveLength(1);
        expect(outcomes(results).filter(outcome => !['busy', 'lost'].includes(outcome))).toStrictEqual(['add']);
        await expect(readJobs(p)).resolves.toMatchObject([{ id: `tick:schedule:k:${new Date(slot).toISOString()}` }]);
    });

    test('the job of a time keeps its global limits and rate limits', async () => {
        const { p } = await freshSqlane();
        const slot = Math.floor((await dbNow()) / 1000) * 1000;
        const api = defineRateLimit({ name: 'api', max: 10, per: '1s', burst: 2 });
        const tenant = defineConcurrencyLimit({ name: 'tenant', max: 3 });

        await register(p, ['tick'], slot - HOUR_MS);
        await fire(p, [{ lane: 'tick', slot }], {
            buildJob: candidate => buildNewJob({
                lane: candidate.lane,
                definition: defineLane({ name: candidate.lane }),
                defaults,
                payload: {},
                options: {
                    globalConcurrencyLimits: [tenant.key('eu')],
                    globalRateLimits: [api.key('eu', { cost: 2 })],
                },
                maxPayloadBytes: 1024,
                slot: { at: candidate.slot, key: 'k' },
            }),
        });

        const [job] = await query(`SELECT limit_keys, rate_limits FROM ${p}jobs`);

        expect([job.limit_keys, job.rate_limits].map(parsedJson))
            .toStrictEqual([['tenant:eu'], [{ key: '@api:eu', max: 10, per_us: 1_000_000, burst: 2, cost: 2 }]]);
    });

    test('the job of a time keeps a null payload', async () => {
        const { p } = await freshSqlane();
        const slot = Math.floor((await dbNow()) / 1000) * 1000;

        await register(p, ['tick'], slot - HOUR_MS);
        await fire(p, [{ lane: 'tick', slot }], {
            buildJob: candidate => buildNewJob({
                lane: candidate.lane,
                definition: defineLane({ name: candidate.lane }),
                defaults,
                payload: null,
                options: undefined,
                maxPayloadBytes: 1024,
                slot: { at: candidate.slot, key: 'k' },
            }),
        });

        const rows = await query(`SELECT payload FROM ${p}payloads`);

        expect(rows.map(row => parsedJson(row.payload))).toStrictEqual([null]);
    });

    test('a holder that sleeps under the lock: the others return at once, busy', async () => {
        const { p } = await freshSqlane();
        const slot = Math.floor((await dbNow()) / 1000) * 1000;

        await register(p, ['tick'], slot - HOUR_MS);

        const holder = fire(p, [{ lane: 'tick', slot }], { hooks: { afterLock: () => sleep(1500) } });

        await sleep(200);

        const startedAt = Date.now();
        const others = await Promise.all(Array.from({ length: 5 }, () => fire(p, [{ lane: 'tick', slot }])));

        expect(Date.now() - startedAt).toBeLessThan(1000);
        expect(outcomes(others)).toStrictEqual(Array.from({ length: 5 }, () => 'busy'));
        expect(outcomes([await holder])).toStrictEqual(['add']);
    });

    test('a time superseded while its row was held: the later time is added, the earlier one is lost', async () => {
        const { p } = await freshSqlane();
        const slot = Math.floor((await dbNow()) / 1000) * 1000;

        await register(p, ['tick'], slot - HOUR_MS);

        const holder = fire(p, [{ lane: 'tick', slot: slot - 2000 }], {
            hooks: {
                afterLock: async () => {
                    await sleep(500);
                    throw new Error('rolled back');
                },
            },
        });

        await sleep(200);
        expect(outcomes([await fire(p, [{ lane: 'tick', slot: slot - 2000 }])])).toStrictEqual(['busy']);
        await expect(holder).rejects.toThrow('rolled back');
        expect(outcomes([await fire(p, [{ lane: 'tick', slot }])])).toStrictEqual(['add']);
        expect(outcomes([await fire(p, [{ lane: 'tick', slot: slot - 2000 }])])).toStrictEqual(['lost']);
        await expect(readJobs(p)).resolves.toMatchObject([{ id: `tick:schedule:k:${new Date(slot).toISOString()}` }]);
    });

    test('the winner rolls back: the next fire wins the time, one job', async () => {
        const { p } = await freshSqlane();
        const slot = Math.floor((await dbNow()) / 1000) * 1000;

        await register(p, ['tick'], slot - HOUR_MS);

        const holder = fire(p, [{ lane: 'tick', slot }], {
            hooks: {
                afterInsert: async () => {
                    await sleep(500);
                    throw new Error('rolled back');
                },
            },
        });

        await sleep(200);
        expect(outcomes([await fire(p, [{ lane: 'tick', slot }])])).toStrictEqual(['busy']);
        await expect(holder).rejects.toThrow('rolled back');
        expect(outcomes([await fire(p, [{ lane: 'tick', slot }])])).toStrictEqual(['add']);
        await expect(readJobs(p)).resolves.toHaveLength(1);
        await expect(query(`SELECT job_id FROM ${p}schedule_unfinished_jobs`)).resolves.toHaveLength(1);
    });

    test('two processes over overlapping schedules, on time and late: no deadlock, one winner per time', async () => {
        const { p } = await freshSqlane();
        const now = await dbNow();
        const onTime = Math.floor(now / 1000) * 1000;
        const late = onTime - (2 * HOUR_MS);
        const lanes = Array.from({ length: 30 }, (_, index) => `s_${String(index).padStart(2, '0')}`);

        await register(p, lanes, late - HOUR_MS);

        const results = await Promise.all(Array.from({ length: 6 }, (_, round) => fire(
            p,
            alternating(lanes, round, late, onTime),
        )));
        const won = results.flatMap(result => result.decided.filter(({ outcome }) => outcome === 'add'));
        const jobs = await readJobs(p);

        // A schedule can win both times (late, then on time): one winner per time, not per schedule
        expect(new Set(won.map(({ id, slot }) => `${id} ${slot}`)).size).toBe(won.length);
        expect(jobs.map(({ id }) => id).toSorted()).toStrictEqual(won.map(({ jobId }) => jobId).toSorted());
        expect((await readSchedules(p)).every(row => Number(row.lastSlotMs) >= late)).toBe(true);
    });

    test('the decision under the lock: lost, before the schedule, no runner, deferred, paused, defined in the '
        + 'database, overlap; late', async () => {
        const { p } = await freshSqlane();
        const now = await dbNow();
        const slot = Math.floor(now / HOUR_MS) * HOUR_MS;
        const none = { catchUp: 'none' };
        const prevent = { overlap: 'prevent' };

        await register(p, ['a', 'b', 'c', 'd', 'g', 'h', 'i'], slot - (3 * HOUR_MS));
        await register(p, ['e', 'f'], slot - (3 * HOUR_MS), none);
        // a: at or before the latest handled time
        await setRow(p, 'a:k', { lastSlotMs: slot });
        // b: none handled, and the time is before the row was created
        await setRow(p, 'b:k', { lastSlotMs: null, createdMs: slot - (HOUR_MS / 2) });
        // c: 2 days old, while no runner fired it: beyond the reach of catchUp: 'latest'
        await setRow(p, 'c:k', { lastSlotMs: null, createdMs: slot - (3 * DAY_MS) });
        // f: catchUp: 'none', but a runner fired the schedule all along: a late time, added
        await setCoverage(p, 'f', { coveredMs: slot - (3 * HOUR_MS), lastFiredMs: now });
        await setRow(p, 'g:k', { pausedMs: now });
        await setRow(p, 'h:k', { definedIn: 'database' });

        const result = await fire(p, [
            { lane: 'a', slot: slot - HOUR_MS },
            { lane: 'b', slot: slot - HOUR_MS },
            { lane: 'c', slot: slot - (2 * DAY_MS) },
            { lane: 'd', slot: now + 5000 },
            { lane: 'e', slot: slot - HOUR_MS, options: none },
            { lane: 'f', slot: slot - HOUR_MS, options: none },
            { lane: 'g', slot: slot - HOUR_MS },
            { lane: 'h', slot: slot - HOUR_MS },
            { lane: 'i', slot: slot - (2 * HOUR_MS), options: prevent },
        ]);

        expect(result.decided.map(({ id, outcome, late }) => [id, outcome, late]).toSorted()).toStrictEqual([
            ['a:k', 'lost', true],
            ['b:k', 'lost', true],
            ['c:k', 'skipped_no_runner', true],
            ['e:k', 'skipped_no_runner', true],
            ['f:k', 'add', true],
            ['g:k', 'paused', true],
            ['h:k', 'defined_in_database', true],
            ['i:k', 'add', true],
        ]);
        expect(result.deferred).toStrictEqual(['d:k']);

        // i: its job of 2 hours ago is pending: overlap: 'prevent' drops the next time, which counts as handled
        const dropped = await fire(p, [{ lane: 'i', slot: slot - HOUR_MS, options: prevent }]);

        expect(dropped.decided).toMatchObject([{ id: 'i:k', outcome: 'overlap_dropped', jobId: null }]);
        await expect(readJobs(p)).resolves.toMatchObject([
            { id: `f:schedule:k:${new Date(slot - HOUR_MS).toISOString()}` },
            { id: `i:schedule:k:${new Date(slot - (2 * HOUR_MS)).toISOString()}` },
        ]);
        await expect(readSchedules(p)).resolves.toContainEqual(expect.objectContaining({
            id: 'i:k', lastSlotMs: slot - HOUR_MS, nextMs: slot,
        }));
    });

    test('after a manual DELETE of the row: a time creates it again and wins', async () => {
        const { p } = await freshSqlane();
        const slot = Math.floor((await dbNow()) / 1000) * 1000;

        expect(outcomes([await fire(p, [{ lane: 'tick', slot }])])).toStrictEqual(['busy']);
        expect(outcomes([await fire(p, [{ lane: 'tick', slot, insertMissing: true }])])).toStrictEqual(['add']);
        await expect(readSchedules(p)).resolves.toMatchObject([{ id: 'tick:k', lastSlotMs: slot }]);
    });

    test('after the retention of the job: the row still holds the time', async () => {
        const { p } = await freshSqlane();
        const slot = Math.floor((await dbNow()) / 1000) * 1000;

        await register(p, ['tick'], slot - HOUR_MS);
        expect(outcomes([await fire(p, [{ lane: 'tick', slot }])])).toStrictEqual(['add']);
        await query(`DELETE FROM ${p}jobs`);

        expect(outcomes([await fire(p, [{ lane: 'tick', slot }])])).toStrictEqual(['lost']);
        await expect(readJobs(p)).resolves.toStrictEqual([]);
    });

    test('a definition that changed: the fire writes its copy and hash to the row', async () => {
        const { p } = await freshSqlane();
        const slot = Math.floor((await dbNow()) / 1000) * 1000;
        const eu = { payload: { region: 'eu' } };

        await register(p, ['tick'], slot - HOUR_MS);
        await fire(p, [{ lane: 'tick', slot, options: eu }]);

        await expect(readSchedules(p)).resolves.toMatchObject([{ id: 'tick:k', hash: entryOf('tick', eu).copy.hash }]);
        await expect(query(`SELECT payload FROM ${p}schedules`).then(rows => rows.map(row => parsedJson(row.payload))))
            .resolves.toStrictEqual([{ region: 'eu' }]);
    });

    test('250 times of 250 lanes: one insert statement per transaction of 100', async () => {
        const { p } = await freshSqlane();
        const slot = Math.floor((await dbNow()) / 1000) * 1000;
        const lanes = Array.from({ length: 250 }, (_, index) => `n_${String(index).padStart(3, '0')}`);
        const { adapter: counting, counts } = countingAdapter(p);
        const store = createStore(counting, p);
        const results = [];

        await register(p, lanes, slot - HOUR_MS);

        for (let start = 0; start < 250; start += 100) {
            counts.inserts = 0;
            // oxlint-disable-next-line no-await-in-loop -- one transaction at a time
            results.push(await fire(p, lanes.slice(start, start + 100).map(lane => ({ lane, slot })), {}, store));
            // MySQL and MariaDB: the INSERT of the jobs, once per chunk of 500
            expect(counts.inserts).toBe(1);
        }

        expect(results.map(result => result.decided.length)).toStrictEqual([100, 100, 50]);
        await expect(readJobs(p)).resolves.toHaveLength(250);
    });

    test.runIf(isPostgres)('PostgreSQL: one insert of 3 lanes sends 3 notifications', async () => {
        const { p } = await freshSqlane();
        const listener = new Client({ connectionString: inject('databaseUrl') });
        /** @type {string[]} */
        const messages = [];

        await listener.connect();

        try {
            listener.on('notification', message => messages.push(String(message.payload)));
            await listener.query(`LISTEN ${p}ready`);

            const jobs = ['alpha', 'beta', 'gamma', 'alpha'].map((name, index) => buildNewJob({
                lane: name, definition: defineLane({ name }), defaults, payload: {}, options: { dedupeKey: `j${index}` }, maxPayloadBytes: 1024,
            }));

            await testAdapter.adapter.queueTransaction(executor => insertScheduledJobsPostgres(executor, p, jobs, {
                enqueueToken: 't',
                notifyChannel: `${p}ready`,
            }));
            await waitFor(() => messages.length >= 3, 3000);
            await sleep(100);

            expect(messages.toSorted()).toStrictEqual(['alpha', 'beta', 'gamma']);
            // Ordinary jobs: no row of an unfinished job of a schedule
            await expect(query(`SELECT job_id FROM ${p}schedule_unfinished_jobs`)).resolves.toStrictEqual([]);
        } finally {
            await listener.end();
        }
    });
});

describe('the coverage', () => {
    test('a stamp keeps the start of a continuous firing, restarts it after a gap, and skips a recent stamp', async () => {
        const { p } = await freshSqlane();
        const store = createStore(testAdapter.adapter, p);
        const now = await dbNow();

        await register(p, ['a', 'b', 'c'], now - HOUR_MS);
        await setCoverage(p, 'a', { coveredMs: now - HOUR_MS, lastFiredMs: now - 10_000 });
        await setCoverage(p, 'b', { coveredMs: now - HOUR_MS, lastFiredMs: now - (2 * MINUTE_MS) });
        await setCoverage(p, 'c', { coveredMs: now - HOUR_MS, lastFiredMs: now - 2000 });
        await store.stampCoverage(
            ['a', 'b', 'c'].map(lane => ({ lane, scope: 'k' })),
            { gapMs: MINUTE_MS, minAgeMs: 5000 },
        );

        const [a, b, c] = await readCoverage(p);
        const after = await dbNow();

        // a: within the gap: its start holds
        expect(a.coveredMs).toBe(now - HOUR_MS);
        expect(a.lastFiredMs).toBeGreaterThanOrEqual(now - 1000);
        // b: a gap of 2 minutes: the firing starts again now
        expect(b.coveredMs).toBeGreaterThanOrEqual(now - 1000);
        expect(b.coveredMs).toBeLessThanOrEqual(after);
        // c: stamped 2 s ago: no write
        expect(c).toStrictEqual({ lane: 'c', coveredMs: now - HOUR_MS, lastFiredMs: now - 2000 });
    });

    test('a late time of a schedule that a runner fired all along is added, even with catchUp: none', async () => {
        const { p } = await freshSqlane();
        const now = await dbNow();
        const slot = Math.floor(now / MINUTE_MS) * MINUTE_MS;
        const options = { timing: { every: '1m' }, catchUp: 'none' };

        await register(p, ['tick'], slot - (3 * MINUTE_MS), options);
        await coveredSince(p, 'tick', now - HOUR_MS);

        const result = await fire(p, [{ lane: 'tick', slot: slot - (2 * MINUTE_MS), options }]);

        expect(result.decided).toMatchObject([{ outcome: 'add', late: true }]);
        await expect(readCoverage(p)).resolves.toMatchObject([{ lane: 'tick', coveredMs: now - HOUR_MS }]);
    });
});

/**
 * A schedule whose runner stopped 1 h before its latest time: its row and a coverage row of a past firing (from 3 days
 * ago to 1 h before the latest time).
 * @param {string} p
 * @param {string} lane
 * @param {number} latest The latest scheduled time.
 */
async function stoppedBefore(p, lane, latest) {
    await setRow(p, `${lane}:k`, { lastSlotMs: latest - HOUR_MS, createdMs: latest - (2 * HOUR_MS) });
    await setCoverage(p, lane, { coveredMs: latest - (3 * DAY_MS), lastFiredMs: latest - HOUR_MS });
}

const NOW_SQL = isPostgres ? 'clock_timestamp()' : 'UTC_TIMESTAMP(3)';

/**
 * @param {number} now
 * @returns {number} The latest Sunday 00:00 UTC at least 1 day before the instant.
 */
function sundayOverADayOld(now) {
    const [next] = nextScheduledTimes({ timing: { cron: '0 0 * * 0' }, after: new Date(now - (8 * DAY_MS)) });

    return next.getTime() < now - DAY_MS ? next.getTime() : next.getTime() - (7 * DAY_MS);
}

describe('a coverage row of a past firing: the time passed with no runner, before any new stamp', () => {
    const none = { timing: { every: '1h' }, catchUp: 'none' };

    test('a mount just after start(), within the stamp interval: catchUp none adds no job', async () => {
        const { p } = await freshSqlane();
        const latest = Math.floor((await awayFromSlot()) / HOUR_MS) * HOUR_MS;
        const first = instanceOn(p);

        runnerOf(first.sqlane).mount([schedule('gone', { every: '1h', catchUp: 'none' })]);
        await runnerOf(first.sqlane).start();
        await first.sqlane.close({ deadline: 0 });
        await stoppedBefore(p, 'gone', latest);

        const { sqlane, events } = instanceOn(p);

        runnerOf(sqlane).mount([schedule('other', { every: '1h' })]);
        await runnerOf(sqlane).start();
        // Its stamp has just run: the next one is at least 5 s away
        runnerOf(sqlane).mount([schedule('gone', { every: '1h', catchUp: 'none' })]);
        await sleep(3000);

        await expect(readJobs(p, 'gone:%')).resolves.toStrictEqual([]);
        expect(firedOf(events).filter(event => event.lane === 'gone')).toStrictEqual([]);
        await expect(readSchedules(p)).resolves.toContainEqual(expect.objectContaining({
            id: 'gone:k', lastSlotMs: latest - HOUR_MS, nextMs: latest + HOUR_MS,
        }));
    }, 120_000);

    test('a fire without a stamp (the stamp failed): catchUp none skips; latest skips a time over 1 day old',
        async () => {
            const { p } = await freshSqlane();
            const now = await dbNow();
            const latest = Math.floor(now / HOUR_MS) * HOUR_MS;
            const latestOpts = { timing: { cron: '0 0 * * 0' } };
            const weekly = sundayOverADayOld(now);

            await register(p, ['none_gap'], latest - HOUR_MS, none);
            await register(p, ['weekly'], weekly - (7 * DAY_MS), latestOpts);
            await stoppedBefore(p, 'none_gap', latest);
            await setRow(p, 'weekly:k', { lastSlotMs: weekly - (7 * DAY_MS), createdMs: weekly - (8 * DAY_MS) });
            await setCoverage(p, 'weekly', { coveredMs: weekly - (8 * DAY_MS), lastFiredMs: weekly - DAY_MS });

            const result = await fire(p, [
                { lane: 'none_gap', slot: latest, options: none },
                { lane: 'weekly', slot: weekly, options: latestOpts },
            ]);

            expect(result.decided.map(({ id, outcome }) => [id, outcome]).toSorted()).toStrictEqual([
                ['none_gap:k', 'skipped_no_runner'],
                ['weekly:k', 'skipped_no_runner'],
            ]);
            await expect(readJobs(p)).resolves.toStrictEqual([]);
        });

    test('2 processes after an outage: the stamp of one holds the coverage row, the fire of the other decides no '
        + 'runner', async () => {
        const { p } = await freshSqlane();
        const latest = Math.floor((await dbNow()) / HOUR_MS) * HOUR_MS;
        const held = Promise.withResolvers();
        const release = Promise.withResolvers();

        await register(p, ['gone'], latest - HOUR_MS, none);
        await stoppedBefore(p, 'gone', latest);

        // The stamp of the other process, not committed yet: the restart of the firing
        const holder = testAdapter.adapter.queueTransaction(async (executor) => {
            await executor.query(`UPDATE ${p}schedule_coverage SET covered_since = ${NOW_SQL}, last_fired_at = ${NOW_SQL}
                WHERE lane = 'gone'`, []);
            held.resolve(undefined);
            await release.promise;
        });

        await held.promise;

        try {
            const result = await fire(p, [{ lane: 'gone', slot: latest, options: none }]);

            expect(result.decided).toMatchObject([{ id: 'gone:k', outcome: 'skipped_no_runner' }]);
        } finally {
            release.resolve(undefined);
            await holder;
        }

        await expect(readJobs(p)).resolves.toStrictEqual([]);
    });
});

/**
 * The decision of a fire of one time; a fire that found the row held (the sweep of the job ends locks it a moment)
 * is tried again.
 * @param {Sqlane} sqlane
 * @param {any} definition The schedule.
 * @param {number} slot
 * @returns {Promise<any>}
 */
async function decisionOf(sqlane, definition, slot) {
    for (let attempt = 0; attempt < 50; attempt++) {
        // oxlint-disable-next-line no-await-in-loop -- one try after the other
        const [{ decided }] = await fireTimes(sqlane, definition, [slot]);

        if (decided.length) {
            return decided[0];
        }

        // oxlint-disable-next-line no-await-in-loop -- one try after the other
        await sleep(50);
    }

    return undefined;
}

describe('overlap: prevent', () => {
    test('the row of an unfinished job: a rerun of the completed job puts it back; a stall past maxStalls fails the '
        + 'job and deletes it', async () => {
        const lane = defineLane({ name: 'report' });
        const report = defineSchedule({ lane, key: 'k', timing: { every: '1m' }, overlap: 'prevent', payload: {} });
        const { sqlane, p } = await freshSqlane();
        const slot = Math.floor((await dbNow()) / MINUTE_MS) * MINUTE_MS;
        const unfinished = async () => (await query(`SELECT job_id FROM ${p}schedule_unfinished_jobs`))
            .map(row => row.job_id);

        await registerSchedules(sqlane, [report]);
        await coveredSince(p, 'report', slot - HOUR_MS);

        const [fired] = await fireTimes(sqlane, report, [slot]);
        const jobId = String(fired.decided[0].jobId);

        runnerOf(sqlane).mount([handle(lane, () => {})]);
        await expect(runnerOf(sqlane).drain()).resolves.toMatchObject({ completed: 1 });
        await expect(unfinished()).resolves.toStrictEqual([]);

        await expect(sqlane.jobs.rerun({ connection: testAdapter.pool, jobIds: [jobId] }))
            .resolves.toMatchObject({ affectedCount: 1 });
        await expect(unfinished()).resolves.toStrictEqual([jobId]);

        // As the stall recovery leaves a job past its maxStalls: its claim fails it
        await query(`UPDATE ${p}jobs SET stalls = max_stalls + 1 WHERE id = ?`, [jobId]);
        await expect(runnerOf(sqlane).drain()).resolves.toMatchObject({ failed: 1 });
        await expect(readJobs(p)).resolves.toMatchObject([{ id: jobId, status: 'failed' }]);
        await expect(unfinished()).resolves.toStrictEqual([]);
    });

    test('a remove of a completed job of a schedule, in an open transaction, does not block the fires of others',
        async () => {
            const { sqlane, p } = await freshSqlane();
            const slot = Math.floor((await dbNow()) / MINUTE_MS) * MINUTE_MS;
            const done = schedule('done', { every: '1m' });

            await registerSchedules(sqlane, [done]);
            await coveredSince(p, 'done', slot - HOUR_MS);

            const [doneFire] = await fireTimes(sqlane, done, [slot]);

            await register(p, ['busy'], slot - HOUR_MS);
            await coveredSince(p, 'busy', slot - HOUR_MS);
            // Completed: its row of an unfinished job is gone
            await query(`UPDATE ${p}jobs SET status = 'completed', finished_at = created_at WHERE lane = 'done'`);
            await query(`DELETE FROM ${p}schedule_unfinished_jobs WHERE lane = 'done'`);

            const app = await testAdapter.connect();

            try {
                await app.begin();
                await expect(sqlane.jobs.remove({ connection: app.raw, matching: { lane: 'done', status: 'completed' } }))
                    .resolves.toMatchObject({ affectedCount: 1 });

                const fired = fire(p, [{ lane: 'busy', slot }]);

                await expect(Promise.race([fired, sleep(5000).then(() => 'blocked')]))
                    .resolves.toMatchObject({ decided: [{ outcome: 'add' }] });
            } finally {
                await app.rollback();
                app.release();
            }

            expect(doneFire.decided).toMatchObject([{ outcome: 'add' }]);
        }, 20_000);

    test('the rows of unfinished jobs follow a cancel, a completion, a failure, a retry and a remove', async () => {
        const lane = defineLane({ name: 'report', maxAttempts: 1 });
        const report = defineSchedule({ lane, key: 'k', timing: { every: '1m' }, overlap: 'prevent', payload: {} });
        const { sqlane, p } = await freshSqlane();
        const now = await dbNow();
        const base = (Math.floor(now / MINUTE_MS) * MINUTE_MS) - (50 * MINUTE_MS);
        const at = (/** @type {number} */ index) => base + (index * MINUTE_MS);
        const jobIdAt = (/** @type {number} */ index) => `report:schedule:k:${new Date(at(index)).toISOString()}`;
        const unfinished = async () => (await query(`SELECT job_id FROM ${p}schedule_unfinished_jobs`))
            .map(row => row.job_id);
        const statusAt = async (/** @type {number} */ index) => (await readJobs(p, jobIdAt(index)))[0].status;
        const fireAt = (/** @type {number} */ index) => decisionOf(sqlane, report, at(index));

        await registerSchedules(sqlane, [report]);
        await coveredSince(p, 'report', now - HOUR_MS);

        await expect(fireAt(0)).resolves.toMatchObject({ outcome: 'add', jobId: jobIdAt(0) });
        await expect(fireAt(1)).resolves.toMatchObject({ outcome: 'overlap_dropped', jobId: null });
        await expect(unfinished()).resolves.toStrictEqual([jobIdAt(0)]);

        await sqlane.jobs.cancel({ connection: testAdapter.pool, jobIds: [jobIdAt(0)] });
        await expect(unfinished()).resolves.toStrictEqual([]);
        await expect(fireAt(2)).resolves.toMatchObject({ outcome: 'add', jobId: jobIdAt(2) });

        const worker = instanceOn(p);

        runnerOf(worker.sqlane).mount([handle(lane, failingOn(jobIdAt(3)))]);
        await runnerOf(worker.sqlane).start();
        await waitFor(async () => (await statusAt(2)) === 'completed');
        await expect(unfinished()).resolves.toStrictEqual([]);
        await expect(fireAt(3)).resolves.toMatchObject({ outcome: 'add' });
        await waitFor(async () => (await statusAt(3)) === 'failed');
        await expect(unfinished()).resolves.toStrictEqual([]);
        await worker.sqlane.close({ deadline: 0 });

        await sqlane.jobs.retry({ connection: testAdapter.pool, jobIds: [jobIdAt(3)] });
        await expect(unfinished()).resolves.toStrictEqual([jobIdAt(3)]);
        await expect(fireAt(4)).resolves.toMatchObject({ outcome: 'overlap_dropped' });
        await sqlane.jobs.remove({ connection: testAdapter.pool, jobIds: [jobIdAt(3)] });
        await expect(unfinished()).resolves.toStrictEqual([]);
        await expect(fireAt(5)).resolves.toMatchObject({ outcome: 'add' });
    }, 30_000);

    test('a job in the backoff of its retry is unfinished: the next time is dropped', async () => {
        const lane = defineLane({ name: 'flaky', maxAttempts: 2, backoff: { type: 'fixed', delay: '1h', jitter: 0 } });
        const flaky = defineSchedule({ lane, key: 'k', timing: { every: '1m' }, overlap: 'prevent', payload: {} });
        const { sqlane, p } = await freshSqlane();
        const now = await dbNow();
        const base = (Math.floor(now / MINUTE_MS) * MINUTE_MS) - (10 * MINUTE_MS);
        const worker = instanceOn(p);

        await registerSchedules(sqlane, [flaky]);
        await coveredSince(p, 'flaky', now - HOUR_MS);

        const [added] = (await fireTimes(sqlane, flaky, [base]))[0].decided;

        runnerOf(worker.sqlane).mount([handle(lane, failingOn(String(added.jobId)))]);
        await runnerOf(worker.sqlane).start();
        await waitFor(async () => (await query(`SELECT attempts FROM ${p}jobs`))[0].attempts === 1);
        await worker.sqlane.close({ deadline: 0 });

        await expect(readJobs(p)).resolves.toMatchObject([{ id: added.jobId, status: 'pending' }]);
        await expect((await fireTimes(sqlane, flaky, [base + MINUTE_MS]))[0].decided)
            .toMatchObject([{ outcome: 'overlap_dropped' }]);
    });

    test('a runner: a time adds no job while the previous one is pending; its event has no job', async () => {
        const { sqlane, p, events } = await freshSqlane();

        runnerOf(sqlane).mount([schedule('slow', { every: '1s', overlap: 'prevent' })]);
        await runnerOf(sqlane).start();
        await waitFor(() => firedOf(events).length >= 3);

        const fired = firedOf(events);

        expect(fired[0]).toStrictEqual({
            type: 'schedule_fired',
            lane: 'slow',
            scheduleKey: 'k',
            scheduledAt: expect.any(Date),
            late: false,
            jobId: `slow:schedule:k:${fired[0].scheduledAt.toISOString()}`,
        });
        expect(fired.slice(1, 3).map(({ jobId }) => jobId)).toStrictEqual([null, null]);
        await expect(readJobs(p)).resolves.toHaveLength(1);
    });
});

/**
 * @param {string} sql
 * @returns {boolean} The read of the stall recovery: it asks whether ends of jobs of scheduled times wait for a fold.
 */
function isRecoveryRead(sql) {
    return sql.includes('AS job_ends');
}

/**
 * @param {string} sql
 * @param {string} p
 * @returns {boolean} The read of the soonest `fire_at` of the database-defined schedules of a runner's lanes (R3): a
 *     SELECT of the schedules, of no other table of them.
 */
function isLaneRead(sql, p) {
    return /^\s*SELECT\b[\s\S]*\bfire_at\b/.test(sql) && !sql.includes(`${p}schedule_`);
}

describe('schedules end to end', () => {
    test('4 instances, every 1s: one job per time, one event per job', async () => {
        const { p } = await freshSqlane();
        const all = Array.from({ length: 4 }, () => instanceOn(p));

        for (const { sqlane } of all) {
            runnerOf(sqlane).mount([schedule('tick', { every: '1s' })]);
        }

        await Promise.all(all.map(({ sqlane }) => runnerOf(sqlane).start()));
        await sleep(5000);
        await Promise.all(all.map(({ sqlane }) => sqlane.close({ deadline: 0 })));

        const jobs = await readJobs(p);
        const fired = all.flatMap(({ events }) => firedOf(events));

        expect(jobs.length).toBeGreaterThanOrEqual(3);
        expect(new Set(jobs.map(({ id }) => id)).size).toBe(jobs.length);
        expect(fired).toHaveLength(jobs.length);
        expect(jobs.map(({ id }) => id.slice(-5))).toStrictEqual(jobs.map(() => '.000Z'));
    }, 20_000);

    test('2 instances whose clocks are 20 s off, each way: one job per time, at the time of the database', async () => {
        const { p } = await freshSqlane();
        const all = [-20_000, 20_000].map(offsetMs => instanceOn(p, {
            timings: { schedules: { now: () => Date.now() + offsetMs } },
        }));

        for (const { sqlane } of all) {
            runnerOf(sqlane).mount([schedule('tick', { every: '1s' })]);
        }

        await Promise.all(all.map(({ sqlane }) => runnerOf(sqlane).start()));
        await sleep(4000);
        await Promise.all(all.map(({ sqlane }) => sqlane.close({ deadline: 0 })));

        const jobs = await readJobs(p);
        const created = await query(`SELECT id, ${epochMs('created_at')} AS created_ms FROM ${p}jobs`);

        expect(jobs.length).toBeGreaterThanOrEqual(2);
        expect(new Set(jobs.map(({ id }) => id)).size).toBe(jobs.length);

        // Each job is added within 2 s after its time, by the database clock
        for (const row of created) {
            const slot = Date.parse(String(row.id).slice('tick:schedule:k:'.length));

            expect(Number(row.created_ms) - slot).toBeLessThan(2000);
            expect(Number(row.created_ms) - slot).toBeGreaterThanOrEqual(-1000);
        }
    }, 20_000);

    test('a time missed while no runner ran: catchUp latest adds it once, late; none skips it; a covered schedule '
        + 'adds it', async () => {
        const { p } = await freshSqlane();
        const now = await awayFromSlot();
        const latest = Math.floor(now / HOUR_MS) * HOUR_MS;
        const first = instanceOn(p);

        runnerOf(first.sqlane).mount(missedSchedules());
        await runnerOf(first.sqlane).start();
        await first.sqlane.close({ deadline: 0 });

        // Rows of 2 hours ago, whose runners stopped before the latest time; `covered`: fired until now
        for (const lane of ['once', 'skip', 'covered']) {
            // oxlint-disable-next-line no-await-in-loop -- one row after the other
            await setRow(p, `${lane}:k`, { lastSlotMs: latest - HOUR_MS, createdMs: latest - (2 * HOUR_MS) });
        }

        await setCoverage(p, 'covered', { coveredMs: latest - (2 * HOUR_MS), lastFiredMs: now });

        const { sqlane, events } = instanceOn(p);
        /** @type {(import('../../src/types.js').JobSchedule | null)[]} */
        const schedules = [];

        runnerOf(sqlane).mount([handle('once', ({ job }) => {
            schedules.push(job.schedule);
        })]);
        runnerOf(sqlane).mount(missedSchedules());
        await runnerOf(sqlane).start();
        await waitFor(() => schedules.length === 1);
        await waitFor(() => firedOf(events).length === 2);

        expect(schedules).toStrictEqual([{ key: 'k', scheduledAt: new Date(latest), addedBy: 'scheduled_time' }]);
        expect(firedOf(events).toSorted(byLane)).toStrictEqual(['covered', 'once']
            .map(lane => ({
                type: 'schedule_fired',
                lane,
                scheduleKey: 'k',
                scheduledAt: new Date(latest),
                late: true,
                jobId: `${lane}:schedule:k:${new Date(latest).toISOString()}`,
            })));
        await expect(readJobs(p, 'skip:%')).resolves.toStrictEqual([]);
    }, 120_000);

    test('a registration whose read a fire overtook: the copy is written, the next time of the fire stays', async () => {
        const { p } = await freshSqlane();
        const latest = Math.floor((await dbNow()) / HOUR_MS) * HOUR_MS;
        const changed = entryOf('tick', { timing: { every: '1h' }, payload: { v: 2 } });

        await register(p, ['tick'], latest - HOUR_MS, { timing: { every: '1h' }, payload: { v: 1 } });
        // A fire of another process commits between the read of the registration and its write of the copy
        await createStore(adapterBeforeCopy(p, () => setRow(p, 'tick:k', {
            lastSlotMs: latest,
            nextMs: latest + HOUR_MS,
        })), p).registerSchedules([changed], Date.now);

        await expect(readSchedules(p)).resolves.toMatchObject([{
            id: 'tick:k', lastSlotMs: latest, nextMs: latest + HOUR_MS, hash: changed.copy.hash,
        }]);
    });

    test('a deploy that changes the definition: the row gets the new copy; its next time follows it', async () => {
        const { p } = await freshSqlane();
        const first = instanceOn(p);

        runnerOf(first.sqlane).mount([schedule('tick', { every: '1h', payload: { v: 1 } })]);
        await runnerOf(first.sqlane).start();
        await first.sqlane.close({ deadline: 0 });

        const { sqlane } = instanceOn(p);

        runnerOf(sqlane).mount([schedule('tick', { every: '1s', payload: { v: 2 } })]);
        await runnerOf(sqlane).start();
        await waitFor(async () => (await readJobs(p)).length > 0);

        const record = await sqlane.schedules.get({ schedule: { lane: 'tick', key: 'k' } });

        expect(record).toMatchObject({
            lane: 'tick',
            key: 'k',
            definedIn: 'code',
            timing: { cron: null, timeZone: null, every: 1000, everyFrom: new Date(0) },
            payload: { v: 2 },
            catchUp: 'latest',
            overlap: 'allow',
            jitter: null,
            paused: false,
        });
        expect(Number(record?.nextScheduledAt) - Number(record?.lastScheduledAt)).toBe(1000);
    });

    test('a scheduled job is an ordinary job: the payload, job.schedule, a retry, a global limit, a failure job',
        async () => {
            const nightlyFailed = defineLane({ name: 'nightly_failed' });
            const job = defineLane({
                name: 'nightly',
                timeout: '10s',
                maxAttempts: 2,
                backoff: { type: 'fixed', delay: 10, jitter: 0 },
                // One run at a time: the next time waits for the key
                globalConcurrencyLimits: () => [defineConcurrencyLimit({ name: 'nightly', max: 1 })],
                failureLane: nightlyFailed,
            });
            const { sqlane } = await freshSqlane();
            const runs = scheduledRuns();
            /** @type {unknown[]} */
            const failures = [];

            runnerOf(sqlane).mount([handle(job, runs.handler)]);
            runnerOf(sqlane).mount([handle(nightlyFailed, ({ payload }) => {
                failures.push(payload);
            })]);
            runnerOf(sqlane).mount([schedule(job, { every: '1s', payload: { region: 'eu' } })]);
            await runnerOf(sqlane).start();
            await waitFor(() => failures.length > 0, 15_000);

            const [first, second] = runs.slots;

            // Through the scheduler: the payload of the schedule, the time in the job id and in job.schedule
            expect(runs.calls.slice(0, 4)).toStrictEqual([
                nightlyCall(first, 1), nightlyCall(first, 2), nightlyCall(second, 1), nightlyCall(second, 2),
            ]);
            expect(runs.maxActive).toBe(1);
            // The second time waited for the run of the first one: it started well after its time
            expect(runs.startedAt[2] - second.getTime()).toBeGreaterThan(300);
            expect(failures[0]).toMatchObject({ job: { id: `nightly:schedule:k:${second.toISOString()}`, attempt: 2 } });
        }, 20_000);

    test('the default payload is {}; job.schedule in the handler, jobs.get and the job events', async () => {
        const { sqlane, events } = await freshSqlane();
        /** @type {{ id: string, payload: unknown, schedule: unknown }[]} */
        const runs = [];

        runnerOf(sqlane).mount([handle('tick', ({ payload, job }) => {
            runs.push({ id: job.id, payload, schedule: job.schedule });
        })]);
        runnerOf(sqlane).mount([schedule('tick', { every: '1s' })]);
        await runnerOf(sqlane).start();
        await waitFor(() => runs.length > 0);
        await waitFor(() => events.some(({ type }) => type === 'completed'));

        const [{ id, payload, schedule: ofJob }] = runs;
        const ofTime = { key: 'k', scheduledAt: new Date(id.slice('tick:schedule:k:'.length)), addedBy: 'scheduled_time' };

        expect(payload).toStrictEqual({});
        expect(ofJob).toStrictEqual(ofTime);
        await expect(sqlane.jobs.get({ jobId: id })).resolves.toMatchObject({ schedule: ofTime });
        expect(events.find(event => event.type === 'completed')).toMatchObject({ jobId: id, schedule: ofTime });
    });

    test('N-1 and N on one prefix: two definitions of one schedule fire it, one job per time; the row has the copy of '
        + 'the last firer', async () => {
        const { p } = await freshSqlane();
        const all = [1, 2].map(() => instanceOn(p));

        for (const [index, { sqlane }] of all.entries()) {
            runnerOf(sqlane).mount([schedule('tick', { every: '1s', payload: { v: index } })]);
        }

        await Promise.all(all.map(({ sqlane }) => runnerOf(sqlane).start()));
        await sleep(3000);
        await Promise.all(all.map(({ sqlane }) => sqlane.close({ deadline: 0 })));

        const jobs = await readJobs(p);
        const [{ hash }] = await readSchedules(p);
        const hashes = [0, 1].map(v => entryOf('tick', { timing: { every: '1s' }, payload: { v } }).copy.hash);
        const fired = all.flatMap(({ events }, index) => firedOf(events).map(event => ({ index, event })))
            .filter(({ event }) => event.jobId !== null)
            .toSorted((a, b) => a.event.scheduledAt.getTime() - b.event.scheduledAt.getTime());
        const times = fired.map(({ event }) => event.scheduledAt.getTime());

        expect(jobs.length).toBeGreaterThanOrEqual(2);
        // One event per job, across both: each time added once
        expect(fired.map(({ event }) => event.jobId).toSorted()).toStrictEqual(jobs.map(({ id }) => id).toSorted());
        expect(new Set(times).size).toBe(times.length);
        // The stored copy: that of the process that fired last
        expect(hash).toBe(hashes[/** @type {{ index: number }} */ (fired.at(-1)).index]);
    });

    test('a schedule unmounted, or removed from the code: its row stays', async () => {
        const { sqlane, p } = await freshSqlane();
        const mount = runnerOf(sqlane).mount([schedule('tick', { every: '1h' })]);

        await runnerOf(sqlane).start();
        mount.unmount();
        await sqlane.close({ deadline: 0 });

        await expect(readSchedules(p)).resolves.toMatchObject([{ id: 'tick:k' }]);
        await expect(sqlane.schedules.get({ schedule: { lane: 'tick', key: 'k' } })).resolves.toMatchObject({ key: 'k' });
    });

    test('two lanes due at once: the worker of another process starts both at once, without a poll', async () => {
        const p = nextPrefix();
        const options = wakeOptions();
        const scheduler = instanceOn(p, options);
        const worker = instanceOn(p, options);
        /** @type {Record<string, number>} */
        const startedAt = {};

        await scheduler.sqlane.schema.migrate();

        for (const name of ['alpha', 'beta']) {
            runnerOf(scheduler.sqlane).mount([schedule(name, { every: '2s' })]);
            runnerOf(worker.sqlane).mount([handle(name, () => {
                startedAt[name] = Date.now();
            })]);
        }

        await runnerOf(worker.sqlane).start();
        await runnerOf(scheduler.sqlane).start();
        await waitFor(() => Object.keys(startedAt).length === 2, 5000);

        const slot = firedOf(scheduler.events)[0].scheduledAt.getTime();

        expect(startedAt.alpha - slot).toBeLessThan(1000);
        expect(startedAt.beta - slot).toBeLessThan(1000);
    });

    test('a row that a database-defined schedule holds: the code-defined one is not fired; one error', async () => {
        const { sqlane, p, events } = await freshSqlane();
        const tick = schedule('tick', { every: '1s' });

        await registerSchedules(sqlane, [tick]);
        await setRow(p, 'tick:k', { definedIn: 'database' });
        runnerOf(sqlane).mount([tick]);
        await runnerOf(sqlane).start();
        await waitFor(() => events.some(({ type }) => type === 'error'));
        await sleep(1500);

        expect(events).toMatchObject([{ type: 'error', operation: 'schedule_defined_in_database' }]);
        await expect(readJobs(p)).resolves.toStrictEqual([]);
    });

    test('without schedules: the read of the database-defined ones per poll only (R3); no job writes them', async () => {
        const { p } = await freshSqlane();
        /** @type {string[]} */
        const statements = [];
        const { queue } = testAdapter.adapter;
        const adapter = {
            ...testAdapter.adapter,
            queue: {
                ...queue,
                query: (/** @type {string} */ sql, /** @type {unknown[]} */ params) => {
                    statements.push(sql);

                    return queue.query(sql, params);
                },
            },
        };
        const { sqlane } = instanceOn(p, { adapter });

        runnerOf(sqlane).mount([handle('tick', () => {})]);
        await runnerOf(sqlane).start();
        await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('tick'), payload: {} });
        await sleep(500);
        await sqlane.close({ deadline: 0 });

        expect(statements.length).toBeGreaterThan(0);

        const onSchedules = statements.filter(sql => sql.includes(`${p}schedule`));

        // A runner reads its lanes' database-defined schedules at each poll: one SELECT, nothing else (no coverage,
        // no unfinished rows, no job end: the job of the enqueue is no scheduled job). The stall recovery, every 30 s,
        // asks whether job ends wait for a fold
        expect(onSchedules.length).toBeGreaterThan(0);
        expect(onSchedules.filter(sql => !isLaneRead(sql, p)).filter(sql => !isRecoveryRead(sql))).toStrictEqual([]);
    });
});

describe('the reads', () => {
    test('schedules.get and list: the rows of other services, a page and its cursor, the filters, the payload',
        async () => {
            const { sqlane, p } = await freshSqlane();
            const other = instanceOn(p);
            const otherSchedule = schedule('other', { every: '1h', payload: { region: 'eu' } });

            runnerOf(other.sqlane).mount([otherSchedule]);
            await runnerOf(other.sqlane).start();
            await other.sqlane.close({ deadline: 0 });
            runnerOf(sqlane).mount([schedule('tick', { every: '1s' })]);

            // tick:k has no row before the start of its runner
            await expect(sqlane.schedules.list()).resolves.toStrictEqual({
                schedules: [expect.objectContaining({
                    lane: 'other',
                    key: 'k',
                    definedIn: 'code',
                    nextScheduledAt: expect.any(Date),
                    lastScheduledAt: null,
                    lastJob: null,
                    createdAt: expect.any(Date),
                })],
                nextCursor: null,
            });
            await expect(sqlane.schedules.get({ schedule: { lane: 'tick', key: 'k' } })).resolves.toBeNull();
            await runnerOf(sqlane).start();
            await waitFor(async () => (await readJobs(p)).length > 0);

            const { schedules: [, tick] } = await sqlane.schedules.list();

            expect(tick.lastJob).toMatchObject({ id: expect.stringMatching(/^tick:schedule:k:/), late: false });
            expect(tick.lastJob?.scheduledAt).toStrictEqual(tick.lastScheduledAt);
            expect(tick).not.toHaveProperty('payload');
            expect(Number(tick.nextScheduledAt) - Number(tick.lastScheduledAt)).toBeGreaterThanOrEqual(1000);

            const first = await sqlane.schedules.list({ pageSize: 1 });

            expect(first.schedules.map(({ lane }) => lane)).toStrictEqual(['other']);
            await expect(sqlane.schedules.list({ pageSize: 1, cursor: first.nextCursor })).resolves.toMatchObject({
                schedules: [{ lane: 'tick' }],
                nextCursor: null,
            });
            await expect(sqlane.schedules.list({ filter: { lane: 'tick' } }))
                .resolves.toMatchObject({ schedules: [{ lane: 'tick' }] });
            await expect(sqlane.schedules.list({ filter: { definedIn: 'database' } }))
                .resolves.toStrictEqual({ schedules: [], nextCursor: null });
            await expect(sqlane.schedules.list({ filter: { lane: ['other'] }, includePayload: true }))
                .resolves.toMatchObject({ schedules: [{ lane: 'other', payload: { region: 'eu' } }] });
            await expect(sqlane.schedules.get({ schedule: otherSchedule }))
                .resolves.toMatchObject({ lane: 'other', payload: { region: 'eu' } });
        });

    test('jobs.list by scheduleKey: the jobs of one schedule of the lane, not of a longer key', async () => {
        const { sqlane } = await freshSqlane();
        const a = schedule('report', { key: 'a', every: '1h' });
        const b = schedule('report', { key: 'a:b', every: '1h' });
        const at = new Date('2026-01-01T00:00:00.000Z');

        await addScheduledJob(sqlane, a, { at });
        await addScheduledJob(sqlane, a, { at: new Date(at.getTime() + HOUR_MS) });
        await addScheduledJob(sqlane, b, { at });
        await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('report'), payload: {} });

        const page = await sqlane.jobs.list({ filter: { lane: 'report', scheduleKey: 'a' }, pageSize: 1 });

        expect(page.jobs.map(({ schedule: s }) => s)).toStrictEqual([
            { key: 'a', scheduledAt: new Date(at.getTime() + HOUR_MS), addedBy: 'scheduled_time' },
        ]);
        await expect(sqlane.jobs.list({ filter: { lane: 'report', scheduleKey: 'a' }, cursor: page.nextCursor }))
            .resolves.toMatchObject({ jobs: [{ id: `report:schedule:a:${at.toISOString()}` }], nextCursor: null });
    });
});

describe('jitter', () => {
    test('3 instances, every 2s, jitter 1s: one job per time, due at its offset, never ahead of the database', async () => {
        const { p } = await freshSqlane();
        const all = Array.from({ length: 3 }, () => instanceOn(p));
        const options = { every: '2s', jitter: '1s' };
        const entry = scheduleEntryOf(schedule('tick', options));
        /**
         * @param {string} id
         * @returns {number}
         */
        const dueOfJob = id => candidateOf(entry, Date.parse(id.slice('tick:schedule:k:'.length))).due;
        let maxAheadMs = -Infinity;

        for (const { sqlane } of all) {
            runnerOf(sqlane).mount([schedule('tick', options)]);
        }

        await Promise.all(all.map(({ sqlane }) => runnerOf(sqlane).start()));

        for (let sample = 0; sample < 30; sample++) {
            // oxlint-disable-next-line no-await-in-loop -- samples over time
            const [jobs, now] = await Promise.all([readJobs(p), dbNow()]);

            maxAheadMs = Math.max(maxAheadMs, ...jobs.filter(({ status }) => status === 'pending').map(({ runAtMs }) => runAtMs - now));
            // oxlint-disable-next-line no-await-in-loop -- samples over time
            await sleep(200);
        }

        await Promise.all(all.map(({ sqlane }) => sqlane.close({ deadline: 0 })));

        const jobs = await readJobs(p);

        expect(jobs.length).toBeGreaterThanOrEqual(2);
        expect(new Set(jobs.map(({ id }) => id)).size).toBe(jobs.length);
        expect(jobs.map(({ id, runAtMs }) => runAtMs - dueOfJob(id))).toStrictEqual(jobs.map(() => 0));
        expect(maxAheadMs).toBeLessThanOrEqual(1000);
    }, 20_000);

    test('a restart inside the window: the time runs once, at its due time', async () => {
        const { p } = await freshSqlane();
        // The next time, 1.5 s away or more, and a key whose job of that time is due 3 s or more after it
        const { slot, options } = slotWithOffset(await dbNow());
        const { due } = candidateOf(scheduleEntryOf(schedule('tick', options)), slot);
        const jobId = `tick:schedule:${options.key}:${new Date(slot).toISOString()}`;
        const first = instanceOn(p);

        runnerOf(first.sqlane).mount([schedule('tick', options)]);
        await runnerOf(first.sqlane).start();
        await sleep(slot + 200 - (await dbNow()));
        await first.sqlane.close({ deadline: 0 });

        const { sqlane, events } = instanceOn(p);

        runnerOf(sqlane).mount([schedule('tick', options)]);
        await sleep(300);
        await runnerOf(sqlane).start();

        const record = () => sqlane.schedules.get({ schedule: { lane: 'tick', key: options.key } });

        // Under load, the time before it may still be in flight
        await expect.poll(async () => (await record())?.nextScheduledAt, { timeout: 5000 })
            .toStrictEqual(new Date(slot));
        await expect(record()).resolves.toMatchObject({ jitter: 9000 });
        await waitFor(() => firedOf(events).length > 0, 12_000);

        // The first instance may have run the times before
        await expect(readJobs(p, jobId)).resolves.toStrictEqual([{ id: jobId, status: 'pending', runAtMs: due }]);
        expect(firedOf(events)).toMatchObject([{ scheduledAt: new Date(slot) }]);
    }, 30_000);
});
