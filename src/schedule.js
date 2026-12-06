// The fields of a schedule (key, timing, payload, labels, catchUp, overlap, jitter): their checks, and the entry of
// a code-defined schedule that the scheduler (scheduler.js) fires. Pure. See docs/design.md › Schedules.
import { createHash } from 'node:crypto';
import { parseDuration } from './duration.js';
import { ConfigError } from './errors.js';
import { serializePayload } from './payload.js';
import { jitterOffsetOf } from './schedule_decision.js';
import { parseTiming, storedTimingOf } from './schedule_timing.js';
import { checkObject, isPlainObject, NAME_REGEXP, PRINTABLE_ID_REGEXP } from './validate.js';

const DAY_MS = 86_400_000;
export const MAX_KEY_LENGTH = 64;
const MAX_LABELS = 16;
const LABEL_NAME_REGEXP = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const MAX_LABEL_VALUE_LENGTH = 128;
// oxlint-disable-next-line no-control-regex -- control characters are what it finds
const CONTROL_REGEXP = /[\u0000-\u001F\u007F-\u009F]/;
const OPTION_NAMES = ['key', 'timing', 'payload', 'labels', 'catchUp', 'overlap', 'jitter'];
/** The options of `defineSchedule()` in 10.x: a hint to the new shape */
const OLD_OPTION_NAMES = new Map([
    ['cron', 'timing: { cron, timeZone }'],
    ['timezone', 'timing: { cron, timeZone }'],
    ['every', 'timing: { every }'],
    ['missed', 'catchUp: \'latest\' | \'none\''],
]);

/**
 * A field of a schedule that is not valid.
 * @typedef {import('./schedule_timing.js').TimingProblem} FieldProblem
 */

/**
 * The definition copy that a runner stores in the row of a code-defined schedule: what `get` and `list` show of it.
 * @typedef {object} ScheduleCopy
 * @property {string | null} cron
 * @property {string | null} timeZone
 * @property {number | null} everyMs
 * @property {number | null} everyFromMs
 * @property {string} payloadJson
 * @property {string} labelsJson Canonical: `labelsJsonOf()`.
 * @property {'latest' | 'none'} catchUp
 * @property {'allow' | 'prevent'} overlap
 * @property {number | null} jitterMs
 * @property {number} offsetMs
 * @property {string} hash Of the definition: a runner writes the copy only when the row has another one.
 */

/**
 * A code-defined schedule of this process: each mount gets its own entry.
 * @typedef {object} ScheduleEntry
 * @property {string} id `<lane>:<key>`: the primary key of its row.
 * @property {string} lane
 * @property {string} key
 * @property {import('./schedule_timing.js').Timing} timing
 * @property {unknown} payload
 * @property {'latest' | 'none'} catchUp
 * @property {'allow' | 'prevent'} overlap
 * @property {number} offsetMs The fixed jitter offset of its key; 0: no jitter.
 * @property {ScheduleCopy} copy
 * @property {import('./types.js').LaneDefinition} definition The definition of the lane: its jobs get its options.
 * @property {number | null} nextAt In memory: the next scheduled time to try. Null: none within the runtime horizon.
 * @property {number} retryDelayMs 0, or the backoff after a failed fire.
 * @property {boolean} definedInDatabase Its lane and key belong to a database-defined schedule: reported once.
 */

/**
 * @param {unknown} key
 * @returns {key is string} 1–64 printable ASCII characters, no space at either end.
 */
export function isScheduleKey(key) {
    return typeof key === 'string' && key.length <= MAX_KEY_LENGTH && PRINTABLE_ID_REGEXP.test(key);
}

/**
 * @param {unknown} labels
 * @returns {FieldProblem | null}
 */
