// The ends of the jobs of scheduled times: the failures in a row of their schedule, and the end of its last job (its
// status and error, kept after the job's row is deleted). A run-now job and a job without a schedule have no end here.
// The completion and the failure lock the schedule's row `SKIP LOCKED` and write it; a row that another transaction
// holds (a fire, an app's write) gets the end in `<p>schedule_job_ends` instead, which a sweep folds into the row
// under its lock, in the order of the ends. Nothing here waits on a schedule's row. See docs/design.md › Schedules.
import { parseScheduleJobId } from '../schedule_ids.js';
import { msOrNull, timeOf } from './schedule_sql.js';

/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {'mysql' | 'postgres'} Family */
/** @typedef {{ executor: Executor, family: Family, p: string }} Db The executor of the transaction, and the tables */
/** @typedef {{ lane: string, key: string }} ScheduleName A schedule, by its lane and key */

/**
 * How a job of a scheduled time ended.
 * @typedef {'completed' | 'failed' | 'cancelled' | 'removed'} EndOutcome
 */

/**
 * The job of a scheduled time, as its id tells it.
 * @typedef {object} ScheduledJob
 * @property {string} scheduleId The id of its schedule's row: `<lane>:<key>`.
 * @property {string} lane
 * @property {string} key
 * @property {string} jobId
 * @property {number} scheduledAtMs
 */

/**
 * The end of a job of a scheduled time.
 * @typedef {ScheduledJob & EndDetails & { endedAtMs: number, endId?: string }} JobEnd `endId`: its row in
 *     `<p>schedule_job_ends`, when it was read from there.
 */

/**
 * @typedef {object} EndDetails
 * @property {EndOutcome} outcome
 * @property {string | null} errorJson
 * @property {boolean} [errorFromJob] The error is the job's `last_error`, read in SQL: a completion.
 */

/**
 * The columns of a schedule's row that its ends change, as stored.
 * @typedef {object} EndState
 * @property {number} failed `failed_jobs_in_a_row`.
 * @property {number | null} lastEndAtMs The latest end that counted for the streak.
 * @property {string | null} lastJobId
 * @property {number} createdAtMs An end of a job of an earlier schedule with this lane and key (scheduled before the
 *     row was created) does not count.
 */

/**
 * The end of the last job, as stored.
 * @typedef {object} LastJobEnd
 * @property {'completed' | 'failed' | 'removed'} status
 * @property {number | null} finishedAtMs
 * @property {string | null} errorJson
 * @property {boolean} errorFromJob The error is the job's `last_error`.
 */

/** The status that a schedule's `lastJob` keeps of an end */
const STATUS_OF = /** @type {const} */ ({ completed: 'completed', failed: 'failed', cancelled: 'failed', removed: 'removed' });
/** An end without its schedule's row (removed, moved): deleted after this long; the recovery checks (*_final.js) too */
const ORPHAN_END_MS = 24 * 60 * 60 * 1000;

/**
 * The jobs of scheduled times among some jobs: no run-now job, no job without a schedule.
 * @param {readonly string[]} jobIds
 * @returns {ScheduledJob[]}
 */
export function scheduledJobsOf(jobIds) {
    /** @type {ScheduledJob[]} */
    const found = [];

    for (const jobId of jobIds) {
        const ref = parseScheduleJobId(jobId);

        if (ref?.addedBy === 'scheduled_time') {
            found.push({
                scheduleId: `${ref.lane}:${ref.key}`,
                lane: ref.lane,
                key: ref.key,
                jobId,
                scheduledAtMs: ref.scheduledAt.getTime(),
            });
        }
    }

    return found;
}

/**
 * Applies ends to a row, in the order of their ends. A completion resets the streak and a failure adds one, unless
 * the row has a later end already: then a completion changes nothing, and a failure counts only while the row's
 * streak runs (a later completion supersedes it). A cancel or a remove only ends the last job. An end of a job
 * scheduled before the row was created, but its last job, belongs to an earlier schedule of that lane and key (one
 * removed, then created again): skipped. So `schedules.remove` deletes no end (a delete there would lock the gaps of
 * the index in a transaction of the application on MySQL).
 * @param {EndState} state
 * @param {readonly JobEnd[]} ends
 * @returns {{ failed: number, lastEndAtMs: number | null, lastJob: LastJobEnd | null }} `lastJob` null: unchanged.
 */
