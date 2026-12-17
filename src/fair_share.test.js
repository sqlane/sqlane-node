import { describe, expect, test } from 'vitest';
import {
    bindingLimits, capToShares, chooseRows, fill, rankLanes, replayTie, shareLanesOfRequests, waterShares,
} from './fair_share.js';

/** @typedef {import('./fair_share.js').ShareLane} ShareLane */

/**
 * @typedef {object} Spec
 * @property {string} name
 * @property {number} [weight]
 * @property {number} [running]
 * @property {number} [room] The room of a limit of its own.
 * @property {string[]} [groups] Its shared limits.
 * @property {number} [available]
 */

/**
 * @param {Spec[]} specs
 * @param {Record<string, number>} [groupRooms]
 * @returns {ShareLane[]} Their indexes in the given order; one room object per shared limit.
 */
function shareNames(specs, groupRooms = {}) {
    const groups = new Map(Object.entries(groupRooms).map(([name, room]) => [name, { room }]));

    return specs.map((spec, index) => ({
        name: spec.name,
        index,
        weight: spec.weight ?? 1,
        running: spec.running ?? 0,
        limits: [
            ...spec.room === undefined ? [] : [{ room: spec.room }],
            ...(spec.groups ?? []).map(group => /** @type {{ room: number }} */ (groups.get(group))),
        ],
        available: spec.available ?? Infinity,
    }));
}

/**
 * A fill whose units are the names, and its pointer moved as the runner moves it.
 * @param {ShareLane[]} names
 * @param {number} free
 * @param {{ pointer: number }} state
 * @returns {string[]}
 */
function fillNames(names, free, state) {
    const { chosen, lastTieWinner } = fill({
        lanes: names,
        free,
        base: state.pointer,
        size: names.length,
        take: name => name.name,
    });

    if (lastTieWinner !== null) {
        state.pointer = (lastTieWinner + 1) % names.length;
    }

    return chosen;
}

/**
 * A linear-scan reference implementation: the same rule, without a heap.
 * @param {ShareLane[]} names
 * @param {number} free
 * @param {{ pointer: number }} state
 * @returns {string[]}
 */
function referenceChoose(names, free, state) {
    const chosen = [];
    const base = state.pointer;
    let lastTieWinner = -1;
    let left = free;

    while (left > 0) {
        let best = -1;
        let tie = false;

        for (let step = 0; step < names.length; step++) {
            const index = (base + step) % names.length;
            const candidate = names[index];
            const eligible = candidate.available > 0 && candidate.limits.every(limit => limit.room > 0);

            if (!eligible) {
                continue;
            }

            if (best < 0) {
                best = index;
                continue;
            }

            const left2 = candidate.running * names[best].weight;
            const right = names[best].running * candidate.weight;

            if (left2 < right) {
                best = index;
                tie = false;
            } else if (left2 === right) {
                tie = true;
            }
        }

        if (best < 0) {
            break;
        }

        const winner = names[best];

        chosen.push(winner.name);
        winner.running++;
        winner.available--;
        left--;

        for (const limit of winner.limits) {
            limit.room--;
        }

        if (tie) {
            lastTieWinner = best;
        }
    }

    if (lastTieWinner >= 0) {
        state.pointer = (lastTieWinner + 1) % names.length;
    }

    return chosen;
}

/**
 * A seeded random generator (LCG).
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
 * A random input of the chooser: 1–20 names, weights 1–1000, rooms, 0–2 shared limits per name, units.
 * @param {() => number} random
 * @returns {{ specs: Spec[], groupRooms: Record<string, number>, free: number }}
 */
