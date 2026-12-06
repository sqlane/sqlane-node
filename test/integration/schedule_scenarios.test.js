// The acceptance tests of the scenarios and tricky questions of the schedules stored as data
// (docs/proposals/recurring_schedules/final/implementation_plan.md › Ownership): one describe per item, named by it.
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, inject, test, vi } from 'vitest';
import {
    createSqlane,
    defineLane,
    defineScheduleFiring,
    InvalidOptionsError,
    InvalidScheduleError,
    nextScheduledTimes,
    ScheduleAlreadyExistsError,
} from '../../src/index.js';
import { fireTimes, registerSchedules } from './helpers/schedule_time.js';
import { createTestAdapter } from './helpers/test_adapter.js';
import { connectTestDatabase } from '../support/test_database.js';
import { handle, runnerOf, schedule, testLane } from '../support/runners.js';

/** @typedef {import('../../src/types.js').Sqlane<any>} Sqlane */
/** @typedef {import('../../src/types.js').SqlaneEvent} SqlaneEvent */

const isPostgres = inject('databaseDialect') === 'postgres';
const NOW_SQL = isPostgres ? 'clock_timestamp()' : 'UTC_TIMESTAMP(3)';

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
 * @param {Record<string, unknown>} [options] Of createSqlane.
 * @returns {Promise<{ sqlane: Sqlane, p: string, events: SqlaneEvent[] }>} A migrated instance on tables of its own.
 */