export function applyEnds(state, ends) {
    let { failed, lastEndAtMs } = state;
    /** @type {LastJobEnd | null} */
    let lastJob = null;
    const sorted = ends.toSorted((a, b) => a.endedAtMs - b.endedAtMs);

    for (const end of sorted) {
        // The row's last job is of this row, whatever its time (a catch-up of a time before the row)
        if (end.scheduledAtMs < state.createdAtMs && end.jobId !== state.lastJobId) {
            continue;
        }

        if (end.jobId === state.lastJobId) {
            lastJob = {
                status: STATUS_OF[end.outcome],
                finishedAtMs: end.outcome === 'removed' ? null : end.endedAtMs,
                errorJson: end.errorJson,
                errorFromJob: end.errorFromJob === true,
            };
        }

        const newest = lastEndAtMs === null || end.endedAtMs >= lastEndAtMs;

        if (end.outcome === 'completed' && newest) {
            failed = 0;
        } else if (end.outcome === 'failed' && (newest || failed > 0)) {
            failed++;
        } else {
            continue;
        }

        lastEndAtMs = newest ? end.endedAtMs : lastEndAtMs;
    }

    return { failed, lastEndAtMs, lastJob };
}

/**
 * The SQL of one family.
 * @typedef {object} FamilySql
 * @property {(index: number) => string} placeholder
 * @property {(column: string) => string} epochMs
 * @property {string} nowMs
 * @property {string} now
 * @property {string} key
 * @property {(column: string) => string} json A JSON column as text.
 */

/** @type {Record<Family, FamilySql>} */
const SQL = {
    postgres: {
        placeholder: index => `$${index}`,
        epochMs: column => `floor(EXTRACT(EPOCH FROM ${column}) * 1000)::bigint`,
        nowMs: 'floor(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint',
        now: 'date_trunc(\'milliseconds\', clock_timestamp())',
        key: 'key',
        json: column => `${column}::text`,
    },
    mysql: {
        placeholder: () => '?',
        epochMs: column => `TIMESTAMPDIFF(MICROSECOND, '1970-01-01', ${column}) DIV 1000`,
        nowMs: 'TIMESTAMPDIFF(MICROSECOND, \'1970-01-01\', UTC_TIMESTAMP(3)) DIV 1000',
        now: 'UTC_TIMESTAMP(3)',
        key: '`key`',
        json: column => `CAST(${column} AS CHAR)`,
    },
};

/**
 * The rows of schedules with their end columns: locked `SKIP LOCKED` (in id order), or a plain read.
 * @param {Db} db
 * @param {readonly string[]} ids Distinct.
 * @param {boolean} lock
 * @returns {Promise<{ dbNowMs: number | null, rows: Map<string, EndState> }>}
 */
async function readRows({ executor, family, p }, ids, lock) {
    const sql = SQL[family];
    const where = family === 'postgres'
        ? 'id = ANY($1::text[])'
        : `id IN (${ids.map(() => '?').join(', ')})`;
    const rows = await executor.query(`
        SELECT id, failed_jobs_in_a_row, ${sql.epochMs('last_end_at')} AS last_end_ms, last_job_id,
               ${sql.epochMs('created_at')} AS created_at_ms, ${sql.nowMs} AS db_now_ms
          FROM ${p}schedules${family === 'mysql' ? ' FORCE INDEX (PRIMARY)' : ''}
         WHERE ${where}
         ORDER BY id${lock ? ' FOR UPDATE SKIP LOCKED' : ''}
    `, family === 'postgres' ? [ids] : ids);

    return {
        dbNowMs: rows.length ? Number(rows[0].db_now_ms) : null,
        rows: new Map(rows.map(row => [String(row.id), {
            failed: Number(row.failed_jobs_in_a_row),
            lastEndAtMs: msOrNull(row.last_end_ms),
            lastJobId: row.last_job_id === null ? null : String(row.last_job_id),
            createdAtMs: Number(row.created_at_ms),
        }])),
    };
}

