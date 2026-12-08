// The labels of schedules, and the writes that select schedules: pause, resume, remove (by `schedule`, `schedules` or
// `matching`), moveToLane and runNow. The scenarios are in schedule_scenarios.test.js.
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, inject, test, vi } from 'vitest';
import {
    createSqlane,
    defineLane,
    InvalidParamsError,
    ScheduleNotFoundError,
} from '../../src/index.js';
import { parseScheduleJobId } from '../../src/schedule_ids.js';
import { ulidTimeOf } from '../../src/ulid.js';
import { registerSchedules } from './helpers/schedule_time.js';
import { readScope } from '../../src/store/schedule_bulk.js';
import { listSchedules } from '../../src/store/schedule_reads.js';
import { recordingAdapter, rowsReadBy } from './helpers/statements.js';
import { createTestAdapter } from './helpers/test_adapter.js';
import { connectTestDatabase } from '../support/test_database.js';
import { handle, runnerOf, schedule, testLane } from '../support/runners.js';

/** @typedef {import('../../src/types.js').Sqlane<any>} Sqlane */

const isPostgres = inject('databaseDialect') === 'postgres';
const report = testLane('report');
const digest = testLane('digest');
const HOUR_MS = 3_600_000;
const HOUR_LATER_SQL = isPostgres ? 'now() + interval \'1 hour\'' : 'UTC_TIMESTAMP(3) + INTERVAL 1 HOUR';
const NOW_SQL = isPostgres ? 'now()' : 'UTC_TIMESTAMP(3)';
const PAYLOAD_TEXT = isPostgres ? 'pl.payload::text' : 'CAST(pl.payload AS CHAR)';
const KEY = isPostgres ? 'key' : '`key`';
const ANALYZE = isPostgres ? 'ANALYZE' : 'ANALYZE TABLE';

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
 * @param {Record<string, unknown>} [options]
 * @returns {Promise<{ sqlane: Sqlane, p: string }>}
 */