async function freshSqlane(options = {}) {
    prefixCount++;

    const p = `${database.tablePrefix}${prefixCount}_`;
    /** @type {SqlaneEvent[]} */
    const events = [];
    const sqlane = createSqlane(/** @type {any} */ ({
        adapter: testAdapter.adapter,
        tablePrefix: p,
        pollInterval: '100ms',
        onEvent: (/** @type {SqlaneEvent} */ event) => events.push(event),
        ...options,
    }));

    instances.push(sqlane);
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
 * @param {number} ms
 * @returns {string} A time parameter of the dialect.
 */
function sqlTime(ms) {
    const at = new Date(ms).toISOString();

    return isPostgres ? at : at.replace('T', ' ').replace('Z', '');
}

/**
 * Sets by SQL a registered schedule as created at the instant, and fired by a runner all along since then.
 * @param {string} p
 * @param {string} lane
 * @param {number} sinceMs
 */
async function firedSince(p, lane, sinceMs) {
    await query(`UPDATE ${p}schedules SET created_at = ? WHERE lane = ?`, [sqlTime(sinceMs), lane]);
    await query(`UPDATE ${p}schedule_coverage SET covered_since = ?, last_fired_at = ${NOW_SQL} WHERE lane = ?`, [
        sqlTime(sinceMs),
        lane,
    ]);
}

describe('Q15: a daily 02:30 Europe/Berlin on the night of the fall back (25 October 2026)', () => {
    test('one job, for the first 02:30 (00:30Z); none for the repeated one (01:30Z)', async () => {
        const { sqlane, p } = await freshSqlane();
        const nightly = schedule('nightly', { cron: '30 2 * * *', timeZone: 'Europe/Berlin' });
        const times = nextScheduledTimes({
            timing: nightly.timing,
            after: new Date('2026-10-24T12:00:00.000Z'),
            count: 2,
        });

        expect(times).toStrictEqual([new Date('2026-10-25T00:30:00.000Z'), new Date('2026-10-26T01:30:00.000Z')]);

        await registerSchedules(sqlane, [nightly]);
        await firedSince(p, 'nightly', Date.parse('2026-10-24T12:00:00.000Z'));

        const [result] = await fireTimes(sqlane, nightly, [times[0].getTime()]);

        expect(result.decided).toMatchObject([{ outcome: 'add', late: true }]);
        await expect(query(`SELECT id FROM ${p}jobs`))
            .resolves.toStrictEqual([{ id: 'nightly:schedule:k:2026-10-25T00:30:00.000Z' }]);
        await expect(sqlane.schedules.get({ schedule: nightly })).resolves.toMatchObject({
            timing: { cron: '30 2 * * *', timeZone: 'Europe/Berlin', every: null, everyFrom: null },
            lastScheduledAt: times[0],
            nextScheduledAt: times[1],
        });
    });
});

const digest = testLane('digest');
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/**
 * @param {string} column
 * @returns {string} The column in ms since 1970.
 */
function epochMs(column) {
    return isPostgres
        ? `floor(EXTRACT(EPOCH FROM ${column}) * 1000)::bigint`
        : `TIMESTAMPDIFF(MICROSECOND, '1970-01-01', ${column}) DIV 1000`;
}

/** @returns {Promise<number>} The database time. */
async function dbNow() {
    const [row] = await query(`SELECT ${epochMs(NOW_SQL)} AS now_ms`);

    return Number(row.now_ms);
}

/**
 * @param {() => Promise<boolean> | boolean} condition
 * @param {number} [timeoutMs]
 */
async function waitFor(condition, timeoutMs = 8000) {
    await vi.waitFor(async () => {
        await expect(Promise.resolve(condition())).resolves.toBe(true);
    }, { timeout: timeoutMs, interval: 20 });
}

/** The key column, quoted */
const KEY = isPostgres ? 'key' : '`key`';
/** Sets the isolation of the next transaction of a connection: the default of MySQL and MariaDB, explicit */
const REPEATABLE_READ = isPostgres
    ? 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED'
    : 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ';

/**
 * @param {SqlaneEvent[]} events
 * @param {string} [key]
 * @returns {any[]} The schedule_fired events, of the key if given.
 */
const firedOf = (events, key) => events.filter(event => event.type === 'schedule_fired'
    && (key === undefined || event.scheduleKey === key));

/**
 * @param {Promise<unknown>} promise
 * @returns {Promise<unknown>} What it threw; null: nothing.
 */
async function thrownBy(promise) {
    try {
        await promise;

        return null;
    } catch (error) {
        return error;
    }
}

/**
 * @param {number} index
 * @returns {any} The item of a tenant: hourly, jittered by up to an hour.
 */
const tenant = index => item(`tenant:${String(index).padStart(5, '0')}`, {
    timing: { every: '1h' },
    jitter: '1h',
    payload: { tenant: index },
});

/**
 * @param {{ outcome: string }[]} results
 * @param {Record<string, number>} counts Added to.
 */
function countOutcomes(results, counts) {
    for (const { outcome } of results) {
        counts[outcome] = (counts[outcome] ?? 0) + 1;
    }
}

/**
 * A hook of the fire that holds its first lock until `letGo`.
 * @returns {{ hooks: Record<string, () => Promise<void>>, lockedOnce: Promise<unknown>, letGo: () => void }}
 */
function holdFirstLock() {
    const { promise: lockedOnce, resolve: onLocked } = Promise.withResolvers();
    const { promise: go, resolve } = Promise.withResolvers();
    let holds = 1;

    return {
        lockedOnce,
        letGo: () => resolve(undefined),
        hooks: {
            afterLock: async () => {
                if (holds > 0) {
                    holds--;
                    onLocked(undefined);
                    await go;
                }
            },
        },
    };
}

/**
 * Creates the chunks in one transaction; rolls it back at the first refusal.
 * @param {Sqlane} sqlane
 * @param {any[]} all
 * @returns {Promise<unknown>} The refusal.
 */
async function createInOneTransaction(sqlane, all) {
    const connection = await testAdapter.connect();

    try {
        await connection.begin();

        for (let start = 0; start < all.length; start += 1000) {
            // oxlint-disable-next-line no-await-in-loop -- in order
            await sqlane.schedules.createMany({ connection: connection.raw,
                schedules: all.slice(start, start + 1000) });
        }

        await connection.commit();

        return null;
    } catch (error) {
        await connection.rollback();

        return error;
    } finally {
        connection.release();
    }
}

/**
 * A daily (or weekly) time `ageMs` ago, with an outage of the runners from before it until now (Q11).
 * @param {number} ageMs
 * @param {{ weekly?: boolean, catchUp?: 'latest' | 'none', missedDays?: number }} [options] `missedDays`: the outage
 *     began that many days before the latest time, and the rows' next time is the first it missed.
 * @returns {Promise<{ fired: SqlaneEvent[], timeMs: number }>} The schedule_fired events of both kinds.
 */
async function outage(ageMs, { weekly = false, catchUp = 'latest', missedDays = 0 } = {}) {
    const { sqlane, p, events } = await freshSqlane();
    const nowMs = await dbNow();
    const at = new Date(Math.floor((nowMs - ageMs) / 60_000) * 60_000);
    const cron = `${at.getUTCMinutes()} ${at.getUTCHours()} * * ${weekly ? at.getUTCDay() : '*'}`;
    const timeMs = at.getTime();
    // The row's next time: the first that the outage missed, `missedDays` before the latest
    const firstMissedMs = timeMs - missedDays * DAY_MS;
    // The outage: from an hour before the first missed time, until now
    const outageStart = sqlTime(firstMissedMs - HOUR_MS);
    const created = sqlTime(timeMs - 10 * DAY_MS);

    // Database-defined: its row as a runner left it, the time to come
    await sqlane.schedules.create({ connection: testAdapter.pool,
        schedule: item('db', { timing: { cron, timeZone: 'UTC' }, catchUp }) });
    await query(`UPDATE ${p}schedules SET created_at = ?, next_scheduled_at = ?, fire_at = ?`,
        [created, sqlTime(firstMissedMs), sqlTime(firstMissedMs)]);
    await query(`INSERT INTO ${p}schedule_coverage (lane, scope, covered_since, last_fired_at)
        VALUES ('digest', '', ?, ?)`, [created, outageStart]);

    // Code-defined: registered, then the same outage
    const code = schedule(testLane('digest_code'), { key: 'code', timing: { cron, timeZone: 'UTC' }, catchUp });

    await registerSchedules(sqlane, [code]);
    await query(`UPDATE ${p}schedules SET created_at = ?, next_scheduled_at = ? WHERE lane = 'digest_code'`,
        [created, sqlTime(firstMissedMs)]);
    await query(`UPDATE ${p}schedule_coverage SET covered_since = ?, last_fired_at = ? WHERE lane = 'digest_code'`,
        [created, outageStart]);

    const [codeResult] = await fireTimes(sqlane, code, [timeMs]);
    const runner = runnerOf(sqlane);

    runner.mount([defineScheduleFiring(digest)]);
    await runner.start();
    await waitFor(async () => {
        const [row] = await query(`SELECT ${epochMs('fire_at')} AS fire_ms FROM ${p}schedules WHERE lane = 'digest'`);

        return Number(row.fire_ms) > timeMs;
    });

    return {
        fired: [
            ...firedOf(events),
            ...codeResult.decided.filter(decided => decided.outcome === 'add').map(decided => /** @type {any} */ ({
                type: 'schedule_fired', scheduleKey: 'code', late: decided.late,
                scheduledAt: new Date(decided.slot) })),
        ],
        timeMs,
    };
}

/**
 * @param {string} p
 * @returns {Promise<{ id: string, status: string, payload: unknown }[]>} The jobs and their payloads, by id.
 */
async function jobsOf(p) {
    const rows = await query(`SELECT j.id, j.status, ${isPostgres ? 'pl.payload::text' : 'CAST(pl.payload AS CHAR)'} AS payload
        FROM ${p}jobs j LEFT JOIN ${p}payloads pl ON pl.id = j.id ORDER BY j.id`);

    return rows.map(row => ({ id: String(row.id), status: String(row.status),
        payload: JSON.parse(String(row.payload)) }));
}

/**
 * @param {string} key
 * @param {Record<string, unknown>} [fields]
 * @returns {any} An item of a write.
 */
function item(key, fields = {}) {
    return { lane: digest, key, timing: { cron: '0 8 * * *', timeZone: 'Asia/Kolkata' }, payload: { key }, ...fields };
}

/**
 * Runs func in a transaction of the app (a row of its own first), then one more statement and the commit.
 * @param {string} p
 * @param {(connection: any) => Promise<unknown>} func
 * @param {{ commit?: boolean }} [options]
 * @returns {Promise<{ value: unknown, thrown: unknown }>}
 */
async function inAppTransaction(p, func, { commit = true } = {}) {
    const connection = await testAdapter.connect();
    let value = null;
    let thrown = null;

    try {
        await connection.begin();
        await connection.execute(`INSERT INTO ${p}app_rows (id) VALUES (${Math.floor(Math.random() * 1e9)})`);

        try {
            value = await func(connection.raw);
        } catch (error) {
            thrown = error;
        }

        await connection.execute(`INSERT INTO ${p}app_rows (id) VALUES (${Math.floor(Math.random() * 1e9)})`);
        await (commit ? connection.commit() : connection.rollback());
    } finally {
        connection.release();
    }

    return { value, thrown };
}

/**
 * @param {Sqlane} sqlane
 * @param {string} key
 * @returns {Promise<import('../../src/types.js').ScheduleRecord | null>}
 */
const getDigest = (sqlane, key) => sqlane.schedules.get({ schedule: { lane: 'digest', key } });

describe('S1: a user picks "daily at 08:00 Asia/Kolkata" in a form', () => {
    test('created in the app\'s transaction, next 08:00 Kolkata after the write; a double submit refused', async () => {
        const { sqlane, p } = await freshSqlane();

        await query(`CREATE TABLE ${p}app_rows (id bigint PRIMARY KEY)`);

        // The app rolls back: nothing
        await inAppTransaction(p, connection => sqlane.schedules.create({ connection, schedule: item('user:5') }),
            { commit: false });
        await expect(getDigest(sqlane, 'user:5')).resolves.toBeNull();

        const before = await dbNow();
        const { value: created } = await inAppTransaction(p, connection => sqlane.schedules.create({ connection,
            schedule: item('user:5') }));
        const [next] = nextScheduledTimes({ timing: { cron: '0 8 * * *', timeZone: 'Asia/Kolkata' },
            after: new Date(before) });

        expect(created).toMatchObject({ outcome: 'created', nextScheduledAt: next });
        // 08:00 in Kolkata is 02:30Z
        expect(next.toISOString()).toMatch(/T02:30:00\.000Z$/);
        await expect(getDigest(sqlane, 'user:5')).resolves.toMatchObject({ definedIn: 'database',
            timing: { cron: '0 8 * * *', timeZone: 'Asia/Kolkata' }, nextScheduledAt: next, payload: { key: 'user:5' } });

        // A second submit: refused, the app's transaction commits all the same
        const rowsBefore = (await query(`SELECT id FROM ${p}app_rows`)).length;
        const { thrown } = await inAppTransaction(p, connection => sqlane.schedules.create({ connection,
            schedule: item('user:5') }));

        expect(thrown).toBeInstanceOf(ScheduleAlreadyExistsError);
        expect((await query(`SELECT id FROM ${p}app_rows`))).toHaveLength(rowsBefore + 2);
        await expect(sqlane.schedules.create({ connection: testAdapter.pool, schedule: item('user:5'),
            ifExists: 'keep' })).resolves.toMatchObject({ outcome: 'kept_existing', nextScheduledAt: next });
    });
});

describe('S3: the user changes the time, then the zone', () => {
    test('next by the new timing after the write; old jobs, lastScheduledAt and lastJob untouched', async () => {
        const { sqlane, p } = await freshSqlane();

        await sqlane.schedules.create({ connection: testAdapter.pool, schedule: item('user:5') });
        // Its history and three old jobs: pending, retrying, running
        await query(`UPDATE ${p}schedules SET last_slot_at = created_at, last_job_id = 'digest:old'`);
        for (const [id, status, attempts] of [['old1', 'pending', 0], ['old2', 'pending', 1], ['old3', 'running', 1]]) {
            // oxlint-disable-next-line no-await-in-loop -- in order
            await sqlane.enqueue(testAdapter.pool, digest, { old: id }, { dedupeKey: String(id) });
            // oxlint-disable-next-line no-await-in-loop -- in order
            await query(`UPDATE ${p}jobs SET status = ?, attempts = ? WHERE id = ?`, [status, attempts, `digest:${id}`]);
        }

        const jobsBefore = await query(`SELECT * FROM ${p}jobs ORDER BY id`);
        const before = await getDigest(sqlane, 'user:5');
        const writeMs = await dbNow();
        const later = await sqlane.schedules.update({ connection: testAdapter.pool,
            schedule: { lane: 'digest', key: 'user:5', timing: { cron: '30 18 * * *', timeZone: 'Asia/Kolkata' } } });

        expect(later).toMatchObject({ outcome: 'updated', changedFields: ['timing'],
            nextScheduledAt: nextScheduledTimes({ timing: { cron: '30 18 * * *', timeZone: 'Asia/Kolkata' },
                after: new Date(writeMs) })[0] });
        // 18:30 in Kolkata is 13:00Z
        expect(later.nextScheduledAt?.toISOString()).toMatch(/T13:00:00\.000Z$/);

        const berlin = await sqlane.schedules.update({ connection: testAdapter.pool,
            schedule: { lane: 'digest', key: 'user:5', timing: { cron: '30 18 * * *', timeZone: 'Europe/Berlin' } } });

        expect(berlin.nextScheduledAt).toStrictEqual(nextScheduledTimes({
            timing: { cron: '30 18 * * *', timeZone: 'Europe/Berlin' },
            after: new Date(writeMs),
        })[0]);
        await expect(getDigest(sqlane, 'user:5')).resolves.toMatchObject({
            lastScheduledAt: before?.lastScheduledAt,
            lastJob: { id: 'digest:old' },
            payload: { key: 'user:5' },
            timing: { cron: '30 18 * * *', timeZone: 'Europe/Berlin' },
        });
        await expect(query(`SELECT * FROM ${p}jobs ORDER BY id`)).resolves.toStrictEqual(jobsBefore);
    });
});

describe('S4: the user changes what the digest contains', () => {
    test('updated payload: next unchanged; the next job has it, a pending one keeps the old; replaced, not merged',
        async () => {
            const { sqlane, p } = await freshSqlane();
            const runner = runnerOf(sqlane);

            await sqlane.schedules.create({ connection: testAdapter.pool,
                schedule: item('user:5', { timing: { every: '1s' }, payload: { a: 1, b: 2 } }) });
            runner.mount([defineScheduleFiring(digest)]);
            await runner.start();
            await waitFor(async () => (await jobsOf(p)).length >= 1);

            const before = await getDigest(sqlane, 'user:5');
            const changed = await sqlane.schedules.update({ connection: testAdapter.pool,
                schedule: { lane: 'digest', key: 'user:5', payload: { a: 3 } } });

            expect(changed).toMatchObject({ outcome: 'updated', changedFields: ['payload'] });
            // A fire may have moved it since the read: it is the stored next time, not a new one of the write
            expect(Number(changed.nextScheduledAt)).toBeGreaterThanOrEqual(Number(before?.nextScheduledAt));
            await waitFor(async () => (await jobsOf(p)).some(job => JSON.stringify(job.payload) === '{"a":3}'));

            const jobs = await jobsOf(p);

            expect(jobs[0].payload).toStrictEqual({ a: 1, b: 2 });
            expect(jobs.every(job => ['{"a":1,"b":2}', '{"a":3}'].includes(JSON.stringify(job.payload)))).toBe(true);

            // An identical write, no fire meanwhile: nothing written
            await runner.close();

            const stored = `SELECT ${epochMs('updated_at')} AS updated_ms, ${epochMs('next_scheduled_at')} AS next_ms
                FROM ${p}schedules`;
            const rowBefore = await query(stored);
            const same = await sqlane.schedules.upsert({ connection: testAdapter.pool,
                schedule: item('user:5', { timing: { every: '1s' }, payload: { a: 3 } }) });

            expect(same).toMatchObject({ outcome: 'unchanged', changedFields: [] });
            await expect(query(stored)).resolves.toStrictEqual(rowBefore);
        });
});

describe('S6: a nightly import of 5,000 tenants, in chunks (52,000 at scale: test/scale)', () => {
    test('chunked upsertMany with ifInvalid: report; throw writes nothing of the chunk; jitter spreads', async () => {
        const { sqlane, p } = await freshSqlane();
        // 300 imported the night before
        await sqlane.schedules.createMany({ connection: testAdapter.pool,
            schedules: Array.from({ length: 300 }, (_, index) => tenant(index)) });

        const all = Array.from({ length: 5000 }, (_, index) => tenant(index));

        all[300] = { ...all[300], payload: { tenant: 300, plan: 'pro' } };
        all[4321] = { ...all[4321], timing: { cron: '0 3 * * *', timeZone: 'Europe/Berln' } };

        // Default ifInvalid: the chunk of the invalid item is refused whole
        await expect(sqlane.schedules.upsertMany({ connection: testAdapter.pool, schedules: all.slice(4000, 5000) }))
            .rejects.toThrow(InvalidScheduleError);
        await expect(query(`SELECT count(*) AS n FROM ${p}schedules`)).resolves.toMatchObject([{ n: expect.anything() }]);
        expect(Number((await query(`SELECT count(*) AS n FROM ${p}schedules`))[0].n)).toBe(300);

        /** @type {Record<string, number>} */
        const outcomes = {};

        for (let start = 0; start < all.length; start += 1000) {
            // oxlint-disable-next-line no-await-in-loop -- a transaction per chunk
            const results = await sqlane.schedules.upsertMany({ connection: testAdapter.pool,
                schedules: all.slice(start, start + 1000), ifInvalid: 'report' });

            countOutcomes(results, outcomes);
        }

        expect(outcomes).toStrictEqual({ unchanged: 300, created: 4699, invalid: 1 });

        const again = await sqlane.schedules.upsertMany({ connection: testAdapter.pool,
            schedules: [{ ...all[300], payload: { tenant: 300, plan: 'team' } }] });

        expect(again).toMatchObject([{ outcome: 'updated', changedFields: ['payload'] }]);

        // Jitter: a fixed offset per key, below the interval
        const offsets = (await query(`SELECT ${epochMs('fire_at')} - ${epochMs('next_scheduled_at')} AS offset_ms
            FROM ${p}schedules`)).map(row => Number(row.offset_ms));

        expect(Math.min(...offsets)).toBeGreaterThanOrEqual(0);
        expect(Math.max(...offsets)).toBeLessThan(HOUR_MS);
        // Whole seconds: at most 3,600 offsets
        expect(new Set(offsets).size).toBeGreaterThan(2000);
    });
});

/** @type {Record<string, string>} The zone of each key of S13 */
const ZONES = { berlin: 'Europe/Berlin', sao_paulo: 'America/Sao_Paulo', lord_howe: 'Australia/Lord_Howe' };

/**
 * @param {Date | null} at
 * @param {string} key Of ZONES.
 * @returns {string} `HH:mm` in the zone of the key.
 */
const wallClock = (at, key) => new Intl.DateTimeFormat('en-GB', { timeZone: ZONES[key], hour: '2-digit',
    minute: '2-digit', hourCycle: 'h23' }).format(/** @type {Date} */ (at));

describe('S13: digests in the user\'s zone', () => {
    test('crons in Berlin, Sao Paulo and Lord Howe, an every from the write; a typo; an alias in its case', async () => {
        const { sqlane } = await freshSqlane();
        const writeMs = await dbNow();
        const results = await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: [
            item('berlin', { timing: { cron: '0 8 * * *', timeZone: 'Europe/Berlin' } }),
            item('sao_paulo', { timing: { cron: '0 8 * * *', timeZone: 'America/Sao_Paulo' } }),
            item('lord_howe', { timing: { cron: '0 8 * * *', timeZone: 'Australia/Lord_Howe' } }),
            item('every', { timing: { every: '8h' } }),
            item('pacific', { timing: { cron: '0 8 * * *', timeZone: 'us/pacific' } }),
        ] });

        // 08:00 on the wall clock of each zone (by Intl, not by sqlane), the first one after the write
        expect(results.slice(0, 3).map(result => wallClock(result.nextScheduledAt, result.key))).toStrictEqual([
            '08:00', '08:00', '08:00',
        ]);
        expect(Math.min(...results.slice(0, 3).map(result => Number(result.nextScheduledAt)))).toBeGreaterThan(writeMs);
        expect(Math.max(...results.slice(0, 3).map(result => Number(result.nextScheduledAt))))
            .toBeLessThanOrEqual(writeMs + DAY_MS);
        // Sao Paulo: UTC-3 all year (no DST since 2019)
        expect(/** @type {Date} */ (results[1].nextScheduledAt).toISOString()).toMatch(/T11:00:00\.000Z$/);
        // Berlin: 07:00Z in winter, 06:00Z in summer. Lord Howe: 21:30Z the day before, 21:00Z in its DST (half hour)
        expect(/** @type {Date} */ (results[0].nextScheduledAt).toISOString()).toMatch(/T0[67]:00:00\.000Z$/);
        expect(/** @type {Date} */ (results[2].nextScheduledAt).toISOString()).toMatch(/T21:(?:00|30):00\.000Z$/);
        expect(nextScheduledTimes({ timing: { cron: '0 8 * * *', timeZone: 'Australia/Lord_Howe' },
            after: new Date('2026-07-01T00:00:00Z') })[0]).toStrictEqual(new Date('2026-07-01T21:30:00Z'));
        expect(nextScheduledTimes({ timing: { cron: '0 8 * * *', timeZone: 'Australia/Lord_Howe' },
            after: new Date('2026-12-01T00:00:00Z') })[0]).toStrictEqual(new Date('2026-12-01T21:00:00Z'));

        const every = await getDigest(sqlane, 'every');

        const everyFromMs = Number(/** @type {any} */ (every).timing.everyFrom);

        expect(Math.abs(everyFromMs - writeMs)).toBeLessThan(2000);
        expect(Number(results[3].nextScheduledAt)).toBe(everyFromMs
            + 8 * HOUR_MS);
        await expect(getDigest(sqlane, 'pacific')).resolves.toMatchObject({ timing: { timeZone: 'US/Pacific' } });
        await expect(sqlane.schedules.create({ connection: testAdapter.pool,
            schedule: item('typo', { timing: { cron: '0 8 * * *', timeZone: 'Europe/Berln' } }) }))
            .rejects.toMatchObject({ name: 'InvalidScheduleError', invalidFields: [
                { itemIndex: 0, key: 'typo', field: 'timing.timeZone' },
            ] });
    });
});

