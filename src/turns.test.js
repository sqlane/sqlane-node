import { describe, expect, test, vi } from 'vitest';
import { createTurns } from './turns.js';

/** @typedef {import('./limit_turns.js').TurnView} TurnView */

const OWNER = { lockToken: 't', lockedBy: 'p', leaseMs: 1000 };
/** @type {TurnView} */
const NOTHING = {
    places: [], held: new Map(), debts: new Map(), lines: new Set(), openHomes: [], fullHomes: false, waitMs: null,
    others: [], lanes: [], blocked: false, nextDelayMs: null,
};
const job = (/** @type {string} */ id, /** @type {any[]} */ limits, more = {}) => (
    { id, lane: 'l', group: id[0], runAtMs: 0, behind: [], limits, rateLimits: [], ...more });

/**
 * Turns over a fake store. `read` gives the view of a turn, by its request.
 * @param {(params: import('./store/store.js').TakeTurnParams) => Partial<TurnView>} read
 * @param {object} [store] More of the store.
 * @param {(chosen: any[]) => any[]} [startOf] Of the chosen jobs, those that nobody holds. Default: all.
 * @param {string[] | null} [rows] The keys that have a row. Null: all.
 * @returns {any}
 */
function setup(read, store = {}, startOf = chosen => chosen, rows = null) {
    /** @type {string[][]} */
    const keysOfTurns = [];
    /** @type {string[]} */
    const started = [];
    const reportError = vi.fn();
    const turns = createTurns({
        random: () => 0,
        tellLanes: () => {},
        reportError,
        store: /** @type {any} */ ({
            takeTurn: async (/** @type {import('./store/store.js').TakeTurnParams} */ params) => {
                keysOfTurns.push([...params.keys]);
                params.placesOf(new Map((rows ?? params.keys).map(key => [key, { lastGroup: null, keptMs: null }])));

                const view = { ...NOTHING, ...read(params) };
                const { choice } = params.choose(view);

                return { view, jobs: startOf(choice.chosen), lost: [] };
            },
            moveJobs: async () => ({ moved: 0, open: [] }),
            lookAtLines: async () => ({ room: [], last: null, any: false }),
            ...store,
        }),
    });
    const take = (slots = {}) => turns.take(
        { lanes: ['l'], fullLanes: false, want: 10, freeOf: () => 10, ...slots },
        { ...OWNER, start: jobs => started.push(...jobs.map(({ id }) => id)) },
    );

    return { turns, take, keysOfTurns, started, reportError };
}

const isFree = (/** @type {{ id: string }} */ { id }) => id !== 'a1';
const place = (/** @type {string} */ key, /** @type {any[]} */ jobs, more = {}) => ({
    status: /** @type {'pending' | 'blocked'} */ (key.includes(':') ? 'blocked' : 'pending'),
    lane: 'l', key, after: null, exists: true, room: 5, cut: false, depth: 9, jobs, ...more,
});
const twoJobs = (/** @type {string} */ key) => place(key, ['a', 'b'].map(name => job(`${name}${key}`, [{ key, max: 5 }])));

describe('what comes after the commit of a turn', () => {
    test.each(['moveJobs', 'lookAtLines'])('%s fails: the started jobs run, the error is told, the turns go on', async (
        name,
    ) => {
        const { take, started, reportError } = setup(() => ({
            blocked: true,
            places: [
                place('', [job('a1', [{ key: 'token:x', max: 1 }])]),
                place('token:y', [job('b1', [{ key: 'token:y', max: 5 }, { key: 'token:z', max: 0 }])]),
            ],
        }), { [name]: async () => { throw new Error('connection lost'); } });

        await expect(take()).resolves.toMatchObject({ jobs: [{ id: 'a1' }] });
        expect(started).toStrictEqual(['a1']);
        expect(reportError).toHaveBeenCalledOnce();
    });
});

