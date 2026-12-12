// The `leaseDuration` option of createSqlane, and the timings that follow from it: the renewal and the stall recovery.
// See docs/design.md › Leases and stalls.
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

/**
 * The timings that follow from the lease: the renewal and the stall recovery run every `C = min(30 s, lease / 4)`.
 * A timed-out handler gets one lease to settle, and at least the 4 minutes of the default: a short lease does not cut
 * it. See docs/design.md › Leases and stalls.
 * @param {number} leaseMs
 * @returns {{ leaseMs: number, renewIntervalMs: number, recoveryIntervalMs: number, timeoutGraceMs: number }}
 */
export function leaseTimings(leaseMs) {
    const cycleMs = Math.min(30_000, leaseMs / 4);

    return {
        leaseMs,
        renewIntervalMs: cycleMs,
        recoveryIntervalMs: cycleMs,
        timeoutGraceMs: Math.max(leaseMs, DEFAULT_LEASE_MS),
    };
}
