/**
 * The delay before the next attempt.
 * @param {import('./types.js').BackoffRule} backoff Checked.
 * @param {number} attempt The attempt that failed: 1 for the first.
 * @param {() => number} [random] For tests. Default: `Math.random`.
 * @returns {number} Milliseconds.
 */
export declare function getBackoffMs(backoff: import('./types.js').BackoffRule, attempt: number, random?: () => number): number;
/**
 * The wait that a backoff rule gives after an attempt, with its jitter: for a backoff function that keeps a built-in
 * curve for some errors.
 * @param {import('./types.js').BackoffDelayParams} params
 * @returns {number} Milliseconds.
 * @throws {InvalidOptionsError} The params are not an object, have a missing or unknown key, a bad rule (a function
 *     too) or an attempt that is not an integer of at least 1.
 */
export declare function backoffDelay(params: import('./types.js').BackoffDelayParams): number;
/**
 * A frozen copy of a backoff rule, with a frozen copy of its list of waits; a function as is.
 * @template {import('./types.js').Backoff<any>} B
 * @param {B} backoff Checked.
 * @returns {B}
 */
export declare function freezeBackoff<B extends import('./types.js').Backoff<any>>(backoff: B): B;