describe('Q1: a timing change while a job of the schedule runs', () => {
    test('the job finishes; next is the first new time after the write; with prevent, that time drops', async () => {
        const { sqlane, p, events } = await freshSqlane();
        const runner = runnerOf(sqlane);
        const { promise: released, resolve: release } = Promise.withResolvers();
        let started = 0;

        await sqlane.schedules.create({ connection: testAdapter.pool,
            schedule: item('user:5', { timing: { every: '1s' }, overlap: 'prevent' }) });
        runner.mount([handle(digest, async () => {
            started++;
            await released;
        })]);
        await runner.start();
        await waitFor(() => started === 1);

        const changed = await sqlane.schedules.update({ connection: testAdapter.pool,
            schedule: { lane: 'digest', key: 'user:5', timing: { every: '2s' } } });
        const record = await getDigest(sqlane, 'user:5');

        const nextMs = Number(changed.nextScheduledAt);

        expect(nextMs).toBe(Number(/** @type {any} */ (record).timing.everyFrom) + 2000);
        // That time comes while the job runs: dropped
        await waitFor(() => firedOf(events).some(event => event.scheduledAt.getTime() === nextMs));
        expect(firedOf(events).find(event => event.scheduledAt.getTime() === nextMs)).toMatchObject({ jobId: null });
        release(undefined);
        await waitFor(async () => (await jobsOf(p)).some(job => job.status === 'completed'));
        expect(started).toBe(1);
    });
});

