// A schema without 0015_limit_turns: everything works as in 12.4, but for a lane with fair groups and global limits
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
    createRunner, createSqlane, defineConcurrencyLimit, defineHandler, defineLane, defineRateLimit, defineSchedule,
    SchemaNotReadyError,
} from '../../src/index.js';
import { createTestAdapter } from './helpers/test_adapter.js';
import { connectTestDatabase } from '../support/test_database.js';

// Each test waits for the thing itself, also on a busy machine
vi.setConfig({ testTimeout: 60_000 });

const NEEDS_IT = /0015_limit_turns: run schema\.migrate\(\)/;
const shared = defineConcurrencyLimit({ name: 'shared', max: 2 });
const own = defineConcurrencyLimit({ name: 'own', max: 1 });
const rate = defineRateLimit({ name: 'rate', max: 100, per: '1s', burst: 20 });
const fairGroup = (/** @type {any} */ { payload }) => payload.g;
const globalConcurrencyLimits = (/** @type {any} */ { payload }) => [shared, own.key(payload.g)];
const both = defineLane({ name: 'work', fairGroup, globalConcurrencyLimits });
/** The same lane by the definition of a version that knows no such lanes */
const limitsOnly = defineLane({ name: 'work', globalConcurrencyLimits });

/** @type {import('../support/test_database.js').TestDatabaseConnection} */
let database;
/** @type {import('./helpers/test_adapter.js').TestAdapter} */
let testAdapter;
/** @type {any} */
let sqlane;
/** @type {any[]} */
let errors;
/** @type {any[]} */
let runners;

beforeEach(async () => {
    database = await connectTestDatabase();
    testAdapter = createTestAdapter();
    errors = [];
    runners = [];
    sqlane = createSqlane({
        adapter: testAdapter.adapter, tablePrefix: database.tablePrefix, pollInterval: '200ms',
        defaults: { timeout: '1m' },
        onEvent: event => event.type === 'error' && errors.push(event.error),
    });
    await sqlane.schema.migrate({ targetVersion: '12.4.2' });
});

afterEach(async () => {
    await Promise.all(runners.map(runner => runner.close({ deadline: '2s' })));
    await sqlane.close({ deadline: 0 });
    await testAdapter.close();
    await database.close();
});

/**
 * @param {any[]} lanes
 * @returns {{ runner: any, ran: string[] }} `ran`: the lane of each run.
 */
function runnerOf(lanes) {
    /** @type {string[]} */
    const ran = [];
    const runner = createRunner({ sqlane });

    runner.mount(lanes.map(lane => defineHandler({ lane, handler: ({ job }) => {
        ran.push(job.lane);
    } })));
    runners.push(runner);

    return { runner, ran };
}

const add = (/** @type {any} */ lane, count = 10) => sqlane.enqueueMany({
    connection: testAdapter.pool, lane, jobs: Array.from({ length: count }, (_, n) => ({ payload: { g: `g${n % 3}` } })),
});
const waitFor = (/** @type {() => unknown} */ check) => vi.waitFor(
    async () => expect(Boolean(await check())).toBe(true), { timeout: 40_000, interval: 20 });

const rollBackWithJobs = async () => {
    await sqlane.schema.migrate();
    await add(both, 30);
    await expect(sqlane.schema.rollback({ targetVersion: '12.4.2' }))
        .resolves.toStrictEqual({ reverted: ['0015_limit_turns'] });
};

