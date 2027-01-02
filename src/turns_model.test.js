import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { playTurns, randomOf, randomRound } from '../test/support/turn_model.js';

// Minutes of simulated time: more than 5 s of real time on a slow machine
vi.setConfig({ testTimeout: 60_000 });

/**
 * The promises of the turns (limit_turns.js), whatever the order in which the turns of several processes meet:
 * a. a free slot of a key with a job that could start is not left unused for long;
 * b. each lane and group with such a job has its part, whatever its process does beside it, and whatever the jobs
 *    before it wait for;
 * c. a job that needs several busy keys starts now and then, and the others lose little of their part;
 * d. a process without anything to start takes few turns.
 * Each of these cases stood still at some time. The model stops one turn of 33 for up to 0.7 s, as a database may.
 */
const LIMITS = {
    'k': { max: 1 }, 'k5': { max: 5 }, 'm': { max: 100 }, 'own:': { max: 1 }, 'held:t': { max: 1 },
    '@hourly:': { max: 1, perMs: 3_600_000 }, '@wide': { max: 1000, perMs: 1000 },
};
const lane = (/** @type {string} */ name, /** @type {string[]} */ keys, /** @type {number} */ jobMs, more = {}) => (
    { name, keys, jobMs, jobs: 30, refill: true, ...more });
const ofX = { groupOf: () => 'x' };
// The first `count` jobs need quota too
const withQuota = (/** @type {number} */ count) => (/** @type {number} */ n) => (n < count ? ['own:', '@hourly:'] : ['own:']);
// Ten older jobs of the group wait for a key that is never free
const behindTen = (/** @type {string} */ key, /** @type {string} */ name) => ({
    groupOf: (/** @type {number} */ n) => (n < 16 ? 'x' : `${name}${n % 3}`),
    keysOf: (/** @type {number} */ n) => (n < 10 ? [key, 'held:t'] : [key]),
});
const ofGroups = (/** @type {string} */ name) => ({ groupOf: (/** @type {number} */ n) => `${name}${n % 3}` });
const holder = lane('z', ['held:t'], 1e6, { jobs: 1, refill: false });
const each = (/** @type {string[]} */ ...lanes) => lanes.map(name => ({ slots: 10, lanes: [name] }));
/** @type {[string, { lanes: any[], processes: any[] }, Record<string, number>][]} The fewest starts in 25 s */
const CASES = [
    ['a lane without quota beside another one', {
        lanes: [lane('a', ['k', '@hourly:'], 10), lane('b', ['k'], 10)], processes: each('a', 'b'),
    }, { b: 1500 }],
    ['a lane in a process with other work', {
        lanes: [lane('a', ['k'], 20), lane('b', ['k'], 50), lane('d', ['m'], 200)],
        processes: [{ slots: 1, lanes: ['a', 'd'] }, ...each('b')],
    }, { a: 30, b: 300, d: 90 }],
    ['the same with long jobs at the key', {
        lanes: [lane('a', ['k'], 20), lane('b', ['k'], 500), lane('d', ['m'], 200)],
        processes: [{ slots: 1, lanes: ['a', 'd'] }, ...each('b')],
    }, { a: 3, b: 40, d: 90 }],
    ['a shared key and a busy key of its own', {
        lanes: [lane('a', ['k', 'own:'], 20, ofX), lane('b', ['k'], 20), lane('c', ['own:'], 20, ofX)],
        processes: each('a', 'b', 'c'),
    }, { a: 15, b: 600, c: 600 }],
    ['the jobs behind older ones that wait for another key', {
        lanes: [holder, lane('r', ['k5'], 5, { ...behindTen('k5', 'r'), jobs: 16, refill: false }), lane('b', ['k5'], 20)],
        processes: [{ slots: 4, lanes: ['r', 'b'] }, ...each('z')],
    }, { r: 6, b: 4000 }],
    ['a shared rate limit with plenty of quota beside a lane without one', {
        lanes: [lane('a', ['k', '@wide'], 500, ofX), lane('b', ['k'], 500)], processes: each('a', 'b'),
    }, { a: 15, b: 15 }],
    ['a job of another lane waits for a key that is never free: the same customer, one process', {
        lanes: [holder, lane('q', ['k5', 'held:t'], 5, { ...ofX, jobs: 1, refill: false }),
            lane('r', ['k5'], 5, { ...behindTen('k5', 'r'), groupOf: () => 'x', jobs: 16, refill: false })],
        processes: [{ slots: 4, lanes: ['q', 'r'] }, ...each('z')],
    }, { r: 6 }],
    ['a lane whose key is never free for long', {
        lanes: [lane('a', ['k'], 300), lane('b', ['k'], 300)], processes: each('a', 'b'),
    }, { a: 25, b: 25 }],
    ['the same with jobs that take longer than any claim', {
        lanes: [lane('a', ['k'], 2000), lane('b', ['k'], 2000)], processes: each('a', 'b'),
    }, { a: 4, b: 4 }],
    ['the same in a line, where the other lane comes later', {
        lanes: [lane('z', ['own:'], 3000, { ...ofX, jobs: 1, refill: false }), lane('a', ['own:'], 50, ofX),
            lane('c', ['own:'], 50, ofX)],
        processes: [...each('z', 'a'), { slots: 10, lanes: ['c'], from: 4000 }],
    }, { a: 40, c: 40 }],
    ['short jobs: a change of the lane costs more than a job', {
        lanes: [lane('a', ['k'], 5), lane('b', ['k'], 5)], processes: each('a', 'b'),
    }, { a: 700, b: 700 }],
    ['the same lane in a full process and in a free one', {
        lanes: [lane('a', ['k'], 200), lane('b', ['k'], 200), lane('d', ['m'], 30)],
        processes: [{ slots: 1, lanes: ['a', 'd'] }, ...each('a', 'b')],
    }, { a: 40, b: 40, d: 300 }],
];

