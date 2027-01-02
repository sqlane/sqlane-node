// The status that a user sees of the waiting jobs of a lane with fair groups and global limits (store/shown_status.js):
// the same on each database, though they store it differently
import { afterEach, beforeEach, describe, expect, inject, test } from 'vitest';
import { createSqlane, defineConcurrencyLimit, defineLane, defineRateLimit } from '../../src/index.js';
import { shownFilter } from '../../src/store/shown_status.js';
import { recordingAdapter, rowsReadBy } from './helpers/statements.js';
import { createTestAdapter } from './helpers/test_adapter.js';
import { connectTestDatabase } from '../support/test_database.js';

/**
 * @param {number} count
 * @returns {string} A SELECT of the numbers from 0, as `d`.
 */
function digits(count) {
    return Array.from({ length: count }, (_, n) => `SELECT ${n} AS d`).join(' UNION ALL ');
}

const isPostgres = inject('databaseDialect') === 'postgres';
const ANALYZE = isPostgres ? 'ANALYZE' : 'ANALYZE TABLE';
/** 15,000 finished jobs of a lane, the only parameter */
const FINISHED = isPostgres
    ? `SELECT 'done-' || n, $1, 'completed', 'a', ARRAY['shared'], ARRAY[3], now(), 1, 3, 2, 't', 1, 1, now(), now()
         FROM generate_series(1, 15000) AS n`
    : `SELECT CONCAT('done-', (a.d * 1000) + (b.d * 100) + (c.d * 10) + d.d), ?, 'completed', 'a', '["shared"]', '[3]',
              UTC_TIMESTAMP(3), 1, 3, 2, 't', 1, 1, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3)
         FROM (${digits(15)}) AS a CROSS JOIN (${digits(10)}) AS b CROSS JOIN (${digits(10)}) AS c
        CROSS JOIN (${digits(10)}) AS d`;
const NOW = isPostgres ? 'clock_timestamp()' : 'UTC_TIMESTAMP(3)';
const customer = defineConcurrencyLimit({ name: 'customer', max: 2 });
const shared = defineConcurrencyLimit({ name: 'shared', max: 3 });
const api = defineRateLimit({ name: 'api', max: 10, per: '1s', burst: 5 });
const lane = defineLane({
    name: 'turns',
    fairGroup: ({ payload }) => payload.g,
    globalConcurrencyLimits: ({ payload: { rated, g } }) => (rated ? [] : [...g ? [customer.key(g)] : [], shared]),
    globalRateLimits: ({ payload }) => (payload.rated ? [api] : []),
});
const limitsOnly = defineLane({ name: 'limits_only', globalConcurrencyLimits: () => [shared] });

/** @type {import('../support/test_database.js').TestDatabaseConnection} */
let database;
/** @type {import('./helpers/test_adapter.js').TestAdapter} */
let testAdapter;
/** @type {any} */
let sqlane;
let p = '';

beforeEach(async () => {
    database = await connectTestDatabase();
    testAdapter = createTestAdapter();
    p = database.tablePrefix;
    sqlane = createSqlane({ adapter: testAdapter.adapter, tablePrefix: p });
    await sqlane.schema.migrate();
});

afterEach(async () => {
    await sqlane.close({ deadline: 0 });
    await testAdapter.close();
    await database.close();
});

const add = async (/** @type {any} */ payload, options = {}, to = lane) => (
    await sqlane.enqueue({ connection: testAdapter.pool, lane: to, payload, ...options })).id;
const hold = (/** @type {string} */ key, /** @type {number} */ slots) => database.query(`INSERT INTO ${p}concurrency_slots
        (limit_key, slot, job_id, lock_token, created_at)
    VALUES ${Array.from({ length: slots }, (_, slot) => `('${key}', ${slot}, 'other', 'other', ${NOW})`).join(', ')}`);
// The debt of the rate limit, in ms
const setDebt = (/** @type {number} */ ms) => database.query(isPostgres
    ? `INSERT INTO ${p}rate_limits (limit_key, tat) VALUES ('@api', ${NOW} + ${ms} * interval '1 millisecond')
       ON CONFLICT (limit_key) DO UPDATE SET tat = EXCLUDED.tat`
    : `REPLACE INTO ${p}rate_limits (limit_key, tat) VALUES ('@api', UTC_TIMESTAMP(6) + INTERVAL ${ms} * 1000 MICROSECOND)`);
