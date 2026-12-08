import { describe, expect, test } from 'vitest';
import { defineLane } from './define_lane.js';
import { canonicalJson, checkSchedule, definitionHashOf, isScheduleKey, scheduleEntryOf } from './schedule.js';

const report = defineLane({ name: 'nightly_report' });

describe('checkSchedule and scheduleEntryOf', () => {
    test('a cron in a zone: normalized; its copy and the hash of its definition', () => {
        const checked = checkSchedule({ lane: report, key: 'nightly', timing: { cron: '0 3 * * MON-FRI',
            timeZone: 'europe/berlin' }, payload: {} });
        const entry = scheduleEntryOf(checked, report);

        expect(entry).toMatchObject({
            id: 'nightly_report:nightly',
            lane: 'nightly_report',
            key: 'nightly',
            payload: {},
            catchUp: 'latest',
            overlap: 'allow',
            offsetMs: 0,
            nextAt: null,
            retryDelayMs: 0,
            copy: {
                cron: '0 3 * * 1-5',
                timeZone: 'Europe/Berlin',
                everyMs: null,
                everyFromMs: null,
                payloadJson: '{}',
                catchUp: 'latest',
                overlap: 'allow',
                jitterMs: null,
                offsetMs: 0,
            },
        });
        expect(entry.copy.hash).toMatch(/^[0-9a-f]{64}$/);
    });

    test('an interval counts from 1970: the same in every process', () => {
        const entry = scheduleEntryOf(checkSchedule({ lane: report, key: 'k', timing: { every: '15m' }, payload: {} }),
            report);

        expect(entry.timing).toStrictEqual({ kind: 'every', ms: 900_000, fromMs: 0 });
        expect(entry.copy).toMatchObject({ everyMs: 900_000, everyFromMs: 0, cron: null });
    });

    test('a jitter: the fixed offset of the key', () => {
        const options = { lane: report, key: 'k', timing: { every: '1h' }, jitter: '10m', payload: {} };
        const entry = scheduleEntryOf(checkSchedule(options), report);

        expect(entry.offsetMs).toBe(entry.copy.offsetMs);
        expect(entry.offsetMs).toBeLessThan(600_000);
        expect(entry.copy.jitterMs).toBe(600_000);
    });
});

describe('definitionHashOf', () => {
    const base = { key: 'k', timing: { cron: '0 3 * * *' }, payload: { a: 1, b: [1, { c: 2, d: 3 }] } };
    const hashOf = (/** @type {object} */ options) => scheduleEntryOf(checkSchedule({
        lane: report,
        ...base,
        ...options,
    }), report).copy.hash;

    test('the same for an equal definition: key order, a cron alias, the zone case, the order of the labels', () => {
        expect(hashOf({ payload: { b: [1, { d: 3, c: 2 }], a: 1 } })).toBe(hashOf({}));
        expect(hashOf({ timing: { cron: '0 3 * * *', timeZone: 'utc' } })).toBe(hashOf({}));
        expect(hashOf({ labels: { team: 'x', tier: 'a' } })).toBe(hashOf({ labels: { tier: 'a', team: 'x' } }));
        expect(hashOf({ labels: {} })).toBe(hashOf({}));
    });

    test('another for any change of timing, payload or setting', () => {
        const hashes = [
            hashOf({}),
            hashOf({ timing: { cron: '0 4 * * *' } }),
            hashOf({ timing: { cron: '0 3 * * *', timeZone: 'Europe/Berlin' } }),
            hashOf({ timing: { every: '1h' } }),
            hashOf({ payload: { a: 2 } }),
            hashOf({ catchUp: 'none' }),
            hashOf({ overlap: 'prevent' }),
            hashOf({ jitter: '1m' }),
            hashOf({ labels: { team: 'x' } }),
            hashOf({ labels: { team: 'y' } }),
        ];

        expect(new Set(hashes).size).toBe(hashes.length);
    });

    test('canonicalJson sorts the keys of objects, keeps arrays', () => {
        expect(canonicalJson({ b: 1, a: [{ d: 1, c: null }] })).toBe('{"a":[{"c":null,"d":1}],"b":1}');
        expect(definitionHashOf({ cron: null, timeZone: null, everyMs: 1000, payloadJson: '{}', labelsJson: '{}',
            catchUp: 'latest', overlap: 'allow', jitterMs: null })).toMatch(/^[0-9a-f]{64}$/);
    });
});

test('isScheduleKey: 1 to 64 printable ASCII characters, no space at either end', () => {
    expect(isScheduleKey('eu:de/daily-1')).toBe(true);
    expect(isScheduleKey('k'.repeat(64))).toBe(true);
    expect(isScheduleKey('k'.repeat(65))).toBe(false);
    expect(isScheduleKey(' a')).toBe(false);
    expect(isScheduleKey('é')).toBe(false);
    expect(isScheduleKey('')).toBe(false);
    expect(isScheduleKey(1)).toBe(false);
});
