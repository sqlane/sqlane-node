import { describe, expect, test } from 'vitest';
import { chooseTurn, inTurn, lanesBefore, sharedKeysOf, waitsOf } from './limit_turns.js';

const SHARED = { key: 'shared', max: 3 };
const own = (/** @type {string} */ group, max = 1) => ({ key: `customer:${group}`, max });
const job = (/** @type {string} */ id, /** @type {string | null} */ group, limits = [SHARED]) => (
    { id, group, line: limits.map(({ key }) => key).join(' '), limits, rateLimits: [] });
const view = (/** @type {any[]} */ jobs, held = {}) => ({
    jobs, held: new Map(Object.entries(held).map(([key, slots]) => [key, new Set(slots)])), groups: [], cut: false,
    nextDelayMs: null, lanes: [], debts: new Map(), perLine: 9, cutGroups: new Set(), blocked: false,
});
const row = (/** @type {string} */ lane, /** @type {number | null} */ since, seenMs = 0) => (
    { key: 'shared', lane, since, seenMs });
const token = (/** @type {string} */ name, max = 1) => ({ key: `token:${name}`, max });
const params = { after: null, want: 10, shared: new Set(['shared']), withShared: true };
const ids = (/** @type {{ chosen: { id: string }[] }} */ choice) => choice.chosen.map(({ id }) => id);

describe('the choice of a turn', () => {
    test('the groups start after the last one, and take turns round after round', () => {
        const jobs = [job('a1', 'a'), job('a2', 'a'), job('b1', 'b'), job('c1', 'c')];

        expect(ids(chooseTurn(view(jobs), { ...params, after: 'a' }))).toStrictEqual(['b1', 'c1', 'a1']);
        expect(chooseTurn(view(jobs), { ...params, after: 'a' }).lastGroups.get('shared')).toBe('a');
    });

    test('a full own key makes its group wait as a whole, and takes nothing of the shared key', () => {
        const jobs = [job('a1', 'a', [own('a'), SHARED]), job('a2', 'a', [own('a')]), job('b1', 'b', [own('b'), SHARED])];
        const choice = chooseTurn(view(jobs, { 'customer:a': [0], 'shared': [0] }), params);

        expect(ids(choice)).toStrictEqual(['b1']);
        expect(choice.holds).toStrictEqual([
            { key: 'customer:b', slot: 0, id: 'b1' }, { key: 'shared', slot: 1, id: 'b1' },
        ]);
        expect(choice.full).toStrictEqual([{ group: 'a', key: 'customer:a' }]);
    });

    test('a younger job passes an older one that waits for another key, never for a key in common', () => {
        const jobs = [
            job('a1', 'a', [token('dead'), token('x')]), job('a2', 'a', [token('dead', 9)]), job('a3', 'a', [token('x')]),
            job('a4', 'a', [token('free')]), job('a5', 'a', []),
        ];

        expect(ids(chooseTurn(view(jobs, { 'token:dead': [0] }), params))).toStrictEqual(['a3', 'a4', 'a5']);
        // The next job of a line that is not read may be older than the other heads
        expect(ids(chooseTurn({ ...view(jobs, { 'token:dead': [0] }), perLine: 1 }, params))).toStrictEqual(['a3']);
    });

    test('the oldest jobs of a group only: the younger ones of other lines are asked for, not forgotten', () => {
        const jobs = [{ ...job('a1', 'a', [own('a')]), line: null }, { ...job('b1', 'b', [own('b')]), line: null }];
        const choice = chooseTurn({ ...view(jobs, { 'customer:a': [0] }), perLine: 1 }, params);

        expect(ids(choice)).toStrictEqual(['b1']);
        expect(choice).toMatchObject({ unread: true, full: [] });
    });

    test('without the rows, the jobs of shared keys only show that they fit', () => {
        const choice = chooseTurn(view([job('a1', 'a'), job('b1', 'b', [own('b')])]), { ...params, withShared: false });

        expect(ids(choice)).toStrictEqual(['b1']);
        expect(choice.sharedFits).toBe(true);
    });

    test('without the rows, a rate key never starts a job: its row holds the quota', () => {
        const rate = { key: '@api', max: 10, per_us: 1_000_000, burst: 1, cost: 1 };
        const jobs = [{ ...job('a1', 'a', []), rateLimits: [rate] }];

        expect(ids(chooseTurn(view(jobs), { ...params, withShared: false }))).toStrictEqual([]);
        expect(ids(chooseTurn(view(jobs), params))).toStrictEqual([]);
        expect(ids(chooseTurn({ ...view(jobs), debts: new Map([['@api', 0]]) }, params))).toStrictEqual(['a1']);
    });

    test('the jobs without a group come last; a key of two groups is shared', () => {
        expect(inTurn(['b', null, 'a'], 'a')).toStrictEqual(['b', null, 'a']);
        expect(inTurn(['b', null, 'a'], null)).toStrictEqual(['a', 'b', null]);
        expect(sharedKeysOf([job('a1', 'a', [own('a'), SHARED]), job('b1', 'b', [own('b'), SHARED])]))
            .toStrictEqual(['shared']);
    });

    test('a turn leaves a slot for each lane that waits longer, and goes behind it once it took one', () => {
        const rows = [row('a', 5), row('b', 3), row('c', 9), row('gone', 1, 5000)];

        expect(lanesBefore(rows, 'a')).toStrictEqual([{ key: 'shared', lane: 'b' }]);
        expect(lanesBefore(rows, 'b')).toStrictEqual([]);

        const jobs = [job('a1', 'a'), job('b1', 'b'), job('c1', 'c')];
        const choice = chooseTurn(view(jobs), { ...params, kept: lanesBefore(rows, 'a') });

        expect(ids(choice)).toStrictEqual(['a1', 'b1']);
        expect(waitsOf(rows, 'a', ['shared'], choice)).toStrictEqual([{ key: 'shared', wait: 'back' }]);
        // Alone on the key: its row is written once, and never again
        expect(waitsOf([], 'a', ['shared'], choice)).toStrictEqual([{ key: 'shared', wait: 'none' }]);
        expect(waitsOf([row('a', null)], 'a', ['shared'], choice)).toStrictEqual([]);
    });
});