async function freshSqlane(options = {}) {
    prefixCount++;

    const p = `${database.tablePrefix}${prefixCount}_`;
    const sqlane = createSqlane(/** @type {any} */ ({
        adapter: testAdapter.adapter,
        tablePrefix: p,
        pollInterval: '100ms',
        ...options,
    }));

    instances.push(sqlane);
    await sqlane.schema.migrate();

    return { sqlane, p };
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
 * @param {string} column
 * @returns {string}
 */
function epochMs(column) {
    return isPostgres
        ? `floor(EXTRACT(EPOCH FROM ${column}) * 1000)::bigint`
        : `TIMESTAMPDIFF(MICROSECOND, '1970-01-01', ${column}) DIV 1000`;
}

/** @returns {Promise<number>} */
async function dbNow() {
    const [row] = await query(`SELECT ${epochMs(isPostgres ? 'clock_timestamp()' : 'UTC_TIMESTAMP(3)')} AS ms`);

    return Number(row.ms);
}

/**
 * @param {string} key
 * @param {Record<string, unknown>} [fields]
 * @returns {any}
 */
function item(key, fields = {}) {
    return { lane: report, key, timing: { cron: '0 * * * *', timeZone: 'UTC' }, payload: { key }, ...fields };
}

/**
 * @param {string} p
 * @returns {Promise<string[]>} The label rows, `<lane>:<key> <name>=<value>`, in primary key order.
 */
async function labelRows(p) {
    const rows = await query(`SELECT lane, schedule_key, name, value FROM ${p}schedule_labels
        ORDER BY lane, schedule_key, name`);

    return rows.map(row => `${row.lane}:${row.schedule_key} ${row.name}=${row.value}`);
}

/**
 * @param {string} p
 * @returns {Promise<Record<string, { paused: boolean, next: number | null, fire: number | null }>>} By id.
 */
async function stateOf(p) {
    const rows = await query(`SELECT id, paused_at IS NOT NULL AS paused, ${epochMs('next_scheduled_at')} AS next_ms,
        ${epochMs('fire_at')} AS fire_ms FROM ${p}schedules ORDER BY id`);

    return Object.fromEntries(rows.map(row => [String(row.id), {
        paused: Boolean(Number(row.paused)),
        next: row.next_ms === null ? null : Number(row.next_ms),
        fire: row.fire_ms === null ? null : Number(row.fire_ms),
    }]));
}

/**
 * @param {Sqlane} sqlane
 * @param {string} key
 * @param {string} [lane]
 * @returns {Promise<import('../../src/types.js').ScheduleRecord | null>}
 */
const get = (sqlane, key, lane = 'report') => sqlane.schedules.get({ schedule: { lane, key } });

/**
 * @param {Sqlane} sqlane
 * @param {Record<string, unknown>} filter
 * @returns {Promise<string[]>} `<lane>:<key>` of every page.
 */
async function listed(sqlane, filter) {
    /** @type {string[]} */
    const found = [];
    /** @type {string | null} */
    let cursor = null;

    do {
        /** @type {import('../../src/types.js').SchedulePage} */
        // oxlint-disable-next-line no-await-in-loop -- page after page
        const page = await sqlane.schedules.list({ filter, cursor, pageSize: 2 });

        found.push(...page.schedules.map(({ lane, key }) => `${lane}:${key}`));
        cursor = page.nextCursor;
    } while (cursor);

    return found;
}

/**
 * The test adapter, whose queue transaction number `failAt` (counted in `count`) rejects.
 * @param {number} failAt
 * @returns {{ adapter: any, count: number }}
 */
function failingAdapter(failAt) {
    const base = testAdapter.adapter;
    const failing = {
        count: 0,
        adapter: { ...base, queueTransaction: (/** @type {any} */ func) => {
            failing.count++;

            return failing.count === failAt ? Promise.reject(new Error('forced')) : base.queueTransaction(func);
        } },
    };

    return failing;
}

describe('labels', () => {
    test('stored with the row and in the label rows; upsert replaces them, an omitted one keeps them', async () => {
        const { sqlane, p } = await freshSqlane();

        await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: [
            item('a', { labels: { tenant: '812', tier: 'gold' } }),
            item('b', { labels: { tenant: '9' } }),
            item('c'),
        ] });
        await expect(get(sqlane, 'a')).resolves.toMatchObject({ labels: { tenant: '812', tier: 'gold' } });
        await expect(get(sqlane, 'c')).resolves.toMatchObject({ labels: {} });
        await expect(labelRows(p)).resolves.toStrictEqual(['report:a tenant=812', 'report:a tier=gold',
            'report:b tenant=9']);

        // Restated in another order: unchanged; omitted: kept; replaced whole
        await expect(sqlane.schedules.upsert({ connection: testAdapter.pool,
            schedule: item('a', { labels: { tier: 'gold', tenant: '812' } }) })).resolves.toMatchObject({
            outcome: 'unchanged' });
        await expect(sqlane.schedules.update({ connection: testAdapter.pool,
            schedule: { lane: 'report', key: 'a', payload: 1 } })).resolves.toMatchObject({
            changedFields: ['payload'] });
        await expect(sqlane.schedules.update({ connection: testAdapter.pool,
            schedule: { lane: 'report', key: 'a', labels: { tenant: '813' } } })).resolves.toMatchObject({
            outcome: 'updated', changedFields: ['labels'] });
        await expect(sqlane.schedules.upsert({ connection: testAdapter.pool,
            schedule: item('b', { labels: {} }) })).resolves.toMatchObject({ changedFields: ['labels'] });
        await expect(labelRows(p)).resolves.toStrictEqual(['report:a tenant=813']);
        await expect(get(sqlane, 'a')).resolves.toMatchObject({ labels: { tenant: '813' }, payload: 1 });
    });

    test('a code-defined schedule: its labels stored by the runner, changed with its definition', async () => {
        const { sqlane, p } = await freshSqlane();

        await registerSchedules(sqlane, [schedule(report, { key: 'code', every: '1h', labels: { team: 'ops' } })]);
        await expect(get(sqlane, 'code')).resolves.toMatchObject({ definedIn: 'code', labels: { team: 'ops' } });
        await expect(labelRows(p)).resolves.toStrictEqual(['report:code team=ops']);
        await registerSchedules(sqlane, [schedule(report, { key: 'code', every: '1h', labels: { team: 'web' } })]);
        await expect(labelRows(p)).resolves.toStrictEqual(['report:code team=web']);
        await registerSchedules(sqlane, [schedule(report, { key: 'code', every: '1h' })]);
        await expect(labelRows(p)).resolves.toStrictEqual([]);
        await expect(get(sqlane, 'code')).resolves.toMatchObject({ labels: {} });
    });

    test('list: by labels across lanes (all of them must match), with lane, definedIn and paused; paged', async () => {
        const { sqlane } = await freshSqlane();

        await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: [
            item('a', { labels: { tenant: '812' } }),
            item('b', { labels: { tenant: '812' } }),
            item('c', { labels: { tenant: '812', tier: 'gold' } }),
        ] });
        await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: [
            { ...item('x', { labels: { tenant: '812' } }), lane: digest },
            { ...item('y', { labels: { tenant: '9' } }), lane: digest },
        ] });
        await registerSchedules(sqlane, [schedule(digest, { key: 'code', every: '1h', labels: { tenant: '812' } })]);
        await sqlane.schedules.pause({ connection: testAdapter.pool, schedule: { lane: 'report', key: 'b' },
            reason: 'billing' });

        await expect(listed(sqlane, { labels: { tenant: '812' } })).resolves.toStrictEqual(['digest:code', 'digest:x',
            'report:a', 'report:b', 'report:c']);
        await expect(listed(sqlane, { labels: { tenant: '812', tier: 'gold' } })).resolves.toStrictEqual(['report:c']);
        await expect(listed(sqlane, { labels: { tenant: '812' }, lane: 'digest', definedIn: 'database' }))
            .resolves.toStrictEqual(['digest:x']);
        await expect(listed(sqlane, { labels: { tenant: '812' }, paused: true })).resolves.toStrictEqual(['report:b']);
        await expect(listed(sqlane, { paused: false, lane: report })).resolves.toStrictEqual(['report:a', 'report:c']);
        await expect(listed(sqlane, { labels: { tenant: '1' } })).resolves.toStrictEqual([]);
        await expect(sqlane.schedules.list({ filter: { labels: { '9x': 'a' } } })).rejects
            .toThrow(InvalidParamsError);
        await expect(sqlane.schedules.list({ filter: { paused: /** @type {any} */ ('yes') } })).rejects.toThrow('"paused" must be a boolean');
    });
});

