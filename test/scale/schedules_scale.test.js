// The scale tests of the schedules stored as data: a million database-defined
// schedules on one table. Not in `pnpm test`: `pnpm test:scale` (SQLANE_SCALE=1), by hand before a release, on each
// database; the results go to docs/contributing/benchmarks.md › Scale. SQLANE_SCALE_SIZE sets the size (default
// 1,000,000; the cohorts are a fifth of it); SQLANE_SCALE_OUT, a file that gets the results as JSON.
//
// - The settings table sync of docs/guides/let_users_schedule_their_own_jobs.md over a million settings rows: memory
//   stays at one page, a few statements per 1000 rows, untouched rows keep their next time, last time and pauses, two
//   syncs at once and a sync racing a user's edit end correct, a second run writes nothing.
// - The chunked import at full size: 52,000 monitors in 52 chunks of upsertMany.
// - list: each filter and order reads about `limit` rows (counted by the database), next to a million rows.
// - A cohort of 200,000 schedules due at one time: every one gets its job (no dropped tail), `late` marked; the jobs
//   run, and their ends reach the rows (the fold) also for rows that a transaction held; with jitter: fired over 10
//   minutes, each job at its due time.
// - no_runner over a lane of a million rows that no runner fires.
import { appendFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import mysql from 'mysql2/promise';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, inject, test } from 'vitest';
import { mysql2Adapter } from '../../src/adapters/mysql2.js';
import { pgAdapter } from '../../src/adapters/pg.js';
import {
    createRunner,
    createSqlane,
    defineHandler,
    defineLane,
    defineSchedule,
    defineDatabaseScheduleFiring,
    FatalJobError,
} from '../../src/index.js';
import { parseTiming, storedTimingOf } from '../../src/schedule_timing.js';
import { registerSchedules } from '../integration/helpers/schedule_time.js';
import { createTestAdapter } from '../integration/helpers/test_adapter.js';
import { connectTestDatabase } from '../support/test_database.js';

/** @typedef {import('../../src/types.js').Sqlane<any>} Sqlane */

const SIZE = Number(process.env.SQLANE_SCALE_SIZE ?? 1_000_000);
const COHORT = Math.floor(SIZE / 5);
const MONITORS = Math.min(52_000, SIZE);
const CHUNK = 1000;
const LIMIT = 100;
const TENANTS = 1000;
const dialect = inject('databaseDialect');
const isPostgres = dialect === 'postgres';
const NOW_SQL = isPostgres ? 'clock_timestamp()' : 'UTC_TIMESTAMP(3)';
const SHARE = isPostgres ? 'FOR SHARE' : 'LOCK IN SHARE MODE';

const digest = defineLane({ name: 'send_digest' });
const report = defineLane({ name: 'build_report' });
const monitor = defineLane({ name: 'check_url' });
const cohort = defineLane({ name: 'cohort' });
const cohortJitter = defineLane({ name: 'cohort_jitter' });

/** @type {import('../support/test_database.js').TestDatabaseConnection} */
let database;
/** @type {import('../integration/helpers/test_adapter.js').TestAdapter} */
let app;
/** @type {Sqlane} */
let sqlane;
/** @type {string} */
let p;
/** @type {Record<string, unknown>} */
const results = { database: inject('databaseName'), size: SIZE, cohort: COHORT };

beforeAll(async () => {
    database = await connectTestDatabase();
    app = createTestAdapter();
    p = database.tablePrefix;
    sqlane = createSqlane({ adapter: app.adapter, tablePrefix: p, cleanup: false });
    await sqlane.schema.migrate();
    await fillSettings();
});

afterAll(async () => {
    await sqlane?.close({ deadline: 0, mode: 'abandon' });
    await app?.close();
    await database?.close();

    if (process.env.SQLANE_SCALE_OUT) {
        await appendFile(process.env.SQLANE_SCALE_OUT, `${JSON.stringify(results)}\n`);
    }

    console.info(JSON.stringify(results, null, 2));
});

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
 * @param {string} sql
 * @param {unknown[]} [params]
 * @returns {Promise<number>} The first column of the first row.
 */
async function count(sql, params) {
    const [row] = await query(sql, params);

    return Number(Object.values(row)[0]);
}

/**
 * @param {string} column
 * @returns {string} Its epoch milliseconds, in SQL.
 */