describe('the agenda', () => {
    test('a key whose jobs wait for a slot of their lane does not keep the keys of ended jobs waiting', async () => {
        const lines = Array.from({ length: 100 }, (_, i) => `a:${String(i).padStart(3, '0')}`);
        const { turns, take, keysOfTurns } = setup(({ keys }) => ({
            places: keys.map(key => place(key, [job(`a${key}`, [{ key, max: 5 }])])),
        }));

        turns.ended(lines, 'a');

        for (let i = 0; i < 4; i++) {
            // oxlint-disable-next-line no-await-in-loop -- one turn after the other
            await take({ freeOf: () => 0 });
        }

        turns.ended(['b:1'], 'b');
        keysOfTurns.length = 0;
        await take({ freeOf: () => 0 });

        expect(keysOfTurns[0]).toContain('b:1');
        expect(keysOfTurns[0].length).toBeLessThanOrEqual(32);
    });

    test('many keys get room at once: each has a turn before one has its second', async () => {
        vi.useFakeTimers();

        try {
            const lines = Array.from({ length: 100 }, (_, i) => `a:${String(i).padStart(3, '0')}`);
            const { turns, take, started } = setup(({ keys }) => ({ places: keys.map(twoJobs) }));

            turns.ended(lines, 'a');
            await vi.advanceTimersByTimeAsync(1);

            for (let i = 0; i < 10; i++) {
                // oxlint-disable-next-line no-await-in-loop -- one turn after the other
                await take();
                // oxlint-disable-next-line no-await-in-loop -- the same
                await vi.advanceTimersByTimeAsync(1);
            }

            expect(new Set(started.map((/** @type {string} */ id) => id.slice(1))).size).toBe(100);
        } finally {
            vi.useRealTimers();
        }
    });

    test('a line of a rate key with several groups gets its row: without one, no turn knows which group is next', async () => {
        const rateLimits = [{ key: '@r:x', max: 1, per_us: 1_000_000, burst: 1, cost: 1 }];
        const waiting = ['a1', 'b1'].map(id => job(id, [], { rateLimits }));
        /** @type {string[][]} */
        const created = [];
        const { turns, take } = setup((params) => {
            created.push([...params.create]);

            return { debts: new Map([['@r:x', 0]]), places: params.keys.map(key => place(key, waiting)) };
        }, {}, chosen => chosen, []);

        turns.ended(['@r:x'], 'a');
        await take();
        await take();
        expect(created).toStrictEqual([[], ['@r:x']]);
    });

    test('a home that gave nothing is read again after a while, also when the loop never pauses', async () => {
        vi.useFakeTimers();

        try {
            // Its only job is not due
            const { take, turns, keysOfTurns } = setup(({ keys }) => ({
                openHomes: ['k'].filter(key => !keys.includes(key)),
                places: keys.map(key => place(key, [], { cut: true })),
            }));
            const reads = () => keysOfTurns.filter((/** @type {string[]} */ keys) => keys.includes('k')).length;

            for (let i = 0; i < 20; i++) {
                // oxlint-disable-next-line no-await-in-loop -- one turn after the other
                await take();
            }

            expect(reads()).toBe(1);

            await vi.advanceTimersByTimeAsync(30);
            await take();
            expect(reads()).toBe(2);

            // A new job may be there: at once
            turns.woken();
            await take();
            expect(reads()).toBe(3);
        } finally {
            vi.useRealTimers();
        }
    });

    test('without a slot, nothing is forgotten and nothing spins: the key is read by the next turn', async () => {
        const { turns, take, keysOfTurns } = setup(({ keys }) => ({
            places: ['a:1', 'a:2'].filter(key => keys.includes(key)).map(key => place(key, [job(key, [{ key, max: 5 }])])),
        }));

        turns.ended(['a:1', 'a:2'], 'a');
        await expect(take({ want: 1 })).resolves.toMatchObject({ again: false, jobs: [{ id: 'a:1' }] });
        await take({ want: 1 });
        expect(keysOfTurns[1]).toContain('a:2');
    });

    test('the app holds the last job of all: a turn looks again soon, though it reads no job meanwhile', async () => {
        // The database leaves out the jobs that are passed over
        const { take } = setup(({ passed }) => ({ places: [place('', [job('a1', [])])].slice(passed.length) }), {}, () => []);

        await expect(take()).resolves.toMatchObject({ jobs: [], again: true });

        const { delayMs } = await take();

        expect(delayMs).toBeGreaterThan(0);
        expect(delayMs).toBeLessThanOrEqual(500);
    });

    test('a turn that fails gives its keys back', async () => {
        const read = vi.fn(() => ({})).mockImplementationOnce(() => {
            throw new Error('connection lost');
        });
        const { turns, take, keysOfTurns } = setup(read);

        turns.ended(['a:1'], 'a');
        await expect(take()).rejects.toThrow('connection lost');
        await take();
        expect(keysOfTurns[1]).toStrictEqual(['a:1']);
    });
});

