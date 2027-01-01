import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createKeyUnblocks } from './key_unblocks.js';

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

/**
 * @param {() => Promise<string[]>} unblock
 * @returns {{ unblocks: import('./key_unblocks.js').KeyUnblocks, calls: string[][], setState: (to: any) => void }}
 */
function unblocksOver(unblock) {
    /** @type {string[][]} */
    const calls = [];
    let state = 'started';
    const unblocks = createKeyUnblocks(/** @type {any} */ ({
        store: {
            unblock: (/** @type {string[]} */ keys) => {
                calls.push(keys);

                return unblock();
            },
        },
        state: () => state,
        setTimer: setTimeout,
        clearTimer: clearTimeout,
        wake: () => {},
        hintChannel: { publish: () => {} },
        reportError: () => {},
    }));

    return {
        unblocks,
        calls,
        setState: (to) => {
            state = to;
        },
    };
}

test('unblockPassed: at once, then every 100 ms at most, with the keys that came meanwhile', async () => {
    const { unblocks, calls } = unblocksOver(async () => []);

    unblocks.unblockPassed([]);
    expect(unblocks.busy()).toBe(false);
    unblocks.unblockPassed(['a']);
    expect(unblocks.busy()).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toStrictEqual([['a']]);

    unblocks.unblockPassed(['a', 'b']);
    unblocks.unblockPassed(['b', 'c']);
    await vi.advanceTimersByTimeAsync(99);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toStrictEqual([['a'], ['a', 'b', 'c']]);
    expect(unblocks.busy()).toBe(false);

    // Long after the last one: at once again
    await vi.advanceTimersByTimeAsync(1000);
    unblocks.unblockPassed(['d']);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(3);
});

test('unblockPassed: close() waits for the one that runs, and none comes after it', async () => {
    const running = Promise.withResolvers();
    const { unblocks, calls, setState } = unblocksOver(() => running.promise);
    let settled = false;

    unblocks.unblockPassed(['a']);
    await vi.advanceTimersByTimeAsync(0);
    unblocks.unblockPassed(['b']);
    setState('closing');

    const waiting = (async () => {
        await unblocks.settled();
        settled = true;
    })();

    await vi.advanceTimersByTimeAsync(200);
    expect(settled).toBe(false);
    running.resolve([]);
    await waiting;
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toStrictEqual([['a']]);
});

test('unblockPassed: another unblock of a key meanwhile does its work', async () => {
    const { unblocks, calls } = unblocksOver(async () => []);

    unblocks.unblockPassed(['a']);
    await vi.advanceTimersByTimeAsync(0);
    unblocks.unblockPassed(['a', 'b']);
    await unblocks.unblockKeys(['a']);
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toStrictEqual([['a'], ['a'], ['b']]);

    unblocks.unblockPassed(['c']);
    await unblocks.unblockKeys(['c']);
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(4);
    expect(unblocks.busy()).toBe(false);
});

test.each(['idle', 'closing', 'closed'])('unblockPassed: %s when its timer fires: no query, the keys wait for resume()', async (to) => {
    const { unblocks, calls, setState } = unblocksOver(async () => []);

    unblocks.unblockPassed(['a']);
    setState(to);
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toStrictEqual([]);
    expect(unblocks.busy()).toBe(false);

    setState('started');
    unblocks.resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toStrictEqual([['a']]);
});

test('unblockPassed: the keys that came during the last one before idle wait for resume(); clear() forgets them', async () => {
    const running = Promise.withResolvers();
    const { unblocks, calls, setState } = unblocksOver(() => running.promise);

    unblocks.unblockPassed(['a']);
    await vi.advanceTimersByTimeAsync(0);
    unblocks.unblockPassed(['b']);
    setState('idle');
    running.resolve([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toStrictEqual([['a']]);

    setState('draining');
    unblocks.resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toStrictEqual([['a'], ['b']]);

    setState('idle');
    unblocks.unblockPassed(['c']);
    unblocks.clear();
    setState('started');
    unblocks.resume();
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(2);
});

test('unblockPassed while draining: no pause; after 50 in a row the keys wait for resume()', async () => {
    const { unblocks, calls, setState } = unblocksOver(async () => []);
    const pass = async (/** @type {number} */ times) => {
        for (let n = 0; n < times; n++) {
            unblocks.unblockPassed(['a']);
            // oxlint-disable-next-line no-await-in-loop -- one after the other
            await vi.advanceTimersByTimeAsync(0);
        }
    };

    setState('draining');
    unblocks.resume();
    await pass(60);
    expect(calls).toHaveLength(50);
    expect(unblocks.busy()).toBe(false);

    // A job started
    unblocks.resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(51);
});

test('the look after an unblock: a lost rate key gets its unblock again, a slot key too; then longer pauses', async () => {
    /** @type {{ at: number, what: string, keys: unknown }[]} */
    const calls = [];
    const note = (/** @type {string} */ what, /** @type {unknown} */ keys) => calls.push(
        { at: Date.now(), what, keys });
    const rooms = [['@api', 'shared'], ...Array.from({ length: 20 }, () => [])];
    const startedAt = Date.now();
    const unblocks = createKeyUnblocks(/** @type {any} */ ({
        store: {
            unblock: async (/** @type {string[]} */ keys) => {
                note('unblock', keys);

                return [];
            },
            unblockRates: async (/** @type {string[]} */ keys) => {
                note('unblockRates', keys);

                return { lanes: [], waits: [] };
            },
            lookAtLines: async () => {
                note('look', null);

                return { room: rooms.shift(), last: null, any: true };
            },
        },
        limitLanes: () => ['limited'],
        state: () => 'started',
        setTimer: setTimeout,
        clearTimer: clearTimeout,
        wake: () => {},
        hintChannel: { publish: () => {} },
        reportError: (/** @type {string} */ _operation, /** @type {unknown} */ error) => {
            throw error;
        },
    }));

    await unblocks.unblockKeys(['customer:a']);
    await vi.advanceTimersByTimeAsync(6400);
    expect(calls.map(({ at, what, keys }) => [at - startedAt, what, keys])).toStrictEqual([
        [0, 'unblock', ['customer:a']],
        [900, 'look', null], [900, 'unblockRates', ['@api']], [900, 'unblock', ['shared']],
        // Found none: after twice the time
        [1800, 'look', null], [3600, 'look', null],
    ]);
    await vi.advanceTimersByTimeAsync(60_000);
    // 7.2 s, 14.4 s, then 15 s at most
    expect(calls.filter(({ what }) => what === 'look').map(({ at }) => at - startedAt))
        .toStrictEqual([900, 1800, 3600, 7200, 14_400, 28_800, 43_800, 58_800]);
});
