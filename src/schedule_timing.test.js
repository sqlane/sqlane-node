import { describe, expect, test } from 'vitest';
import { InvalidParamsError, InvalidScheduleError } from './errors.js';
import { latestTime, nextScheduledTimes, nextTime, parseTiming, storedTimingOf, timingOfStored } from './schedule_timing.js';

const iso = (/** @type {Date[]} */ dates) => dates.map(date => date.toISOString());

/**
 * @param {string} cron
 * @param {string} timeZone
 * @param {string} after
 * @param {number} count
 * @returns {string[]}
 */
const cronTimes = (cron, timeZone, after, count) => iso(nextScheduledTimes({
    timing: { cron, timeZone },
    after: new Date(after),
    count,
}));

describe('parseTiming', () => {
    test('normalizes a cron: names to numbers, the zone to its IANA case; an alias is kept', () => {
        const parsed = parseTiming({ cron: '0 9 * * MON-FRI', timeZone: 'europe/berlin' }, 0);

        expect(storedTimingOf(/** @type {any} */ (parsed.timing))).toStrictEqual({
            cron: '0 9 * * 1-5',
            timeZone: 'Europe/Berlin',
            every: null,
            everyFrom: null,
        });
        expect(storedTimingOf(/** @type {any} */ (parseTiming({ cron: '@daily', timeZone: 'US/Pacific' }, 0).timing)))
            .toMatchObject({ cron: '0 0 * * *', timeZone: 'US/Pacific' });
        expect(storedTimingOf(/** @type {any} */ (parseTiming({ cron: '0 0 * * *' }, 0).timing)).timeZone).toBe('UTC');
    });

    test('an interval counts from the given start, in ms', () => {
        expect(parseTiming({ every: '15m' }, 0).timing).toStrictEqual({ kind: 'every', ms: 900_000, fromMs: 0 });
        expect(storedTimingOf(/** @type {any} */ (parseTiming({ every: 1000 }, 5).timing)))
            .toStrictEqual({ cron: null, timeZone: null, every: 1000, everyFrom: new Date(5) });
    });

    test.each([
        [{}, 'timing', 'must have exactly one of "cron" and "every"'],
        [{ cron: '* * * * *', every: '1m' }, 'timing', 'must have exactly one'],
        [{ every: '1m', timeZone: 'UTC' }, 'timing.timeZone', 'is only for "cron"'],
        [{ every: '999ms' }, 'timing.every', 'from \'1s\' to \'1d\''],
        [{ every: '2d' }, 'timing.every', 'from \'1s\' to \'1d\''],
        [{ cron: '* * * *' }, 'timing.cron', '5 fields'],
        [{ cron: '0 0 31 2 *' }, 'timing.cron', 'never matches'],
        [{ cron: '* * * * *', timeZone: 'Mars/Olympus' }, 'timing.timeZone', 'Unknown time zone'],
        [{ at: new Date() }, 'timing', 'has unknown fields: at'],
        [{ every: '1m', at: undefined }, 'timing', 'has unknown fields: at'],
        ['0 * * * *', 'timing', 'must be'],
    ])('rejects %j: the field and why', (given, field, message) => {
        const { problem } = parseTiming(given, 0);

        expect(problem?.field).toBe(field);
        expect(problem?.message).toContain(message);
    });

    test('a known field set to undefined counts as absent', () => {
        expect(parseTiming({ cron: '* * * * *', every: undefined }, 0).problem).toBeUndefined();
    });
});