function epochMs(column) {
    return isPostgres
        ? `(EXTRACT(EPOCH FROM ${column}) * 1000)::bigint`
        : `CAST(UNIX_TIMESTAMP(${column}) * 1000 AS SIGNED)`;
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
 * @template T
 * @param {() => Promise<T>} work
 * @returns {Promise<{ value: T, ms: number }>}
 */
async function timed(work) {
    const start = performance.now();
    const value = await work();

    return { value, ms: Math.round(performance.now() - start) };
}

/**
 * Waits until the check holds, polling each second.
 * @param {() => Promise<boolean>} check
 * @param {number} timeoutMs
 */
async function waitFor(check, timeoutMs) {
    const deadline = Date.now() + timeoutMs;

    while (!(await check())) {
        if (Date.now() > deadline) {
            throw new Error('waitFor: timed out');
        }

        await sleep(1000);
    }
}

/** The settings table of the recipe: a million users, a thousand tenants, four zones. */
async function fillSettings() {
    const zone = `CASE n % 4 WHEN 0 THEN 'UTC' WHEN 1 THEN 'Europe/Berlin' WHEN 2 THEN 'Asia/Kolkata'
        ELSE 'America/New_York' END`;
    const columns = `n, n % ${TENANTS}, n % 60, n % 24, CASE WHEN n % 3 = 0 THEN 62 ELSE 127 END, ${zone},
        n % 500 <> 0`;

    await query(`CREATE TABLE ${p}settings (user_id int PRIMARY KEY, tenant_id int NOT NULL, minute int NOT NULL,
        hour int NOT NULL, weekday_mask int NOT NULL, time_zone varchar(64) NOT NULL, enabled boolean NOT NULL)`);

    if (isPostgres) {
        await query(`INSERT INTO ${p}settings SELECT ${columns} FROM generate_series(1, ${SIZE}) AS n`);

        return;
    }

    await query(`CREATE TABLE ${p}digits (d int NOT NULL)`);
    await query(`INSERT INTO ${p}digits VALUES (0), (1), (2), (3), (4), (5), (6), (7), (8), (9)`);
    await query(`INSERT INTO ${p}settings SELECT ${columns} FROM (
        SELECT a.d + 10 * b.d + 100 * c.d + 1000 * e.d + 10000 * f.d + 100000 * g.d + 1 AS n
          FROM ${p}digits a, ${p}digits b, ${p}digits c, ${p}digits e, ${p}digits f, ${p}digits g) AS numbers
         WHERE n <= ${SIZE}`);
}

/**
 * bit 0 = Sunday … bit 6 = Saturday → a cron day-of-week list.
 * @param {number} mask
 * @returns {string}
 */
const maskToCronDays = mask => [0, 1, 2, 3, 4, 5, 6].filter(day => mask & (1 << day)).join(',') || '*';

/**
 * The recipe's builder: every setting the sync owns.
 * @param {Record<string, any>} row
 * @returns {import('../../src/types.js').ScheduleOptions<any>}
 */
function toDigest(row) {
    return {
        lane: digest,
        key: `user-${row.user_id}`,
        timing: { cron: `${row.minute} ${row.hour} * * ${maskToCronDays(Number(row.weekday_mask))}`,
            timeZone: String(row.time_zone) },
        payload: { userId: Number(row.user_id) },
        labels: { tenant: String(row.tenant_id), kind: 'digest' },
        catchUp: /** @type {const} */ ('latest'),
        overlap: /** @type {const} */ ('allow'),
        jitter: null,
    };
}

/** The transactions run again, of every sync */
const retries = { count: 0 };

/**
 * Runs the work in a transaction of a pool connection, counting its statements.
 * @template T
 * @param {(raw: any, statements: { count: number }) => Promise<T>} work
 * @returns {Promise<T>}
 */
async function inTransaction(work) {
    for (let attempt = 1; ; attempt++) {
        try {
            return await inTransactionOnce(work);
        } catch (error) {
            // As an app does: a deadlock, and on MariaDB 11.8 under REPEATABLE READ a row that another transaction
            // changed after this one's snapshot (ER_CHECKREAD, docs/api.md › Schedules › Limits), run it again
            if (attempt === 5 || !isRetryable(error)) {
                throw error;
            }

            retries.count++;
        }
    }
}

/**
 * @param {unknown} error
 * @returns {boolean} A deadlock, a serialization failure, or ER_CHECKREAD.
 */
function isRetryable(error) {
    const { errno, code } = /** @type {{ errno?: number, code?: string }} */ (error ?? {});

    return errno === 1213 || errno === 1020 || code === '40001' || code === '40P01';
}

/**
 * @template T
 * @param {(tx: any, statements: { count: number }) => Promise<T>} work
 * @returns {Promise<T>}
 */
async function inTransactionOnce(work) {
    const connection = await app.connect();
    const statements = { count: 0 };
    const original = connection.raw.query;

    connection.raw.query = (/** @type {any[]} */ ...args) => {
        statements.count++;

        return original.apply(connection.raw, args);
    };

    try {
        await connection.begin();

        try {
            const value = await work(connection.raw, statements);

            await connection.commit();

            return value;
        } catch (error) {
            await connection.rollback();
            throw error;
        }
    } finally {
        connection.raw.query = original;
        connection.release();
    }
}

/**
 * @typedef {object} SyncStats
 * @property {Record<string, number>} outcomes The outcomes of the upserts, counted.
 * @property {number} removed The disabled digests removed.
 * @property {number} orphansRemoved The digests without a settings row removed.
 * @property {number} chunks The transactions of 1000 settings rows.
 * @property {number} upsertStatements The statements of the upsertMany calls.
 * @property {number} maxHeapMb
 * @property {number} startHeapMb
 * @property {number} ms
 */

/**
 * The settings table sync of docs/guides/let_users_schedule_their_own_jobs.md, on SQL: upsert the enabled rows and
 * remove the disabled ones, 1000 per transaction with the rows locked; then remove the digests whose row is gone.
 * @returns {Promise<SyncStats>}
 */
async function syncDigests() {
    /** @type {SyncStats} */
    const stats = { outcomes: {}, removed: 0, orphansRemoved: 0, chunks: 0, upsertStatements: 0, maxHeapMb: 0,
        startHeapMb: heapMb(), ms: 0 };
    const start = performance.now();
    /** @type {number | null} */
    let afterUserId = 0;

    while (afterUserId !== null) {
        afterUserId = await syncSettingsPage(afterUserId, stats);
        stats.maxHeapMb = Math.max(stats.maxHeapMb, heapMb());
    }

    /** @type {string | null} */
    let cursor = null;

    do {
        cursor = await removeOrphansPage(cursor, stats);
        stats.maxHeapMb = Math.max(stats.maxHeapMb, heapMb());
    } while (cursor);

    stats.ms = Math.round(performance.now() - start);

    return stats;
}

/**
 * Step 1 of the recipe, one page: the settings rows after the id, locked; their digests upserted or removed.
 * @param {number} afterUserId
 * @param {SyncStats} stats
 * @returns {Promise<number | null>} The id of the page's last row; null: no row.
 */
function syncSettingsPage(afterUserId, stats) {
    return inTransaction(async (tx, statements) => {
        const page = await queryOn(tx, `SELECT * FROM ${p}settings WHERE user_id > ? ORDER BY user_id
            LIMIT ${CHUNK} ${SHARE}`, [afterUserId]);
        const enabled = page.filter(row => isTrue(row.enabled));
        const disabled = page.filter(row => !isTrue(row.enabled));

        if (enabled.length) {
            const before = statements.count;
            const written = await sqlane.schedules.upsertMany({ connection: tx, schedules: enabled.map(toDigest) });

            stats.upsertStatements += statements.count - before;

            for (const { outcome } of written) {
                stats.outcomes[outcome] = (stats.outcomes[outcome] ?? 0) + 1;
            }
        }

        if (disabled.length) {
            const { affectedCount } = await sqlane.schedules.remove({ connection: tx, ifNotFound: 'report',
                schedules: disabled.map(row => ({ lane: digest, key: `user-${row.user_id}` })) });

            stats.removed += affectedCount;
        }

        if (page.length === 0) {
            return null;
        }

        stats.chunks++;

        return Number(page.at(-1)?.user_id);
    });
}

/**
 * Step 2 of the recipe, one page: the lane's database-defined digests by key; those without a settings row (checked
 * under a lock) removed.
 * @param {string | null} cursor
 * @param {SyncStats} stats
 * @returns {Promise<string | null>} The next cursor.
 */
async function removeOrphansPage(cursor, stats) {
    const page = await sqlane.schedules.list({ filter: { lane: digest, definedIn: 'database' }, pageSize: CHUNK, cursor });
    const digests = page.schedules.filter(schedule => /^user-\d+$/.test(schedule.key));
    const userIds = digests.map(schedule => Number(schedule.key.slice('user-'.length)));

    if (userIds.length) {
        stats.orphansRemoved += await inTransaction(async (tx) => {
            const alive = new Set((await queryOn(tx, `SELECT user_id FROM ${p}settings
                WHERE user_id IN (${userIds.map(() => '?').join(', ')}) ${SHARE}`, userIds))
                .map(row => `user-${row.user_id}`));
            const orphans = digests.filter(schedule => !alive.has(schedule.key));

            if (orphans.length === 0) {
                return 0;
            }

            return (await sqlane.schedules.remove({ connection: tx, ifNotFound: 'report',
                schedules: orphans.map(schedule => ({ lane: schedule.lane, key: schedule.key })) })).affectedCount;
        });
    }

    return page.nextCursor;
}

/** @returns {number} */
function heapMb() {
    return Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isTrue(value) {
    return value === true || value === 1 || value === '1';
}

/**
 * @param {any} raw A pg client or a mysql2 connection.
 * @param {string} sql With `?` placeholders.
 * @param {unknown[]} params
 * @returns {Promise<Record<string, any>[]>}
 */
async function queryOn(raw, sql, params) {
    if (isPostgres) {
        let index = 0;

        return (await raw.query(sql.replaceAll('?', () => `$${++index}`), params)).rows;
    }

    const [rows] = await raw.query(sql, params);

    return rows;
}

/**
 * The expected stored cron of a settings row.
 * @param {Record<string, any>} row
 * @returns {string | null}
 */
function storedCronOf(row) {
    const { timing } = parseTiming(toDigest(row).timing, 0);

    return timing ? storedTimingOf(timing).cron : null;
}

/**
 * A user edits their settings while `race.editing`: the row locked, the schedule written with it, as the recipe says.
 * @param {{ editing: boolean }} race
 * @param {number[]} edited Gets the ids of the users that edited.
 * @returns {Promise<void>}
 */
async function editWhile(race, edited) {
    const users = Math.max(1, Math.floor(SIZE / 1000) - 1);

    for (let index = 0; race.editing; index++) {
        const userId = 11 + 1000 * (index % users);

        await editOne(userId);
        edited.push(userId);
        await sleep(20);
    }
}

/**
 * @param {number} userId
 * @returns {Promise<void>}
 */
function editOne(userId) {
    return inTransaction(async (tx) => {
        const [row] = await queryOn(tx, `SELECT * FROM ${p}settings WHERE user_id = ? FOR UPDATE`, [userId]);

        row.minute = (Number(row.minute) + 7) % 60;
        await queryOn(tx, `UPDATE ${p}settings SET minute = ? WHERE user_id = ?`, [row.minute, userId]);
        await sqlane.schedules.upsert({ connection: tx, schedule: toDigest(row) });
    });
}

/**
 * @returns {Promise<number>} The digests whose key is not a settings row, or whose row is disabled.
 */
function orphanCount() {
    const key = isPostgres ? '"key"' : '`key`';
    const userKey = isPostgres ? `'user-' || s.user_id` : `CONCAT('user-', s.user_id)`;
    // The digests less those of an enabled settings row, each found by the unique index on (lane, key): a NOT EXISTS
    // on 'user-' || user_id has no index, and MariaDB 11.8 ran it for hours at 1M rows
    const digests = `SELECT COUNT(*) FROM ${p}schedules d WHERE d.lane = 'send_digest' AND d.defined_in = 'database'
        AND d.${key} LIKE 'user-%'`;
    const matched = `SELECT COUNT(*) FROM ${p}settings s JOIN ${p}schedules d ON d.lane = 'send_digest'
        AND d.${key} = ${userKey} WHERE s.enabled AND d.defined_in = 'database'`;

    return count(`SELECT (${digests}) - (${matched})`);
}

/**
 * @param {string[]} keys
 * @returns {Promise<Record<string, unknown>[]>} A sample of rows as stored: the fields that a sync must not touch.
 */
function storedState(keys) {
    const key = isPostgres ? '"key"' : '`key`';

    return query(`SELECT ${key} AS k, ${epochMs('next_scheduled_at')} AS next_ms, ${epochMs('last_slot_at')} AS last_ms,
        ${epochMs('updated_at')} AS updated_ms, paused_at IS NOT NULL AS paused, timing_cron
        FROM ${p}schedules WHERE lane = 'send_digest' AND ${key} IN (${keys.map(() => '?').join(', ')})
        ORDER BY ${key}`, keys);
}

describe(`schedules at scale: ${SIZE} rows`, () => {
    // Rows that no step changes: not changed (% 100 = 7), disabled (% 500 = 0, % 1000 = 5), deleted (% 1000 = 3) or
    // edited (% 1000 = 11)
    const untouched = Array.from({ length: 1000 }, (_, index) => Math.floor(index * SIZE / 1000) + 1)
        .filter(id => id % 100 !== 7 && id % 500 !== 0 && ![3, 5, 11].includes(id % 1000))
        .map(id => `user-${id}`);
    const paused = untouched.slice(0, 40);
    /** @type {number[]} */
    const edited = [];

    test('re-sync: the first sync creates a digest per enabled row, a page in memory', async () => {
        const stats = await syncDigests();
        const enabled = await count(`SELECT COUNT(*) FROM ${p}settings WHERE enabled`);

        results.syncCreate = stats;
        expect(stats.outcomes).toStrictEqual({ created: enabled });
        await expect(count(`SELECT COUNT(*) FROM ${p}schedules WHERE lane = 'send_digest'`)).resolves.toBe(enabled);
        // One page in memory: the heap does not grow with the table
        expect(stats.maxHeapMb - stats.startHeapMb).toBeLessThan(300);
    });

    test('re-sync: a sync updates the changed rows and removes the gone ones; the rest keeps next, last and pauses; two '
        + 'syncs at once and an edit racing them end correct', async () => {
        await sqlane.schedules.pause({ connection: app.pool, schedules: paused.map(key => ({ lane: digest, key })),
            reason: 'holiday' });
        // A handled time on the sample, as a runner leaves it
        await query(`UPDATE ${p}schedules SET last_slot_at = created_at WHERE lane = 'send_digest'
            AND ${isPostgres ? '"key"' : '`key`'} IN (${untouched.map(() => '?').join(', ')})`, untouched);
        // Schedules that the sync must never touch: another lane, a key the sync does not write, a code-defined one
        await sqlane.schedules.create({ connection: app.pool, schedule: { lane: report, key: 'report-1',
            timing: { cron: '0 6 * * *' }, payload: {} } });
        await sqlane.schedules.create({ connection: app.pool, schedule: { lane: digest, key: 'manual-1',
            timing: { cron: '0 6 * * *' }, payload: { userId: 0 } } });
        await registerSchedules(sqlane, [defineSchedule({ lane: digest, key: 'code-1', timing: { every: '1h' }, payload: {} })]);

        const before = await storedState(untouched);
        const changed = await count(`SELECT COUNT(*) FROM ${p}settings WHERE user_id % 100 = 7 AND enabled`);

        await query(`UPDATE ${p}settings SET hour = (hour + 1) % 24 WHERE user_id % 100 = 7`);
        await query(`DELETE FROM ${p}settings WHERE user_id % 1000 = 3`);
        await query(`UPDATE ${p}settings SET enabled = false WHERE user_id % 1000 = 5`);

        // A user edits their settings while both syncs run: the row locked, the schedule written with it
        const race = { editing: true };
        const edits = editWhile(race, edited);
        const [first, second] = await Promise.all([syncDigests(), syncDigests()]);

        race.editing = false;
        await edits;
        results.syncTwoAtOnce = { first, second, edits: edited.length, transactionsRunAgain: retries.count };

        // Each changed row updated once: by one sync, or by an edit
        expect((first.outcomes.updated ?? 0) + (second.outcomes.updated ?? 0)).toBeGreaterThanOrEqual(changed);
        expect(first.outcomes.created ?? 0).toBe(0);
        expect(second.outcomes.created ?? 0).toBe(0);
        await expect(orphanCount()).resolves.toBe(0);
        await expect(count(`SELECT COUNT(*) FROM ${p}schedules WHERE lane = 'send_digest' AND defined_in = 'database'
            AND ${isPostgres ? '"key"' : '`key`'} LIKE 'user-%'`)).resolves
            .toBe(await count(`SELECT COUNT(*) FROM ${p}settings WHERE enabled`));

        // The untouched rows: next time, last time, pauses and updated_at as they were
        await expect(storedState(untouched)).resolves.toStrictEqual(before);
        expect((await storedState(paused)).every(row => isTrue(row.paused))).toBe(true);
        // The schedules of others
        for (const [lane, key] of [[report, 'report-1'], [digest, 'manual-1'], [digest, 'code-1']]) {
            await expect(sqlane.schedules.get({ schedule: { lane, key: String(key) } })).resolves.not.toBeNull();
        }

        // The changed rows (a sample) and the edited rows match their settings
        const checked = [
            ...(await query(`SELECT * FROM ${p}settings WHERE user_id % 1100 = 7 AND enabled`)),
            ...(await query(`SELECT * FROM ${p}settings WHERE user_id IN (${[...new Set(edited), 0].join(', ')})`)),
        ];

        expect(checked.length).toBeGreaterThan(0);

        for (const row of checked) {
            const stored = await sqlane.schedules.get({ schedule: { lane: digest, key: `user-${row.user_id}` } });

            expect(stored?.timing.cron).toBe(storedCronOf(row));
        }
    });

    test('re-sync: a sync of unchanged rows writes nothing', async () => {
        const updatedBefore = await count(`SELECT MAX(${epochMs('updated_at')}) FROM ${p}schedules`);
        const stats = await syncDigests();

        results.syncUnchanged = stats;
        expect(stats.outcomes).toStrictEqual({ unchanged: await count(`SELECT COUNT(*) FROM ${p}settings
            WHERE enabled`) });
        expect(stats.removed + stats.orphansRemoved).toBe(0);
        await expect(count(`SELECT MAX(${epochMs('updated_at')}) FROM ${p}schedules`)).resolves.toBe(updatedBefore);
    });

    test('chunked import: 52,000 monitors in chunks of 1000, then all unchanged', async () => {
        const items = Array.from({ length: MONITORS }, (_, index) => ({ lane: monitor, key: `monitor-${index}`,
            timing: { every: '1m' }, payload: { url: `https://example.com/${index}` }, jitter: '30s' }));
        /**
         * @returns {Promise<Record<string, number>>}
         */
        const upsertAll = async () => {
            /** @type {Record<string, number>} */
            const outcomes = {};

            for (let start = 0; start < items.length; start += CHUNK) {
                const written = await sqlane.schedules.upsertMany({ connection: app.pool,
                    schedules: items.slice(start, start + CHUNK) });

                for (const { outcome } of written) {
                    outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
                }
            }

            return outcomes;
        };
        const created = await timed(upsertAll);
        const unchanged = await timed(upsertAll);

        results.monitors = { count: MONITORS, createMs: created.ms, unchangedMs: unchanged.ms };
        expect(created.value).toStrictEqual({ created: MONITORS });
        expect(unchanged.value).toStrictEqual({ unchanged: MONITORS });
    });

    test('a cohort due at one time: each schedule gets its job, none dropped; the jobs end and reach the rows',
        async () => {
            const keys = Array.from({ length: COHORT }, (_, index) => `c-${index}`);

            for (let start = 0; start < COHORT; start += CHUNK) {
                await sqlane.schedules.createMany({ connection: app.pool, schedules: keys.slice(start, start + CHUNK)
                    .map(key => ({ lane: cohort, key, timing: { cron: '0 8 * * *' }, payload: { key } })) });
            }

            // One time for all: the next minute at least 30 s away, by the database clock
            const nowMs = await count(`SELECT ${epochMs(NOW_SQL)}`);
            const timeMs = Math.ceil((nowMs + 30_000) / 60_000) * 60_000;
            const at = new Date(timeMs);

            await query(`UPDATE ${p}schedules SET timing_cron = ?, next_scheduled_at = ?, fire_at = ?
                WHERE lane = 'cohort'`, [`${at.getUTCMinutes()} ${at.getUTCHours()} * * *`, sqlTime(timeMs),
                sqlTime(timeMs)]);

            /** @type {Date[]} */
            const fired = [];
            let late = 0;
            const firing = createSqlane({ adapter: app.adapter, tablePrefix: p, cleanup: false,
                onEvent: (event) => {
                    if (event.type === 'schedule_fired' && event.lane === 'cohort') {
                        fired.push(new Date());
                        late += event.late ? 1 : 0;
                    }
                } });
            const firingRunner = createRunner({ sqlane: firing });

            firingRunner.mount([defineDatabaseScheduleFiring({ lane: cohort })]);
            await firingRunner.start();

            try {
                await waitFor(async () => (await count(`SELECT COUNT(*) FROM ${p}schedules WHERE lane = 'cohort'
                    AND last_slot_at = ?`, [sqlTime(timeMs)])) === COHORT, 60 * 60_000);
            } finally {
                await firing.close({ deadline: '10s' });
            }

            const jobs = await count(`SELECT COUNT(*) FROM ${p}jobs WHERE lane = 'cohort'`);
            let lastMs = 0;

            for (const time of fired) {
                lastMs = Math.max(lastMs, time.getTime());
            }

            results.cohortFire = {
                schedules: COHORT,
                jobs,
                late,
                lateInRows: await count(`SELECT COUNT(*) FROM ${p}schedules WHERE lane = 'cohort' AND last_job_late`),
                secondsAfterTime: Math.round((lastMs - timeMs) / 1000),
                jobsPerSecond: Math.round(COHORT / Math.max(1, (lastMs - timeMs) / 1000)),
            };
            // No dropped tail: one job per schedule, for the time
            expect(jobs).toBe(COHORT);
            expect(fired).toHaveLength(COHORT);
            await expect(count(`SELECT COUNT(*) FROM ${p}schedules WHERE lane = 'cohort' AND last_job_scheduled_at = ?`,
                [sqlTime(timeMs)])).resolves.toBe(COHORT);

            // The jobs run: one in ten fails for good. A transaction holds 100 rows while their jobs end.
            const held = await app.connect();

            await held.begin();
            await queryOn(held.raw, `SELECT id FROM ${p}schedules WHERE lane = 'cohort' AND ${
                isPostgres ? '"key"' : '`key`'} IN (${keys.slice(0, 100).map(() => '?').join(', ')}) FOR UPDATE`,
            keys.slice(0, 100));

            // The ends of the jobs, as the worker reports them: the run's own rate
            const ends = { count: 0, lastMs: 0 };
            const worker = createSqlane({ adapter: app.adapter, tablePrefix: p, cleanup: false,
                onEvent: (event) => {
                    if ((event.type === 'completed' || event.type === 'failed') && event.lane === 'cohort') {
                        ends.count++;
                        ends.lastMs = performance.now();
                    }
                } });
            const workerRunner = createRunner({ sqlane: worker, localMaxConcurrency: 50 });

            workerRunner.mount([defineHandler({
                lane: cohort,
                handler: ({ payload }) => {
                    if (Number(String(/** @type {any} */ (payload).key).slice(2)) % 10 === 0) {
                        throw new FatalJobError('fails');
                    }
                },
            })]);

            const runStart = performance.now();
            const run = await timed(async () => {
                await workerRunner.start();
                await waitFor(async () => (await count(`SELECT COUNT(*) FROM ${p}schedule_unfinished_jobs
                    WHERE lane = 'cohort'`)) === 0, 60 * 60_000);
            });
            const endedBeforeRelease = await count(`SELECT COUNT(*) FROM ${p}schedules WHERE lane = 'cohort'
                AND last_job_status IS NOT NULL`);

            await held.commit();
            held.release();

            const fold = await timed(() => waitFor(async () => (await count(`SELECT COUNT(*) FROM ${p}schedules
                WHERE lane = 'cohort' AND last_job_status IS NOT NULL`)) === COHORT, 120_000));

            await worker.close({ deadline: '10s' });
            results.cohortRun = {
                runMs: run.ms,
                jobsEnded: ends.count,
                jobsPerSecond: Math.round(ends.count / ((ends.lastMs - runStart) / 1000)),
                endedBeforeRelease,
                foldAfterReleaseMs: fold.ms,
            };
            expect(endedBeforeRelease).toBe(COHORT - 100);
            await expect(count(`SELECT COUNT(*) FROM ${p}schedules WHERE lane = 'cohort'
                AND failed_jobs_in_a_row = 1 AND last_job_status = 'failed'`)).resolves.toBe(COHORT / 10);
            await expect(count(`SELECT COUNT(*) FROM ${p}schedules WHERE lane = 'cohort'
                AND failed_jobs_in_a_row = 0 AND last_job_status = 'completed'`)).resolves.toBe(COHORT - COHORT / 10);
            await expect(count(`SELECT COUNT(*) FROM ${p}schedule_job_ends`)).resolves.toBe(0);
        });

    test('a cohort with jitter: 10m fires evenly over 10 minutes, each job at its due time', async () => {
        for (let start = 0; start < COHORT; start += CHUNK) {
            await sqlane.schedules.createMany({ connection: app.pool, schedules: Array.from({ length: CHUNK },
                (_, index) => ({ lane: cohortJitter, key: `j-${start + index}`, timing: { cron: '0 8 * * *' },
                    payload: {}, jitter: '10m' })) });
        }

        // One time for all, as the cohort above; each due at the time plus its stored offset
        const nowMs = await count(`SELECT ${epochMs(NOW_SQL)}`);
        const timeMs = Math.ceil((nowMs + 30_000) / 60_000) * 60_000;
        const at = new Date(timeMs);

        await query(`UPDATE ${p}schedules SET timing_cron = ?, next_scheduled_at = ?, fire_at = ${isPostgres
            ? '?::timestamptz + jitter_offset_ms * interval \'1 millisecond\''
            : 'TIMESTAMPADD(MICROSECOND, jitter_offset_ms * 1000, ?)'} WHERE lane = 'cohort_jitter'`, [
            `${at.getUTCMinutes()} ${at.getUTCHours()} * * *`, sqlTime(timeMs), sqlTime(timeMs)]);

        /** @type {Map<string, number>} */
        const offsets = new Map();

        for (const row of await query(`SELECT ${isPostgres ? '"key"' : '`key`'} AS k, jitter_offset_ms AS o
            FROM ${p}schedules WHERE lane = 'cohort_jitter'`)) {
            offsets.set(String(row.k), Number(row.o));
        }

        /** @type {number[]} */
        const lags = [];
        /** @type {number[]} */
        const perMinute = Array.from({ length: 11 }, () => 0);
        let late = 0;
        const firing = createSqlane({ adapter: app.adapter, tablePrefix: p, cleanup: false,
            onEvent: (event) => {
                if (event.type === 'schedule_fired' && event.lane === 'cohort_jitter') {
                    const firedMs = Date.now();

                    lags.push(firedMs - (timeMs + /** @type {number} */ (offsets.get(event.scheduleKey))));
                    perMinute[Math.min(10, Math.max(0, Math.floor((firedMs - timeMs) / 60_000)))]++;
                    late += event.late ? 1 : 0;
                }
            } });
        const firingRunner = createRunner({ sqlane: firing });

        firingRunner.mount([defineDatabaseScheduleFiring({ lane: cohortJitter })]);
        await firingRunner.start();

        try {
            await waitFor(async () => (await count(`SELECT COUNT(*) FROM ${p}schedules WHERE lane = 'cohort_jitter'
                AND last_slot_at = ?`, [sqlTime(timeMs)])) === COHORT, 30 * 60_000);
        } finally {
            await firing.close({ deadline: '10s' });
        }

        const sorted = lags.toSorted((a, b) => a - b);

        const jobs = await count(`SELECT COUNT(*) FROM ${p}jobs WHERE lane = 'cohort_jitter'`);

        results.cohortJitter = {
            jobs,
            late,
            perMinute,
            lagMs: { p50: sorted[Math.floor(sorted.length / 2)], p99: sorted[Math.floor(sorted.length * 0.99)],
                max: sorted.at(-1) },
        };
        // Every schedule its job, none late; about a tenth in each of the 10 minutes
        expect(jobs).toBe(COHORT);
        expect(lags).toHaveLength(COHORT);
        expect(late).toBe(0);
        expect(Math.min(...perMinute.slice(0, 10))).toBeGreaterThan(COHORT / 10 * 0.9);
        expect(Math.max(...perMinute.slice(0, 10))).toBeLessThan(COHORT / 10 * 1.1);
    });

    test('list: each filter and order reads about limit rows', async () => {
        // Past the first 2 minutes of each schedule: the lanes that no runner fires (the digests, the monitors, the
        // jitter cohort) show no_runner. (A lane of schedules all in their first 2 minutes, with no runner: a page of
        // no_runner reads every row of it, docs/contributing/benchmarks.md › Scale.)
        const threeMinutes = isPostgres ? `interval '3 minutes'` : 'INTERVAL 3 MINUTE';

        await query(`UPDATE ${p}schedules SET created_at = created_at - ${threeMinutes}`);

        // The statistics of PostgreSQL: no autovacuum in the reads (it vacuums now), and the other sessions flush
        // theirs within 10 s of their last statement
        if (isPostgres) {
            for (const table of ['schedules', 'schedule_labels', 'schedule_coverage', 'jobs']) {
                await query(`VACUUM ANALYZE ${p}${table}`);
                await query(`ALTER TABLE ${p}${table} SET (autovacuum_enabled = false)`);
            }
        }

        await sleep(11_000);

        const reader = createReader();
        const { sqlane: readerSqlane } = reader;

        // The first call checks the schema: not part of a read
        await readerSqlane.schedules.list({ pageSize: 1 });
        /** @type {[string, import('../../src/types.js').ScheduleListParams][]} */
        const cases = [
            ['no filter', {}],
            ['lane', { filter: { lane: digest } }],
            ['labels', { filter: { labels: { tenant: '7' } } }],
            ['lane + labels', { filter: { lane: digest, labels: { tenant: '7' } } }],
            ['definedIn code', { filter: { definedIn: 'code' } }],
            ['lane + definedIn database', { filter: { lane: digest, definedIn: 'database' } }],
            ['paused', { filter: { paused: true } }],
            ['lane + not paused', { filter: { lane: digest, paused: false } }],
            ['minFailedJobsInARow 1', { filter: { minFailedJobsInARow: 1 } }],
            ['lane + minFailedJobsInARow 1', { filter: { lane: cohort, minFailedJobsInARow: 1 } }],
            ['minOverdue 1s', { filter: { minOverdue: '1s' } }],
            ['firingProblem no_runner', { filter: { firingProblem: 'no_runner' } }],
            ['lane + firingProblem no_runner', { filter: { lane: digest, firingProblem: 'no_runner' } }],
            ['firingProblem job_not_added', { filter: { firingProblem: 'job_not_added' } }],
            ['orderBy nextScheduledAt', { orderBy: 'nextScheduledAt' }],
            ['lane + orderBy nextScheduledAt', { filter: { lane: digest }, orderBy: 'nextScheduledAt' }],
            ['paused + orderBy nextScheduledAt', { filter: { paused: true }, orderBy: 'nextScheduledAt' }],
        ];
        /** @type {Record<string, unknown>[]} */
        const reads = [];

        try {
            for (const [name, options] of cases) {
                const first = await reader.measure(() => readerSqlane.schedules.list({ ...options, pageSize: LIMIT }));
                const cursor = first.value.nextCursor;
                const second = cursor && (await reader.measure(() => readerSqlane.schedules.list({ ...options,
                    pageSize: LIMIT, cursor })));

                reads.push({ name, firstPage: { schedules: first.value.schedules.length, rowsRead: first.rows,
                    ms: first.ms }, secondPage: second && { schedules: second.value.schedules.length,
                    rowsRead: second.rows, ms: second.ms } });
            }
        } finally {
            await reader.close();
        }

        results.list = reads;

        // The filters whose matching rows are read and sorted (docs/api.md › list): bounded by the rows that their
        // index gives, counted after the reads (more are overdue by then)
        const byMatches = new Map([
            ['minFailedJobsInARow 1', await count(`SELECT COUNT(*) FROM ${p}schedules WHERE failed_jobs_in_a_row >= 1`)],
            ['lane + minFailedJobsInARow 1', await count(`SELECT COUNT(*) FROM ${p}schedules
                WHERE failed_jobs_in_a_row >= 1`)],
            ['minOverdue 1s', await count(`SELECT COUNT(*) FROM ${p}schedules WHERE next_scheduled_at <= ${NOW_SQL}`)],
        ]);

        results.listMatches = Object.fromEntries(byMatches);

        // Never a scan of the table; about limit rows, whatever the filter
        const over = reads.filter((read) => {
            const { firstPage, secondPage } = /** @type {any} */ (read);
            // A match counts in each index that the plan reads (PostgreSQL), and in the sort: 3 per match. Below a
            // million rows, PostgreSQL can prefer a plan that reads a few thousand (no_runner at 20,000: 4300)
            const small = SIZE < 1_000_000 ? SIZE / 4 : 0;
            const bound = (3 * (byMatches.get(String(read.name)) ?? 0)) + (20 * LIMIT) + 2000 + small;

            return firstPage.rowsRead >= bound || (secondPage?.rowsRead ?? 0) >= bound;
        });

        expect(over).toStrictEqual([]);

        const noRunner = reads.find(read => read.name === 'firingProblem no_runner');

        expect(/** @type {any} */ (noRunner).firstPage.schedules).toBe(LIMIT);
    });
});

/**
 * @typedef {object} Reader
 * @property {Sqlane} sqlane On one connection of its own.
 * @property {<T>(work: () => Promise<T>) => Promise<{ value: T, ms: number, rows: number }>} measure The rows that
 *     the work reads on that connection.
 * @property {() => Promise<void>} close
 */

/**
 * @returns {Reader} A sqlane instance on one connection of its own, and the count of rows that a call reads on it:
 *     the handler reads of the session (MySQL, MariaDB), the tuples read of the prefix's tables and indexes
 *     (PostgreSQL).
 */
function createReader() {
    const url = inject('databaseUrl');

    if (isPostgres) {
        const pool = new Pool({ connectionString: url, max: 1 });
        const readerSqlane = createSqlane({ adapter: pgAdapter(pool, { dialect: 'postgres' }), tablePrefix: p,
            cleanup: false });
        const rowsRead = async () => {
            await pool.query('SELECT pg_stat_force_next_flush()');
            await pool.query('SELECT 1');

            const { rows: [row] } = await pool.query(`SELECT
                (SELECT COALESCE(SUM(seq_tup_read), 0) FROM pg_stat_user_tables WHERE starts_with(relname, $1))
              + (SELECT COALESCE(SUM(idx_tup_read), 0) FROM pg_stat_user_indexes WHERE starts_with(relname, $1))
                AS n`, [p]);

            return Number(row.n);
        };

        // A late flush of another session's counters adds to one measure: the lower of two runs of the same read
        const once = async (/** @type {() => Promise<any>} */ work) => {
            const before = await rowsRead();
            const { value, ms } = await timed(work);

            return { value, ms, rows: (await rowsRead()) - before };
        };

        return {
            sqlane: readerSqlane,
            measure: async (work) => {
                const first = await once(work);
                const second = await once(work);

                return { ...first, rows: Math.min(first.rows, second.rows) };
            },
            close: async () => {
                await readerSqlane.close();
                await pool.end();
            },
        };
    }

    const pool = mysql.createPool({ uri: url, connectionLimit: 1 });
    const readerSqlane = createSqlane({ adapter: mysql2Adapter(pool, { dialect: /** @type {'mysql'} */ (dialect) }),
        tablePrefix: p, cleanup: false });
    const handlerReads = async () => {
        const [rows] = await pool.query(`SHOW SESSION STATUS LIKE 'Handler_read%'`);

        let sum = 0;

        for (const row of /** @type {any[]} */ (rows)) {
            sum += row.Variable_name === 'Handler_read_rnd_deleted' ? 0 : Number(row.Value);
        }

        return sum;
    };

    return {
        sqlane: readerSqlane,
        measure: async (work) => {
            const idle = -(await handlerReads()) + (await handlerReads());
            const before = await handlerReads();
            const { value, ms } = await timed(work);

            return { value, ms, rows: (await handlerReads()) - before - idle };
        },
        close: async () => {
            await readerSqlane.close();
            await pool.end();
        },
    };
}
