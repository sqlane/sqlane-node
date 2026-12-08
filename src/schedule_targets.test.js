import { describe, expect, test } from 'vitest';
import { defineLane } from './define_lane.js';
import { defineSchedule } from './define_schedule.js';
import { InvalidParamsError } from './errors.js';
import { checkMove, checkRunNow, checkTargets } from './schedule_targets.js';

const report = defineLane({ name: 'report' });
const pool = { pool: true };
const daily = defineSchedule({ lane: report, key: 'daily', timing: { cron: '0 3 * * *' }, payload: {} });

describe('checkTargets', () => {
    test('schedule: one ref, by a lane name or definition, or a schedule definition', () => {
        expect(checkTargets('pause', { connection: pool, schedule: { lane: report, key: 'a' }, reason: 'ops' }, 0))
            .toMatchObject({ named: [{ id: 'report:a', lane: 'report', key: 'a' }], scope: null, mode: 'atomic',
                ifNotFound: 'throw', reason: 'ops' });
        // Spaces inside, a single character, 64 characters
        for (const reason of ['past due', 'x', 'r'.repeat(64)]) {
            expect(checkTargets('pause', { connection: pool, schedule: daily, reason }, 0).reason).toBe(reason);
        }
        expect(checkTargets('remove', { connection: pool, schedule: daily }, 0))
            .toMatchObject({ named: [{ id: 'report:daily' }], allowCodeDefined: false, cancelWaitingJobs: false });
    });

    test('schedules: distinct, sorted by id, across lanes; 1 to 1000', () => {
        const call = checkTargets('resume', {
            connection: pool,
            schedules: [{ lane: 'report', key: 'b' }, { lane: 'alpha', key: 'z' }, { lane: report, key: 'b' }],
            ifNotFound: 'report',
            reason: 'ops',
        }, 0);

        expect(call.named?.map(ref => ref.id)).toStrictEqual(['alpha:z', 'report:b']);
        expect(call.ifNotFound).toBe('report');
        expect(() => checkTargets('resume', { connection: pool, schedules: [], reason: 'ops' }, 0))
            .toThrow('"schedules" must be an array of 1 to 1000');
        expect(() => checkTargets('resume', { connection: pool, reason: 'ops',
            schedules: Array.from({ length: 1001 }, (_, index) => ({ lane: 'a', key: `k${index}` })) }, 0))
            .toThrow(InvalidParamsError);
    });

    test('matching: lane or labels, definedIn; batches without a connection', () => {
        expect(checkTargets('pause', { mode: 'batches', matching: { lane: report }, reason: 'ops' }, 0))
            .toMatchObject({ named: null, scope: { lane: 'report', labels: null, definedIn: null }, mode: 'batches' });
        expect(checkTargets('remove', { connection: pool, matching: { labels: { tenant: '812' },
            definedIn: 'database' } }, 0))
            .toMatchObject({ scope: { lane: null, labels: { tenant: '812' }, definedIn: 'database' } });
    });

    test.each([
        ['no selector', { connection: pool, reason: 'r' }, 'exactly one of "schedule", "schedules" or "matching"'],
        ['two selectors', { connection: pool, reason: 'r', schedule: { lane: 'a', key: 'k' }, matching: { lane: 'a' } },
            'got "schedule" and "matching"'],
        ['a lane with no key', { connection: pool, reason: 'r', schedule: { lane: 'a' } }, 'use "matching": { lane }'],
        ['no connection', { schedule: { lane: 'a', key: 'k' }, reason: 'r' }, '"connection" is required'],
        ['batches with a connection', { connection: pool, mode: 'batches', matching: { lane: 'a' }, reason: 'r' },
            'takes no "connection"'],
        ['batches by name', { mode: 'batches', schedule: { lane: 'a', key: 'k' }, reason: 'r' },
            'mode \'batches\' takes "matching"'],
        ['ifNotFound with matching', { connection: pool, matching: { lane: 'a' }, ifNotFound: 'report', reason: 'r' },
            '"ifNotFound" is for "schedule" and "schedules"'],
        ['an empty matching', { connection: pool, matching: { labels: {} }, reason: 'r' },
            '"matching" needs "lane" or non-empty "labels"'],
        ['a bad label', { connection: pool, matching: { labels: { '1x': 'a' } }, reason: 'r' }, '"matching.labels.1x"'],
        ['a bad definedIn', { connection: pool, matching: { lane: 'a', definedIn: 'db' }, reason: 'r' },
            '"matching.definedIn"'],
        ['no reason', { connection: pool, schedule: { lane: 'a', key: 'k' } }, '"reason" must be a string of 1 to 64'],
        ['a long reason', { connection: pool, schedule: { lane: 'a', key: 'k' }, reason: 'r'.repeat(65) }, '"reason"'],
        ['a reason with a control character', { connection: pool, schedule: { lane: 'a', key: 'k' }, reason: 'a\n' },
            '"reason"'],
        ['a reason with a space at its start', { connection: pool, schedule: { lane: 'a', key: 'k' },
            reason: ' holiday' }, 'no space at either end'],
        ['a reason with a space at its end', { connection: pool, schedule: { lane: 'a', key: 'k' }, reason: 'a ' },
            'no space at either end'],
        ['an unknown field', { connection: pool, schedule: { lane: 'a', key: 'k' }, reason: 'r', force: true },
            'unknown params: force'],
        ['a positional (schedule, options) call', { lane: 'a', key: 'k' }, 'takes one object'],
    ])('pause, %s: InvalidParamsError', (_, params, message) => {
        expect(() => checkTargets('pause', params, 0)).toThrow(InvalidParamsError);
        expect(() => checkTargets('pause', params, 0)).toThrow(message);
    });

    test('remove: no reason; booleans checked; a positional call with options, or a definition alone', () => {
        expect(() => checkTargets('remove', { connection: pool, schedule: daily, reason: 'r' }, 0))
            .toThrow('unknown params: reason');
        expect(() => checkTargets('remove', { connection: pool, schedule: daily, allowCodeDefined: 'yes' }, 0))
            .toThrow('"allowCodeDefined" must be a boolean');
        expect(() => checkTargets('remove', daily, 0)).toThrow('not (schedule, options)');
        expect(() => checkTargets('remove', { lane: 'a', key: 'k' }, 1)).toThrow('not (schedule, options)');
    });
});