/** Lanes that keep one key busy each, and beside them those that need several of them, each in a process of its own */
const SHARED = Object.fromEntries(
    ['x', 'y', 'w', 'n0', 'n1', 'n2', 'n3', 'n4', 'n5'].map(key => [key, { max: 1 }]));
const beside = (/** @type {number} */ jobMs, /** @type {string[]} */ busy,
    /** @type {Record<string, string[]>} */ several) => {
    const lanes = [...busy.map(key => lane(key, [key], jobMs)),
        ...Object.entries(several).map(([name, keys]) => lane(name, keys, jobMs))];

    return { limits: SHARED, mostMs: 120_000, lanes, processes: each(...lanes.map(({ name }) => name)) };
};

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(() => {
    vi.useRealTimers();
});

const play = (/** @type {any} */ params) => playTurns({ jobs: 20, ...params, setNow: ms => vi.setSystemTime(ms) });

/**
 * @param {readonly number[]} seeds
 * @param {(seed: number) => object} paramsOf
 * @returns {Promise<(Awaited<ReturnType<typeof playTurns>> & { seed: number })[]>}
 */
async function playAll(seeds, paramsOf) {
    const rounds = [];

    for (const seed of seeds) {
        // oxlint-disable-next-line no-await-in-loop -- the clock is one
        rounds.push({ seed, ...await play(paramsOf(seed)) });
    }

    return rounds;
}

