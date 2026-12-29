import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, inject, test } from 'vitest';
import {
    createRunner, createSqlane, defineConcurrencyLimit, defineHandler, defineLane, defineSchedule, InvalidParamsError,
    SchemaNotReadyError,
} from '../../src/index.js';
import { resolveDefaults } from '../../src/defaults.js';
import { groupsToRead, orderDueRows, requestGroups } from '../../src/fair_groups.js';
import { chooseRows, shareLanesOfRequests } from '../../src/fair_share.js';
import { buildNewJob } from '../../src/new_job.js';
import { insertScheduledJobsPostgres } from '../../src/store/postgres_schedules.js';
import { createStore } from '../../src/store/store.js';
import { addScheduledJob } from './helpers/schedule_time.js';
import { hookAdapter } from './helpers/hook_adapter.js';
import { planWorkOf, recordingAdapter, rowsReadBy } from './helpers/statements.js';
import { createTestAdapter } from './helpers/test_adapter.js';
import { connectTestDatabase } from '../support/test_database.js';
import { handle, runnerOf } from '../support/runners.js';

/** @type {import('../support/test_database.js').TestDatabaseConnection} */
let database;
/** @type {import('./helpers/test_adapter.js').TestAdapter} */
let testAdapter;
/** @type {import('../../src/types.js').Sqlane<any>} */
let sqlane;

const isPostgres = inject('databaseDialect') === 'postgres';
/** A lease that ended a minute ago */
const PAST_LEASE = isPostgres ? 'now() - interval \'1 minute\'' : 'UTC_TIMESTAMP(3) - INTERVAL 1 MINUTE';
/** The first parameter of a statement */
const PARAM_1 = isPostgres ? '$1' : '?';
/** A global limit of one key, as the column of the dialect stores it */
const ONE_LIMIT_SQL = isPostgres
    ? 'limit_keys = ARRAY[\'k\'], limit_maxes = ARRAY[1]'
    : 'limit_keys = \'["k"]\', limit_maxes = \'[1]\'';

beforeAll(async () => {
    database = await connectTestDatabase();
    testAdapter = createTestAdapter();
    sqlane = createSqlane({ adapter: testAdapter.adapter, tablePrefix: database.tablePrefix });
    await sqlane.schema.migrate();
});

afterAll(async () => {
    await sqlane?.close({ deadline: 0 });
    await testAdapter?.close();
    await database?.close();
});

/**
 * @param {string} id
 * @param {string} [p] The table prefix. Default: the one of the file.
 * @returns {Promise<string | null | undefined>} The stored group of the job; undefined: no such job.
 */
async function groupOf(id, p = database.tablePrefix) {
    const [row] = await database.query(`SELECT fair_group FROM ${p}jobs WHERE id = ${PARAM_1}`, [id]);

    return row && /** @type {string | null} */ (row.fair_group);
}

const convert = defineLane({ name: 'convert', fairGroup: ({ payload }) => payload.queue });

describe('the group at enqueue', () => {
    test('enqueue and enqueueMany write the group of the definition; null: none', async () => {
        const one = await sqlane.enqueue({ connection: testAdapter.pool, lane: convert, payload: { queue: 'backend-1' } });
        const many = await sqlane.enqueueMany({
            connection: testAdapter.pool,
            lane: convert,
            jobs: [
                { payload: { queue: 'backend-2' } },
                { payload: { queue: null } },
                { payload: {} },
            ],
        });

        await expect(groupOf(one.id)).resolves.toBe('backend-1');
        // One after the other: one client of the test database
        const groups = [];

        for (const { id } of many) {
            // oxlint-disable-next-line no-await-in-loop -- one client
            groups.push(await groupOf(id));
        }

        expect(groups).toStrictEqual(['backend-2', null, null]);
    });

    test('a lane without fairGroup: no group', async () => {
        const { id } = await sqlane.enqueue({ connection: testAdapter.pool, lane: defineLane({ name: 'plain' }), payload: { queue: 'x' } });

        await expect(groupOf(id)).resolves.toBeNull();
    });

    test('a duplicate keeps the group of the stored job', async () => {
        const first = await sqlane.enqueue({ connection: testAdapter.pool, lane: convert, payload: { queue: 'a' }, dedupeKey: 'same' });
        const second = await sqlane.enqueue({ connection: testAdapter.pool, lane: convert, payload: { queue: 'b' }, dedupeKey: 'same' });

        expect(second).toStrictEqual({ id: first.id, created: false });
        await expect(groupOf(first.id)).resolves.toBe('a');
    });

    test('the job of a schedule: the group of its payload', async () => {
        const hourly = defineSchedule({ lane: convert, key: 'hourly', timing: { every: '1h' }, payload: { queue: 'cron' } });
        const { id } = await addScheduledJob(sqlane, hourly);

        await expect(groupOf(id)).resolves.toBe('cron');
    });

    test.runIf(isPostgres)('the slots of the scheduler, by their own insert (PostgreSQL)', async () => {
        const job = buildNewJob({
            lane: 'convert',
            definition: convert,
            defaults: resolveDefaults(),
            payload: { queue: 'fired' },
            options: undefined,
            maxPayloadBytes: 1000,
            slot: { at: Date.parse('2026-11-25T00:00:00.000Z'), key: 'k' },
        });

        await insertScheduledJobsPostgres(testAdapter.adapter.queue, database.tablePrefix, [job], {
            enqueueToken: 'fair_groups_test_token_000',
            notifyChannel: null,
        });

        await expect(groupOf(job.id)).resolves.toBe('fired');
    });

    test('a failure job: the group of its failure lane, from the failed job', async () => {
        const failed = defineLane({ name: 'convert_failed', fairGroup: ({ payload }) => payload.job.payload.queue });
        const failing = defineLane({ name: 'convert_once', maxAttempts: 1, failureLane: failed,
            fairGroup: ({ payload }) => payload.queue });
        const runner = runnerOf(sqlane);
        const mount = runner.mount([
            handle(failing, () => {
                throw new Error('broken input');
            }),
            handle(failed, () => {}),
        ]);

        try {
            await sqlane.enqueue({ connection: testAdapter.pool, lane: failing, payload: { queue: 'backend-9' } });
            await runner.drain();
        } finally {
            mount.unmount();
        }

        const rows = await database.query(`SELECT lane, fair_group FROM ${database.tablePrefix}jobs `
            + `WHERE lane IN ('convert_once', 'convert_failed') ORDER BY lane`);

        expect(rows).toStrictEqual([
            { lane: 'convert_failed', fair_group: 'backend-9' },
            { lane: 'convert_once', fair_group: 'backend-9' },
        ]);
    });
});

describe('a schema without 0011_fair_groups', () => {
    /** @type {import('../../src/types.js').Sqlane<any>} */
    let old;

    beforeAll(async () => {
        old = createSqlane({ adapter: testAdapter.adapter, tablePrefix: `${database.tablePrefix}o_` });
        await old.schema.migrate({ targetVersion: '10.0.0' });
    });

    afterAll(async () => {
        await old?.schema.drop();
        await old?.close({ deadline: 0 });
    });

    test('an enqueue with a group: a SchemaNotReadyError that asks for schema.migrate(); nothing added', async () => {
        await expect(old.enqueue({ connection: testAdapter.pool, lane: convert, payload: { queue: 'backend-1' } })).rejects.toThrow(
            new SchemaNotReadyError('enqueue("convert"): a job with a fair group needs the migration 0011_fair_groups: '
                + 'run schema.migrate()', { reason: 'missing_migrations' }),
        );
        await expect(database.query(`SELECT id FROM ${database.tablePrefix}o_jobs`)).resolves.toStrictEqual([]);
    });

    test('an enqueue with a null group, and a lane without fairGroup: they work', async () => {
        await expect(old.enqueue({
            connection: testAdapter.pool,
            lane: convert,
            payload: { queue: null },
        })).resolves.toMatchObject({ created: true });
        await expect(old.enqueue({ connection: testAdapter.pool, lane: defineLane({ name: 'plain' }), payload: {} }))
            .resolves.toMatchObject({ created: true });
    });

    test('enqueueMany with one grouped job: a SchemaNotReadyError, nothing added', async () => {
        await expect(old.enqueueMany({
            connection: testAdapter.pool,
            lane: convert,
            jobs: [
                { payload: { queue: null }, dedupeKey: 'many-1' },
                { payload: { queue: 'backend-2' }, dedupeKey: 'many-2' },
            ],
        })).rejects.toThrow(new SchemaNotReadyError('enqueue("convert"): a job with a fair group needs the migration '
            + '0011_fair_groups: run schema.migrate()', { reason: 'missing_migrations' }));
        await expect(database.query(`SELECT id FROM ${database.tablePrefix}o_jobs WHERE id LIKE 'convert:many-%'`))
            .resolves.toStrictEqual([]);
    });
});