/**
 * The ends in `<p>schedule_job_ends` of schedules: a plain read.
 * @param {Db} db
 * @param {readonly { lane: string, key: string }[]} schedules
 * @returns {Promise<JobEnd[]>} In the order of their ends.
 */
async function readStoredEnds({ executor, family, p }, schedules) {
    const sql = SQL[family];
    const where = family === 'postgres'
        ? '(lane, schedule_key) IN (SELECT * FROM unnest($1::text[], $2::text[]))'
        : `(lane, schedule_key) IN (${schedules.map(() => '(?, ?)').join(', ')})`;
    const rows = await executor.query(`
        SELECT id, lane, schedule_key, job_id, ${sql.epochMs('scheduled_at')} AS scheduled_ms, outcome,
               ${sql.epochMs('ended_at')} AS ended_ms, ${sql.json('error')} AS error_json
          FROM ${p}schedule_job_ends
         WHERE ${where}
         ORDER BY ended_at, id
    `, family === 'postgres'
        ? [schedules.map(({ lane }) => lane), schedules.map(({ key }) => key)]
        : schedules.flatMap(({ lane, key }) => [lane, key]));

    return rows.map(row => ({
        endId: String(row.id),
        scheduleId: `${row.lane}:${row.schedule_key}`,
        lane: String(row.lane),
        key: String(row.schedule_key),
        jobId: String(row.job_id),
        scheduledAtMs: Number(row.scheduled_ms),
        outcome: /** @type {EndOutcome} */ (row.outcome),
        endedAtMs: Number(row.ended_ms),
        errorJson: row.error_json === null ? null : String(row.error_json),
    }));
}

/**
 * Inserts ends into `<p>schedule_job_ends`, of the schedules that have a row: no lock of a schedule's row. The rows
 * come from a plain read, which sees this transaction's own deletes and takes no lock in REPEATABLE READ: the end of a
 * removed or moved schedule would only wait for the orphan sweep, a day.
 * @param {Db} db
 * @param {readonly (Omit<JobEnd, 'endedAtMs'> & { endedAtMs: number | null })[]} all `endedAtMs` null: the
 *     `finished_at` of the job, or now (a removed job).
 * @returns {Promise<number>} The ends inserted.
 */
