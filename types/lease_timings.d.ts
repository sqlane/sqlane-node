/**
 * @param {unknown} value The `leaseDuration` option of createSqlane.
 * @returns {number} The lease, in ms.
 */
export declare function checkLeaseDuration(value: unknown): number;
/**
 * The delay of a job that stalls: `firstMs × 2^stalls`, with its stalls before this one, at most 1 hour.
 * @param {Record<string, unknown>} row The job row, as the database gives it: `stalls`, `max_stalls`.
 * @param {number} firstMs The delay of a first stall: `C`, the cycle of the recovering process.
 * @returns {number | null} In ms. Null: past its maxStalls, it keeps its due time (due at once).
 */
export declare function stallDelay(row: Record<string, unknown>, firstMs: number): number | null;
/**
 * The timings that follow from the lease: the renewal and the stall recovery run every `C = min(30 s, lease / 4)`,
 * and a first stall delays its job by `C`. A timed-out handler gets one lease to settle, and at least the 4 minutes
 * of the default: a short lease does not cut it. See docs/design.md › Leases and stalls.
 * @param {number} leaseMs
 * @returns {{ leaseMs: number, renewIntervalMs: number, recoveryIntervalMs: number, stallDelayMs: number,
 *     timeoutGraceMs: number }}
 */
export declare function leaseTimings(leaseMs: number): {
    leaseMs: number;
    renewIntervalMs: number;
    recoveryIntervalMs: number;
    stallDelayMs: number;
    timeoutGraceMs: number;
};