describe('Q2: a time that comes before the commit of its write', () => {
    test('one job for the latest time right after the commit, not late; a commit after 1 min: late', { timeout: 20_000 },
        async () => {
            const { sqlane, p, events } = await freshSqlane();
            const runner = runnerOf(sqlane);

            await query(`CREATE TABLE ${p}app_rows (id bigint PRIMARY KEY)`);
            runner.mount([defineScheduleFiring(digest)]);
            await runner.start();

            const writeMs = await dbNow();

            await inAppTransaction(p, async (connection) => {
                await sqlane.schedules.create({ connection, schedule: item('user:5', { timing: { every: '1s' } }) });
                await sleep(2500);
            });
            await waitFor(() => firedOf(events).length > 0);

            const [first] = firedOf(events);

            expect(first).toMatchObject({ late: false });
            // The times before the commit: only the latest
            expect(/** @type {any} */ (first).scheduledAt.getTime() - writeMs).toBeGreaterThanOrEqual(2000);

            // A commit over 1 min after its time (by SQL): late
            const late = await sqlane.schedules.create({ connection: testAdapter.pool,
                schedule: item('late', { timing: { every: '1h' } }) });

            // Its time 2 min ago: the write is now, less its interval
            const baseMs = Number(late.nextScheduledAt) - HOUR_MS;

            await query(`UPDATE ${p}schedules SET every_from = ?, next_scheduled_at = ?, fire_at = ?, created_at = ?
            WHERE ${KEY} = 'late'`, [sqlTime(baseMs - 120_000 - HOUR_MS),
                sqlTime(baseMs - 120_000), sqlTime(baseMs - 120_000), sqlTime(baseMs - 2 * HOUR_MS)]);
            await waitFor(() => firedOf(events, 'late').length > 0);
            expect(firedOf(events, 'late')).toMatchObject([{ late: true }]);
        });

    test('days later (rows set by SQL): one job, for the latest time', async () => {
        const { sqlane, p, events } = await freshSqlane();
        const created = await sqlane.schedules.create({ connection: testAdapter.pool,
            schedule: item('user:5', { timing: { every: '1h' } }) });
        // The times 5 min earlier than the write made them: the latest is 5 min old
        const nextMs = Number(created.nextScheduledAt) - 300_000;

        // Written three days ago, never fired; runners all along
        await query(`UPDATE ${p}schedules SET every_from = ?, next_scheduled_at = ?, fire_at = ?, created_at = ?`, [
            sqlTime(nextMs - 3 * DAY_MS - HOUR_MS),
            sqlTime(nextMs - 3 * DAY_MS),
            sqlTime(nextMs - 3 * DAY_MS),
            sqlTime(nextMs - 3 * DAY_MS - HOUR_MS),
        ]);
        await query(`INSERT INTO ${p}schedule_coverage (lane, scope, covered_since, last_fired_at)
            VALUES ('digest', '', ?, ${NOW_SQL})`, [sqlTime(nextMs - 4 * DAY_MS)]);

        const runner = runnerOf(sqlane);

        runner.mount([defineScheduleFiring(digest)]);
        await runner.start();
        await waitFor(() => events.some(event => event.type === 'schedule_fired'));
        await sleep(300);
        expect(events.filter(event => event.type === 'schedule_fired')).toMatchObject([{ late: true,
            scheduledAt: new Date(nextMs - HOUR_MS) }]);
        await expect(jobsOf(p)).resolves.toHaveLength(1);
        await expect(getDigest(sqlane, 'user:5')).resolves.toMatchObject({ nextScheduledAt: new Date(nextMs) });
    });
});

