// The schedules on PostgreSQL: their rows, their coverage, and the fire of their scheduled times. See docs/design.md ›
// Schedules.
import { runDatabaseFire, runFire } from './fire_slots.js';
import { fairGroupColumn, toJobInput, turnsSql } from './postgres_enqueue.js';
import { hasLabels, rebuildLabels } from './schedule_labels.js';
import { copyColumns, definitionOf, runRegister } from './schedule_rows.js';
import { epochMs as sqlEpochMs, msOrNull, skipReadCap } from './schedule_sql.js';

const NOW_MS = 'floor(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint';
const NOW = 'date_trunc(\'milliseconds\', clock_timestamp())';
const epochMs = (/** @type {string} */ column) => sqlEpochMs('postgres', column);
/** The columns of a row, as toScheduleRow reads them */
const ROW_COLUMNS = `s.id, s.lane, s.key, s.defined_in, s.last_job_id, s.definition_hash,
    ${epochMs('s.last_slot_at')} AS last_slot_ms, ${epochMs('s.created_at')} AS created_at_ms,
    ${epochMs('s.paused_at')} AS paused_at_ms, ${epochMs('s.next_scheduled_at')} AS next_ms,
    ${epochMs('s.resumed_at')} AS resumed_at_ms, s.labels::text AS labels_json, s.firing_problem_reason,
    ${epochMs('s.firing_problem_since')} AS problem_since_ms, s.firing_problem_tries,
    s.firing_problem_scheduled_at >= s.next_scheduled_at AS problem_current`;
/** The definition of a database-defined row, as toDueRow reads it */
const DEFINITION_COLUMNS = `s.timing_cron, s.timing_time_zone, s.timing_every_ms, ${epochMs('s.every_from')} AS every_from_ms,
    s.payload::text AS payload_json, s.catch_up, s.overlap, s.jitter_ms, s.jitter_offset_ms`;
/** The definition copy, as jsonb_to_recordset reads copyColumns() */
const COPY_RECORD = `timing_cron text, timing_time_zone text, timing_every_ms bigint, every_from timestamptz,
    payload text, labels text, catch_up text, overlap text, jitter_ms bigint, jitter_offset_ms bigint,
    definition_hash text`;

/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {import('./fire_slots.js').ScheduleRow} ScheduleRow */

/**
 * @param {Record<string, unknown>} row
 * @returns {ScheduleRow}
 */
export function toScheduleRow(row) {
    return {
        id: String(row.id),
        lane: String(row.lane),
        key: String(row.key),
        definedIn: row.defined_in === 'database' ? 'database' : 'code',
        lastSlotMs: msOrNull(row.last_slot_ms),
        createdAtMs: Number(row.created_at_ms),
        lastJobId: row.last_job_id === null ? null : String(row.last_job_id),
        pausedAtMs: msOrNull(row.paused_at_ms),
        resumedAtMs: msOrNull(row.resumed_at_ms),
        labelsJson: row.labels_json === null || row.labels_json === undefined ? null : String(row.labels_json),
        definitionHash: row.definition_hash === null ? null : String(row.definition_hash),
        nextMs: msOrNull(row.next_ms),
        problem: problemOf(row),
        ...(row.covered_since_ms !== undefined && {
            coverage: row.covered_since_ms === null
                ? null
                : { coveredSinceMs: Number(row.covered_since_ms), lastFiredMs: msOrNull(row.last_fired_ms) },
        }),
    };
}

/**
 * @param {Record<string, unknown>} row
 * @returns {ScheduleRow['problem']} The stored firing problem; null: none, or not read.
 */
export function problemOf(row) {
    // A problem of a time before the row's next one is over: a resume or a write moved the times past it
    const current = row.problem_current === true || Number(row.problem_current) === 1;

    return row.firing_problem_reason === null || row.firing_problem_reason === undefined || !current
        ? null
        : {
                reason: String(row.firing_problem_reason),
                sinceMs: msOrNull(row.problem_since_ms),
                tries: Number(row.firing_problem_tries ?? 0),
            };
}

