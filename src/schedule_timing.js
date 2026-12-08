// The timing of a schedule: a cron read on the wall clock of a time zone, or a fixed interval. Its checks, its
// normalized and stored forms, and its scheduled times. Pure: no database. See docs/design.md › Schedules.
import { latestCronTime, nextCronTime, parseCron } from './cron.js';
import { parseDuration } from './duration.js';
import { InvalidParamsError, InvalidScheduleError } from './errors.js';
import { isTimeZone, normalizeTimeZoneCase } from './time_zone.js';
import { checkNoExtraArguments, checkObject, isPlainObject } from './validate.js';

const SECOND_MS = 1000;
const DAY_MS = 86_400_000;
/** A cron must have a scheduled time within this time: covers February 29 on a weekday, across 2100 */
const FIRES_WITHIN_MS = 50 * 366 * DAY_MS;
const TIMING_FIELDS = new Set(['cron', 'timeZone', 'every']);
const STORED_FIELDS = new Set(['cron', 'timeZone', 'every', 'everyFrom']);
const MAX_COUNT = 100;

/**
 * A timing, normalized: what the scheduler and the reads compute with.
 * @typedef {{ kind: 'cron', cron: import('./cron.js').CronSpec, timeZone: string }
 *     | { kind: 'every', ms: number, fromMs: number }} Timing `fromMs`: the start of the count. The scheduled times
 *     are `fromMs + n × ms`, n ≥ 1.
 */

/**
 * A field of a timing that is not valid: its path and why.
 * @typedef {object} TimingProblem
 * @property {string} field Such as `timing.cron`.
 * @property {string} message
 */

/**
 * A timing as stored in the row of a schedule, and as `ScheduleRecord.timing` gives it.
 * @typedef {object} StoredTiming
 * @property {string | null} cron Normalized.
 * @property {string | null} timeZone
 * @property {number | null} every Milliseconds.
 * @property {Date | null} everyFrom
 */

/**
 * @param {unknown} value
 * @returns {string}
 */
function shownValue(value) {
    return typeof value === 'string' ? JSON.stringify(value) : String(value);
}

/**
 * Checks and normalizes an input timing: `{ cron, timeZone? }` or `{ every }`. A known field set to `undefined` counts
 * as absent; an unknown field is a problem even when it is `undefined`.
 * @param {unknown} given
 * @param {number} everyFromMs Where an interval counts from: 0 (1970) for code-defined, the write for database-defined.
 * @returns {{ timing: Timing, problem?: undefined } | { problem: TimingProblem, timing?: undefined }}
 */
export function parseTiming(given, everyFromMs) {
    if (!isPlainObject(given)) {
        return { problem: { field: 'timing', message: 'must be { cron, timeZone? } or { every }' } };
    }

    const unknown = Object.keys(given).filter(name => !TIMING_FIELDS.has(name));

    if (unknown.length) {
        return { problem: { field: 'timing', message: `has unknown fields: ${unknown.join(', ')}` } };
    }

    const { cron, timeZone, every } = given;

    if ((cron === undefined) === (every === undefined)) {
        return { problem: { field: 'timing', message: 'must have exactly one of "cron" and "every"' } };
    }

    if (every !== undefined) {
        if (timeZone !== undefined) {
            return { problem: { field: 'timing.timeZone', message: 'is only for "cron": "every" counts elapsed time' } };
        }

        const ms = parseDuration(every);

        if (ms === null || ms < SECOND_MS || ms > DAY_MS) {
            return {
                problem: {
                    field: 'timing.every',
                    message: `must be a duration from '1s' to '1d', got ${shownValue(every)}`,
                },
            };
        }

        return { timing: { kind: 'every', ms, fromMs: everyFromMs } };
    }

    return parseCronTiming(cron, timeZone ?? 'UTC');
}

/**
 * @param {unknown} cron
 * @param {unknown} timeZone
 * @returns {{ timing: Timing, problem?: undefined } | { problem: TimingProblem, timing?: undefined }}
 */
function parseCronTiming(cron, timeZone) {
    if (typeof cron !== 'string') {
        return { problem: { field: 'timing.cron', message: `must be a string, got ${shownValue(cron)}` } };
    }

    if (typeof timeZone !== 'string' || !isTimeZone(timeZone)) {
        return { problem: { field: 'timing.timeZone', message: `Unknown time zone ${shownValue(timeZone)}` } };
    }

    let spec;

    try {
        spec = parseCron(cron);
    } catch (error) {
        return { problem: { field: 'timing.cron', message: /** @type {Error} */ (error).message } };
    }

    const zone = normalizeTimeZoneCase(timeZone);

    if (nextCronTime(spec, zone, Date.now(), FIRES_WITHIN_MS) === null) {
        return { problem: { field: 'timing.cron', message: `the cron ${JSON.stringify(cron)} never matches` } };
    }

    return { timing: { kind: 'cron', cron: spec, timeZone: zone } };
}

/**
 * @param {Timing} timing
 * @returns {StoredTiming}
 */
export function storedTimingOf(timing) {
    return timing.kind === 'cron'
        ? { cron: timing.cron.normalized, timeZone: timing.timeZone, every: null, everyFrom: null }
        : { cron: null, timeZone: null, every: timing.ms, everyFrom: new Date(timing.fromMs) };
}

