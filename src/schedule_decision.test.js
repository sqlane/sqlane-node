import { describe, expect, test } from 'vitest';
import {
    coverageStartOf, cyrb53, decideScheduledTime, DEFAULT_DECISION_LIMITS, dueOf, jitterOffsetOf, latestDueTime,
    nextAndDue,
} from './schedule_decision.js';

const MIN = 60_000;
const HOUR = 3_600_000;
const NOW = Date.parse('2026-06-01T12:00:00Z');

/** @type {import('./schedule_decision.js').RowState} */
const ROW = { definedIn: 'code', paused: false, floorMs: NOW - HOUR, coveredSinceMs: NOW - HOUR, hasUnfinishedJob: false };
/** @type {import('./schedule_decision.js').TimeCandidate} */
const TIME = { slot: NOW, due: NOW, catchUp: 'latest', overlap: 'allow' };

/**
 * @typedef {[string, Partial<typeof TIME>, Partial<typeof ROW>, number, string, boolean]} DecisionCase The name, the
 *     time and the row (over TIME and ROW), the database time, the decision and late.
 */

/** @type {DecisionCase[]} */
const DECISIONS = [
    ['on time: add', {}, {}, NOW, 'add', false],
    ['1 s ahead of the database: add', { slot: NOW + 1000, due: NOW + 1000 }, {}, NOW, 'add', false],
    ['more than 1 s ahead: deferred', { slot: NOW + 1001, due: NOW + 1001 }, {}, NOW, 'deferred', false],
    ['a database-defined row', {}, { definedIn: 'database' }, NOW, 'defined_in_database', false],
    ['paused', {}, { paused: true }, NOW, 'paused', false],
    ['at the floor: lost', {}, { floorMs: NOW }, NOW, 'lost', false],
    ['60 s after its due time: not late', {}, {}, NOW + MIN, 'add', false],
    ['61 s after: late', {}, {}, NOW + MIN + 1, 'add', true],
    ['no runner ever, catchUp latest: add, late', {}, { coveredSinceMs: null }, NOW + (2 * MIN), 'add', true],
    ['no runner ever, catchUp none: skipped', { catchUp: 'none' }, { coveredSinceMs: null }, NOW,
        'skipped_no_runner', false],
    ['covered from 60 s after the due time: a runner', { catchUp: 'none' }, { coveredSinceMs: NOW + MIN },
        NOW + MIN, 'add', false],
    ['covered from 61 s after: no runner', { catchUp: 'none' }, { coveredSinceMs: NOW + MIN + 1 }, NOW + MIN + 1,
        'skipped_no_runner', true],
    ['no runner, 1 day old: added (Q11: at most 1 day)', {}, { coveredSinceMs: NOW + HOUR }, NOW + (24 * HOUR),
        'add', true],
    ['no runner, over 1 day old: skipped', {}, { coveredSinceMs: NOW + HOUR }, NOW + (24 * HOUR) + 1,
        'skipped_no_runner', true],
    ['Q11: daily 03:00, no runner Monday 02:00 to Thursday 02:00: Wednesday 03:00, 23 h old, added late', {},
        { coveredSinceMs: NOW + (23 * HOUR) }, NOW + (23 * HOUR), 'add', true],
    ['Q11: weekly, no runner Monday 02:00 to Wednesday 09:00: Monday 03:00, 54 h old, skipped', {},
        { coveredSinceMs: NOW + (54 * HOUR) }, NOW + (54 * HOUR), 'skipped_no_runner', true],
    ['overlap prevent, a job unfinished: dropped', { overlap: 'prevent' }, { hasUnfinishedJob: true }, NOW,
        'overlap_dropped', false],
    ['overlap allow, a job unfinished: add', {}, { hasUnfinishedJob: true }, NOW, 'add', false],
    ['the jitter: late counts from the due time', { due: NOW + MIN }, {}, NOW + (2 * MIN), 'add', false],
];