/**
 * @param {number | null} ms
 * @returns {string | null}
 */
const isoOrNull = ms => (ms === null ? null : new Date(ms).toISOString());

/**
 * Inserts the jobs of scheduled times of several lanes, in one statement, with the rows of their unfinished jobs and
 * one NOTIFY per lane that got a job. The CTE of `insertJobsPostgres` with more steps: the enqueue statement stays as
 * it is.
 * @param {Executor} executor
 * @param {string} p The table prefix.
 * @param {import('../new_job.js').NewJob[]} jobs Their ids are distinct, of the form of a scheduled time.
 * @param {{ enqueueToken: string, notifyChannel: string | null }} options
 * @returns {Promise<Set<string>>} The ids that this call created.
 */
export async function insertScheduledJobsPostgres(executor, p, jobs, { enqueueToken, notifyChannel }) {
    const group = fairGroupColumn(jobs);
    const { home, turns } = turnsSql(p, jobs);
    const rows = await executor.query(`
        WITH input AS (
            SELECT * FROM jsonb_to_recordset($1::text::jsonb) AS r(
                  id text, lane text, payload text, limit_keys text[], limit_maxes integer[], rate_limits jsonb,
                  max_attempts integer, max_stalls integer, completed_retention_ms bigint, failed_retention_ms bigint,
                  delay_ms bigint, run_at timestamptz${group && ', fair_group text'}${home && ', blocked_on text'}
            )
        ),
        inserted AS (
            INSERT INTO ${p}jobs (id, lane, status, run_at, max_attempts, max_stalls, limit_keys, limit_maxes,
                rate_limits, enqueue_token, completed_retention_ms, failed_retention_ms, created_at, updated_at${group}${home})
            SELECT id, lane, 'pending',
                   -- Truncated: timestamptz(3) rounds, and a rounded-up time is not due for the claim
                   COALESCE(run_at, date_trunc('milliseconds', clock_timestamp() + delay_ms * interval '1 millisecond')),
                   max_attempts, max_stalls, limit_keys, limit_maxes, rate_limits, $2, completed_retention_ms,
                   failed_retention_ms, clock_timestamp(), clock_timestamp()${group}${home}
              FROM input${turns} ORDER BY id
            ON CONFLICT (id) DO NOTHING
            RETURNING id, lane
        ),
        payloads AS (
            INSERT INTO ${p}payloads (id, payload)
            SELECT input.id, input.payload::jsonb FROM input JOIN inserted ON inserted.id = input.id
            ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload
        ),
        -- The id is <lane>:schedule:<key>:<ISO time>: the key lies between them
        unfinished AS (
            INSERT INTO ${p}schedule_unfinished_jobs (lane, schedule_key, job_id)
            SELECT lane, substr(id, length(lane) + 11, length(id) - length(lane) - 35), id FROM inserted
             WHERE substr(id, length(lane) + 2, 9) = 'schedule:' AND length(id) > length(lane) + 35
            ON CONFLICT DO NOTHING
        ),
        -- One NOTIFY per lane that got a job: PostgreSQL drops only a repeat of the same channel and message
        notified AS (
            SELECT pg_notify($3, d.lane)
              FROM (SELECT DISTINCT lane FROM inserted) AS d
             WHERE $3::text IS NOT NULL
        )
        -- The reference runs the NOTIFY step: a SELECT in WITH runs only when it is read
        SELECT id FROM inserted WHERE (SELECT count(*) FROM notified) >= 0
    `, [JSON.stringify(jobs.map(toJobInput)), enqueueToken, notifyChannel]);

    return new Set(rows.map(row => String(row.id)));
}

