import { describe, expect, test } from 'vitest';
import { correctGroups, startsOf } from './mysql_turns.js';

/**
 * @param {string[]} groups
 * @param {string} start
 * @returns {string | null}
 */
const next = (groups, start) => groups.find(group => group > start) ?? null;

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
