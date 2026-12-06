import { describe, expect, test, vi } from 'vitest';
import { createSqlane } from './create_sqlane.js';
import { defineLane } from './define_lane.js';
import { defineSchedule } from './define_schedule.js';
import { ConfigError, InvalidOptionsError } from './errors.js';
import { createGlobalPauses, scheduleOf } from './global_pauses.js';

const report = defineLane({ name: 'report' });
/** A pool given as the connection: the fake adapter commits on it at once */
const pool = { pool: true };
const daily = defineSchedule(report, { key: 'daily:eu', timing: { cron: '0 6 * * *', timeZone: 'Europe/Berlin' } });

/**
 * A store in memory: the calls of its pause methods, and the stats and the paused lanes that it reads.
 * @param {object} [state]
 * @param {import('./store/store.js').LaneCounts[]} [state.stats]
 * @param {string[]} [state.paused]
 * @param {string[]} [state.blockedKeys]
 * @param {boolean} [state.wasPaused] What resumeLane gives. Default: true.
 * @returns {{ store: any, calls: unknown[][] }}
 */
function fakeStore({ stats = [], paused = [], blockedKeys = [], wasPaused = true } = {}) {
    /** @type {unknown[][]} */
    const calls = [];
    /**
     * @param {string} name
     * @param {unknown} result
     * @returns {(...args: unknown[]) => Promise<unknown>}
     */
    const record = (name, result) => async (...args) => {
        calls.push([name, ...args]);

        return result;
    };

    return {
        calls,
        store: {
            pauseLane: record('pauseLane', undefined),
            resumeLane: record('resumeLane', wasPaused),
            forgetPausedLanes: () => {
                calls.push(['forgetPausedLanes']);
            },
            readPausedLanes: async () => paused,
            blockedKeysOfLane: record('blockedKeysOfLane', blockedKeys),
            unblockRates: record('unblockRates', { lanes: [], waits: [] }),
            getStats: async () => stats,
            pauseSchedule: record('pauseSchedule', undefined),
            resumeSchedule: record('resumeSchedule', true),
            removeSchedule: record('removeSchedule', true),
        },
    };
}

/**
 * @param {Partial<import('./global_pauses.js').GlobalPausesParams>} [params]
 * @returns {ReturnType<typeof createGlobalPauses> & { calls: unknown[][], published: string[], unblocked: string[][] }}
 */
function pausesOf(params = {}) {
    const { store, calls } = fakeStore();
    /** @type {string[]} */
    const published = [];
    /** @type {string[][]} */
    const unblocked = [];
    const pauses = createGlobalPauses({
        store,
        // A pool: committed when the write returns
        adapter: /** @type {any} */ ({
            dialect: 'postgres',
            afterCommit: (/** @type {unknown} */ _connection, /** @type {() => void} */ onCommit) => {
                onCommit();

                return true;
            },
        }),
        attached: () => null,
        hintChannel: /** @type {any} */ ({ publish: (/** @type {string} */ lane) => published.push(lane) }),
        unblockKeys: async (keys) => {
            unblocked.push(keys);
        },
        reportError: () => {},
        isClosed: () => false,
        ...params,
    });

    return { ...pauses, calls, published, unblocked };
}

/**
 * @param {string} lane
 * @returns {import('./store/store.js').LaneCounts}
 */
function statsOf(lane) {
    return {
        name: lane, pending: 1, blocked: 0, due: 1, running: 0, stuck: 0, failed: 0, completed: 0, oldestDueAgeMs: 5,
    };
}