/** @type {import('./schedule_rows.js').RowStatements} */
const ROW_STATEMENTS = {
    readRows: (executor, p, ids, now) => readSchedules(executor, p, ids, now),
    insertRows: async (executor, p, rows) => {
        await executor.query(`
            INSERT INTO ${p}schedules (id, lane, key, timing_cron, timing_time_zone, timing_every_ms, every_from,
                payload, labels, catch_up, overlap, jitter_ms, jitter_offset_ms, definition_hash, next_scheduled_at,
                fire_at, created_at, updated_at)
            SELECT i.id, i.lane, i.key, i.timing_cron, i.timing_time_zone, i.timing_every_ms, i.every_from,
                   i.payload::jsonb, i.labels::jsonb, i.catch_up, i.overlap, i.jitter_ms, i.jitter_offset_ms,
                   i.definition_hash,
                   i.next_at, i.fire_at, i.created_at, clock_timestamp()
              FROM jsonb_to_recordset($1::text::jsonb) AS i(id text, lane text, key text, ${COPY_RECORD},
                   next_at timestamptz, fire_at timestamptz, created_at timestamptz)
             ORDER BY i.id
            ON CONFLICT DO NOTHING
        `, [JSON.stringify(rows.map(row => ({
            id: row.id,
            lane: row.lane,
            key: row.key,
            ...copyColumns(row.copy),
            next_at: isoOrNull(row.nextMs),
            fire_at: isoOrNull(row.nextDueMs),
            created_at: new Date(row.createdAtMs).toISOString(),
        })))]);
    },
    writeCopies: async (executor, p, writes) => {
        await executor.query(`
            UPDATE ${p}schedules AS s
               SET timing_cron = i.timing_cron, timing_time_zone = i.timing_time_zone,
                   timing_every_ms = i.timing_every_ms, every_from = i.every_from, payload = i.payload::jsonb,
                   labels = i.labels::jsonb, catch_up = i.catch_up, overlap = i.overlap, jitter_ms = i.jitter_ms,
                   jitter_offset_ms = i.jitter_offset_ms, definition_hash = i.definition_hash,
                   next_scheduled_at = CASE
                       WHEN s.paused_at IS NOT NULL THEN NULL
                       WHEN NOT i.guarded OR s.last_slot_at IS NOT DISTINCT FROM i.last_slot_at THEN i.next_at
                       ELSE s.next_scheduled_at
                   END,
                   fire_at = CASE
                       WHEN s.paused_at IS NOT NULL THEN NULL
                       WHEN NOT i.guarded OR s.last_slot_at IS NOT DISTINCT FROM i.last_slot_at THEN i.fire_at
                       ELSE s.fire_at
                   END,
                   updated_at = clock_timestamp()
              FROM jsonb_to_recordset($1::text::jsonb) AS i(id text, ${COPY_RECORD}, next_at timestamptz,
                   fire_at timestamptz, guarded boolean, last_slot_at timestamptz)
             WHERE s.id = i.id AND s.defined_in = 'code'
        `, [JSON.stringify(writes.map(write => ({
            id: write.id,
            ...copyColumns(write.copy),
            next_at: isoOrNull(write.nextMs),
            fire_at: isoOrNull(write.nextDueMs),
            guarded: write.ifUnchanged !== null,
            last_slot_at: isoOrNull(write.ifUnchanged?.lastSlotMs ?? null),
        })))]);
    },
    rebuildLabels: (executor, p, rows) => rebuildLabels({ executor, family: 'postgres', p }, rows),
    insertCoverage: async (executor, p, scopes, nowMs) => {
        await executor.query(`
            INSERT INTO ${p}schedule_coverage (lane, scope, covered_since, last_fired_at)
            SELECT i.lane, i.scope, $3::timestamptz, $3::timestamptz
              FROM unnest($1::text[], $2::text[]) AS i(lane, scope) ORDER BY i.lane, i.scope
            ON CONFLICT DO NOTHING
        `, [scopes.map(({ lane }) => lane), scopes.map(({ scope }) => scope), new Date(nowMs).toISOString()]);
    },
};

