// The SQL of `schedules.pause`, `resume`, `remove`, `moveToLane` and `runNow`, for both families. A write finds its
// rows by plain reads (by primary key, by the `(lane, key)` index, or by the label index), then locks them by primary
// key in id order and reads them as they are: under a caller's REPEATABLE READ on MySQL and MariaDB, no locking read
// covers a key range or a missing key (no gap lock: a concurrent create of another schedule never waits). The steps
// are schedules_bulk.js. See docs/design.md › Schedules.
import { labelsOfJson, pausesOfJson } from './schedule_labels.js';

/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {'mysql' | 'postgres'} Family */
/** @typedef {{ executor: Executor, family: Family, p: string }} Db */

/** Rows per locking read, delete or update */
const CHUNK = 1000;
const MYSQL_EPOCH = '\'1970-01-01\'';

/**
 * @param {Family} family
 * @param {string} column
 * @returns {string} Its milliseconds since the epoch.
 */
function epochMs(family, column) {
    return family === 'postgres'
        ? `floor(EXTRACT(EPOCH FROM ${column}) * 1000)::bigint`
        : `TIMESTAMPDIFF(MICROSECOND, ${MYSQL_EPOCH}, ${column}) DIV 1000`;
}

/**
 * @param {Family} family
 * @returns {string} The database time, in milliseconds.
 */
function nowMs(family) {
    return family === 'postgres'
        ? epochMs(family, 'date_trunc(\'milliseconds\', clock_timestamp())')
        : epochMs(family, 'UTC_TIMESTAMP(3)');
}

/**
 * @template T
 * @param {readonly T[]} items
 * @returns {T[][]}
 */
function chunksOf(items) {
    /** @type {T[][]} */
    const chunks = [];

    for (let start = 0; start < items.length; start += CHUNK) {
        chunks.push(items.slice(start, start + CHUNK));
    }

    return chunks;
}

/**
 * @param {number} count
 * @returns {string}
 */
const marks = count => Array.from({ length: count }, () => '?').join(', ');

/**
 * @param {unknown} ms
 * @returns {number | null}
 */
const msOrNull = ms => (ms === null || ms === undefined ? null : Number(ms));

/**
 * @param {Family} family
 * @param {number | null} ms
 * @returns {string | null} As timestamptz or DATETIME(3) (UTC) reads it.
 */
function timeOf(family, ms) {
    if (ms === null) {
        return null;
    }

    const iso = new Date(ms).toISOString();

    return family === 'postgres' ? iso : iso.replace('T', ' ').replace('Z', '');
}

/**
 * A schedule's row, locked.
 * @typedef {object} LockedSchedule
 * @property {string} id
 * @property {string} lane
 * @property {string} key
 * @property {'code' | 'database'} definedIn
 * @property {Record<string, string>} labels
 * @property {import('./schedule_labels.js').StoredPause[]} pauses Oldest first.
 * @property {number | null} pausedAtMs
 * @property {string | null} cron
 * @property {string | null} timeZone
 * @property {number | null} everyMs
 * @property {number | null} everyFromMs
 * @property {number} offsetMs
 */

/**
 * The ids of these that exist: a plain read by primary key, no lock.
 * @param {Db} db
 * @param {readonly string[]} ids
 * @returns {Promise<string[]>}
 */
export async function readNamed({ executor, family, p }, ids) {
    /** @type {string[]} */
    const found = [];

    for (const chunk of chunksOf(ids)) {
        // oxlint-disable-next-line no-await-in-loop -- chunk after chunk
        const rows = await (family === 'postgres'
            ? executor.query(`SELECT s.id FROM ${p}schedules s WHERE s.id = ANY($1::text[])`, [chunk])
            : executor.query(`
                SELECT s.id FROM ${p}schedules s FORCE INDEX (PRIMARY) WHERE s.id IN (${marks(chunk.length)})
            `, chunk));

        found.push(...rows.map(row => String(row.id)));
    }

    return found;
}

/**
 * @param {Pick<Db, 'executor' | 'family'>} db
 * @returns {Promise<number>} The database time.
 */