async function insertEnds({ executor, family, p }, all) {
    if (!all.length) {
        return 0;
    }

    const sql = SQL[family];
    const ids = [...new Set(all.map(end => `${end.lane}:${end.key}`))];
    const rows = family === 'postgres'
        ? await executor.query(`SELECT id FROM ${p}schedules WHERE id = ANY($1::text[])`, [ids])
        : await executor.query(`SELECT id FROM ${p}schedules WHERE id IN (${ids.map(() => '?').join(', ')})`, ids);
    const existing = new Set(rows.map(row => String(row.id)));
    const ends = all.filter(end => existing.has(`${end.lane}:${end.key}`));

    if (!ends.length) {
        return 0;
    }

    if (family === 'postgres') {
        await executor.run(`
            INSERT INTO ${p}schedule_job_ends (lane, schedule_key, job_id, scheduled_at, outcome, ended_at, error)
            SELECT e.lane, e.schedule_key, e.job_id, e.scheduled_at, e.outcome,
                   COALESCE(e.ended_at, (SELECT j.finished_at FROM ${p}jobs j WHERE j.id = e.job_id), ${sql.now}),
                   CASE WHEN e.error_from_job THEN (SELECT j.last_error FROM ${p}jobs j WHERE j.id = e.job_id)
                        ELSE e.error::jsonb END
              FROM jsonb_to_recordset($1::text::jsonb) AS e(lane text, schedule_key text, job_id text,
                   scheduled_at timestamptz, outcome text, ended_at timestamptz, error text, error_from_job boolean)
        `, [JSON.stringify(ends.map(end => ({
            lane: end.lane,
            schedule_key: end.key,
            job_id: end.jobId,
            scheduled_at: timeOf(family, end.scheduledAtMs),
            outcome: end.outcome,
            ended_at: timeOf(family, end.endedAtMs),
            error: end.errorJson,
            error_from_job: end.errorFromJob === true,
        })))]);

        return ends.length;
    }

    // The error of a completion: its job's, by a subquery (READ COMMITTED: a plain read)
    const errorOf = (/** @type {EndDetails} */ end) => (end.errorFromJob
        ? `(SELECT j.last_error FROM ${p}jobs j WHERE j.id = ?)`
        : '?');

    await executor.run(`
        INSERT INTO ${p}schedule_job_ends (lane, schedule_key, job_id, scheduled_at, outcome, ended_at, error)
        VALUES ${ends.map(end => `(?, ?, ?, ?, ?, COALESCE(?, (SELECT j.finished_at FROM ${p}jobs j WHERE j.id = ?),
            ${sql.now}), ${errorOf(end)})`).join(', ')}
    `, ends.flatMap(end => [end.lane, end.key, end.jobId, timeOf(family, end.scheduledAtMs), end.outcome,
        timeOf(family, end.endedAtMs), end.jobId, end.errorFromJob ? end.jobId : end.errorJson]));

    return ends.length;
}

/**
 * @typedef {object} RowUpdate
 * @property {string} id
 * @property {number} failed
 * @property {number | null} lastEndAtMs
 * @property {LastJobEnd | null} lastJob Null: unchanged.
 */

/**
 * @param {string} column
 * @param {readonly RowUpdate[]} rows
 * @param {(update: RowUpdate) => unknown} value
 * @returns {{ sql: string, params: unknown[] }} `<column> = CASE id …`: of MySQL and MariaDB.
 */
function caseOf(column, rows, value) {
    return {
        sql: `${column} = CASE id ${rows.map(() => 'WHEN ? THEN ?').join(' ')} ELSE ${column} END`,
        params: rows.flatMap(row => [row.id, value(row)]),
    };
}

/**
 * Writes the end columns of locked rows: one statement.
 * @param {Db} db
 * @param {readonly RowUpdate[]} updates
 * @returns {Promise<void>}
 */