/** @type {import('./fire_slots.js').FireStatements} */
const FIRE_STATEMENTS = {
    insertMissing: async (executor, p, candidates) => {
        await ROW_STATEMENTS.insertRows(executor, p, candidates.map(candidate => ({
            id: candidate.id,
            lane: candidate.lane,
            key: candidate.key,
            copy: candidate.copy,
            nextMs: candidate.nextMs,
            nextDueMs: candidate.nextDueMs,
            // Created just before the time: it fires
            createdAtMs: candidate.slot - 1,
        })));
        await rebuildLabels({ executor, family: 'postgres', p }, candidates.filter(candidate => hasLabels(candidate.copy.labelsJson)));
    },
    lockRows: async (executor, p, ids) => {
        // The coverage of the scope (the key) is read, not locked: its stamps run in their own transactions
        const rows = await executor.query(`
            SELECT ${ROW_COLUMNS}, ${epochMs('c.covered_since')} AS covered_since_ms,
                   ${epochMs('c.last_fired_at')} AS last_fired_ms, ${NOW_MS} AS db_now_ms
              FROM ${p}schedules AS s
              LEFT JOIN ${p}schedule_coverage AS c ON c.lane = s.lane AND c.scope = s.key
             WHERE s.id = ANY($1::text[]) ORDER BY s.id FOR UPDATE OF s SKIP LOCKED
        `, [ids]);

        return { dbNowMs: rows.length ? Number(rows[0].db_now_ms) : null, rows: rows.map(toScheduleRow) };
    },
    findUnfinished: async (executor, p, schedules) => {
        const rows = await executor.query(`
            SELECT DISTINCT u.lane, u.schedule_key
              FROM ${p}schedule_unfinished_jobs AS u
              JOIN ${p}jobs AS j ON j.id = u.job_id AND j.status IN ('pending', 'blocked', 'running')
             WHERE (u.lane, u.schedule_key) IN (SELECT * FROM unnest($1::text[], $2::text[]))
        `, [schedules.map(({ lane }) => lane), schedules.map(({ key }) => key)]);

        return new Set(rows.map(row => `${row.lane}:${row.schedule_key}`));
    },
    lockDue: async (executor, p, lane, { limit, exclude }) => {
        // On the index (defined_in, lane, fire_at), bounded by the time (an InitPlan: clock_timestamp() alone is a
        // filter, which reads every row of the lane); the coverage of the lane's scope '' is read, not locked. The
        // rows whose job this process could not build wait here, not in the others
        const excluded = exclude.length ? ' AND s.id <> ALL($3::text[])' : '';
        const rows = await executor.query(`
            SELECT ${ROW_COLUMNS}, ${DEFINITION_COLUMNS}, ${epochMs('c.covered_since')} AS covered_since_ms,
                   ${epochMs('c.last_fired_at')} AS last_fired_ms, ${NOW_MS} AS db_now_ms
              FROM ${p}schedules AS s
              LEFT JOIN ${p}schedule_coverage AS c ON c.lane = s.lane AND c.scope = ''
             WHERE s.defined_in = 'database' AND s.lane = $1 AND s.fire_at <= (SELECT clock_timestamp())${excluded}
             ORDER BY s.fire_at LIMIT $2 FOR UPDATE OF s SKIP LOCKED
        `, exclude.length ? [lane, limit, exclude] : [lane, limit]);

        return {
            dbNowMs: rows.length ? Number(rows[0].db_now_ms) : null,
            rows: rows.map(row => Object.assign(toScheduleRow(row), definitionOf(row))),
        };
    },
    insertJobs: insertScheduledJobsPostgres,
    updateRows: async (executor, p, writes) => {
        await executor.query(`
            UPDATE ${p}schedules AS s
               SET last_slot_at = COALESCE(w.slot_at, s.last_slot_at),
                   next_scheduled_at = CASE WHEN w.keep_times THEN s.next_scheduled_at ELSE w.next_at END,
                   fire_at = CASE WHEN w.keep_times THEN s.fire_at ELSE w.fire_at END,
                   last_job_id = COALESCE(w.job_id, s.last_job_id),
                   last_job_scheduled_at = CASE WHEN w.job_id IS NULL THEN s.last_job_scheduled_at ELSE w.slot_at END,
                   last_job_late = CASE WHEN w.job_id IS NULL THEN s.last_job_late ELSE w.job_late END,
                   -- A new last job: its end is to come
                   last_job_status = CASE WHEN w.job_id IS NULL THEN s.last_job_status END,
                   last_job_finished_at = CASE WHEN w.job_id IS NULL THEN s.last_job_finished_at END,
                   last_job_error = CASE WHEN w.job_id IS NULL THEN s.last_job_error END,
                   firing_problem_reason = CASE
                       WHEN w.problem_tries IS NOT NULL THEN 'job_not_added'
                       WHEN w.clear_problem THEN NULL
                       ELSE s.firing_problem_reason
                   END,
                   firing_problem_since = CASE
                       WHEN w.problem_tries IS NOT NULL THEN w.problem_since
                       WHEN w.clear_problem THEN NULL
                       ELSE s.firing_problem_since
                   END,
                   firing_problem_scheduled_at = CASE
                       WHEN w.problem_tries IS NOT NULL THEN w.problem_scheduled_at
                       WHEN w.clear_problem THEN NULL
                       ELSE s.firing_problem_scheduled_at
                   END,
                   firing_problem_tries = CASE
                       WHEN w.problem_tries IS NOT NULL THEN w.problem_tries
                       WHEN w.clear_problem THEN NULL
                       ELSE s.firing_problem_tries
                   END,
                   firing_problem_error = CASE
                       WHEN w.problem_tries IS NOT NULL THEN w.problem_error::jsonb
                       WHEN w.clear_problem THEN NULL
                       ELSE s.firing_problem_error
                   END,
                   updated_at = clock_timestamp()
              FROM jsonb_to_recordset($1::text::jsonb) AS w(id text, slot_at timestamptz, next_at timestamptz,
                   fire_at timestamptz, job_id text, job_late boolean, keep_times boolean, clear_problem boolean,
                   problem_since timestamptz,
                   problem_scheduled_at timestamptz, problem_tries integer, problem_error text)
             WHERE s.id = w.id
        `, [JSON.stringify(writes.map(write => ({
            id: write.id,
            slot_at: isoOrNull(write.slot),
            next_at: isoOrNull(write.nextMs),
            fire_at: isoOrNull(write.fireAtMs),
            job_id: write.job?.id ?? null,
            job_late: write.job?.late ?? null,
            keep_times: write.keepTimes === true,
            clear_problem: write.clearProblem === true,
            ...write.problem && {
                problem_since: isoOrNull(write.problem.sinceMs),
                problem_scheduled_at: isoOrNull(write.problem.scheduledAtMs),
                problem_tries: write.problem.tries,
                problem_error: write.problem.errorJson,
            },
        })))]);

        const copies = writes.filter(write => write.copy !== null);

        if (copies.length) {
            await ROW_STATEMENTS.writeCopies(executor, p, copies.map(write => ({
                id: write.id,
                copy: /** @type {import('../schedule.js').ScheduleCopy} */ (write.copy),
                nextMs: write.nextMs,
                nextDueMs: write.fireAtMs,
                ifUnchanged: null,
            })));
            await rebuildLabels({ executor, family: 'postgres', p }, copies.filter(write => write.labeled));
        }
    },
};

