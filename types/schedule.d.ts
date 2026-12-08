export declare const MAX_KEY_LENGTH = 64;
export type FieldProblem = import('./schedule_timing.js').TimingProblem;
export type ScheduleCopy = {
    cron: string | null;
    timeZone: string | null;
    everyMs: number | null;
    everyFromMs: number | null;
    payloadJson: string;
    /**
     * Canonical: `labelsJsonOf()`.
     */
    labelsJson: string;
    catchUp: 'latest' | 'none';
    overlap: 'allow' | 'prevent';
    jitterMs: number | null;
    offsetMs: number;
    /**
     * Of the definition: a runner writes the copy only when the row has another one.
     */
    hash: string;
};
export type ScheduleEntry = {
    /**
     * `<lane>:<key>`: the primary key of its row.
     */
    id: string;
    lane: string;
    key: string;
    timing: import('./schedule_timing.js').Timing;
    payload: unknown;
    catchUp: 'latest' | 'none';
    overlap: 'allow' | 'prevent';
    /**
     * The fixed jitter offset of its key; 0: no jitter.
     */
    offsetMs: number;
    copy: ScheduleCopy;
    /**
     * The definition of the lane: its jobs get its options.
     */
    definition: import('./types.js').LaneDefinition;
    /**
     * In memory: the next scheduled time to try. Null: none within the runtime horizon.
     */
    nextAt: number | null;
    /**
     * 0, or the backoff after a failed fire.
     */
    retryDelayMs: number;
    /**
     * Its lane and key belong to a database-defined schedule: reported once.
     */
    definedInDatabase: boolean;
};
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
export declare function isScheduleKey(key: unknown): key is string;
/**
 * @param {unknown} labels
 * @returns {FieldProblem | null}
 */
export declare function labelsProblem(labels: unknown): FieldProblem | null;
/**
 * @param {unknown} jitter
 * @param {import('./schedule_timing.js').Timing} timing
 * @returns {{ jitterMs: number | null, problem?: undefined } | { problem: FieldProblem, jitterMs?: undefined }}
 */
export declare function parseJitter(jitter: unknown, timing: import('./schedule_timing.js').Timing): {
    jitterMs: number | null;
    problem?: undefined;
} | {
    problem: FieldProblem;
    jitterMs?: undefined;
};
/**
 * JSON with the keys of each object sorted: equal values give equal text.
 * @param {unknown} value A JSON value.
 * @returns {string}
 */
export declare function canonicalJson(value: unknown): string;
/**
 * The labels of a schedule as stored: JSON with the names sorted, so equal labels give equal text.
 * @param {Readonly<Record<string, string>> | null | undefined} labels
 * @returns {string} `{}` for none.
 */
export declare function labelsJsonOf(labels: Readonly<Record<string, string>> | null | undefined): string;
/**
 * The hash of a definition, for its stored copy: SHA-256 of its normalized timing, payload, labels and settings.
 * @param {Omit<ScheduleCopy, 'hash' | 'offsetMs' | 'everyFromMs'>} copy
 * @returns {string} 64 hex characters.
 */
export declare function definitionHashOf({ cron, timeZone, everyMs, payloadJson, labelsJson, catchUp, overlap, jitterMs }: Omit<ScheduleCopy, 'hash' | 'offsetMs' | 'everyFromMs'>): string;
export type CheckedSchedule = {
    lane: string;
    key: string;
    timing: import('./schedule_timing.js').Timing;
    /**
     * As JSON gives it back.
     */
    payload: unknown;
    payloadJson: string;
    labels: Record<string, string>;
    catchUp: 'latest' | 'none';
    overlap: 'allow' | 'prevent';
    jitterMs: number | null;
};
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
 * Checks the options of `defineSchedule()`: an object (the caller rejects a bare lane).
 * @param {Record<string, unknown>} options
 * @returns {CheckedSchedule}
 */
export declare function checkSchedule(options: Record<string, unknown>): CheckedSchedule;
/**
 * A new entry of the scheduler for a checked schedule: each mount gets its own.
 * @param {CheckedSchedule} checked
 * @param {import('./types.js').LaneDefinition} definition
 * @returns {ScheduleEntry}
 */
export declare function scheduleEntryOf(checked: CheckedSchedule, definition: import('./types.js').LaneDefinition): ScheduleEntry;
