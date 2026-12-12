import { expect, test } from 'vitest';
import { DEFAULT_TIMINGS } from './runner.js';
import { leaseTimings, stallDelay } from './lease_timings.js';

test('the default lease gives the timings of the runner before leaseDuration', () => {
    expect(leaseTimings(240_000)).toStrictEqual({
        leaseMs: DEFAULT_TIMINGS.leaseMs,
        renewIntervalMs: DEFAULT_TIMINGS.renewIntervalMs,
        recoveryIntervalMs: DEFAULT_TIMINGS.recoveryIntervalMs,
        stallDelayMs: DEFAULT_TIMINGS.stallDelayMs,
        // Before leaseDuration: one lease
        timeoutGraceMs: DEFAULT_TIMINGS.leaseMs,
    });
});

test.each([
    ['1 day: C at most 30 s, the grace a lease', 86_400_000, 30_000, 86_400_000],
    ['2 minutes: C 30 s, the grace 4 minutes', 120_000, 30_000, 240_000],
    ['1 minute: C a quarter', 60_000, 15_000, 240_000],
    ['30 s: C a quarter', 30_000, 7500, 240_000],
    ['10 s: C a quarter', 10_000, 2500, 240_000],
])('the timings of a lease of %s', (_, leaseMs, cycleMs, timeoutGraceMs) => {
    expect(leaseTimings(leaseMs)).toStrictEqual({
        leaseMs,
        renewIntervalMs: cycleMs,
        recoveryIntervalMs: cycleMs,
        stallDelayMs: cycleMs,
        timeoutGraceMs,
    });
});

test.each([
    ['a first stall', 0, 2, 7500],
    ['a second stall', 1, 2, 15_000],
    ['at most 1 hour', 20, 30, 3_600_000],
    ['at most 1 hour, from many stalls', 5000, 10_000, 3_600_000],
    ['past maxStalls: none, it keeps its due time', 2, 2, null],
    ['maxStalls 0', 0, 0, null],
    ['columns as strings (MySQL)', '1', '2', 15_000],
])('the delay of %s', (_, stalls, maxStalls, delayMs) => {
    expect(stallDelay({ stalls, max_stalls: maxStalls }, 7500)).toBe(delayMs);
});