const A_SECOND_LATER = isPostgres ? 'created_at + interval \'1 second\'' : 'created_at + INTERVAL 1 SECOND';
const statusOf = async (/** @type {string} */ jobId) => {
    const { status, blockedOn } = await sqlane.jobs.get({ jobId });

    return blockedOn ? [status, blockedOn.limit, blockedOn.key] : [status];
};
const listed = async (/** @type {any} */ status) => (
    await sqlane.jobs.list({ filter: { lane, status } })
).jobs.map((/** @type {{ id: string }} */ { id }) => id).toSorted();
const countsOf = async (/** @type {string} */ name) => {
    const { lanes } = await sqlane.lanes.stats();
    const { pending, due, blocked, oldestDueAgeMs } = lanes.find(
        (/** @type {{ lane: string }} */ each) => each.lane === name);

    return { pending, due, blocked, hasOldest: oldestDueAgeMs !== null };
};

describe('the waiting jobs of a lane with fair groups and limits', () => {
    test('no limit is full: pending, they wait for a worker, whatever is stored', async () => {
        const ids = [await add({ g: 'a' }), await add({ g: null }), await add({ rated: true, g: 'a' })];

        await expect(Promise.all(ids.map(statusOf))).resolves.toStrictEqual([['pending'], ['pending'], ['pending']]);
        await expect(listed('pending')).resolves.toStrictEqual(ids.toSorted());
        await expect(listed('blocked')).resolves.toStrictEqual([]);
        await expect(countsOf('turns')).resolves.toStrictEqual({ pending: 3, due: 3, blocked: 0, hasOldest: true });
    });

    test('one customer is at its limit: only its jobs are blocked, on that limit', async () => {
        const [a, b, none] = [await add({ g: 'a' }), await add({ g: 'b' }), await add({ g: null })];

        await hold('customer:a', 2);
        await expect(statusOf(a)).resolves.toStrictEqual(['blocked', 'customer', 'a']);
        await expect(Promise.all([b, none].map(statusOf))).resolves.toStrictEqual([['pending'], ['pending']]);
        await expect(listed('blocked')).resolves.toStrictEqual([a]);
        await expect(listed(['pending', 'failed'])).resolves.toStrictEqual([b, none].toSorted());
        await expect(listed(['pending', 'blocked'])).resolves.toStrictEqual([a, b, none].toSorted());
        await expect(countsOf('turns')).resolves.toStrictEqual({ pending: 2, due: 2, blocked: 1, hasOldest: true });

        const { fairGroups } = await sqlane.lanes.fairGroupStats({ lane });

        expect(fairGroups).toMatchObject([
            { fairGroup: 'b', pending: 1, due: 1, blocked: 0 }, { fairGroup: null, pending: 1, due: 1, blocked: 0 },
            { fairGroup: 'a', pending: 0, due: 0, blocked: 1, oldestDueAgeMs: null }]);
    });

    test('the shared limit is full: all are blocked; a delayed job stays pending', async () => {
        const [a, none, later] = [await add({ g: 'a' }), await add({ g: null }), await add({ g: 'a' }, { delay: '1h' })];

        await hold('shared', 3);
        await expect(statusOf(a)).resolves.toStrictEqual(['blocked', 'shared', null]);
        await expect(statusOf(none)).resolves.toStrictEqual(['blocked', 'shared', null]);
        await expect(statusOf(later)).resolves.toStrictEqual(['pending']);
        await expect(countsOf('turns')).resolves.toStrictEqual({ pending: 1, due: 0, blocked: 2, hasOldest: false });
    });

    test('a rate limit without quota: blocked on it, until time gives some', async () => {
        const id = await add({ rated: true, g: 'a' });

        // A burst of 5 at 10 per second: a debt over 400 ms lets no job start
        await setDebt(60_000);
        await expect(statusOf(id)).resolves.toStrictEqual(['blocked', 'api', null]);
        await expect(listed('blocked')).resolves.toStrictEqual([id]);
        await expect(countsOf('turns')).resolves.toMatchObject({ pending: 0, blocked: 1 });
        await setDebt(200);
        await expect(statusOf(id)).resolves.toStrictEqual(['pending']);
    });

    test('jobs.keyStats: the jobs at a shared limit count as blocked while it is full, as the other reads say', async () => {
        const keysOf = async () => (await sqlane.jobs.keyStats()).keys.toSorted(
            (/** @type {any} */ a, /** @type {any} */ b) => a.type.localeCompare(b.type));

        await add({ g: 'a' });
        await add({ g: 'b' });
        await add({ g: null });
        await add({ rated: true, g: 'a' });
        await add({ g: 'a' }, { delay: '1h' });
        // Room everywhere: they wait for a worker, on no key
        await expect(keysOf()).resolves.toStrictEqual([]);
        await hold('shared', 2);
        await expect(keysOf()).resolves.toMatchObject([{ type: 'concurrency', limit: 'shared', held: 2, blocked: 0 }]);
        await database.query(`DELETE FROM ${p}concurrency_slots`);
        await hold('shared', 3);
        await setDebt(60_000);
        await expect(keysOf()).resolves.toMatchObject([
            { type: 'concurrency', limit: 'shared', key: null, held: 3, max: 3, blocked: 3 },
            { type: 'rate', limit: 'api', key: null, blocked: 1 },
        ]);
        await expect(sqlane.jobs.keyStats({ type: 'concurrency' })).resolves.toMatchObject({
            keys: [{ blocked: 3, oldestBlockedAgeMs: expect.any(Number) }], truncated: false });
        await expect(countsOf('turns')).resolves.toMatchObject({ blocked: 4 });
    });

    test.each([
        ['cancel', 'atomic'], ['cancel', 'batches'], ['remove', 'atomic'], ['remove', 'batches'],
    ])('jobs.%s (%s) by status takes the jobs that show it', async (operation, mode) => {
        const how = { atomic: { connection: testAdapter.pool }, batches: { mode } }[mode];
        const [a, b, none] = [await add({ g: 'a' }), await add({ g: 'b' }), await add({ g: null })];
        const run = (/** @type {string} */ status) => sqlane.jobs[operation]({
            matching: { lane, status }, includeAffectedJobIds: true, ...how,
        });

        await hold('customer:a', 2);
        await expect(run('blocked')).resolves.toMatchObject({ affectedJobIds: [a] });
        await expect(listed(['pending', 'blocked'])).resolves.toStrictEqual([b, none].toSorted());

        const { affectedJobIds } = await run('pending');

        expect(affectedJobIds.toSorted()).toStrictEqual([b, none].toSorted());
    });

    test('an ignored job is reported with the status that it shows', async () => {
        const id = await add({ g: 'a' });

        await hold('customer:a', 2);
        await expect(sqlane.jobs.retry({ connection: testAdapter.pool, jobIds: [id] }))
            .resolves.toMatchObject({ ignoredJobs: [{ jobId: id, status: 'blocked' }] });
    });

    test('a lane with limits only shows the stored status, as before', async () => {
        const id = await add({}, {}, limitsOnly);

        await hold('shared', 3);
        await expect(statusOf(id)).resolves.toStrictEqual(['pending']);
        // As a claim blocks it, with a new updated_at
        await database.query(`UPDATE ${p}jobs SET status = 'blocked', blocked_on = 'shared', updated_at = ${
            A_SECOND_LATER}`);
        await database.query(`DELETE FROM ${p}concurrency_slots`);
        await expect(statusOf(id)).resolves.toStrictEqual(['blocked', 'shared', null]);
        await expect(countsOf('limits_only')).resolves.toMatchObject({ pending: 0, blocked: 1 });
    });
});

