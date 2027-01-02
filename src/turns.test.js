import { describe, expect, test, vi } from 'vitest';
import { createTurns } from './turns.js';

/** @typedef {import('./limit_turns.js').TurnView} TurnView */

const ROW = { lastGroup: null, usedMs: 0, keep: null };
const OWNER = { lockToken: 't', lockedBy: 'p', leaseMs: 1000 };
/** @type {TurnView} */
const NOTHING = {
    places: [], held: new Map(), debts: new Map(), lines: new Set(), openHomes: [], fullHomes: [], waitMs: null,
    others: [], lanes: [], owners: [], blocked: false, nextDelayMs: null,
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
                params.placesOf(new Map((rows ?? params.keys).map(key => [key, ROW])));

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

const claimOf = (/** @type {string} */ lane, /** @type {number} */ waitedMs) => (
    { key: 'shared', lane, since: 1, waitedMs, seenMs: 0 });

describe('a lane that waits for a full key, in a process with other work', () => {
    const full = place('shared', [], { room: 0 });
    const other = place('', [{ ...job('b1', []), lane: 'm' }], { lane: 'm' });
    /**
     * @param {number[]} times The turns, each with one free slot of the process.
     * @param {any[]} lanes
     * @returns {Promise<number[][]>} Of each turn: the started jobs, and the slots in hand.
     */
    const turnsAt = async (times, lanes) => {
        vi.useFakeTimers({ toFake: ['Date'] });

        const { turns, take } = setup(() => ({ places: [full, other], held: new Map([['shared', new Set([0])]]), lanes }));
        const results = [];

        for (const ms of times) {
            vi.setSystemTime(1_000_000 + ms);
            turns.ended(['shared'], null);
            // oxlint-disable-next-line no-await-in-loop -- a turn after the other
            const { jobs, inHand } = await take({ lanes: ['l', 'm'], want: 1, freeOf: () => 1 });

            results.push([jobs.length, inHand]);
        }

        vi.useRealTimers();

        return results;
    };

    test('a slot of the process stays free for it, 100 ms to 1 s by its wait, then not for ten times as long', async () => {
        const beside = claimOf('elsewhere', 50);

        await expect(turnsAt([0, 90, 110, 900, 1120], [beside, claimOf('l', 0)])).resolves.toStrictEqual(
            [[0, 1], [0, 1], [1, 0], [1, 0], [0, 1]]);
        await expect(turnsAt([0, 400, 510], [beside, claimOf('l', 5000)])).resolves.toStrictEqual([[0, 1], [0, 1], [1, 0]]);
        // However long: the other work goes on
        await expect(turnsAt([0, 900, 1010], [beside, claimOf('l', 600_000)])).resolves.toStrictEqual([[0, 1], [0, 1], [1, 0]]);
    });

    test('alone at the key, or after a slot that it did not take, it has none', async () => {
        await expect(turnsAt([0], [claimOf('l', 0)])).resolves.toStrictEqual([[1, 0]]);
        await expect(turnsAt([0], [claimOf('elsewhere', 50), claimOf('l', -500)])).resolves.toStrictEqual([[1, 0]]);
    });
});

test('a key that the database says has room is read, also if it was put off for long', async () => {
    const waits = [place('@per:a', [], { room: 0 })];
    const views = [{ places: waits, waitMs: 3_600_000, blocked: true }, { blocked: true }, { blocked: true }];
    let n = 0;
    const { turns, take, keysOfTurns } = setup(
        () => views[n++], { lookAtLines: async () => ({ room: ['@per:a'], last: null, any: true }) });

    turns.ended(['@per:a'], null);
    await take();
    await take();
    expect(keysOfTurns).toStrictEqual([['@per:a'], ['@per:a']]);
});

test('the jobs of a group hide others where other groups start: a look behind them, ever rarer while it shows none', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });

    const SHARED = { key: 'shared', max: 9 };
    const waits = (/** @type {string} */ id) => job(id, [SHARED, { key: 'token:dead', max: 1 }]);
    let n = 0;
    const view = () => ({
        places: [place('shared', [waits('a1'), waits('a2'), job(`b${n++}`, [SHARED])], { depth: 2 })],
        held: new Map([['token:dead', new Set([0])]]),
    });
    const moveJobs = vi.fn(async (/** @type {any[]} */ _moves) => ({ moved: 0, open: [] }));
    const { turns, take } = setup(view, { moveJobs });
    const looks = [];

    for (let ms = 0; ms < 6000; ms += 100) {
        vi.setSystemTime(1_000_000 + ms);
        turns.ended(['shared'], null);
        moveJobs.mockClear();
        // oxlint-disable-next-line no-await-in-loop -- a turn after the other
        await take();
        looks.push(...moveJobs.mock.calls.flatMap(([moves]) => moves.map(
            ({ group, key, hidden, most }) => [ms, group, key, hidden, most])));
    }

    vi.useRealTimers();
    expect(looks).toStrictEqual([
        // The first turn asks for the rows of its keys, to keep a slot for it
        [100, 'a', 'token:dead', true, 140], [800, 'a', 'token:dead', true, 280], [2200, 'a', 'token:dead', true, 560],
        [5000, 'a', 'token:dead', true, 1000],
    ]);
});