async function updateRows({ executor, family, p }, updates) {
    if (!updates.length) {
        return;
    }

    if (family === 'postgres') {
        await executor.run(`
            UPDATE ${p}schedules AS s
               SET failed_jobs_in_a_row = w.failed, last_end_at = w.last_end_at,
                   last_job_status = CASE WHEN w.set_last THEN w.status ELSE s.last_job_status END,
                   last_job_finished_at = CASE
                       WHEN NOT w.set_last THEN s.last_job_finished_at
                       WHEN w.status = 'removed' THEN NULL
                       ELSE COALESCE((SELECT j.finished_at FROM ${p}jobs j WHERE j.id = s.last_job_id), w.finished_at)
                   END,
                   last_job_error = CASE
                       WHEN NOT w.set_last THEN s.last_job_error
                       WHEN w.error_from_job THEN (SELECT j.last_error FROM ${p}jobs j WHERE j.id = s.last_job_id)
                       ELSE w.error::jsonb
                   END
              FROM jsonb_to_recordset($1::text::jsonb) AS w(id text, failed integer, last_end_at timestamptz,
                   set_last boolean, status text, finished_at timestamptz, error text, error_from_job boolean)
             WHERE s.id = w.id
        `, [JSON.stringify(updates.map(update => ({
            id: update.id,
            failed: update.failed,
            last_end_at: timeOf(family, update.lastEndAtMs),
            set_last: update.lastJob !== null,
            status: update.lastJob?.status ?? null,
            finished_at: timeOf(family, update.lastJob?.finishedAtMs ?? null),
            error: update.lastJob?.errorJson ?? null,
            error_from_job: update.lastJob?.errorFromJob ?? false,
        })))]);

        return;
    }

    const withLast = updates.filter(update => update.lastJob !== null);
    // The error of a completion: its job's, by a subquery
    const errorCase = {
        sql: `last_job_error = CASE id ${withLast.map(update => (update.lastJob?.errorFromJob
            ? `WHEN ? THEN (SELECT j.last_error FROM ${p}jobs j WHERE j.id = ${p}schedules.last_job_id)`
            : 'WHEN ? THEN ?')).join(' ')} ELSE last_job_error END`,
        params: withLast.flatMap(update => (update.lastJob?.errorFromJob
            ? [update.id]
            : [update.id, update.lastJob?.errorJson ?? null])),
    };
    // The end time of the last job: its job's, while it is there (the time it stored); else the end's
    const finishedCase = {
        sql: `last_job_finished_at = CASE id ${withLast.map(() => `WHEN ? THEN COALESCE(
            (SELECT j.finished_at FROM ${p}jobs j WHERE j.id = ${p}schedules.last_job_id), ?)`).join(' ')}
            ELSE last_job_finished_at END`,
        params: withLast.flatMap(update => [update.id, update.lastJob?.status === 'removed'
            ? null
            : timeOf(family, update.lastJob?.finishedAtMs ?? null)]),
    };
    const parts = [
        caseOf('failed_jobs_in_a_row', updates, update => update.failed),
        caseOf('last_end_at', updates, update => timeOf(family, update.lastEndAtMs)),
        ...withLast.length
            ? [
                    caseOf('last_job_status', withLast, update => update.lastJob?.status),
                    finishedCase,
                    errorCase,
                ]
            : [],
    ];

    await executor.run(`
        UPDATE ${p}schedules FORCE INDEX (PRIMARY) SET ${parts.map(part => part.sql).join(', ')}
         WHERE id IN (${updates.map(() => '?').join(', ')})
    `, [...parts.flatMap(part => part.params), ...updates.map(update => update.id)]);
}

/**
 * @param {Db} db
 * @param {readonly string[]} endIds
 * @returns {Promise<void>}
 */
async function deleteStoredEnds({ executor, family, p }, endIds) {
    if (!endIds.length) {
        return;
    }

    await (family === 'postgres'
        ? executor.run(`DELETE FROM ${p}schedule_job_ends WHERE id = ANY($1::bigint[])`, [endIds])
        : executor.run(`DELETE FROM ${p}schedule_job_ends WHERE id IN (${endIds.map(() => '?').join(', ')})`,
                endIds));
}

/**
 * @param {readonly JobEnd[]} ends
 * @returns {Map<string, JobEnd[]>} By schedule id.
 */
function bySchedule(ends) {
    /** @type {Map<string, JobEnd[]>} */
    const grouped = new Map();

    for (const end of ends) {
        grouped.set(end.scheduleId, [...grouped.get(end.scheduleId) ?? [], end]);
    }

    return grouped;
}

/**
 * Writes ends of jobs that this transaction ended now: to their schedules' rows that it can lock (`SKIP LOCKED`), else
 * to `<p>schedule_job_ends`. Call it in a queue transaction (READ COMMITTED), after the write that ended the jobs.
 * @param {Db} db
 * @param {readonly (ScheduledJob & EndDetails)[]} jobs
 * @param {{ exact: boolean }} options `exact` (a failure): the stored ends of a locked row are folded with them, and
 *     the streak of a row that it could not lock is read (its stored count, then its stored ends). Else (a completion)
 *     the ends apply alone: the fewest statements.
 * @returns {Promise<{ deferred: number, failed: Map<string, number> }>} `deferred`: the ends stored for later.
 *     `failed`: the streak of each schedule after these ends, by schedule id; a schedule without a row is missing.
 */