export async function readDbNow({ executor, family }) {
    const [row] = await executor.query(`SELECT ${nowMs(family)} AS db_now_ms`, []);

    return Number(row.db_now_ms);
}

/**
 * What `matching` selects.
 * @typedef {object} Scope
 * @property {string | null} lane
 * @property {Readonly<Record<string, string>> | null} labels Non-empty, or null.
 * @property {'code' | 'database' | null} definedIn
 */

/**
 * A page of the schedules of a scope, by lane and key: a plain read, no lock. With labels, from the label index
 * `(name, value, lane, key)` (one label's rows; the others by primary key); else the `(lane, key)` index.
 * @param {Db} db
 * @param {Scope} scope
 * @param {{ after: { lane: string, key: string } | null, limit: number }} page
 * @returns {Promise<{ id: string, lane: string, key: string }[]>}
 */
export async function readScope({ executor, family, p }, scope, { after, limit }) {
    /** @type {unknown[]} */
    const params = [];
    const param = (/** @type {unknown} */ value) => {
        params.push(value);

        return family === 'postgres' ? `$${params.length}` : '?';
    };
    const key = family === 'postgres' ? 'key' : '`key`';
    const mysql = family === 'mysql';
    /** @type {string[]} */
    const conditions = [];
    let from;
    let laneColumn;
    let keyColumn;

    if (scope.labels) {
        const [first, ...rest] = Object.keys(scope.labels).toSorted();

        laneColumn = 'l0.lane';
        keyColumn = 'l0.schedule_key';
        from = `${p}schedule_labels l0${mysql ? ` FORCE INDEX (${p}schedule_labels_value)` : ''}`;
        conditions.push(`l0.name = ${param(first)}`, `l0.value = ${param(scope.labels[first])}`);

        for (const [index, name] of rest.entries()) {
            const alias = `l${index + 1}`;

            from += ` JOIN ${p}schedule_labels ${alias}${mysql ? ' FORCE INDEX (PRIMARY)' : ''}
                ON ${alias}.lane = l0.lane AND ${alias}.schedule_key = l0.schedule_key
               AND ${alias}.name = ${param(name)} AND ${alias}.value = ${param(scope.labels[name])}`;
        }

        from += ` JOIN ${p}schedules s${mysql ? ` FORCE INDEX (${p}schedules_lane_key)` : ''}
            ON s.lane = l0.lane AND s.${key} = l0.schedule_key`;
    } else {
        laneColumn = 's.lane';
        keyColumn = `s.${key}`;
        from = `${p}schedules s${mysql ? ` FORCE INDEX (${p}schedules_lane_key)` : ''}`;
    }

    if (scope.lane !== null) {
        conditions.push(`${laneColumn} = ${param(scope.lane)}`);
    }

    if (scope.definedIn !== null) {
        conditions.push(`s.defined_in = ${param(scope.definedIn)}`);
    }

    if (after) {
        // PostgreSQL: a row comparison, an index bound (an OR is a filter there); MySQL and MariaDB: an OR, a range
        if (scope.lane !== null) {
            conditions.push(`${keyColumn} > ${param(after.key)}`);
        } else if (family === 'postgres') {
            // `lane >=`: the estimate of the rows (the planner reads the row comparison by its first column alone)
            conditions.push(`${laneColumn} >= ${param(after.lane)} AND (${laneColumn}, ${keyColumn}) > (${
                param(after.lane)}, ${param(after.key)})`);
        } else {
            conditions.push(`(${laneColumn} > ${param(after.lane)} OR (${laneColumn} = ${param(after.lane)} AND ${
                keyColumn} > ${param(after.key)}))`);
        }
    }

    const rows = await executor.query(`
        SELECT s.id, s.lane, s.${key} AS schedule_key
          FROM ${from}
         WHERE ${conditions.join(' AND ')}
         ORDER BY ${laneColumn}, ${keyColumn}
         LIMIT ${param(limit)}
    `, params);

    return rows.map(row => ({ id: String(row.id), lane: String(row.lane), key: String(row.schedule_key) }));
}

