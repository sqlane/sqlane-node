// What a write of `sqlane.schedules` does to each row: the values of a new row, and the change of a stored one with
// its changed fields, its next scheduled time and its due time. Pure: the database time of the write comes in. See
// docs/design.md › Schedules.
import { canonicalJson, labelsJsonOf } from './schedule.js';
import { dueOf, jitterOffsetOf, nextAndDue } from './schedule_decision.js';
import { nextTime, storedTimingOf, timingOfStored } from './schedule_timing.js';

/** @typedef {import('./schedule_fields.js').CheckedItem} CheckedItem */
/** @typedef {import('./schedule_timing.js').Timing} Timing */
/** @typedef {import('./types.js').ScheduleField} ScheduleField */

/**
 * A row of a schedule as a write reads it, under its lock.
 * @typedef {object} StoredSchedule
 * @property {string} id
 * @property {string} lane
 * @property {string} key
 * @property {'code' | 'database'} definedIn
 * @property {string | null} cron
 * @property {string | null} timeZone
 * @property {number | null} everyMs
 * @property {number | null} everyFromMs
 * @property {string | null} payloadJson As the database gives it back.
 * @property {Record<string, string>} labels
 * @property {'latest' | 'none'} catchUp
 * @property {'allow' | 'prevent'} overlap
 * @property {number | null} jitterMs
 * @property {number} offsetMs
 * @property {number | null} nextMs
 * @property {number | null} fireAtMs
 * @property {boolean} paused
 * @property {import('./store/schedule_labels.js').StoredPause[]} pauses Oldest first.
 */

/**
 * The values of the definition columns of a row, and its next times.
 * @typedef {object} RowValues
 * @property {string | null} cron
 * @property {string | null} timeZone
 * @property {number | null} everyMs
 * @property {number | null} everyFromMs
 * @property {string} payloadJson
 * @property {Record<string, string>} labels
 * @property {string} labelsJson Canonical: `labelsJsonOf()`.
 * @property {'latest' | 'none'} catchUp
 * @property {'allow' | 'prevent'} overlap
 * @property {number | null} jitterMs
 * @property {number} offsetMs
 * @property {number | null} nextMs The next scheduled time; null while paused.
 * @property {number | null} fireAtMs Its due time: plus the jitter offset.
 */

/**
 * The change of a stored row.
 * @typedef {{ changedFields: ScheduleField[], values: RowValues, problem?: undefined }
 *     | { problem: { field: string, message: string }, changedFields?: undefined, values?: undefined }} RowChange
 *     `changedFields` empty: nothing to write.
 */

/**
 * The timing of an item, with the start of an interval: the write.
 * @param {Timing} timing
 * @param {number} fromMs
 * @returns {Timing}
 */
function withStart(timing, fromMs) {
    return timing.kind === 'every' ? { ...timing, fromMs } : timing;
}

/**
 * @param {Timing} timing
 * @returns {{ cron: string | null, timeZone: string | null, everyMs: number | null, everyFromMs: number | null }}
 */
function timingColumns(timing) {
    const stored = storedTimingOf(timing);

    return {
        cron: stored.cron,
        timeZone: stored.timeZone,
        everyMs: stored.every,
        everyFromMs: stored.everyFrom === null ? null : stored.everyFrom.getTime(),
    };
}

/**
 * The values of a new row, created at the database time of the write: its first scheduled time is the first after it.
 * @param {CheckedItem} item With `timing` and `payloadJson`.
 * @param {number} dbNowMs
 * @returns {RowValues}
 */
export function newRowValues(item, dbNowMs) {
    const timing = withStart(/** @type {Timing} */ (item.timing), dbNowMs);
    const jitterMs = item.jitterMs ?? null;
    const offsetMs = jitterOffsetOf(item.key, jitterMs);
    const { nextMs, nextDueMs } = nextAndDue(timing, offsetMs, dbNowMs);

    const labels = item.labels ?? {};

    return {
        ...timingColumns(timing),
        payloadJson: /** @type {string} */ (item.payloadJson),
        labels,
        labelsJson: labelsJsonOf(labels),
        catchUp: item.catchUp ?? 'latest',
        overlap: item.overlap ?? 'allow',
        jitterMs,
        offsetMs,
        nextMs,
        fireAtMs: nextDueMs,
    };
}

