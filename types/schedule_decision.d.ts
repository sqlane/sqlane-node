export type DecisionLimits = {
    /**
     * A due time more than this ahead of the database time is deferred: a process clock
     * ahead of the database.
     */
    futureMs: number;
    /**
     * A job added more than this after its due time is late.
     */
    lateMs: number;
    /**
     * Firing that stopped for more than this is a gap: a time due before the gap started passed
     * with no runner.
     */
    gapMs: number;
    /**
     * `catchUp: 'latest'` adds the job of a time that passed with no runner only while it
     * is at most this old.
     */
    catchUpMs: number;
};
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
export declare const DEFAULT_DECISION_LIMITS: DecisionLimits;
export type TimeCandidate = {
    /**
     * The scheduled time.
     */
    slot: number;
    /**
     * The scheduled time plus the jitter offset.
     */
    due: number;
    catchUp: 'latest' | 'none';
    overlap: 'allow' | 'prevent';
};
export type RowState = {
    definedIn: 'code' | 'database';
    /**
     * The kind of schedule that the process fires: a code-defined candidate
     * whose row is database-defined is not this process's to fire. Default: `'code'`.
     */
    firedAs?: 'code' | 'database';
    paused: boolean;
    /**
     * Times at or before it are handled or before the schedule: never added.
     */
    floorMs: number;
    /**
     * The start of the current continuous firing of its scope; null: no runner
     * ever fired it.
     */
    coveredSinceMs: number | null;
    /**
     * A job of the schedule is pending, blocked or running.
     */
    hasUnfinishedJob: boolean;
};
export type Decision = 'deferred' | 'defined_in_database' | 'paused' | 'lost' | 'skipped_no_runner' | 'overlap_dropped' | 'add';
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
export declare function cyrb53(text: string): number;
/**
 * The jitter offset of a schedule: fixed by its key, the same in every process, for every time and in any lane. Whole
 * seconds when the jitter is at least 1 s.
 * @param {string} key
 * @param {number | null} jitterMs Null or 0: none.
 * @returns {number} In [0, jitter).
 */
export declare function jitterOffsetOf(key: string, jitterMs: number | null): number;
/**
 * The due time of a scheduled time: plus the offset, cut below the next scheduled time, so the due times keep the
 * order of the times.
 * @param {number} scheduledMs
 * @param {number} offsetMs
 * @param {number | null} nextMs The next scheduled time; null: none.
 * @returns {number}
 */
export declare function dueOf(scheduledMs: number, offsetMs: number, nextMs: number | null): number;
/**
 * The latest scheduled time whose due time has come: the one a process adds when several have passed (the earlier
 * ones are superseded).
 * @param {import('./schedule_timing.js').Timing} timing
 * @param {number} offsetMs
 * @param {number} nowMs
 * @returns {number | null}
 */
export declare function latestDueTime(timing: import('./schedule_timing.js').Timing, offsetMs: number, nowMs: number): number | null;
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
export declare function coverageStartOf(coverage: {
    coveredSinceMs: number;
    lastFiredMs: number | null;
} | null, nowMs: number, gapMs: number): number | null;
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
export declare function decideScheduledTime(candidate: TimeCandidate, row: RowState, nowMs: number, limits?: DecisionLimits): {
    decision: Decision;
    late: boolean;
};
/**
 * The next scheduled time after an instant, and its due time: the `next_scheduled_at` and `fire_at` of a row.
 * @param {import('./schedule_timing.js').Timing} timing
 * @param {number} offsetMs
 * @param {number} afterMs
 * @returns {{ nextMs: number | null, nextDueMs: number | null }}
 */
export declare function nextAndDue(timing: import('./schedule_timing.js').Timing, offsetMs: number, afterMs: number): {
    nextMs: number | null;
    nextDueMs: number | null;
};