describe('nextTime and latestTime', () => {
    test('every: n × every after the start, never at or before it', () => {
        const timing = /** @type {any} */ (parseTiming({ every: '1h' }, 0).timing);

        expect(nextTime(timing, Date.parse('2026-01-01T00:10Z'))).toBe(Date.parse('2026-01-01T01:00Z'));
        expect(nextTime(timing, Date.parse('2026-01-01T01:00Z'))).toBe(Date.parse('2026-01-01T02:00Z'));
        expect(latestTime(timing, Date.parse('2026-01-01T01:00Z'))).toBe(Date.parse('2026-01-01T01:00Z'));
        expect(latestTime({ kind: 'every', ms: 1000, fromMs: 5000 }, 5999)).toBeNull();
    });

    test('an interval above 1 hour need not divide a day: 7h from 1970', () => {
        const timing = /** @type {any} */ (parseTiming({ every: '7h' }, 0).timing);
        const next = /** @type {number} */ (nextTime(timing, Date.parse('2026-01-01T00:00Z')));

        expect(next % 25_200_000).toBe(0);
    });
});

describe('timingOfStored', () => {
    test('reads a stored cron or interval; null for none, or a form it cannot read', () => {
        expect(timingOfStored({ cron: '0 3 * * *', timeZone: 'UTC', every: null, everyFromMs: null }))
            .toMatchObject({ kind: 'cron', timeZone: 'UTC' });
        expect(timingOfStored({ cron: null, timeZone: null, every: 60_000, everyFromMs: 0 }))
            .toStrictEqual({ kind: 'every', ms: 60_000, fromMs: 0 });
        expect(timingOfStored({ cron: null, timeZone: null, every: null, everyFromMs: null })).toBeNull();
        expect(timingOfStored({ cron: 'x', timeZone: 'UTC', every: null, everyFromMs: null })).toBeNull();
        expect(timingOfStored({ cron: '* * * * *', timeZone: 'Mars/Olympus', every: null, everyFromMs: null }))
            .toBeNull();
    });
});

describe('nextScheduledTimes', () => {
    test('the next times strictly after `after`, soonest first; count 1 by default', () => {
        expect(cronTimes('0 * * * *', 'UTC', '2026-01-01T00:00Z', 3))
            .toStrictEqual(['2026-01-01T01:00:00.000Z', '2026-01-01T02:00:00.000Z', '2026-01-01T03:00:00.000Z']);
        expect(nextScheduledTimes({ timing: { cron: '0 * * * *' }, after: new Date('2026-01-01T00:30Z') }))
            .toStrictEqual([new Date('2026-01-01T01:00Z')]);
    });

    test('an input { every } counts from `after`; a stored one from its everyFrom', () => {
        expect(iso(nextScheduledTimes({ timing: { every: '1h' }, after: new Date('2026-01-01T00:10Z'), count: 2 })))
            .toStrictEqual(['2026-01-01T01:10:00.000Z', '2026-01-01T02:10:00.000Z']);
        expect(iso(nextScheduledTimes({
            timing: { cron: null, timeZone: null, every: 3_600_000, everyFrom: new Date(0) },
            after: new Date('2026-01-01T00:10Z'),
            count: 2,
        }))).toStrictEqual(['2026-01-01T01:00:00.000Z', '2026-01-01T02:00:00.000Z']);
    });

    test('a stored cron reads as a cron', () => {
        expect(iso(nextScheduledTimes({
            timing: { cron: '0 3 * * *', timeZone: 'Europe/Berlin', every: null, everyFrom: null },
            after: new Date('2026-01-01T00:00Z'),
        }))).toStrictEqual(['2026-01-01T02:00:00.000Z']);
    });

    test('an unknown stored timing, or an invalid one: InvalidScheduleError with its field', () => {
        expect(() => nextScheduledTimes({ timing: { cron: null, timeZone: null, every: null, everyFrom: null } }))
            .toThrow(InvalidScheduleError);
        expect(() => nextScheduledTimes({
            timing: /** @type {any} */ ({ cron: '0 0 * * *', timeZone: 'Nowhere/Here' }),
        })).toThrow(expect.objectContaining({
            code: 'INVALID_SCHEDULE',
            invalidFields: [{
                itemIndex: 0,
                key: null,
                field: 'timing.timeZone',
                message: 'Unknown time zone "Nowhere/Here"',
            }],
        }));
    });

    test.each([0, 101, 1.5, '3'])('count %j: InvalidParamsError', (count) => {
        expect(() => nextScheduledTimes({ timing: { every: '1m' }, count: /** @type {any} */ (count) }))
            .toThrow(InvalidParamsError);
    });

    test('an unknown key of an input timing, also one set to undefined: InvalidScheduleError with its field', () => {
        expect(() => nextScheduledTimes({ timing: /** @type {any} */ ({ every: '1m', at: undefined }) }))
            .toThrow(expect.objectContaining({
                code: 'INVALID_SCHEDULE',
                message: 'nextScheduledTimes: "timing" has unknown fields: at',
                invalidFields: [{
                    itemIndex: 0,
                    key: null,
                    field: 'timing',
                    message: 'has unknown fields: at',
                }],
            }));
    });

    test('a bad `after` or an unknown option: InvalidParamsError', () => {
        expect(() => nextScheduledTimes({ timing: { every: '1m' }, after: new Date(Number.NaN) }))
            .toThrow(InvalidParamsError);
        expect(() => nextScheduledTimes(/** @type {any} */ ({ timing: { every: '1m' }, limit: 2 })))
            .toThrow(InvalidParamsError);
    });
});