/**
 * Reads rows of schedules, without a lock, and the database clock: also when no row matches.
 * @param {Executor} executor
 * @param {string} p
 * @param {string[]} ids
 * @param {() => number} now The clock of the process.
 * @returns {Promise<{ clock: import('./fire_slots.js').ClockSample, rows: ScheduleRow[] }>} Sorted by id.
 */
export async function readSchedules(executor, p, ids, now) {
    const sentAt = now();
    const rows = await executor.query(`
        SELECT ${ROW_COLUMNS}, ${NOW_MS} AS db_now_ms
          FROM (SELECT 1) AS one
          LEFT JOIN ${p}schedules AS s ON s.id = ANY($1::text[])
         ORDER BY s.id
    `, [ids]);
    const receivedAt = now();

    return {
        clock: { dbNowMs: Number(rows[0].db_now_ms), sentAt, receivedAt },
        rows: rows.filter(row => row.id !== null).map(toScheduleRow),
    };
}

/**
 * @param {{ executor: Executor, p: string, inTransaction: <T>(func: (executor: Executor) => Promise<T>)
 *     => Promise<T> }} db `executor`: the queue's pool; `inTransaction`: a queue transaction.
 * @param {import('../schedule.js').ScheduleEntry[]} entries
 * @param {() => number} now
 * @returns {Promise<{ clock: import('./fire_slots.js').ClockSample, rows: ScheduleRow[] }>}
 */
