import { expect, test } from 'vitest';
import { defineLane } from './define_lane.js';
import { defineSchedule, isScheduleDefinition, scheduleEntryOf } from './define_schedule.js';
import { ConfigError } from './errors.js';

const report = defineLane({ name: 'report' });

test('gives a frozen schedule: its options, a frozen copy of its payload and labels', () => {
    const payload = { kind: 'full', pages: [1, 2] };
    const schedule = defineSchedule({
        lane: report,
        key: 'full',
        timing: { cron: '0 6 * * *', timeZone: 'Europe/Berlin' },
        payload,
        labels: { team: 'billing' },
        catchUp: 'none',
        overlap: 'prevent',
        jitter: '1m',
    });

    expect(schedule).toStrictEqual({
        lane: report,
        key: 'full',
        timing: { cron: '0 6 * * *', timeZone: 'Europe/Berlin' },
        payload,
        labels: { team: 'billing' },
        catchUp: 'none',
        overlap: 'prevent',
        jitter: '1m',
    });
    expect(Object.isFrozen(schedule)).toBe(true);
    expect(Object.isFrozen(schedule.timing)).toBe(true);
    expect(schedule.payload).not.toBe(payload);
    expect(Object.isFrozen(schedule.payload)).toBe(true);
    expect(Object.isFrozen(schedule.payload.pages)).toBe(true);
    expect(Object.isFrozen(schedule.labels)).toBe(true);
    expect(isScheduleDefinition(schedule)).toBe(true);
});

test('the defaults: labels {}, catchUp latest, overlap allow, no jitter', () => {
    expect(defineSchedule({ lane: report, key: 'tick', timing: { every: '1m' }, payload: {} })).toStrictEqual({
        lane: report,
        key: 'tick',
        timing: { every: '1m' },
        payload: {},
        labels: {},
        catchUp: 'latest',
        overlap: 'allow',
        jitter: null,
    });
});

test('an undefined timing field is dropped', () => {
    const timing = { cron: '0 * * * *', timeZone: undefined };

    expect(defineSchedule({ lane: report, key: 'k', timing, payload: {} }).timing).toStrictEqual({ cron: '0 * * * *' });
});

test('scheduleEntryOf: a new entry each time, with its lane definition, as the scheduler takes it', () => {
    const schedule = defineSchedule({ lane: report, key: 'eu:tick', timing: { every: '1m' }, payload: { a: 1 } });
    const entry = scheduleEntryOf(schedule);

    expect(entry).toMatchObject({
        id: 'report:eu:tick',
        lane: 'report',
        key: 'eu:tick',
        timing: { kind: 'every', ms: 60_000, fromMs: 0 },
        payload: { a: 1 },
        definition: report,
        nextAt: null,
        offsetMs: 0,
        definedInDatabase: false,
    });
    expect(scheduleEntryOf(schedule)).not.toBe(entry);
});

test('isScheduleDefinition: false for a copy that is not frozen, a lane, null', () => {
    const schedule = defineSchedule({ lane: report, key: 'tick', timing: { every: '1m' }, payload: {} });

    expect(isScheduleDefinition({ ...schedule })).toBe(false);
    expect(isScheduleDefinition(report)).toBe(false);
    expect(isScheduleDefinition(null)).toBe(false);
});

const bad = /** @type {(options: unknown) => () => unknown} */ (options => () => defineSchedule(/** @type {any} */ ({
    lane: report,
    payload: {},
    ...(/** @type {object} */ (options)),
})));