describe('the params of a pause', () => {
    test('a definition or a name, with the connection', async () => {
        const { lanes, calls } = pausesOf();

        await lanes.pauseGlobally({ connection: pool, lane: report });
        await lanes.pauseGlobally({ lane: 'other_lane', connection: pool });
        expect(calls).toStrictEqual([['pauseLane', 'report', pool], ['pauseLane', 'other_lane', pool]]);
    });

    test.each([
        ['a number', 3],
        ['a name with an uppercase letter', 'Report'],
        ['a name with a colon', 'report:daily'],
        ['an empty name', ''],
        ['no lane', undefined],
    ])('%s: an InvalidOptionsError, and no statement', async (_, lane) => {
        const { lanes, calls } = pausesOf();

        await expect(lanes.pauseGlobally({ connection: pool, lane: /** @type {any} */ (lane) }))
            .rejects.toThrow(InvalidOptionsError);
        await expect(lanes.resumeGlobally({ connection: pool, lane: /** @type {any} */ (lane) })).rejects.toThrow(
            'lanes.resumeGlobally(): "lane" must be a lane definition or a name matching',
        );
        expect(calls).toStrictEqual([]);
    });

    const required = 'lanes.pauseGlobally(): "connection" is required: a client in your transaction, or a pool';

    test.each([
        ['the form of 10.x', [report, { connection: pool }],
            'lanes.pauseGlobally(): takes one object, { connection, lane }, not (lane, options)'],
        ['a lane name only', ['report'],
            'lanes.pauseGlobally(): takes one object, { connection, lane }, not (lane, options)'],
        ['a second argument', [{ connection: pool, lane: report }, {}],
            'lanes.pauseGlobally(): takes one object, { connection, lane }, not (lane, options)'],
        ['no params', [], 'lanes.pauseGlobally(): params must be an object'],
        ['an unknown param', [{ connection: pool, lane: report, transaction: {} }],
            'lanes.pauseGlobally(): unknown params: transaction'],
        ['no connection', [{ lane: report }], required],
        ['a connection of undefined', [{ lane: report, connection: undefined }], required],
        ['a connection of null', [{ lane: report, connection: null }], required],
    ])('%s: an InvalidOptionsError, and no statement', async (_, args, message) => {
        const { lanes, calls } = pausesOf();
        const pause = /** @type {(...params: unknown[]) => Promise<void>} */ (lanes.pauseGlobally);
        const resume = /** @type {(...params: unknown[]) => Promise<void>} */ (lanes.resumeGlobally);

        await expect(pause(...args)).rejects.toThrow(new InvalidOptionsError(message));
        await expect(resume(...args)).rejects.toThrow(InvalidOptionsError);
        expect(calls).toStrictEqual([]);
    });
});

describe('the schedule of a pause', () => {
    test('a definition: its id, lane and key', () => {
        expect(scheduleOf(daily, 'w')).toStrictEqual({ id: 'report:daily:eu', lane: 'report', key: 'daily:eu' });
    });

    test('a reference { lane, key }: the lane a name or a definition', () => {
        expect(scheduleOf({ lane: 'report', key: 'daily:eu' }, 'w'))
            .toStrictEqual({ id: 'report:daily:eu', lane: 'report', key: 'daily:eu' });
        expect(scheduleOf({ lane: report, key: 'weekly' }, 'w'))
            .toStrictEqual({ id: 'report:weekly', lane: 'report', key: 'weekly' });
    });

    test.each([
        ['an uppercase lane', { lane: 'Report', key: 'daily' }, 'the lane must be'],
        ['an empty key', { lane: 'report', key: '' }, '"key" must have 1 to 64'],
        ['a key with a space at its end', { lane: 'report', key: 'daily ' }, '"key"'],
        ['a key of 65 characters', { lane: 'report', key: 'k'.repeat(65) }, '"key"'],
        ['no key', { lane: 'report' }, '"key"'],
        ['an unknown field', { lane: 'report', key: 'a', id: 'x' }, ': id'],
        ['an id string of 10.x', 'report:daily', 'must be an object'],
        ['a number', 7, 'must be an object'],
    ])('%s: an InvalidOptionsError', (_, schedule, message) => {
        expect(() => scheduleOf(schedule, 'schedules.pauseGlobally()')).toThrow(InvalidOptionsError);
        expect(() => scheduleOf(schedule, 'schedules.pauseGlobally()')).toThrow(message);
    });

    test('pause, resume and remove: by definition or reference, with the connection', async () => {
        const { schedules, calls } = pausesOf();
        const connection = { tx: 1 };

        await schedules.pauseGlobally(daily, { connection });
        await schedules.pauseGlobally({ lane: 'report', key: 'weekly' });
        await schedules.resumeGlobally({ lane: report, key: 'daily:eu' }, { connection });
        await schedules.remove(daily);
        expect(calls).toStrictEqual([
            ['pauseSchedule', { id: 'report:daily:eu', lane: 'report', key: 'daily:eu' }, connection],
            ['pauseSchedule', { id: 'report:weekly', lane: 'report', key: 'weekly' }, undefined],
            ['resumeSchedule', 'report:daily:eu', connection],
            ['removeSchedule', 'report:daily:eu', undefined],
        ]);
    });
});

describe('lanes.stats()', () => {
    test('pausedGlobally on each lane; a paused lane without jobs too, in the order of the names', async () => {
        const { store } = fakeStore({ stats: [statsOf('b'), statsOf('d')], paused: ['a', 'd'] });
        const { lanes } = pausesOf({ store });

        await expect(lanes.stats()).resolves.toStrictEqual([
            {
                name: 'a', pending: 0, blocked: 0, due: 0, running: 0, stuck: 0, failed: 0, completed: 0,
                oldestDueAgeMs: null, pausedGlobally: true,
            },
            { ...statsOf('b'), pausedGlobally: false },
            { ...statsOf('d'), pausedGlobally: true },
        ]);
    });
});