export async function writeEnds(db, jobs, { exact }) {
    if (!jobs.length) {
        return { deferred: 0, failed: new Map() };
    }

    const ids = [...new Set(jobs.map(job => job.scheduleId))].toSorted();
    const locked = await readRows(db, ids, true);
    const lockedIds = ids.filter(id => locked.rows.has(id));
    const stored = lockedIds.length && exact
        ? await readStoredEnds(db, lockedIds.map((id) => {
                const { lane, key } = /** @type {ScheduledJob} */ (jobs.find(job => job.scheduleId === id));

                return { lane, key };
            }))
        : [];
    /** @type {Map<string, number>} */
    const failed = new Map();
    /** @type {RowUpdate[]} */
    const updates = [];
    const nowMs = locked.dbNowMs ?? 0;
    const storedBySchedule = bySchedule(stored);
    const newBySchedule = bySchedule(jobs.map(job => ({ ...job, endedAtMs: nowMs })));

    for (const id of lockedIds) {
        const state = /** @type {EndState} */ (locked.rows.get(id));
        const applied = applyEnds(state, [...storedBySchedule.get(id) ?? [], ...newBySchedule.get(id) ?? []]);

        failed.set(id, applied.failed);
        updates.push({ id, ...applied });
    }

    await updateRows(db, updates);
    await deleteStoredEnds(db, stored.map(end => /** @type {string} */ (end.endId)));

    const deferred = jobs.filter(job => !locked.rows.has(job.scheduleId));

    if (!deferred.length) {
        return { deferred: 0, failed };
    }

    const inserted = await insertEnds(db, deferred.map(job => ({ ...job, endedAtMs: null })));

    if (!exact || !inserted) {
        return { deferred: inserted, failed };
    }

    // The streak of a row that another transaction holds: its stored count and ends, then these
    const deferredIds = [...new Set(deferred.map(job => job.scheduleId))].toSorted();
    const plain = await readRows(db, deferredIds, false);
    const plainStored = bySchedule(await readStoredEnds(db, deferredIds.map((id) => {
        const { lane, key } = /** @type {ScheduledJob} */ (deferred.find(job => job.scheduleId === id));

        return { lane, key };
    })));

    for (const [id, state] of plain.rows) {
        // The ends just inserted are among the stored ones
        failed.set(id, applyEnds(state, plainStored.get(id) ?? []).failed);
    }

    return { deferred: inserted, failed };
}

/**
 * Folds the stored ends into their schedules' rows, under the rows' locks (`SKIP LOCKED`: a held row waits for the
 * next fold), in the order of the ends; deletes exactly the ends it applied. Call it in a queue transaction.
 * @param {Db} db
 * @param {{ limit: number, after: ScheduleName | null }} options `limit`: the most schedules. `after`: the last
 *     schedule of the previous batch: a keyset, so that held schedules are not read again in the same sweep.
 * @returns {Promise<{ folded: number, waiting: number, last: ScheduleName | null }>} `folded`: the ends applied.
 *     `waiting`: schedules with ends whose row another transaction held. `last`: the last schedule of a full batch,
 *     after which the next one starts; null: no more.
 */
export async function foldEnds(db, { limit, after }) {
    const { executor, family, p } = db;
    const sql = SQL[family];
    const keyset = after
        ? `AND (e.lane > ${sql.placeholder(1)} OR (e.lane = ${sql.placeholder(2)} AND e.schedule_key > ${sql.placeholder(3)}))`
        : '';
    const candidates = await executor.query(`
        SELECT DISTINCT e.lane, e.schedule_key
          FROM ${p}schedule_job_ends e
         WHERE EXISTS (SELECT 1 FROM ${p}schedules s WHERE s.lane = e.lane AND s.${sql.key} = e.schedule_key)
               ${keyset}
         ORDER BY e.lane, e.schedule_key
         LIMIT ${Number(limit)}
    `, after ? [after.lane, after.lane, after.key] : []);
    const schedules = candidates.map(row => ({ lane: String(row.lane), key: String(row.schedule_key) }));
    let folded = 0;
    let waiting = 0;

    if (schedules.length) {
        const locked = await readRows(db, schedules.map(({ lane, key }) => `${lane}:${key}`)
            .toSorted(), true);
        const lockedSchedules = schedules.filter(({ lane, key }) => locked.rows.has(`${lane}:${key}`));

        waiting = schedules.length - lockedSchedules.length;

        if (lockedSchedules.length) {
            const ends = await readStoredEnds(db, lockedSchedules);
            const grouped = bySchedule(ends);
            /** @type {RowUpdate[]} */
            const updates = [];

            for (const [id, state] of locked.rows) {
                updates.push({ id, ...applyEnds(state, grouped.get(id) ?? []) });
            }

            await updateRows(db, updates.toSorted((a, b) => (a.id < b.id ? -1 : 1)));
            await deleteStoredEnds(db, ends.map(end => /** @type {string} */ (end.endId)));
            folded = ends.length;
        }
    }

    return { folded, waiting, last: schedules.length >= limit ? schedules.at(-1) ?? null : null };
}