function randomInput(random) {
    const int = (/** @type {number} */ max) => Math.floor(random() * (max + 1));
    const count = 1 + int(19);
    const groupRooms = { g0: int(6), g1: int(12) };
    /** @type {Spec[]} */
    const specs = Array.from({ length: count }, (_, index) => {
        const groups = [[], ['g0'], ['g1'], ['g0', 'g1']][int(3)];

        return {
            name: `n${index}`,
            weight: random() < 0.3 ? 1 + int(999) : 1 + int(4),
            running: int(8),
            ...random() < 0.3 ? {} : { room: int(6) },
            groups,
            available: random() < 0.3 ? Infinity : int(8),
        };
    });

    return { specs, groupRooms, free: int(50) };
}

/**
 * Checks the caps, the work conservation and the envy-freeness up to one slot of one fill.
 * @param {{ specs: Spec[], groupRooms: Record<string, number>, free: number }} input
 * @returns {string[]} The broken properties.
 */
function checkProperties({ specs, groupRooms, free }) {
    const names = shareNames(specs, groupRooms);
    const before = structuredClone(names.map(({ running, available }, index) => ({
        running,
        room: specs[index].room ?? Infinity,
        available,
    })));
    const chosen = fillNames(names, free, { pointer: 0 });
    const broken = [];
    const got = new Map(names.map(name => [name.name, chosen.filter(chosenName => chosenName === name.name).length]));

    for (const [index, name] of names.entries()) {
        const taken = /** @type {number} */ (got.get(name.name));

        if (taken > before[index].room || taken > before[index].available) {
            broken.push(`name cap ${name.name}`);
        }
    }

    for (const [group, room] of Object.entries(groupRooms)) {
        let taken = 0;

        for (const spec of specs.filter(member => member.groups?.includes(group))) {
            taken += /** @type {number} */ (got.get(spec.name));
        }

        if (taken > Math.max(room, 0)) {
            broken.push(`limit cap ${group}`);
        }
    }

    if (chosen.length > free) {
        broken.push('instance cap');
    }

    const canTake = names.filter(name => name.available > 0 && name.limits.every(limit => limit.room > 0));

    if (chosen.length < free && canTake.length) {
        broken.push('work conserving');
    }

    // Envy-free up to one slot: a name that got a slot was at most one slot above any name that could still take one
    for (const winner of names.filter(name => /** @type {number} */ (got.get(name.name)) > 0)) {
        for (const other of canTake) {
            if ((winner.running - 1) * other.weight > other.running * winner.weight) {
                broken.push(`envy ${winner.name} ${other.name}`);
            }
        }
    }

    return broken;
}

/**
 * @param {() => number} random
 * @returns {object[]} The input if the heap and the reference differ.
 */
function compareWithReference(random) {
    const input = randomInput(random);
    const pointer = Math.floor(random() * input.specs.length);
    const heapState = { pointer };
    const referenceState = { pointer };
    const byHeap = fillNames(shareNames(input.specs, input.groupRooms), input.free, heapState);
    const byReference = referenceChoose(shareNames(input.specs, input.groupRooms), input.free, referenceState);

    return JSON.stringify([byHeap, heapState]) === JSON.stringify([byReference, referenceState])
        ? []
        : [{ input, byHeap, byReference }];
}

/**
 * Without limits, as a plan over the names of a claim: the served names are a prefix of the ranking.
 * @param {() => number} random
 * @returns {object[]} The case if not.
 */
function checkPrefix(random) {
    const { specs, free } = randomInput(random);
    const plain = specs.map(spec => ({ name: spec.name, weight: spec.weight, running: spec.running }));
    const ranked = rankLanes(shareNames(plain), 0, plain.length).map(name => name.name);
    const served = new Set(fillNames(shareNames(plain), free, { pointer: 0 }));

    return ranked.slice(0, served.size).every(name => served.has(name)) ? [] : [{ ranked, served: [...served] }];
}

