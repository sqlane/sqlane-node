import { describe, expect, test } from 'vitest';
import { chooseTurn, homeOf, inTurn, lanesBefore, waitsOf } from './limit_turns.js';

const SHARED = { key: 'shared', max: 3 };
const token = (/** @type {string} */ name, max = 1) => ({ key: `token:${name}`, max });
let at = 0;
const job = (/** @type {string} */ id, /** @type {string} */ group, limits = [SHARED], more = {}) => (
    { id, lane: 'l', group, runAtMs: at++, behind: [], limits, rateLimits: [], ...more });
const place = (/** @type {string} */ key, /** @type {any[]} */ jobs, more = {}) => ({
    status: /** @type {'pending' | 'blocked'} */ ('pending'), lane: 'l', key, after: null, exists: true, room: 9, cut: false,
    depth: 9, jobs, ...more,
});
const view = (/** @type {any[]} */ places, held = {}, more = {}) => ({
    places, held: new Map(Object.entries(held).map(([key, slots]) => [key, new Set(slots)])), debts: new Map(),
    lines: new Set(), openHomes: [], fullHomes: [], waitMs: null, others: [], lanes: [], owners: [], blocked: false,
    nextDelayMs: null, ...more,
});
const params = { want: 10, freeOf: () => 10, rows: new Set(['shared']) };
const rate = (/** @type {string} */ key) => ({ key, max: 10, per_us: 1_000_000, burst: 1, cost: 1 });
const ids = (/** @type {{ chosen: { id: string }[] }} */ choice) => choice.chosen.map(({ id }) => id);
const row = (/** @type {string} */ lane, /** @type {number | null} */ since, seenMs = 0) => (
    { key: 'shared', lane, since, waitedMs: since === null ? null : 1000 - since, seenMs });

// What a turn of lane l writes: it took a slot and waits for more
const BACK = { key: 'shared', lane: 'l', keep: false, sinceMs: 0, seenMs: 0 };
const claimsOf = (/** @type {any[]} */ rows, /** @type {any} */ choice, isHere = true, isMine = true) => waitsOf(
    view([], {}, { lanes: rows }), ['l'], { choice, before: [], isHere: () => isHere, isMine: () => isMine, lookMs: 50 });

// The line of the customer of group b, beside the home of all groups
const chooseBesideLine = (/** @type {string} */ after, /** @type {number} */ want) => chooseTurn(view([
    place('customer:b', [job('b1', 'b', [{ key: 'customer:b', max: 2 }, SHARED])], { status: 'blocked' }),
    place('shared', [job('b2', 'b'), job('s1', 's'), job('z1', 'z')], { after }),
]), { ...params, want });

// A key with a slot for the job `id`, for `leftMs` still
const kept = (/** @type {string | null} */ id, /** @type {number} */ leftMs, more = {}) => (
    { id, ms: 100, leftMs, seenMs: 0, ...more });
const rowsOf = (/** @type {any} */ keep, keys = ['other', 'shared'], usedMs = 0) => new Map(keys.map(
    key => [key, { lastGroup: null, usedMs, keep }]));
// a1 needs both keys, b1 after it only one of them
const OTHER = { key: 'other', max: 1 };
const A1 = job('a1', 'a', [OTHER, SHARED]);
const OWNER = { ...A1, place: 'shared' };
const chooseBoth = (/** @type {any} */ keep, shared = [0, 1], other = [0]) => chooseTurn(
    view([place('shared', [A1, job('b1', 'b')])], { shared, other }, { owners: [OWNER] }),
    { ...params, rows: new Set(['shared', 'other']), keyRows: rowsOf(keep) });

const lengthOf = (/** @type {any} */ keep) => chooseBoth(keep).keeps.get('shared')?.ms;
// A job with two keys and a quota in `waitMs`: how many keys keep a slot
const keepsOfRated = (/** @type {number} */ waitMs) => chooseTurn(view(
    [place('shared', [job('a1', 'a', [SHARED, OTHER], { rateLimits: [rate('@api')] })])],
    { other: [0] }, { debts: new Map([['@api', waitMs * 1000]]) },
), { ...params, rows: new Set(['shared', 'other', '@api']) }).keeps.size;

const ownerOf = (/** @type {string} */ id, /** @type {string} */ lane) => (
    { ...job(id, id, [token(id)], { lane }), place: `token:${id}` });

