import { parseDuration } from './duration.js';
import { InvalidParamsError } from './errors.js';
import { checkBackoffRule, checkInteger, checkNoExtraArguments, checkObject } from './validate.js';

/**
 * The delay before the next attempt.
 * @param {import('./types.js').BackoffRule} backoff Checked.
 * @param {number} attempt The attempt that failed: 1 for the first.
 * @param {() => number} [random] For tests. Default: `Math.random`.
 * @returns {number} Milliseconds.
 */
export function getBackoffMs(backoff, attempt, random = Math.random) {
    const jitter = backoff.jitter ?? 0.2;
    let baseMs;

    if (backoff.type === 'list') {
        // After the last entry, the last one again
        baseMs = /** @type {number} */ (parseDuration(backoff.delays[Math.min(attempt, backoff.delays.length) - 1]));
    } else {
        baseMs = /** @type {number} */ (parseDuration(backoff.delay));

        if (backoff.type === 'exponential') {
            const maxDelayMs = backoff.maxDelay === undefined
                ? Infinity
                : /** @type {number} */ (parseDuration(backoff.maxDelay));

            baseMs = Math.min(baseMs * 2 ** (attempt - 1), maxDelayMs);
        }
    }

    return Math.round(baseMs * (1 - jitter * random()));
}

/**
 * The wait that a backoff rule gives after an attempt, with its jitter: for a backoff function that keeps a built-in
 * curve for some errors.
 * @param {import('./types.js').BackoffDelayParams} params
 * @returns {number} Milliseconds.
 * @throws {InvalidParamsError} The params are not an object, have a missing or unknown key, a bad rule (a function
 *     too) or an attempt that is not an integer of at least 1.
 */
export function backoffDelay(params) {
    const scope = { where: 'backoffDelay', ErrorClass: InvalidParamsError };

    // Not a rest parameter: it would show in the declared signature
    checkNoExtraArguments(arguments.length - 1, 'backoffDelay(): takes one object: backoffDelay({ rule, attempt })',
        InvalidParamsError);

    const { rule, attempt } = checkObject(params, ['rule', 'attempt'], 'params', scope);

    if (typeof rule === 'function') {
        throw new InvalidParamsError('backoffDelay: "rule" must be a backoff rule (\'exponential\', \'fixed\' or '
            + '\'list\'), not a function');
    }

    checkBackoffRule(rule, scope, 'rule');
    checkInteger(attempt, '"attempt"', scope);

    return getBackoffMs(/** @type {import('./types.js').BackoffRule} */ (rule), /** @type {number} */ (attempt));
}

/**
 * A frozen copy of a backoff rule, with a frozen copy of its list of waits; a function as is.
 * @template {import('./types.js').Backoff<any>} B
 * @param {B} backoff Checked.
 * @returns {B}
 */
export function freezeBackoff(backoff) {
    if (typeof backoff === 'function') {
        return backoff;
    }

    return /** @type {B} */ (Object.freeze({
        ...backoff,
        ...(backoff.type === 'list' && { delays: Object.freeze([...backoff.delays]) }),
    }));
}