describe('decideScheduledTime', () => {
    test.each(DECISIONS.map(([name, time, row, now, decision, late]) => ({ name, time, row, now, decision, late })))(
        '$name',
        ({ time, row, now, decision, late }) => {
            expect(decideScheduledTime({ ...TIME, ...time }, { ...ROW, ...row }, now))
                .toStrictEqual({ decision, late });
        },
    );

    test('the order: deferred, then the row, then paused, lost, no runner, overlap', () => {
        const all = { definedIn: /** @type {const} */ ('database'), paused: true, floorMs: NOW, coveredSinceMs: null,
            hasUnfinishedJob: true };

        expect(decideScheduledTime({ ...TIME, due: NOW + HOUR }, all, NOW).decision).toBe('deferred');
        expect(decideScheduledTime(TIME, all, NOW).decision).toBe('defined_in_database');
        expect(decideScheduledTime(TIME, { ...all, definedIn: 'code' }, NOW).decision).toBe('paused');
        expect(decideScheduledTime(TIME, { ...all, definedIn: 'code', paused: false }, NOW).decision).toBe('lost');
        expect(decideScheduledTime({ ...TIME, catchUp: 'none', overlap: 'prevent' },
            { ...all, definedIn: 'code', paused: false, floorMs: 0 }, NOW).decision).toBe('skipped_no_runner');
    });

    test('the limits can be given', () => {
        expect(decideScheduledTime(TIME, ROW, NOW + 11, { ...DEFAULT_DECISION_LIMITS, lateMs: 10 }).late).toBe(true);
    });
});

/**
 * @param {number} offset
 * @returns {boolean}
 */
function isWholeSecondBelow10Min(offset) {
    return offset >= 0 && offset < 10 * MIN && offset % 1000 === 0;
}

describe('coverageStartOf: the coverage that the next stamp would write', () => {
    test.each([
        ['no coverage row', null, null],
        ['never stamped: from now', { coveredSinceMs: NOW - HOUR, lastFiredMs: null }, NOW],
        ['stamped 60 s ago: the current coverage', { coveredSinceMs: NOW - HOUR, lastFiredMs: NOW - MIN }, NOW - HOUR],
        ['stamped 61 s ago: a gap, from now', { coveredSinceMs: NOW - HOUR, lastFiredMs: NOW - MIN - 1 }, NOW],
    ])('%s', (_, coverage, expected) => {
        expect(coverageStartOf(coverage, NOW, DEFAULT_DECISION_LIMITS.gapMs)).toBe(expected);
    });
});

describe('jitter', () => {
    test('cyrb53 is stable', () => {
        expect(cyrb53('')).toBe(3_338_908_027_751_811);
        expect(cyrb53('daily')).toBe(cyrb53('daily'));
        expect(cyrb53('daily')).not.toBe(cyrb53('dailz'));
    });

    test('the offset of a key: fixed, below the jitter, whole seconds from 1 s', () => {
        expect(jitterOffsetOf('daily', null)).toBe(0);
        expect(jitterOffsetOf('daily', 0)).toBe(0);

        const offsets = Array.from({ length: 200 }, (_, index) => jitterOffsetOf(`k${index}`, 10 * MIN));

        expect(offsets.filter(isWholeSecondBelow10Min)).toStrictEqual(offsets);
        expect(new Set(offsets).size).toBeGreaterThan(150);
        expect(jitterOffsetOf('k1', 10 * MIN)).toBe(offsets[1]);
        expect(jitterOffsetOf('k1', 500)).toBeLessThan(500);
    });

    test('dueOf: plus the offset, cut below the next time', () => {
        expect(dueOf(NOW, 0, NOW + MIN)).toBe(NOW);
        expect(dueOf(NOW, 10_000, NOW + MIN)).toBe(NOW + 10_000);
        expect(dueOf(NOW, 2 * MIN, NOW + MIN)).toBe(NOW + MIN - 1);
        expect(dueOf(NOW, 2 * MIN, null)).toBe(NOW + (2 * MIN));
    });

    test('latestDueTime: the latest time whose due time has come', () => {
        const timing = /** @type {const} */ ({ kind: 'every', ms: HOUR, fromMs: 0 });

        expect(latestDueTime(timing, 0, NOW + 1)).toBe(NOW);
        expect(latestDueTime(timing, 10 * MIN, NOW + MIN)).toBe(NOW - HOUR);
        expect(latestDueTime(timing, 10 * MIN, NOW + (10 * MIN))).toBe(NOW);
    });

    test('nextAndDue: the next time after an instant, and its due time', () => {
        const timing = /** @type {const} */ ({ kind: 'every', ms: HOUR, fromMs: 0 });

        expect(nextAndDue(timing, 0, NOW)).toStrictEqual({ nextMs: NOW + HOUR, nextDueMs: NOW + HOUR });
        expect(nextAndDue(timing, MIN, NOW)).toStrictEqual({ nextMs: NOW + HOUR, nextDueMs: NOW + HOUR + MIN });
    });
});
