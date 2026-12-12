// The acceptance tests of the schedules stored as data: one describe per user scenario or tricky question.
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, inject, test, vi } from 'vitest';
import {
    createSqlane,
    defineLane,
    defineDatabaseScheduleFiring,
    FatalJobError,
    InvalidParamsError,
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

describe('a daily 02:30 Europe/Berlin on the night of the fall back (25 October 2026)', () => {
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
const SECOND_LATER_SQL = isPostgres
    ? 'clock_timestamp() + interval \'1 second\''
    : 'UTC_TIMESTAMP(3) + INTERVAL 1 SECOND';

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
/** MariaDB 11.8 (innodb_snapshot_isolation): a locking read of a row changed since the snapshot fails */
const SNAPSHOT_ISOLATION = inject('databaseName') === 'mariadb-11.8';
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
 * A daily (or weekly) time `ageMs` ago, with an outage of the runners from before it until now.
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

    runner.mount([defineDatabaseScheduleFiring({ lane: digest })]);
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

describe('a user picks "daily at 08:00 Asia/Kolkata" in a form', () => {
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

describe('the user changes the time, then the zone', () => {
    test('next by the new timing after the write; old jobs, lastScheduledAt and lastJob untouched', async () => {
        const { sqlane, p } = await freshSqlane();

        await sqlane.schedules.create({ connection: testAdapter.pool, schedule: item('user:5') });
        // Its history and three old jobs: pending, retrying, running
        await query(`UPDATE ${p}schedules SET last_slot_at = created_at, last_job_id = 'digest:old'`);
        for (const [id, status, attempts] of [['old1', 'pending', 0], ['old2', 'pending', 1], ['old3', 'running', 1]]) {
            // oxlint-disable-next-line no-await-in-loop -- in order
            await sqlane.enqueue({
                connection: testAdapter.pool,
                lane: digest,
                payload: { old: id },
                dedupeKey: String(id),
            });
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

describe('the user changes what the digest contains', () => {
    test('updated payload: next unchanged; the next job has it, a pending one keeps the old; replaced, not merged',
        async () => {
            const { sqlane, p } = await freshSqlane();
            const runner = runnerOf(sqlane);

            await sqlane.schedules.create({ connection: testAdapter.pool,
                schedule: item('user:5', { timing: { every: '1s' }, payload: { a: 1, b: 2 } }) });
            runner.mount([defineDatabaseScheduleFiring({ lane: digest })]);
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

describe('a nightly import of 5,000 tenants, in chunks (52,000 at scale: test/scale)', () => {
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

/** @type {Record<string, string>} The zone of each key of the digests in the user's zone */
const ZONES = { berlin: 'Europe/Berlin', sao_paulo: 'America/Sao_Paulo', lord_howe: 'Australia/Lord_Howe' };

/**
 * @param {Date | null} at
 * @param {string} key Of ZONES.
 * @returns {string} `HH:mm` in the zone of the key.
 */
const wallClock = (at, key) => new Intl.DateTimeFormat('en-GB', { timeZone: ZONES[key], hour: '2-digit',
    minute: '2-digit', hourCycle: 'h23' }).format(/** @type {Date} */ (at));

describe('digests in the user\'s zone', () => {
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

describe('a timing change while a job of the schedule runs', () => {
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

describe('a time that comes before the commit of its write', () => {
    test('one job for the latest time right after the commit, not late; a commit after 1 min: late', { timeout: 20_000 },
        async () => {
            const { sqlane, p, events } = await freshSqlane();
            const runner = runnerOf(sqlane);

            await query(`CREATE TABLE ${p}app_rows (id bigint PRIMARY KEY)`);
            runner.mount([defineDatabaseScheduleFiring({ lane: digest })]);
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

        runner.mount([defineDatabaseScheduleFiring({ lane: digest })]);
        await runner.start();
        await waitFor(() => events.some(event => event.type === 'schedule_fired'));
        await sleep(300);
        expect(events.filter(event => event.type === 'schedule_fired')).toMatchObject([{ late: true,
            scheduledAt: new Date(nextMs - HOUR_MS) }]);
        await expect(jobsOf(p)).resolves.toHaveLength(1);
        await expect(getDigest(sqlane, 'user:5')).resolves.toMatchObject({ nextScheduledAt: new Date(nextMs) });
    });
});

describe('at 12:00 a daily 18:00 changed to 11:00', () => {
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

describe('a payload update and a fire of the same time', () => {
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
            runner.mount([defineDatabaseScheduleFiring({ lane: digest })]);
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

        runner.mount([defineDatabaseScheduleFiring({ lane: digest })]);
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

describe('concurrent writes of one key', () => {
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

describe('a time that passed while no runner fired its schedule', () => {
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

describe('an import of 10,000 schedules', () => {
    test('one call: InvalidParamsError, nothing; chunks with one invalid zone: 9,000 or none; report: 9,999',
        async () => {
            const { sqlane, p } = await freshSqlane();
            const all = Array.from({ length: 10_000 }, (_, index) => item(`user:${index}`));
            const count = async () => Number((await query(`SELECT count(*) AS n FROM ${p}schedules`))[0].n);

            all[5555] = item('user:5555', { timing: { cron: '0 8 * * *', timeZone: 'Asia/Kolkatta' } });
            await expect(sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: all }))
                .rejects.toThrow(InvalidParamsError);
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
        }, 30_000);
});

test('the lane of a write is a lane definition: a name is for update only', async () => {
    const { sqlane } = await freshSqlane();

    await expect(sqlane.schedules.create({ connection: testAdapter.pool,
        schedule: /** @type {any} */ ({ ...item('a'), lane: 'digest' }) })).rejects.toMatchObject({
        invalidFields: [{ field: 'lane' }] });
    expect(defineLane).toBeTypeOf('function');
});

describe('tenant-configured reports with a typed payload', () => {
    test('two configs of tenant 812 with the same timing are two schedules; found by label, no other tenant read; the '
        + 'handler gets the payload, its time and its schedule', async () => {
        const { sqlane } = await freshSqlane();
        const buildReport = defineLane({ name: 'build_report' });
        const monday = { cron: '0 7 * * 1', timeZone: 'America/Chicago' };
        const config = (/** @type {number} */ id, /** @type {number} */ tenantId) => ({
            lane: buildReport,
            key: `config:${id}`,
            timing: monday,
            payload: { reportConfigId: id, format: 'pdf', recipients: [`r${id}@x.test`] },
            labels: { tenant: String(tenantId) },
        });

        await sqlane.schedules.createMany({ connection: testAdapter.pool,
            schedules: [config(1, 812), config(2, 812), config(3, 9)] });

        const page = await sqlane.schedules.list({ filter: { labels: { tenant: '812' } } });

        expect(page.schedules.map(({ key }) => key)).toStrictEqual(['config:1', 'config:2']);
        expect(page.schedules[0].nextScheduledAt).toStrictEqual(page.schedules[1].nextScheduledAt);
        await expect(sqlane.schedules.get({ schedule: { lane: buildReport, key: 'config:2' } })).resolves
            .toMatchObject({ payload: { reportConfigId: 2, format: 'pdf', recipients: ['r2@x.test'] } });

        /** @type {any[]} */
        const ran = [];
        const runner = runnerOf(sqlane);

        runner.mount([handle(buildReport, async (/** @type {any} */ { payload, job }) => {
            ran.push({ payload, schedule: job.schedule });
        })]);
        await runner.start();
        await sqlane.schedules.runNow({ connection: testAdapter.pool, schedule: { lane: buildReport, key: 'config:2' } });
        await waitFor(() => ran.length === 1);
        expect(ran[0]).toMatchObject({ payload: { reportConfigId: 2 },
            schedule: { key: 'config:2', addedBy: 'run_now', scheduledAt: expect.any(Date) } });
    });
});

describe('deleting together with the owning row', () => {
    test('a tenant closes: its schedules removed by label in the app\'s transaction; a rollback restores them with '
        + 'their pauses and next times; waiting jobs cancelled', async () => {
        const { sqlane, p } = await freshSqlane();

        await query(`CREATE TABLE ${p}app_rows (id bigint PRIMARY KEY)`);
        await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: [
            item('user:1', { labels: { tenant: '812' } }),
            item('user:2', { labels: { tenant: '812' } }),
            item('user:3', { labels: { tenant: '9' } }),
        ] });
        await sqlane.schedules.pause({ connection: testAdapter.pool, schedule: { lane: digest, key: 'user:2' },
            reason: 'holiday' });

        const { id: jobId } = await sqlane.schedules.runNow({ connection: testAdapter.pool,
            schedule: { lane: digest, key: 'user:1' } });
        const before = await query(`SELECT id, paused_at, next_scheduled_at, fire_at, pauses FROM ${p}schedules
            ORDER BY id`);
        const remove = (/** @type {unknown} */ connection) => sqlane.schedules.remove({ connection,
            matching: { labels: { tenant: '812' } }, cancelWaitingJobs: true });

        await expect(inAppTransaction(p, remove, { commit: false })).resolves.toMatchObject({ thrown: null,
            value: { matchedCount: 2, affectedCount: 2, cancelledJobCount: 1 } });
        await expect(query(`SELECT id, paused_at, next_scheduled_at, fire_at, pauses FROM ${p}schedules ORDER BY id`))
            .resolves.toStrictEqual(before);
        await expect(sqlane.jobs.get({ jobId })).resolves.toMatchObject({ status: 'pending' });

        await expect(inAppTransaction(p, remove)).resolves.toMatchObject({ value: { affectedCount: 2 } });
        await expect(sqlane.schedules.list()).resolves.toMatchObject({ schedules: [{ key: 'user:3' }] });
        await expect(sqlane.jobs.get({ jobId })).resolves.toMatchObject({ status: 'failed',
            lastError: { message: 'Cancelled by schedules.remove()' } });
        // One config deleted that does not exist: an error, or a result that says so
        await expect(sqlane.schedules.remove({ connection: testAdapter.pool, schedule: { lane: digest, key: 'user:1' } }))
            .rejects.toMatchObject({ name: 'ScheduleNotFoundError' });
        await expect(sqlane.schedules.remove({ connection: testAdapter.pool, schedule: { lane: digest, key: 'user:1' },
            ifNotFound: 'report' })).resolves.toMatchObject({ notFound: [{ lane: 'digest', key: 'user:1' }] });
    });

    test('a fire holding the row at the remove: the remove waits for it; after the commit no job is added', async () => {
        const { hooks, lockedOnce, letGo } = holdFirstLock();
        const { sqlane, p } = await freshSqlane({ timings: { scheduleFiring: { hooks } } });

        await sqlane.schedules.create({ connection: testAdapter.pool,
            schedule: item('user:5', { timing: { every: '1s' } }) });

        const runner = runnerOf(sqlane);

        runner.mount([defineDatabaseScheduleFiring({ lane: digest })]);
        await runner.start();
        await lockedOnce;

        const remove = sqlane.schedules.remove({ connection: testAdapter.pool,
            schedule: { lane: digest, key: 'user:5' } });

        // Waits for the fire
        await expect(Promise.race([remove, sleep(300, 'waiting')])).resolves.toBe('waiting');
        letGo();
        await remove;

        const count = (await jobsOf(p)).length;

        expect(count).toBeLessThanOrEqual(1);
        await sleep(2500);
        await expect(jobsOf(p)).resolves.toHaveLength(count);
    });

    test.runIf(!SNAPSHOT_ISOLATION)('in the app\'s transaction (REPEATABLE READ on MySQL and MariaDB) with '
        + 'cancelWaitingJobs: the job of the fire that the remove waited for is cancelled too', async () => {
        const { removed, p } = await removeDuringFire();

        expect(removed).toMatchObject({ affectedCount: 1, cancelledJobCount: 1 });
        await sleep(1500);
        await expect(jobsOf(p)).resolves.toMatchObject([{ status: 'failed' }]);
        await expect(jobsOf(p)).resolves.toHaveLength(1);
    });

    test.runIf(SNAPSHOT_ISOLATION)('MariaDB 11.8, REPEATABLE READ: the row changed since the snapshot of the app\'s '
        + 'transaction: ER_CHECKREAD, to restart it', async () => {
        const { thrown } = await removeDuringFire();

        expect(thrown).toMatchObject({ code: 'ER_CHECKREAD' });
    });
});

/**
 * A remove with cancelWaitingJobs in the app's REPEATABLE READ transaction (READ COMMITTED on PostgreSQL), after a read
 * of its own, while a fire of the row holds it: the fire commits a job, then the remove runs; committed.
 * @returns {Promise<{ removed: unknown, thrown: unknown, p: string }>}
 */
async function removeDuringFire() {
    const { hooks, lockedOnce, letGo } = holdFirstLock();
    const { sqlane, p } = await freshSqlane({ timings: { scheduleFiring: { hooks } } });

    await sqlane.schedules.create({ connection: testAdapter.pool,
        schedule: item('user:5', { timing: { every: '1s' } }) });

    const runner = runnerOf(sqlane);
    const connection = await testAdapter.connect();
    let removed = null;
    let thrown = null;

    runner.mount([defineDatabaseScheduleFiring({ lane: digest })]);
    await runner.start();
    await lockedOnce;

    try {
        await connection.execute(REPEATABLE_READ);
        await connection.begin();
        // The app read first: its snapshot is from before the fire's commit
        await connection.execute(`SELECT count(*) FROM ${p}schedules`);

        const remove = sqlane.schedules.remove({ connection: connection.raw,
            schedule: { lane: digest, key: 'user:5' }, cancelWaitingJobs: true });

        await sleep(300);
        letGo();

        try {
            removed = await remove;
        } catch (error) {
            thrown = error;
        }

        await connection.commit();
    } finally {
        connection.release();
    }

    return { removed, thrown, p };
}

describe('pausing and resuming one and many', () => {
    test('(a) a user pauses over a holiday; (b) a tenant in the app\'s transaction, by label; (c) ops, a whole lane '
        + 'in batches; a resume of one reason leaves the others', async () => {
        const { sqlane, p } = await freshSqlane();
        const reports = defineLane({ name: 'build_report' });

        await query(`CREATE TABLE ${p}app_rows (id bigint PRIMARY KEY)`);
        await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: [
            item('user:48213', { labels: { tenant: '812' } }),
            item('user:7', { labels: { tenant: '812' } }),
        ] });
        await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: [
            { ...item('config:1', { labels: { tenant: '812' } }), lane: reports },
            { ...item('config:2', { labels: { tenant: '9' } }), lane: reports },
        ] });

        // (a)
        await sqlane.schedules.pause({ connection: testAdapter.pool, schedule: { lane: digest, key: 'user:48213' },
            reason: 'holiday' });
        // (b): with the app's write, rolled back first
        const billing = (/** @type {unknown} */ connection) => sqlane.schedules.pause({ connection,
            matching: { labels: { tenant: '812' } }, reason: 'billing' });

        await inAppTransaction(p, billing, { commit: false });
        await expect(sqlane.schedules.list({ filter: { paused: true } })).resolves.toMatchObject({
            schedules: [{ key: 'user:48213' }] });
        await expect(inAppTransaction(p, billing)).resolves.toMatchObject({ value: { matchedCount: 3,
            affectedCount: 3 } });
        // (c)
        await expect(sqlane.schedules.pause({ mode: 'batches', matching: { lane: reports }, reason: 'incident' }))
            .resolves.toMatchObject({ matchedCount: 2, affectedCount: 2 });

        const pausesOf = async () => Object.fromEntries((await sqlane.schedules.list()).schedules.map(row => [
            row.key, row.pauses.map(pause => pause.reason)]));

        await expect(pausesOf()).resolves.toStrictEqual({ 'config:1': ['billing', 'incident'],
            'config:2': ['incident'], 'user:48213': ['holiday', 'billing'], 'user:7': ['billing'] });

        await sqlane.schedules.resume({ mode: 'batches', matching: { lane: reports }, reason: 'incident' });
        await sqlane.schedules.resume({ connection: testAdapter.pool, matching: { labels: { tenant: '812' } },
            reason: 'billing' });
        await expect(pausesOf()).resolves.toStrictEqual({ 'config:1': [], 'config:2': [], 'user:48213': ['holiday'],
            'user:7': [] });

        const listed = (await sqlane.schedules.list()).schedules;

        expect(listed.map(row => [row.key, row.paused, row.nextScheduledAt === null])).toStrictEqual([
            ['config:1', false, false], ['config:2', false, false], ['user:48213', true, true], ['user:7', false, false],
        ]);
    });

    test('(a) the resume on 10 January, from a job delayed until then: the schedule fires again from then on',
        async () => {
            const { sqlane } = await freshSqlane();
            const resumeDigest = defineLane({ name: 'resume_digest' });
            const runner = runnerOf(sqlane);
            const target = { schedule: { lane: digest, key: 'user:48213' }, reason: 'holiday' };

            await sqlane.schedules.create({ connection: testAdapter.pool, schedule: item('user:48213') });
            await sqlane.schedules.pause({ ...target, connection: testAdapter.pool });
            runner.mount([handle(resumeDigest, async () => {
                await sqlane.schedules.resume({ ...target, connection: testAdapter.pool });
            })]);
            await runner.start();

            const before = await dbNow();

            await sqlane.enqueue({
                connection: testAdapter.pool,
                lane: resumeDigest,
                payload: {},
                runAt: new Date(before + 1000),
            });
            await expect(getDigest(sqlane, 'user:48213')).resolves.toMatchObject({ paused: true });
            await waitFor(async () => !(await getDigest(sqlane, 'user:48213'))?.paused);

            const { nextScheduledAt } = /** @type {any} */ (await getDigest(sqlane, 'user:48213'));

            // The first 08:00 Kolkata after the resume, a second or more after the enqueue
            expect(nextScheduledAt).toStrictEqual(nextScheduledTimes({
                timing: { cron: '0 8 * * *', timeZone: 'Asia/Kolkata' }, after: new Date(before + 1000) })[0]);
        });

    test('a paused schedule is not a paused lane: the jobs it added still run, none is added', async () => {
        const { sqlane, p } = await freshSqlane();
        const runner = runnerOf(sqlane);
        /** @type {string[]} */
        const ran = [];

        await sqlane.schedules.create({ connection: testAdapter.pool,
            schedule: item('user:5', { timing: { every: '1s' } }) });

        const { id: jobId } = await sqlane.schedules.runNow({ connection: testAdapter.pool,
            schedule: { lane: digest, key: 'user:5' } });

        await sqlane.schedules.pause({ connection: testAdapter.pool, schedule: { lane: digest, key: 'user:5' },
            reason: 'ops' });
        runner.mount([handle(digest, async (/** @type {any} */ { job }) => {
            ran.push(job.id);
        })]);
        await runner.start();
        await waitFor(() => ran.length === 1);
        await sleep(1500);
        expect(ran).toStrictEqual([jobId]);
        await expect(jobsOf(p)).resolves.toHaveLength(1);
    });
});

describe('a code-defined schedule moves to data', () => {
    test('releases N-1 and N side by side: listed with its kind; refused to data writes; the cutover in one '
        + 'transaction; then removed', async () => {
        const { sqlane, p } = await freshSqlane();
        const syncBilling = testLane('sync_billing');
        const syncTenant = defineLane({ name: 'sync_tenant_billing' });
        const hourly = schedule(syncBilling, { key: 'hourly', cron: '0 * * * *' });
        // Release N-1: the code-defined schedule only; release N: it, and the handler of the new lane
        const older = createSqlane(/** @type {any} */ ({ adapter: testAdapter.adapter, tablePrefix: p,
            pollInterval: '100ms' }));

        instances.push(older);
        runnerOf(older).mount([hourly]);
        runnerOf(sqlane).mount([hourly, handle(syncTenant, () => {})]);
        await Promise.all([runnerOf(older).start(), runnerOf(sqlane).start()]);
        await waitFor(async () => (await sqlane.schedules.get({ schedule: hourly })) !== null);

        // 1. Created paused
        await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: [1, 2].map(id => ({
            lane: syncTenant, key: `tenant-${id}`, timing: { cron: `${id * 7} * * * *` }, payload: { tenantId: id },
            labels: { tenant: String(id) } })) });
        await sqlane.schedules.pause({ connection: testAdapter.pool, reason: 'cutover',
            schedules: [1, 2].map(id => ({ lane: syncTenant, key: `tenant-${id}` })) });

        const kinds = await sqlane.schedules.list({ filter: { lane: [syncBilling, syncTenant] } });

        expect(kinds.schedules.map(row => [row.lane, row.definedIn, row.paused])).toStrictEqual([
            ['sync_billing', 'code', false], ['sync_tenant_billing', 'database', true],
            ['sync_tenant_billing', 'database', true]]);
        await expect(sqlane.schedules.update({ connection: testAdapter.pool,
            schedule: { lane: syncBilling, key: 'hourly', payload: {} } })).rejects.toMatchObject({
            name: 'ScheduleDefinedInCodeError' });
        await expect(sqlane.schedules.remove({ connection: testAdapter.pool, schedule: hourly })).rejects
            .toMatchObject({ name: 'ScheduleDefinedInCodeError' });
        // The same identity in data: refused, and the error tells its kind
        await expect(sqlane.schedules.create({ connection: testAdapter.pool, schedule: { lane: syncBilling,
            key: 'hourly', timing: { cron: '30 * * * *' }, payload: {} } })).rejects.toMatchObject({
            name: 'ScheduleAlreadyExistsError', schedules: [{ lane: 'sync_billing', key: 'hourly', definedIn: 'code' }] });

        // 2. The switch: one transaction
        const connection = await testAdapter.connect();
        let resumedAt = 0;

        try {
            await connection.begin();
            await sqlane.schedules.pause({ connection: connection.raw, schedule: hourly, reason: 'replaced' });
            resumedAt = await dbNow();
            await sqlane.schedules.resume({ connection: connection.raw, matching: { lane: syncTenant },
                reason: 'cutover' });
            await connection.commit();
        } finally {
            connection.release();
        }

        await expect(sqlane.schedules.get({ schedule: hourly })).resolves.toMatchObject({ paused: true,
            nextScheduledAt: null });

        // The code-defined one adds nothing from now on; each tenant's next time is its first minute after the switch
        const nextHour = Math.ceil((resumedAt + 1) / HOUR_MS) * HOUR_MS;
        const [fired] = await fireTimes(sqlane, hourly, [nextHour]);

        expect(fired.decided.filter(decided => decided.outcome === 'add')).toStrictEqual([]);

        for (const id of [1, 2]) {
            const [next] = nextScheduledTimes({ timing: { cron: `${id * 7} * * * *` }, after: new Date(resumedAt) });

            // oxlint-disable-next-line no-await-in-loop -- each
            await expect(sqlane.schedules.get({ schedule: { lane: syncTenant, key: `tenant-${id}` } })).resolves
                .toMatchObject({ paused: false, nextScheduledAt: next });
        }

        // 3. Dropped from the code: removed with allowCodeDefined
        await expect(sqlane.schedules.remove({ connection: testAdapter.pool, schedule: hourly,
            allowCodeDefined: true })).resolves.toMatchObject({ affectedCount: 1 });
        await expect(sqlane.schedules.get({ schedule: hourly })).resolves.toBeNull();
    });
});

describe('paused on Monday, resumed on Friday', () => {
    test('no job at the resume; the next time is the first after it', async () => {
        const { sqlane, p, events } = await freshSqlane();
        const hourly = { cron: '0 * * * *', timeZone: 'UTC' };

        await sqlane.schedules.create({ connection: testAdapter.pool, schedule: item('user:5', { timing: hourly }) });
        await sqlane.schedules.pause({ connection: testAdapter.pool, schedule: { lane: digest, key: 'user:5' },
            reason: 'holiday' });

        // Paused four days ago, last fired before it; runners all along
        const nowMs = await dbNow();
        const monday = nowMs - 4 * DAY_MS;

        await query(`UPDATE ${p}schedules SET created_at = ?, last_slot_at = ?, paused_at = ?`, [
            sqlTime(monday - DAY_MS), sqlTime(Math.floor(monday / HOUR_MS) * HOUR_MS), sqlTime(monday)]);
        await query(`INSERT INTO ${p}schedule_coverage (lane, scope, covered_since, last_fired_at)
            VALUES ('digest', '', ?, ${NOW_SQL})`, [sqlTime(monday - DAY_MS)]);

        const runner = runnerOf(sqlane);

        runner.mount([defineDatabaseScheduleFiring({ lane: digest })]);
        await runner.start();

        const before = await dbNow();

        await sqlane.schedules.resume({ connection: testAdapter.pool, schedule: { lane: digest, key: 'user:5' },
            reason: 'holiday' });
        await sleep(1500);
        expect(firedOf(events)).toStrictEqual([]);
        await expect(jobsOf(p)).resolves.toStrictEqual([]);

        const { nextScheduledAt } = /** @type {any} */ (await getDigest(sqlane, 'user:5'));

        expect(nextScheduledAt).toStrictEqual(nextScheduledTimes({ timing: hourly, after: new Date(before) })[0]);
    });
});

describe('a re-sync of identical values to a paused schedule', () => {
    test('still paused; unchanged, nothing written; no next time', async () => {
        const { sqlane, p } = await freshSqlane();
        const row = () => query(`SELECT ${epochMs('updated_at')} AS updated_ms, next_scheduled_at, fire_at, paused_at
            FROM ${p}schedules`);

        await sqlane.schedules.create({ connection: testAdapter.pool, schedule: item('user:5') });
        await sqlane.schedules.pause({ connection: testAdapter.pool, schedule: { lane: digest, key: 'user:5' },
            reason: 'support' });

        const before = await row();

        await sleep(5);
        await expect(sqlane.schedules.upsertMany({ connection: testAdapter.pool, schedules: [item('user:5')] }))
            .resolves.toStrictEqual([expect.objectContaining({ outcome: 'unchanged', nextScheduledAt: null })]);
        await expect(row()).resolves.toStrictEqual(before);
        expect(before).toMatchObject([{ next_scheduled_at: null, fire_at: null }]);
        await expect(getDigest(sqlane, 'user:5')).resolves.toMatchObject({ paused: true,
            pauses: [{ reason: 'support' }], nextScheduledAt: null });
    });
});

describe('a schedule removed while its job waits for a retry', () => {
    test('the retry runs; with cancelWaitingJobs it is cancelled in the transaction', async () => {
        const { sqlane, p } = await freshSqlane();

        await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: [item('kept'), item('cancelled')] });

        /** @type {Record<string, string>} */
        const ids = {};

        for (const key of ['kept', 'cancelled']) {
            // oxlint-disable-next-line no-await-in-loop -- each
            const { id: jobId } = await sqlane.schedules.runNow({ connection: testAdapter.pool,
                schedule: { lane: digest, key } });

            ids[key] = jobId;
        }

        // Each failed once; its retry due in a second
        await query(`UPDATE ${p}jobs SET attempts = 1, run_at = ${SECOND_LATER_SQL}`);
        await sqlane.schedules.remove({ connection: testAdapter.pool, schedule: { lane: digest, key: 'kept' } });
        await expect(sqlane.schedules.remove({ connection: testAdapter.pool, schedule: { lane: digest, key: 'cancelled' },
            cancelWaitingJobs: true })).resolves.toMatchObject({ cancelledJobCount: 1 });

        /** @type {string[]} */
        const ran = [];
        const runner = runnerOf(sqlane);

        runner.mount([handle(digest, async (/** @type {any} */ { job }) => {
            ran.push(job.id);
        })]);
        await runner.start();
        await waitFor(() => ran.length === 1);
        await sleep(300);
        expect(ran).toStrictEqual([ids.kept]);
        await expect(sqlane.jobs.get({ jobId: ids.cancelled })).resolves.toMatchObject({ status: 'failed',
            lastError: { name: 'JobCancelledError' } });
    });
});

describe('removed and created again with the same key in one transaction', () => {
    test('a new schedule: fresh history, no pauses or labels; the time already handled does not come again',
        async () => {
            const { sqlane, p } = await freshSqlane();
            const hourly = { cron: '0 * * * *', timeZone: 'UTC' };

            await sqlane.schedules.create({ connection: testAdapter.pool,
                schedule: item('user:5', { timing: hourly, labels: { x: '1' } }) });
            await sqlane.schedules.pause({ connection: testAdapter.pool, schedule: { lane: digest, key: 'user:5' },
                reason: 'ops' });

            // Its latest time was handled
            const nowMs = await dbNow();
            const handled = Math.floor(nowMs / HOUR_MS) * HOUR_MS;

            await query(`UPDATE ${p}schedules SET last_job_id = 'digest:schedule:user:5:x', last_slot_at = ?,
                created_at = ?`, [sqlTime(handled), sqlTime(nowMs - DAY_MS)]);
            await query(`CREATE TABLE ${p}app_rows (id bigint PRIMARY KEY)`);

            const { value, thrown } = await inAppTransaction(p, async (connection) => {
                await sqlane.schedules.remove({ connection, schedule: { lane: digest, key: 'user:5' } });

                return sqlane.schedules.create({ connection, schedule: item('user:5', { timing: hourly }) });
            });

            expect(thrown).toBeNull();
            expect(value).toMatchObject({ outcome: 'created', nextScheduledAt: new Date(handled + HOUR_MS) });

            const renewed = /** @type {any} */ (await getDigest(sqlane, 'user:5'));

            expect(renewed).toMatchObject({ paused: false, pauses: [], lastJob: null, lastScheduledAt: null,
                failedJobsInARow: 0, labels: {} });
            expect(renewed.createdAt.getTime()).toBeGreaterThanOrEqual(nowMs);
        });
});

describe('run now at 07:59 on a daily 08:00', () => {
    test('the scheduled times still come: two jobs, the next time unchanged, run now not the last job', async () => {
        const { sqlane, p } = await freshSqlane();

        await sqlane.schedules.create({ connection: testAdapter.pool,
            schedule: item('user:5', { timing: { every: '1s' } }) });

        const before = /** @type {any} */ (await getDigest(sqlane, 'user:5'));
        const { id: jobId } = await sqlane.schedules.runNow({ connection: testAdapter.pool,
            schedule: { lane: digest, key: 'user:5' } });

        await expect(getDigest(sqlane, 'user:5')).resolves.toMatchObject({ nextScheduledAt: before.nextScheduledAt,
            lastJob: null });

        const runner = runnerOf(sqlane);

        runner.mount([defineDatabaseScheduleFiring({ lane: digest })]);
        await runner.start();
        await waitFor(async () => (await jobsOf(p)).length >= 2);
        await expect(getDigest(sqlane, 'user:5')).resolves.toMatchObject({
            lastJob: { id: expect.not.stringContaining(':run_now:') } });
        expect((await jobsOf(p)).map(job => job.id)).toContain(jobId);
    });

    test('with overlap prevent: a scheduled time drops while the run-now job is unfinished', async () => {
        const { sqlane, p, events } = await freshSqlane();

        await sqlane.schedules.create({ connection: testAdapter.pool,
            schedule: item('user:5', { timing: { every: '1s' }, overlap: 'prevent' }) });
        await sqlane.schedules.runNow({ connection: testAdapter.pool, schedule: { lane: digest, key: 'user:5' } });

        const runner = runnerOf(sqlane);

        runner.mount([defineDatabaseScheduleFiring({ lane: digest })]);
        await runner.start();
        await sleep(2500);
        // Each time decided, none added
        expect(firedOf(events).length).toBeGreaterThan(0);
        expect(firedOf(events).every(event => event.jobId === null)).toBe(true);
        await expect(jobsOf(p)).resolves.toHaveLength(1);
    });
});

/**
 * Makes the next time of a database-defined schedule `every: '1h'` 300 ms from now, on the grid of its timing.
 * @param {string} p
 * @param {string} id `<lane>:<key>`.
 */
async function dueSoon(p, id) {
    const at = (await dbNow()) + 300;

    await query(`UPDATE ${p}schedules SET every_from = ?, next_scheduled_at = ?, fire_at = ? WHERE id = ?`,
        [sqlTime(at - 3_600_000), sqlTime(at), sqlTime(at), id]);
}

/**
 * @param {Sqlane} sqlane
 * @param {string} lane
 * @param {string} key
 * @returns {Promise<import('../../src/types.js').ScheduleRecord>}
 */
async function recordOf(sqlane, lane, key) {
    return /** @type {import('../../src/types.js').ScheduleRecord} */ (
        await sqlane.schedules.get({ schedule: { lane, key } }));
}

const report = testLane('report');

/**
 * @returns {() => never} A handler that fails for good.
 */
function failing() {
    return () => {
        throw new FatalJobError('the report service is down');
    };
}

describe('a report that fails, a lane that nobody fires', () => {
    test('three failures: failedJobsInARow 3, lastJob failed with its error; failed events with the schedule and the '
        + 'count; the list by failures and by delay, paged; from a failed job to its schedule', async () => {
        const { sqlane, p, events } = await freshSqlane();

        await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: ['acme', 'globex'].map(key => ({
            lane: report, key, timing: { every: '1h' }, payload: { key } })) });
        runnerOf(sqlane).mount([handle(report, failing())]);
        await runnerOf(sqlane).start();

        const failed = () => events.filter(event => event.type === 'failed');

        for (const count of [1, 2, 3]) {
            // oxlint-disable-next-line no-await-in-loop -- in order
            await dueSoon(p, 'report:acme');
            // oxlint-disable-next-line no-await-in-loop -- in order
            await waitFor(() => failed().length === count);
        }

        await dueSoon(p, 'report:globex');
        await waitFor(() => failed().length === 4);
        expect(failed().map(event => /** @type {any} */ (event).failedJobsInARow)).toStrictEqual([1, 2, 3, 1]);

        const last = /** @type {any} */ (failed()[2]);

        expect(last.schedule).toMatchObject({ key: 'acme', addedBy: 'scheduled_time' });
        await expect(recordOf(sqlane, 'report', 'acme')).resolves.toMatchObject({
            failedJobsInARow: 3,
            lastJob: { id: last.jobId, scheduledAt: last.schedule.scheduledAt, status: 'failed',
                error: { name: 'FatalJobError', message: 'the report service is down' } },
        });

        // From the failed job to its schedule
        const job = await sqlane.jobs.get({ jobId: last.jobId });

        expect(job?.lane).toBe('report');
        expect(job?.schedule).toMatchObject({ key: 'acme', scheduledAt: last.schedule.scheduledAt });

        const page = await sqlane.schedules.list({ filter: { minFailedJobsInARow: 2 }, pageSize: 1 });

        expect(page.schedules.map(({ key }) => key)).toStrictEqual(['acme']);
        const firstPage = await sqlane.schedules.list({ filter: { minFailedJobsInARow: 1 }, pageSize: 1 });

        expect(firstPage).toMatchObject({ schedules: [{ key: 'acme' }], nextCursor: expect.any(String) });
        await expect(sqlane.schedules.list({ filter: { minFailedJobsInARow: 1 }, pageSize: 1,
            cursor: firstPage.nextCursor })).resolves.toMatchObject({ schedules: [{ key: 'globex',
            failedJobsInARow: 1 }], nextCursor: null });

        // A lane that nobody fires: overdue by an hour, created long ago, never fired
        await sqlane.schedules.create({ connection: testAdapter.pool, schedule: { lane: testLane('ledger'),
            key: 'close', timing: { every: '1h' }, payload: {} } });
        const lateBy = sqlTime((await dbNow()) - 3_600_000 - 1000);

        await query(`UPDATE ${p}schedules SET created_at = ?, next_scheduled_at = ?, fire_at = ?
            WHERE id = 'ledger:close'`, [sqlTime((await dbNow()) - (3 * 3_600_000)), lateBy, lateBy]);
        await expect(recordOf(sqlane, 'ledger', 'close')).resolves.toMatchObject({
            firingProblem: { reason: 'no_runner', lastRunnerSeenAt: null },
            overdueMs: expect.any(Number),
        });

        const overdue = await sqlane.schedules.list({ filter: { minOverdue: '1h' }, pageSize: 1 });

        expect(overdue.schedules.map(({ key }) => key)).toStrictEqual(['close']);
        expect(overdue.nextCursor).toBeNull();
    }, 30_000);
});

describe('a failed job deleted by retention', () => {
    test('no way to add its time again (lastScheduledAt holds); lastJob keeps its status and error', async () => {
        const { sqlane, p, events } = await freshSqlane();

        await sqlane.schedules.create({ connection: testAdapter.pool, schedule: { lane: report, key: 'q12',
            timing: { every: '1h' }, payload: {} } });
        runnerOf(sqlane).mount([handle(report, failing())]);
        await runnerOf(sqlane).start();
        await dueSoon(p, 'report:q12');
        await waitFor(() => events.some(event => event.type === 'failed'));

        const before = await recordOf(sqlane, 'report', 'q12');

        await query(`DELETE FROM ${p}jobs`);

        // Passes of the runner (a poll each 100 ms): the deleted job's time is not added again
        await sleep(600);
        await expect(query(`SELECT id FROM ${p}jobs`)).resolves.toStrictEqual([]);

        const after = await recordOf(sqlane, 'report', 'q12');

        expect(after.lastScheduledAt).toStrictEqual(before.lastScheduledAt);
        expect(after.lastJob).toStrictEqual(before.lastJob);
        expect(after.lastJob).toMatchObject({ status: 'failed', error: { name: 'FatalJobError' } });
        expect(after.failedJobsInARow).toBe(1);
    });
});

describe('a lane whose only runner is closed', () => {
    test('no job; no_runner with the last time it fired; on its return, catchUp decides', async () => {
        const { sqlane, p } = await freshSqlane();
        const lane = testLane('billing');

        await sqlane.schedules.create({ connection: testAdapter.pool, schedule: { lane, key: 'invoices',
            timing: { every: '1h' }, payload: {}, catchUp: 'latest' } });
        runnerOf(sqlane).mount([defineDatabaseScheduleFiring({ lane })]);
        await runnerOf(sqlane).start();
        await waitFor(async () => (await query(`SELECT 1 FROM ${p}schedule_coverage WHERE lane = 'billing'`)).length > 0);
        await sqlane.close({ deadline: 0 });

        // 3 minutes later: the runner last stamped 3 minutes ago; the time of 2 minutes ago passed without it
        const [{ last_ms: lastMs }] = await query(`SELECT ${epochMs('last_fired_at')} AS last_ms
            FROM ${p}schedule_coverage WHERE lane = 'billing'`);
        const passed = (await dbNow()) - 120_000;

        await query(`UPDATE ${p}schedule_coverage SET covered_since = ${threeMinutesBefore('covered_since')},
            last_fired_at = ${threeMinutesBefore('last_fired_at')}`);
        await query(`UPDATE ${p}schedules SET created_at = ${threeMinutesBefore('created_at')}, every_from = ?,
            next_scheduled_at = ?, fire_at = ?`, [sqlTime(passed - 3_600_000), sqlTime(passed), sqlTime(passed)]);

        const { sqlane: admin, events } = await freshSqlaneOn(p);
        const record = await recordOf(admin, 'billing', 'invoices');

        expect(record.firingProblem).toStrictEqual({ reason: 'no_runner',
            lastRunnerSeenAt: new Date(Number(lastMs) - 180_000) });
        expect(record.overdueMs).toBeGreaterThanOrEqual(120_000);
        expect(record.lastJob).toBeNull();
        await expect(query(`SELECT id FROM ${p}jobs`)).resolves.toStrictEqual([]);

        // A runner again: the time passed with no runner, and catchUp 'latest' adds it, late
        runnerOf(admin).mount([defineDatabaseScheduleFiring({ lane })]);
        await runnerOf(admin).start();
        await waitFor(() => events.some(event => event.type === 'schedule_fired'));
        expect(events.find(event => event.type === 'schedule_fired')).toMatchObject({ late: true,
            scheduledAt: new Date(passed) });
        await expect(recordOf(admin, 'billing', 'invoices')).resolves.toMatchObject({ firingProblem: null,
            lastJob: { scheduledAt: new Date(passed), late: true } });
    });
});

/**
 * @param {string} p
 * @returns {Promise<{ sqlane: Sqlane, events: SqlaneEvent[] }>} Another instance on the tables of `p`.
 */
async function freshSqlaneOn(p) {
    /** @type {SqlaneEvent[]} */
    const events = [];
    const sqlane = createSqlane(/** @type {any} */ ({ adapter: testAdapter.adapter, tablePrefix: p,
        pollInterval: '100ms', onEvent: (/** @type {SqlaneEvent} */ event) => events.push(event) }));

    instances.push(sqlane);

    return { sqlane, events };
}

/**
 * @param {string} column
 * @returns {string} The column 3 minutes earlier, in SQL.
 */
function threeMinutesBefore(column) {
    return isPostgres ? `${column} - interval '3 minutes'` : `${column} - INTERVAL 3 MINUTE`;
}

describe('an admin list', () => {
    test('lane, tenant label, paused and failures, 50 a page, by next time; get: the record or null', async () => {
        const { sqlane, p } = await freshSqlane();
        const lane = testLane('reports');
        const tenants = { a: 't1', b: 't1', c: 't2', d: 't2' };

        await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: Object.entries(tenants)
            .map(([key, owner]) => ({ lane, key, timing: { every: '1h' }, payload: {}, labels: { tenant: owner } })) });
        await query(`UPDATE ${p}schedules SET failed_jobs_in_a_row = 2 WHERE ${KEY} IN ('a', 'b', 'c')`);
        await sqlane.schedules.pause({ connection: testAdapter.pool, schedule: { lane, key: 'b' }, reason: 'ops' });

        const filter = { lane: 'reports', labels: { tenant: 't1' }, paused: false, minFailedJobsInARow: 1 };

        await expect(sqlane.schedules.list({ filter, pageSize: 50, orderBy: 'nextScheduledAt' }))
            .resolves.toMatchObject({ schedules: [{ key: 'a', failedJobsInARow: 2, paused: false }], nextCursor: null });
        await expect(sqlane.schedules.list({ filter: { ...filter, paused: true }, pageSize: 50 }))
            .resolves.toMatchObject({ schedules: [{ key: 'b', paused: true }], nextCursor: null });
        await expect(sqlane.schedules.get({ schedule: { lane, key: 'a' } }))
            .resolves.toMatchObject({ lane: 'reports', key: 'a', labels: { tenant: 't1' } });
        await expect(sqlane.schedules.get({ schedule: { lane, key: 'zz' } })).resolves.toBeNull();
    });

    test('runNow twice: two jobs, not lastJob; the scheduled time still gets its job; a paused schedule stays '
        + 'paused', async () => {
        const { sqlane, p } = await freshSqlane();
        const lane = testLane('reports');

        await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: ['a', 'b'].map(key => ({
            lane, key, timing: { every: '1h' }, payload: { key } })) });
        await sqlane.schedules.pause({ connection: testAdapter.pool, schedule: { lane, key: 'b' }, reason: 'ops' });
        runnerOf(sqlane).mount([defineDatabaseScheduleFiring({ lane })]);
        await runnerOf(sqlane).start();

        // A job of a scheduled time first: the schedule's lastJob
        await dueSoon(p, 'reports:a');
        await waitFor(async () => (await recordOf(sqlane, 'reports', 'a')).lastJob !== null);

        const before = await recordOf(sqlane, 'reports', 'a');
        const first = await sqlane.schedules.runNow({ connection: testAdapter.pool, schedule: { lane, key: 'a' } });
        const second = await sqlane.schedules.runNow({ connection: testAdapter.pool, schedule: { lane, key: 'a' } });

        expect(first.id).not.toBe(second.id);

        const added = await sqlane.jobs.list({ filter: { lane, scheduleKey: 'a' } });

        expect(added.jobs.map(job => job.schedule?.addedBy).toSorted())
            .toStrictEqual(['run_now', 'run_now', 'scheduled_time']);
        expect(added.jobs.filter(job => job.schedule?.addedBy === 'run_now').map(job => job.id).toSorted())
            .toStrictEqual([first.id, second.id].toSorted());
        await expect(recordOf(sqlane, 'reports', 'a')).resolves.toMatchObject({ lastJob: before.lastJob,
            lastScheduledAt: before.lastScheduledAt });

        // The next scheduled time: its job, as without the runs now
        await dueSoon(p, 'reports:a');
        await waitFor(async () => (await recordOf(sqlane, 'reports', 'a')).lastJob?.id !== before.lastJob?.id);
        expect((await recordOf(sqlane, 'reports', 'a')).lastJob?.id).toMatch(/^reports:schedule:a:\d{4}-/v);
        await expect(sqlane.jobs.list({ filter: { lane, scheduleKey: 'a' } })).resolves.toMatchObject({
            jobs: { length: 4 } });

        // Paused: a run now adds its job, the schedule stays paused
        const paused = await sqlane.schedules.runNow({ connection: testAdapter.pool, schedule: { lane, key: 'b' } });

        await expect(sqlane.jobs.get({ jobId: paused.id })).resolves.toMatchObject({ schedule: { key: 'b',
            addedBy: 'run_now' } });
        await expect(recordOf(sqlane, 'reports', 'b')).resolves.toMatchObject({ paused: true, lastJob: null,
            nextScheduledAt: null });
    });

    test('paging by lane and key while rows are created and removed: every row there all along once, none twice',
        async () => {
            const { sqlane } = await freshSqlane();
            const lane = testLane('reports');
            const keys = ['b', 'd', 'f', 'h', 'j', 'l'];

            await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: keys.map(key => ({
                lane, key, timing: { every: '1h' }, payload: {} })) });

            const first = await sqlane.schedules.list({ filter: { lane: 'reports' }, pageSize: 2 });

            // Before the cursor, after it, and a row not read yet removed
            await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: ['a', 'g'].map(key => ({
                lane, key, timing: { every: '1h' }, payload: {} })) });
            await sqlane.schedules.remove({ connection: testAdapter.pool, schedule: { lane, key: 'h' } });

            const rest = [];
            let cursor = first.nextCursor;

            while (cursor) {
                // oxlint-disable-next-line no-await-in-loop -- one page after the other
                const page = await sqlane.schedules.list({ filter: { lane: 'reports' }, pageSize: 2, cursor });

                rest.push(...page.schedules.map(({ key }) => key));
                cursor = page.nextCursor;
            }

            expect(first.schedules.map(({ key }) => key)).toStrictEqual(['b', 'd']);
            // After the cursor: g, created meanwhile, shows; h, removed, does not; a, before it, does not
            expect(rest).toStrictEqual(['f', 'g', 'j', 'l']);
        });
});

/**
 * @param {SqlaneEvent[]} events
 * @returns {string[]} The lanes of the fired times, sorted, each once.
 */
function firedLanes(events) {
    return [...new Set(events.filter(event => event.type === 'schedule_fired')
        .map(event => /** @type {any} */ (event).lane))].toSorted();
}

/**
 * Moves the stamps of a lane's coverage and the creation of its schedules 3 minutes back: as 3 minutes later.
 * @param {string} p
 * @param {string} lane
 */
async function threeMinutesLater(p, lane) {
    await query(`UPDATE ${p}schedule_coverage SET covered_since = ${threeMinutesBefore('covered_since')},
        last_fired_at = ${threeMinutesBefore('last_fired_at')} WHERE lane = ?`, [lane]);
    await query(`UPDATE ${p}schedules SET created_at = ${threeMinutesBefore('created_at')} WHERE lane = ?`, [lane]);
}

/**
 * @param {Sqlane} sqlane
 * @param {import('../../src/types.js').LaneDefinition} lane
 * @param {string[]} keys
 */
async function createEvery(sqlane, lane, keys) {
    await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: keys.map(key => ({
        lane, key, timing: { every: '1h' }, payload: { key } })) });
}

describe('who fires what', () => {
    test('api (no runner) writes every lane; mailer, reports and billing (with the firing of build_report) add the '
        + 'jobs of their lanes; a schedule created at run time fires; reports and the firing part gone at night: '
        + 'no_runner with a recent lastRunnerSeenAt, overdueMs growing', async () => {
        const { sqlane: api, p } = await freshSqlane();
        const sendDigest = testLane('send_digest');
        const buildReport = testLane('build_report');
        const syncBilling = testLane('sync_billing');

        await createEvery(api, sendDigest, ['u1']);
        await createEvery(api, buildReport, ['r1']);
        await createEvery(api, syncBilling, ['b1']);

        const mailer = await freshSqlaneOn(p);
        const reports = await freshSqlaneOn(p);
        const billing = await freshSqlaneOn(p);

        runnerOf(mailer.sqlane).mount([handle(sendDigest, () => {})]);
        runnerOf(reports.sqlane).mount([handle(buildReport, () => {})]);
        runnerOf(billing.sqlane).mount([
            handle(syncBilling, () => {}),
            defineDatabaseScheduleFiring({ lane: buildReport }),
        ]);
        await Promise.all([mailer, reports, billing].map(({ sqlane }) => runnerOf(sqlane).start()));

        for (const id of ['send_digest:u1', 'build_report:r1', 'sync_billing:b1']) {
            // oxlint-disable-next-line no-await-in-loop -- one after the other
            await dueSoon(p, id);
        }

        await waitFor(async () => (await query(`SELECT id FROM ${p}jobs`)).length === 3);
        // A runner emits schedule_fired after its commit: the rows may show before the last event
        await waitFor(() => new Set([mailer, reports, billing].flatMap(({ events }) => firedLanes(events))).size === 3);
        expect(firedLanes(mailer.events)).toStrictEqual(['send_digest']);
        expect(firedLanes(billing.events).every(lane => ['build_report', 'sync_billing'].includes(lane))).toBe(true);
        expect(firedLanes(billing.events)).toContain('sync_billing');
        expect(firedLanes(reports.events).every(lane => lane === 'build_report')).toBe(true);
        expect(new Set([...firedLanes(reports.events), ...firedLanes(billing.events)])).toContain('build_report');

        // A schedule created at run time: fired, no restart
        await createEvery(api, buildReport, ['r2']);
        await dueSoon(p, 'build_report:r2');
        await waitFor(async () => (await recordOf(api, 'build_report', 'r2')).lastJob !== null);

        // Night: reports scaled to 0, billing without its firing part; 3 minutes later, r1 two minutes overdue
        await runnerOf(reports.sqlane).close({ deadline: 0 });
        await runnerOf(billing.sqlane).close({ deadline: 0 });

        const [{ seen_ms: seenMs }] = await query(`SELECT ${epochMs('last_fired_at')} AS seen_ms
            FROM ${p}schedule_coverage WHERE lane = 'build_report' AND scope = ''`);

        await threeMinutesLater(p, 'build_report');

        const due = (await dbNow()) - 120_000;

        await query(`UPDATE ${p}schedules SET next_scheduled_at = ?, fire_at = ? WHERE id = 'build_report:r1'`,
            [sqlTime(due), sqlTime(due)]);

        const stuck = await api.schedules.list({ filter: { lane: buildReport, firingProblem: 'no_runner' } });

        expect(stuck.schedules.map(({ key }) => key)).toStrictEqual(['r1', 'r2']);
        expect(stuck.schedules[0].firingProblem).toStrictEqual({ reason: 'no_runner',
            lastRunnerSeenAt: new Date(Number(seenMs) - 180_000) });

        const overdue = /** @type {number} */ (stuck.schedules[0].overdueMs);

        expect(overdue).toBeGreaterThanOrEqual(120_000);
        await sleep(50);
        expect((await recordOf(api, 'build_report', 'r1')).overdueMs).toBeGreaterThan(overdue);
        // The other lanes are fired
        await expect(api.schedules.list({ filter: { firingProblem: 'no_runner' } }))
            .resolves.toMatchObject({ schedules: [{ key: 'r1' }, { key: 'r2' }] });
    }, 30_000);
});

describe('code removes what schedules depend on', () => {
    test('a lane that the new release no longer mounts: its rows block no other lane and stay; no_runner with the '
        + 'last stamp of the old release; old and new releases add each time of a shared lane once', async () => {
        const { sqlane: admin, p } = await freshSqlane();
        const sendDigest = testLane('send_digest');
        const buildReport = testLane('build_report');

        await createEvery(admin, sendDigest, ['u1', 'u2']);
        await createEvery(admin, buildReport, ['r1']);

        // Release 41 and release 42 run side by side; 42 no longer has send_digest
        const old = await freshSqlaneOn(p);
        const next = await freshSqlaneOn(p);

        runnerOf(old.sqlane).mount([handle(sendDigest, () => {}), handle(buildReport, () => {})]);
        runnerOf(next.sqlane).mount([handle(buildReport, () => {})]);
        await runnerOf(old.sqlane).start();
        await runnerOf(next.sqlane).start();

        for (const round of [1, 2]) {
            // oxlint-disable-next-line no-await-in-loop -- one time after the other
            await dueSoon(p, 'build_report:r1');
            // oxlint-disable-next-line no-await-in-loop -- one time after the other
            await waitFor(async () => (await admin.jobs.list({ filter: { lane: buildReport, scheduleKey: 'r1' } })).jobs.length
                === round);
        }

        // Each time once, by one of them
        const firedReports = () => [...old.events, ...next.events].filter(event => event.type === 'schedule_fired')
            .filter(event => /** @type {any} */ (event).lane === 'build_report');

        // A runner emits schedule_fired after its commit: the job may show before the event
        await waitFor(() => firedReports().length >= 2);

        const fired = firedReports();

        expect(fired).toHaveLength(2);
        expect(new Set(fired.map(event => /** @type {any} */ (event).scheduledAt.getTime())).size).toBe(2);

        // Release 41 is gone; 3 minutes later, the rows of send_digest are due and nobody fires them
        await runnerOf(old.sqlane).close({ deadline: 0 });

        const [{ seen_ms: seenMs }] = await query(`SELECT ${epochMs('last_fired_at')} AS seen_ms
            FROM ${p}schedule_coverage WHERE lane = 'send_digest' AND scope = ''`);

        await threeMinutesLater(p, 'send_digest');
        await dueSoon(p, 'send_digest:u1');
        await dueSoon(p, 'build_report:r1');
        await waitFor(async () => (await admin.jobs.list({ filter: { lane: buildReport, scheduleKey: 'r1' } })).jobs.length === 3);
        await sleep(300);
        await expect(query(`SELECT id FROM ${p}schedules WHERE lane = 'send_digest' ORDER BY id`))
            .resolves.toStrictEqual([{ id: 'send_digest:u1' }, { id: 'send_digest:u2' }]);
        await expect(admin.jobs.list({ filter: { lane: sendDigest, scheduleKey: 'u1' } })).resolves.toMatchObject({ jobs: [] });
        await expect(recordOf(admin, 'send_digest', 'u1')).resolves.toMatchObject({
            firingProblem: { reason: 'no_runner', lastRunnerSeenAt: new Date(Number(seenMs) - 180_000) },
        });
    }, 30_000);

    test('moveToLane of 2,000 keeps timing and history; updateMany in chunks rewrites the payloads', async () => {
        const { sqlane, p } = await freshSqlane();
        const sendDigest = testLane('send_digest');
        const sendDailyDigest = testLane('send_daily_digest');
        const keys = Array.from({ length: 2000 }, (_, index) => `u${String(index).padStart(4, '0')}`);

        await createEvery(sqlane, sendDigest, keys.slice(0, 1000));
        await createEvery(sqlane, sendDigest, keys.slice(1000));

        // History of one: a job of a scheduled time, completed
        runnerOf(sqlane).mount([handle(sendDigest, () => {})]);
        await runnerOf(sqlane).start();
        await dueSoon(p, 'send_digest:u0007');
        await waitFor(async () => (await recordOf(sqlane, 'send_digest', 'u0007')).lastJob?.status === 'completed');
        await runnerOf(sqlane).close({ deadline: 0 });

        const before = await recordOf(sqlane, 'send_digest', 'u0007');
        const { sqlane: admin } = await freshSqlaneOn(p);
        const moved = await admin.schedules.moveToLane({ mode: 'batches', from: 'send_digest', to: sendDailyDigest });

        expect(moved).toMatchObject({ movedCount: 2000, conflictingCount: 0 });

        const after = await recordOf(admin, 'send_daily_digest', 'u0007');

        expect(after).toMatchObject({ lane: 'send_daily_digest', key: 'u0007', timing: before.timing,
            nextScheduledAt: before.nextScheduledAt, lastScheduledAt: before.lastScheduledAt,
            lastJob: before.lastJob, failedJobsInARow: 0, createdAt: before.createdAt });
        await expect(admin.schedules.list({ filter: { lane: 'send_digest' } })).resolves.toMatchObject({ schedules: [] });

        // The payloads of the new lane, in chunks of 1000, each in its transaction
        for (const chunk of [keys.slice(0, 1000), keys.slice(1000)]) {
            // oxlint-disable-next-line no-await-in-loop -- one chunk after the other
            const results = await admin.schedules.updateMany({ connection: testAdapter.pool, ifNotFound: 'report',
                schedules: chunk.map(key => ({ lane: sendDailyDigest, key, payload: { key, locale: 'en' } })) });

            expect(results.every(result => result.outcome === 'updated')).toBe(true);
        }

        await expect(admin.schedules.get({ schedule: { lane: sendDailyDigest, key: 'u1999' } })).resolves
            .toMatchObject({ payload: { key: 'u1999', locale: 'en' } });
        await expect(recordOf(admin, 'send_daily_digest', 'u0007')).resolves.toMatchObject({
            lastJob: before.lastJob, nextScheduledAt: before.nextScheduledAt });
    }, 60_000);
});
