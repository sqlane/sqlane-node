import { describe, expect, test } from 'vitest';
import { resolveDefaults } from './defaults.js';
import { defineConcurrencyLimit } from './define_concurrency_limit.js';
import { defineLane } from './define_lane.js';
import { InvalidParamsError, InvalidScheduleError } from './errors.js';
import { checkItems, checkItemShape, checkItemsShape, invalidScheduleError } from './schedule_fields.js';
import { storedTimingOf } from './schedule_timing.js';

const report = defineLane({ name: 'report' });
const RULES = {
    where: 'schedules.createMany',
    full: true,
    laneName: false,
    defaults: resolveDefaults(),
    maxPayloadBytes: 1024,
};

/**
 * @param {Record<string, unknown>} fields
 * @returns {Record<string, unknown>}
 */
const item = fields => ({ lane: report, key: 'k', timing: { every: '1h' }, payload: {}, ...fields });

/**
 * @param {Record<string, unknown>[]} items
 * @param {Partial<typeof RULES>} [rules]
 * @returns {ReturnType<typeof checkItems>}
 */
const check = (items, rules = {}) => checkItems(items, { ...RULES, ...rules });

/**
 * @param {Record<string, unknown>} fields
 * @param {Partial<typeof RULES>} [rules]
 * @returns {{ field: string, message: string }[]}
 */
const problems = (fields, rules) => check([item(fields)], rules).invalid[0]
    .map(({ field, message }) => ({ field, message }));

describe('the shape of a call: InvalidParamsError', () => {
    test('1 to 1000 items, with the documented message', () => {
        expect(() => checkItemsShape([], 'schedules.createMany', 'schedules')).toThrow(
            new InvalidParamsError('schedules.createMany: "schedules" takes 1 to 1000 schedules, got 0: write them in chunks of 1000'),
        );
        expect(() => checkItemsShape(Array.from({ length: 52_000 }, () => item({})), 'schedules.createMany',
            'schedules')).toThrow('schedules.createMany: "schedules" takes 1 to 1000 schedules, got 52000: write them in chunks of '
                + '1000');
        expect(checkItemsShape(Array.from({ length: 1000 }, () => item({})), 'w', 'schedules')).toHaveLength(1000);
        expect(() => checkItemsShape('x', 'w', 'schedules')).toThrow(InvalidParamsError);
    });

    test('an item is an object without unknown fields, also one set to undefined; an undefined known field is '
        + 'absent', () => {
        expect(() => checkItemShape(null, 'w')).toThrow(InvalidParamsError);
        expect(() => checkItemShape(item({ spec: 'x' }), 'w')).toThrow('unknown fields of a schedule: spec');
        expect(() => checkItemShape(item({ spec: undefined }), 'schedules.create')).toThrow(new InvalidParamsError(
            'schedules.create: unknown fields of a schedule: spec'));
        expect(checkItemShape(item({ labels: undefined }), 'w')).toBeTruthy();
    });

    test('one lane per call; each key once', () => {
        const other = defineLane({ name: 'other' });

        expect(() => check([item({ key: 'a' }), item({ key: 'b', lane: other })]))
            .toThrow('the schedules of one call must be of one lane, got "report" and "other"');
        expect(() => check([item({ key: 'a' }), item({ key: 'a' })])).toThrow('the key "a" is given twice');
        // A name in update
        expect(() => check([item({ key: 'a' }), item({ key: 'b', lane: 'other' })], { laneName: true }))
            .toThrow(InvalidParamsError);
    });
});

