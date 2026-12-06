// The writes of `sqlane.schedules` on MySQL and MariaDB: the steps are schedule_writes.js. Under the caller's
// REPEATABLE READ, a locking read of a missing key takes a gap lock (two such writers deadlock at their inserts): no
// write here reads a missing key with a lock. Create and upsert insert every row with a no-op
// `ON DUPLICATE KEY UPDATE`: it locks the existing rows (an exclusive record lock, no gap) and writes nothing to them,
// and the inserted rows carry the call's token. A locking read of the rows, which all exist now, then reads them as
// they are (not the caller's snapshot) and tells the inserted ones by the token. Update locks only the rows that a
// plain read found. No savepoint (a driver may refuse `SAVEPOINT`, such as a prepared statement of Prisma): a refusal
// is decided before any change is written, and the rows that the call inserted are deleted by their token. The SQL is
// the same on both: no `VALUES()` or row alias. See docs/design.md › Schedules.
import { createMonotonicUlid } from '../ulid.js';
import { storedOf } from './postgres_schedule_writes.js';
import { runScheduleWrite } from './schedule_writes.js';

const EPOCH = '\'1970-01-01\'';
const NOW_MS = `TIMESTAMPDIFF(MICROSECOND, ${EPOCH}, UTC_TIMESTAMP(3)) DIV 1000`;
/**
 * @param {string} column
 * @returns {string}
 */
const epochMs = column => `TIMESTAMPDIFF(MICROSECOND, ${EPOCH}, ${column}) DIV 1000`;
/** The columns of a stored row, as storedOf reads them */
const STORED_COLUMNS = `s.id, s.lane, s.\`key\`, s.defined_in, s.timing_cron, s.timing_time_zone, s.timing_every_ms,
    ${epochMs('s.every_from')} AS every_from_ms, CAST(s.payload AS CHAR) AS payload_json, s.catch_up, s.overlap,
    s.jitter_ms, s.jitter_offset_ms, ${epochMs('s.next_scheduled_at')} AS next_ms, ${epochMs('s.fire_at')} AS fire_at_ms,
    s.paused_at IS NOT NULL AS paused, CAST(s.labels AS CHAR) AS labels_json, CAST(s.pauses AS CHAR) AS pauses_json,
    s.write_token`;
/** @type {[string, (values: import('../schedule_changes.js').RowValues) => unknown][]} The definition columns that a
 * change writes, with the value of each */
const VALUE_COLUMNS = [
    ['timing_cron', values => values.cron],
    ['timing_time_zone', values => values.timeZone],
    ['timing_every_ms', values => values.everyMs],
    ['every_from', values => toUtcDatetime(values.everyFromMs)],
    ['payload', values => values.payloadJson],
    ['labels', values => values.labelsJson],
    ['catch_up', values => values.catchUp],
    ['overlap', values => values.overlap],
    ['jitter_ms', values => values.jitterMs],
    ['jitter_offset_ms', values => values.offsetMs],
    ['next_scheduled_at', values => toUtcDatetime(values.nextMs)],
    ['fire_at', values => toUtcDatetime(values.fireAtMs)],
];
const token = createMonotonicUlid();

/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {import('../schedule_changes.js').StoredSchedule} StoredSchedule */
/** @typedef {import('../schedule_changes.js').RowValues} RowValues */

/**
 * @param {number | null} ms
 * @returns {string | null} The UTC time, as DATETIME(3) reads it.
 */
function toUtcDatetime(ms) {
    return ms === null ? null : new Date(ms).toISOString().replace('T', ' ').replace('Z', '');
}

/**
 * @param {readonly unknown[]} values
 * @returns {string}
 */
const placeholders = values => values.map(() => '?').join(', ');

/**
 * The rows of the ids, locked: a current read (the rows as they are, not the caller's snapshot), of rows that exist.
 * @param {Executor} executor
 * @param {string} p
 * @param {string[]} ids
 * @returns {Promise<(StoredSchedule & { token: string | null })[]>}
 */
async function lockRows(executor, p, ids) {
    const rows = await executor.query(`
        SELECT ${STORED_COLUMNS} FROM ${p}schedules s FORCE INDEX (PRIMARY) WHERE s.id IN (${placeholders(ids)})
         ORDER BY s.id FOR UPDATE
    `, ids);

    return rows.map(row => Object.assign(storedOf(row), {
        token: row.write_token === null ? null : String(row.write_token),
    }));
}

/**
 * @param {string} inserted The token of the rows that the call inserts.
 * @param {{ writing: boolean }} state
 * @returns {import('./schedule_writes.js').WriteStatements}
 */