/**
 * The timing of a stored row: what this version can read of it.
 * @param {{ cron: string | null, timeZone: string | null, every: number | null, everyFromMs: number | null }} stored
 * @returns {Timing | null} Null: a timing that this version cannot read (a later form, or none stored).
 */
export function timingOfStored({ cron, timeZone, every, everyFromMs }) {
    if (cron !== null && every === null) {
        if (timeZone === null || !isTimeZone(timeZone)) {
            return null;
        }

        try {
            return { kind: 'cron', cron: parseCron(cron), timeZone };
        } catch {
            return null;
        }
    }

    if (every !== null && cron === null && everyFromMs !== null && Number.isSafeInteger(every) && every > 0) {
        return { kind: 'every', ms: every, fromMs: everyFromMs };
    }

    return null;
}

/**
 * @param {Timing} timing
 * @param {number} afterMs
 * @returns {number | null} The first scheduled time strictly after the instant. Null: none within the runtime horizon.
 */
export function nextTime(timing, afterMs) {
    if (timing.kind === 'every') {
        const count = Math.max(Math.floor((afterMs - timing.fromMs) / timing.ms) + 1, 1);

        return timing.fromMs + (count * timing.ms);
    }

    return nextCronTime(timing.cron, timing.timeZone, afterMs);
}

/**
 * @param {Timing} timing
 * @param {number} atMs
 * @returns {number | null} The last scheduled time at or before the instant. Null: none.
 */
export function latestTime(timing, atMs) {
    if (timing.kind === 'every') {
        const count = Math.floor((atMs - timing.fromMs) / timing.ms);

        return count >= 1 ? timing.fromMs + (count * timing.ms) : null;
    }

    return latestCronTime(timing.cron, timing.timeZone, atMs);
}

/**
 * @param {string} field
 * @param {string} message
 * @returns {InvalidScheduleError}
 */
function invalidTiming(field, message) {
    return new InvalidScheduleError(`nextScheduledTimes: "${field}" ${message}`, {
        invalidFields: [{ itemIndex: 0, key: null, field, message }],
    });
}

/**
 * The timing given to `nextScheduledTimes`: an input timing, counted from `after`, or a stored one (it has
 * `everyFrom`).
 * @param {unknown} given
 * @param {number} afterMs
 * @returns {Timing}
 */
function timingForTimes(given, afterMs) {
    if (isPlainObject(given) && 'everyFrom' in given) {
        const unknown = Object.keys(given).filter(name => !STORED_FIELDS.has(name));
        const { cron, timeZone, every, everyFrom } = given;

        if (unknown.length) {
            throw invalidTiming('timing', `has unknown fields: ${unknown.join(', ')}`);
        }

        if (cron === null && every === null) {
            throw invalidTiming('timing', 'is unknown: a timing form of a later version of sqlane, or none stored');
        }

        if (cron !== null) {
            const parsed = parseCronTiming(cron, timeZone ?? 'UTC');

            if (parsed.problem) {
                throw invalidTiming(parsed.problem.field, parsed.problem.message);
            }

            return parsed.timing;
        }

        const ms = parseDuration(every);

        if (ms === null || ms < 1 || !(everyFrom instanceof Date) || Number.isNaN(everyFrom.getTime())) {
            throw invalidTiming('timing.every', 'must be a number of milliseconds with an "everyFrom" date');
        }

        return { kind: 'every', ms, fromMs: everyFrom.getTime() };
    }

    const parsed = parseTiming(given, afterMs);

    if (parsed.problem) {
        throw invalidTiming(parsed.problem.field, parsed.problem.message);
    }

    return parsed.timing;
}

/**
 * The next scheduled times of a timing, soonest first, strictly after `after`. No database; no pause, no jitter.
 * @param {import('./types.js').NextScheduledTimesParams} options `count`: 1 to 100, default 1. `after`: default now,
 *     by the clock of this process. An input `{ every }` counts from `after`, as a write at that moment would.
 * @returns {Date[]} Fewer than `count` only when the timing has no more within the runtime horizon.
 */
export function nextScheduledTimes(options) {
    const where = 'nextScheduledTimes';
    const form = 'nextScheduledTimes(): takes one object: nextScheduledTimes({ timing, count, after })';

    // Not a rest parameter: it would show in the declared signature
    checkNoExtraArguments(arguments.length - 1, form, InvalidParamsError);

    const { timing, count = 1, after = new Date() } = checkObject(options, ['timing', 'count', 'after'], 'params', {
        where,
        ErrorClass: InvalidParamsError,
    });

    if (!Number.isSafeInteger(count) || /** @type {number} */ (count) < 1
        || /** @type {number} */ (count) > MAX_COUNT) {
        throw new InvalidParamsError(`${where}: "count" must be an integer from 1 to ${MAX_COUNT}, got ${
            shownValue(count)}`);
    }

    if (!(after instanceof Date) || Number.isNaN(after.getTime())) {
        throw new InvalidParamsError(`${where}: "after" must be a valid Date`);
    }

    const afterMs = after.getTime();
    const parsed = timingForTimes(timing, afterMs);
    /** @type {Date[]} */
    const times = [];
    let cursor = afterMs;

    while (times.length < /** @type {number} */ (count)) {
        const next = nextTime(parsed, cursor);

        if (next === null) {
            break;
        }

        times.push(new Date(next));
        cursor = next;
    }

    return times;
}
