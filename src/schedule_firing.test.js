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

/**
 * A firing of `count` lanes, `h0`, `h1`…, on a fake store whose skip finds `found` lanes with rows (null: over its
 * cap), and whose list finds those of them that it lists. On a fake clock.
 * @param {{ found: { lane: string, fireAtMs: number }[] | null }} state
 * @param {number} [count] The lanes.
 * @returns {{ firing: ReturnType<typeof createScheduleFiring>, calls: { skips: number[], lists: string[][],
 *     fires: string[] } }}
 */
function firingOf(state, count = 20) {
    const calls = { skips: /** @type {number[]} */ ([]), lists: /** @type {string[][]} */ ([]),
        fires: /** @type {string[]} */ ([]) };
    const store = {
        readAllDatabaseLanes: async (/** @type {number} */ handled) => {
            calls.skips.push(handled);

            return state.found && { dbNowMs: Date.now(), lanes: state.found };
        },
        readDatabaseLanes: async (/** @type {string[]} */ lanes) => {
            calls.lists.push(lanes);

            return { dbNowMs: Date.now(), lanes: (state.found ?? []).filter(({ lane }) => lanes.includes(lane)) };
        },
        coverLanes: async () => {},
        fireDatabaseSlots: async (/** @type {{ lane: string }} */ { lane }) => {
            calls.fires.push(lane);

            return { clock: null, decided: [], busy: [], deferred: [], failed: [], unreadable: [], locked: 0 };
        },
    };
    const firing = createScheduleFiring({
        store: /** @type {any} */ (store), defaults: /** @type {any} */ ({}), maxPayloadBytes: 1000,
        notifyChannel: null, pollIntervalMs: 1000, onCreated: () => {}, emit: () => {}, logger: undefined,
        timings: { readEveryMs: 10_000, recheckMs: 1000 },
    });

    for (let index = 0; index < count; index++) {
        firing.add(/** @type {any} */ ({ name: `h${index}` }));
    }

    return { firing, calls };
}

/**
 * @template {unknown[]} A
 * @template R
 * @param {(...args: A) => Promise<R>} read
 * @returns {{ read: (...args: A) => Promise<R>, count: () => number, release: () => void }} `read`, whose first call
 *     returns only after `release()`.
 */
function holdingFirst(read) {
    const { promise: released, resolve } = Promise.withResolvers();
    let count = 0;

    return {
        read: async (...args) => {
            count++;

            const first = count === 1;
            const result = await read(...args);

            if (first) {
                await released;
            }

            return result;
        },
        count: () => count,
        release: () => resolve(undefined),
    };
}