describe('schedules.list: pageSize', () => {
    test('pages of pageSize; limit and a page size out of 1 to 1000 reject before any statement', async () => {
        const { sqlane } = await freshSqlane();

        await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: [item('a'), item('b'), item('c')] });

        const first = await sqlane.schedules.list({ filter: { lane: report }, pageSize: 2 });
        const second = await sqlane.schedules.list({ filter: { lane: report }, pageSize: 2, cursor: first.nextCursor });

        expect(first.schedules.map(({ key }) => key)).toStrictEqual(['a', 'b']);
        expect(second).toMatchObject({ schedules: [{ key: 'c' }], nextCursor: null });

        const anyList = /** @type {any} */ (sqlane.schedules).list;

        await expect(anyList({ limit: 2 })).rejects
            .toThrow(new InvalidParamsError('schedules.list: the page size is "pageSize": schedules.list({ pageSize })'));

        for (const [pageSize, shown] of [[0, '0'], [1001, '1001'], [1.5, '1.5'], ['2', '\'2\'']]) {
            // oxlint-disable-next-line no-await-in-loop -- one case after the other
            await expect(anyList({ pageSize })).rejects
                .toThrow(`schedules.list: "pageSize" must be an integer from 1 to 1000, got ${shown}`);
        }
    });
});

describe('pause and resume', () => {
    test('reasons as a set: two reasons, one resumed, still paused; the last resumed: next is the first time after '
        + 'the resume, fire_at set', async () => {
        const { sqlane, p } = await freshSqlane();
        const target = { connection: testAdapter.pool, schedule: { lane: report, key: 'a' } };

        await sqlane.schedules.create({ connection: testAdapter.pool, schedule: item('a') });
        await expect(sqlane.schedules.pause({ ...target, reason: 'holiday' })).resolves.toStrictEqual({
            matchedCount: 1, affectedCount: 1, notFound: [] });
        await sleep(5);
        await expect(sqlane.schedules.pause({ ...target, reason: 'billing' })).resolves.toMatchObject({
            affectedCount: 1 });
        // A reason already there: nothing changes
        await expect(sqlane.schedules.pause({ ...target, reason: 'holiday' })).resolves.toStrictEqual({
            matchedCount: 1, affectedCount: 0, notFound: [] });

        const paused = /** @type {any} */ (await get(sqlane, 'a'));

        expect(paused).toMatchObject({ paused: true, nextScheduledAt: null,
            pauses: [{ reason: 'holiday' }, { reason: 'billing' }] });
        expect(paused.pauses[0].pausedAt.getTime()).toBeLessThan(paused.pauses[1].pausedAt.getTime());
        await expect(stateOf(p)).resolves.toStrictEqual({ 'report:a': { paused: true, next: null, fire: null } });

        // A reason not there: nothing
        await expect(sqlane.schedules.resume({ ...target, reason: 'other' })).resolves.toMatchObject({
            matchedCount: 1, affectedCount: 0 });
        await expect(sqlane.schedules.resume({ ...target, reason: 'billing' })).resolves.toMatchObject({
            affectedCount: 1 });
        await expect(get(sqlane, 'a')).resolves.toMatchObject({ paused: true, pauses: [{ reason: 'holiday' }],
            nextScheduledAt: null });

        const before = await dbNow();

        await sqlane.schedules.resume({ ...target, reason: 'holiday' });

        const next = Math.ceil((before + 1) / HOUR_MS) * HOUR_MS;

        await expect(get(sqlane, 'a')).resolves.toMatchObject({ paused: false, pauses: [],
            nextScheduledAt: new Date(next) });
        await expect(stateOf(p)).resolves.toStrictEqual({ 'report:a': { paused: false, next, fire: next } });
    });

    test('a pause that waits for the row: its time is after the wait, so the reasons stay oldest first', async () => {
        const { sqlane } = await freshSqlane();
        const target = { schedule: { lane: report, key: 'a' } };

        await sqlane.schedules.create({ connection: testAdapter.pool, schedule: item('a') });

        const holder = await testAdapter.connect();
        let waited;

        try {
            await holder.begin();
            await sqlane.schedules.update({ connection: holder.raw, schedule: { lane: 'report', key: 'a', payload: 2 } });
            waited = sqlane.schedules.pause({ ...target, connection: testAdapter.pool, reason: 'waited' });
            await sleep(300);
            await sqlane.schedules.pause({ ...target, connection: holder.raw, reason: 'later' });
            await holder.commit();
            await waited;
        } finally {
            holder.release();
        }

        const { pauses } = /** @type {any} */ (await get(sqlane, 'a'));

        expect(pauses.map((/** @type {any} */ pause) => pause.reason)).toStrictEqual(['later', 'waited']);
        // The waited pause reads its time after the lock: never before the later one (the same millisecond when the
        // commit and its read come within one)
        expect(pauses[0].pausedAt.getTime()).toBeLessThanOrEqual(pauses[1].pausedAt.getTime());
    });

    test('upsert and update of a paused schedule keep its reasons and no next time', async () => {
        const { sqlane } = await freshSqlane();

        await sqlane.schedules.create({ connection: testAdapter.pool, schedule: item('a') });
        await sqlane.schedules.pause({ connection: testAdapter.pool, schedule: { lane: report, key: 'a' },
            reason: 'ops' });
        await expect(sqlane.schedules.upsert({ connection: testAdapter.pool, schedule: item('a', {
            timing: { every: '2h' } }) })).resolves.toMatchObject({ outcome: 'updated', nextScheduledAt: null });
        await expect(get(sqlane, 'a')).resolves.toMatchObject({ paused: true, pauses: [{ reason: 'ops' }],
            nextScheduledAt: null, timing: { every: 7_200_000 } });
    });

    test('schedule and schedules: across lanes; not found throws (nothing written) or is reported', async () => {
        const { sqlane, p } = await freshSqlane();

        await sqlane.schedules.create({ connection: testAdapter.pool, schedule: item('a') });
        await sqlane.schedules.create({ connection: testAdapter.pool, schedule: { ...item('b'), lane: digest } });

        const schedules = [{ lane: 'report', key: 'a' }, { lane: digest, key: 'b' }, { lane: 'report', key: 'zz' }];
        const error = await sqlane.schedules.pause({ connection: testAdapter.pool, schedules, reason: 'ops' })
            .catch(error_ => error_);

        expect(error).toBeInstanceOf(ScheduleNotFoundError);
        expect(error.schedules).toStrictEqual([{ lane: 'report', key: 'zz' }]);
        expect(Object.values(await stateOf(p)).every(row => !row.paused)).toBe(true);
        await expect(sqlane.schedules.pause({ connection: testAdapter.pool, schedules, reason: 'ops',
            ifNotFound: 'report' })).resolves.toStrictEqual({ matchedCount: 2, affectedCount: 2,
            notFound: [{ lane: 'report', key: 'zz' }] });
        expect(Object.values(await stateOf(p)).every(row => row.paused)).toBe(true);
    });

    test('a resumed database-defined schedule fires again; one paused does not', async () => {
        const { sqlane } = await freshSqlane();
        const runner = runnerOf(sqlane);
        /** @type {string[]} */
        const ran = [];

        await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: ['a', 'b'].map(key => item(key,
            { timing: { every: '1s' } })) });
        await sqlane.schedules.pause({ connection: testAdapter.pool, matching: { lane: report }, reason: 'ops' });
        runner.mount([handle(report, async (/** @type {any} */ { payload }) => {
            ran.push(payload.key);
        })]);
        await runner.start();
        await sleep(1500);
        expect(ran).toStrictEqual([]);
        await sqlane.schedules.resume({ connection: testAdapter.pool, schedule: { lane: report, key: 'a' },
            reason: 'ops' });
        await vi.waitFor(() => expect(ran.length).toBeGreaterThan(0), { timeout: 5000, interval: 20 });
        await sleep(1200);
        expect(new Set(ran)).toStrictEqual(new Set(['a']));
    });

    test('mode batches: every schedule of a lane in transactions of 1000; again: nothing more to change', async () => {
        const { sqlane, p } = await freshSqlane();
        const keys = Array.from({ length: 2500 }, (_, index) => `k${String(index).padStart(4, '0')}`);

        for (let start = 0; start < keys.length; start += 1000) {
            // oxlint-disable-next-line no-await-in-loop -- in order
            await sqlane.schedules.createMany({ connection: testAdapter.pool,
                schedules: keys.slice(start, start + 1000).map(key => item(key)) });
        }

        await sqlane.schedules.create({ connection: testAdapter.pool, schedule: { ...item('other'), lane: digest } });
        await expect(sqlane.schedules.pause({ mode: 'batches', matching: { lane: report }, reason: 'incident' }))
            .resolves.toStrictEqual({ matchedCount: 2500, affectedCount: 2500, notFound: [] });
        await expect(sqlane.schedules.pause({ mode: 'batches', matching: { lane: report }, reason: 'incident' }))
            .resolves.toStrictEqual({ matchedCount: 2500, affectedCount: 0, notFound: [] });

        const state = await stateOf(p);

        expect(Object.entries(state).filter(([, row]) => row.paused)).toHaveLength(2500);
        expect(state['digest:other'].paused).toBe(false);
        await expect(sqlane.schedules.resume({ mode: 'batches', matching: { lane: report }, reason: 'incident' }))
            .resolves.toMatchObject({ matchedCount: 2500, affectedCount: 2500 });
        expect(Object.values(await stateOf(p))).toStrictEqual(Array.from({ length: 2501 }, () => ({ paused: false,
            next: expect.any(Number), fire: expect.any(Number) })));
    });
});