describe('fill: worked examples', () => {
    test('weights 3:1 on 8 slots', () => {
        const names = shareNames([{ name: 'A', weight: 3 }, { name: 'B', weight: 1 }]);

        expect(fillNames(names, 8, { pointer: 0 })).toStrictEqual(['A', 'B', 'A', 'A', 'A', 'B', 'A', 'A']);
    });

    test('A has 4 running, then A and B share the slots that free together', () => {
        const state = { pointer: 0 };
        const counts = { A: 0, B: 0 };
        const claim = (/** @type {number} */ free, /** @type {{ A: number, B: number }} */ available) => fillNames(
            shareNames([{ name: 'A', available: available.A, running: counts.A }, { name: 'B', available: available.B, running: counts.B }]),
            free,
            state,
        );

        expect(claim(4, { A: 10, B: 0 })).toStrictEqual(['A', 'A', 'A', 'A']);
        // A1–A4 end together; B's 3 jobs are due
        expect(claim(4, { A: 6, B: 3 })).toStrictEqual(['A', 'B', 'A', 'B']);
        expect(claim(4, { A: 4, B: 1 })).toStrictEqual(['B', 'A', 'A', 'A']);
    });

    test('the first claims with the group heavy at 2 and at 4', () => {
        const specs = /** @type {Spec[]} */ ([
            { name: 'T', weight: 2, room: 1, groups: ['heavy'] },
            { name: 'R', weight: 1, groups: ['heavy'] },
            { name: 'E', weight: 3 },
        ]);

        expect(fillNames(shareNames(specs, { heavy: 2 }), 10, { pointer: 0 }))
            .toStrictEqual(['T', 'R', 'E', 'E', 'E', 'E', 'E', 'E', 'E', 'E']);
        expect(fillNames(shareNames(specs, { heavy: 4 }), 10, { pointer: 0 }))
            .toStrictEqual(['T', 'R', 'E', 'E', 'E', 'R', 'E', 'E', 'E', 'R']);
    });
});

describe('fill: properties', () => {
    test('caps, work conservation and envy-freeness up to one slot, on 10,000 random inputs', () => {
        const random = seeded(7);
        const broken = Array.from({ length: 10_000 }, () => checkProperties(randomInput(random))).flat();

        expect(broken).toStrictEqual([]);
    });

    test('the heap equals the linear-scan reference on 10,000 random inputs, the pointer too', () => {
        const random = seeded(11);

        expect(Array.from({ length: 10_000 }, () => compareWithReference(random)).flat()).toStrictEqual([]);
    });

    test('the served names are a prefix of rankLanes(), among the names with units', () => {
        const random = seeded(13);

        expect(Array.from({ length: 5000 }, () => checkPrefix(random)).flat()).toStrictEqual([]);
    });

    test('exact comparisons: weights 999 and 1000, large counts', () => {
        // 999 / 999 = 1000 / 1000: a tie; 1000 / 999 > 999 / 1000
        expect(fillNames(shareNames([
            { name: 'a', weight: 999, running: 999 },
            { name: 'b', weight: 1000, running: 1000 },
        ]), 1, { pointer: 1 })).toStrictEqual(['b']);
        expect(fillNames(shareNames([
            // 1,000,000 against 1,000,000.001
            { name: 'a', weight: 999, running: 999_000_000 },
            { name: 'b', weight: 1000, running: 1_000_000_001 },
        ]), 1, { pointer: 0 })).toStrictEqual(['a']);
    });

    test('round robin: 3 equal names, 1 slot, 30 calls: 10 wins each; the base is fixed within a call', () => {
        const state = { pointer: 0 };
        const wins = { a: 0, b: 0, c: 0 };

        for (let call = 0; call < 30; call++) {
            const [winner] = fillNames(shareNames([{ name: 'a' }, { name: 'b' }, { name: 'c' }]), 1, state);

            wins[/** @type {'a' | 'b' | 'c'} */ (winner)]++;
        }

        expect(wins).toStrictEqual({ a: 10, b: 10, c: 10 });
        // Within a call: the order of the base, 3 slots
        expect(fillNames(shareNames([{ name: 'a' }, { name: 'b' }, { name: 'c' }]), 3, { pointer: 1 }))
            .toStrictEqual(['b', 'c', 'a']);
    });
});