describe('without 0015_limit_turns', () => {
    test('an enqueue to a lane with fairGroup and global limits rejects with an error that names it', async () => {
        const rated = defineLane({ name: 'rated', fairGroup, globalRateLimits: () => [rate.key('x')] });
        const enqueue = (/** @type {any} */ lane, options = {}) => sqlane.enqueue({
            connection: testAdapter.pool, lane, payload: { g: 'a' }, ...options });

        await expect(enqueue(both)).rejects.toThrow(NEEDS_IT);
        await expect(enqueue(both)).rejects.toThrow(SchemaNotReadyError);
        await expect(enqueue(both, { delay: '1h' })).rejects.toThrow(NEEDS_IT);
        await expect(enqueue(rated)).rejects.toThrow(NEEDS_IT);
        await expect(add(both)).rejects.toThrow(NEEDS_IT);
        await expect(database.query(`SELECT id FROM ${database.tablePrefix}jobs`)).resolves.toStrictEqual([]);
        await sqlane.schema.migrate();
        await expect(enqueue(both)).resolves.toMatchObject({ created: true });
    });

    test('start() and drain() reject with a handler of such a lane; after migrate() it starts', async () => {
        const { runner, ran } = runnerOf([both]);

        await expect(runner.start()).rejects.toThrow(NEEDS_IT);
        await expect(runner.drain()).rejects.toThrow(NEEDS_IT);
        await sqlane.schema.migrate();
        await add(both);
        await runner.start();
        await waitFor(() => ran.length === 10);
    });

    const failing = defineLane({ name: 'failing', maxAttempts: 1, failureLane: defineLane({
        name: 'failed', fairGroup: () => 'a', globalConcurrencyLimits: () => [shared],
    }) });

    test('a lane whose failure lane, or a schedule whose lane, is such a one: start() rejects', async () => {
        const { runner } = runnerOf([]);
        const mount = runner.mount([defineHandler({ lane: failing, handler: () => {} })]);

        await expect(runner.start()).rejects.toThrow(NEEDS_IT);
        mount.unmount();
        runner.mount([defineSchedule({ lane: both, key: 'a', timing: { every: '1h' }, payload: { g: 'a' } })]);
        await expect(runner.start()).rejects.toThrow(NEEDS_IT);
    });

    test('a lane mounted after the start fails a job: the event of its failure job names the migration', async () => {
        const { runner } = runnerOf([defineLane({ name: 'plain' })]);

        await runner.start();
        runner.mount([defineHandler({
            lane: failing,
            handler: () => {
                throw new Error('broken');
            },
        })]);
        await add(failing, 1);
        await waitFor(() => errors.length);
        expect(errors[0].message).toMatch(NEEDS_IT);
    });

    test('a handler mounted after the start: an error event names it; after migrate() its jobs run', async () => {
        const { runner, ran } = runnerOf([defineLane({ name: 'plain' })]);

        await runner.start();
        runner.mount([defineHandler({
            lane: both,
            handler: () => {
                ran.push('work');
            },
        })]);
        await waitFor(() => errors.length);
        expect(errors[0]).toBeInstanceOf(SchemaNotReadyError);
        expect(errors[0].message).toMatch(NEEDS_IT);
        await sqlane.schema.migrate();
        await add(both);
        await waitFor(() => ran.length === 10);
    });

    test('the other lanes run, with their limits, groups and status reads, without an error', async () => {
        const lanes = [
            defineLane({ name: 'plain' }), defineLane({ name: 'groups', fairGroup }),
            defineLane({ name: 'limits', globalConcurrencyLimits }), defineLane({ name: 'rates', globalRateLimits: () => [rate] }),
        ];
        const { runner, ran } = runnerOf(lanes);

        await Promise.all(lanes.map(lane => add(lane, 30)));
        await runner.start();
        // Not their starts: the last ones still write their ends
        await waitFor(async () => (await database.query(
            `SELECT id FROM ${database.tablePrefix}jobs WHERE status = 'completed'`)).length === 120);
        expect(ran).toHaveLength(120);
        await expect(sqlane.lanes.stats())
            .resolves.toMatchObject({ lanes: lanes.map(() => ({ pending: 0, blocked: 0 })) });
        await expect(sqlane.jobs.list({ filter: { lane: lanes[2], status: 'blocked' } }))
            .resolves.toMatchObject({ jobs: [] });
        await expect(sqlane.jobs.keyStats()).resolves.toMatchObject({ keys: [] });
        expect(errors).toStrictEqual([]);
    });
});

describe('the rollback of 0015_limit_turns while jobs of such a lane wait', () => {
    test('the jobs stay, and run by the definition with limits only', async () => {
        const { runner, ran } = runnerOf([limitsOnly]);

        await rollBackWithJobs();
        await runner.start();
        await waitFor(() => ran.length === 30);
        expect(errors).toStrictEqual([]);
    });

    test('migrated again, they run in turns', async () => {
        const { runner, ran } = runnerOf([both]);

        await rollBackWithJobs();
        await sqlane.schema.migrate();
        await runner.start();
        await waitFor(() => ran.length === 30);
        expect(errors).toStrictEqual([]);
    });
});