describe('Q3: at 12:00 a daily 18:00 changed to 11:00', () => {
    test('no job today: the next is the first 11:00 after the write (the clock: schedule_changes.test.js)', async () => {
        const { sqlane, p } = await freshSqlane();

        await sqlane.schedules.create({ connection: testAdapter.pool,
            schedule: item('user:5', { timing: { cron: '0 18 * * *', timeZone: 'Asia/Kolkata' } }) });

        const writeMs = await dbNow();
        const changed = await sqlane.schedules.update({ connection: testAdapter.pool,
            schedule: { lane: 'digest', key: 'user:5', timing: { cron: '0 11 * * *', timeZone: 'Asia/Kolkata' } } });

        expect(changed.nextScheduledAt).toStrictEqual(nextScheduledTimes({
            timing: { cron: '0 11 * * *', timeZone: 'Asia/Kolkata' },
            after: new Date(writeMs),
        })[0]);
        await expect(jobsOf(p)).resolves.toStrictEqual([]);
    });
});

describe('Q9: a payload update and a fire of the same time', () => {
    test('the update holds the row: the fire waits, then its job has the committed payload', async () => {
        const { sqlane, p } = await freshSqlane({ timings: { scheduleFiring: { recheckMs: 100 } } });

        await sqlane.schedules.create({ connection: testAdapter.pool,
            schedule: item('user:5', { timing: { every: '1s' }, payload: { v: 'old' } }) });

        const connection = await testAdapter.connect();
        const runner = runnerOf(sqlane);

        try {
            await connection.begin();
            await sqlane.schedules.update({ connection: connection.raw,
                schedule: { lane: 'digest', key: 'user:5', payload: { v: 'new' } } });
            runner.mount([defineScheduleFiring(digest)]);
            await runner.start();
            await sleep(1500);
            // The row is held: no job
            await expect(jobsOf(p)).resolves.toStrictEqual([]);
            await connection.commit();
        } finally {
            connection.release();
        }

        await waitFor(async () => (await jobsOf(p)).length >= 1);
        expect((await jobsOf(p))[0].payload).toStrictEqual({ v: 'new' });
    });

    test('the fire holds the row: the update waits; old then new, never mixed', async () => {
        const { hooks, lockedOnce, letGo } = holdFirstLock();
        const { sqlane, p } = await freshSqlane({ timings: { scheduleFiring: { hooks } } });

        await sqlane.schedules.create({ connection: testAdapter.pool,
            schedule: item('user:5', { timing: { every: '1s' }, payload: { v: 'old', n: 1 } }) });

        const runner = runnerOf(sqlane);

        runner.mount([defineScheduleFiring(digest)]);
        await runner.start();
        await lockedOnce;

        const update = sqlane.schedules.update({ connection: testAdapter.pool,
            schedule: { lane: 'digest', key: 'user:5', payload: { v: 'new' } } });

        await sleep(300);
        letGo();
        await update;
        await waitFor(async () => (await jobsOf(p)).length >= 2);

        const payloads = (await jobsOf(p)).map(job => job.payload);

        expect(payloads[0]).toStrictEqual({ v: 'old', n: 1 });
        expect(payloads.slice(1).every(payload => JSON.stringify(payload) === '{"v":"new"}')).toBe(true);
    });
});