function statementsOf(inserted, state) {
    return {
        family: 'mysql',
        writing: () => {
            state.writing = true;
        },
        acquire: async (executor, p, call, valuesOf) => {
            const ids = call.items.map(item => item.id);
            /** @type {Map<string, StoredSchedule>} */
            const existing = new Map();
            /** @type {Map<string, RowValues>} */
            const created = new Map();

            if (call.mode === 'update') {
                // A plain read: the ids that exist, without a lock on the missing ones
                const rows = await executor.query(`
                    SELECT ${NOW_MS} AS db_now_ms, s.id
                      FROM (SELECT 1 AS one) AS one
                      LEFT JOIN ${p}schedules s FORCE INDEX (PRIMARY) ON s.id IN (${placeholders(ids)})
                     ORDER BY s.id
                `, ids);
                const dbNowMs = Number(rows[0].db_now_ms);
                const present = rows.filter(row => row.id !== null).map(row => String(row.id));

                // A row deleted since the plain read is not read: missing
                for (const row of present.length ? await lockRows(executor, p, present) : []) {
                    existing.set(row.id, row);
                }

                return { dbNowMs, existing, created };
            }

            const [{ db_now_ms: nowMs }] = await executor.query(`SELECT ${NOW_MS} AS db_now_ms`, []);
            const dbNowMs = Number(nowMs);
            const values = valuesOf(dbNowMs);
            const now = toUtcDatetime(dbNowMs);

            // In id order: two calls with common keys wait for each other, never deadlock. The existing rows are
            // locked, not written
            await executor.query(`
                INSERT INTO ${p}schedules (id, lane, \`key\`, defined_in,
                    ${VALUE_COLUMNS.map(([name]) => name).join(', ')}, created_at, updated_at, write_token)
                VALUES ${call.items.map(() => `(?, ?, ?, 'database', ${placeholders(VALUE_COLUMNS)}, ?, ?, ?)`)
                    .join(', ')}
                ON DUPLICATE KEY UPDATE write_token = write_token
            `, call.items.flatMap((item) => {
                const itemValues = /** @type {RowValues} */ (values.get(item.id));

                return [item.id, item.lane, item.key, ...VALUE_COLUMNS.map(([, value]) => value(itemValues)), now, now,
                    inserted];
            }));

            for (const row of await lockRows(executor, p, ids)) {
                if (row.token === inserted) {
                    created.set(row.id, /** @type {RowValues} */ (values.get(row.id)));
                } else {
                    existing.set(row.id, row);
                }
            }

            return { dbNowMs, existing, created };
        },
        writeRows: async (executor, p, changes) => {
            const ids = changes.map(({ id }) => id);
            const sets = VALUE_COLUMNS.map(([name]) => `${name} = CASE id ${changes.map(() => 'WHEN ? THEN ?').join(' ')
            } END`);

            await executor.query(`
                UPDATE ${p}schedules FORCE INDEX (PRIMARY)
                   SET ${sets.join(', ')}, updated_at = UTC_TIMESTAMP(3)
                 WHERE id IN (${placeholders(ids)})
            `, [
                ...VALUE_COLUMNS.flatMap(([, value]) => changes.flatMap(({ id, values }) => [id, value(values)])),
                ...ids,
            ]);
        },
    };
}

/**
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {import('./schedule_writes.js').WriteCall} call
 * @returns {ReturnType<typeof runScheduleWrite>}
 */
export async function writeSchedules(executor, p, call) {
    const inserted = token();
    const state = { writing: false };

    try {
        return await runScheduleWrite(executor, p, statementsOf(inserted, state), call);
    } catch (error) {
        // A refusal, or a failure after the insert: the rows that the call inserted go, with their label rows if a
        // change was written. Changes are written last. After a deadlock, the transaction is rolled back already:
        // this deletes nothing
        if (call.mode !== 'update') {
            const ids = call.items.map(item => item.id);

            try {
                if (state.writing) {
                    await executor.query(`
                        DELETE l FROM ${p}schedule_labels l
                          JOIN ${p}schedules s FORCE INDEX (PRIMARY) ON l.lane = s.lane AND l.schedule_key = s.\`key\`
                         WHERE s.id IN (${placeholders(ids)}) AND s.write_token = ?
                    `, [...ids, inserted]);
                }

                await executor.query(`
                    DELETE FROM ${p}schedules WHERE id IN (${placeholders(ids)}) AND write_token = ?
                `, [...ids, inserted]);
            } catch {
                // The error of the call is the one to report
            }
        }

        throw error;
    }
}
