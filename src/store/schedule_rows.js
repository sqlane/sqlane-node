// The rows of code-defined schedules: their registration when a runner starts or mounts them, the same steps on
// every dialect. The SQL is in <dialect>_schedules.js. See docs/design.md › Schedules.
import { nextAndDue } from '../schedule_decision.js';
import { floorOf } from './fire_slots.js';
import { hasLabels } from './schedule_labels.js';

/** Rows per statement of the registration */
const CHUNK_SIZE = 500;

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
 * @property {(executor: Executor, p: string, rows: { id: string }[]) => Promise<void>}
 *     rebuildLabels The label rows of these schedules, from their rows: in the transaction that wrote them.
 */

/**
 * @param {unknown} value
 * @returns {number | null}
 */
const numberOrNull = value => (value === null || value === undefined ? null : Number(value));

/**
 * @param {Record<string, unknown>} row The definition columns of a row (`<dialect>_schedules.js`), `payload` as
 *     `payload_json` text.
 * @returns {import('./fire_slots.js').DefinitionColumns}
 */
export function definitionOf(row) {
    return {
        cron: row.timing_cron === null ? null : String(row.timing_cron),
        timeZone: row.timing_time_zone === null ? null : String(row.timing_time_zone),
        everyMs: numberOrNull(row.timing_every_ms),
        everyFromMs: numberOrNull(row.every_from_ms),
        payloadJson: row.payload_json === null || row.payload_json === undefined ? null : String(row.payload_json),
        catchUp: row.catch_up === 'none' ? 'none' : 'latest',
        overlap: row.overlap === 'prevent' ? 'prevent' : 'allow',
        jitterMs: numberOrNull(row.jitter_ms),
        offsetMs: Number(row.jitter_offset_ms ?? 0),
    };
}

/**
 * @param {ScheduleCopy} copy
 * @returns {Record<string, unknown>} The columns of the definition copy, by name.
 */
export function copyColumns(copy) {
    return {
        timing_cron: copy.cron,
        timing_time_zone: copy.timeZone,
        timing_every_ms: copy.everyMs,
        every_from: copy.everyFromMs === null ? null : new Date(copy.everyFromMs).toISOString(),
        payload: copy.payloadJson,
        labels: copy.labelsJson,
        catch_up: copy.catchUp,
        overlap: copy.overlap,
        jitter_ms: copy.jitterMs,
        jitter_offset_ms: copy.offsetMs,
        definition_hash: copy.hash,
    };
}

/**
 * Registers code-defined schedules, by chunks in id order: reads their rows and the database clock, inserts the
 * missing rows (created now: no earlier time fires), writes the copy of the rows whose definition differs (or that
 * have no next time), and inserts their missing coverage rows. A chunk whose writes change labels writes in one
 * transaction: the label rows with their schedule's row.
 * @param {{ executor: Executor, p: string, statements: RowStatements,
 *     inTransaction: <T>(func: (executor: Executor) => Promise<T>) => Promise<T> }} db `executor`: the queue's pool.
 * @param {import('../schedule.js').ScheduleEntry[]} entries
 * @param {() => number} now The clock of the process.
 * @returns {Promise<{ clock: ClockSample, rows: ScheduleRow[] }>} The rows as they are after it.
 */
export async function runRegister({ executor, p, statements, inTransaction }, entries, now) {
    const sorted = entries.toSorted((a, b) => (a.id < b.id ? -1 : 1));
    /** @type {ScheduleRow[]} */
    const rows = [];
    /** @type {ClockSample | null} */
    let clock = null;

    for (let start = 0; start < sorted.length; start += CHUNK_SIZE) {
        const chunk = sorted.slice(start, start + CHUNK_SIZE);
        // oxlint-disable-next-line no-await-in-loop -- one chunk after the other, in id order
        const read = await statements.readRows(executor, p, chunk.map(({ id }) => id), now);
        const dbNowMs = read.clock.dbNowMs;
        const rowsById = new Map(read.rows.map(row => [row.id, row]));
        /** @type {NewRow[]} */
        const missing = [];
        /** @type {CopyWrite[]} */
        const copies = [];
        /** @type {{ id: string }[]} The rows whose label rows the chunk rebuilds */
        const labeled = [];

        for (const entry of chunk) {
            const row = rowsById.get(entry.id);

            if (!row) {
                const next = nextAndDue(entry.timing, entry.offsetMs, dbNowMs);

                missing.push({
                    id: entry.id,
                    lane: entry.lane,
                    key: entry.key,
                    copy: entry.copy,
                    ...next,
                    createdAtMs: dbNowMs,
                });
                rows.push({
                    id: entry.id,
                    lane: entry.lane,
                    key: entry.key,
                    definedIn: 'code',
                    lastSlotMs: null,
                    createdAtMs: dbNowMs,
                    lastJobId: null,
                    pausedAtMs: null,
                    resumedAtMs: null,
                    labelsJson: entry.copy.labelsJson,
                    definitionHash: entry.copy.hash,
                    nextMs: next.nextMs,
                });
                continue;
            }

            rows.push(row);

            if (row.definedIn === 'code'
                && (row.definitionHash !== entry.copy.hash || (row.nextMs === null && row.pausedAtMs === null))) {
                copies.push({
                    id: entry.id,
                    copy: entry.copy,
                    ...nextAndDue(entry.timing, entry.offsetMs, floorOf(row)),
                    ifUnchanged: { lastSlotMs: row.lastSlotMs },
                });

                if (hasLabels(row.labelsJson) || hasLabels(entry.copy.labelsJson)) {
                    labeled.push({ id: entry.id });
                }
            }
        }

        for (const row of missing) {
            if (hasLabels(row.copy.labelsJson)) {
                labeled.push({ id: row.id });
            }
        }

        /**
         * @param {Executor} on
         * @returns {Promise<void>}
         */
        const write = async (on) => {
            if (missing.length) {
                await statements.insertRows(on, p, missing);
            }

            if (copies.length) {
                await statements.writeCopies(on, p, copies);
            }

            if (labeled.length) {
                await statements.rebuildLabels(on, p, labeled);
            }
        };

        // oxlint-disable-next-line no-await-in-loop -- one chunk after the other
        await (labeled.length ? inTransaction(write) : write(executor));

        // oxlint-disable-next-line no-await-in-loop -- one chunk after the other
        await statements.insertCoverage(executor, p, chunk.map(({ lane, key }) => ({ lane, scope: key })), dbNowMs);
        clock = read.clock;
    }

    return { clock: /** @type {ClockSample} */ (clock), rows };
}
