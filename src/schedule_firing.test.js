import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, test, vi } from 'vitest';
import { createScheduleFiring } from './schedule_firing.js';

/**
 * A firing of the lane `l` on a fake store: `rows` are its database-defined rows; a fire takes them.
 * @param {{ blockRead?: number, pollIntervalMs?: number, timings?: Record<string, unknown> }} [options]
 *     `blockRead`: the read of this number waits for `release`.
 * @returns {{ firing: ReturnType<typeof createScheduleFiring>, state: { reads: number, fires: number,
 *     rows: { lane: string, fireAtMs: number }[] }, release: () => void }}
 */
function fakeFiring({ blockRead = 0, pollIntervalMs = 60_000, timings = {} } = {}) {
    const state = { reads: 0, fires: 0, rows: /** @type {{ lane: string, fireAtMs: number }[]} */ ([]) };
    const { promise: released, resolve } = Promise.withResolvers();
    const store = {
        readDatabaseLanes: async () => {
            state.reads++;

            const snapshot = state.rows;

            if (state.reads === blockRead) {
                await released;
            }

            return { dbNowMs: Date.now(), lanes: snapshot };
        },
        coverLanes: async () => {},
        fireDatabaseSlots: async () => {
            state.fires++;
            state.rows = [];

            return { clock: null, decided: [], busy: [], deferred: [], failed: [], unreadable: [], locked: 1 };
        },
    };
    const firing = createScheduleFiring({
        store: /** @type {any} */ (store),
        defaults: /** @type {any} */ ({}),
        maxPayloadBytes: 1000,
        notifyChannel: null,
        pollIntervalMs,
        onCreated: () => {},
        emit: () => {},
        logger: undefined,
        timings: { wakeAgainMs: [100, 300], ...timings },
    });

    firing.add(/** @type {any} */ ({ name: 'l' }));

    return { firing, state, release: () => resolve(undefined) };
}

describe('the wakes of the firing', () => {
    test('a wake during a read: one more read after it, which sees the write', async () => {
        const { firing, state, release } = fakeFiring({ blockRead: 2 });

        firing.start();
        await sleep(20);
        // Read 2 starts and waits; the write commits after its snapshot
        firing.wake('l', true);
        await sleep(20);
        state.rows = [{ lane: 'l', fireAtMs: Date.now() + 50 }];
        firing.wake('l', true);
        release();
        await sleep(400);
        await firing.stop();
        // Without the read again, the next read is the poll's, a minute later
        expect(state.fires).toBe(1);
        expect(state.reads).toBeGreaterThanOrEqual(3);
    });

    test('a wake that may come before the commit: reads again after each of wakeAgainMs', async () => {
        // On a fake clock: on a loaded machine, real sleeps let the reads drift into one another
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

        try {
            const { firing, state } = fakeFiring();

            firing.start();
            await vi.advanceTimersByTimeAsync(20);
            firing.wake('l', false);
            await vi.advanceTimersByTimeAsync(20);
            // The commit, after the read of the wake
            state.rows = [{ lane: 'l', fireAtMs: Date.now() }];
            expect(state).toMatchObject({ reads: 2, fires: 0 });
            await vi.advanceTimersByTimeAsync(150);
            // The read again at 100 ms saw the row, fired it, and read after the fire
            expect(state).toMatchObject({ reads: 4, fires: 1 });
            await vi.advanceTimersByTimeAsync(250);
            await firing.stop();
            // And the read again at 300 ms
            expect(state).toMatchObject({ reads: 5, fires: 1 });
        } finally {
            vi.useRealTimers();
        }
    });
});

test('a poll interval over readEveryMs: the lanes are read every readEveryMs, so their coverage never looks like no '
    + 'runner', async () => {
    const { firing, state } = fakeFiring({ pollIntervalMs: 300_000, timings: { readEveryMs: 100 } });

    state.rows = [{ lane: 'l', fireAtMs: Date.now() + 3_600_000 }];
    firing.start();
    await sleep(450);
    await firing.stop();
    expect(state.reads).toBeGreaterThanOrEqual(4);
    expect(state.reads).toBeLessThanOrEqual(6);
});

test('a lane\'s first schedule: its coverage starts when this process began to read the lane, not at the read that '
    + 'finds the row (a time between them is not taken for one with no runner)', async () => {
    /** @type {{ insert: string[], since: Map<string, number> }[]} */
    const covers = [];
    const state = { rows: /** @type {{ lane: string, fireAtMs: number }[]} */ ([]) };
    const store = {
        // The database's clock is 1000 ms ahead
        readDatabaseLanes: async () => ({ dbNowMs: Date.now() + 1000, lanes: state.rows }),
        coverLanes: async (/** @type {any} */ { insert, since }) => {
            covers.push({ insert, since });
        },
        fireDatabaseSlots: async () => ({ clock: null, decided: [], busy: [], deferred: [], failed: [], unreadable: [],
            locked: 0 }),
    };
    const firing = createScheduleFiring({
        store: /** @type {any} */ (store), defaults: /** @type {any} */ ({}), maxPayloadBytes: 1000,
        notifyChannel: null, pollIntervalMs: 50, onCreated: () => {}, emit: () => {}, logger: undefined,
    });

    firing.add(/** @type {any} */ ({ name: 'l' }));

    const startedAt = Date.now();

    firing.start();
    await sleep(200);
    // The lane's first schedule commits
    state.rows = [{ lane: 'l', fireAtMs: Date.now() + 3_600_000 }];
    await sleep(200);
    await firing.stop();

    const [first] = covers;

    expect(first.insert).toStrictEqual(['l']);
    // The first read of the lane, in database time; the offset is 999 when a millisecond passes between the clock of
    // the read above and that of the process
    expect(first.since.get('l')).toBeGreaterThanOrEqual(startedAt + 999);
    expect(first.since.get('l')).toBeLessThan(startedAt + 1000 + 100);
});