export function registerSchedules({ executor, p, inTransaction }, entries, now) {
    return runRegister({ executor, p, statements: ROW_STATEMENTS, inTransaction }, entries, now);
}

/**
 * Stamps the coverage of scopes that a runner fires: the rows that no other transaction holds and that no runner
 * stamped in the last `minAgeMs`. A row last stamped more than `gapMs` ago starts a new continuous coverage.
 * @param {Executor} executor In a queue transaction.
 * @param {string} p
 * @param {{ lane: string, scope: string, sinceMs?: number }[]} scopes `sinceMs`: a row that starts a new coverage
 *     starts there (not after now).
 * @param {{ gapMs: number, minAgeMs: number }} limits
 * @returns {Promise<void>}
 */
export async function stampCoverage(executor, p, scopes, { gapMs, minAgeMs }) {
    const withSince = scopes.some(scope => scope.sinceMs !== undefined);
    // A coverage that starts again: from `sinceMs` when given (the runner read the scope at every poll since then)
    const since = withSince
        ? `LEAST(COALESCE((SELECT i.since FROM unnest($1::text[], $2::text[], $5::timestamptz[]) AS i(lane, scope, since)
                            WHERE i.lane = c.lane AND i.scope = c.scope), ${NOW}), ${NOW})`
        : NOW;

    await executor.query(`
        WITH locked AS (
            SELECT c.lane, c.scope FROM ${p}schedule_coverage AS c
             WHERE (c.lane, c.scope) IN (SELECT * FROM unnest($1::text[], $2::text[]))
               AND (c.last_fired_at IS NULL OR c.last_fired_at < clock_timestamp() - $4 * interval '1 millisecond')
             ORDER BY c.lane, c.scope FOR UPDATE SKIP LOCKED
        )
        UPDATE ${p}schedule_coverage AS c
           SET covered_since = CASE
                   WHEN c.last_fired_at IS NULL OR c.last_fired_at < clock_timestamp() - $3 * interval '1 millisecond'
                   THEN ${since} ELSE c.covered_since
               END,
               last_fired_at = ${NOW}
          FROM locked WHERE c.lane = locked.lane AND c.scope = locked.scope
    `, [scopes.map(({ lane }) => lane), scopes.map(({ scope }) => scope), gapMs, minAgeMs, ...withSince
        ? [scopes.map(scope => isoOrNull(scope.sinceMs ?? null))]
        : []]);
}

/**
 * @param {Executor} executor In a queue transaction.
 * @param {string} p
 * @param {import('./fire_slots.js').FireParams} params
 * @returns {Promise<import('./fire_slots.js').FireResult>}
 */
export function fireSlots(executor, p, params) {
    return runFire(executor, p, FIRE_STATEMENTS, params);
}

/**
 * @param {Executor} executor In a queue transaction.
 * @param {string} p
 * @param {import('./fire_slots.js').DatabaseFireParams} params
 * @returns {Promise<import('./fire_slots.js').FireResult>}
 */
export function fireDatabaseSlots(executor, p, params) {
    return runDatabaseFire(executor, p, FIRE_STATEMENTS, params);
}

/**
 * The soonest `fire_at` of the database-defined schedules of each lane: one index descent per lane. The lanes without
 * a row that fires (none, or all paused) are left out.
 * @param {Executor} executor
 * @param {string} p
 * @param {string[]} lanes
 * @returns {Promise<{ dbNowMs: number | null, lanes: { lane: string, fireAtMs: number }[] }>}
 */