/**
 * An event simulation of one instance with the chooser, as in the design: the slot time of each name.
 * @param {object} params
 * @param {number} params.free The slots of the instance.
 * @param {{ name: string, weight: number, duration: number, room?: number, groups?: string[] }[]} params.specs Each
 *     with a backlog larger than the run.
 * @param {Record<string, number>} [params.groupCaps]
 * @param {number} params.until
 * @returns {Record<string, number>} The time-averaged running count of each name.
 */
function simulate({ free, specs, groupCaps = {}, until }) {
    const state = { pointer: 0 };
    /** @type {{ lane: string, end: number }[]} */
    let running = [];
    const slotTime = Object.fromEntries(specs.map(spec => [spec.name, 0]));
    const specOf = new Map(specs.map(spec => [spec.name, spec]));
    let now = 0;

    while (now < until) {
        const counts = new Map(specs.map(spec => [spec.name, 0]));
        const groupRooms = { ...groupCaps };

        for (const job of running) {
            const { groups } = /** @type {{ groups?: string[] }} */ (specOf.get(job.lane));

            counts.set(job.lane, /** @type {number} */ (counts.get(job.lane)) + 1);
            for (const group of groups ?? []) {
                groupRooms[group] -= 1;
            }
        }

        const names = shareNames(specs.map(spec => ({
            name: spec.name,
            weight: spec.weight,
            running: counts.get(spec.name),
            room: (spec.room ?? Infinity) - /** @type {number} */ (counts.get(spec.name)),
            groups: spec.groups,
        })), groupRooms);
        const startedAt = now;

        for (const lane of fillNames(names, free - running.length, state)) {
            running.push({ lane, end: startedAt + /** @type {{ duration: number }} */ (specOf.get(lane)).duration });
        }

        const next = Math.min(until, ...running.map(job => job.end));

        for (const job of running) {
            slotTime[job.lane] += next - now;
        }

        running = running.filter(job => job.end > next);
        now = next;
    }

    return Object.fromEntries(Object.entries(slotTime).map(([name, time]) => [name, time / until]));
}

describe('fill: convergence of the slot time', () => {
    test('weights 3:1 on 8 slots: 6 and 2 slots, also with jobs of different lengths', () => {
        expect(simulate({ free: 8, specs: [{ name: 'A', weight: 3, duration: 1 }, { name: 'B', weight: 1, duration: 1 }], until: 500 }))
            .toStrictEqual({ A: 6, B: 2 });

        const unequal = simulate({
            free: 8,
            specs: [{ name: 'A', weight: 3, duration: 1.7 }, { name: 'B', weight: 1, duration: 0.3 }],
            until: 500,
        });

        expect(Math.abs(unequal.A - 6)).toBeLessThan(6 * 0.02);
        expect(Math.abs(unequal.B - 2)).toBeLessThan(2 * 0.02);
    });

    test.each([
        [4, 2, 2],
        [8, 4, 4],
    ])('long and short jobs, equal weights, %i slots: %i and %i', (free, long, short) => {
        const shares = simulate({ free, specs: [{ name: 'long', weight: 1, duration: 10 }, { name: 'short', weight: 1, duration: 1 }], until: 5000 });

        expect(Math.abs(shares.long - long)).toBeLessThan(long * 0.02);
        expect(Math.abs(shares.short - short)).toBeLessThan(short * 0.02);
    });

    test('long and short jobs at 3 slots: within one slot of 1.5 each (the odd remainder goes to the long jobs)', () => {
        const shares = simulate({ free: 3, specs: [{ name: 'long', weight: 1, duration: 10 }, { name: 'short', weight: 1, duration: 1 }], until: 5000 });

        expect(Math.abs(shares.long - 1.5)).toBeLessThan(1);
        expect(shares.long).toBeCloseTo(1.9, 1);
    });

    test('groups, within one slot of the water-filling target', () => {
        const specs = [
            { name: 'T', weight: 2, duration: 1, room: 1, groups: ['heavy'] },
            { name: 'R', weight: 1, duration: 1, groups: ['heavy'] },
            { name: 'E', weight: 3, duration: 1 },
        ];

        expect(simulate({ free: 10, specs, groupCaps: { heavy: 2 }, until: 2000 })).toStrictEqual({ T: 1, R: 1, E: 8 });

        const wider = simulate({ free: 10, specs, groupCaps: { heavy: 4 }, until: 2000 });

        expect(Math.abs(wider.T - 1)).toBeLessThan(1);
        expect(Math.abs(wider.R - 2.25)).toBeLessThan(1);
        expect(Math.abs(wider.E - 6.75)).toBeLessThan(1);
    });
});