/** @type {number} */
let prefixCount = 0;

/**
 * @returns {Promise<{ p: string, sqlane: import('../../src/types.js').Sqlane<any>,
 *     store: import('../../src/store/store.js').Store }>} Fresh tables, migrated.
 */
async function freshTables() {
    prefixCount++;

    const p = `${database.tablePrefix}${prefixCount}_`;
    const fresh = createSqlane({ adapter: testAdapter.adapter, tablePrefix: p });

    await fresh.schema.migrate();

    return { p, sqlane: fresh, store: createStore(testAdapter.adapter, p) };
}

/**
 * @param {number} secondsAgo
 * @returns {Date}
 */
const ago = secondsAgo => new Date(Date.now() - (secondsAgo * 1000));

/**
 * Enqueues jobs of a grouped lane, oldest first.
 * @param {import('../../src/types.js').Sqlane<any>} on
 * @param {string | null} queue The group.
 * @param {number} count
 * @param {{ secondsAgo?: number, delay?: string }} [when] Default: due 100 s ago, then 1 s apart.
 * @returns {Promise<string[]>} Their ids.
 */
async function enqueueGroup(on, queue, count, { secondsAgo = 100, delay } = {}) {
    const items = Array.from({ length: count }, (_, at) => ({
        payload: { queue },
        ...(delay ? { delay } : { runAt: ago(secondsAgo - (at / 1000)) }),
    }));
    /** @type {string[]} */
    const ids = [];

    for (let start = 0; start < items.length; start += 500) {
        // oxlint-disable-next-line no-await-in-loop -- one chunk after the other: the order of the ids
        ids.push(...(await on.enqueueMany({
            connection: testAdapter.pool,
            lane: convert,
            jobs: items.slice(start, start + 500),
        })).map(r => r.id));
    }

    return ids;
}

/**
 * A claim of due jobs, as the runner makes it: the requests of the grouped lanes from their due groups, and on MySQL
 * and MariaDB its choice among the locked rows.
 * @param {import('../../src/store/store.js').Store} store
 * @param {{ name: string, maxJobs: number, dueGroups?: (string | null)[], running?: number,
 *     groupRunning?: Record<string, number> }[]} lanes Without dueGroups: a plain lane.
 * @param {{ free?: number, lockToken?: string }} [options]
 * @returns {Promise<import('../../src/store/store.js').ClaimDueResult>}
 */
function claimLanes(store, lanes, { free = 100, lockToken = 'TOKEN1' } = {}) {
    /** @type {import('../../src/store/store.js').DueRequest[]} */
    const requests = lanes.map(({ name, maxJobs, dueGroups, running = 0, groupRunning = {} }, tie) => ({
        name,
        maxJobs,
        running,
        weight: 1,
        limits: [],
        tie,
        ...(dueGroups && { groups: requestGroups({
            dueGroups,
            runningOf: group => groupRunning[String(group)] ?? 0,
            pointer: null,
            maxJobs,
        }) }),
    }));

    return store.claimDue({
        requests,
        limitRooms: [],
        free,
        lockToken,
        lockedBy: `test:${lockToken}`,
        leaseMs: 240_000,
        // MySQL and MariaDB: the choice of the runner (dispatcher.js)
        choose: (locked) => {
            const rows = orderDueRows(locked, requests);

            return requests.length === 1
                ? rows.slice(0, requests[0].maxJobs)
                : chooseRows({
                    rows,
                    lanes: shareLanesOfRequests(requests.map((_, index) => ({ index })), requests, []),
                    free,
                    base: 0,
                    size: requests.length,
                }).chosen;
        },
    });
}