test.each([
    ['two lanes that leave each other a slot, at two keys', [139, 158, 2006, 2036, 2046, 4001]],
    ['the wait for the quota of one key, noted at another one', [219, 351, 2345, 4476, 4493]],
    ['a job that waits for its quota, in the place of another key', [20_411]],
    ['more', Array.from({ length: 60 }, (_, i) => 10_000 + i)],
    ['the jobs of a lane need different limits', [728, 768, ...Array.from({ length: 30 }, (_, i) => 20_000 + i)], true],
])('random lanes, keys and processes: no job waits for nothing, no limit is exceeded: %s', async (_name, seeds, isMixed = false) => {
    const rounds = await playAll(seeds, seed => ({ ...randomRound(seed, isMixed), mostMs: 60_000 }));

    expect(rounds.filter(({ over }) => over > 0)).toStrictEqual([]);
    expect(rounds.filter(({ mostIdleMs }) => mostIdleMs > 2500)).toStrictEqual([]);
});

test.each(CASES)('each lane has its part: %s', async (_name, { lanes, processes }, least) => {
    const rounds = await playAll([1, 2, 3], seed => (
        { limits: LIMITS, lanes, processes, mostMs: 25_000, random: randomOf(seed * 7919) }));

    for (const [name, starts] of Object.entries(least)) {
        expect(Math.min(...rounds.map(round => round.starts[name]))).toBeGreaterThanOrEqual(starts);
    }

    expect(Math.max(...rounds.map(({ mostIdleMs }) => mostIdleMs))).toBeLessThan(2500);
});

test.each(/** @type {[string, any, Record<string, number>][]} */ ([
    ['two limits, 200 ms', beside(200, ['x', 'y'], { all: ['x', 'y'] }), { all: 15, x: 420 }],
    ['two limits, 1 s', beside(1000, ['x', 'y'], { all: ['x', 'y'] }), { all: 5, x: 90 }],
    ['three limits, 200 ms', beside(200, ['x', 'y', 'w'], { all: ['x', 'y', 'w'] }), { all: 9, x: 450 }],
    ['pairs that overlap, 200 ms', beside(200, ['x', 'y', 'w'], { xy: ['x', 'y'], yw: ['y', 'w'], wx: ['w', 'x'] }),
        { xy: 5, yw: 5, wx: 5, x: 380 }],
]))('a job that needs several busy limits has its part, and the others theirs: %s', async (_name, params, least) => {
    const rounds = await playAll([1], seed => ({ ...params, random: randomOf(seed * 7919) }));

    for (const [name, starts] of Object.entries(least)) {
        expect(Math.min(...rounds.map(round => round.starts[name]))).toBeGreaterThanOrEqual(starts);
    }

    expect(Math.max(...rounds.map(({ over }) => over))).toBe(0);
});

test('six lanes need a key and a busy one each: the lane that needs only the first loses little', async () => {
    const other = Array.from({ length: 6 }, (_, i) => `n${i}`);
    const [{ starts }] = await playAll([1], () => ({
        limits: SHARED, mostMs: 30_000, random: randomOf(7919),
        lanes: [lane('x', ['x'], 50), ...other.flatMap(key => [lane(key, [key], 200), lane(`x${key}`, ['x', key], 20)])],
        processes: each('x', ...other, ...other.map(key => `x${key}`)),
    }));

    // Alone: 575
    expect(starts.x).toBeGreaterThan(400);
});

test('100 jobs leave a line for a key without quota: the later jobs of the customer wait a few seconds', async () => {
    const rounds = await playAll([1, 2, 3], seed => ({
        limits: LIMITS, mostMs: 100_000, random: randomOf(seed * 7919),
        // The first one holds the limit of the customer: all others join its line
        lanes: [lane('h', ['own:'], 1000, { ...ofX, jobs: 1, refill: false }), lane('a', ['own:'], 5, {
            ...ofX, jobs: 106, refill: false, keysOf: withQuota(100),
        })],
        processes: [{ slots: 10, lanes: ['h', 'a'] }],
    }));

    // One of the 100 has quota
    expect(rounds.map(({ starts }) => starts.a)).toStrictEqual([7, 7, 7]);
    // It was 71 to 73 s
    expect(Math.max(...rounds.map(({ ms }) => ms))).toBeLessThan(10_000);
});

