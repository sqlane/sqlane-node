import { describe, expect, test } from 'vitest';
import { correctGroups, endTogether, startsOf } from './mysql_turns.js';

/**
 * @param {string} lane
 * @param {string | null} after
 * @param {string[]} groups In turn.
 * @param {number} need
 * @returns {[import('../limit_turns.js').PlaceRequest, any]}
 */
function read(lane, after, groups, need) {
    const request = { status: /** @type {const} */ ('blocked'), lane, key: 'k', after };
    const jobs = groups.map(group => ({ id: `${lane}-${group}`, group }));

    return [request, { request, groups, jobs, need, depth: 1, isShort: groups.length >= need }];
}

/**
 * @param {string[]} groups
 * @param {string} start
 * @returns {string | null}
 */
const next = (groups, start) => groups.find(group => group > start) ?? null;

/**
 * @param {ReturnType<typeof read>[]} reads
 * @returns {{ groups: string[], isShort: boolean }[]}
 */
function ended(...reads) {
    const map = new Map(reads);

    endTogether(map);

    return [...map.values()].map(({ groups, jobs, isShort }) => {
        expect(jobs.map((/** @type {{ group: string }} */ job) => job.group)).toStrictEqual(groups);

        return { groups, isShort };
    });
}

describe('the lanes of a key, each read as far as its part', () => {
    test('the turn ends with the shortest read, so that no group is passed over', () => {
        expect(ended(read('a', '', ['a', 'b'], 2), read('b', '', ['a', 'c', 'd'], 4))).toStrictEqual([
            { groups: ['a', 'b'], isShort: true },
            { groups: ['a'], isShort: true },
        ]);
    });

    test('reads that saw all groups of their lanes end nothing', () => {
        expect(ended(read('a', '', ['a', 'z'], 3), read('b', '', ['b'], 3))).toStrictEqual([
            { groups: ['a', 'z'], isShort: false },
            { groups: ['b'], isShort: false },
        ]);
    });

    test('in turn: the groups after the pointer come first, then those up to it', () => {
        expect(ended(read('a', 'm', ['n', 'a'], 2), read('b', 'm', ['o', 'a', 'c'], 4))).toStrictEqual([
            { groups: ['n', 'a'], isShort: true },
            { groups: ['o', 'a'], isShort: true },
        ]);
    });
});

describe('the groups of a place, from name to name', () => {
    test('the starts go round from the pointer, and begin again at the first group', () => {
        expect(startsOf(['a', 'c', 'e'], 'c', 9)).toStrictEqual({ starts: ['c', 'e', '', 'a'], isAll: true });
        expect(startsOf(['a', 'c', 'e'], '', 9)).toStrictEqual({ starts: ['', 'a', 'c', 'e'], isAll: true });
        expect(startsOf(['a', 'c', 'e'], 'z', 9)).toStrictEqual({ starts: ['z', '', 'a', 'c', 'e'], isAll: true });
        expect(startsOf(['a', 'c', 'e'], 'a', 1)).toStrictEqual({ starts: ['a', 'c'], isAll: false });
        expect(startsOf([], '', 9)).toStrictEqual({ starts: [''], isAll: true });
    });

    test('a group that is gone is forgotten, a new one is known, wherever it is', () => {
        const names = ['a', 'c', 'e', 'g'];

        expect(correctGroups(names, new Map([['a', 'e'], ['e', 'g'], ['g', null], ['', 'a']]))).toBe(false);
        expect(names).toStrictEqual(['a', 'e', 'g']);
        expect(correctGroups(names, new Map([['a', 'b'], ['e', null], ['', 'a']]))).toBe(true);
        expect(names).toStrictEqual(['a', 'b', 'e']);
        expect(correctGroups(names, new Map([['', null]]))).toBe(false);
        expect(names).toStrictEqual([]);
        expect(correctGroups(names, new Map([['', 'x']]))).toBe(true);
        expect(names).toStrictEqual(['x']);
    });

    test('random places: a walk by steps that corrects itself knows all groups after a few reads', () => {
        let seed = 7;
        const random = (/** @type {number} */ most) => {
            seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;

            return seed % most;
        };

        for (let round = 0; round < 200; round++) {
            const letters = [...'abcdefghijklmnop'];
            const real = letters.filter(() => random(2));
            const names = letters.filter(() => random(2));

            for (let tries = 0; tries < 17; tries++) {
                const { starts } = startsOf(names, letters[random(16)], 99);

                correctGroups(names, new Map(starts.map(start => [start, next(real, start)])));
            }

            expect(names).toStrictEqual(real);
        }
    });
});