// docs › Time zones and DST: one job per matching wall time, a skipped time at the end of its gap, a repeated time at
// its first pass; a cron of every hour follows elapsed time
describe('DST', () => {
    test('Europe/Berlin, 29 March 2026 (02:00 → 03:00): 30 2 * * * once at 01:00 UTC; 30 * * * * skips 02:30', () => {
        expect(cronTimes('30 2 * * *', 'Europe/Berlin', '2026-03-28T12:00Z', 2))
            .toStrictEqual(['2026-03-29T01:00:00.000Z', '2026-03-30T00:30:00.000Z']);
        expect(cronTimes('30 * * * *', 'Europe/Berlin', '2026-03-29T00:00Z', 2))
            .toStrictEqual(['2026-03-29T00:30:00.000Z', '2026-03-29T01:30:00.000Z']);
    });

    test('Europe/Berlin, 25 October 2026 (03:00 → 02:00): 30 2 * * * once at 00:30 UTC; 30 * * * * twice', () => {
        expect(cronTimes('30 2 * * *', 'Europe/Berlin', '2026-10-24T12:00Z', 2))
            .toStrictEqual(['2026-10-25T00:30:00.000Z', '2026-10-26T01:30:00.000Z']);
        expect(cronTimes('30 * * * *', 'Europe/Berlin', '2026-10-25T00:00Z', 3))
            .toStrictEqual(['2026-10-25T00:30:00.000Z', '2026-10-25T01:30:00.000Z', '2026-10-25T02:30:00.000Z']);
    });

    test('Australia/Lord_Howe, a 30-minute shift: a skipped 02:15 gets its job at the end of the gap', () => {
        // 4 October 2026, 02:00 → 02:30 local (UTC+10:30 → UTC+11)
        expect(cronTimes('15 2 * * *', 'Australia/Lord_Howe', '2026-10-02T12:00Z', 3))
            .toStrictEqual(['2026-10-02T15:45:00.000Z', '2026-10-03T15:30:00.000Z', '2026-10-04T15:15:00.000Z']);
    });

    test('America/Sao_Paulo has no DST since 2019: 0 0 * * * is 03:00 UTC every day', () => {
        expect(cronTimes('0 0 * * *', 'America/Sao_Paulo', '2026-10-31T12:00Z', 3))
            .toStrictEqual(['2026-11-01T03:00:00.000Z', '2026-11-02T03:00:00.000Z', '2026-11-03T03:00:00.000Z']);
    });
});

test('nextScheduledTimes(params, x): an InvalidParamsError', () => {
    /** @type {any} */
    const loose = nextScheduledTimes;

    expect(() => loose({ timing: { every: '1h' } }, {})).toThrow(new InvalidParamsError(
        'nextScheduledTimes(): takes one object: nextScheduledTimes({ timing, count, after })'));
});