describe('Q10: concurrent writes of one key', () => {
    test('two creates: the second waits, then throws or keeps; two upserts: the last commit wins', async () => {
        const { sqlane } = await freshSqlane();
        const first = await testAdapter.connect();

        try {
            await first.execute(REPEATABLE_READ);

            await first.begin();
            await sqlane.schedules.create({ connection: first.raw, schedule: item('user:5') });

            const throwing = thrownBy(sqlane.schedules.create({ connection: testAdapter.pool,
                schedule: item('user:5') }));
            const keeping = sqlane.schedules.create({ connection: testAdapter.pool, schedule: item('user:5'),
                ifExists: 'keep' });

            await sleep(200);
            await first.commit();
            await expect(throwing).resolves.toBeInstanceOf(ScheduleAlreadyExistsError);
            await expect(keeping).resolves.toMatchObject({ outcome: 'kept_existing' });

            await first.begin();
            await sqlane.schedules.upsert({ connection: first.raw, schedule: item('user:5', { payload: 'first' }) });

            const second = sqlane.schedules.upsert({ connection: testAdapter.pool,
                schedule: item('user:5', { payload: 'second' }) });

            await sleep(200);
            await first.commit();
            await expect(second).resolves.toMatchObject({ outcome: 'updated', changedFields: ['payload'] });
            await expect(getDigest(sqlane, 'user:5')).resolves.toMatchObject({ payload: 'second' });
        } finally {
            first.release();
        }
    });
});

