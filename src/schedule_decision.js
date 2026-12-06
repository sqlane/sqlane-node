// The decision on a scheduled time, under the lock of its schedule's row, with the database clock: the same for every
// kind of schedule. And the due times: the fixed jitter offset of a key. Pure. See docs/design.md › Schedules.
import { latestTime, nextTime } from './schedule_timing.js';

const SECOND_MS = 1000;
const DAY_MS = 86_400_000;

/**
 * @typedef {object} DecisionLimits
 * @property {number} futureMs A due time more than this ahead of the database time is deferred: a process clock
 *     ahead of the database.
 * @property {number} lateMs A job added more than this after its due time is late.
 * @property {number} gapMs Firing that stopped for more than this is a gap: a time due before the gap started passed
 *     with no runner.
 * @property {number} catchUpMs `catchUp: 'latest'` adds the job of a time that passed with no runner only while it
 *     is at most this old.
 */

/** @type {DecisionLimits} */
export const DEFAULT_DECISION_LIMITS = { futureMs: 1000, lateMs: 60_000, gapMs: 60_000, catchUpMs: DAY_MS };

/**
 * The scheduled time that a process tries.
 * @typedef {object} TimeCandidate
 * @property {number} slot The scheduled time.
 * @property {number} due The scheduled time plus the jitter offset.
 * @property {'latest' | 'none'} catchUp
 * @property {'allow' | 'prevent'} overlap
 */

/**
 * The row of the schedule, under its lock.
 * @typedef {object} RowState
 * @property {'code' | 'database'} definedIn
 * @property {'code' | 'database'} [firedAs] The kind of schedule that the process fires: a code-defined candidate
 *     whose row is database-defined is not this process's to fire. Default: `'code'`.
 * @property {boolean} paused
 * @property {number} floorMs Times at or before it are handled or before the schedule: never added.
 * @property {number | null} coveredSinceMs The start of the current continuous firing of its scope; null: no runner
 *     ever fired it.
 * @property {boolean} hasUnfinishedJob A job of the schedule is pending, blocked or running.
 */

/**
 * @typedef {'deferred' | 'defined_in_database' | 'paused' | 'lost' | 'skipped_no_runner' | 'overlap_dropped' | 'add'}
 *     Decision `skipped_no_runner`: a time that passed with no runner, which `catchUp` does not add (nothing handled).
 *     `overlap_dropped`: handled, without a job.
 */

/**
 * cyrb53: a public-domain 53-bit string hash, stable across Node.js versions (`Math.imul`).
 * @param {string} text
 * @returns {number} An integer in [0, 2^53).
 */
export function cyrb53(text) {
    let h1 = 0xDE_AD_BE_EF;
    let h2 = 0x41_C6_CE_57;

    for (let index = 0; index < text.length; index++) {
        const code = /** @type {number} */ (text.codePointAt(index));

        h1 = Math.imul(h1 ^ code, 2_654_435_761);
        h2 = Math.imul(h2 ^ code, 1_597_334_677);
    }

    h1 = Math.imul(h1 ^ (h1 >>> 16), 2_246_822_507);
    h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3_266_489_909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2_246_822_507);
    h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3_266_489_909);

    return (4_294_967_296 * (2_097_151 & h2)) + (h1 >>> 0);
}

/**
 * The jitter offset of a schedule: fixed by its key, the same in every process, for every time and in any lane. Whole
 * seconds when the jitter is at least 1 s.
 * @param {string} key
 * @param {number | null} jitterMs Null or 0: none.
 * @returns {number} In [0, jitter).
 */
export function jitterOffsetOf(key, jitterMs) {
    if (!jitterMs) {
        return 0;
    }

    const unit = cyrb53(key) / (2 ** 53);

    return jitterMs >= SECOND_MS
        ? Math.floor(unit * Math.floor(jitterMs / SECOND_MS)) * SECOND_MS
        : Math.floor(unit * jitterMs);
}

/**
 * The due time of a scheduled time: plus the offset, cut below the next scheduled time, so the due times keep the
 * order of the times.
 * @param {number} scheduledMs
 * @param {number} offsetMs
 * @param {number | null} nextMs The next scheduled time; null: none.
 * @returns {number}
 */
