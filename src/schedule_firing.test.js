import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, test } from 'vitest';
import { createScheduleFiring } from './schedule_firing.js';

/**
 * A firing of the lane `l` on a fake store: `rows` are its database-defined rows; a fire takes them.
 * @param {{ blockRead?: number }} [options] The read of this number waits for `release`.
 * @returns {{ firing: ReturnType<typeof createScheduleFiring>, state: { reads: number, fires: number,
 *     rows: { lane: string, fireAtMs: number }[] }, release: () => void }}
 */
function fakeFiring({ blockRead = 0 } = {}) {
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
        pollIntervalMs: 60_000,
        onCreated: () => {},
        emit: () => {},
        logger: undefined,
        timings: { wakeAgainMs: [100, 300] },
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
        const { firing, state } = fakeFiring();

        firing.start();
        await sleep(20);
        firing.wake('l', false);
        await sleep(20);
        // The commit, after the read of the wake
        state.rows = [{ lane: 'l', fireAtMs: Date.now() }];
        await sleep(150);
        expect(state.fires).toBe(1);
        await sleep(250);
        await firing.stop();
        // The start, the wake, its reads again at 100 and 300 ms, and the read after the fire
        expect(state.reads).toBe(5);
    });
});