describe('Q11: a time that passed while no runner fired its schedule', () => {
    test('an outage 02:00–09:00: one late job for 03:00 (6 h old), of each kind', async () => {
        const { fired, timeMs } = await outage(6 * HOUR_MS);

        expect(fired).toMatchObject([
            { scheduleKey: 'db', late: true, scheduledAt: new Date(timeMs) },
            { scheduleKey: 'code', late: true, scheduledAt: new Date(timeMs) },
        ]);
    });

    test('an outage Monday 02:00 to Thursday 09:00: one late job, for Thursday 03:00; the earlier ones superseded',
        async () => {
            const { fired, timeMs } = await outage(6 * HOUR_MS, { missedDays: 3 });

            expect(fired).toMatchObject([
                { scheduleKey: 'db', late: true, scheduledAt: new Date(timeMs) },
                { scheduleKey: 'code', late: true, scheduledAt: new Date(timeMs) },
            ]);
            expect(fired).toHaveLength(2);
        });

    test('an outage ending 23 h after the time: one job; a weekly time 2 days old: none; catchUp none: none',
        async () => {
            const { fired, timeMs } = await outage(23 * HOUR_MS);

            expect(fired).toMatchObject([
                { scheduleKey: 'db', late: true, scheduledAt: new Date(timeMs) },
                { scheduleKey: 'code', late: true, scheduledAt: new Date(timeMs) },
            ]);
            expect((await outage(2 * DAY_MS + 6 * HOUR_MS, { weekly: true })).fired).toStrictEqual([]);
            expect((await outage(6 * HOUR_MS, { catchUp: 'none' })).fired).toStrictEqual([]);
        });
});

