// The writes of `sqlane.schedules` on PostgreSQL: the steps are schedule_writes.js. PostgreSQL has no gap locks: the
// existing rows are locked first, with the database time, then the missing ones inserted (`ON CONFLICT DO NOTHING`:
// a concurrent insert of a key waits for its commit, then reads as existing). See docs/design.md › Schedules.
import { labelsOfJson, pausesOfJson } from './schedule_labels.js';
import { runScheduleWrite } from './schedule_writes.js';
import { epochMs as sqlEpochMs } from './schedule_sql.js';

const NOW_MS = 'floor(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint';
const epochMs = (/** @type {string} */ column) => sqlEpochMs('postgres', column);
/** The columns of a stored row, as storedOf reads them */
export const STORED_COLUMNS = `s.id, s.lane, s.key, s.defined_in, s.timing_cron, s.timing_time_zone,
    s.timing_every_ms, ${epochMs('s.every_from')} AS every_from_ms, s.payload::text AS payload_json, s.catch_up,
    s.overlap, s.jitter_ms, s.jitter_offset_ms, ${epochMs('s.next_scheduled_at')} AS next_ms,
    ${epochMs('s.fire_at')} AS fire_at_ms, s.paused_at IS NOT NULL AS paused, s.labels::text AS labels_json,
    s.pauses::text AS pauses_json`;
/** The values of a row, as jsonb_to_recordset reads rowRecord() */
const VALUES_RECORD = `id text, timing_cron text, timing_time_zone text, timing_every_ms bigint,
    every_from timestamptz, payload text, labels text, catch_up text, overlap text, jitter_ms bigint,
    jitter_offset_ms bigint, next_at timestamptz, fire_at timestamptz`;

/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {import('../schedule_changes.js').StoredSchedule} StoredSchedule */
/** @typedef {import('../schedule_changes.js').RowValues} RowValues */

/**
 * @param {unknown} value
 * @returns {number | null}
 */
const numberOrNull = value => (value === null || value === undefined ? null : Number(value));

/**
 * @param {number | null} ms
 * @returns {string | null}
 */
const isoOrNull = ms => (ms === null ? null : new Date(ms).toISOString());

/**
 * @param {Record<string, unknown>} row With STORED_COLUMNS.
 * @returns {StoredSchedule}
 */
export function storedOf(row) {
    return {
        id: String(row.id),
        lane: String(row.lane),
        key: String(row.key),
        definedIn: row.defined_in === 'database' ? 'database' : 'code',
        cron: row.timing_cron === null ? null : String(row.timing_cron),
        timeZone: row.timing_time_zone === null ? null : String(row.timing_time_zone),
        everyMs: numberOrNull(row.timing_every_ms),
        everyFromMs: numberOrNull(row.every_from_ms),
        payloadJson: row.payload_json === null ? null : String(row.payload_json),
        labels: labelsOfJson(row.labels_json),
        catchUp: row.catch_up === 'none' ? 'none' : 'latest',
        overlap: row.overlap === 'prevent' ? 'prevent' : 'allow',
        jitterMs: numberOrNull(row.jitter_ms),
        offsetMs: Number(row.jitter_offset_ms ?? 0),
        nextMs: numberOrNull(row.next_ms),
        fireAtMs: numberOrNull(row.fire_at_ms),
        paused: Boolean(row.paused) && row.paused !== 0 && row.paused !== '0',
        pauses: pausesOfJson(row.pauses_json),
    };
}

/**
 * @param {string} id
 * @param {RowValues} values
 * @returns {Record<string, unknown>}
 */
function rowRecord(id, values) {
    return {
        id,
        timing_cron: values.cron,
        timing_time_zone: values.timeZone,
        timing_every_ms: values.everyMs,
        every_from: isoOrNull(values.everyFromMs),
        payload: values.payloadJson,
        labels: values.labelsJson,
        catch_up: values.catchUp,
        overlap: values.overlap,
        jitter_ms: values.jitterMs,
        jitter_offset_ms: values.offsetMs,
        next_at: isoOrNull(values.nextMs),
        fire_at: isoOrNull(values.fireAtMs),
    };
}