describe('a schema without 0010_pause', () => {
    test.each([
        ['a missing table', { code: '42P01' }],
        ['a missing column', { code: 'ER_BAD_FIELD_ERROR', errno: 1054 }],
    ])('%s: a ConfigError that asks for schema.migrate()', async (_, cause) => {
        const failing = async () => {
            throw Object.assign(new Error('missing'), cause);
        };
        const { store } = fakeStore();
        const { lanes, schedules } = pausesOf({
            store: {
                ...store,
                pauseLane: failing,
                readPausedLanes: failing,
                pauseSchedule: failing,
                removeSchedule: failing,
            },
        });
        const message = 'the schema is not migrated: run schema.migrate()';

        await expect(lanes.pauseGlobally({
            connection: pool,
            lane: report,
        })).rejects.toThrow(new ConfigError(`lanes.pauseGlobally(): ${message}`));
        await expect(lanes.stats()).rejects.toThrow(new ConfigError(`lanes.stats(): ${message}`));
        await expect(schedules.pauseGlobally(daily)).rejects.toThrow(ConfigError);
        await expect(schedules.remove(daily)).rejects.toThrow(ConfigError);
    });

    test('another error: as it is', async () => {
        const down = Object.assign(new Error('down'), { code: 'ECONNREFUSED' });
        const { store } = fakeStore();
        const { lanes } = pausesOf({
            store: {
                ...store,
                pauseLane: async () => {
                    throw down;
                },
            },
        });

        await expect(lanes.pauseGlobally({ connection: pool, lane: report })).rejects.toBe(down);
    });
});