describe('matching', () => {
    test('code-defined schedules included unless definedIn: database; remove needs allowCodeDefined', async () => {
        const { sqlane, p } = await freshSqlane();

        await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: [
            item('a', { labels: { tenant: '812' } }),
            item('b', { labels: { tenant: '9' } }),
        ] });
        await registerSchedules(sqlane, [schedule(report, { key: 'code', every: '1h', labels: { tenant: '812' } })]);

        const matching = { labels: { tenant: '812' } };

        await expect(sqlane.schedules.pause({ connection: testAdapter.pool, matching, reason: 'ops' })).resolves
            .toStrictEqual({ matchedCount: 2, affectedCount: 2, notFound: [] });
        await expect(sqlane.schedules.remove({ connection: testAdapter.pool, matching })).rejects
            .toMatchObject({ name: 'ScheduleDefinedInCodeError', schedules: [{ lane: 'report', key: 'code' }] });
        expect(Object.keys(await stateOf(p))).toStrictEqual(['report:a', 'report:b', 'report:code']);
        await expect(sqlane.schedules.remove({ connection: testAdapter.pool,
            matching: { ...matching, definedIn: 'database' } })).resolves.toStrictEqual({ matchedCount: 1,
            affectedCount: 1, notFound: [], cancelledJobCount: 0 });
        await expect(sqlane.schedules.remove({ connection: testAdapter.pool, matching, allowCodeDefined: true }))
            .resolves.toMatchObject({ matchedCount: 1, affectedCount: 1 });
        expect(Object.keys(await stateOf(p))).toStrictEqual(['report:b']);
        await expect(labelRows(p)).resolves.toStrictEqual(['report:b tenant=9']);
    });

    test('batches: a remove that matches a code-defined schedule removes nothing; definedIn: database removes the '
        + 'rest', async () => {
        const { sqlane, p } = await freshSqlane();
        const keys = Array.from({ length: 1500 }, (_, index) => `k${String(index).padStart(4, '0')}`);

        await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: keys.slice(0, 1000)
            .map(key => item(key)) });
        await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: keys.slice(1000)
            .map(key => item(key)) });
        await registerSchedules(sqlane, [schedule(report, { key: 'zz', every: '1h' })]);
        await expect(sqlane.schedules.remove({ mode: 'batches', matching: { lane: report } })).rejects.toMatchObject({
            name: 'ScheduleDefinedInCodeError', schedules: [{ lane: 'report', key: 'zz' }] });
        expect(Object.keys(await stateOf(p))).toHaveLength(1501);
        await expect(sqlane.schedules.remove({ mode: 'batches', matching: { lane: report, definedIn: 'database' } }))
            .resolves.toMatchObject({ matchedCount: 1500, affectedCount: 1500 });
        expect(Object.keys(await stateOf(p))).toStrictEqual(['report:zz']);
    });

    test('batches: a failure in the second batch keeps the first; run again, it changes the rest only', async () => {
        const failing = failingAdapter(2);
        const { sqlane, p } = await freshSqlane({ adapter: failing.adapter });
        const keys = Array.from({ length: 1500 }, (_, index) => `k${String(index).padStart(4, '0')}`);

        await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: keys.slice(0, 1000)
            .map(key => item(key)) });
        await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: keys.slice(1000)
            .map(key => item(key)) });
        failing.count = 0;
        await expect(sqlane.schedules.pause({ mode: 'batches', matching: { lane: report }, reason: 'ops' })).rejects
            .toThrow('forced');
        expect(Object.values(await stateOf(p)).filter(row => row.paused)).toHaveLength(1000);
        await expect(sqlane.schedules.pause({ mode: 'batches', matching: { lane: report }, reason: 'ops' })).resolves
            .toStrictEqual({ matchedCount: 1500, affectedCount: 500, notFound: [] });
        expect(Object.values(await stateOf(p)).filter(row => row.paused)).toHaveLength(1500);
    });

    test.runIf(!isPostgres)('REPEATABLE READ: a pause of a tenant holds no lock that a create of another tenant waits '
        + 'for', async () => {
        const { sqlane, p } = await freshSqlane();

        await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: [
            item('t1:a', { labels: { tenant: 't1' } }),
            item('t1:b', { labels: { tenant: 't1' } }),
            item('t3:a', { labels: { tenant: 't3' } }),
        ] });

        const first = await testAdapter.connect();
        const second = await testAdapter.connect();

        try {
            for (const connection of [first, second]) {
                // oxlint-disable-next-line no-await-in-loop -- both
                await connection.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
                // oxlint-disable-next-line no-await-in-loop -- both
                await connection.begin();
                // oxlint-disable-next-line no-await-in-loop -- both: a snapshot first, as an app's read does
                await connection.raw.query(`SELECT count(*) FROM ${p}schedules`);
            }

            await expect(sqlane.schedules.pause({ connection: first.raw, matching: { labels: { tenant: 't1' } },
                reason: 'billing' })).resolves.toMatchObject({ affectedCount: 2 });
            // Another tenant signs up meanwhile, its keys between and after those of t1: no wait
            const started = Date.now();

            await second.raw.query('SET innodb_lock_wait_timeout = 3');
            await expect(sqlane.schedules.createMany({ connection: second.raw, schedules: [
                item('t1:c', { labels: { tenant: 't2' } }),
                item('t2:a', { labels: { tenant: 't2' } }),
                item('t9:a', { labels: { tenant: 't2' } }),
            ] })).resolves.toHaveLength(3);
            expect(Date.now() - started).toBeLessThan(1000);
            await second.commit();
            await first.commit();
        } finally {
            first.release();
            second.release();
        }

        await expect(listed(sqlane, { paused: true })).resolves.toStrictEqual(['report:t1:a', 'report:t1:b']);
        await expect(listed(sqlane, { labels: { tenant: 't2' } })).resolves.toStrictEqual(['report:t1:c',
            'report:t2:a', 'report:t9:a']);
    });
});