describe('Q14: an import of 10,000 schedules', () => {
    test('one call: InvalidOptionsError, nothing; chunks with one invalid zone: 9,000 or none; report: 9,999',
        async () => {
            const { sqlane, p } = await freshSqlane();
            const all = Array.from({ length: 10_000 }, (_, index) => item(`user:${index}`));
            const count = async () => Number((await query(`SELECT count(*) AS n FROM ${p}schedules`))[0].n);

            all[5555] = item('user:5555', { timing: { cron: '0 8 * * *', timeZone: 'Asia/Kolkatta' } });
            await expect(sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: all }))
                .rejects.toThrow(InvalidOptionsError);
            await expect(count()).resolves.toBe(0);

            // One transaction: the invalid chunk rolls back all
            await expect(createInOneTransaction(sqlane, all)).resolves.toBeInstanceOf(InvalidScheduleError);
            await expect(count()).resolves.toBe(0);

            // A transaction per chunk: the others stay
            for (let start = 0; start < all.length; start += 1000) {
                // oxlint-disable-next-line no-await-in-loop -- in order
                await thrownBy(sqlane.schedules.createMany({ connection: testAdapter.pool,
                    schedules: all.slice(start, start + 1000) }));
            }

            await expect(count()).resolves.toBe(9000);
            await query(`DELETE FROM ${p}schedules`);

            let created = 0;

            for (let start = 0; start < all.length; start += 1000) {
                // oxlint-disable-next-line no-await-in-loop -- in order
                const results = await sqlane.schedules.createMany({ connection: testAdapter.pool,
                    schedules: all.slice(start, start + 1000), ifInvalid: 'report' });

                created += results.filter(result => result.outcome === 'created').length;
            }

            expect(created).toBe(9999);
            await expect(count()).resolves.toBe(9999);
        });
});

test('the lane of a write is a lane definition: a name is for update only', async () => {
    const { sqlane } = await freshSqlane();

    await expect(sqlane.schedules.create({ connection: testAdapter.pool,
        schedule: /** @type {any} */ ({ ...item('a'), lane: 'digest' }) })).rejects.toMatchObject({
        invalidFields: [{ field: 'lane' }] });
    expect(defineLane).toBeTypeOf('function');
});