describe('the store: the groups of a lane and their claim', () => {
    test('probeGroups: each group with pending jobs, and when its oldest is due; the null group too', async () => {
        const { sqlane: on, store } = await freshTables();

        await enqueueGroup(on, 'a', 30);
        await enqueueGroup(on, 'b', 2, { secondsAgo: 50 });
        await enqueueGroup(on, null, 1, { secondsAgo: 10 });
        await enqueueGroup(on, 'later', 2, { delay: '1h' });

        const rows = await store.probeGroups([
            { name: 'convert', after: null, most: null }, { name: 'other', after: 'b', most: 5 },
        ]);
        const byGroup = Object.fromEntries(rows.map(row => [String(row.group), row.delayMs]));

        expect(rows.map(row => row.lane)).toStrictEqual(['convert', 'convert', 'convert', 'convert']);
        expect(Object.keys(byGroup).toSorted()).toStrictEqual(['a', 'b', 'later', 'null']);
        expect(byGroup.a).toBeLessThanOrEqual(-99_000);
        expect(byGroup.b).toBeLessThanOrEqual(-49_000);
        expect(byGroup.null).toBeLessThanOrEqual(-9000);
        expect(byGroup.later).toBeGreaterThan(3_500_000);
    });

    test('a backlog of 2,000 in one group: one slot goes to each group in turn, not to the oldest jobs', async () => {
        const { sqlane: on, store } = await freshTables();
        const a = await enqueueGroup(on, 'a', 2000, { secondsAgo: 1000 });
        const [b] = await enqueueGroup(on, 'b', 1, { secondsAgo: 10 });
        const [n] = await enqueueGroup(on, null, 1, { secondsAgo: 5 });
        const { jobs, limited } = await claimLanes(store, [{ name: 'convert', maxJobs: 3, dueGroups: ['a', 'b', null] }]);

        expect(jobs.map(job => job.id).toSorted()).toStrictEqual([a[0], b, n].toSorted());
        expect(jobs.map(job => job.fairGroup).toSorted()).toStrictEqual(['a', 'b', null].toSorted());
        expect(limited).toStrictEqual([]);
    });

    test('the claim of a grouped lane reads jobs.reply_lane: the lane of the address, or null', async () => {
        const { sqlane: on, store } = await freshTables();
        const replyTo = { lane: defineLane({ name: 'convert_done' }), correlation: null };
        const a = await on.enqueue({ connection: testAdapter.pool, lane: convert, payload: { queue: 'a' }, runAt: ago(20), replyTo });
        const [b] = await enqueueGroup(on, 'b', 1, { secondsAgo: 10 });
        const { jobs } = await claimLanes(store, [{ name: 'convert', maxJobs: 2, dueGroups: ['a', 'b'] }]);

        expect(jobs.map(job => [job.id, job.replyLane])).toStrictEqual([[a.id, 'convert_done'], [b, null]]);
    });

    test('one grouped lane, 1 slot, 3 groups: exactly 1 job, of the first group', async () => {
        const { sqlane: on, store } = await freshTables();

        await enqueueGroup(on, 'a', 5);
        await enqueueGroup(on, 'b', 5);
        await enqueueGroup(on, 'c', 5);

        const { jobs } = await claimLanes(store, [{ name: 'convert', maxJobs: 1, dueGroups: ['a', 'b', 'c'] }], {
            free: 1,
        });

        expect(jobs.map(job => job.fairGroup)).toStrictEqual(['a']);
    });

    test('a group with jobs running here comes after the others', async () => {
        const { sqlane: on, store } = await freshTables();

        await enqueueGroup(on, 'a', 5, { secondsAgo: 200 });
        await enqueueGroup(on, 'b', 5);

        const { jobs } = await claimLanes(store, [{
            name: 'convert', maxJobs: 3, dueGroups: ['a', 'b'], groupRunning: { a: 2 },
        }], { free: 3 });

        expect(jobs.map(job => job.fairGroup).toSorted()).toStrictEqual(['a', 'b', 'b']);
    });

    test('a grouped lane and a plain lane in one claim keep their lane shares', async () => {
        const { sqlane: on, store } = await freshTables();

        await enqueueGroup(on, 'a', 10);
        await enqueueGroup(on, 'b', 10);
        await on.enqueueMany({
            connection: testAdapter.pool,
            lane: defineLane({ name: 'plain' }),
            jobs: Array.from({ length: 10 }, () => ({
                payload: {},
                runAt: ago(300),
            })),
        });

        const { jobs } = await claimLanes(store, [
            { name: 'convert', maxJobs: 4, dueGroups: ['a', 'b'] },
            { name: 'plain', maxJobs: 4 },
        ], { free: 4 });
        const lanes = jobs.map(job => job.lane);

        expect(lanes.filter(lane => lane === 'convert')).toHaveLength(2);
        expect(lanes.filter(lane => lane === 'plain')).toHaveLength(2);
        expect(jobs.filter(job => job.lane === 'convert').map(job => job.fairGroup).toSorted()).toStrictEqual(['a', 'b']);
    });

    test('concurrent claims never take the same job; rounds of them take every job of the groups', async () => {
        const { sqlane: on, store } = await freshTables();
        const ids = [...(await enqueueGroup(on, 'a', 20)), ...(await enqueueGroup(on, 'b', 20))];
        /** @type {string[]} */
        const claimed = [];

        // A grouped claim locks a few rows of each group: concurrent ones skip each other's, and the next round claims
        for (let round = 0; round < 20; round++) {
            // oxlint-disable-next-line no-await-in-loop -- one round of concurrent claims after the other
            const claims = await Promise.all(['T1', 'T2', 'T3', 'T4'].map(token => claimLanes(store, [{
                name: 'convert', maxJobs: 10, dueGroups: ['a', 'b'],
            }], { lockToken: `${token}R${round}`, free: 10 })));

            claimed.push(...claims.flatMap(claim => claim.jobs.map(job => job.id)));
        }

        expect(new Set(claimed).size).toBe(claimed.length);
        expect(claimed.toSorted()).toStrictEqual(ids.toSorted());
    });

    test('a paused lane: nothing claimed', async () => {
        const { sqlane: on, store } = await freshTables();

        await enqueueGroup(on, 'a', 3);
        await on.lanes.pauseGlobally({ connection: testAdapter.pool, lane: convert });

        await expect(claimLanes(store, [{ name: 'convert', maxJobs: 3, dueGroups: ['a'] }]))
            .resolves.toMatchObject({ jobs: [] });
    });

    test('a job past its maxStalls is claimed in its group, as a turn of the group', async () => {
        const { p, sqlane: on, store } = await freshTables();
        const [stalled] = await enqueueGroup(on, 'a', 1);

        await database.query(`UPDATE ${p}jobs SET stalls = 3, max_stalls = 2 WHERE id = ${PARAM_1}`, [stalled]);

        await expect(claimLanes(store, [{ name: 'convert', maxJobs: 1, dueGroups: ['a'] }]))
            .resolves.toMatchObject({ jobs: [{ id: stalled, fairGroup: 'a', stalls: 3 }] });
    });

    test('a row with global limits in a grouped lane: not taken, its lane reported as limited', async () => {
        const { p, sqlane: on, store } = await freshTables();
        const [keyed] = await enqueueGroup(on, 'a', 1);

        await database.query(`UPDATE ${p}jobs SET ${ONE_LIMIT_SQL} WHERE id = ${PARAM_1}`, [keyed]);

        await expect(claimLanes(store, [{ name: 'convert', maxJobs: 1, dueGroups: ['a'] }]))
            .resolves.toMatchObject({ jobs: [], limited: ['convert'] });
    });

    test('the plain claims return the group of the row', async () => {
        const { sqlane: on, store } = await freshTables();

        await enqueueGroup(on, 'a', 1);

        await expect(claimLanes(store, [{ name: 'convert', maxJobs: 1 }]))
            .resolves.toMatchObject({ jobs: [{ fairGroup: 'a' }] });
    });

    test('the claim of the lanes with global limits returns the group of the row', async () => {
        const { sqlane: on, store } = await freshTables();
        const [id] = await enqueueGroup(on, 'a', 1);

        await expect(store.claim({
            candidateIds: [id],
            fullIds: [],
            lockToken: 'TOKEN1',
            lockedBy: 'test:TOKEN1',
            leaseMs: 240_000,
            pick: locked => locked,
        })).resolves.toMatchObject({ jobs: [{ id, fairGroup: 'a' }] });
    });

    test('the recovery read returns the group of a stale job: the stalled event has it', async () => {
        const { p, sqlane: on, store } = await freshTables();
        const [id] = await enqueueGroup(on, 'a', 1);
        await database.query(`UPDATE ${p}jobs SET status = 'running', lock_token = 'T', locked_until = ${PAST_LEASE} `
            + `WHERE id = ${PARAM_1}`, [id]);

        await expect(store.findRecoveryWork(10)).resolves.toMatchObject({
            stale: [{ id, lane: 'convert', fairGroup: 'a' }],
        });
    });

    test.runIf(isPostgres)('PostgreSQL: the groups left with locked rows, for the pointer', async () => {
        const { sqlane: on, store } = await freshTables();

        await enqueueGroup(on, 'a', 3, { secondsAgo: 200 });
        await enqueueGroup(on, 'b', 3);

        const { jobs, leftGroups } = await claimLanes(store, [{ name: 'convert', maxJobs: 1, dueGroups: ['a', 'b'] }], {
            free: 1,
        });

        expect(jobs.map(job => job.fairGroup)).toStrictEqual(['a']);
        expect(leftGroups?.get('convert')?.toSorted()).toStrictEqual(['a', 'b']);
    });
});

/**
 * A seeded random generator (LCG), as in the unit tests.
 * @param {number} seed
 * @returns {() => number} In [0, 1).
 */
function seeded(seed) {
    let state = seed;

    return () => {
        state = ((state * 1_103_515_245) + 12_345) % (2 ** 31);

        return state / (2 ** 31);
    };
}

/**
 * One random claim of 2–4 lanes, grouped or plain, with running counts, weights, local limits and caps. The claim must
 * take the jobs that the runner's choice takes on the rows that it locks: the oldest `maxJobs` due jobs of a plain
 * lane,
 * of each requested group of a grouped lane; the rows of a grouped lane in the order of its groups, cut at its maxJobs.
 * @param {import('../../src/types.js').Sqlane<any>} on
 * @param {import('../../src/store/store.js').Store} store
 * @param {() => number} random
 * @param {number} round
 * @returns {Promise<object[]>} The case if the jobs differ.
 */