describe('chooseRows', () => {
    test('the rows of each name in FIFO order, by share', () => {
        const rows = [
            { id: 'a1', lane: 'a' }, { id: 'b1', lane: 'b' }, { id: 'a2', lane: 'a' }, { id: 'a3', lane: 'a' },
            { id: 'b2', lane: 'b' }, { id: 'c1', lane: 'c' },
        ];
        const names = shareNames([{ name: 'a', running: 2 }, { name: 'b' }, { name: 'c', room: 0 }]);
        const { chosen, lastTieWinner } = chooseRows({ rows, lanes: names, free: 4, base: 0, size: 3 });

        expect(chosen.map(row => row.id)).toStrictEqual(['b1', 'b2', 'a1', 'a2']);
        // b has no row left when a takes its rows: no tie
        expect(lastTieWinner).toBeNull();
    });
});

/**
 * A random claim: 2–9 requested names of up to 10 added ones, 0–3 limits, weights 1–1000, running counts, and locked
 * rows up to each maxJobs. The claim takes what `chooseRows()` takes over all the locked rows; `replayTie()`, from the
 * claimed rows and the names with rows left only, must give its last tie.
 * @param {() => number} random
 * @returns {{ broken: object[], tied: boolean }}
 */
function checkReplay(random) {
    const int = (/** @type {number} */ max) => Math.floor(random() * (max + 1));
    const size = 2 + int(8);
    const indexes = Array.from({ length: size }, (_, index) => index);

    // A random subset of the added lanes, in a random order
    for (let at = size - 1; at > 0; at--) {
        const other = int(at);

        [indexes[at], indexes[other]] = [indexes[other], indexes[at]];
    }

    const entries = indexes.slice(0, 2 + int(size - 2)).map(index => ({ index }));
    const limitRooms = Array.from({ length: int(3) }, () => 1 + int(3));
    const free = 1 + int(7);
    const base = int(size - 1);
    const requests = entries.map((entry, at) => ({
        name: `n${at}`,
        maxJobs: 1 + int(free - 1),
        running: int(3),
        weight: random() < 0.3 ? 1 + int(999) : [1, 1, 2, 3, 5, 1000][int(5)],
        // Each limit with a chance of 0.5: names with several limits
        limits: limitRooms.flatMap((_, limit) => (random() < 0.5 ? [limit] : [])),
        tie: (((entry.index - base) % size) + size) % size,
    }));
    const rows = requests.flatMap(request => Array.from({ length: int(request.maxJobs) }, (_, k) => ({
        id: `${request.name}.${k}`,
        lane: request.name,
    })));
    const full = chooseRows({
        rows,
        lanes: shareLanesOfRequests(entries, requests, limitRooms),
        free,
        base,
        size,
    });

    if (!full.chosen.length) {
        return { broken: [], tied: false };
    }

    const chosenIds = new Set(full.chosen.map(row => row.id));
    const unpicked = [...new Set(rows.filter(row => !chosenIds.has(row.id)).map(row => row.lane))];
    const replayed = replayTie({ entries, requests, limitRooms, jobs: full.chosen, unpicked, base, size });

    return {
        broken: replayed === full.lastTieWinner
            ? []
            : [{ entries, requests, limitRooms, free, base, size, rows, expected: full.lastTieWinner, replayed }],
        tied: full.lastTieWinner !== null,
    };
}