export function labelsProblem(labels) {
    if (!isPlainObject(labels)) {
        return { field: 'labels', message: 'must be an object of names to string values' };
    }

    const names = Object.keys(labels);

    if (names.length > MAX_LABELS) {
        return { field: 'labels', message: `must have at most ${MAX_LABELS} labels, got ${names.length}` };
    }

    for (const name of names) {
        const value = labels[name];

        if (!LABEL_NAME_REGEXP.test(name)) {
            return {
                field: `labels.${name}`,
                message: 'the name must have 1 to 64 characters: a letter, then letters, digits, _, . or -',
            };
        }

        if (typeof value !== 'string' || !value.length || value.length > MAX_LABEL_VALUE_LENGTH
            || CONTROL_REGEXP.test(value)) {
            return {
                field: `labels.${name}`,
                message: `the value must be a string of 1 to ${MAX_LABEL_VALUE_LENGTH} characters without control `
                    + 'characters',
            };
        }
    }

    return null;
}

/**
 * @param {unknown} jitter
 * @param {import('./schedule_timing.js').Timing} timing
 * @returns {{ jitterMs: number | null, problem?: undefined } | { problem: FieldProblem, jitterMs?: undefined }}
 */
export function parseJitter(jitter, timing) {
    if (jitter === undefined || jitter === null) {
        return { jitterMs: null };
    }

    const ms = parseDuration(jitter);

    if (ms === null || ms < 1 || ms > DAY_MS) {
        return { problem: { field: 'jitter', message: 'must be a positive duration of at most \'1d\', or null' } };
    }

    if (timing.kind === 'every' && ms > timing.ms) {
        return { problem: { field: 'jitter', message: 'must be at most "timing.every"' } };
    }

    return { jitterMs: ms };
}

/**
 * JSON with the keys of each object sorted: equal values give equal text.
 * @param {unknown} value A JSON value.
 * @returns {string}
 */
export function canonicalJson(value) {
    if (Array.isArray(value)) {
        return `[${value.map(canonicalJson).join(',')}]`;
    }

    if (isPlainObject(value)) {
        return `{${Object.keys(value).toSorted().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
            .join(',')}}`;
    }

    return JSON.stringify(value);
}

/**
 * The labels of a schedule as stored: JSON with the names sorted, so equal labels give equal text.
 * @param {Readonly<Record<string, string>> | null | undefined} labels
 * @returns {string} `{}` for none.
 */
export function labelsJsonOf(labels) {
    return canonicalJson(labels ?? {});
}

/**
 * The hash of a definition, for its stored copy: SHA-256 of its normalized timing, payload, labels and settings.
 * @param {Omit<ScheduleCopy, 'hash' | 'offsetMs' | 'everyFromMs'>} copy
 * @returns {string} 64 hex characters.
 */
export function definitionHashOf({ cron, timeZone, everyMs, payloadJson, labelsJson, catchUp, overlap, jitterMs }) {
    const text = canonicalJson({
        timing: { cron, timeZone, every: everyMs },
        payload: JSON.parse(payloadJson),
        labels: JSON.parse(labelsJson),
        catchUp,
        overlap,
        jitter: jitterMs,
    });

    return createHash('sha256').update(text).digest('hex');
}

/**
 * The checked fields of `defineSchedule()`.
 * @typedef {object} CheckedSchedule
 * @property {string} lane
 * @property {string} key
 * @property {import('./schedule_timing.js').Timing} timing
 * @property {unknown} payload As JSON gives it back.
 * @property {string} payloadJson
 * @property {Record<string, string>} labels
 * @property {'latest' | 'none'} catchUp
 * @property {'allow' | 'prevent'} overlap
 * @property {number | null} jitterMs
 */

/**
 * Checks the options of `defineSchedule()`.
 * @param {unknown} lane
 * @param {unknown} options
 * @returns {CheckedSchedule}
 */
