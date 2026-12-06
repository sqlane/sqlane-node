export type Timing = {
    kind: 'cron';
    cron: import('./cron.js').CronSpec;
    timeZone: string;
} | {
    kind: 'every';
    ms: number;
    fromMs: number;
};
export type TimingProblem = {
    /**
     * Such as `timing.cron`.
     */
    field: string;
    message: string;
};
export type StoredTiming = {
    /**
     * Normalized.
     */
    cron: string | null;
    timeZone: string | null;
    /**
     * Milliseconds.
     */
    every: number | null;
    everyFrom: Date | null;
};
/**
 * Checks and normalizes an input timing: `{ cron, timeZone? }` or `{ every }`. An `undefined` field counts as absent.
 * @param {unknown} given
 * @param {number} everyFromMs Where an interval counts from: 0 (1970) for code-defined, the write for database-defined.
 * @returns {{ timing: Timing, problem?: undefined } | { problem: TimingProblem, timing?: undefined }}
 */
export declare function parseTiming(given: unknown, everyFromMs: number): {
    timing: Timing;
    problem?: undefined;
} | {
    problem: TimingProblem;
    timing?: undefined;
};
/**
 * @param {Timing} timing
 * @returns {StoredTiming}
 */
export declare function storedTimingOf(timing: Timing): StoredTiming;
/**
 * The timing of a stored row: what this version can read of it.
 * @param {{ cron: string | null, timeZone: string | null, every: number | null, everyFromMs: number | null }} stored
 * @returns {Timing | null} Null: a timing that this version cannot read (a later form, or none stored).
 */
export declare function timingOfStored({ cron, timeZone, every, everyFromMs }: {
    cron: string | null;
    timeZone: string | null;
    every: number | null;
    everyFromMs: number | null;
}): Timing | null;
/**
 * @param {Timing} timing
 * @param {number} afterMs
 * @returns {number | null} The first scheduled time strictly after the instant. Null: none within the runtime horizon.
 */
export declare function nextTime(timing: Timing, afterMs: number): number | null;
/**
 * @param {Timing} timing
 * @param {number} atMs
 * @returns {number | null} The last scheduled time at or before the instant. Null: none.
 */
export declare function latestTime(timing: Timing, atMs: number): number | null;
/**
 * The next scheduled times of a timing, soonest first, strictly after `after`. No database; no pause, no jitter.
 * @param {{ timing: import('./types.js').ScheduleTiming | import('./types.js').StoredScheduleTiming,
 *     count?: number | undefined, after?: Date | undefined }} options `count`: 1 to 100, default 1. `after`: default
 *     now, by the clock of this process. An input `{ every }` counts from `after`, as a write at that moment would.
 * @returns {Date[]} Fewer than `count` only when the timing has no more within the runtime horizon.
 */
export declare function nextScheduledTimes(options: {
    timing: import('./types.js').ScheduleTiming | import('./types.js').StoredScheduleTiming;
    count?: number | undefined;
    after?: Date | undefined;
}): Date[];