describe('remove', () => {
    test('cancelWaitingJobs: pending, blocked and retrying jobs cancelled in the transaction; a running one left',
        async () => {
            const { sqlane, p } = await freshSqlane();
            const target = { connection: testAdapter.pool, schedule: { lane: report, key: 'a' } };

            await sqlane.schedules.create({ connection: testAdapter.pool, schedule: item('a') });

            const ids = [];

            for (let index = 0; index < 4; index++) {
                // oxlint-disable-next-line no-await-in-loop -- in order
                ids.push((await sqlane.schedules.runNow(target)).id);
            }

            await query(`UPDATE ${p}jobs SET status = 'blocked', blocked_on = 'x' WHERE id = ?`, [ids[1]]);
            await query(`UPDATE ${p}jobs SET attempts = 1, run_at = ${HOUR_LATER_SQL} WHERE id = ?`, [ids[2]]);
            await query(`UPDATE ${p}jobs SET status = 'running', attempts = 1 WHERE id = ?`, [ids[3]]);

            // Without the flag: the jobs stay
            const kept = await testAdapter.connect();

            try {
                await kept.begin();
                await expect(sqlane.schedules.remove({ ...target, connection: kept.raw })).resolves.toMatchObject({
                    cancelledJobCount: 0 });
                await kept.rollback();
            } finally {
                kept.release();
            }

            await expect(sqlane.schedules.remove({ ...target, cancelWaitingJobs: true })).resolves.toStrictEqual({
                matchedCount: 1, affectedCount: 1, notFound: [], cancelledJobCount: 3 });

            const rows = await query(`SELECT id, status FROM ${p}jobs ORDER BY id`);

            expect(Object.fromEntries(rows.map(row => [row.id, row.status]))).toStrictEqual({
                [ids[0]]: 'failed', [ids[1]]: 'failed', [ids[2]]: 'failed', [ids[3]]: 'running',
            });
            await expect(sqlane.jobs.get({ jobId: ids[0] })).resolves.toMatchObject({ lastError: { name: 'JobCancelledError' } });
            await expect(query(`SELECT job_id FROM ${p}schedule_unfinished_jobs`)).resolves.toStrictEqual([
                { job_id: ids[3] }]);
            await expect(get(sqlane, 'a')).resolves.toBeNull();
        });

    test('a missing one: throws, or reported; a rollback restores the rows with their pauses and next times',
        async () => {
            const { sqlane, p } = await freshSqlane();

            await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: [item('a'), item('b')] });
            await sqlane.schedules.pause({ connection: testAdapter.pool, schedule: { lane: report, key: 'a' },
                reason: 'ops' });

            const before = await stateOf(p);

            await expect(sqlane.schedules.remove({ connection: testAdapter.pool,
                schedules: [{ lane: report, key: 'a' }, { lane: report, key: 'zz' }] })).rejects
                .toThrow(ScheduleNotFoundError);
            await expect(sqlane.schedules.remove({ connection: testAdapter.pool, ifNotFound: 'report',
                schedule: { lane: report, key: 'zz' } })).resolves.toStrictEqual({ matchedCount: 0, affectedCount: 0,
                notFound: [{ lane: 'report', key: 'zz' }], cancelledJobCount: 0 });

            const connection = await testAdapter.connect();

            try {
                await connection.begin();
                await sqlane.schedules.remove({ connection: connection.raw, matching: { lane: report } });
                await connection.rollback();
            } finally {
                connection.release();
            }

            await expect(stateOf(p)).resolves.toStrictEqual(before);
            await expect(get(sqlane, 'a')).resolves.toMatchObject({ pauses: [{ reason: 'ops' }] });
        });
});

