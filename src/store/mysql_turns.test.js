import { describe, expect, test } from 'vitest';
import { endTogether } from './mysql_turns.js';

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