describe('replayTie', () => {
    test('the last tie of the full choice, from the claimed rows and the names with rows left, on 5000 random claims', () => {
        const random = seeded(17);
        const results = Array.from({ length: 5000 }, () => checkReplay(random));

        expect(results.flatMap(result => result.broken)).toStrictEqual([]);
        // The cases test ties
        expect(results.filter(result => result.tied).length).toBeGreaterThan(500);
    });
});

/**
 * @param {string} name
 * @param {Partial<import('./store/store.js').DueRequest>} [rest]
 * @returns {import('./store/store.js').DueRequest} a request of a claim: 100 jobs at most, none running, weight 1
 */
function dueRequest(name, rest = {}) {
    return { name, maxJobs: 100, running: 0, weight: 1, limits: [], tie: 0, ...rest };
}

/**
 * @param {import('./store/store.js').DueRequest[]} requests
 * @param {number} free
 * @param {number[]} [limitRooms]
 * @returns {Record<string, number>} the maxJobs of each request after capToShares()
 */
function capped(requests, free, limitRooms = []) {
    capToShares({ requests, limitRooms, free });

    return Object.fromEntries(requests.map(each => [each.name, each.maxJobs]));
}

/**
 * Random lanes without shared limits: their caps, and the slots that fill() gives each, as if each had due jobs up to
 * its maxJobs.
 * @param {number} free
 * @param {number} seed
 * @returns {{ caps: number[], slots: number[] }}
 */
function capsAndSlots(free, seed) {
    let state = seed;
    /** @type {(below: number) => number} A whole number from 0 to below − 1, of a fixed sequence */
    const random = (below) => {
        state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;

        return (state >>> 8) % below;
    };
    const requests = Array.from({ length: 2 + random(60) }, (_, at) => dueRequest(`lane_${at}`, {
        weight: random(5) === 0 ? 1 + random(1000) : 1 + random(5),
        running: random(3) * random(free),
        maxJobs: Math.max(1, random(4) === 0 ? random(free) : free),
    }));
    const lanes = shareLanesOfRequests(requests.map((_, index) => ({ index })), requests, []);

    for (const [at, lane] of lanes.entries()) {
        lane.available = requests[at].maxJobs;
    }

    const chosen = fill({ lanes, free, base: 0, size: 100, take: lane => lane.name }).chosen;
    const slots = requests.map(request => chosen.filter(name => name === request.name).length);
    const caps = Object.values(capped(requests, free));

    return { caps, slots };
}