/**
 * Locks the rows of these ids that exist, by primary key in id order, and reads them as they are.
 * @param {Db} db `executor`: in a transaction.
 * @param {readonly string[]} ids Sorted, each found by a plain read.
 * @returns {Promise<LockedSchedule[]>} In id order.
 */
export async function lockSchedules({ executor, family, p }, ids) {
    const json = family === 'postgres'
        ? (/** @type {string} */ column) => `${column}::text`
        : (/** @type {string} */ column) => `CAST(${column} AS CHAR)`;
    const columns = `s.id, s.lane, s.${family === 'postgres' ? 'key' : '`key`'} AS schedule_key, s.defined_in,
        ${json('s.labels')} AS labels_json, ${json('s.pauses')} AS pauses_json,
        ${epochMs(family, 's.paused_at')} AS paused_at_ms, s.timing_cron, s.timing_time_zone, s.timing_every_ms,
        ${epochMs(family, 's.every_from')} AS every_from_ms, s.jitter_offset_ms`;
    /** @type {LockedSchedule[]} */
    const locked = [];

    for (const chunk of chunksOf(ids)) {
        // oxlint-disable-next-line no-await-in-loop -- in id order
        const rows = await (family === 'postgres'
            ? executor.query(`
                SELECT ${columns} FROM ${p}schedules s WHERE s.id = ANY($1::text[]) ORDER BY s.id FOR UPDATE
            `, [chunk])
            : executor.query(`
                SELECT ${columns} FROM ${p}schedules s FORCE INDEX (PRIMARY)
                 WHERE s.id IN (${marks(chunk.length)}) ORDER BY s.id FOR UPDATE
            `, chunk));

        for (const row of rows) {
            const pausedAtMs = msOrNull(row.paused_at_ms);
            const pauses = pausesOfJson(row.pauses_json);

            locked.push({
                id: String(row.id),
                lane: String(row.lane),
                key: String(row.schedule_key),
                definedIn: row.defined_in === 'database' ? 'database' : 'code',
                labels: labelsOfJson(row.labels_json),
                // A row paused before its reasons were stored: one reason
                pauses: pausedAtMs !== null && !pauses.length
                    ? [{ reason: 'paused_globally', pausedAt: pausedAtMs }]
                    : pauses,
                pausedAtMs,
                cron: row.timing_cron === null ? null : String(row.timing_cron),
                timeZone: row.timing_time_zone === null ? null : String(row.timing_time_zone),
                everyMs: msOrNull(row.timing_every_ms),
                everyFromMs: msOrNull(row.every_from_ms),
                offsetMs: Number(row.jitter_offset_ms ?? 0),
            });
        }
    }

    return locked;
}

/**
 * The new pause state of a locked row.
 * @typedef {object} PauseWrite
 * @property {string} id
 * @property {import('./schedule_labels.js').StoredPause[]} pauses Empty: not paused.
 * @property {number | null} resumedAtMs Set at the resume of the last reason; null: kept.
 * @property {number | null} nextMs
 * @property {number | null} fireAtMs
 */

/**
 * Writes the pause state of locked rows: the reasons, `paused_at` (the oldest reason's time), the resume time, the
 * next time and the due time.
 * @param {Db} db `executor`: in the transaction of the lock.
 * @param {readonly PauseWrite[]} writes
 * @returns {Promise<void>}
 */