test('a job that others stand behind moves, also while another group moves from there all the time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });

    const one = { key: 'one', max: 9 };
    const waits = (/** @type {string} */ id) => job(id, [one, { key: 'token:dead', max: 1 }]);
    /** @type {any[][]} */
    let late = [[], []];
    const view = () => ({
        places: [place('one', [waits('a1'), waits('a2'), ...late[0]], { depth: 2 }), place('two', late[1])],
        held: new Map([['token:dead', new Set([0])], ['two', new Set([0])]]),
    });
    const moveJobs = vi.fn(async (/** @type {any[]} */ _moves) => ({ moved: 1, open: [] }));
    const { turns, take } = setup(view, { moveJobs });

    const play = async (/** @type {number} */ from) => {
        for (let ms = from; ms < from + 500; ms += 100) {
            vi.setSystemTime(1_000_000 + ms);
            turns.ended(['one'], null);
            // oxlint-disable-next-line no-await-in-loop -- a turn after the other
            await take();
        }
    };

    await play(0);
    late = [[waits('b1')], [job('b2', [one, { key: 'two', max: 1 }], { behind: ['one'] })]];
    await play(500);
    vi.useRealTimers();
    expect(moveJobs.mock.calls.flatMap(([moves]) => moves.map(({ group }) => group))).toContain('b');
});

test.each([
    ['leave it: it is read again soon, until all have left', 1, 30],
    ['cannot leave it, as the app holds them: it is read ever less often', 0, 15],
])('a line with more jobs than room, which all wait for another key and %s', async (_name, moved, reads) => {
    vi.useFakeTimers({ toFake: ['Date'] });

    const line = { key: 'customer:a', max: 1 };
    let left = 25;
    const view = (/** @type {{ keys: readonly string[] }} */ { keys }) => ({
        places: keys.filter(key => key === line.key).map(key => place(key, [0, 1].slice(0, left).map(n => (
            job(`a${n}`, [line, { key: 'token:dead', max: 1 }]))), { room: 1, depth: 2 })),
        held: new Map([['token:dead', new Set([0])]]),
    });
    const moveJobs = vi.fn(async () => {
        left -= moved;

        return { moved, open: [] };
    });
    const { turns, take, keysOfTurns } = setup(view, { moveJobs });

    vi.setSystemTime(1_000_000);
    turns.ended(['customer:a'], null);

    for (let ms = 0; ms < 2000; ms += 25) {
        vi.setSystemTime(1_000_000 + ms);
        // oxlint-disable-next-line no-await-in-loop -- a turn after the other
        await take();
    }

    vi.useRealTimers();
    expect(left).toBe(25 - (25 * moved));
    expect(keysOfTurns.filter((/** @type {string[]} */ keys) => keys.includes('customer:a')).length).toBeLessThan(reads);
});

test('looks behind the jobs of a group at two places: each has its own times', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });

    const dead = { key: 'token:dead', max: 1 };
    let n = 0;
    let limit = { key: 'one', max: 9 };
    const view = () => ({
        places: [place(limit.key, [job('a1', [limit, dead]), job(`b${n++}`, [limit])], { depth: 1 })],
        held: new Map([['token:dead', new Set([0])]]),
    });
    const moveJobs = vi.fn(async (/** @type {any[]} */ _moves) => ({ moved: 0, open: [] }));
    const { turns, take } = setup(view, { moveJobs });
    /** @type {string[]} */
    const looks = [];

    const play = async (/** @type {number} */ from, /** @type {number} */ to) => {
        for (let ms = from; ms < to; ms += 100) {
            vi.setSystemTime(1_000_000 + ms);
            turns.ended([limit.key], null);
            moveJobs.mockClear();
            // oxlint-disable-next-line no-await-in-loop -- a turn after the other
            await take();
            looks.push(...moveJobs.mock.calls.flatMap(([moves]) => moves.map(move => `${ms} ${move.place}`)));
        }
    };

    await play(0, 3000);
    // Its first look comes when those at the other place are rare
    limit = { key: 'two', max: 9 };
    await play(3000, 5000);
    vi.useRealTimers();
    expect(looks.filter(look => look.endsWith('one'))).toHaveLength(3);
    expect(looks.find(look => look.endsWith('two'))).toMatch(/^3[01]00 /);
});
