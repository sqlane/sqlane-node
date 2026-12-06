import { describe, expect, test } from 'vitest';
import { resolveDefaults } from './defaults.js';
import { defineLane } from './define_lane.js';
import { newRowValues, rowChange } from './schedule_changes.js';
import { jitterOffsetOf } from './schedule_decision.js';
import { checkItems } from './schedule_fields.js';

const report = defineLane({ name: 'report' });
const HOUR_MS = 3_600_000;
// 2026-03-10T06:30:00Z: 12:00 in Asia/Kolkata
const WRITE_MS = Date.parse('2026-03-10T06:30:00Z');

/**
 * @param {Record<string, unknown>} fields
 * @param {boolean} [full]
 * @returns {import('./schedule_fields.js').CheckedItem}
 */
function itemOf(fields, full = true) {
    const { items, invalid } = checkItems([{ lane: report, key: 'k', ...fields }], {
        where: 'w',
        full,
        laneName: !full,
        defaults: resolveDefaults(),
        maxPayloadBytes: 1024,
    });

    expect(invalid).toStrictEqual([[]]);

    return /** @type {import('./schedule_fields.js').CheckedItem} */ (items[0]);
}

/**
 * A stored row, as a create at `atMs` wrote it.
 * @param {Record<string, unknown>} fields
 * @param {number} [atMs]
 * @returns {import('./schedule_changes.js').StoredSchedule}
 */
function storedOf(fields, atMs = WRITE_MS - HOUR_MS) {
    const values = newRowValues(itemOf(fields), atMs);

    return {
        id: 'report:k',
        lane: 'report',
        key: 'k',
        definedIn: 'database',
        ...values,
        paused: false,
        pauses: [],
    };
}

describe('newRowValues: a new row, from the database time of the write', () => {
    test('a cron: its first time after the write, in its zone', () => {
        const values = newRowValues(itemOf({ timing: { cron: '0 8 * * *', timeZone: 'Asia/Kolkata' }, payload: {} }),
            Date.parse('2026-03-10T01:00:00Z'));

        // 08:00 Asia/Kolkata = 02:30Z
        expect(values).toMatchObject({ cron: '0 8 * * *', timeZone: 'Asia/Kolkata', everyMs: null, everyFromMs: null,
            catchUp: 'latest', overlap: 'allow', jitterMs: null, offsetMs: 0, payloadJson: '{}' });
        expect(new Date(/** @type {number} */ (values.nextMs)).toISOString()).toBe('2026-03-10T02:30:00.000Z');
        expect(values.fireAtMs).toBe(values.nextMs);
    });

    test('an every counts from the write (N2); a jitter gives a fixed offset below the interval, by the key', () => {
        const values = newRowValues(itemOf({ timing: { every: '8h' }, payload: 1, jitter: '1h' }), WRITE_MS);

        expect(values).toMatchObject({ everyMs: 8 * HOUR_MS, everyFromMs: WRITE_MS, nextMs: WRITE_MS + 8 * HOUR_MS,
            jitterMs: HOUR_MS, offsetMs: jitterOffsetOf('k', HOUR_MS) });
        expect(values.fireAtMs).toBe(WRITE_MS + 8 * HOUR_MS + values.offsetMs);
    });
});