describe('checkMove', () => {
    test('from a name or definition to a definition; batches', () => {
        expect(checkMove({ connection: pool, from: 'old', to: report }, 0))
            .toStrictEqual({ connection: pool, mode: 'atomic', from: 'old', to: 'report' });
        expect(checkMove({ mode: 'batches', from: report, to: defineLane({ name: 'other' }) }, 0))
            .toMatchObject({ mode: 'batches', from: 'report', to: 'other' });
    });

    test.each([
        ['to a name', { connection: pool, from: 'old', to: 'report' }, '"to" must be a lane definition'],
        ['the same lane', { connection: pool, from: 'report', to: report }, 'the same lane'],
        ['no connection', { from: 'old', to: report }, '"connection" is required'],
    ])('%s: InvalidParamsError', (_, params, message) => {
        expect(() => checkMove(params, 0)).toThrow(message);
    });
});

describe('checkRunNow', () => {
    test('a lane definition and a key', () => {
        expect(checkRunNow({ connection: pool, schedule: { lane: report, key: 'a' } }, 0))
            .toStrictEqual({ connection: pool, definition: report, id: 'report:a', lane: 'report', key: 'a' });
        expect(checkRunNow({ connection: pool, schedule: daily }, 0)).toMatchObject({ id: 'report:daily' });
    });

    test.each([
        ['a lane name', { connection: pool, schedule: { lane: 'report', key: 'a' } }, 'must be a lane definition'],
        ['no connection', { schedule: { lane: report, key: 'a' } }, '"connection" is required'],
        ['batches', { mode: 'batches', schedule: { lane: report, key: 'a' } }, 'unknown params: mode'],
        ['no key', { connection: pool, schedule: { lane: report } }, 'needs "lane" and "key"'],
    ])('%s: InvalidParamsError', (_, params, message) => {
        expect(() => checkRunNow(params, 0)).toThrow(message);
    });
});
