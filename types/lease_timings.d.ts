/**
 * @param {unknown} value The `leaseDuration` option of createSqlane.
 * @returns {number} The lease, in ms.
 */
export declare function checkLeaseDuration(value: unknown): number;
/**
 * The timings that follow from the lease: the renewal and the stall recovery run every `C = min(30 s, lease / 4)`.
 * A timed-out handler gets one lease to settle, and at least the 4 minutes of the default: a short lease does not cut
 * it. See docs/design.md › Leases and stalls.
 * @param {number} leaseMs
 * @returns {{ leaseMs: number, renewIntervalMs: number, recoveryIntervalMs: number, timeoutGraceMs: number }}
 */
export declare function leaseTimings(leaseMs: number): {
    leaseMs: number;
    renewIntervalMs: number;
    recoveryIntervalMs: number;
    timeoutGraceMs: number;
};