describe('the read of the lanes', () => {
    test('from 16 lanes: a skip over the lanes with rows, without a list; the lanes of other runners left out',
        async () => {
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

            try {
                const { firing, calls } = firingOf({ found: [{ lane: 'h3', fireAtMs: 0 }, { lane: 'other', fireAtMs: 0 }] });

                firing.start();
                await vi.advanceTimersByTimeAsync(2500);
                await firing.stop();
                expect(calls.skips).toStrictEqual([20, 20, 20]);
                expect(calls.lists).toStrictEqual([]);
                expect(new Set(calls.fires)).toStrictEqual(new Set(['h3']));
            } finally {
                vi.useRealTimers();
            }
        });

    test('below 16 lanes: the list', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

        try {
            const { firing, calls } = firingOf({ found: [] }, 15);

            firing.start();
            await vi.advanceTimersByTimeAsync(1500);
            await firing.stop();
            expect(calls.skips).toStrictEqual([]);
            expect(calls.lists).toHaveLength(2);
            expect(calls.lists[0]).toHaveLength(15);
        } finally {
            vi.useRealTimers();
        }
    });

    test('a skip over its cap: the list at once, and at each read until readEveryMs passes; then the skip again',
        async () => {
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

            try {
                const state = { found: /** @type {{ lane: string, fireAtMs: number }[] | null} */ (null) };
                const { firing, calls } = firingOf(state);

                firing.start();
                await vi.advanceTimersByTimeAsync(10);
                // The read that found too many lanes fires from the list
                expect(calls.skips).toHaveLength(1);
                expect(calls.lists).toHaveLength(1);
                expect(calls.lists[0]).toHaveLength(20);
                state.found = [{ lane: 'h5', fireAtMs: Date.now() + 3_600_000 }];
                await vi.advanceTimersByTimeAsync(9000);
                expect(calls.skips).toHaveLength(1);
                expect(calls.lists).toHaveLength(10);
                // 10 s after the skip over its cap: the skip again, under it now
                await vi.advanceTimersByTimeAsync(1000);
                expect(calls.skips).toHaveLength(2);
                expect(calls.lists).toHaveLength(10);
                await vi.advanceTimersByTimeAsync(3000);
                await firing.stop();
                expect(calls.skips).toHaveLength(5);
                expect(calls.lists).toHaveLength(10);
            } finally {
                vi.useRealTimers();
            }
        });

    test('a skip over its cap again after readEveryMs: the list for readEveryMs more', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

        try {
            const { firing, calls } = firingOf({ found: null });

            firing.start();
            await vi.advanceTimersByTimeAsync(25_000);
            await firing.stop();
            // At 0, 10 s and 20 s
            expect(calls.skips).toHaveLength(3);
            expect(calls.lists).toHaveLength(26);
        } finally {
            vi.useRealTimers();
        }
    });
});

test('a lane mounted during a skip read: left out of that read, whose since it has not; read at the next', async () => {
    /** @type {{ insert: string[], stamp: string[], since: Map<string, number> }[]} */
    const covers = [];
    /** @type {{ type: string }[]} */
    const events = [];
    const skip = holdingFirst(async () => ({ dbNowMs: Date.now(),
        lanes: [{ lane: 'late', fireAtMs: Date.now() + 3_600_000 }] }));
    const store = {
        readAllDatabaseLanes: skip.read,
        readDatabaseLanes: async () => ({ dbNowMs: Date.now(), lanes: [] }),
        coverLanes: async (/** @type {(typeof covers)[number]} */ lanes) => {
            // As the stores: an invalid time throws
            for (const ms of lanes.since.values()) {
                new Date(ms).toISOString();
            }

            covers.push(lanes);
        },
        fireDatabaseSlots: async () => ({ clock: null, decided: [], busy: [], deferred: [], failed: [], unreadable: [],
            locked: 0 }),
    };
    const firing = createScheduleFiring({
        store: /** @type {any} */ (store), defaults: /** @type {any} */ ({}), maxPayloadBytes: 1000,
        notifyChannel: null, pollIntervalMs: 60_000, onCreated: () => {}, emit: event => events.push(event),
        logger: undefined, timings: {},
    });

    for (let index = 0; index < 16; index++) {
        firing.add(/** @type {any} */ ({ name: `h${index}` }));
    }

    firing.start();
    await vi.waitFor(() => expect(skip.count()).toBe(1));
    firing.add(/** @type {any} */ ({ name: 'late' }));
    skip.release();
    // The add's read: it covers the lane, from when it was first read
    await vi.waitFor(() => expect(covers).toHaveLength(1));
    await firing.stop();
    expect(events).toStrictEqual([]);
    expect(skip.count()).toBe(2);
    expect(covers[0].insert).toStrictEqual(['late']);
    expect(Number.isFinite(covers[0].since.get('late'))).toBe(true);
});