describe('capToShares', () => {
    test('caps each lane at twice its share of the free slots', () => {
        expect(capped([dueRequest('a'), dueRequest('b'), dueRequest('c')], 6)).toStrictEqual({ a: 4, b: 4, c: 4 });
    });

    test('shares by weight and by the jobs that run', () => {
        expect(capped([dueRequest('a', { weight: 2 }), dueRequest('b')], 6)).toStrictEqual({ a: 8, b: 4 });
        expect(capped([dueRequest('a', { running: 4 }), dueRequest('b')], 6)).toStrictEqual({ a: 2, b: 10 });
    });

    test('a lane with half a slot or less still locks a row: the margin for jobs held elsewhere', () => {
        expect(capped([dueRequest('a'), dueRequest('b'), dueRequest('c'), dueRequest('d')], 2))
            .toStrictEqual({ a: 1, b: 1, c: 1, d: 1 });
        expect(capped([dueRequest('a'), dueRequest('b', { running: 50 })], 2)).toStrictEqual({ a: 4, b: 1 });
    });

    test('a full limit gives its share to the others', () => {
        expect(capped([dueRequest('a', { limits: [0] }), dueRequest('b')], 6, [1])).toStrictEqual({ a: 2, b: 10 });
    });

    test('never raises a maxJobs', () => {
        expect(capped([dueRequest('a', { maxJobs: 1 }), dueRequest('b', { maxJobs: 3 })], 10)).toStrictEqual({ a: 1, b: 3 });
    });

    test('many free slots: the same level, no walk of the slots', () => {
        const requests = [dueRequest('a', { maxJobs: 10_000 }), dueRequest('b', { running: 5000, maxJobs: 10_000 })];

        // The level of 7500: 7500 slots to a, 2500 to b
        expect(capped(requests, 10_000)).toStrictEqual({ a: 10_000, b: 5000 });
        expect(capped(['a', 'b', 'c'].map(name => dueRequest(name, { maxJobs: 1e9 })), 1e9))
            .toStrictEqual({ a: 666_666_667, b: 666_666_667, c: 666_666_667 });
    });

    test.each([7, 100, 1024, 1025, 3000, 20_000])('each cap is at least the slots fill() gives its lane, %i free', (free) => {
        for (let seed = 1; seed <= 20; seed++) {
            const { caps, slots } = capsAndSlots(free, seed);

            expect(caps.every((cap, at) => cap >= slots[at])).toBe(true);
        }
    });

    test('one lane, or a lane with fair groups, keeps its maxJobs', () => {
        expect(capped([dueRequest('a')], 6)).toStrictEqual({ a: 100 });
        expect(capped([dueRequest('a', { groups: [] }), dueRequest('b')], 6)).toStrictEqual({ a: 100, b: 6 });
    });
});

describe('waterShares', () => {
    test('the level where the lanes hold the free slots', () => {
        expect(waterShares([
            { weight: 1, running: 0, available: Infinity },
            { weight: 3, running: 0, available: Infinity },
        ], 8)).toStrictEqual([2, 6]);
        // b runs 4: it starts filling at the level 4; a alone below it
        expect(waterShares([
            { weight: 1, running: 0, available: Infinity },
            { weight: 1, running: 4, available: Infinity },
        ], 6)).toStrictEqual([5, 1]);
    });

    test('a lane that holds all it can leaves the rest to the others', () => {
        expect(waterShares([
            { weight: 1, running: 0, available: 1 },
            { weight: 1, running: 0, available: Infinity },
        ], 6)).toStrictEqual([1, 5]);
    });

    test('fewer units than free slots: each lane holds all it can', () => {
        expect(waterShares([
            { weight: 1, running: 0, available: 1 },
            { weight: 2, running: 3, available: 2 },
        ], 10)).toStrictEqual([1, 2]);
    });

    test('40,000 lanes: one sort, not a walk of the slots', () => {
        const lanes = Array.from({ length: 40_000 }, (_, at) => ({
            weight: 1 + (at % 3), running: at % 7, available: 10_000,
        }));
        const started = performance.now();
        const shares = waterShares(lanes, 10_000);

        expect(performance.now() - started).toBeLessThan(200);
        let total = 0;

        for (const share of shares) {
            total += share;
        }

        expect(total).toBeCloseTo(10_000, 3);
    });
});

describe('bindingLimits', () => {
    test('leaves out the limits with room for all the free slots, and renumbers the others', () => {
        const requests = [dueRequest('a', { limits: [0, 1] }), dueRequest('b', { limits: [1, 2] })];

        expect(bindingLimits(requests, [100, 3, 10], 10)).toStrictEqual([3]);
        expect(requests.map(each => each.limits)).toStrictEqual([[0], [0]]);
    });

    test('keeps a limit with no room', () => {
        const requests = [dueRequest('a', { limits: [0] })];

        expect(bindingLimits(requests, [0], 5)).toStrictEqual([0]);
        expect(requests[0].limits).toStrictEqual([0]);
    });
});
