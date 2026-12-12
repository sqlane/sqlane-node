// The `leaseDuration` option of createSqlane, and the timings that follow from it: the renewal, the stall recovery and
// the delay of a stalled job. See docs/design.md › Leases and stalls.
import { parseDuration } from './duration.js';
import { ConfigError } from './errors.js';

/** The `leaseDuration` option: its default and its bounds */
const DEFAULT_LEASE_MS = 240_000;
const MIN_LEASE_MS = 10_000;
const MAX_LEASE_MS = 86_400_000;

/**
 * @param {unknown} value The `leaseDuration` option of createSqlane.
 * @returns {number} The lease, in ms.
 */
export function checkLeaseDuration(value) {
    if (value === undefined) {
        return DEFAULT_LEASE_MS;
    }

    const ms = parseDuration(value);

    if (ms === null || ms < MIN_LEASE_MS || ms > MAX_LEASE_MS) {
        throw new ConfigError(`createSqlane: "leaseDuration" must be a duration from '10s' to '1d', got ${
            JSON.stringify(value)}`);
    }

    return ms;
}

/** The longest delay of a stalled job */
const MAX_STALL_DELAY_MS = 3_600_000;

/**
 * The delay of a job that stalls: `firstMs × 2^stalls`, with its stalls before this one, at most 1 hour.
 * @param {Record<string, unknown>} row The job row, as the database gives it: `stalls`, `max_stalls`.
 * @param {number} firstMs The delay of a first stall: `C`, the cycle of the recovering process.
 * @returns {number | null} In ms. Null: past its maxStalls, it keeps its due time (due at once).
 */
export function stallDelay(row, firstMs) {
    const stalls = Number(row.stalls);

    if (stalls >= Number(row.max_stalls)) {
        return null;
    }

    // 2^32: past the cap from 1 ms, and no Infinity (0 × Infinity is NaN)
    return Math.round(Math.min(firstMs * (2 ** Math.min(stalls, 32)), MAX_STALL_DELAY_MS));
}

/**
 * The timings that follow from the lease: the renewal and the stall recovery run every `C = min(30 s, lease / 4)`,
 * and a first stall delays its job by `C`. A timed-out handler gets one lease to settle, and at least the 4 minutes
 * of the default: a short lease does not cut it. See docs/design.md › Leases and stalls.
 * @param {number} leaseMs
 * @returns {{ leaseMs: number, renewIntervalMs: number, recoveryIntervalMs: number, stallDelayMs: number,
 *     timeoutGraceMs: number }}
 */
export function leaseTimings(leaseMs) {
    const cycleMs = Math.min(30_000, leaseMs / 4);

    return {
        leaseMs,
        renewIntervalMs: cycleMs,
        recoveryIntervalMs: cycleMs,
        stallDelayMs: cycleMs,
        timeoutGraceMs: Math.max(leaseMs, DEFAULT_LEASE_MS),
    };
}