export function checkSchedule(lane, options) {
    const name = isPlainObject(lane) && typeof lane.name === 'string' ? lane.name : '';
    const where = `defineSchedule(${JSON.stringify(name)})`;

    if (!NAME_REGEXP.test(name)) {
        throw new ConfigError(`${where}: the lane must be a lane definition, from defineLane()`);
    }

    if (isPlainObject(options)) {
        const old = Object.keys(options).find(option => OLD_OPTION_NAMES.has(option));

        if (old) {
            throw new ConfigError(`${where}: unknown option "${old}": use ${OLD_OPTION_NAMES.get(old)}`);
        }
    }

    const given = checkObject(options, OPTION_NAMES, 'options', { where, ErrorClass: ConfigError });
    const { key, catchUp = 'latest', overlap = 'allow', labels = {} } = given;
    /**
     * @param {FieldProblem} problem
     * @returns {never}
     */
    const fail = (problem) => {
        throw new ConfigError(`${where}: "${problem.field}" ${problem.message}`);
    };

    if (key === undefined) {
        throw new ConfigError(`${where}: "key" is required: it names the schedule within its lane`);
    }

    if (!isScheduleKey(key)) {
        fail({
            field: 'key',
            message: `must have 1 to ${MAX_KEY_LENGTH} printable ASCII characters, without spaces at the ends`,
        });
    }

    if (given.timing === undefined) {
        throw new ConfigError(`${where}: "timing" is required: { cron, timeZone? } or { every }`);
    }

    // Code-defined: an interval counts from 1970, the same in every process and release
    const parsed = parseTiming(given.timing, 0);

    if (parsed.problem) {
        fail(parsed.problem);
    }

    const timing = /** @type {import('./schedule_timing.js').Timing} */ (parsed.timing);
    const labelProblem = labelsProblem(labels);

    if (labelProblem) {
        fail(labelProblem);
    }

    if (catchUp !== 'latest' && catchUp !== 'none') {
        fail({ field: 'catchUp', message: 'must be \'latest\' or \'none\'' });
    }

    if (overlap !== 'allow' && overlap !== 'prevent') {
        fail({ field: 'overlap', message: 'must be \'allow\' or \'prevent\'' });
    }

    const jitter = parseJitter(given.jitter, timing);

    if (jitter.problem) {
        fail(jitter.problem);
    }

    let payloadJson;

    try {
        payloadJson = serializePayload(given.payload === undefined ? {} : given.payload, Infinity, where);
    } catch (error) {
        throw new ConfigError(/** @type {Error} */ (error).message, { cause: error });
    }

    return {
        lane: name,
        key: /** @type {string} */ (key),
        timing,
        payload: JSON.parse(payloadJson),
        payloadJson,
        labels: /** @type {Record<string, string>} */ ({ ...(/** @type {object} */ (labels)) }),
        catchUp: /** @type {'latest' | 'none'} */ (catchUp),
        overlap: /** @type {'allow' | 'prevent'} */ (overlap),
        jitterMs: /** @type {number | null} */ (jitter.jitterMs),
    };
}

/**
 * A new entry of the scheduler for a checked schedule: each mount gets its own.
 * @param {CheckedSchedule} checked
 * @param {import('./types.js').LaneDefinition} definition
 * @returns {ScheduleEntry}
 */
export function scheduleEntryOf(checked, definition) {
    const { lane, key, timing, payloadJson, labels, catchUp, overlap, jitterMs } = checked;
    const stored = storedTimingOf(timing);
    const base = {
        cron: stored.cron,
        timeZone: stored.timeZone,
        everyMs: stored.every,
        everyFromMs: stored.everyFrom === null ? null : stored.everyFrom.getTime(),
        payloadJson,
        labelsJson: labelsJsonOf(labels),
        catchUp,
        overlap,
        jitterMs,
    };
    const offsetMs = jitterOffsetOf(key, jitterMs);

    return {
        id: `${lane}:${key}`,
        lane,
        key,
        timing,
        payload: checked.payload,
        catchUp,
        overlap,
        offsetMs,
        copy: { ...base, offsetMs, hash: definitionHashOf(base) },
        definition,
        nextAt: null,
        retryDelayMs: 0,
        definedInDatabase: false,
    };
}