test('a lane unmounted during a skip read: neither covered nor fired from that read', async () => {
    /** @type {{ insert: string[], stamp: string[] }[]} */
    const covers = [];
    /** @type {string[]} */
    const fires = [];
    // Both due; `gone` first, as a skip reads the lanes in order
    const skip = holdingFirst(async () => ({ dbNowMs: Date.now(),
        lanes: [{ lane: 'gone', fireAtMs: Date.now() - 1000 }, { lane: 'h0', fireAtMs: Date.now() - 1000 }] }));
    const store = {
        readAllDatabaseLanes: skip.read,
        readDatabaseLanes: async () => ({ dbNowMs: Date.now(), lanes: [] }),
        coverLanes: async (/** @type {(typeof covers)[number]} */ lanes) => {
            covers.push(lanes);
        },
        fireDatabaseSlots: async (/** @type {{ lane: string }} */ { lane }) => {
            fires.push(lane);

            return { clock: null, decided: [], busy: [], deferred: [], failed: [], unreadable: [], locked: 0 };
        },
    };
    const firing = createScheduleFiring({
        store: /** @type {any} */ (store), defaults: /** @type {any} */ ({}), maxPayloadBytes: 1000,
        notifyChannel: null, pollIntervalMs: 60_000, onCreated: () => {}, emit: () => {}, logger: undefined,
        timings: {},
    });

    for (let index = 0; index < 16; index++) {
        firing.add(/** @type {any} */ ({ name: `h${index}` }));
    }

    firing.add(/** @type {any} */ ({ name: 'gone' }));
    firing.start();
    await vi.waitFor(() => expect(skip.count()).toBe(1));
    firing.remove(/** @type {any} */ ({ name: 'gone' }));
    skip.release();
    // The fire of h0, after that of `gone` had it not been left out
    await vi.waitFor(() => expect(fires).toContain('h0'));
    await firing.stop();
    expect(fires).toStrictEqual(['h0']);
    expect(covers.flatMap(({ insert, stamp }) => insert.concat(stamp))).not.toContain('gone');
});

test('a lane unmounted during a read, mounted again later: its coverage starts at the remount, not at that read',
    async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

        try {
            /** @type {{ insert: string[], since: Map<string, number> }[]} */
            const covers = [];
            const state = { rows: /** @type {{ lane: string, fireAtMs: number }[]} */ ([]) };
            const { promise: released, resolve: release } = Promise.withResolvers();
            // The second read waits for release()
            const gates = [undefined, released];
            let reads = 0;
            const store = {
                readDatabaseLanes: async () => {
                    const snapshot = state.rows;

                    await gates[reads++];

                    return { dbNowMs: Date.now(), lanes: snapshot };
                },
                coverLanes: async (/** @type {(typeof covers)[number]} */ lanes) => {
                    covers.push(lanes);
                },
                fireDatabaseSlots: async () => ({ clock: null, decided: [], busy: [], deferred: [], failed: [],
                    unreadable: [], locked: 0 }),
            };
            const firing = createScheduleFiring({
                store: /** @type {any} */ (store), defaults: /** @type {any} */ ({}), maxPayloadBytes: 1000,
                notifyChannel: null, pollIntervalMs: 1000, onCreated: () => {}, emit: () => {}, logger: undefined,
                timings: {},
            });

            firing.add(/** @type {any} */ ({ name: 'keep' }));
            firing.add(/** @type {any} */ ({ name: 'x' }));
            firing.start();
            await vi.advanceTimersByTimeAsync(1000);
            expect(reads).toBe(2);
            firing.remove(/** @type {any} */ ({ name: 'x' }));
            await vi.advanceTimersByTimeAsync(500);
            release(undefined);
            // The reads of `keep` go on, with no gap
            await vi.advanceTimersByTimeAsync(5000);

            const remountedAt = Date.now();

            state.rows = [{ lane: 'x', fireAtMs: remountedAt + 3_600_000 }];
            firing.add(/** @type {any} */ ({ name: 'x' }));
            await vi.advanceTimersByTimeAsync(0);
            await firing.stop();
            expect(covers).toHaveLength(1);
            expect(covers[0].insert).toStrictEqual(['x']);
            expect(covers[0].since.get('x')).toBe(remountedAt);
        } finally {
            vi.useRealTimers();
        }
    });