const fairOnly = defineLane({ name: 'fair_only', fairGroup: ({ payload }) => payload.g });
const plain = defineLane({ name: 'plain' });
const addMany = (/** @type {any} */ to, /** @type {any[]} */ payloads) => sqlane.enqueueMany({
    connection: testAdapter.pool, lane: to, jobs: payloads.map(payload => ({ payload })),
});

describe('which lanes the reads compute for', () => {
    test.each([
        ['plain', plain], ['fair groups only', fairOnly], ['limits only', limitsOnly], ['both options', lane],
    ])('a cancel or a remove by status reads no finished job, a lane with %s', async (_name, to) => {
        // So many that no database would rather read the whole table. From the start as finished: a change of their
        // status would leave index entries, for as long as a test beside this one has a transaction open
        await database.query(`INSERT INTO ${p}jobs (id, lane, status, fair_group, limit_keys, limit_maxes, run_at, attempts,
                max_attempts, max_stalls, enqueue_token, completed_retention_ms, failed_retention_ms, created_at, updated_at)
            ${FINISHED}`, [to.name]);
        await addMany(to, Array.from({ length: 5 }, () => ({ g: 'a' })));
        await database.query(`${ANALYZE} ${p}jobs`);

        const executor = /** @type {any} */ ({ query: database.query });

        for (const [status, count] of /** @type {const} */ ([['pending', 5], ['blocked', 0]])) {
            // oxlint-disable-next-line no-await-in-loop -- one after the other
            const filter = await shownFilter(executor, database.family, p, {
                lane: to.name, statuses: [status], isStored: () => 'FALSE',
            });
            const statement = { sql: `SELECT j.id FROM ${p}jobs j WHERE j.lane = '${to.name}' AND ${filter}`, params: [] };

            // oxlint-disable-next-line no-await-in-loop -- the same
            await expect(database.query(statement.sql)).resolves.toHaveLength(count);
            // oxlint-disable-next-line no-await-in-loop -- the same
            await expect(rowsReadBy(database, statement)).resolves.toBeLessThan(200);
        }
    });

    test('lanes that use one of the two options or none: a look at some jobs, then the read by the stored status', async () => {
        /** @type {import('./helpers/statements.js').Statement[]} */
        const statements = [];
        const recorded = createSqlane({ adapter: recordingAdapter(testAdapter.adapter, statements), tablePrefix: p });

        await addMany(limitsOnly, Array.from({ length: 300 }, () => ({})));
        await addMany(fairOnly, Array.from({ length: 300 }, (_, n) => ({ g: `g${n % 3}` })));
        await addMany(plain, [{}, {}]);
        await expect(recorded.lanes.stats()).resolves.toMatchObject({ lanes: [
            { lane: 'fair_only', pending: 300, due: 300 }, { lane: 'limits_only', pending: 300, due: 300 },
            { lane: 'plain', pending: 2, due: 2 },
        ] });

        for (const one of [limitsOnly, fairOnly, plain]) {
            // oxlint-disable-next-line no-await-in-loop -- one after the other
            await recorded.lanes.fairGroupStats({ lane: one });
        }

        const reads = statements.map(({ sql }) => sql.slice(sql.lastIndexOf(' FROM '))).filter(sql => sql.includes(`${p}jobs`));

        expect(statements.filter(({ sql }) => sql.includes('of_turns'))).toHaveLength(4);
        expect(reads.filter(sql => sql.includes('concurrency_slots'))).toStrictEqual([]);
        await recorded.close({ deadline: 0 });
    });

    const old = defineLane({ name: 'turns', fairGroup: ({ payload }) => payload.g });

    test.each([
        ['newest', [[old, 300], [lane, 5]]], ['oldest', [[lane, 5], [old, 300]]],
    ])('only the %s jobs of a lane have limits, as around a deploy: they are computed', async (_name, added) => {
        for (const [to, count] of added) {
            // oxlint-disable-next-line no-await-in-loop -- one after the other
            await addMany(to, Array.from({ length: Number(count) }, () => ({ g: 'a' })));
        }

        await hold('customer:a', 2);
        await expect(countsOf('turns')).resolves.toMatchObject({ pending: 300, due: 300, blocked: 5 });
        await expect(sqlane.lanes.fairGroupStats({ lane })).resolves.toMatchObject({
            fairGroups: [{ fairGroup: 'a', pending: 300, due: 300, blocked: 5 }] });
        await expect(listed('blocked')).resolves.toHaveLength(5);
    });

    test('more lanes than one statement asks for: the one with both options is found', async () => {
        for (let n = 0; n < 130; n++) {
            // oxlint-disable-next-line no-await-in-loop -- one after the other
            await add({}, {}, defineLane({ name: `a${n}` }));
        }

        await add({ g: 'a' });
        await hold('shared', 3);
        await expect(countsOf('turns')).resolves.toStrictEqual({ pending: 0, due: 0, blocked: 1, hasOldest: false });
        await expect(countsOf('a129')).resolves.toStrictEqual({ pending: 1, due: 1, blocked: 0, hasOldest: true });
    });

    test('lanes.stats() on a schema without the fair groups works, as before', async () => {
        const older = createSqlane({ adapter: testAdapter.adapter, tablePrefix: `${p}old_` });

        await older.schema.migrate({ targetVersion: '10.1.0' });
        await older.enqueue({ connection: testAdapter.pool, lane: plain, payload: {} });
        await expect(older.lanes.stats()).resolves.toMatchObject({ lanes: [{ lane: 'plain', pending: 1, due: 1 }] });
        await older.close({ deadline: 0 });
    });
});