test('a look that began in the middle goes on with the first keys at once, then not for a while', async () => {
    /** @type {string[]} */
    const looks = [];
    const { take } = setup(() => ({ blocked: true }), {
        lookAtLines: async (/** @type {string} */ after) => {
            looks.push(after);

            return { room: [], last: null, any: true };
        },
    });

    await expect(take()).resolves.toMatchObject({ delayMs: 0 });
    await take();
    await take();
    expect(looks).toStrictEqual(['!', '']);
});

describe('the jobs that others hold', () => {
    test('a job that the app holds is passed over, the job after it starts; for a lost slot, no job is', async () => {
        /** @type {(readonly string[])[]} */
        const passed = [];
        /** @type {string[]} */
        let lost = [];
        const { take, started } = setup(() => ({}), {
            takeTurn: async (/** @type {import('./store/store.js').TakeTurnParams} */ params) => {
                passed.push([...params.passed]);
                params.placesOf(new Map());

                const view = { ...NOTHING, places: [place('', [job('a1', []), job('a2', [])])] };
                const { choice } = params.choose(view);

                return { view, jobs: choice.chosen.filter(isFree), lost };
            },
        });

        lost = ['a1'];
        await expect(take({ want: 1 })).resolves.toMatchObject({ lost: true });
        lost = [];
        await expect(take({ want: 1 })).resolves.toMatchObject({ lost: false, again: true });
        await take({ want: 1 });
        expect(started).toStrictEqual(['a2']);
        expect(passed).toStrictEqual([[], [], ['a1']]);
    });
});

describe('a lane whose jobs at a shared key wait for other keys', () => {
    test('a full key: the lane is not taken for one that waits for it, until one of the other keys frees', async () => {
        /** @type {unknown[]} */
        const waits = [];
        const limits = [{ key: 'shared', max: 1 }, { key: 'customer:a', max: 1 }];
        // A lane of another process, and how this one said that it waits
        const lanes = ['other', 'l'].map((lane, n) => ({ key: 'shared', lane, since: [1, null][n], seenMs: 0 }));
        const open = {
            places: [place('shared', [job('a1', limits)], { room: 1 })], held: new Map([['customer:a', new Set([0])]]), lanes,
        };
        const full = { places: [place('shared', [], { room: 0 })], held: new Map([['shared', new Set([0])]]), lanes };
        let view = open;
        const { turns, take } = setup((params) => {
            const { choose } = params;

            params.choose = (read) => {
                const chose = choose(read);

                waits.push(chose.waits.map(({ wait }) => wait));

                return chose;
            };

            return view;
        });
        const turnAt = async (/** @type {string[]} */ ended) => {
            turns.ended(ended, null);
            await take();

            return waits.at(-1);
        };

        await expect(turnAt(['shared'])).resolves.toStrictEqual([]);
        view = full;
        await expect(turnAt(['shared'])).resolves.toStrictEqual([]);
        // The customer has a slot again, as far as this process knows: the job may wait for the shared key
        await expect(turnAt(['shared', 'customer:a'])).resolves.toStrictEqual(['keep']);
    });
});
