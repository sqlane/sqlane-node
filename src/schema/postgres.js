// The schema of sqlane on PostgreSQL 15+. The migrations run in one transaction (transactional DDL).

/** The group of a job, for the order of the turns: the jobs without one are the last group (printable ASCII) */
export const LINE_GROUP = 'COALESCE(fair_group, chr(127) COLLATE "C")';
/**
 * @param {string} p The table prefix.
 * @returns {import('../migrations.js').Migration[]}
 */
export function postgresMigrations(p) {
    return [
        {
            id: '0001_initial',
            version: '0.1.0',
            statements: [
                `CREATE TABLE IF NOT EXISTS ${p}jobs (
                    id varchar(255) COLLATE "C" NOT NULL PRIMARY KEY,
                    job_name varchar(128) COLLATE "C" NOT NULL,
                    status varchar(16) COLLATE "C" NOT NULL
                        CONSTRAINT ${p}jobs_status CHECK (status IN ('pending', 'running', 'completed', 'failed')),
                    run_at timestamptz(3) NOT NULL,
                    attempts integer NOT NULL DEFAULT 0,
                    max_attempts integer NOT NULL,
                    stalls integer NOT NULL DEFAULT 0,
                    max_stalls integer NOT NULL,
                    mutex_keys text[] COLLATE "C",
                    enqueue_token varchar(26) COLLATE "C" NOT NULL,
                    lock_token varchar(26) COLLATE "C",
                    locked_by varchar(255),
                    locked_until timestamptz(3),
                    timed_out_at timestamptz(3),
                    last_error jsonb,
                    completed_retention_ms bigint NOT NULL,
                    failed_retention_ms bigint NOT NULL,
                    failure_job varchar(128) COLLATE "C",
                    created_at timestamptz(3) NOT NULL,
                    started_at timestamptz(3),
                    finished_at timestamptz(3),
                    expires_at timestamptz(3),
                    updated_at timestamptz(3) NOT NULL
                )`,
                `CREATE INDEX IF NOT EXISTS ${p}jobs_pending ON ${p}jobs (job_name, run_at) WHERE status = 'pending'`,
                `CREATE INDEX IF NOT EXISTS ${p}jobs_running ON ${p}jobs (locked_until) WHERE status = 'running'`,
                `CREATE INDEX IF NOT EXISTS ${p}jobs_expires_at ON ${p}jobs (expires_at)`,
                `CREATE TABLE IF NOT EXISTS ${p}payloads (
                    id varchar(255) COLLATE "C" NOT NULL PRIMARY KEY,
                    payload jsonb NOT NULL
                )`,
                `CREATE TABLE IF NOT EXISTS ${p}mutexes (
                    mutex_key varchar(255) COLLATE "C" NOT NULL PRIMARY KEY,
                    job_id varchar(255) COLLATE "C" NOT NULL,
                    lock_token varchar(26) COLLATE "C" NOT NULL,
                    held_until timestamptz(3),
                    created_at timestamptz(3) NOT NULL
                )`,
                `CREATE INDEX IF NOT EXISTS ${p}mutexes_job_id ON ${p}mutexes (job_id)`,
            ],
        },
        {
            // The claims read the due jobs of a name in the order of (run_at, id): from the index, with no sort, in
            // every plan (a cached generic one too). The index has the pending jobs only: small.
            id: '0002_pending_order',
            version: '3.0.0',
            statements: [
                `DROP INDEX IF EXISTS ${p}jobs_pending`,
                `CREATE INDEX IF NOT EXISTS ${p}jobs_pending ON ${p}jobs (job_name, run_at, id) WHERE status = 'pending'`,
            ],
        },
        {
            // The FIFO of a mutex key, and the wake after its release, read the pending jobs of a key in order: a row
            // per key of each pending job. A claim deletes the rows of its jobs, a return to pending adds them again.
            id: '0003_job_keys',
            version: '3.0.0',
            statements: [
                `CREATE TABLE IF NOT EXISTS ${p}job_keys (
                    mutex_key varchar(255) COLLATE "C" NOT NULL,
                    run_at timestamptz(3) NOT NULL,
                    job_id varchar(255) COLLATE "C" NOT NULL,
                    job_name varchar(128) COLLATE "C" NOT NULL,
                    PRIMARY KEY (mutex_key, run_at, job_id)
                )`,
                `CREATE INDEX IF NOT EXISTS ${p}job_keys_job_id ON ${p}job_keys (job_id)`,
                `INSERT INTO ${p}job_keys (mutex_key, run_at, job_id, job_name)
                SELECT k.mutex_key, j.run_at, j.id, j.job_name
                  FROM ${p}jobs j CROSS JOIN LATERAL unnest(j.mutex_keys) AS k(mutex_key)
                 WHERE j.status = 'pending'
                ON CONFLICT DO NOTHING`,
            ],
        },
        {
            // The cursor of each schedule: its last decided slot. Needed only with schedules.
            id: '0004_schedules',
            version: '4.0.0',
            statements: [
                `CREATE TABLE IF NOT EXISTS ${p}schedules (
                    id varchar(255) COLLATE "C" NOT NULL PRIMARY KEY,
                    job_name varchar(128) COLLATE "C" NOT NULL,
                    spec varchar(512) COLLATE "C" NOT NULL,
                    last_slot_at timestamptz(3) NOT NULL,
                    last_job_id varchar(255) COLLATE "C",
                    created_at timestamptz(3) NOT NULL,
                    updated_at timestamptz(3) NOT NULL
                )`,
            ],
        },
        {
            // 6.0: global concurrency limits replace mutex keys. A job's keys get their maxes; a job with a full key
            // is `blocked` on it, out of the due jobs, until a release of the key.
            id: '0005_concurrency_limits',
            version: '6.0.0',
            statements: [
                `ALTER TABLE ${p}jobs DROP CONSTRAINT IF EXISTS ${p}jobs_status`,
                `ALTER TABLE ${p}jobs DROP CONSTRAINT IF EXISTS ${p}jobs_states`,
                `ALTER TABLE ${p}jobs ADD CONSTRAINT ${p}jobs_states
                    CHECK (status IN ('pending', 'blocked', 'running', 'completed', 'failed'))`,
                `ALTER TABLE ${p}jobs RENAME COLUMN mutex_keys TO limit_keys`,
                `ALTER TABLE ${p}jobs ADD COLUMN IF NOT EXISTS limit_maxes integer[]`,
                `ALTER TABLE ${p}jobs ADD COLUMN IF NOT EXISTS blocked_on varchar(255) COLLATE "C"`,
                `CREATE INDEX IF NOT EXISTS ${p}jobs_blocked ON ${p}jobs (blocked_on, run_at, id)
                  WHERE status = 'blocked'`,
            ],
        },
        {
            // A mutex key of 5.x gets the max 1; its hold becomes slot 0 of its key. The job_keys and their FIFO go.
            id: '0006_concurrency_slots',
            version: '6.0.0',
            statements: [
                `CREATE TABLE IF NOT EXISTS ${p}concurrency_slots (
                    limit_key varchar(255) COLLATE "C" NOT NULL,
                    slot integer NOT NULL,
                    job_id varchar(255) COLLATE "C" NOT NULL,
                    lock_token varchar(26) COLLATE "C" NOT NULL,
                    held_until timestamptz(3),
                    created_at timestamptz(3) NOT NULL,
                    PRIMARY KEY (limit_key, slot)
                )`,
                `CREATE INDEX IF NOT EXISTS ${p}concurrency_slots_job_id ON ${p}concurrency_slots (job_id)`,
                `UPDATE ${p}jobs SET limit_maxes = array_fill(1, ARRAY[cardinality(limit_keys)])
                  WHERE limit_keys IS NOT NULL AND limit_maxes IS NULL`,
                `INSERT INTO ${p}concurrency_slots (limit_key, slot, job_id, lock_token, held_until, created_at)
                SELECT mutex_key, 0, job_id, lock_token, held_until, created_at FROM ${p}mutexes
                ON CONFLICT DO NOTHING`,
                `DROP TABLE IF EXISTS ${p}job_keys`,
                `DROP TABLE IF EXISTS ${p}mutexes`,
            ],
        },
        {
            // Rate limits: the next allowed start of each rate key (its theoretical arrival time, GCRA), in µs; the
            // rate keys of a job, frozen at enqueue with their settings, as a JSON array sorted by key.
            id: '0007_rate_limits',
            version: '6.0.0',
            statements: [
                `CREATE TABLE IF NOT EXISTS ${p}rate_limits (
                    limit_key varchar(255) COLLATE "C" NOT NULL PRIMARY KEY,
                    tat timestamptz(6) NOT NULL
                )`,
                // The sweep deletes the rows whose tat passed
                `CREATE INDEX IF NOT EXISTS ${p}rate_limits_tat ON ${p}rate_limits (tat)`,
                `ALTER TABLE ${p}jobs ADD COLUMN IF NOT EXISTS rate_limits jsonb`,
            ],
        },
        {
            // sqlane.jobs.list(): the jobs of a name, newest first, by enqueue time then id. Not CONCURRENTLY: a
            // migration is one transaction, so the build blocks the writes of the table while it runs.
            id: '0008_job_list',
            version: '7.1.0',
            statements: [`CREATE INDEX IF NOT EXISTS ${p}jobs_list ON ${p}jobs (job_name, created_at, id)`],
            down: [`DROP INDEX IF EXISTS ${p}jobs_list`],
        },
        {
            // 9.0: the kind of a job is its lane. Renames only: metadata, in the transaction of the migration.
            id: '0009_lanes',
            version: '9.0.0',
            statements: [
                `ALTER TABLE ${p}jobs RENAME COLUMN job_name TO lane`,
                `ALTER TABLE ${p}jobs RENAME COLUMN failure_job TO failure_lane`,
                `ALTER TABLE ${p}schedules RENAME COLUMN job_name TO lane`,
            ],
            down: [
                `ALTER TABLE ${p}jobs RENAME COLUMN lane TO job_name`,
                `ALTER TABLE ${p}jobs RENAME COLUMN failure_lane TO failure_job`,
                `ALTER TABLE ${p}schedules RENAME COLUMN lane TO job_name`,
            ],
        },
        {
            // 10.0: the global pauses. A row of paused_lanes holds its lane in every process; a schedule with a
            // paused_at fires in none. Its down drops both: the paused lanes and schedules run again.
            id: '0010_pause',
            version: '10.0.0',
            statements: [
                `CREATE TABLE IF NOT EXISTS ${p}paused_lanes (
                    lane varchar(128) COLLATE "C" NOT NULL PRIMARY KEY,
                    paused_at timestamptz(3) NOT NULL
                )`,
                `ALTER TABLE ${p}schedules ADD COLUMN IF NOT EXISTS paused_at timestamptz(3)`,
            ],
            down: [
                `DROP TABLE IF EXISTS ${p}paused_lanes`,
                `ALTER TABLE ${p}schedules DROP COLUMN IF EXISTS paused_at`,
            ],
        },
        {
            // 10.1: the fair groups. A nullable column (metadata only), and the index that the claim of a grouped
            // lane reads: the oldest due jobs of each group, and the skip from one group to the next. It covers the
            // pending rows of every lane. On a big table, build it CONCURRENTLY beforehand: the migration's
            // transaction holds the table's lock while it builds. Its down drops both: the groups are lost.
            id: '0011_fair_groups',
            version: '10.1.0',
            statements: [
                `ALTER TABLE ${p}jobs ADD COLUMN IF NOT EXISTS fair_group varchar(255) COLLATE "C"`,
                `CREATE INDEX IF NOT EXISTS ${p}jobs_pending_group ON ${p}jobs (lane, fair_group, run_at, id)
                    WHERE status = 'pending'`,
            ],
            down: [
                `DROP INDEX IF EXISTS ${p}jobs_pending_group`,
                `ALTER TABLE ${p}jobs DROP COLUMN IF EXISTS fair_group`,
            ],
        },
        {
            // 11.0: the replies. The lane of the address that a job holds now: a nullable column, metadata only, never
            // indexed. The addresses in a table of their own, one row per job that ever held one, with the list of a
            // reply lane by enqueue time (the created_at of its job). Its down drops both: the addresses are lost, the
            // jobs never reply.
            id: '0012_replies',
            version: '11.0.0',
            statements: [
                `ALTER TABLE ${p}jobs ADD COLUMN IF NOT EXISTS reply_lane varchar(128) COLLATE "C"`,
                `CREATE TABLE IF NOT EXISTS ${p}replies (
                    id varchar(255) COLLATE "C" NOT NULL PRIMARY KEY,
                    reply_lane varchar(128) COLLATE "C" NOT NULL,
                    correlation jsonb NOT NULL,
                    request_job_id varchar(255) COLLATE "C" NOT NULL,
                    request_lane varchar(128) COLLATE "C" NOT NULL,
                    reply_count integer NOT NULL,
                    max_attempts integer NOT NULL,
                    max_stalls integer NOT NULL,
                    completed_retention_ms bigint NOT NULL,
                    failed_retention_ms bigint NOT NULL,
                    forwarded_to_job_id varchar(255) COLLATE "C",
                    last_reply_job_id varchar(255) COLLATE "C",
                    created_at timestamptz(3) NOT NULL
                )`,
                `CREATE INDEX IF NOT EXISTS ${p}replies_lane ON ${p}replies (reply_lane, created_at, id)`,
            ],
            down: [
                `DROP TABLE IF EXISTS ${p}replies`,
                `ALTER TABLE ${p}jobs DROP COLUMN IF EXISTS reply_lane`,
            ],
        },
        {
            // 11.0: the progress of a run, one row per job whose run wrote one, seen only while the run that wrote it
            // holds the job (its lock_token). Its down drops it: the progress is lost.
            id: '0013_progress',
            version: '11.0.0',
            statements: [
                `CREATE TABLE IF NOT EXISTS ${p}progress (
                    id varchar(255) COLLATE "C" NOT NULL PRIMARY KEY,
                    lock_token varchar(26) COLLATE "C" NOT NULL,
                    value jsonb NOT NULL,
                    updated_at timestamptz(3) NOT NULL
                )`,
            ],
            down: [`DROP TABLE IF EXISTS ${p}progress`],
        },
        {
            // 11.0: schedules stored as data. The row of a schedule holds its key, its definition (for a
            // code-defined one, a copy that its runners write), its next time and its last job. The 10.x rows are
            // converted: the key from the id, the timing from the spec ('unknown': none), a keyless 9.x row
            // deleted (inert). Then the unfinished jobs of each schedule (for `overlap: 'prevent'`), filled from
            // the jobs with the id of a scheduled time, and the coverage of each scope: when runners fired it. One
            // transaction. Its down puts the spec back from the timing, 'unknown' without one.
            id: '0014_schedules_as_data',
            version: '11.0.0',
            statements: [
                `ALTER TABLE ${p}schedules
                    ADD COLUMN IF NOT EXISTS key varchar(64) COLLATE "C",
                    ADD COLUMN IF NOT EXISTS defined_in varchar(8) COLLATE "C" NOT NULL DEFAULT 'code',
                    ADD COLUMN IF NOT EXISTS timing_cron varchar(256) COLLATE "C",
                    ADD COLUMN IF NOT EXISTS timing_time_zone varchar(64) COLLATE "C",
                    ADD COLUMN IF NOT EXISTS timing_every_ms bigint,
                    ADD COLUMN IF NOT EXISTS every_from timestamptz(3),
                    ADD COLUMN IF NOT EXISTS payload jsonb,
                    ADD COLUMN IF NOT EXISTS catch_up varchar(8) COLLATE "C" NOT NULL DEFAULT 'latest',
                    ADD COLUMN IF NOT EXISTS overlap varchar(8) COLLATE "C" NOT NULL DEFAULT 'allow',
                    ADD COLUMN IF NOT EXISTS jitter_ms bigint,
                    ADD COLUMN IF NOT EXISTS jitter_offset_ms bigint NOT NULL DEFAULT 0,
                    ADD COLUMN IF NOT EXISTS next_scheduled_at timestamptz(3),
                    ADD COLUMN IF NOT EXISTS fire_at timestamptz(3),
                    ADD COLUMN IF NOT EXISTS last_job_scheduled_at timestamptz(3),
                    ADD COLUMN IF NOT EXISTS last_job_late boolean,
                    ADD COLUMN IF NOT EXISTS definition_hash varchar(64) COLLATE "C",
                    ALTER COLUMN last_slot_at DROP NOT NULL`,
                `DELETE FROM ${p}schedules WHERE strpos(id, ':') = 0`,
                `UPDATE ${p}schedules
                    SET key = substr(id, strpos(id, ':') + 1),
                        timing_cron = substring(spec from '^cron (.+) [^ ]+$'),
                        timing_time_zone = substring(spec from '^cron .+ ([^ ]+)$'),
                        timing_every_ms = substring(spec from '^every ([0-9]+)$')::bigint,
                        every_from = CASE WHEN spec ~ '^every [0-9]+$' THEN 'epoch'::timestamptz END
                  WHERE key IS NULL`,
                `ALTER TABLE ${p}schedules ALTER COLUMN key SET NOT NULL, DROP COLUMN IF EXISTS spec`,
                `CREATE UNIQUE INDEX IF NOT EXISTS ${p}schedules_lane_key ON ${p}schedules (lane, key)`,
                `CREATE TABLE IF NOT EXISTS ${p}schedule_unfinished_jobs (
                    lane varchar(128) COLLATE "C" NOT NULL,
                    schedule_key varchar(64) COLLATE "C" NOT NULL,
                    job_id varchar(255) COLLATE "C" NOT NULL,
                    PRIMARY KEY (lane, schedule_key, job_id)
                )`,
                `CREATE TABLE IF NOT EXISTS ${p}schedule_coverage (
                    lane varchar(128) COLLATE "C" NOT NULL,
                    scope varchar(64) COLLATE "C" NOT NULL,
                    covered_since timestamptz(3) NOT NULL,
                    last_fired_at timestamptz(3),
                    PRIMARY KEY (lane, scope)
                )`,
                // The id of a scheduled time: <lane>:schedule:<key>:<ISO time>, the key between them
                `INSERT INTO ${p}schedule_unfinished_jobs (lane, schedule_key, job_id)
                 SELECT lane, substr(id, length(lane) + 11, length(id) - length(lane) - 35), id
                   FROM ${p}jobs
                  WHERE status IN ('pending', 'blocked', 'running')
                    AND left(id, length(lane) + 10) = lane || ':schedule:'
                    AND length(id) > length(lane) + 35
                    AND id ~ ':[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$'
                 ON CONFLICT DO NOTHING`,
                // The fire of the database-defined schedules of a lane: its due rows, the soonest first
                `CREATE INDEX IF NOT EXISTS ${p}schedules_firing ON ${p}schedules (defined_in, lane, fire_at)`,
                // The labels and the pause reasons of a schedule, in its row: a write reads them under the row's
                // lock. The labels again in their own table, by name and value: the index of `matching` and of the
                // list's filter. A resume's time: no scheduled time at or before it fires
                `ALTER TABLE ${p}schedules
                    ADD COLUMN IF NOT EXISTS labels jsonb,
                    ADD COLUMN IF NOT EXISTS pauses jsonb,
                    ADD COLUMN IF NOT EXISTS resumed_at timestamptz(3)`,
                `CREATE TABLE IF NOT EXISTS ${p}schedule_labels (
                    lane varchar(128) COLLATE "C" NOT NULL,
                    schedule_key varchar(64) COLLATE "C" NOT NULL,
                    name varchar(64) COLLATE "C" NOT NULL,
                    value varchar(128) COLLATE "C" NOT NULL,
                    PRIMARY KEY (lane, schedule_key, name)
                )`,
                `CREATE INDEX IF NOT EXISTS ${p}schedule_labels_value ON ${p}schedule_labels (name, value, lane,
                    schedule_key)`,
                // A schedule that 10.x paused: the reason 'paused_globally', from its pause time
                `UPDATE ${p}schedules
                    SET pauses = jsonb_build_array(jsonb_build_object('reason', 'paused_globally',
                            'pausedAt', floor(EXTRACT(EPOCH FROM paused_at) * 1000)::bigint)),
                        next_scheduled_at = NULL, fire_at = NULL
                  WHERE paused_at IS NOT NULL AND pauses IS NULL`,
                // Health: the end of the last job (its status and error after its row is deleted), the failures in
                // a row since the last completion, in the order of their ends, and why runners do not add the jobs
                `ALTER TABLE ${p}schedules
                    ADD COLUMN IF NOT EXISTS last_job_status varchar(16) COLLATE "C",
                    ADD COLUMN IF NOT EXISTS last_job_finished_at timestamptz(3),
                    ADD COLUMN IF NOT EXISTS last_job_error jsonb,
                    ADD COLUMN IF NOT EXISTS failed_jobs_in_a_row integer NOT NULL DEFAULT 0,
                    ADD COLUMN IF NOT EXISTS last_end_at timestamptz(3),
                    ADD COLUMN IF NOT EXISTS firing_problem_reason varchar(16) COLLATE "C",
                    ADD COLUMN IF NOT EXISTS firing_problem_since timestamptz(3),
                    ADD COLUMN IF NOT EXISTS firing_problem_scheduled_at timestamptz(3),
                    ADD COLUMN IF NOT EXISTS firing_problem_tries integer,
                    ADD COLUMN IF NOT EXISTS firing_problem_error jsonb`,
                // The ends of jobs whose schedule row was locked at their end: a sweep folds them into the row
                `CREATE TABLE IF NOT EXISTS ${p}schedule_job_ends (
                    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
                    lane varchar(128) COLLATE "C" NOT NULL,
                    schedule_key varchar(64) COLLATE "C" NOT NULL,
                    job_id varchar(255) COLLATE "C" NOT NULL,
                    scheduled_at timestamptz(3) NOT NULL,
                    outcome varchar(16) COLLATE "C" NOT NULL,
                    ended_at timestamptz(3) NOT NULL,
                    error jsonb
                )`,
                `CREATE INDEX IF NOT EXISTS ${p}schedule_job_ends_schedule ON ${p}schedule_job_ends (lane,
                    schedule_key, ended_at)`,
                // The list's filters and orders: failing, with a firing problem, by the next time (overdue too: a
                // fire_at is never before its next_scheduled_at)
                `CREATE INDEX IF NOT EXISTS ${p}schedules_failed ON ${p}schedules (failed_jobs_in_a_row)
                    WHERE failed_jobs_in_a_row > 0`,
                `CREATE INDEX IF NOT EXISTS ${p}schedules_problem ON ${p}schedules (firing_problem_reason)
                    WHERE firing_problem_reason IS NOT NULL`,
                `CREATE INDEX IF NOT EXISTS ${p}schedules_next ON ${p}schedules (next_scheduled_at, lane, key)`,
                `CREATE INDEX IF NOT EXISTS ${p}schedules_lane_next ON ${p}schedules (lane, next_scheduled_at, key)`,
            ],
            down: [
                // 10.x has no database-defined schedule: its rows would come back as code-defined ones that no code
                // defines. Their labels, ends and coverage go with the tables below; jobs already added stay
                `DELETE FROM ${p}schedules WHERE defined_in = 'database'`,
                `DROP INDEX IF EXISTS ${p}schedules_lane_next`,
                `DROP INDEX IF EXISTS ${p}schedules_next`,
                `DROP INDEX IF EXISTS ${p}schedules_problem`,
                `DROP INDEX IF EXISTS ${p}schedules_failed`,
                `DROP TABLE IF EXISTS ${p}schedule_job_ends`,
                `ALTER TABLE ${p}schedules
                    DROP COLUMN IF EXISTS last_job_status,
                    DROP COLUMN IF EXISTS last_job_finished_at,
                    DROP COLUMN IF EXISTS last_job_error,
                    DROP COLUMN IF EXISTS failed_jobs_in_a_row,
                    DROP COLUMN IF EXISTS last_end_at,
                    DROP COLUMN IF EXISTS firing_problem_reason,
                    DROP COLUMN IF EXISTS firing_problem_since,
                    DROP COLUMN IF EXISTS firing_problem_scheduled_at,
                    DROP COLUMN IF EXISTS firing_problem_tries,
                    DROP COLUMN IF EXISTS firing_problem_error`,
                `DROP TABLE IF EXISTS ${p}schedule_labels`,
                `ALTER TABLE ${p}schedules
                    DROP COLUMN IF EXISTS labels,
                    DROP COLUMN IF EXISTS pauses,
                    DROP COLUMN IF EXISTS resumed_at`,
                `DROP INDEX IF EXISTS ${p}schedules_firing`,
                `DROP TABLE IF EXISTS ${p}schedule_coverage`,
                `DROP TABLE IF EXISTS ${p}schedule_unfinished_jobs`,
                `DROP INDEX IF EXISTS ${p}schedules_lane_key`,
                `ALTER TABLE ${p}schedules ADD COLUMN IF NOT EXISTS spec varchar(512) COLLATE "C"`,
                `UPDATE ${p}schedules
                    SET spec = CASE
                            WHEN timing_cron IS NOT NULL THEN 'cron ' || timing_cron || ' ' || timing_time_zone
                            WHEN timing_every_ms IS NOT NULL THEN 'every ' || timing_every_ms
                            ELSE 'unknown'
                        END,
                        last_slot_at = COALESCE(last_slot_at, created_at)
                  WHERE spec IS NULL`,
                `ALTER TABLE ${p}schedules
                    ALTER COLUMN spec SET NOT NULL,
                    ALTER COLUMN last_slot_at SET NOT NULL,
                    DROP COLUMN IF EXISTS key,
                    DROP COLUMN IF EXISTS defined_in,
                    DROP COLUMN IF EXISTS timing_cron,
                    DROP COLUMN IF EXISTS timing_time_zone,
                    DROP COLUMN IF EXISTS timing_every_ms,
                    DROP COLUMN IF EXISTS every_from,
                    DROP COLUMN IF EXISTS payload,
                    DROP COLUMN IF EXISTS catch_up,
                    DROP COLUMN IF EXISTS overlap,
                    DROP COLUMN IF EXISTS jitter_ms,
                    DROP COLUMN IF EXISTS jitter_offset_ms,
                    DROP COLUMN IF EXISTS next_scheduled_at,
                    DROP COLUMN IF EXISTS fire_at,
                    DROP COLUMN IF EXISTS last_job_scheduled_at,
                    DROP COLUMN IF EXISTS last_job_late,
                    DROP COLUMN IF EXISTS definition_hash`,
            ],
        },
        {
            // The turns of lanes with fair groups and global limits (store/postgres_turns.js): a row per key that
            // several groups share, held by a turn while it decides, and the lanes that take turns on it. Then the
            // indexes of the waiting jobs of every lane. On a big table, build both CONCURRENTLY beforehand, by the
            // same text: the migration's transaction holds the table's lock while it builds. Its down drops all: the
            // turns start anew.
            id: '0015_limit_turns',
            version: '12.5.0',
            statements: [
                // kept_*: a slot of the key stays free for the job kept_for, while a process that could start it says
                // so (kept_seen_at). In the past, kept_until begins a pause
                `CREATE TABLE IF NOT EXISTS ${p}limit_turns (
                    limit_key varchar(255) COLLATE "C" NOT NULL PRIMARY KEY,
                    last_group varchar(255) COLLATE "C",
                    kept_for varchar(255) COLLATE "C",
                    kept_from timestamptz(6),
                    kept_until timestamptz(6),
                    kept_seen_at timestamptz(6),
                    used_at timestamptz(3) NOT NULL
                )`,
                // The lanes that take turns on the key. waits_since: the lane has due jobs that wait for it
                `CREATE TABLE IF NOT EXISTS ${p}limit_lanes (
                    limit_key varchar(255) COLLATE "C" NOT NULL,
                    lane varchar(128) COLLATE "C" NOT NULL,
                    waits_since timestamptz(6),
                    seen_at timestamptz(3) NOT NULL,
                    PRIMARY KEY (limit_key, lane)
                )`,
                // The places of the jobs of such lanes, by the key that they wait for (blocked_on), then by group.
                // Pending: the ready jobs ('') and those at the home of a key. Blocked: the line of a key. The odd
                // status: no other index fits their reads
                `CREATE INDEX IF NOT EXISTS ${p}jobs_places ON ${p}jobs
                    (lane, (COALESCE(blocked_on, '')), (${LINE_GROUP}), run_at, id) WHERE (status || '') = 'pending'`,
                `CREATE INDEX IF NOT EXISTS ${p}jobs_lines ON ${p}jobs
                    (blocked_on, lane, (${LINE_GROUP}), run_at, id) WHERE (status || '') = 'blocked'`,
            ],
            down: [
                `DROP INDEX IF EXISTS ${p}jobs_lines`,
                `DROP INDEX IF EXISTS ${p}jobs_places`,
                `DROP TABLE IF EXISTS ${p}limit_lanes`,
                `DROP TABLE IF EXISTS ${p}limit_turns`,
            ],
        },
    ];
}

/**
 * @param {string} p
 * @returns {string}
 */
export function postgresMigrationsTable(p) {
    return `CREATE TABLE IF NOT EXISTS ${p}migrations (
        id varchar(64) COLLATE "C" NOT NULL PRIMARY KEY,
        applied_at timestamptz(3) NOT NULL
    )`;
}