describe('rowChange: the given fields against the stored ones (N1)', () => {
    const daily = { timing: { cron: '0 18 * * *', timeZone: 'Asia/Kolkata' }, payload: { a: 1, b: 2 } };

    test('the same values, restated or omitted: unchanged, nothing to write', () => {
        const stored = storedOf(daily);

        expect(rowChange(itemOf(daily), stored, WRITE_MS).changedFields).toStrictEqual([]);
        // Omitted fields are kept and not compared; the payload compared as JSON, whatever the order of its keys
        expect(rowChange(itemOf({ payload: { b: 2, a: 1 } }, false), stored, WRITE_MS).changedFields).toStrictEqual([]);
        expect(rowChange(itemOf({}, false), stored, WRITE_MS).changedFields).toStrictEqual([]);
    });

    test('labels: replaced whole when given, in any order; omitted, kept; the next time stays', () => {
        const stored = storedOf({ ...daily, labels: { tenant: '812', tier: 'a' } });

        expect(stored.labels).toStrictEqual({ tenant: '812', tier: 'a' });
        expect(rowChange(itemOf({ labels: { tier: 'a', tenant: '812' } }, false), stored, WRITE_MS).changedFields)
            .toStrictEqual([]);
        expect(rowChange(itemOf({ payload: { a: 1, b: 2 } }, false), stored, WRITE_MS).values?.labels)
            .toStrictEqual({ tenant: '812', tier: 'a' });

        const change = rowChange(itemOf({ labels: { tenant: '812' } }, false), stored, WRITE_MS);

        expect(change.changedFields).toStrictEqual(['labels']);
        expect(change.values).toMatchObject({ labels: { tenant: '812' }, labelsJson: '{"tenant":"812"}',
            nextMs: stored.nextMs });
        expect(rowChange(itemOf({ labels: {} }, false), stored, WRITE_MS).changedFields).toStrictEqual(['labels']);
    });

    test('a payload change: replaced whole, never merged; the next time stays', () => {
        const stored = storedOf(daily);
        const change = rowChange(itemOf({ payload: { a: 1 } }, false), stored, WRITE_MS);

        expect(change.changedFields).toStrictEqual(['payload']);
        expect(change.values).toMatchObject({ payloadJson: '{"a":1}', nextMs: stored.nextMs, fireAtMs: stored.fireAtMs,
            cron: '0 18 * * *' });
    });

    test('a timing change at 12:00 Kolkata to 18:30: next today 13:00Z; to Berlin: next by its clock', () => {
        const stored = storedOf(daily);
        const later = rowChange(itemOf({ timing: { cron: '30 18 * * *', timeZone: 'Asia/Kolkata' } }, false), stored,
            WRITE_MS);

        expect(later.changedFields).toStrictEqual(['timing']);
        expect(new Date(/** @type {number} */ (later.values?.nextMs)).toISOString()).toBe('2026-03-10T13:00:00.000Z');
        expect(later.values?.payloadJson).toBe(stored.payloadJson);

        const berlin = rowChange(itemOf({ timing: { cron: '30 18 * * *', timeZone: 'Europe/Berlin' } }, false), stored,
            WRITE_MS);

        // 18:30 CET = 17:30Z
        expect(new Date(/** @type {number} */ (berlin.values?.nextMs)).toISOString()).toBe('2026-03-10T17:30:00.000Z');
    });

    test('Q3: at 12:00 a daily 18:00 changed to 11:00: no time today, the next tomorrow 11:00', () => {
        const stored = storedOf(daily);
        const change = rowChange(itemOf({ timing: { cron: '0 11 * * *', timeZone: 'Asia/Kolkata' } }, false), stored,
            WRITE_MS);

        expect(new Date(/** @type {number} */ (change.values?.nextMs)).toISOString()).toBe('2026-03-11T05:30:00.000Z');
    });

    test('every: restated, it keeps its count; changed, it counts again from the write', () => {
        const stored = storedOf({ timing: { every: '1h' }, payload: {} }, WRITE_MS - 90 * 60_000);

        expect(rowChange(itemOf({ timing: { every: '1h' } }, false), stored, WRITE_MS).changedFields).toStrictEqual([]);

        const change = rowChange(itemOf({ timing: { every: '2h' } }, false), stored, WRITE_MS);

        expect(change.changedFields).toStrictEqual(['timing']);
        expect(change.values).toMatchObject({ everyFromMs: WRITE_MS, nextMs: WRITE_MS + 2 * HOUR_MS });
    });

    test('catchUp, overlap and jitter: each its field; a jitter moves the due time, not the scheduled time', () => {
        const stored = storedOf(daily);
        const change = rowChange(itemOf({ catchUp: 'none', overlap: 'prevent', jitter: '10m' }, false), stored,
            WRITE_MS);

        expect(change.changedFields).toStrictEqual(['catchUp', 'overlap', 'jitter']);
        expect(change.values).toMatchObject({ catchUp: 'none', overlap: 'prevent', jitterMs: 600_000,
            nextMs: stored.nextMs, offsetMs: jitterOffsetOf('k', 600_000) });
        expect(change.values?.fireAtMs).toBe(/** @type {number} */ (stored.nextMs) + jitterOffsetOf('k', 600_000));
        // null removes it
        const jittered = storedOf({ ...daily, jitter: '10m' });

        expect(rowChange(itemOf({ jitter: null }, false), jittered, WRITE_MS).values)
            .toMatchObject({ jitterMs: null, offsetMs: 0, fireAtMs: jittered.nextMs });
    });

    test('a paused row keeps no next time; a new every below the stored jitter is a problem of the jitter', () => {
        const paused = { ...storedOf(daily), paused: true, nextMs: null, fireAtMs: null };

        expect(rowChange(itemOf({ payload: 2 }, false), paused, WRITE_MS).values)
            .toMatchObject({ nextMs: null, fireAtMs: null });

        const jittered = storedOf({ timing: { every: '1h' }, payload: {}, jitter: '30m' });

        expect(rowChange(itemOf({ timing: { every: '10m' } }, false), jittered, WRITE_MS).problem)
            .toMatchObject({ field: 'jitter' });
    });
});