test.each([
    ['a lane name', bad({ lane: 'report', key: 'a', timing: { every: '1m' } }),
        '"lane" must be a lane definition, from defineLane()'],
    ['no lane', bad({ lane: undefined, key: 'a', timing: { every: '1m' } }), '"lane" must be a lane definition'],
    ['no payload (an untyped lane too)', bad({ key: 'a', timing: { every: '1m' }, payload: undefined }),
        'defineSchedule("report"): "payload" is required: pass {} for none'],
    ['no key', bad({ timing: { every: '1m' } }), '"key" is required'],
    ['an empty key', bad({ key: '', timing: { every: '1m' } }), '"key" must have 1 to 64'],
    ['a key of 65 characters', bad({ key: 'k'.repeat(65), timing: { every: '1m' } }), '"key"'],
    ['a key with a space at its end', bad({ key: 'a ', timing: { every: '1m' } }), '"key"'],
    ['no timing', bad({ key: 'a' }), '"timing" is required'],
    ['cron and every', bad({ key: 'a', timing: { every: '1m', cron: '* * * * *' } }), 'exactly one'],
    ['a bad cron', bad({ key: 'a', timing: { cron: '61 * * * *' } }), '"timing.cron"'],
    ['a bad time zone', bad({ key: 'a', timing: { cron: '* * * * *', timeZone: 'Mars/Base' } }),
        '"timing.timeZone" Unknown time zone'],
    ['every below 1s', bad({ key: 'a', timing: { every: 500 } }), '"timing.every" must be a duration'],
    ['every above 1d', bad({ key: 'a', timing: { every: '25h' } }), '"timing.every"'],
    ['a jitter above every', bad({ key: 'a', timing: { every: '1m' }, jitter: '61s' }),
        '"jitter" must be at most "timing.every"'],
    ['a jitter above 1d', bad({ key: 'a', timing: { cron: '0 0 * * *' }, jitter: '2d' }), '"jitter"'],
    ['a bad catchUp', bad({ key: 'a', timing: { every: '1m' }, catchUp: 'all' }), '"catchUp"'],
    ['a bad overlap', bad({ key: 'a', timing: { every: '1m' }, overlap: 'skip' }), '"overlap"'],
    ['a bad label name', bad({ key: 'a', timing: { every: '1m' }, labels: { '1x': 'y' } }), '"labels.1x"'],
    ['a bad label value', bad({ key: 'a', timing: { every: '1m' }, labels: { x: '' } }), '"labels.x"'],
    ['17 labels', bad({ key: 'a', timing: { every: '1m' },
        labels: Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`l${index}`, 'v'])) }), 'at most 16'],
    ['an unknown option', bad({ key: 'a', timing: { every: '1m' }, at: 1 }), 'unknown options: at'],
    ['an unknown option set to undefined', bad({ key: 'a', timing: { every: '1m' }, at: undefined }),
        'unknown options: at'],
    ['an unknown timing field set to undefined', bad({ key: 'a', timing: { every: '1m', at: undefined } }),
        'defineSchedule("report"): "timing" has unknown fields: at'],
    ['a frozen options object with a name (not a bare lane)',
        () => defineSchedule(/** @type {any} */ (Object.freeze({ lane: report, key: 'a', timing: { every: '1m' }, payload: {},
            name: 'x' }))), 'unknown options: name'],
    ['a payload that is not JSON', bad({ key: 'a', timing: { every: '1m' }, payload: { at: 1n } }),
        'the payload is not JSON'],
])('rejects %s with a ConfigError', (_, func, message) => {
    expect(func).toThrow(ConfigError);
    expect(func).toThrow(message);
});

test('a positional call, a lane passed bare, or more arguments: a ConfigError that names the one-object form', () => {
    const message = 'defineSchedule(): takes one object: defineSchedule({ lane, key, timing, payload, ...settings })';
    const call = /** @type {(...args: unknown[]) => unknown} */ (defineSchedule);
    const options = { key: 'a', timing: { every: '1m' }, payload: {} };

    expect(() => call(report, options)).toThrow(new ConfigError(message));
    expect(() => call(report)).toThrow(new ConfigError(message));
    expect(() => call({ lane: report, ...options }, {})).toThrow(new ConfigError(message));
    expect(() => call(undefined)).toThrow(new ConfigError(message));
});

test('the fields of the definition mirror its input, in either key order', () => {
    const schedule = defineSchedule({ payload: { a: 1 }, timing: { every: '1m' }, key: 'k', lane: report });

    expect(schedule).toMatchObject({ lane: report, key: 'k', timing: { every: '1m' }, payload: { a: 1 } });
    expect(defineSchedule({ ...schedule })).toStrictEqual(schedule);
});
