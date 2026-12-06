export type Executor = import('../types.js').Executor;
export type ScheduleRow = import('./fire_slots.js').ScheduleRow;
export type ClockSample = import('./fire_slots.js').ClockSample;
export type ScheduleCopy = import('../schedule.js').ScheduleCopy;
export type NewRow = {
    id: string;
    lane: string;
    key: string;
    copy: ScheduleCopy;
    nextMs: number | null;
    nextDueMs: number | null;
    /**
     * Scheduled times at or before it never fire.
     */
    createdAtMs: number;
};
export type CopyWrite = {
    id: string;
    copy: ScheduleCopy;
    nextMs: number | null;
    nextDueMs: number | null;
    /**
     * A registration: the row's latest handled time, as read
     * without a lock; the next time is written only while it holds (a fire that committed since wrote its own). Null:
     * always (the fire, under the row's lock).
     */
    ifUnchanged: {
        lastSlotMs: number | null;
    } | null;
};
export type RowStatements = {
    /**
     * No lock; the clock also when no row matches.
     */
    readRows: (executor: Executor, p: string, ids: string[], now: () => number) => Promise<{
        clock: ClockSample;
        rows: ScheduleRow[];
    }>;
    /**
     * An existing row (same id,
     * or same lane and key) stays.
     */
    insertRows: (executor: Executor, p: string, rows: NewRow[]) => Promise<void>;
    /**
     * Code-defined rows
     * only; the next time only while not paused.
     */
    writeCopies: (executor: Executor, p: string, writes: CopyWrite[]) => Promise<void>;
    /**
     * The missing rows, covered from now.
     */
    insertCoverage: (executor: Executor, p: string, scopes: {
        lane: string;
        scope: string;
    }[], nowMs: number) => Promise<void>;
};
/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {import('./fire_slots.js').ScheduleRow} ScheduleRow */
/** @typedef {import('./fire_slots.js').ClockSample} ClockSample */
/** @typedef {import('../schedule.js').ScheduleCopy} ScheduleCopy */
/**
 * A new row of a code-defined schedule.
 * @typedef {object} NewRow
 * @property {string} id
 * @property {string} lane
 * @property {string} key
 * @property {ScheduleCopy} copy
 * @property {number | null} nextMs
 * @property {number | null} nextDueMs
 * @property {number} createdAtMs Scheduled times at or before it never fire.
 */
/**
 * A definition copy to write to an existing code-defined row, with its next time (none while paused).
 * @typedef {object} CopyWrite
 * @property {string} id
 * @property {ScheduleCopy} copy
 * @property {number | null} nextMs
 * @property {number | null} nextDueMs
 * @property {{ lastSlotMs: number | null } | null} ifUnchanged A registration: the row's latest handled time, as read
 *     without a lock; the next time is written only while it holds (a fire that committed since wrote its own). Null:
 *     always (the fire, under the row's lock).
 */
/**
 * @typedef {object} RowStatements
 * @property {(executor: Executor, p: string, ids: string[], now: () => number)
 *     => Promise<{ clock: ClockSample, rows: ScheduleRow[] }>} readRows No lock; the clock also when no row matches.
 * @property {(executor: Executor, p: string, rows: NewRow[]) => Promise<void>} insertRows An existing row (same id,
 *     or same lane and key) stays.
 * @property {(executor: Executor, p: string, writes: CopyWrite[]) => Promise<void>} writeCopies Code-defined rows
 *     only; the next time only while not paused.
 * @property {(executor: Executor, p: string, scopes: { lane: string, scope: string }[], nowMs: number)
 *     => Promise<void>} insertCoverage The missing rows, covered from now.
 */
/**
 * @param {ScheduleCopy} copy
 * @returns {Record<string, unknown>} The columns of the definition copy, by name.
 */
export declare function copyColumns(copy: ScheduleCopy): Record<string, unknown>;
/**
 * Registers code-defined schedules, by chunks in id order: reads their rows and the database clock, inserts the
 * missing rows (created now: no earlier time fires), writes the copy of the rows whose definition differs (or that
 * have no next time), and inserts their missing coverage rows.
 * @param {{ executor: Executor, p: string, statements: RowStatements }} db
 * @param {import('../schedule.js').ScheduleEntry[]} entries
 * @param {() => number} now The clock of the process.
 * @returns {Promise<{ clock: ClockSample, rows: ScheduleRow[] }>} The rows as they are after it.
 */
export declare function runRegister({ executor, p, statements }: {
    executor: Executor;
    p: string;
    statements: RowStatements;
}, entries: import('../schedule.js').ScheduleEntry[], now: () => number): Promise<{
    clock: ClockSample;
    rows: ScheduleRow[];
}>;