test('a job of five minutes holds the key of a waiting lane: the other work of its process goes on', async () => {
    const [{ starts, gaps }] = await playAll([1], () => ({
        limits: LIMITS, mostMs: 310_000, random: randomOf(7919),
        lanes: [lane('b', ['k'], 300_000), lane('a', ['k'], 20), lane('d', ['m'], 2000)],
        processes: [...each('b'), { slots: 1, lanes: ['a', 'd'], from: 100 }],
    }));

    // The job before it, and a second with the slot in hand
    expect(gaps.d).toBeLessThan(5000);
    expect(starts.d).toBeGreaterThan(100);
});

test('turns that fail, jobs that the app holds, kills, pauses, retries, new jobs: no limit is exceeded, no job stays', async () => {
    const rounds = await playAll(Array.from({ length: 30 }, (_, i) => 500 + i), seed => ({
        ...randomRound(seed), mostMs: 60_000,
        trouble: [
            { fail: 0.05, retry: 0.15 }, { held: 0.05, lost: 0.05, otherMax: 0.4 }, { killMs: 4000, pauseMs: 1500 },
        ][seed % 3],
    }));

    expect(rounds.filter(({ over }) => over > 0)).toStrictEqual([]);
    expect(rounds.filter(({ left }) => left > 0)).toStrictEqual([]);
});

test('all of that at one key: each lane and each hidden job has its part, and the groups of a lane the same', async () => {
    const rounds = await playAll([1, 2, 3, 4], seed => ({
        limits: LIMITS, mostMs: 30_000, random: randomOf(seed * 7919),
        lanes: [
            holder, lane('a', ['k'], 5, ofGroups('a')), lane('b', ['k'], 60, ofGroups('b')), lane('c', ['own:'], 50, ofX),
            lane('d', ['m'], 200, ofGroups('d')), lane('e', ['k', 'own:'], 20, ofX),
            lane('r', ['k'], 5, { ...behindTen('k', 'r'), jobs: 46 }),
        ],
        processes: [{ slots: 1, lanes: ['a', 'd'] }, { slots: 8, lanes: ['b', 'r'] }, ...each('c', 'e', 'z')],
    }));

    for (const { starts, startsOfGroups, over } of rounds) {
        expect(over).toBe(0);
        expect(Math.min(starts.a, starts.b, starts.c, starts.d, starts.r)).toBeGreaterThan(30);
        expect(starts.e).toBeGreaterThan(8);
        expect(startsOfGroups['r/x']).toBe(6);

        for (const name of ['b', 'r']) {
            const groups = [0, 1, 2].map(n => startsOfGroups[`${name}/${name}${n}`]);

            expect(Math.max(...groups) - Math.min(...groups)).toBeLessThan(5);
        }
    }
});

test('a lane waits for a key with long jobs of another process: its process takes few turns', async () => {
    const rounds = await playAll([1, 2], seed => ({
        limits: LIMITS, mostMs: 25_000, random: randomOf(seed * 7919),
        lanes: [lane('a', ['k'], 5000), lane('b', ['k'], 5000)], processes: each('a', 'b'),
    }));

    expect(Math.max(...rounds.flatMap(({ emptyTurns }) => emptyTurns))).toBeLessThan(10);
});

test('many keys have ended and a lane is at its local limit: the process takes few turns', async () => {
    const [{ emptyTurns, starts }] = await playAll([1], () => ({
        limits: LIMITS, steady: true, mostMs: 25_000, random: randomOf(7919),
        lanes: [lane('a', ['own:'], 1, { jobs: 300, refill: false, groupOf: (/** @type {number} */ n) => `c${n}` }),
            lane('y', ['m'], 1e6, { jobs: 2, refill: false })],
        processes: [{ slots: 10, lanes: ['a', 'y', 'other'], localMax: { y: 1 } }],
    }));

    expect(starts.a).toBe(300);
    expect(Math.max(...emptyTurns)).toBeLessThan(5);
});