const waitsForX = (/** @type {string} */ id, more = {}) => job(id, 'a', [SHARED, token('x')], more);
// In the pause after a kept slot. token:x is full
const movesOf = (/** @type {any[]} */ places, kind = 'moves') => (/** @type {any} */ (chooseTurn(
    view(places, { 'token:x': [0], 'other': [] }), { ...params, rows: new Set(['shared', 'token:x', 'other']),
        keyRows: rowsOf(kept('a1', -500), ['shared', 'token:x', 'other']) })))[kind].map(
    (/** @type {any} */ { lane, place: from, key }) => `${lane} ${from} ${key}`);

describe('the choice of a turn', () => {
    test('a home is a key without a value; the jobs without a group come last', () => {
        expect(homeOf({ limits: [{ key: 'customer:a' }, { key: 'shared' }], rateLimits: [] })).toBe('shared');
        expect(homeOf({ limits: [{ key: 'customer:a' }], rateLimits: [{ key: '@api' }] })).toBe('@api');
        expect(homeOf({ limits: [{ key: 'customer:a' }], rateLimits: [] })).toBeNull();
        expect(inTurn(['b', '\u007F', 'a'], 'a')).toStrictEqual(['b', '\u007F', 'a']);
    });

    test('the groups start after the last one, round after round, while the key has room', () => {
        const jobs = [job('a1', 'a'), job('a2', 'a'), job('b1', 'b'), job('c1', 'c')];
        const choice = chooseTurn(view([place('shared', jobs, { after: 'a' })]), params);

        expect(ids(choice)).toStrictEqual(['b1', 'c1', 'a1']);
        expect(choice.lastGroups.get('shared')).toBe('a');
        expect(choice.moves).toStrictEqual([]);
    });

    test('a younger job passes an older one that waits for another key, never for a key in common', () => {
        const jobs = [
            job('a1', 'a', [token('dead'), token('x')]), job('a2', 'a', [token('dead', 9)]), job('a3', 'a', [token('x')]),
            job('a4', 'a', [token('free')]), job('a5', 'a', []),
        ];

        expect(ids(chooseTurn(view([place('', jobs)], { 'token:dead': [0] }), params))).toStrictEqual(['a3', 'a4', 'a5']);
    });

    test('a place with room where nothing starts is clogged: its jobs go to the key that they wait for', () => {
        const jobs = [job('a1', 'a', [token('dead')]), job('b1', 'b', [token('dead')])];
        const choice = chooseTurn(view([place('', jobs, { cut: true })], { 'token:dead': [0] }), params);

        expect(choice.moves.map(({ group, key, home }) => [group, key, home])).toStrictEqual([
            ['a', 'token:dead', false], ['b', 'token:dead', false],
        ]);

        const some = [...jobs, job('c1', 'c', [token('free')])];

        expect(chooseTurn(view([place('', some)], { 'token:dead': [0] }), params).moves).toStrictEqual([]);
    });

    test('a ready job goes behind the line of its key; in a place, only behind an older job of its group', () => {
        const lines = new Set(['token:x', 'token:y']);
        const inLine = (/** @type {string[]} */ behind) => view(
            [place('token:y', [job('a1', 'a', [token('x'), token('y')], { behind })], { status: 'blocked' })], {}, { lines });

        expect(ids(chooseTurn(view([place('', [job('a1', 'a', [token('x')])])], {}, { lines }), params))).toStrictEqual([]);
        // Else two jobs in the lines of x and y would change places for ever
        expect(ids(chooseTurn(inLine([]), params))).toStrictEqual(['a1']);
        expect(chooseTurn(inLine(['token:x']), params).moves.map(({ key }) => key)).toStrictEqual(['token:x']);
    });

    test('without the row of a home or of a rate key, nothing starts: all its rows are asked for', () => {
        const jobs = [job('a1', 'a', [SHARED], { rateLimits: [rate('@api:a')] })];
        const choice = chooseTurn(view([place('shared', jobs)]), params);

        expect(ids(choice)).toStrictEqual([]);
        expect([...choice.rows]).toStrictEqual(['shared', '@api:a']);
        expect(ids(chooseTurn(view([place('shared', jobs)], {}, { debts: new Map([['@api:a', 0]]) }),
            { ...params, rows: new Set(['shared', '@api:a']) }))).toStrictEqual(['a1']);
    });

    test('a job whose second row is missing keeps its turn and its slot: the groups after it start with what is left', () => {
        const jobs = [job('a1', 'a', [SHARED, { key: 'other', max: 1 }]), job('b1', 'b'), job('c1', 'c'), job('d1', 'd')];
        const read = (/** @type {number[]} */ held) => view([place('shared', jobs)], { shared: held });
        const choice = chooseTurn(read([]), params);

        expect(ids(choice)).toStrictEqual(['b1', 'c1']);
        // The next turn begins with a
        expect(choice.lastGroups.get('shared')).toBeUndefined();
        expect([...choice.rows].toSorted()).toStrictEqual(['other', 'shared']);
        expect(ids(chooseTurn(read([0, 1]), params))).toStrictEqual([]);
        expect(ids(chooseTurn(read([]), { ...params, want: 1 }))).toStrictEqual([]);
        expect(ids(chooseTurn(read([]), { ...params, rows: new Set(['shared', 'other']) }))).toStrictEqual(['a1', 'b1', 'c1']);
    });

    test('the oldest job of a group waits for a row: the younger ones do not pass it', () => {
        const jobs = [job('a1', 'a', [SHARED, { key: 'other', max: 1 }]), job('a2', 'a')];

        expect(ids(chooseTurn(view([place('shared', jobs)]), params))).toStrictEqual([]);
    });

    test('each group has a rate key of its own: the turn asks for the rows of all the groups that it could start', () => {
        const jobs = [...'abcd'].map(group => job(`${group}1`, group, [], { rateLimits: [rate(`@customer:${group}`), rate('@api')] }));
        const read = () => view([place('@api', jobs)]);
        const choice = chooseTurn(read(), { ...params, want: 3, rows: new Set(['@api']) });

        // One group for each turn: a small customer waited for hundreds of jobs of a big one
        expect(ids(choice)).toStrictEqual([]);
        expect([...choice.rows].toSorted()).toStrictEqual(['@api', '@customer:a', '@customer:b', '@customer:c']);
        // The rate of the shared key lets one start; what the next turn needs is asked for again
        expect(ids(chooseTurn(read(), { ...params, want: 3, rows: choice.rows }))).toStrictEqual(['a1']);
    });

    test('a start out of the line of its customer takes the turn of its group at the home only if that is next', () => {
        // Else each start of b sends the turn back to the group after it, and z never has one
        expect(chooseBesideLine('s', 1).lastGroups.get('shared')).toBeUndefined();
        expect(chooseBesideLine('a', 1).lastGroups.get('shared')).toBe('b');
        // b had its turn: s is next
        expect(ids(chooseBesideLine('a', 2))).toStrictEqual(['b1', 's1']);
    });

    test('a job with two homes: one keeps a slot for it while the other is full, and not again soon', () => {
        expect(ids(chooseBoth(null))).toStrictEqual([]);
        expect([...chooseBoth(null).keeps]).toStrictEqual([['other', { id: 'a1', ms: 100 }], ['shared', { id: 'a1', ms: 100 }]]);
        // With room at both it starts: nothing is kept, and without a kept slot, no pause begins
        expect([...chooseBoth(null, [0], []).keeps, ...chooseBoth(null, [0], []).usedKeeps]).toStrictEqual([]);
        // Kept: the group in turn leaves the slot, and the pause begins with the start
        expect(ids(chooseBoth(kept('a1', 40)))).toStrictEqual([]);
        expect(ids(chooseBoth(kept('a1', 40), [0, 1], []))).toStrictEqual(['a1']);
        expect([...chooseBoth(kept('a1', 40), [0, 1], []).usedKeeps]).toStrictEqual(['other', 'shared']);
        // The pause, ten times as long
        expect(ids(chooseBoth(kept('a1', -990)))).toStrictEqual(['b1']);
        expect([...chooseBoth(kept('a1', -990)).keeps]).toStrictEqual([]);
        expect(chooseBoth(kept('a1', -1010)).keeps.size).toBe(2);
    });

    test('a kept slot is twice as long as the last one was needed, up to 10 s', () => {
        expect(lengthOf(kept('a1', -1e6, { ms: 800 }))).toBe(1600);
        expect(lengthOf(kept('a1', -1e6, { ms: 9000 }))).toBe(10_000);
        // A job took the last one after 300 ms, or after 30
        expect(lengthOf(kept(null, -1e6, { ms: 300 }))).toBe(600);
        expect(lengthOf(kept(null, -1e6, { ms: 30 }))).toBe(100);
        // The pause of a long one
        expect(lengthOf(kept('a1', -7900, { ms: 800 }))).toBeUndefined();
    });

    test.each([
        ['was cancelled, or its lane paused', kept('a1', 9000), []],
        ['has other limits now', kept('a1', 9000), [{ ...A1, limits: [token('x')], place: 'token:x' }]],
        ['has no process that could start it', kept('a1', 9000, { seenMs: 900 }), [OWNER]],
    ])('a kept slot goes to the others at once if its job %s', (_name, keep, owners) => {
        const choice = chooseTurn(view([place('shared', [job('b1', 'b')])], { shared: [0, 1], other: [0] }, { owners }),
            { ...params, rows: new Set(['shared', 'other']), keyRows: rowsOf(keep) });

        expect(ids(choice)).toStrictEqual(['b1']);
        expect(choice.owned.size).toBe(0);
    });

    test('a job for which a slot is kept starts out of turn, before the claims of other lanes', () => {
        const choose = (/** @type {number[]} */ others, freeOf = () => 10) => chooseTurn(
            view([place('shared', [job('b1', 'b')])], { shared: [0, 1], other: others }, { owners: [OWNER] }),
            { ...params, freeOf, rows: new Set(['shared', 'other']), kept: [{ key: 'shared' }],
                keyRows: rowsOf(kept('a1', 500, { ms: 1000, seenMs: 400 })) });

        expect(ids(choose([]))).toStrictEqual(['a1']);
        expect(choose([]).lastGroups.size).toBe(0);
        // Only with the rows of all its keys: the next turn. Else one of its kept slots would not end
        const half = chooseTurn(view([], { shared: [0, 1] }, { owners: [OWNER] }),
            { ...params, keyRows: rowsOf(kept('a1', 500), ['shared']) });

        expect([ids(half), [...half.rows]]).toStrictEqual([[], ['other', 'shared']]);
        // Its process looks again soon, and says so
        expect([...choose([0]).owned]).toStrictEqual([['other', 50], ['shared', 50]]);
        expect([...choose([0]).seenKeeps]).toStrictEqual(['other', 'shared']);
        // Without a free slot for it, it does not
        expect([...choose([0], () => 0).seenKeeps]).toStrictEqual([]);
    });

    test('two jobs for which slots are kept, and one free slot of the process: one starts', () => {
        const owners = [ownerOf('a1', 'l'), ownerOf('b1', 'm')];
        const keyRows = new Map(owners.map(
            ({ id, place: key }) => [key, { lastGroup: null, usedMs: 0, keep: kept(id, 50) }]));
        const startsOf = (/** @type {number} */ want) => ids(chooseTurn(
            view([], {}, { owners }), { ...params, want, rows: new Set(keyRows.keys()), keyRows }));

        expect(startsOf(2)).toStrictEqual(['a1', 'b1']);
        expect(startsOf(1)).toStrictEqual(['a1']);
    });

    test('a shared rate limit with quota, and no limit full: the slot is left for the lane that waits, none is kept', () => {
        const a1 = job('a1', 'a', [SHARED], { rateLimits: [rate('@api')] });
        const choose = (
            /** @type {string} */ key, /** @type {number} */ debtUs, /** @type {{ key: string }[]} */ claims,
        ) => chooseTurn(
            view([place(key, [a1])], { shared: [0, 1] }, { debts: new Map([['@api', debtUs]]) }),
            { ...params, rows: new Set(['shared', '@api']), kept: claims });
        const left = choose('@api', 0, [{ key: 'shared' }]);

        expect([ids(left), left.keeps.size]).toStrictEqual([[], 0]);
        // Without quota now, but soon
        expect(choose('shared', 50_000, []).keeps.size).toBe(2);
    });

    test('while a slot is kept, the rows that the turn did not hold are read with the others, not at once', () => {
        const limits = [SHARED, token('a')];
        const choice = chooseTurn(
            view([], { 'shared': [0, 1], 'token:a': [0] }, { owners: [{ ...job('a1', 'a', limits), place: 'shared' }] }),
            { ...params, keyRows: rowsOf(kept('a1', 500, { ms: 1000 }), ['shared']) });

        expect([...choice.rows]).toStrictEqual([]);
        expect([...choice.owned].toSorted()).toStrictEqual([['shared', 50], ['token:a', 50]]);
    });

    test.each([
        ['an older job in another lane of the process', 'moves', [
            place('shared', [waitsForX('m1', { lane: 'm' })], { lane: 'm', depth: 1 }), place('shared', [waitsForX('l1')], { depth: 1 }),
        ]],
        ['an older one that waits at another shared limit', 'moves', [
            place('other', [job('o1', 'a', [OTHER, SHARED, token('x')])], { depth: 1 }), place('shared', [waitsForX('l1')], { depth: 1 }),
        ]],
        ['one that starts from another place, where another customer starts here', 'hidden', [
            place('other', [job('o1', 'a', [OTHER])]), place('shared', [waitsForX('l1'), job('b1', 'b')], { depth: 1 }),
        ]],
    ])('a waiting job moves from its place, though its customer has %s', (_name, kind, places) => {
        expect(movesOf(places, kind)).toContain('l shared token:x');
    });

    test('no slot is kept for a job whose quota comes later than its end', () => {
        expect(keepsOfRated(50)).toBe(3);
        expect(keepsOfRated(3_600_000)).toBe(0);
    });

    test('a job with a shared key and a busy one of its own: as with two homes, but not if nothing started there since', () => {
        const limits = [SHARED, token('busy')];
        const atHome = view([place('shared', [job('a1', 'a', limits)])], { 'token:busy': [0] });
        const inLine = view([place('token:busy', [job('a1', 'a', limits)], { status: 'blocked' })], { shared: [0, 1, 2] });
        const keepsOf = (/** @type {any} */ read, /** @type {number} */ usedMs) => [...chooseTurn(read, {
            ...params, rows: new Set(['shared', 'token:busy']), keyRows: rowsOf(kept('a1', -1500), ['shared', 'token:busy'], usedMs),
        }).keeps.keys()].toSorted();

        expect(keepsOf(atHome, 10)).toStrictEqual(['shared', 'token:busy']);
        expect(keepsOf(inLine, 10)).toStrictEqual(['shared', 'token:busy']);
        // The same job has the other key since before the last kept slot
        expect(keepsOf(atHome, 5000)).toStrictEqual([]);
        // Without the other row, the next turn is asked for both, and the lane keeps its claim meanwhile
        const asked = chooseTurn(view([place('shared', [job('a1', 'a', limits)])], { 'token:busy': [0] }), params);

        expect([...asked.rows].toSorted()).toStrictEqual(['shared', 'token:busy']);
        // It stays where the next turn finds it
        expect(asked.moves).toStrictEqual([]);
        expect(asked.waiting.get('shared')).toStrictEqual(new Set(['l']));
    });

    test('a line with room that no slot was left for is read again: nobody else tells of it', () => {
        const lines = ['a', 'b'].map(name => place(`token:${name}`, [job(`${name}1`, name, [token(name)])],
            { status: 'blocked', room: 1 }));
        const choice = chooseTurn(view(lines), { ...params, want: 1 });

        expect(ids(choice)).toStrictEqual(['a1']);
        expect([...choice.left]).toStrictEqual(['token:b']);
    });

    test('jobs that wait and hide no others stay: each move is a write', () => {
        // In the pause after a kept slot: else the first one asks for the rows of its keys
        const paused = { ...params, rows: new Set(['shared', 'token:x']), keyRows: rowsOf(kept('a1', -500), ['shared', 'token:x']) };
        const wait = (/** @type {object} */ more) => chooseTurn(view(
            [place('shared', [job('a1', 'a', [SHARED, token('x')]), job('b1', 'b', [SHARED, token('x')])], more)],
            { 'token:x': [0] }), paused).moves.map(({ group, most }) => [group, most]);

        expect(wait({})).toStrictEqual([]);
        expect(wait({ cut: true })).toStrictEqual([['a', Infinity], ['b', Infinity]]);
        expect(wait({ depth: 1 })).toStrictEqual([['a', Infinity], ['b', Infinity]]);
        // Out of a line, only as many as its key has room for
        expect(chooseTurn(view([place('token:y', [job('a1', 'a', [token('y', 9), token('x')])],
            { status: 'blocked', room: 2 })], { 'token:x': [0] }), params).moves).toMatchObject([{ most: 2 }]);
    });

    test('a ready job behind a line goes there, also if it hides nobody and others start: it has no turn outside', () => {
        const jobs = [job('a1', 'a', [token('x')]), job('b1', 'b', [token('free')])];
        const choice = chooseTurn(view([place('', jobs)], {}, { lines: new Set(['token:x']) }), params);

        expect(ids(choice)).toStrictEqual(['b1']);
        expect(choice.moves.map(({ group, key }) => [group, key])).toStrictEqual([['a', 'token:x']]);
        // Without a line, it starts from here once the key has room
        expect(chooseTurn(view([place('', [job('a1', 'a', [token('x')])])], { 'token:x': [0] }), params).moves).toStrictEqual([]);
    });

    test('lanes that were read less far: the turn ends where the shortest read ends', () => {
        const short = place('shared', [job('la', 'a'), job('lb', 'b')], { cut: true });
        const long = place('shared', ['b', 'c'].map(group => job(`m${group}`, group, [SHARED], { lane: 'm' })), { lane: 'm' });

        expect(ids(chooseTurn(view([short, long]), params)))
            .toStrictEqual(['la', 'lb', 'mb']);
    });

    test('a job of an old worker goes home from the ready ones', () => {
        const choice = chooseTurn(view([place('', [job('a1', 'a'), job('b1', 'b', [])])]), params);

        expect(ids(choice)).toStrictEqual(['b1']);
        expect(choice.moves).toMatchObject([{ group: 'a', key: 'shared', home: true }]);
    });

    test('a turn leaves a slot for each lane of another process that waits longer, and goes behind it then', () => {
        const rows = [row('l', 5), row('b', 3), row('c', 9), row('gone', 1, 1500), row('ahead', 1, -5000)];

        const beside = view([], {}, { lanes: rows });
        const before = lanesBefore(beside, ['l']);

        expect(before).toStrictEqual([{ key: 'shared', lane: 'b', isSilent: false }]);
        expect(lanesBefore(beside, ['l', 'b'])).toStrictEqual([]);

        const jobs = [job('a1', 'a'), job('b1', 'b'), job('c1', 'c')];
        const choice = chooseTurn(view([place('shared', jobs, { room: 3 })]), { ...params, kept: before });

        expect(ids(choice)).toStrictEqual(['a1', 'b1']);
        expect(claimsOf(rows, choice)).toStrictEqual([BACK]);
        // Alone on the key: its row is written once, and never again
        expect(claimsOf([], choice)).toStrictEqual([{ ...BACK, sinceMs: null }]);
        expect(claimsOf([row('l', null)], choice)).toStrictEqual([]);
    });

    test('jobs without quota, whose rows are not held, reserve no slot: the next group that can start has it', () => {
        const jobs = ['a', 'b', 'c', 'd'].map(
            group => job(`${group}1`, group, [SHARED], { rateLimits: [rate(`@per:${group}`)] }));
        const debts = new Map(['a', 'b'].map(group => [`@per:${group}`, 60_000_000]));
        const choose = (/** @type {string[]} */ held) => chooseTurn(
            view([place('shared', jobs)], {}, { debts }),
            { ...params, want: 1, rows: new Set(['shared', ...held]) });

        // No group asks for its row but the first that has quota
        expect([...choose([]).rows].toSorted()).toStrictEqual(['@per:c', 'shared']);
        expect(ids(choose(['@per:c']))).toStrictEqual(['c1']);
    });

    test('a lane that leaves a slot of a key, whatever stops it, does not wait for the key: two lanes would for ever', () => {
        // Its only job is read no further than its slot for the next turn, which holds the other row
        const other = { key: 'other', max: 1 };
        const keyRows = rowsOf(kept('a1', -500), ['shared']);
        const choose = (/** @type {number} */ room, more = {}) => chooseTurn(view([
            place('shared', [job('a1', 'a', [SHARED, other])], { room, cut: true }),
        ], { shared: [0, 1, 2].slice(room), other: [0] }), { ...params, keyRows, ...more }).waiting.get('shared');

        expect(choose(2)).toStrictEqual(new Set());
        // Full, or the last slot is left to a lane that waits longer
        expect(choose(0)).toStrictEqual(new Set(['l']));
        expect(choose(1, { kept: [{ key: 'shared' }] })).toStrictEqual(new Set(['l']));
    });

    test('a process without a free slot takes back its own claim, not that of a free one with the same lane', () => {
        const full = chooseTurn(view([place('shared', [], { room: 0 })], { shared: [0, 1, 2] }), params);
        const rows = [row('b', 1), row('l', 1)];

        expect(claimsOf(rows, full, false)).toStrictEqual([{ ...BACK, keep: true, seenMs: -800 }]);
        expect(claimsOf(rows, full, false, false)).toStrictEqual([]);
    });

    test('a slot that a lane did not take, though it started at another key: no claim either', () => {
        const places = [place('shared', [job('a1', 'a', [SHARED, token('dead')])], { room: 3 }), place('', [job('b1', 'b', [])])];
        const choice = chooseTurn(view(places, { 'token:dead': [0] }), {
            ...params, keyRows: rowsOf(kept('a1', -500), ['shared']) });

        expect(ids(choice)).toStrictEqual(['b1']);
        expect(choice.unused.get('shared')).toStrictEqual(new Set(['l']));
    });

    test('a slot that a lane did not take: no claim for a second, and the pause is not made longer', () => {
        const choice = chooseTurn(view([place('shared', [job('a1', 'a', [SHARED, token('dead')])], { room: 3 })],
            { 'token:dead': [0] }), { ...params, keyRows: rowsOf(kept('a1', -500), ['shared']) });
        const claims = (/** @type {number} */ since) => claimsOf([row('b', 1), row('l', since)], choice);

        expect(claims(1)).toStrictEqual([{ ...BACK, sinceMs: 1000 }]);
        // Each other lane that did the same makes it longer: together they cost the key a tenth of a slot
        expect(claimsOf([row('b', 1500), row('c', 1500), row('l', 1)], choice)).toStrictEqual([{ ...BACK, sinceMs: 3000 }]);
        expect(claims(1500)).toStrictEqual([]);
        // Nobody leaves it a slot meanwhile
        expect(lanesBefore(view([], {}, { lanes: [row('l', 1500)] }), ['b'])).toStrictEqual([]);
    });

    test('a lane in the line of a key that says nothing is left a slot, once per 8 s', () => {
        const key = 'token:x';
        const before = (/** @type {any[]} */ rows, room = 1) => lanesBefore(view(
            [place(key, [], { status: 'blocked', room })], {}, { lanes: rows, others: [{ key, lane: 'm' }] }), ['l']);
        const silent = [{ key, lane: 'm', isSilent: true }];

        expect(before([])).toStrictEqual(silent);
        expect(before([], 0)).toStrictEqual([]);
        expect(before([{ ...row('m', null), key }])).toStrictEqual(silent);
        expect(before([{ ...row('m', 1, 5000), key }])).toStrictEqual([]);
        expect(before([{ ...row('m', 1, 9000), key }])).toStrictEqual(silent);
        expect(waitsOf(view([]), ['l'], { choice: chooseTurn(view([]), params), before: before([]), isHere: () => true, isMine: () => true, lookMs: 50 }))
            .toStrictEqual([{ key, lane: 'm', keep: true, sinceMs: -100, seenMs: 0 }]);
    });

    test('a lane without a free slot of its process keeps its place, but nobody leaves it a slot of the key', () => {
        const choice = chooseTurn(view([place('shared', [job('a1', 'a'), job('b1', 'b')], { room: 1 })], { shared: [0, 1] }),
            { ...params, want: 1 });
        const beside = [row('b', null), row('l', 3)];

        expect(claimsOf(beside, choice)).toStrictEqual([BACK]);
        expect(claimsOf(beside, choice, false)).toStrictEqual([{ ...BACK, seenMs: -800 }]);
    });

    test.each([
        ['the slot of its customer', { limits: [token('full'), SHARED] }, { 'token:full': [0] }, new Map()],
        ['the quota of its customer', { rateLimits: [rate('@per:a')] }, {}, new Map([['@per:a', 5_000_000]])],
        ['the line of its customer', { limits: [token('free'), SHARED], behind: ['token:free'] }, {}, new Map()],
    ])('the last job of a lane waits for %s: the lane waits for no slot of the process', (
        _name, more, held, debts,
    ) => {
        const places = [
            place('shared', [job('a1', 'a', [SHARED], more)], { room: 3 }),
            place('shared', [job('b1', 'b', [SHARED], { lane: 'm' }), job('c1', 'c', [SHARED], { lane: 'm' })],
                { lane: 'm', room: 3 }),
        ];
        const rows = new Set(['shared', '@per:a']);
        const choice = chooseTurn(view(places, held, { debts }), { ...params, want: 1, rows });

        expect(choice.hungry).toStrictEqual(new Set(['m']));
    });
});