/**
 * Locks the rows of the ids that exist, in id order, and reads the database time after the locks: also when none
 * exists.
 * @param {Executor} executor
 * @param {string} p
 * @param {string[]} ids
 * @returns {Promise<{ dbNowMs: number, rows: StoredSchedule[] }>}
 */
async function lockRead(executor, p, ids) {
    const rows = await executor.query(`
        WITH locked AS (
            SELECT ${STORED_COLUMNS} FROM ${p}schedules AS s
             WHERE s.id = ANY($1::text[]) ORDER BY s.id FOR UPDATE
        )
        SELECT locked.*, ${NOW_MS} AS db_now_ms FROM (SELECT 1) AS one LEFT JOIN locked ON true
    `, [ids]);

    return {
        dbNowMs: Number(rows[0].db_now_ms),
        rows: rows.filter(row => row.id !== null).map(storedOf),
    };
}

/** @type {import('./schedule_writes.js').WriteStatements} */
const STATEMENTS = {
    family: 'postgres',
    acquire: async (executor, p, call, valuesOf) => {
        const { dbNowMs, rows } = await lockRead(executor, p, call.items.map(item => item.id));
        const existing = new Map(rows.map(row => [row.id, row]));
        /** @type {Map<string, RowValues>} */
        const created = new Map();
        const missing = call.mode === 'update' ? [] : call.items.filter(item => !existing.has(item.id));

        if (!missing.length) {
            return { dbNowMs, existing, created };
        }

        const values = valuesOf(dbNowMs);
        const inserted = await executor.query(`
            INSERT INTO ${p}schedules (id, lane, key, defined_in, timing_cron, timing_time_zone, timing_every_ms,
                every_from, payload, labels, catch_up, overlap, jitter_ms, jitter_offset_ms, next_scheduled_at,
                fire_at, created_at, updated_at)
            SELECT i.id, $2, i.key, 'database', i.timing_cron, i.timing_time_zone, i.timing_every_ms, i.every_from,
                   i.payload::jsonb, i.labels::jsonb, i.catch_up, i.overlap, i.jitter_ms, i.jitter_offset_ms,
                   i.next_at, i.fire_at, $3::timestamptz, $3::timestamptz
              FROM jsonb_to_recordset($1::text::jsonb) AS i(${VALUES_RECORD}, key text)
             ORDER BY i.id
            ON CONFLICT DO NOTHING
            RETURNING id
        `, [
            JSON.stringify(missing.map(item => ({
                ...rowRecord(item.id, /** @type {RowValues} */ (values.get(item.id))),
                key: item.key,
            }))),
            missing[0].lane,
            new Date(dbNowMs).toISOString(),
        ]);

        for (const { id } of inserted) {
            created.set(String(id), /** @type {RowValues} */ (values.get(String(id))));
        }

        // Inserted meanwhile by a transaction that committed: its row, locked now
        const conflicted = missing.filter(item => !created.has(item.id)).map(item => item.id);

        if (conflicted.length) {
            for (const row of (await lockRead(executor, p, conflicted)).rows) {
                existing.set(row.id, row);
            }
        }

        return { dbNowMs, existing, created };
    },
    writeRows: async (executor, p, changes) => {
        await executor.query(`
            UPDATE ${p}schedules AS s
               SET timing_cron = i.timing_cron, timing_time_zone = i.timing_time_zone,
                   timing_every_ms = i.timing_every_ms, every_from = i.every_from, payload = i.payload::jsonb,
                   labels = i.labels::jsonb, catch_up = i.catch_up, overlap = i.overlap, jitter_ms = i.jitter_ms,
                   jitter_offset_ms = i.jitter_offset_ms, next_scheduled_at = i.next_at, fire_at = i.fire_at,
                   updated_at = clock_timestamp()
              FROM jsonb_to_recordset($1::text::jsonb) AS i(${VALUES_RECORD})
             WHERE s.id = i.id
        `, [JSON.stringify(changes.map(({ id, values }) => rowRecord(id, values)))]);
    },
    notify: async (executor, channel, message) => {
        await executor.query('SELECT pg_notify($1, $2)', [channel, message]);
    },
};

/**
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {import('./schedule_writes.js').WriteCall} call
 * @returns {ReturnType<typeof runScheduleWrite>}
 */
export function writeSchedules(executor, p, call) {
    return runScheduleWrite(executor, p, STATEMENTS, call);
}