async function compareGroupedChoice(on, store, random, round) {
    const int = (/** @type {number} */ max) => Math.floor(random() * (max + 1));
    const count = 2 + int(2);
    /** @type {{ id: string, lane: string, fairGroup: string | null }[]} */
    const rows = [];
    /** @type {import('../../src/store/store.js').DueRequest[]} */
    const requests = [];

    for (let index = 0; index < count; index++) {
        const name = `q${round}_${index}`;
        const grouped = random() < 0.6;
        const lane = defineLane({ name, ...(grouped && { fairGroup: ({ payload }) => payload.g }) });
        const groupNames = grouped ? ['a', 'b', 'c', null].slice(0, 1 + int(3)) : [null];
        const maxJobs = 1 + int(4);
        /** @type {Map<string | null, string[]>} */
        const idsByGroup = new Map();

        for (const group of groupNames) {
            const due = int(5);
            const jobs = Array.from({ length: due }, (_, k) => ({
                payload: { g: group },
                runAt: ago(100 - k - int(50)),
            }));
            // oxlint-disable-next-line no-await-in-loop -- the jobs of each group in order
            const results = await on.enqueueMany({ connection: testAdapter.pool, lane, jobs });
            const byRunAt = results.map((result, at) => ({ id: result.id, at: jobs[at].runAt.getTime() }))
                .toSorted((x, y) => x.at - y.at || (x.id < y.id ? -1 : 1));

            idsByGroup.set(group, byRunAt.map(row => row.id));
        }

        const dueGroups = groupNames.filter(group => /** @type {string[]} */ (idsByGroup.get(group)).length);
        /** @type {Record<string, number>} */
        const groupRunning = Object.fromEntries(groupNames.map(group => [String(group), int(2)]));
        const groups = requestGroups({
            dueGroups, runningOf: group => groupRunning[String(group)], pointer: null, maxJobs,
        });

        if (grouped && !groups.length) {
            continue;
        }

        if (grouped) {
            for (const request of groups) {
                rows.push(...(/** @type {string[]} */ (idsByGroup.get(request.group))).slice(0, request.maxJobs)
                    .map(id => ({ id, lane: name, fairGroup: request.group })));
            }
        } else {
            rows.push(...(/** @type {string[]} */ (idsByGroup.get(null))).slice(0, maxJobs)
                .map(id => ({ id, lane: name, fairGroup: null })));
        }

        requests.push({
            name,
            maxJobs,
            running: int(6),
            weight: [1, 1, 2, 3, 7][int(4)],
            limits: [[], [0], [1], [0, 1]][int(3)],
            tie: requests.length,
            ...(grouped && { groups }),
        });
    }

    const limitRooms = [int(3), int(6)];
    const free = 1 + int(8);
    const lanes = () => shareLanesOfRequests(requests.map((_, index) => ({ index })), requests, limitRooms);
    const ordered = orderDueRows(rows, requests);
    // A grouped lane takes at most its maxJobs, in the order of its groups
    const capped = requests.flatMap(request => ordered.filter(row => row.lane === request.name)
        .slice(0, request.maxJobs));
    const expected = chooseRows({ rows: capped, lanes: lanes(), free, base: 0, size: Math.max(requests.length, 1) })
        .chosen.map(row => row.id);
    const { jobs } = await store.claimDue({
        requests,
        limitRooms,
        free,
        lockToken: `G${round}`,
        lockedBy: `test:G${round}`,
        leaseMs: 240_000,
        choose: locked => chooseRows({
            rows: requests.flatMap(request => orderDueRows(locked, requests).filter(row => row.lane === request.name)
                .slice(0, request.maxJobs)),
            lanes: lanes(),
            free,
            base: 0,
            size: Math.max(requests.length, 1),
        }).chosen,
    });
    const got = jobs.map(job => job.id);

    return expected.toSorted().join(',') === got.toSorted().join(',')
        ? []
        : [{ round, requests, limitRooms, free, expected, got }];
}

test('the choice of a claim with grouped lanes equals the runner\'s choice on the locked rows, on 25 random claims',
    async () => {
        const { sqlane: on, store } = await freshTables();
        const random = seeded(11);
        const mismatches = [];

        for (let round = 0; round < 25; round++) {
            // oxlint-disable-next-line no-await-in-loop -- one claim after the other
            mismatches.push(...(await compareGroupedChoice(on, store, random, round)));
        }

        expect(mismatches).toStrictEqual([]);
    });

describe('the plans of the reads by group, behind a backlog of 2,000 older jobs in another group', () => {
    /** @type {string} */
    let p;

    beforeAll(async () => {
        const fresh = await freshTables();

        p = fresh.p;
        await enqueueGroup(fresh.sqlane, 'big', 2000, { secondsAgo: 1000 });
        await enqueueGroup(fresh.sqlane, 'small', 3);
        await enqueueGroup(fresh.sqlane, null, 3);
        await database.query(isPostgres ? `ANALYZE ${p}jobs` : `ANALYZE TABLE ${p}jobs`);
    });

    test.runIf(isPostgres).each([
        ['a group', 'fair_group = $2', 'small', '\'small\''],
        ['the null group', 'fair_group IS NULL AND $2::text IS NULL', 'null', 'NULL'],
    ])('PostgreSQL, %s: the generic plan reads the group index, no sort, no row filtered', async (_, where, group, arg) => {
        const name = `fair_${group}_${prefixCount}`;

        await database.query('SET plan_cache_mode = force_generic_plan');

        try {
            await database.query(`PREPARE ${name}(text, text, bigint) AS
                SELECT id FROM ${p}jobs
                 WHERE status = 'pending' AND lane = $1 AND ${where} AND run_at <= clock_timestamp()
                 ORDER BY fair_group, run_at, id LIMIT $3 FOR UPDATE SKIP LOCKED`);

            const [{ 'QUERY PLAN': plan }] = await database.query(
                `EXPLAIN (ANALYZE, FORMAT JSON) EXECUTE ${name}('convert', ${arg}, 3)`,
            );
            const text = JSON.stringify(plan);

            expect(text).toContain(`"Index Name":"${p}jobs_pending_group"`);
            expect(text).not.toContain('"Node Type":"Sort"');
            expect(text).not.toMatch(/"Rows Removed by Filter":[1-9]/);
        } finally {
            await database.query(`DEALLOCATE ${name}`);
            await database.query('RESET plan_cache_mode');
        }
    });

    // The orders of dueBranches: the null group without fair_group, which MySQL 8.4 would sort
    test.runIf(!isPostgres).each([
        ['a group', 'j.fair_group = \'small\'', 'j.fair_group, j.run_at, j.id'],
        ['the null group', 'j.fair_group IS NULL', 'j.run_at, j.id'],
    ])('MySQL and MariaDB, %s: the forced group index, no filesort', async (_, where, order) => {
        const [plan] = await database.query(`EXPLAIN SELECT j.id FROM ${p}jobs j FORCE INDEX (${p}jobs_status_lane_group)
             WHERE j.status = 'pending' AND j.lane = 'convert' AND ${where} AND j.run_at <= UTC_TIMESTAMP(3)
             ORDER BY ${order} LIMIT 3 FOR UPDATE SKIP LOCKED`);

        expect(plan.key).toBe(`${p}jobs_status_lane_group`);
        expect(String(plan.Extra)).not.toContain('filesort');
        expect(Number(plan.rows)).toBeLessThan(100);
    });
});

/**
 * @param {() => boolean} condition
 * @param {number} [timeoutMs]
 */
async function waitFor(condition, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;

    while (!condition()) {
        if (Date.now() > deadline) {
            throw new Error('waitFor: timed out');
        }

        // oxlint-disable-next-line no-await-in-loop -- polls
        await sleep(10);
    }
}

/**
 * Handlers that hold their jobs until the test releases them, by group.
 * @returns {{ handler: import('../../src/types.js').Handler, started: string[], running: Record<string, number>,
 *     release: (group: string) => void, releaseAll: () => void }}
 */
function holdingGroups() {
    /** @type {{ group: string, release: () => void }[]} */
    const held = [];
    /** @type {string[]} */
    const started = [];
    /** @type {Record<string, number>} */
    const running = {};

    return {
        started,
        running,
        handler: async ({ job }) => {
            const group = String(job.fairGroup);
            const { promise, resolve } = Promise.withResolvers();

            started.push(group);
            running[group] = (running[group] ?? 0) + 1;
            held.push({ group, release: () => resolve(undefined) });
            await promise;
            running[group]--;
        },
        release: (group) => {
            const at = held.findIndex(job => job.group === group);

            if (at === -1) {
                throw new Error(`holdingGroups: no held job of ${group}`);
            }

            held.splice(at, 1)[0].release();
        },
        releaseAll: () => {
            for (const job of held.splice(0)) {
                job.release();
            }
        },
    };
}