export async function writePauses({ executor, family, p }, writes) {
    const valuesOf = (/** @type {PauseWrite} */ write) => ({
        id: write.id,
        pauses: write.pauses.length ? JSON.stringify(write.pauses) : null,
        paused_at: timeOf(family, write.pauses.length ? write.pauses[0].pausedAt : null),
        resumed_at: timeOf(family, write.resumedAtMs),
        next_at: timeOf(family, write.nextMs),
        fire_at: timeOf(family, write.fireAtMs),
    });

    for (const chunk of chunksOf(writes)) {
        if (family === 'postgres') {
            // oxlint-disable-next-line no-await-in-loop -- in id order
            await executor.query(`
                UPDATE ${p}schedules AS s
                   SET pauses = w.pauses::jsonb, paused_at = w.paused_at,
                       resumed_at = COALESCE(w.resumed_at, s.resumed_at), next_scheduled_at = w.next_at,
                       fire_at = w.fire_at, updated_at = clock_timestamp()
                  FROM jsonb_to_recordset($1::text::jsonb) AS w(id text, pauses text, paused_at timestamptz,
                       resumed_at timestamptz, next_at timestamptz, fire_at timestamptz)
                 WHERE s.id = w.id
            `, [JSON.stringify(chunk.map(valuesOf))]);
            continue;
        }

        const rows = chunk.map(valuesOf);
        const names = /** @type {const} */ (['pauses', 'paused_at', 'next_at', 'fire_at']);
        const columnOf = { pauses: 'pauses', paused_at: 'paused_at', next_at: 'next_scheduled_at', fire_at: 'fire_at' };
        const cases = rows.map(() => 'WHEN ? THEN ?').join(' ');
        const sets = names.map(name => `${columnOf[name]} = CASE id ${cases} END`);

        // oxlint-disable-next-line no-await-in-loop -- in id order
        await executor.query(`
            UPDATE ${p}schedules FORCE INDEX (PRIMARY)
               SET ${sets.join(', ')}, resumed_at = COALESCE(CASE id ${cases} END, resumed_at),
                   updated_at = UTC_TIMESTAMP(3)
             WHERE id IN (${marks(rows.length)})
        `, [
            ...names.flatMap(name => rows.flatMap(row => [row.id, row[name]])),
            ...rows.flatMap(row => [row.id, row.resumed_at]),
            ...rows.map(row => row.id),
        ]);
    }
}

/**
 * Deletes locked rows.
 * @param {Db} db
 * @param {readonly string[]} ids Sorted.
 * @returns {Promise<void>}
 */
export async function deleteSchedules({ executor, family, p }, ids) {
    for (const chunk of chunksOf(ids)) {
        // oxlint-disable-next-line no-await-in-loop -- in id order
        await (family === 'postgres'
            ? executor.query(`DELETE FROM ${p}schedules WHERE id = ANY($1::text[])`, [chunk])
            : executor.query(`DELETE FROM ${p}schedules WHERE id IN (${marks(chunk.length)})`, chunk));
    }
}

/**
 * The ids of the unfinished jobs of these schedules, read after their rows are locked: a job that a fire added while
 * the remove waited for its row is among them. PostgreSQL: a plain read (each statement sees the latest commits).
 * MySQL and MariaDB: a locking read in share mode, as a plain read under the caller's REPEATABLE READ sees its
 * snapshot, from before that fire. Its next-key locks cover only these schedules' rows, whose fires wait for the
 * schedule locks anyway. The jobs are locked next, by primary key.
 * @param {Db} db
 * @param {readonly { lane: string, key: string }[]} schedules
 * @returns {Promise<string[]>}
 */
export async function readUnfinishedJobs({ executor, family, p }, schedules) {
    /** @type {string[]} */
    const ids = [];

    for (const chunk of chunksOf(schedules)) {
        // oxlint-disable-next-line no-await-in-loop -- chunk after chunk
        const rows = await (family === 'postgres'
            ? executor.query(`
                SELECT u.job_id FROM ${p}schedule_unfinished_jobs u
                 WHERE (u.lane, u.schedule_key) IN (SELECT * FROM unnest($1::text[], $2::text[]))
            `, [chunk.map(row => row.lane), chunk.map(row => row.key)])
            : executor.query(`
                SELECT u.job_id FROM ${p}schedule_unfinished_jobs u FORCE INDEX (PRIMARY)
                 WHERE (u.lane, u.schedule_key) IN (${chunk.map(() => '(?, ?)').join(', ')})
                 LOCK IN SHARE MODE
            `, chunk.flatMap(row => [row.lane, row.key])));

        ids.push(...rows.map(row => String(row.job_id)));
    }

    return ids;
}