describe('moveToLane', () => {
    test('database-defined only; keeps key, timing, payload, labels, pauses, next time and history; conflicts stay',
        async () => {
            const { sqlane, p } = await freshSqlane();
            const reports2 = defineLane({ name: 'reports2' });

            await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: [
                item('a', { labels: { tenant: '812' }, jitter: '10m' }),
                item('b'),
                item('c'),
            ] });
            await sqlane.schedules.create({ connection: testAdapter.pool, schedule: { ...item('c'), lane: reports2 } });
            await registerSchedules(sqlane, [schedule(report, { key: 'code', every: '1h' })]);
            await sqlane.schedules.pause({ connection: testAdapter.pool, schedule: { lane: report, key: 'b' },
                reason: 'ops' });
            await query(`UPDATE ${p}schedules SET last_job_id = 'j1', last_slot_at = created_at WHERE id = 'report:a'`);

            const before = /** @type {any} */ (await get(sqlane, 'a'));

            await expect(sqlane.schedules.moveToLane({ connection: testAdapter.pool, from: 'report', to: reports2 }))
                .resolves.toStrictEqual({ movedCount: 2, conflictingKeys: ['c'], conflictingCount: 1 });
            await expect(listed(sqlane, {})).resolves.toStrictEqual(['report:c', 'report:code', 'reports2:a',
                'reports2:b', 'reports2:c']);

            const after = /** @type {any} */ (await get(sqlane, 'a', 'reports2'));

            expect(after).toStrictEqual({ ...before, lane: 'reports2' });
            await expect(get(sqlane, 'b', 'reports2')).resolves.toMatchObject({ pauses: [{ reason: 'ops' }] });
            await expect(labelRows(p)).resolves.toStrictEqual(['reports2:a tenant=812']);
            await expect(sqlane.schedules.moveToLane({ mode: 'batches', from: 'report', to: reports2 })).resolves
                .toStrictEqual({ movedCount: 0, conflictingKeys: ['c'], conflictingCount: 1 });
        });

    test('a key created in to while the move waits: the move fails and moves no label row; the app\'s transaction '
        + 'commits the rest consistent', async () => {
        const { sqlane, p } = await freshSqlane();
        const to = defineLane({ name: 'to_lane' });

        await sqlane.schedules.create({ connection: testAdapter.pool, schedule: item('k', { labels: { x: '1' } }) });

        const creator = await testAdapter.connect();
        const mover = await testAdapter.connect();
        let thrown = null;

        try {
            await creator.begin();
            await sqlane.schedules.create({ connection: creator.raw, schedule: { ...item('k'), lane: to } });
            await mover.begin();

            // Caught at once: the move can fail before the commit below (no unhandled rejection)
            const move = (async () => {
                try {
                    await sqlane.schedules.moveToLane({ connection: mover.raw, from: report, to });

                    return null;
                } catch (error) {
                    return error;
                }
            })();

            await sleep(300);
            await creator.commit();
            thrown = await move;
            await mover.commit();
        } finally {
            creator.release();
            mover.release();
        }

        expect(thrown).toBeInstanceOf(Error);
        await expect(listed(sqlane, {})).resolves.toStrictEqual(['report:k', 'to_lane:k']);
        await expect(labelRows(p)).resolves.toStrictEqual(['report:k x=1']);
        await expect(listed(sqlane, { labels: { x: '1' } })).resolves.toStrictEqual(['report:k']);
    });

    test('the moved schedules fire in their new lane', async () => {
        const { sqlane } = await freshSqlane();
        const moved = defineLane({ name: 'moved' });
        const runner = runnerOf(sqlane);
        /** @type {string[]} */
        const ran = [];

        runner.mount([handle(moved, async (/** @type {any} */ { job }) => {
            ran.push(job.id);
        })]);
        await runner.start();
        await sqlane.schedules.create({ connection: testAdapter.pool, schedule: item('a', { timing: { every: '1s' } }) });
        await sqlane.schedules.moveToLane({ connection: testAdapter.pool, from: report, to: moved });
        await vi.waitFor(() => expect(ran.length).toBeGreaterThan(0), { timeout: 5000, interval: 20 });
        expect(ran[0]).toMatch(/^moved:schedule:a:/);
    });
});