/**
 * @param {readonly string[]} list
 * @param {(value: string) => boolean} matches
 * @returns {number[]} The positions of the values that match.
 */
function positionsOf(list, matches) {
    /** @type {number[]} */
    const positions = [];

    for (const [at, value] of list.entries()) {
        if (matches(value)) {
            positions.push(at);
        }
    }

    return positions;
}

/** With four jobs each, PostgreSQL without statistics takes the wrong index for a read that leaves it the choice */
const MANY_GROUPS = Array.from({ length: 5000 }, (_, at) => `g${String(at).padStart(4, '0')}`);

/** The groups of the jobs of a lane, and their delay. One more group has 30 due jobs */
const BIG_LANES = {
    'due groups': { queues: [1, 2, 3, 4].flatMap(() => MANY_GROUPS), delay: 0 },
    'delayed groups': { queues: MANY_GROUPS, delay: '1h' },
    'jobs without a group': { queues: Array.from({ length: 20_000 }, () => null), delay: 0 },
};
const BIG_LANE_NAMES = /** @type {(keyof typeof BIG_LANES)[]} */ (Object.keys(BIG_LANES));

/**
 * The last read of the groups of a runner with 2 slots that ran 20 jobs of a big lane.
 * @param {string} p
 * @param {import('../../src/types.js').Sqlane<any>} on
 * @param {keyof typeof BIG_LANES} lane
 * @returns {Promise<import('./helpers/statements.js').Statement>}
 */
async function lastReadOfGroups(p, on, lane) {
    const { queues, delay } = BIG_LANES[lane];

    for (let at = 0; at < queues.length; at += 1000) {
        // oxlint-disable-next-line no-await-in-loop -- one batch after the other
        await on.enqueueMany({
            connection: testAdapter.pool,
            lane: convert,
            jobs: queues.slice(at, at + 1000).map(queue => ({ payload: { queue }, delay })),
        });
    }

    await enqueueGroup(on, 'g1000x', 30);

    /** @type {import('./helpers/statements.js').Statement[]} */
    const statements = [];
    const recorded = createSqlane({ adapter: recordingAdapter(testAdapter.adapter, statements), tablePrefix: p });
    const runner = createRunner({ sqlane: recorded, localMaxConcurrency: 2 });
    let done = 0;

    runner.mount([defineHandler({
        lane: convert,
        handler: () => {
            done++;
        },
    })]);
    await runner.start();
    await waitFor(() => done >= 20);
    await recorded.close({ deadline: '5s' });

    const reads = statements.filter(({ sql }) => sql.includes('fair_group') && sql.includes('delay_ms')
        && !sql.includes('SKIP LOCKED'));

    expect(reads.length).toBeGreaterThan(5);

    return /** @type {import('./helpers/statements.js').Statement} */ (reads.at(-1));
}

const analyze = (/** @type {string} */ p) => `ANALYZE ${p}jobs`;
const nothing = () => 'SELECT 1';

describe('what the read of the groups reads, in a lane with 5,000 groups, or a big backlog without groups', () => {
    /** Tens per slot, counted at each node of a plan; a read of all the groups gives 5,000 at least */
    const MOST_ROWS = 1000;
    /** PostgreSQL: a plan does not count the index entries that it skips. 20,000 of them are 190 blocks */
    const MOST_BLOCKS = 150;
    /** PostgreSQL: `jit_above_cost`. Above it, each run of the statement compiles its expressions, for tens of ms */
    const JIT_COST = 100_000;

    test.runIf(isPostgres).each([
        // As autovacuum leaves a queue that drained; the tables of a test have no statistics before it runs
        { statistics: 'none', empty: nothing, full: nothing },
        { statistics: 'of the empty table', empty: analyze, full: nothing },
        { statistics: 'fresh', empty: nothing, full: analyze },
    ].flatMap(each => BIG_LANE_NAMES.map(lane => ({ ...each, lane }))))('postgres, statistics: $statistics, $lane: each plan, custom and generic, reads a few', async ({
        empty, full, lane,
    }) => {
        const { p, sqlane: on } = await freshTables();

        await database.query(`ALTER TABLE ${p}jobs SET (autovacuum_enabled = false)`);
        await database.query(empty(p));

        const read = await lastReadOfGroups(p, on, lane);

        await database.query(full(p));

        for (const mode of /** @type {const} */ (['force_custom_plan', 'force_generic_plan'])) {
            // oxlint-disable-next-line no-await-in-loop -- one plan after the other
            const { rows, blocks, cost } = await planWorkOf(database, read, mode);

            // Soft: a failure shows each plan that reads too much
            expect.soft(rows, `${mode}, rows`).toBeLessThan(MOST_ROWS);
            expect.soft(blocks, `${mode}, blocks`).toBeLessThan(MOST_BLOCKS);
            expect.soft(cost, `${mode}, cost`).toBeLessThan(JIT_COST);
        }
    }, 60_000);

    test.runIf(!isPostgres).each(BIG_LANE_NAMES)('mysql, mariadb, %s', async (lane) => {
        const { p, sqlane: on } = await freshTables();

        await expect(rowsReadBy(database, await lastReadOfGroups(p, on, lane))).resolves.toBeLessThan(MOST_ROWS);
    }, 60_000);
});

/**
 * A lane of random groups: how many, the share with delayed jobs only, the jobs of each, and jobs without a group.
 * @param {import('../../src/types.js').Sqlane<any>} on
 * @param {string} name
 * @param {() => number} random
 */
async function seedRandomLane(on, name, random) {
    const pick = (/** @type {any[]} */ list) => list[Math.floor(random() * list.length)];
    const groups = pick([1, 5, 40, 200]);
    const delayedShare = pick([0, 0.5, 0.9, 1]);
    const most = pick([1, 3, 20]);
    const jobs = [];

    for (let at = 0; at < groups; at++) {
        const queue = at || random() < 0.5 ? `g${String(Math.floor(random() * 1000)).padStart(3, '0')}` : null;
        const dueCount = random() < delayedShare ? 0 : 1 + Math.floor(random() * most);
        const delayedCount = dueCount ? Math.floor(random() * 3) : 1;

        jobs.push(
            ...Array.from({ length: dueCount }, () => ({ payload: { queue }, runAt: ago(10 + (random() * 100)) })),
            ...Array.from({ length: delayedCount }, () => ({
                payload: { queue }, runAt: ago(-600 - Math.floor(random() * 1000)),
            })),
        );
    }

    await on.enqueueMany({
        connection: testAdapter.pool,
        lane: defineLane({ name, fairGroup: ({ payload }) => payload.queue }),
        jobs: jobs.slice(0, 1000),
    });
}

/**
 * @param {string} p
 * @param {string} lane
 * @returns {Promise<{ due: (string | null)[], nextMs: number }>} By a read of all the groups of the lane: the due ones,
 *     and the delay of its next job.
 */
async function readAllGroups(p, lane) {
    const rows = await database.query(`
        SELECT fair_group, ${isPostgres
            ? '(EXTRACT(EPOCH FROM MIN(run_at) - clock_timestamp()) * 1000)::bigint'
            : 'TIMESTAMPDIFF(MICROSECOND, UTC_TIMESTAMP(3), MIN(run_at)) DIV 1000'} AS delay
          FROM ${p}jobs WHERE status = 'pending' AND lane = ${PARAM_1} GROUP BY fair_group
    `, [lane]);

    return {
        due: rows.filter(row => Number(row.delay) <= 0).map(row => /** @type {string | null} */ (row.fair_group)),
        nextMs: Math.min(...rows.map(row => Number(row.delay))),
    };
}