/**
 * Deletes the ends of removed or moved schedules, a day after their end. In a transaction of its own, under no lock of
 * a schedule: the ids come from a plain read, which never waits on an end that a transaction inserted and has not
 * committed (a locking delete by a scan would, on MySQL and MariaDB), then a delete by primary key.
 * @param {Db} db
 * @param {{ limit: number }} options The most ends.
 * @returns {Promise<number>} The ends deleted.
 */
export async function deleteOrphanEnds(db, { limit }) {
    const { executor, family, p } = db;
    const sql = SQL[family];
    const before = family === 'postgres'
        ? `clock_timestamp() - $1 * interval '1 millisecond'`
        : 'UTC_TIMESTAMP(3) - INTERVAL ? MICROSECOND';
    const rows = await executor.query(`
        SELECT e.id FROM ${p}schedule_job_ends e
         WHERE e.ended_at < ${before}
           AND NOT EXISTS (SELECT 1 FROM ${p}schedules s WHERE s.lane = e.lane AND s.${sql.key} = e.schedule_key)
         LIMIT ${Number(limit)}
    `, [family === 'postgres' ? ORPHAN_END_MS : ORPHAN_END_MS * 1000]);

    await deleteStoredEnds(db, rows.map(row => String(row.id)));

    return rows.length;
}

/**
 * The end of a job that failed for good, in the transaction of the failure: written as `writeEnds` does, exactly.
 * @param {Db} db
 * @param {string} jobId
 * @param {import('../error_json.js').ErrorJson} error
 * @returns {Promise<{ failedJobsInARow: number | null, deferred: boolean }>} `failedJobsInARow`: the schedule's
 *     failures in a row after it, for the `failed` event; null: not the job of a scheduled time, or its schedule has
 *     no row. `deferred`: the end was stored for the sweep.
 */
export async function endFailed(db, jobId, error) {
    const [job] = scheduledJobsOf([jobId]);

    if (!job) {
        return { failedJobsInARow: null, deferred: false };
    }

    const { failed, deferred } = await writeEnds(db, [{
        ...job,
        outcome: 'failed',
        errorJson: JSON.stringify(error),
    }], { exact: true });

    return { failedJobsInARow: failed.get(job.scheduleId) ?? null, deferred: deferred > 0 };
}

/**
 * Stores the ends of jobs that a write of `sqlane.jobs` cancelled or removed while unfinished: no lock of a schedule's
 * row (the caller's transaction may hold rows of schedules, or be REPEATABLE READ). The sweep folds them.
 * @param {Db} db
 * @param {readonly string[]} jobIds
 * @param {{ outcome: 'cancelled' | 'removed', errorJson: string | null }} end
 * @returns {Promise<number>} The ends stored: none without a job of a scheduled time, or without its schedule's row.
 */
export async function storeEnds(db, jobIds, { outcome, errorJson }) {
    return insertEnds(db, scheduledJobsOf(jobIds).map(job => Object.assign(job, { outcome, errorJson,
        endedAtMs: null })));
}