describe('runNow', () => {
    test('one job now with the stored payload, by the database time; paused or not; not the last job; { id, created: '
        + 'true }', async () => {
        const { sqlane, p } = await freshSqlane();
        const target = { connection: testAdapter.pool, schedule: { lane: report, key: 'a' } };

        await sqlane.schedules.create({ connection: testAdapter.pool, schedule: item('a', { payload: { n: 1 },
            jitter: '30m' }) });
        await sqlane.schedules.pause({ ...target, reason: 'ops' });

        const before = await dbNow();
        const first = await sqlane.schedules.runNow(target);
        const second = await sqlane.schedules.runNow(target);
        const after = await dbNow();

        // An EnqueueResult: a new ULID each time, so always created
        expect(first).toStrictEqual({ id: expect.stringMatching(/^report:schedule:a:run_now:[0-9A-HJKMNP-TV-Z]{26}$/),
            created: true });
        expect(second).toStrictEqual({ id: expect.any(String), created: true });
        expect(first.id).not.toBe(second.id);

        const ms = /** @type {number} */ (ulidTimeOf(first.id.slice(-26)));

        expect(ms).toBeGreaterThanOrEqual(before);
        expect(ms).toBeLessThanOrEqual(after);
        expect(parseScheduleJobId(first.id)).toMatchObject({ lane: 'report', key: 'a', addedBy: 'run_now' });

        const job = /** @type {any} */ (await sqlane.jobs.get({ jobId: first.id }));

        expect(job).toMatchObject({ status: 'pending', payload: { n: 1 },
            schedule: { key: 'a', addedBy: 'run_now', scheduledAt: new Date(ms) } });
        // No jitter: due now
        expect(job.runAt.getTime()).toBeLessThanOrEqual(after);
        await expect(get(sqlane, 'a')).resolves.toMatchObject({ paused: true, lastJob: null });
        await expect(query(`SELECT job_id FROM ${p}schedule_unfinished_jobs ORDER BY job_id`)).resolves.toStrictEqual(
            [first.id, second.id].toSorted().map(job_id => ({ job_id })),
        );
    });

    test('a code-defined schedule with its stored payload; missing: ScheduleNotFoundError; a lane name: refused; '
        + 'rolled back: no job', async () => {
        const { sqlane, p } = await freshSqlane();
        const code = schedule(report, { key: 'code', every: '1h', payload: { from: 'code' } });

        await registerSchedules(sqlane, [code]);
        await expect(sqlane.schedules.runNow({ connection: testAdapter.pool, schedule: code })).resolves
            .toMatchObject({ id: expect.stringMatching(/^report:schedule:code:run_now:/) });
        await expect(sqlane.schedules.runNow({ connection: testAdapter.pool, schedule: { lane: report, key: 'zz' } }))
            .rejects.toMatchObject({ name: 'ScheduleNotFoundError', schedules: [{ lane: 'report', key: 'zz' }] });
        await expect(sqlane.schedules.runNow(/** @type {any} */ ({ connection: testAdapter.pool,
            schedule: { lane: 'report', key: 'code' } }))).rejects.toThrow(InvalidParamsError);

        const connection = await testAdapter.connect();

        try {
            await connection.begin();
            await sqlane.schedules.runNow({ connection: connection.raw, schedule: code });
            await connection.rollback();
        } finally {
            connection.release();
        }

        const rows = await query(`SELECT j.id, ${PAYLOAD_TEXT} AS payload
            FROM ${p}jobs j JOIN ${p}payloads pl ON pl.id = j.id`);

        expect(rows.map(row => JSON.parse(String(row.payload)))).toStrictEqual([{ from: 'code' }]);
    });

    test('a runner runs it: job.schedule tells it', async () => {
        const { sqlane } = await freshSqlane();
        const runner = runnerOf(sqlane);
        /** @type {any[]} */
        const ran = [];

        runner.mount([handle(report, async (/** @type {any} */ { job }) => {
            ran.push(job.schedule);
        })]);
        await sqlane.schedules.create({ connection: testAdapter.pool, schedule: item('a') });
        await runner.start();
        await sqlane.schedules.runNow({ connection: testAdapter.pool, schedule: { lane: report, key: 'a' } });
        await vi.waitFor(() => expect(ran).toHaveLength(1), { timeout: 5000, interval: 20 });
        expect(ran[0]).toMatchObject({ key: 'a', addedBy: 'run_now' });
    });

    test('a schedule whose payload no runner stored yet: InvalidParamsError', async () => {
        const { sqlane, p } = await freshSqlane();

        await query(`INSERT INTO ${p}schedules (id, lane, ${KEY}, defined_in, created_at, updated_at)
            VALUES ('report:old', 'report', 'old', 'code', ${NOW_SQL}, ${NOW_SQL})`);
        await expect(sqlane.schedules.runNow({ connection: testAdapter.pool, schedule: { lane: report, key: 'old' } }))
            .rejects.toThrow('has no stored payload yet');
    });
});