/**
 * The keys among these that a lane has: a plain read of the `(lane, key)` index.
 * @param {Db} db
 * @param {string} lane
 * @param {readonly string[]} keys
 * @returns {Promise<Set<string>>}
 */
export async function readKeysOfLane({ executor, family, p }, lane, keys) {
    if (!keys.length) {
        return new Set();
    }

    const rows = family === 'postgres'
        ? await executor.query(`
            SELECT key AS schedule_key FROM ${p}schedules WHERE lane = $1 AND key = ANY($2::text[])
        `, [lane, keys])
        : await executor.query(`
            SELECT \`key\` AS schedule_key FROM ${p}schedules FORCE INDEX (${p}schedules_lane_key)
             WHERE lane = ? AND \`key\` IN (${marks(keys.length)})
        `, [lane, ...keys]);

    return new Set(rows.map(row => String(row.schedule_key)));
}

/**
 * Moves locked rows to another lane: their id and lane; every other column stays.
 * @param {Db} db
 * @param {readonly string[]} ids Sorted.
 * @param {string} to
 * @returns {Promise<void>}
 */
export async function moveSchedules({ executor, family, p }, ids, to) {
    if (!ids.length) {
        return;
    }

    await (family === 'postgres'
        ? executor.query(`
            UPDATE ${p}schedules SET id = $2 || ':' || key, lane = $2, updated_at = clock_timestamp()
             WHERE id = ANY($1::text[])
        `, [ids, to])
        : executor.query(`
            UPDATE ${p}schedules FORCE INDEX (PRIMARY)
               SET id = CONCAT(CAST(? AS CHAR(128) CHARACTER SET ascii) COLLATE ascii_bin, ':', \`key\`), lane = ?,
                   updated_at = UTC_TIMESTAMP(3)
             WHERE id IN (${marks(ids.length)})
        `, [to, to, ...ids]));
}

/**
 * The stored payload of a schedule, its row locked in share mode (a write of the payload waits for the commit), and
 * the database time. MySQL and MariaDB: a plain read first, so that a missing key takes no lock.
 * @param {Db} db `executor`: in a transaction.
 * @param {string} id
 * @returns {Promise<{ dbNowMs: number, found: boolean, payloadJson: string | null }>}
 */
export async function readForRun({ executor, family, p }, id) {
    if (family === 'postgres') {
        const rows = await executor.query(`
            SELECT ${nowMs(family)} AS db_now_ms, s.id, s.payload::text AS payload_json
              FROM (SELECT 1) AS one
              LEFT JOIN LATERAL (SELECT id, payload FROM ${p}schedules WHERE id = $1 FOR SHARE) AS s ON TRUE
        `, [id]);

        return {
            dbNowMs: Number(rows[0].db_now_ms),
            found: rows[0].id !== null,
            payloadJson: rows[0].payload_json === null ? null : String(rows[0].payload_json),
        };
    }

    const found = await readNamed({ executor, family, p }, [id]);

    if (!found.length) {
        return { dbNowMs: 0, found: false, payloadJson: null };
    }

    const rows = await executor.query(`
        SELECT ${nowMs(family)} AS db_now_ms, CAST(payload AS CHAR) AS payload_json
          FROM ${p}schedules FORCE INDEX (PRIMARY) WHERE id = ?
          LOCK IN SHARE MODE
    `, [id]);

    return {
        dbNowMs: rows.length ? Number(rows[0].db_now_ms) : 0,
        found: rows.length > 0,
        payloadJson: rows.length && rows[0].payload_json !== null ? String(rows[0].payload_json) : null,
    };
}

/**
 * PostgreSQL: the runners of these lanes read their schedules again, at the commit.
 * @param {Executor} executor
 * @param {string} channel
 * @param {readonly string[]} lanes
 * @returns {Promise<void>}
 */
export async function notifyScheduleLanes(executor, channel, lanes) {
    if (lanes.length) {
        await executor.query('SELECT pg_notify($1, \'s:\' || l) FROM unnest($2::text[]) AS l', [channel, lanes]);
    }
}