/**
 * @param {StoredSchedule} stored
 * @returns {Timing | null}
 */
function storedTiming(stored) {
    return timingOfStored({
        cron: stored.cron,
        timeZone: stored.timeZone,
        every: stored.everyMs,
        everyFromMs: stored.everyFromMs,
    });
}

/**
 * @param {string | null} a JSON.
 * @param {string} b JSON.
 * @returns {boolean} The same JSON value, whatever the order of the keys and the spacing.
 */
function sameJson(a, b) {
    return a !== null && canonicalJson(JSON.parse(a)) === canonicalJson(JSON.parse(b));
}

/**
 * The change of a stored database-defined row by the given fields of an item. An omitted field keeps its value and is
 * not compared. A changed timing starts from the write (an `every` counts again from it; restated, it keeps its
 * count); a changed jitter moves the due time, not the scheduled time. A paused row keeps no next time.
 * @param {CheckedItem} item
 * @param {StoredSchedule} stored
 * @param {number} dbNowMs
 * @returns {RowChange}
 */
export function rowChange(item, stored, dbNowMs) {
    /** @type {ScheduleField[]} */
    const changedFields = [];
    const before = storedTiming(stored);
    let timing = before;
    let timingChanged = false;

    if (item.timing) {
        const given = timingColumns(withStart(item.timing, 0));

        if (given.cron !== stored.cron || given.timeZone !== stored.timeZone || given.everyMs !== stored.everyMs
            || before === null) {
            timing = withStart(item.timing, dbNowMs);
            timingChanged = true;
            changedFields.push('timing');
        }
    }

    const payloadJson = item.payloadJson ?? stored.payloadJson ?? 'null';

    if (item.payloadJson !== undefined && !sameJson(stored.payloadJson, item.payloadJson)) {
        changedFields.push('payload');
    }

    const labels = item.labels ?? stored.labels;
    const labelsJson = labelsJsonOf(labels);

    if (labelsJson !== labelsJsonOf(stored.labels)) {
        changedFields.push('labels');
    }

    const catchUp = item.catchUp ?? stored.catchUp;
    const overlap = item.overlap ?? stored.overlap;

    if (catchUp !== stored.catchUp) {
        changedFields.push('catchUp');
    }

    if (overlap !== stored.overlap) {
        changedFields.push('overlap');
    }

    const jitterMs = item.jitterMs === undefined ? stored.jitterMs : item.jitterMs;
    const jitterChanged = jitterMs !== stored.jitterMs;

    if (jitterChanged) {
        changedFields.push('jitter');
    }

    if (timing?.kind === 'every' && jitterMs !== null && jitterMs > timing.ms) {
        return {
            problem: {
                field: 'jitter',
                message: item.jitterMs === undefined
                    ? `the stored jitter (${jitterMs} ms) must be at most "timing.every": give a jitter`
                    : 'must be at most "timing.every"',
            },
        };
    }

    const offsetMs = jitterChanged ? jitterOffsetOf(stored.key, jitterMs) : stored.offsetMs;
    let { nextMs, fireAtMs } = stored;

    if (stored.paused) {
        nextMs = null;
        fireAtMs = null;
    } else if (timingChanged && timing) {
        ({ nextMs, nextDueMs: fireAtMs } = nextAndDue(timing, offsetMs, dbNowMs));
    } else if (jitterChanged && timing && nextMs !== null) {
        fireAtMs = dueOf(nextMs, offsetMs, offsetMs ? nextTime(timing, nextMs) : null);
    }

    const { cron, timeZone, everyMs, everyFromMs } = stored;
    const kept = { cron, timeZone, everyMs, everyFromMs };
    const columns = timing ? timingColumns(timing) : kept;

    return {
        changedFields,
        values: { ...columns, payloadJson, labels, labelsJson, catchUp, overlap, jitterMs, offsetMs, nextMs, fireAtMs },
    };
}