export async function readDatabaseLanes(executor, p, lanes) {
    const rows = await executor.query(`
        SELECT l.lane, f.fire_at_ms, ${NOW_MS} AS db_now_ms
          FROM unnest($1::text[]) AS l(lane)
         CROSS JOIN LATERAL (
              SELECT ${epochMs('s.fire_at')} AS fire_at_ms FROM ${p}schedules AS s
               WHERE s.defined_in = 'database' AND s.lane = l.lane AND s.fire_at IS NOT NULL
               ORDER BY s.fire_at LIMIT 1
         ) AS f
    `, [lanes]);

    return {
        dbNowMs: rows.length ? Number(rows[0].db_now_ms) : null,
        lanes: rows.map(row => ({ lane: String(row.lane), fireAtMs: Number(row.fire_at_ms) })),
    };
}

/**
 * The soonest `fire_at` of the database-defined schedules of every lane that has a row that fires, of this runner or
 * not, without a list of lanes: a recursive CTE skips from one lane with database-defined rows to the next on
 * (defined_in, lane, fire_at), one descent per lane, and takes the lane's first entry. `fire_at` sorts NULLs last: the
 * soonest, or NULL when the lane has no row that fires (all paused), which is left out. No `fire_at IS NOT NULL` in the
 * descent: after `lane >`, PostgreSQL before 18 walks a lane's NULL entries one by one, here only the first. The cap
 * counts the lanes stepped on, paused ones too. A descent costs about 4 of those of readDatabaseLanes: worth it up to a
 * quarter of the handled lanes. The cap is a literal: with a `$n` limit, PostgreSQL plans the prepared statement again
 * at each read.
 * @param {Executor} executor
 * @param {string} p
 * @param {number} handled The lanes that the runner reads.
 * @returns {Promise<{ dbNowMs: number | null, lanes: { lane: string, fireAtMs: number }[] } | null>} Null: more lanes
 *     than the cap of `handled`.
 */
export async function readAllDatabaseLanes(executor, p, handled) {
    const cap = skipReadCap(handled / 4);
    const rows = await executor.query(`
        WITH RECURSIVE d(lane, fire_at) AS (
            (SELECT s.lane, s.fire_at FROM ${p}schedules AS s
              WHERE s.defined_in = 'database' ORDER BY s.lane, s.fire_at LIMIT 1)
            UNION ALL
            SELECT n.lane, n.fire_at FROM d CROSS JOIN LATERAL (
                SELECT s.lane, s.fire_at FROM ${p}schedules AS s
                 WHERE s.defined_in = 'database' AND s.lane > d.lane
                 ORDER BY s.lane, s.fire_at LIMIT 1
            ) AS n
        )
        SELECT d.lane, ${epochMs('d.fire_at')} AS fire_at_ms, ${NOW_MS} AS db_now_ms FROM d LIMIT ${cap + 1}
    `, []);

    if (rows.length > cap) {
        return null;
    }

    return {
        dbNowMs: rows.length ? Number(rows[0].db_now_ms) : null,
        lanes: rows.flatMap(row => (row.fire_at_ms === null
            ? []
            : [{ lane: String(row.lane), fireAtMs: Number(row.fire_at_ms) }])),
    };
}

/**
 * Inserts the missing coverage rows of scopes, covered from the database time, or from `sinceMs` when given.
 * @param {Executor} executor
 * @param {string} p
 * @param {{ lane: string, scope: string, sinceMs?: number }[]} scopes
 * @returns {Promise<void>}
 */
export async function insertCoverage(executor, p, scopes) {
    await executor.query(`
        INSERT INTO ${p}schedule_coverage (lane, scope, covered_since, last_fired_at)
        SELECT i.lane, i.scope, LEAST(COALESCE(i.since, ${NOW}), ${NOW}), ${NOW}
          FROM unnest($1::text[], $2::text[], $3::timestamptz[]) AS i(lane, scope, since) ORDER BY i.lane, i.scope
        ON CONFLICT DO NOTHING
    `, [scopes.map(({ lane }) => lane), scopes.map(({ scope }) => scope),
        scopes.map(scope => isoOrNull(scope.sinceMs ?? null))]);
}