describe('the fields of an item: InvalidScheduleField', () => {
    test('a valid item, normalized: its id, timing, payload JSON, defaults left out', () => {
        const { lane, items, invalid } = check([item({ key: 'a', timing: { cron: '0 8 * * *', timeZone: 'us/pacific' },
            payload: { b: 1 }, jitter: '1m' })]);
        const [checked] = items;

        expect(lane).toBe('report');
        expect(invalid).toStrictEqual([[]]);
        expect(checked).toMatchObject({ index: 0, lane: 'report', key: 'a', id: 'report:a', payloadJson: '{"b":1}',
            catchUp: undefined, overlap: undefined, jitterMs: 60_000 });
        // The zone stored in its IANA case
        expect(storedTimingOf(/** @type {any} */ (checked?.timing)).timeZone).toBe('US/Pacific');
    });

    test.each([
        [{ key: '' }, 'key', 'printable ASCII'],
        [{ key: ' a' }, 'key', 'printable ASCII'],
        [{ key: 'x'.repeat(65) }, 'key', '1 to 64'],
        [{ key: undefined }, 'key', 'is required'],
        [{ lane: 'report' }, 'lane', 'must be a lane definition'],
        [{ timing: undefined }, 'timing', 'is required'],
        [{ timing: { cron: '* * *' } }, 'timing.cron', '5 fields'],
        [{ timing: { cron: '0 8 * * *', timeZone: 'Europe/Berln' } }, 'timing.timeZone', 'Unknown time zone'],
        [{ timing: { every: '1ms' } }, 'timing.every', 'from \'1s\' to \'1d\''],
        [{ payload: undefined }, 'payload', 'is required'],
        [{ payload: () => 1 }, 'payload', 'JSON'],
        [{ payload: 'x'.repeat(2000) }, 'payload', '1024'],
        [{ labels: { 'bad key': 'x' } }, 'labels', ''],
        [{ catchUp: 'all' }, 'catchUp', 'must be \'latest\' or \'none\', got "all"'],
        [{ overlap: 'skip' }, 'overlap', 'must be \'allow\' or \'prevent\''],
        [{ jitter: '2h' }, 'jitter', 'at most "timing.every"'],
        [{ jitter: '2d' }, 'jitter', 'at most \'1d\''],
    ])('%j: the field and why', (fields, field, message) => {
        const found = problems(fields);

        expect(found[0]?.field.startsWith(field)).toBe(true);
        expect(found[0]?.message).toContain(message);
    });

    test('every problem of an item, with its index and key; the items before and after stay valid', () => {
        const { items, invalid } = check([
            item({ key: 'a' }),
            item({ key: 'b', timing: { every: 'x' }, catchUp: 'all' }),
            item({ key: 3 }),
        ]);

        expect(items).toMatchObject([{ key: 'a' }, null, null]);
        expect(invalid[1].map(({ itemIndex, key, field }) => ({ itemIndex, key, field }))).toStrictEqual([
            { itemIndex: 1, key: 'b', field: 'timing.every' },
            { itemIndex: 1, key: 'b', field: 'catchUp' },
        ]);
        expect(invalid[2][0]).toMatchObject({ itemIndex: 2, key: null, field: 'key' });
    });

    test('with a lane definition, the payload as the fire builds its job: the fairGroup and the limit functions', () => {
        const byTenant = defineLane({ name: 'report', fairGroup: (/** @type {any} */ { payload }) => payload.tenant });
        const limit = defineConcurrencyLimit({ name: 'tenant', max: 1 });
        const limited = defineLane({
            name: 'report',
            globalConcurrencyLimits: (/** @type {any} */ { payload }) => [limit.key(payload.tenant)],
        });

        expect(check([item({ lane: byTenant, payload: { tenant: 't1' } })]).invalid).toStrictEqual([[]]);
        expect(problems({ lane: byTenant, payload: { tenant: 5 } })[0].field).toBe('payload');
        expect(check([item({ lane: limited, payload: { tenant: 't1' } })]).invalid).toStrictEqual([[]]);
        expect(problems({ lane: limited, payload: {} })[0].field).toBe('payload');
    });

    test('update: only lane and key are required; the lane may be a name', () => {
        const rules = { where: 'schedules.update', full: false, laneName: true };

        expect(check([{ lane: 'report', key: 'a' }], rules).items[0]).toMatchObject({ id: 'report:a', timing: undefined,
            payloadJson: undefined, jitterMs: undefined });
        expect(check([{ lane: 'report', key: 'a', jitter: null }], rules).items[0]?.jitterMs).toBeNull();
        expect(problems({ lane: 'bad name' }, rules)[0].field).toBe('lane');
    });
});

test('invalidScheduleError: the first field in the message, all of them in invalidFields', () => {
    const fields = [
        { itemIndex: 3, key: 'a', field: 'timing.timeZone', message: 'Unknown time zone "Europe/Berln"' },
        { itemIndex: 7, key: null, field: 'key', message: 'is required' },
    ];
    const error = invalidScheduleError('schedules.createMany', fields);

    expect(error).toBeInstanceOf(InvalidScheduleError);
    expect(error.message).toBe('schedules.createMany: item 3 (key "a"): "timing.timeZone" Unknown time zone '
        + '"Europe/Berln" (and 1 more)');
    expect(error.invalidFields).toStrictEqual(fields);
});