/**
 * One claim of each lane, with a random pointer, slots and running groups: its requests from the next groups that the
 * store reads, and from all the groups.
 * @param {import('../../src/store/store.js').Store} store
 * @param {Map<string, Awaited<ReturnType<typeof readAllGroups>>>} lanes
 * @param {() => number} random
 * @param {number} round The first one reads all the groups, as the first claim of a lane.
 * @returns {Promise<object[]>} The cases that differ.
 */
async function compareNextGroups(store, lanes, random, round) {
    const int = (/** @type {number} */ most) => Math.floor(random() * (most + 1));
    const cases = [...lanes].map(([name, all]) => {
        const maxJobs = 1 + int([0, 3, 30][round % 3]);
        const running = new Map(all.due.filter(() => random() < 0.2).map(group => [group, 1 + int(2)]));
        const pointers = [null, '!', '~', 'g500', ...all.due];

        return { name, all, maxJobs, running, after: pointers[int(pointers.length - 1)] };
    });
    const rows = await store.probeGroups(cases.map(({ name, after, maxJobs, running }) => (
        { name, after, most: round ? groupsToRead(maxJobs, running.size) : null })));

    return cases.flatMap(({ name, all, maxJobs, running, after }) => {
        const found = rows.filter(row => row.lane === name);
        const due = found.filter(row => row.delayMs <= 0).map(row => row.group);
        const [got, expected] = [due, all.due].map(dueGroups => JSON.stringify(requestGroups({
            dueGroups, runningOf: group => running.get(group) ?? 0, pointer: after, maxJobs,
        })));
        const twice = new Set(found.map(row => row.group)).size < found.length;
        // Without a due group, the lowest delay is the time of the next turn
        const late = !due.length && Math.abs(Math.min(...found.map(row => row.delayMs)) - all.nextMs) > 5000;

        return got === expected && !twice && !late
            ? []
            : [{ name, after, maxJobs, running, got, expected, twice, late }];
    });
}

test.each(Array.from({ length: 10 }, (_, seed) => seed))('the next groups give the requests that all the groups give, '
    + 'on 4 random lanes, 12 claims each: seed %i', async (seed) => {
    const { p, sqlane: on, store } = await freshTables();
    const random = seeded((seed * 7919) + 1);
    /** @type {Map<string, Awaited<ReturnType<typeof readAllGroups>>>} */
    const lanes = new Map();
    const mismatches = [];

    for (const lane of ['r0', 'r1', 'r2', 'r3']) {
        // oxlint-disable-next-line no-await-in-loop -- one lane after the other
        await seedRandomLane(on, lane, random);
        // oxlint-disable-next-line no-await-in-loop -- one client
        lanes.set(lane, await readAllGroups(p, lane));
    }

    for (let round = 0; round < 12; round++) {
        // oxlint-disable-next-line no-await-in-loop -- one read after the other
        mismatches.push(...await compareNextGroups(store, lanes, random, round));
    }

    expect(mismatches).toStrictEqual([]);
});

const noop = () => {};