export function dueOf(scheduledMs, offsetMs, nextMs) {
    if (!offsetMs) {
        return scheduledMs;
    }

    return scheduledMs + (nextMs === null ? offsetMs : Math.min(offsetMs, nextMs - scheduledMs - 1));
}

/**
 * The latest scheduled time whose due time has come: the one a process adds when several have passed (the earlier
 * ones are superseded).
 * @param {import('./schedule_timing.js').Timing} timing
 * @param {number} offsetMs
 * @param {number} nowMs
 * @returns {number | null}
 */
export function latestDueTime(timing, offsetMs, nowMs) {
    const latest = latestTime(timing, nowMs);

    if (latest === null || dueOf(latest, offsetMs, nextTime(timing, latest)) <= nowMs) {
        return latest;
    }

    // Its time has come, its due time has not: the time before it is due (a due time is before the next time)
    return latestTime(timing, latest - 1);
}

/**
 * The start of the scope's current continuous firing, as a fire must read it: the coverage that the next stamp would
 * write. A row whose last stamp is more than `gapMs` old belongs to a past firing: the current one starts now, even
 * when the stamp that restarts it has not run yet (a mount just after a stamp, a failed stamp, a stamp of another
 * process not committed yet).
 * @param {{ coveredSinceMs: number, lastFiredMs: number | null } | null} coverage Null: no coverage row.
 * @param {number} nowMs The database time.
 * @param {number} gapMs
 * @returns {number | null} Null: no runner ever fired the scope.
 */
export function coverageStartOf(coverage, nowMs, gapMs) {
    if (coverage === null) {
        return null;
    }

    return coverage.lastFiredMs === null || coverage.lastFiredMs < nowMs - gapMs ? nowMs : coverage.coveredSinceMs;
}

/**
 * Decides a scheduled time under the lock of the schedule's row, with the database time.
 *
 * A time later than the row's floor is added, late or not, unless it passed while no runner fired the schedule: the
 * scope's current continuous firing started more than `gapMs` after its due time. Then `catchUp` decides: `'latest'`
 * adds it (late) while it is at most `catchUpMs` old, `'none'` never. `overlap: 'prevent'` drops a time to add while a
 * job of the schedule is unfinished.
 * @param {TimeCandidate} candidate
 * @param {RowState} row
 * @param {number} nowMs The database time.
 * @param {DecisionLimits} [limits]
 * @returns {{ decision: Decision, late: boolean }} `late`: the job is added more than `lateMs` after its due time.
 */
export function decideScheduledTime(candidate, row, nowMs, limits = DEFAULT_DECISION_LIMITS) {
    const late = nowMs - candidate.due > limits.lateMs;

    if (candidate.due > nowMs + limits.futureMs) {
        return { decision: 'deferred', late: false };
    }

    if (row.definedIn !== (row.firedAs ?? 'code')) {
        return { decision: 'defined_in_database', late };
    }

    if (row.paused) {
        return { decision: 'paused', late };
    }

    if (candidate.slot <= row.floorMs) {
        return { decision: 'lost', late };
    }

    const noRunner = row.coveredSinceMs === null || row.coveredSinceMs > candidate.due + limits.gapMs;

    if (noRunner && (candidate.catchUp === 'none' || nowMs - candidate.slot > limits.catchUpMs)) {
        return { decision: 'skipped_no_runner', late };
    }

    if (candidate.overlap === 'prevent' && row.hasUnfinishedJob) {
        return { decision: 'overlap_dropped', late };
    }

    return { decision: 'add', late };
}

/**
 * The next scheduled time after an instant, and its due time: the `next_scheduled_at` and `fire_at` of a row.
 * @param {import('./schedule_timing.js').Timing} timing
 * @param {number} offsetMs
 * @param {number} afterMs
 * @returns {{ nextMs: number | null, nextDueMs: number | null }}
 */
export function nextAndDue(timing, offsetMs, afterMs) {
    const nextMs = nextTime(timing, afterMs);

    if (nextMs === null) {
        return { nextMs, nextDueMs: null };
    }

    return { nextMs, nextDueMs: dueOf(nextMs, offsetMs, offsetMs ? nextTime(timing, nextMs) : null) };
}