describe('lanes.resumeGlobally()', () => {
    test('then the blocked jobs of the lane: concurrency keys unblocked, rate keys armed in the runner; then the wake '
        + 'and the hint', async () => {
        const { store, calls } = fakeStore({ blockedKeys: ['order:1', '@api:2', 'order:3'] });
        const runner = { armRateWake: vi.fn(), wake: vi.fn(), isBusy: () => true };
        const { lanes, published, unblocked } = pausesOf({ store, attached: () => /** @type {any} */ (runner) });

        await lanes.resumeGlobally({ connection: pool, lane: report });
        // The paused lanes that the store saw at its last probe still list it: forgotten before the unblocks
        expect(calls).toStrictEqual([
            ['resumeLane', 'report', pool],
            ['forgetPausedLanes'],
            ['blockedKeysOfLane', 'report'],
        ]);
        expect(unblocked).toStrictEqual([['order:1', 'order:3']]);
        expect(runner.armRateWake.mock.calls).toStrictEqual([['@api:2', 0]]);
        expect(runner.wake.mock.calls).toStrictEqual([[['report']]]);
        expect(published).toStrictEqual(['report']);
    });

    test('a runner that is not started nor draining: one unblock of the rate keys, no timer', async () => {
        const { store, calls } = fakeStore({ blockedKeys: ['@api:2'] });
        const runner = { armRateWake: vi.fn(), wake: vi.fn(), isBusy: () => false };
        const { lanes } = pausesOf({ store, attached: () => /** @type {any} */ (runner) });

        await lanes.resumeGlobally({ connection: pool, lane: report });
        expect(calls.at(-1)).toStrictEqual(['unblockRates', ['@api:2']]);
        expect(runner.armRateWake).not.toHaveBeenCalled();
    });

    test('a lane that was not paused: no read of its blocked jobs, no wake, no hint', async () => {
        const { store, calls } = fakeStore({ wasPaused: false, blockedKeys: ['order:1'] });
        const runner = { armRateWake: vi.fn(), wake: vi.fn(), isBusy: () => true };
        const { lanes, published, unblocked } = pausesOf({ store, attached: () => /** @type {any} */ (runner) });

        await lanes.resumeGlobally({ connection: pool, lane: report });
        expect(calls).toStrictEqual([['resumeLane', 'report', pool]]);
        expect([unblocked, published, runner.wake.mock.calls]).toStrictEqual([[], [], []]);
    });

    test('no blocked job: no unblock of keys', async () => {
        const { store } = fakeStore();
        const { lanes, unblocked, published } = pausesOf({ store });

        await lanes.resumeGlobally({ connection: pool, lane: report });
        expect(unblocked).toStrictEqual([]);
        expect(published).toStrictEqual(['report']);
    });

    test('with a connection whose commit the adapter cannot tell: at once, then the re-probes of an enqueue and the '
        + 'unblocks once more, after the commit can have happened', async () => {
        vi.useFakeTimers();

        try {
            const { store, calls } = fakeStore({ blockedKeys: ['order:1'] });
            const runner = { armRateWake: vi.fn(), wake: vi.fn(), onEnqueued: vi.fn(), isBusy: () => true };
            const { lanes, published, unblocked } = pausesOf({
                store,
                adapter: /** @type {any} */ ({ dialect: 'postgres', afterCommit: () => false }),
                attached: () => /** @type {any} */ (runner),
            });

            await lanes.resumeGlobally({ connection: {}, lane: report });
            expect(runner.onEnqueued.mock.calls).toStrictEqual([[['report']]]);
            expect(runner.wake).not.toHaveBeenCalled();
            expect(published).toStrictEqual(['report']);
            expect(unblocked).toStrictEqual([['order:1']]);
            await vi.advanceTimersByTimeAsync(1000);
            expect(unblocked).toStrictEqual([['order:1'], ['order:1']]);
            await vi.advanceTimersByTimeAsync(4000);
            // A commit later than a second: once more at 5 s
            expect(unblocked).toHaveLength(3);
            expect(calls.filter(([name]) => name === 'blockedKeysOfLane')).toHaveLength(3);
            expect(calls.filter(([name]) => name === 'forgetPausedLanes')).toHaveLength(3);
        } finally {
            vi.useRealTimers();
        }
    });

    test('with a connection whose commit the adapter cannot tell, then a close: no unblock after the close', async () => {
        vi.useFakeTimers();

        try {
            const { store } = fakeStore({ blockedKeys: ['order:1'] });
            let closed = false;
            const { lanes, unblocked } = pausesOf({
                store,
                adapter: /** @type {any} */ ({ dialect: 'postgres', afterCommit: () => false }),
                isClosed: () => closed,
            });

            await lanes.resumeGlobally({ connection: {}, lane: report });
            closed = true;
            await vi.advanceTimersByTimeAsync(10_000);
            expect(unblocked).toStrictEqual([['order:1']]);
        } finally {
            vi.useRealTimers();
        }
    });

    test('without a runner: one unblock of the rate keys', async () => {
        const { store, calls } = fakeStore({ blockedKeys: ['@api:2', '@api:1'] });
        const { lanes, published } = pausesOf({ store });

        await lanes.resumeGlobally({ connection: pool, lane: 'report' });
        expect(calls.at(-1)).toStrictEqual(['unblockRates', ['@api:2', '@api:1']]);
        expect(published).toStrictEqual(['report']);
    });

    test('with a connection: after its commit, when the adapter knows it', async () => {
        const { store, calls } = fakeStore();
        /** @type {(() => void)[]} */
        const hooks = [];
        const { lanes, published } = pausesOf({
            store,
            adapter: /** @type {any} */ ({
                dialect: 'postgres',
                afterCommit: (/** @type {unknown} */ _connection, /** @type {() => void} */ hook) => (
                    hooks.push(hook) > 0
                ),
            }),
        });

        await lanes.resumeGlobally({ connection: {}, lane: report });
        expect(calls).toStrictEqual([['resumeLane', 'report', {}]]);
        expect(published).toStrictEqual([]);
        hooks[0]();
        await vi.waitFor(() => {
            expect(published).toStrictEqual(['report']);
        });
        expect(calls.at(-1)).toStrictEqual(['blockedKeysOfLane', 'report']);
    });

    test('a failed read of the blocked keys: reported; the wake and the hint all the same', async () => {
        const { store } = fakeStore();
        const reportError = vi.fn();
        const failure = new Error('read failed');
        const { lanes, published } = pausesOf({
            store: {
                ...store,
                blockedKeysOfLane: async () => {
                    throw failure;
                },
            },
            reportError,
        });

        await lanes.resumeGlobally({ connection: pool, lane: report });
        expect(reportError).toHaveBeenCalledWith('resume', failure);
        expect(published).toStrictEqual(['report']);
    });
});

test('sqlane.lanes and sqlane.schedules have the methods of the pauses; frozen', () => {
    const sqlane = createSqlane({ adapter: /** @type {any} */ ({ dialect: 'postgres' }) });

    expect(Object.isFrozen(sqlane.lanes)).toBe(true);
    expect(Object.keys(sqlane.lanes).toSorted())
        .toStrictEqual(['groupStats', 'pauseGlobally', 'resumeGlobally', 'stats']);
    expect(Object.keys(sqlane.schedules).toSorted())
        .toStrictEqual(['create', 'createMany', 'get', 'list', 'pauseGlobally', 'remove', 'resumeGlobally', 'update',
            'updateMany', 'upsert', 'upsertMany']);
});