test('the writes refuse a positional call and a missing schedule key, before any read', async () => {
    const { sqlane } = await freshSqlane();

    await expect(/** @type {any} */ (sqlane.schedules).pause({ lane: 'report', key: 'a' }, { connection: 1 }))
        .rejects.toThrow('not (schedule, options)');
    await expect(sqlane.schedules.remove(/** @type {any} */ ({ connection: testAdapter.pool,
        schedule: { lane: report } }))).rejects.toThrow('use "matching": { lane }');
    await expect(sqlane.schedules.remove({ connection: testAdapter.pool, schedule: { lane: report, key: 'a' } }))
        .rejects.toThrow(ScheduleNotFoundError);
    await expect(sqlane.schedules.remove({ connection: testAdapter.pool,
        schedule: schedule(report, { key: 'a', every: '1h' }) })).rejects.toThrow(ScheduleNotFoundError);
});

describe('the cost of the reads by labels and lane', () => {
    test('10,000 schedules of 500 tenants: a tenant\'s schedules read on the label index, a lane\'s on its own',
        async () => {
            /** @type {{ sql: string, params: unknown[] }[]} */
            const statements = [];
            const { sqlane, p } = await freshSqlane({ adapter: recordingAdapter(testAdapter.adapter, statements) });
            const rows = Array.from({ length: 10_000 }, (_, index) => [`big:k${index}`, 'big', `k${index}`,
                `{"region":"eu","tenant":"t${index % 500}"}`]);

            for (let start = 0; start < rows.length; start += 2000) {
                const chunk = rows.slice(start, start + 2000);

                // oxlint-disable-next-line no-await-in-loop -- in order
                await query(`INSERT INTO ${p}schedules (id, lane, ${KEY}, defined_in, timing_every_ms, every_from,
                        payload, catch_up, overlap, jitter_offset_ms, created_at, updated_at, labels)
                    VALUES ${chunk.map(() => `(?, ?, ?, 'database', 3600000, ${NOW_SQL}, '{}', 'latest', 'allow', 0,
                        ${NOW_SQL}, ${NOW_SQL}, ?)`).join(', ')}`, chunk.flat());
                // oxlint-disable-next-line no-await-in-loop -- in order
                await query(`INSERT INTO ${p}schedule_labels (lane, schedule_key, name, value)
                    VALUES ${chunk.map(() => '(?, ?, \'tenant\', ?), (?, ?, \'region\', \'eu\')').join(', ')}`,
                chunk.flatMap(([, lane, key, labels]) => [lane, key, JSON.parse(labels).tenant, lane, key]));
            }

            await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: [
                item('a', { lane: testLane('small') }),
                item('b', { lane: testLane('small') }),
                item('c', { lane: testLane('small') }),
            ] });
            await query(`${ANALYZE} ${p}schedules`);
            await query(`${ANALYZE} ${p}schedule_labels`);

            const statementOf = async (/** @type {() => Promise<unknown>} */ call) => {
                statements.length = 0;
                await call();

                return statements.find(({ sql }) => /ORDER BY/.test(sql));
            };
            const byLabel = await statementOf(() => sqlane.schedules.pause({ mode: 'batches',
                matching: { labels: { tenant: 't7' } }, reason: 'billing' }));
            const byLane = await statementOf(() => sqlane.schedules.pause({ mode: 'batches', matching: { lane: 'small' },
                reason: 'ops' }));
            const byList = await statementOf(() => sqlane.schedules.list({ filter: { labels: { tenant: 't7' } } }));

            const paused = await sqlane.schedules.list({ filter: { labels: { tenant: 't7' }, paused: true } });

            expect(paused.schedules).toHaveLength(20);
            // The 20 schedules of the tenant and their index entries, never the rows of the other tenants
            await expect(rowsReadBy(database, /** @type {any} */ (byLabel))).resolves.toBeLessThan(200);
            await expect(rowsReadBy(database, /** @type {any} */ (byLane))).resolves.toBeLessThan(50);
            // The list also joins the coverage and the last job of each schedule of its page
            await expect(rowsReadBy(database, /** @type {any} */ (byList))).resolves.toBeLessThan(300);

            // A page after the first, of a label of every schedule: from the cursor on, not every row before it
            /** @type {{ sql: string, params: unknown[] }[]} */
            const captured = [];
            const executor = /** @type {any} */ ({ query: async (/** @type {string} */ sql,
                /** @type {unknown[]} */ params) => {
                captured.push({ sql, params });

                return [];
            } });
            const after = { lane: 'big', key: 'k9000' };
            const scope = { lane: null, labels: { region: 'eu' }, definedIn: null };

            await readScope({ executor, family: database.family, p }, scope, { after, limit: 5 });
            const unfiltered = { lanes: null, definedIn: null, labels: null, paused: null, minFailedJobsInARow: null,
                minOverdueMs: null, firingProblem: null, orderBy: /** @type {const} */ ('laneAndKey'), limit: 5, after,
                includePayload: false };

            await listSchedules(executor, database.family, p, { ...unfiltered, labels: { region: 'eu' } });
            await listSchedules(executor, database.family, p, unfiltered);

            for (const statement of captured) {
                // oxlint-disable-next-line no-await-in-loop -- one after the other
                await expect(rowsReadBy(database, statement)).resolves.toBeLessThan(100);
            }
        }, 60_000);
});