describe('the runner: a lane with fair groups', () => {
    /** @type {import('../../src/types.js').Sqlane<any>[]} */
    let instances = [];

    afterEach(async () => {
        await Promise.all(instances.map(instance => instance.close({ deadline: 0, mode: 'abandon' })));
        instances = [];
    });

    /**
     * An instance on a table prefix, its tie pointers at the first lane and the first group.
     * @param {string} p
     * @param {string} [pollInterval]
     * @returns {import('../../src/types.js').Sqlane<any>}
     */
    function instanceOn(p, pollInterval = '100ms') {
        const instance = createSqlane(/** @type {any} */ ({
            adapter: testAdapter.adapter,
            tablePrefix: p,
            pollInterval,
            timings: { leaseMs: 5000, renewIntervalMs: 500, recoveryIntervalMs: 500, random: () => 0 },
        }));

        instances.push(instance);

        return instance;
    }

    /**
     * @param {{ localMaxConcurrency: number, pollInterval?: string,
     *     logger?: import('../../src/types.js').Logger }} options
     * @returns {Promise<{ p: string, sqlane: import('../../src/types.js').Sqlane<any>,
     *     runner: ReturnType<typeof createRunner> }>}
     */
    async function freshRunner({ localMaxConcurrency, pollInterval, logger }) {
        prefixCount++;

        const p = `${database.tablePrefix}${prefixCount}_`;
        const instance = instanceOn(p, pollInterval);

        await instance.schema.migrate();

        return { p, sqlane: instance, runner: createRunner({ sqlane: instance, localMaxConcurrency, logger }) };
    }

    /**
     * A runner, not started, of a lane with 150 groups with delayed jobs only.
     * @param {number} localMaxConcurrency
     * @returns {Promise<{ sqlane: import('../../src/types.js').Sqlane<any>, runner: ReturnType<typeof createRunner>,
     *     started: string[] }>} `started`: the groups of the started jobs.
     */
    async function runnerBehindDelayed(localMaxConcurrency) {
        const { sqlane: on, runner } = await freshRunner({ localMaxConcurrency, pollInterval: '1m' });
        /** @type {string[]} */
        const started = [];

        await on.enqueueMany({
            connection: testAdapter.pool,
            lane: convert,
            jobs: Array.from({ length: 150 }, (_, at) => ({
                payload: { queue: `m${String(at).padStart(3, '0')}` }, delay: '1h',
            })),
        });
        runner.mount([defineHandler({
            lane: convert,
            handler: ({ job }) => {
                started.push(String(job.fairGroup));
            },
        })]);

        return { sqlane: on, runner, started };
    }

    test('one slot, a backlog of 200 in one group: the groups take turns (Behavior 5)', async () => {
        const { sqlane: on, runner } = await freshRunner({ localMaxConcurrency: 1 });
        /** @type {string[]} */
        const started = [];

        await enqueueGroup(on, 'a', 200, { secondsAgo: 1000 });
        await enqueueGroup(on, 'b', 3);
        await enqueueGroup(on, 'c', 3);
        runner.mount([defineHandler({
            lane: convert,
            handler: ({ job }) => {
                started.push(String(job.fairGroup));
            },
        })]);
        await runner.start();
        await waitFor(() => started.length >= 9);

        expect(started.slice(0, 9)).toStrictEqual(['a', 'b', 'c', 'a', 'b', 'c', 'a', 'b', 'c']);
    });

    test('a lane unmounted during its first read of the groups draws a new start at the next mount', async () => {
        const { p, sqlane: on } = await freshRunner({ localMaxConcurrency: 1 });
        const { adapter, afterStatement } = hookAdapter(testAdapter.adapter);
        let drawn = 0;
        const instance = createSqlane(/** @type {any} */ ({
            adapter, tablePrefix: p, pollInterval: '100ms', timings: { random: () => drawn },
        }));
        const runner = createRunner({ sqlane: instance, localMaxConcurrency: 1 });
        const jobs = holdingGroups();
        const handler = defineHandler({ lane: convert, handler: jobs.handler });
        const mount = runner.mount([handler]);

        instances.push(instance);
        await enqueueGroup(on, 'a', 3);
        await enqueueGroup(on, 'b', 3);
        await enqueueGroup(on, 'c', 3);
        // The read of the groups, not the claim
        afterStatement(/^(?![\s\S]*SKIP LOCKED)[\s\S]*fair_group[\s\S]*delay_ms/, () => mount.unmount());
        await runner.start();
        await waitFor(() => jobs.started.length === 1);
        // Of three groups, the second
        drawn = 0.5;
        runner.mount([handler]);
        jobs.releaseAll();
        await waitFor(() => jobs.started.length === 2);
        jobs.releaseAll();

        expect(jobs.started).toStrictEqual(['a', 'b']);
    });

    test('ten slots: the jobs without a group get as many slots as a named group', async () => {
        const { sqlane: on, runner } = await freshRunner({ localMaxConcurrency: 10 });
        const jobs = holdingGroups();

        await enqueueGroup(on, 'a', 20);
        await enqueueGroup(on, null, 20);
        runner.mount([defineHandler({ lane: convert, handler: jobs.handler })]);
        await runner.start();
        await waitFor(() => jobs.started.length === 10);

        expect(jobs.running).toStrictEqual({ a: 5, null: 5 });
        jobs.releaseAll();
    });

    test('two slots: the fewest running first; a group that was alone keeps its slots until its jobs end', async () => {
        const { sqlane: on, runner } = await freshRunner({ localMaxConcurrency: 2 });
        const jobs = holdingGroups();

        runner.mount([defineHandler({ lane: convert, handler: jobs.handler })]);
        await enqueueGroup(on, 'a', 10);
        await runner.start();
        await waitFor(() => jobs.started.length === 2);
        expect(jobs.running).toStrictEqual({ a: 2 });

        await enqueueGroup(on, 'b', 10);
        jobs.release('a');
        await waitFor(() => jobs.started.length === 3);
        expect(jobs.running).toStrictEqual({ a: 1, b: 1 });

        jobs.release('b');
        await waitFor(() => jobs.started.length === 4);
        expect(jobs.started.at(-1)).toBe('b');
        jobs.release('a');
        await waitFor(() => jobs.started.length === 5);
        expect(jobs.started.at(-1)).toBe('a');
        expect(jobs.running).toStrictEqual({ a: 1, b: 1 });
        jobs.releaseAll();
    });

    test('two runners: every small group finishes before half of the big backlog', async () => {
        const { p, sqlane: on, runner } = await freshRunner({ localMaxConcurrency: 1 });
        const second = createRunner({ sqlane: instanceOn(p), localMaxConcurrency: 1 });
        /** @type {string[]} */
        const done = [];
        const handler = defineHandler({
            lane: convert,
            handler: async ({ job }) => {
                await sleep(2);
                done.push(String(job.fairGroup));
            },
        });

        await enqueueGroup(on, 'big', 60, { secondsAgo: 1000 });

        for (const group of ['s1', 's2', 's3', 's4', 's5']) {
            // oxlint-disable-next-line no-await-in-loop -- a few groups
            await enqueueGroup(on, group, 2);
        }

        runner.mount([handler]);
        second.mount([handler]);
        await Promise.all([runner.start(), second.start()]);
        await waitFor(() => done.length >= 70, 20_000);

        const big = positionsOf(done, group => group === 'big');
        const small = positionsOf(done, group => group !== 'big');

        expect(small).toHaveLength(10);
        expect(Math.max(...small)).toBeLessThan(big[29]);
    });

    test('one slot, a grouped lane and a plain lane: the lanes take turns (one share per lane)', async () => {
        const { sqlane: on, runner } = await freshRunner({ localMaxConcurrency: 1 });
        const plain = defineLane({ name: 'plain' });
        /** @type {string[]} */
        const started = [];

        await enqueueGroup(on, 'a', 10);
        await enqueueGroup(on, 'b', 10);
        await on.enqueueMany({
            connection: testAdapter.pool,
            lane: plain,
            jobs: Array.from({ length: 20 }, () => ({ payload: {} })),
        });
        runner.mount([
            defineHandler({
                lane: convert,
                handler: () => {
                    started.push('convert');
                },
            }),
            defineHandler({
                lane: plain,
                handler: () => {
                    started.push('plain');
                },
            }),
        ]);
        await runner.start();
        await waitFor(() => started.length >= 10);

        expect(started.slice(0, 10).filter(lane => lane === 'convert')).toHaveLength(5);
    });

    test('two grouped lanes, two slots: both keep starting', async () => {
        const { sqlane: on, runner } = await freshRunner({ localMaxConcurrency: 2 });
        const other = defineLane({ name: 'other', fairGroup: ({ payload }) => payload.queue });
        /** @type {string[]} */
        const started = [];

        await enqueueGroup(on, 'a', 20);
        await on.enqueueMany({
            connection: testAdapter.pool,
            lane: other,
            jobs: Array.from({ length: 20 }, (_, at) => ({
                payload: { queue: `g${at % 3}` },
            })),
        });
        runner.mount([
            defineHandler({
                lane: convert,
                handler: () => {
                    started.push('convert');
                },
            }),
            defineHandler({
                lane: other,
                handler: () => {
                    started.push('other');
                },
            }),
        ]);
        await runner.start();
        await waitFor(() => started.length >= 20);

        expect(started.slice(0, 20).filter(lane => lane === 'convert').length).toBeGreaterThanOrEqual(8);
        expect(started.slice(0, 20).filter(lane => lane === 'other').length).toBeGreaterThanOrEqual(8);
    });

    test('a grouped lane under a local limit, beside a plain lane, 4 slots: never above its limit', async () => {
        const { sqlane: on, runner } = await freshRunner({ localMaxConcurrency: 4 });
        const one = defineConcurrencyLimit({ name: 'one', max: 1 });
        const plain = defineLane({ name: 'plain' });
        const jobs = holdingGroups();
        /** @type {number[]} */
        const convertRunning = [];
        let convertNow = 0;

        await enqueueGroup(on, 'a', 5);
        await enqueueGroup(on, 'b', 5);
        await on.enqueueMany({ connection: testAdapter.pool, lane: plain, jobs: Array.from({ length: 10 }, () => ({ payload: { queue: 'p' } })) });
        runner.mount([
            defineHandler({
                lane: convert,
                handler: async (context) => {
                    convertNow++;
                    convertRunning.push(convertNow);
                    await jobs.handler(context);
                    convertNow--;
                },
                localConcurrencyLimits: [one],
            }),
            defineHandler({ lane: plain, handler: jobs.handler }),
        ]);
        await runner.start();
        await waitFor(() => jobs.started.length === 4);

        for (let round = 0; round < 6; round++) {
            jobs.release(/** @type {string} */ (jobs.started[round]));
            // oxlint-disable-next-line no-await-in-loop -- one release at a time
            await waitFor(() => jobs.started.length === 5 + round);
        }

        jobs.releaseAll();

        expect(Math.max(...convertRunning)).toBe(1);
        expect(jobs.started.filter(group => group !== 'p').length).toBeGreaterThanOrEqual(2);
    });

    test('rows with global limits in a grouped lane: claimed FIFO with their limits; one warning', async () => {
        /** @type {unknown[][]} */
        const warnings = [];
        const logger = {
            debug: noop, info: noop, warn: (/** @type {unknown[]} */ ...args) => warnings.push(args), error: noop,
        };
        const { sqlane: on, runner } = await freshRunner({ localMaxConcurrency: 1, logger });
        // A job with global limits needs a timeout: the runner's definition gives it
        const grouped = defineLane({ name: 'keyed', timeout: '1m', fairGroup: ({ payload }) => payload.queue });
        const old = defineLane({ name: 'keyed' });
        const key = defineConcurrencyLimit({ name: 'key', max: 1 });
        /** @type {string[]} */
        const done = [];

        await on.enqueue({ connection: testAdapter.pool, lane: old, payload: { queue: 'x' }, globalConcurrencyLimits: [key.key('x')] });
        await on.enqueue({ connection: testAdapter.pool, lane: old, payload: { queue: 'x' }, globalConcurrencyLimits: [key.key('x')] });
        runner.mount([defineHandler({
            lane: grouped,
            handler: ({ job }) => {
                done.push(job.id);
            },
        })]);
        await runner.start();
        await waitFor(() => done.length === 2);

        expect(warnings.filter(([, message]) => String(message).includes('fair groups'))).toHaveLength(1);
    });

    test('a group with only delayed jobs does not hold the others; a lane with only delayed groups is scheduled',
        async () => {
            const { sqlane: on, runner } = await freshRunner({ localMaxConcurrency: 1, pollInterval: '1m' });
            /** @type {string[]} */
            const started = [];

            await enqueueGroup(on, 'later', 2, { delay: '1h' });
            await enqueueGroup(on, 'now', 1);
            await on.enqueue({ connection: testAdapter.pool, lane: convert, payload: { queue: 'soon' }, delay: '700ms' });
            runner.mount([defineHandler({
                lane: convert,
                handler: ({ job }) => {
                    started.push(String(job.fairGroup));
                },
            })]);
            await runner.start();
            await waitFor(() => started.length === 2, 5000);

            expect(started).toStrictEqual(['now', 'soon']);
        });

    describe('150 groups with delayed jobs only', () => {
        test('one slot: the due groups before, between and after them take turns, few due jobs or many', async () => {
            const { sqlane: on, runner, started } = await runnerBehindDelayed(1);

            await enqueueGroup(on, 'a', 100, { secondsAgo: 1000 });
            await enqueueGroup(on, 'm070x', 3);
            await enqueueGroup(on, 'z', 3);
            await enqueueGroup(on, null, 3);
            await runner.start();
            await waitFor(() => started.length === 109);

            expect(started.slice(0, 13)).toStrictEqual([
                'a', 'm070x', 'z', 'null', 'a', 'm070x', 'z', 'null', 'a', 'm070x', 'z', 'null', 'a',
            ]);
        });

        test('the next due job starts at its time, not at the poll', async () => {
            const { sqlane: on, runner, started } = await runnerBehindDelayed(1);

            await enqueueGroup(on, 'now', 1);
            await on.enqueue({ connection: testAdapter.pool, lane: convert, payload: { queue: 'z' }, delay: '700ms' });
            await runner.start();
            await waitFor(() => started.length === 2, 5000);

            expect(started).toStrictEqual(['now', 'z']);
        });

        test('drain() runs every due job', async () => {
            const { sqlane: on, runner, started } = await runnerBehindDelayed(3);

            await enqueueGroup(on, 'a', 80);
            await enqueueGroup(on, 'z', 20);

            await expect(runner.drain()).resolves.toMatchObject({ completed: 100 });
            expect(started).toHaveLength(100);
        });
    });

    test.each(['10.0.0', '10.1.0'])('a schema of %s: start() and drain() reject with a SchemaNotReadyError that names '
        + '0012_replies, and claim nothing; after schema.migrate(), by group', async (version) => {
        prefixCount++;

        const p = `${database.tablePrefix}${prefixCount}_`;
        const on = instanceOn(p);
        const runner = createRunner({ sqlane: on, localMaxConcurrency: 1 });
        /** @type {(string | null)[]} */
        const seen = [];

        await on.schema.migrate({ targetVersion: version });
        runner.mount([defineHandler({
            lane: convert,
            handler: ({ job }) => {
                seen.push(job.fairGroup);
            },
        })]);
        await on.enqueue({ connection: testAdapter.pool, lane: convert, payload: { queue: null } });
        await expect(runner.start()).rejects.toThrow(new SchemaNotReadyError(
            'start(): the migration 0012_replies is not applied: run schema.migrate()',
            { reason: 'missing_migrations' },
        ));
        await expect(runner.drain()).rejects.toThrow(new SchemaNotReadyError(
            'drain(): the migration 0012_replies is not applied: run schema.migrate()',
            { reason: 'missing_migrations' },
        ));
        await expect(database.query(`SELECT status FROM ${p}jobs`)).resolves.toStrictEqual([{ status: 'pending' }]);

        await on.schema.migrate();
        await enqueueGroup(on, 'a', 1);
        await runner.drain();
        expect(new Set(seen)).toStrictEqual(new Set(['a', null]));
        expect(runner.getLaneStatus({ lane: convert }).claimsByFairGroup).toBe(true);
    });
});

describe('lanes.fairGroupStats', () => {
    test('the groups with unfinished jobs: counts, the oldest due, worst first; the null group last on a tie',
        async () => {
            const { p, sqlane: on } = await freshTables();
            const [running] = await enqueueGroup(on, 'a', 3, { secondsAgo: 100 });

            await enqueueGroup(on, 'b', 1, { secondsAgo: 300 });
            await enqueueGroup(on, null, 2, { secondsAgo: 50 });
            await enqueueGroup(on, 'later', 2, { delay: '1h' });
            await database.query(`UPDATE ${p}jobs SET status = 'running', lock_token = 'T', locked_until = ${PAST_LEASE} `
                + `WHERE id = ${PARAM_1}`, [running]);

            const { fairGroups: groups, truncated } = await on.lanes.fairGroupStats({ lane: convert });

            expect(truncated).toBe(false);
            expect(groups.map(group => group.fairGroup)).toStrictEqual(['b', 'a', null, 'later']);
            expect(groups[1]).toMatchObject({ fairGroup: 'a', pending: 2, due: 2, blocked: 0, running: 1 });
            expect(groups[3]).toStrictEqual({
                fairGroup: 'later', pending: 2, due: 0, blocked: 0, running: 0, oldestDueAgeMs: null,
            });
            expect(groups[0].oldestDueAgeMs).toBeGreaterThanOrEqual(299_000);
        });

    test('orderBy pending, top: truncated; by the name of the lane too', async () => {
        const { sqlane: on } = await freshTables();

        await enqueueGroup(on, 'a', 1);
        await enqueueGroup(on, 'b', 3);
        await enqueueGroup(on, 'c', 2);

        await expect(on.lanes.fairGroupStats({ lane: 'convert', orderBy: 'pending', top: 2 })).resolves.toMatchObject({
            fairGroups: [{ fairGroup: 'b', pending: 3 }, { fairGroup: 'c', pending: 2 }],
            truncated: true,
        });
        await expect(on.lanes.fairGroupStats({ lane: convert, orderBy: 'pending', top: 3 })).resolves.toMatchObject({
            fairGroups: [{ fairGroup: 'b' }, { fairGroup: 'c' }, { fairGroup: 'a' }],
            truncated: false,
        });
    });

    test('a lane without groups: one entry, null; a lane without jobs: none', async () => {
        const { sqlane: on } = await freshTables();
        const plain = defineLane({ name: 'plain' });

        await on.enqueue({ connection: testAdapter.pool, lane: plain, payload: {} });

        await expect(on.lanes.fairGroupStats({ lane: plain }))
            .resolves.toMatchObject({ fairGroups: [{ fairGroup: null, pending: 1 }] });
        await expect(on.lanes.fairGroupStats({ lane: 'empty' })).resolves.toStrictEqual({ fairGroups: [], truncated: false });
    });

    test.each([
        ['a bad lane', { lane: 'Bad' }],
        ['top 0', { lane: 'convert', top: 0 }],
        ['top above 1000', { lane: 'convert', top: 1001 }],
        ['limit, a page size', { lane: 'convert', limit: 10 }],
        ['an unknown order', { lane: 'convert', orderBy: 'running' }],
        ['an unknown key', { lane: 'convert', type: 'x' }],
        ['a lane passed bare', 'convert'],
    ])('%s: an InvalidParamsError', async (_, params) => {
        await expect(sqlane.lanes.fairGroupStats(/** @type {any} */ (params))).rejects.toThrow(InvalidParamsError);
    });

    test('a schema without 0011_fair_groups: a SchemaNotReadyError that asks for schema.migrate()', async () => {
        prefixCount++;

        const old = createSqlane({ adapter: testAdapter.adapter, tablePrefix: `${database.tablePrefix}${prefixCount}_` });

        await old.schema.migrate({ targetVersion: '10.0.0' });

        await expect(old.lanes.fairGroupStats({ lane: convert })).rejects.toThrow(new SchemaNotReadyError(
            'lanes.fairGroupStats(): the fair groups need the migration 0011_fair_groups: run schema.migrate()',
            { reason: 'missing_migrations' },
        ));
        await old.close({ deadline: 0 });
    });
});
