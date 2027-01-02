// The schema of sqlane on MySQL 8.4+. MySQL commits each DDL statement, so a migration cut in the middle runs again
// from its start. Most statements can run again (IF NOT EXISTS, or a step run only if its index or column exists or
// is missing). The ALTER TABLE of 0005, 0007 and 0008 cannot: a crash after one, before its record, needs the id
// recorded by hand. Every down, and every up after 0008, can.

/** IDs, names, keys, tokens: ASCII, compared byte by byte (case-sensitive, like PostgreSQL). */
const ASCII = 'CHARACTER SET ascii COLLATE ascii_bin';

/**
 * @param {string} p The table prefix.
 * @returns {import('../migrations.js').Migration[]}
 */
export function mysqlMigrations(p) {
    return [
        {
            id: '0001_initial',
            version: '0.1.0',
            statements: [
                `CREATE TABLE IF NOT EXISTS ${p}jobs (
                    id VARCHAR(255) ${ASCII} NOT NULL,
                    job_name VARCHAR(128) ${ASCII} NOT NULL,
                    status VARCHAR(16) ${ASCII} NOT NULL,
                    run_at DATETIME(3) NOT NULL,
                    attempts INT NOT NULL DEFAULT 0,
                    max_attempts INT NOT NULL,
                    stalls INT NOT NULL DEFAULT 0,
                    max_stalls INT NOT NULL,
                    mutex_keys JSON NULL,
                    enqueue_token VARCHAR(26) ${ASCII} NOT NULL,
                    lock_token VARCHAR(26) ${ASCII} NULL,
                    locked_by VARCHAR(255) NULL,
                    locked_until DATETIME(3) NULL,
                    timed_out_at DATETIME(3) NULL,
                    last_error JSON NULL,
                    completed_retention_ms BIGINT NOT NULL,
                    failed_retention_ms BIGINT NOT NULL,
                    failure_job VARCHAR(128) ${ASCII} NULL,
                    created_at DATETIME(3) NOT NULL,
                    started_at DATETIME(3) NULL,
                    finished_at DATETIME(3) NULL,
                    expires_at DATETIME(3) NULL,
                    updated_at DATETIME(3) NOT NULL,
                    PRIMARY KEY (id),
                    KEY ${p}jobs_status_name_run_at (status, job_name, run_at),
                    KEY ${p}jobs_expires_at (expires_at),
                    CONSTRAINT ${p}jobs_status CHECK (status IN ('pending', 'running', 'completed', 'failed'))
                ) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin`,
                `CREATE TABLE IF NOT EXISTS ${p}payloads (
                    id VARCHAR(255) ${ASCII} NOT NULL,
                    payload JSON NOT NULL,
                    PRIMARY KEY (id)
                ) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin`,
                `CREATE TABLE IF NOT EXISTS ${p}mutexes (
                    mutex_key VARCHAR(255) ${ASCII} NOT NULL,
                    job_id VARCHAR(255) ${ASCII} NOT NULL,
                    lock_token VARCHAR(26) ${ASCII} NOT NULL,
                    held_until DATETIME(3) NULL,
                    created_at DATETIME(3) NOT NULL,
                    PRIMARY KEY (mutex_key),
                    KEY ${p}mutexes_job_id (job_id)
                ) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin`,
            ],
        },
        {
            // The FIFO of a mutex key, and the wake after its release, read the pending jobs of a key in order: a row
            // per key of each pending job. A claim deletes the rows of its jobs, a return to pending adds them again.
            id: '0002_job_keys',
            version: '3.0.0',
            statements: [
                `CREATE TABLE IF NOT EXISTS ${p}job_keys (
                    mutex_key VARCHAR(255) ${ASCII} NOT NULL,
                    run_at DATETIME(3) NOT NULL,
                    job_id VARCHAR(255) ${ASCII} NOT NULL,
                    job_name VARCHAR(128) ${ASCII} NOT NULL,
                    PRIMARY KEY (mutex_key, run_at, job_id),
                    KEY ${p}job_keys_job_id (job_id)
                ) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin`,
                `INSERT INTO ${p}job_keys (mutex_key, run_at, job_id, job_name)
                SELECT k.mutex_key, j.run_at, j.id, j.job_name FROM ${p}jobs j, JSON_TABLE(j.mutex_keys, '$[*]' COLUMNS (
                        mutex_key VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin PATH '$'
                    )) AS k
                 WHERE j.status = 'pending'
                ON DUPLICATE KEY UPDATE job_id = job_id`,
            ],
        },
        {
            // The cursor of each schedule: its last decided slot. Needed only with schedules. The id is the same on
            // every dialect: it skips 0003, which only PostgreSQL has.
            id: '0004_schedules',
            version: '4.0.0',
            statements: [
                `CREATE TABLE IF NOT EXISTS ${p}schedules (
                    id VARCHAR(255) ${ASCII} NOT NULL,
                    job_name VARCHAR(128) ${ASCII} NOT NULL,
                    spec VARCHAR(512) ${ASCII} NOT NULL,
                    last_slot_at DATETIME(3) NOT NULL,
                    last_job_id VARCHAR(255) ${ASCII} NULL,
                    created_at DATETIME(3) NOT NULL,
                    updated_at DATETIME(3) NOT NULL,
                    PRIMARY KEY (id)
                ) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin`,
            ],
        },
        {
            // 6.0: global concurrency limits replace mutex keys. A job's keys get their maxes; a job with a full key
            // is `blocked` on it, out of the due jobs, until a release of the key. One statement: atomic.
            id: '0005_concurrency_limits',
            version: '6.0.0',
            statements: [
                `ALTER TABLE ${p}jobs
                    DROP CONSTRAINT ${p}jobs_status,
                    ADD CONSTRAINT ${p}jobs_states
                        CHECK (status IN ('pending', 'blocked', 'running', 'completed', 'failed')),
                    RENAME COLUMN mutex_keys TO limit_keys,
                    ADD COLUMN limit_maxes JSON NULL AFTER limit_keys,
                    ADD COLUMN blocked_on VARCHAR(255) ${ASCII} NULL,
                    ADD KEY ${p}jobs_blocked (status, blocked_on, run_at, id)`,
            ],
        },
        {
            // A mutex key of 5.x gets the max 1; its hold becomes slot 0 of its key. The job_keys and their FIFO go.
            id: '0006_concurrency_slots',
            version: '6.0.0',
            statements: [
                `CREATE TABLE IF NOT EXISTS ${p}concurrency_slots (
                    limit_key VARCHAR(255) ${ASCII} NOT NULL,
                    slot INT NOT NULL,
                    job_id VARCHAR(255) ${ASCII} NOT NULL,
                    lock_token VARCHAR(26) ${ASCII} NOT NULL,
                    held_until DATETIME(3) NULL,
                    created_at DATETIME(3) NOT NULL,
                    PRIMARY KEY (limit_key, slot),
                    KEY ${p}concurrency_slots_job_id (job_id)
                ) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin`,
                `UPDATE ${p}jobs
                    SET limit_maxes = CONCAT('[', SUBSTRING(REPEAT(',1', JSON_LENGTH(limit_keys)), 2), ']')
                  WHERE limit_keys IS NOT NULL AND limit_maxes IS NULL`,
                `INSERT INTO ${p}concurrency_slots (limit_key, slot, job_id, lock_token, held_until, created_at)
                SELECT mutex_key, 0, job_id, lock_token, held_until, created_at FROM ${p}mutexes
                ON DUPLICATE KEY UPDATE slot = slot`,
                `DROP TABLE IF EXISTS ${p}job_keys`,
                `DROP TABLE IF EXISTS ${p}mutexes`,
            ],
        },
        {
            // Rate limits: the next allowed start of each rate key (its theoretical arrival time, GCRA), in µs; the
            // rate keys of a job, frozen at enqueue with their settings, as a JSON array sorted by key. The ALTER TABLE
            // comes last: MySQL has no ADD COLUMN IF NOT EXISTS, and a run cut after it fails on the column.
            id: '0007_rate_limits',
            version: '6.0.0',
            statements: [
                `CREATE TABLE IF NOT EXISTS ${p}rate_limits (
                    limit_key VARCHAR(255) ${ASCII} NOT NULL,
                    tat DATETIME(6) NOT NULL,
                    PRIMARY KEY (limit_key),
                    -- The sweep deletes the rows whose tat passed
                    KEY ${p}rate_limits_tat (tat)
                ) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin`,
                `ALTER TABLE ${p}jobs ADD COLUMN rate_limits JSON NULL AFTER limit_maxes`,
            ],
        },
        {
            // sqlane.jobs.list(): the jobs of a name, newest first, by enqueue time then id. One statement: atomic
            // (MySQL has no ADD KEY IF NOT EXISTS). Online: inserts and updates go on while it builds.
            id: '0008_job_list',
            version: '7.1.0',
            statements: [`ALTER TABLE ${p}jobs ADD KEY ${p}jobs_list (job_name, created_at, id)`],
            // No DROP KEY IF EXISTS on MySQL: a run cut after the drop runs again
            down: [{
                ifIndexExists: [`${p}jobs`, `${p}jobs_list`],
                sql: `ALTER TABLE ${p}jobs DROP KEY ${p}jobs_list`,
            }],
        },
        {
            // 9.0: the kind of a job is its lane. Renames only: metadata, no copy of the table. A step runs only if
            // its old column exists: a run cut between the two ALTER TABLE runs again.
            id: '0009_lanes',
            version: '9.0.0',
            statements: [
                {
                    ifColumnExists: [`${p}jobs`, 'job_name'],
                    sql: `ALTER TABLE ${p}jobs RENAME COLUMN job_name TO lane, RENAME COLUMN failure_job TO failure_lane,
                        RENAME INDEX ${p}jobs_status_name_run_at TO ${p}jobs_status_lane_run_at`,
                },
                {
                    ifColumnExists: [`${p}schedules`, 'job_name'],
                    sql: `ALTER TABLE ${p}schedules RENAME COLUMN job_name TO lane`,
                },
            ],
            down: [
                {
                    ifColumnExists: [`${p}jobs`, 'lane'],
                    sql: `ALTER TABLE ${p}jobs RENAME COLUMN lane TO job_name, RENAME COLUMN failure_lane TO failure_job,
                        RENAME INDEX ${p}jobs_status_lane_run_at TO ${p}jobs_status_name_run_at`,
                },
                {
                    ifColumnExists: [`${p}schedules`, 'lane'],
                    sql: `ALTER TABLE ${p}schedules RENAME COLUMN lane TO job_name`,
                },
            ],
        },
        {
            // 10.0: the global pauses. A row of paused_lanes holds its lane in every process; a schedule with a
            // paused_at fires in none. The column is a step of its own, run only if missing: MySQL has no ADD COLUMN IF
            // NOT EXISTS, and a run cut after it runs again. Its down drops both: the paused lanes and schedules run
            // again.
            id: '0010_pause',
            version: '10.0.0',
            statements: [
                `CREATE TABLE IF NOT EXISTS ${p}paused_lanes (
                    lane VARCHAR(128) ${ASCII} NOT NULL,
                    paused_at DATETIME(3) NOT NULL,
                    PRIMARY KEY (lane)
                ) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin`,
                {
                    unlessColumnExists: [`${p}schedules`, 'paused_at'],
                    sql: `ALTER TABLE ${p}schedules ADD COLUMN paused_at DATETIME(3) NULL`,
                },
            ],
            down: [
                `DROP TABLE IF EXISTS ${p}paused_lanes`,
                {
                    ifColumnExists: [`${p}schedules`, 'paused_at'],
                    sql: `ALTER TABLE ${p}schedules DROP COLUMN paused_at`,
                },
            ],
        },
        {
            // 10.1: the fair groups. Two steps, each run only while the catalog lacks its part: the column first (a
            // nullable column at the end: INSTANT, no rebuild), then the index that the claim of a grouped lane
            // reads (in place, the table stays writable). One ALTER with both would rebuild the table. The index is
            // not partial: it costs every insert and status change of every lane. Its down drops both: the groups are
            // lost.
            id: '0011_fair_groups',
            version: '10.1.0',
            statements: [
                {
                    unlessColumnExists: [`${p}jobs`, 'fair_group'],
                    sql: `ALTER TABLE ${p}jobs ADD COLUMN fair_group VARCHAR(255) ${ASCII} NULL`,
                },
                {
                    unlessIndexExists: [`${p}jobs`, `${p}jobs_status_lane_group`],
                    sql: `ALTER TABLE ${p}jobs ADD KEY ${p}jobs_status_lane_group (status, lane, fair_group, run_at, id)`,
                },
            ],
            down: [
                {
                    ifIndexExists: [`${p}jobs`, `${p}jobs_status_lane_group`],
                    sql: `ALTER TABLE ${p}jobs DROP KEY ${p}jobs_status_lane_group`,
                },
                {
                    ifColumnExists: [`${p}jobs`, 'fair_group'],
                    sql: `ALTER TABLE ${p}jobs DROP COLUMN fair_group`,
                },
            ],
        },
        {
            // 11.0: the replies. The addresses in a table of their own, one row per job that ever held one, with the
            // list of a reply lane by enqueue time (the created_at of its job): no index on the jobs. Then the lane of
            // the address that a job holds now, a step run only while the column is missing (a nullable column at the
            // end: INSTANT, no rebuild). Its down drops both: the addresses are lost, the jobs never reply.
            id: '0012_replies',
            version: '11.0.0',
            statements: [
                `CREATE TABLE IF NOT EXISTS ${p}replies (
                    id VARCHAR(255) ${ASCII} NOT NULL,
                    reply_lane VARCHAR(128) ${ASCII} NOT NULL,
                    correlation JSON NOT NULL,
                    request_job_id VARCHAR(255) ${ASCII} NOT NULL,
                    request_lane VARCHAR(128) ${ASCII} NOT NULL,
                    reply_count INT NOT NULL,
                    max_attempts INT NOT NULL,
                    max_stalls INT NOT NULL,
                    completed_retention_ms BIGINT NOT NULL,
                    failed_retention_ms BIGINT NOT NULL,
                    forwarded_to_job_id VARCHAR(255) ${ASCII} NULL,
                    last_reply_job_id VARCHAR(255) ${ASCII} NULL,
                    created_at DATETIME(3) NOT NULL,
                    PRIMARY KEY (id),
                    KEY ${p}replies_lane (reply_lane, created_at, id)
                ) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin`,
                {
                    unlessColumnExists: [`${p}jobs`, 'reply_lane'],
                    sql: `ALTER TABLE ${p}jobs ADD COLUMN reply_lane VARCHAR(128) ${ASCII} NULL`,
                },
            ],
            down: [
                `DROP TABLE IF EXISTS ${p}replies`,
                {
                    ifColumnExists: [`${p}jobs`, 'reply_lane'],
                    sql: `ALTER TABLE ${p}jobs DROP COLUMN reply_lane`,
                },
            ],
        },
        {
            // 11.0: the progress of a run, one row per job whose run wrote one, seen only while the run that wrote it
            // holds the job (its lock_token). Its down drops it: the progress is lost.
            id: '0013_progress',
            version: '11.0.0',
            statements: [
                `CREATE TABLE IF NOT EXISTS ${p}progress (
                    id VARCHAR(255) ${ASCII} NOT NULL,
                    lock_token VARCHAR(26) ${ASCII} NOT NULL,
                    value JSON NOT NULL,
                    updated_at DATETIME(3) NOT NULL,
                    PRIMARY KEY (id)
                ) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin`,
            ],
            down: [`DROP TABLE IF EXISTS ${p}progress`],
        },
        {
            // 11.0: schedules stored as data. The row of a schedule holds its key, its definition (for a
            // code-defined one, a copy that its runners write), its next time and its last job. The 10.x rows are
            // converted: the key from the id, the timing from the spec ('unknown': none), a keyless 9.x row
            // deleted (inert). Then the unfinished jobs of each schedule (for `overlap: 'prevent'`), filled from
            // the jobs with the id of a scheduled time, and the coverage of each scope: when runners fired it.
            // Each step runs again after a cut run: its guard, or a WHERE that matches nothing the second time.
            // Its down puts the spec back from the timing, 'unknown' without one.
            id: '0014_schedules_as_data',
            version: '11.0.0',
            statements: [
                {
                    unlessColumnExists: [`${p}schedules`, 'key'],
                    sql: `ALTER TABLE ${p}schedules
                    ADD COLUMN \`key\` VARCHAR(64) ${ASCII} NULL,
                    ADD COLUMN defined_in VARCHAR(8) ${ASCII} NOT NULL DEFAULT 'code',
                    ADD COLUMN timing_cron VARCHAR(256) ${ASCII} NULL,
                    ADD COLUMN timing_time_zone VARCHAR(64) ${ASCII} NULL,
                    ADD COLUMN timing_every_ms BIGINT NULL,
                    ADD COLUMN every_from DATETIME(3) NULL,
                    ADD COLUMN payload JSON NULL,
                    ADD COLUMN catch_up VARCHAR(8) ${ASCII} NOT NULL DEFAULT 'latest',
                    ADD COLUMN overlap VARCHAR(8) ${ASCII} NOT NULL DEFAULT 'allow',
                    ADD COLUMN jitter_ms BIGINT NULL,
                    ADD COLUMN jitter_offset_ms BIGINT NOT NULL DEFAULT 0,
                    ADD COLUMN next_scheduled_at DATETIME(3) NULL,
                    ADD COLUMN fire_at DATETIME(3) NULL,
                    ADD COLUMN last_job_scheduled_at DATETIME(3) NULL,
                    ADD COLUMN last_job_late BOOLEAN NULL,
                    ADD COLUMN definition_hash VARCHAR(64) ${ASCII} NULL,
                    MODIFY last_slot_at DATETIME(3) NULL`,
                },
                {
                    ifColumnExists: [`${p}schedules`, 'spec'],
                    sql: `DELETE FROM ${p}schedules WHERE LOCATE(':', id) = 0`,
                },
                {
                    ifColumnExists: [`${p}schedules`, 'spec'],
                    sql: `UPDATE ${p}schedules
                        SET \`key\` = SUBSTRING(id, LOCATE(':', id) + 1),
                            timing_time_zone = CASE WHEN spec LIKE 'cron %' THEN SUBSTRING_INDEX(spec, ' ', -1) END,
                            timing_cron = CASE WHEN spec LIKE 'cron %'
                                THEN SUBSTRING(spec, 6, CHAR_LENGTH(spec) - 6 - CHAR_LENGTH(SUBSTRING_INDEX(spec, ' ', -1)))
                            END,
                            timing_every_ms = CASE WHEN spec REGEXP '^every [0-9]+$' THEN CAST(SUBSTRING(spec, 7) AS UNSIGNED) END,
                            every_from = CASE WHEN spec REGEXP '^every [0-9]+$' THEN '1970-01-01' END
                      WHERE \`key\` IS NULL`,
                },
                {
                    unlessIndexExists: [`${p}schedules`, `${p}schedules_lane_key`],
                    sql: `ALTER TABLE ${p}schedules MODIFY \`key\` VARCHAR(64) ${ASCII} NOT NULL,
                        ADD UNIQUE KEY ${p}schedules_lane_key (lane, \`key\`)`,
                },
                {
                    ifColumnExists: [`${p}schedules`, 'spec'],
                    sql: `ALTER TABLE ${p}schedules DROP COLUMN spec`,
                },
                `CREATE TABLE IF NOT EXISTS ${p}schedule_unfinished_jobs (
                    lane VARCHAR(128) ${ASCII} NOT NULL,
                    schedule_key VARCHAR(64) ${ASCII} NOT NULL,
                    job_id VARCHAR(255) ${ASCII} NOT NULL,
                    PRIMARY KEY (lane, schedule_key, job_id)
                ) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin`,
                `CREATE TABLE IF NOT EXISTS ${p}schedule_coverage (
                    lane VARCHAR(128) ${ASCII} NOT NULL,
                    scope VARCHAR(64) ${ASCII} NOT NULL,
                    covered_since DATETIME(3) NOT NULL,
                    last_fired_at DATETIME(3) NULL,
                    PRIMARY KEY (lane, scope)
                ) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin`,
                // The id of a scheduled time: <lane>:schedule:<key>:<ISO time>, the key between them
                `INSERT IGNORE INTO ${p}schedule_unfinished_jobs (lane, schedule_key, job_id)
                 SELECT lane, SUBSTRING(id, CHAR_LENGTH(lane) + 11, CHAR_LENGTH(id) - CHAR_LENGTH(lane) - 35), id
                   FROM ${p}jobs
                  WHERE status IN ('pending', 'blocked', 'running')
                    AND LEFT(id, CHAR_LENGTH(lane) + 10) = CONCAT(lane, ':schedule:')
                    AND CHAR_LENGTH(id) > CHAR_LENGTH(lane) + 35
                    AND id REGEXP ':[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$'`,
                // The token of the last write of a row by sqlane.schedules: the write reads back its own rows. And
                // the fire of the database-defined schedules of a lane: its due rows, the soonest first
                {
                    unlessColumnExists: [`${p}schedules`, 'write_token'],
                    sql: `ALTER TABLE ${p}schedules ADD COLUMN write_token VARCHAR(26) ${ASCII} NULL`,
                },
                {
                    unlessIndexExists: [`${p}schedules`, `${p}schedules_firing`],
                    sql: `ALTER TABLE ${p}schedules ADD KEY ${p}schedules_firing (defined_in, lane, fire_at)`,
                },
                // The labels and the pause reasons of a schedule, in its row: a write reads them under the row's
                // lock. The labels again in their own table, by name and value: the index of `matching` and of the
                // list's filter (a value compared byte by byte, trailing spaces too). A resume's time: no scheduled
                // time at or before it fires
                {
                    unlessColumnExists: [`${p}schedules`, 'labels'],
                    sql: `ALTER TABLE ${p}schedules ADD COLUMN labels JSON NULL, ADD COLUMN pauses JSON NULL,
                        ADD COLUMN resumed_at DATETIME(3) NULL`,
                },
                `CREATE TABLE IF NOT EXISTS ${p}schedule_labels (
                    lane VARCHAR(128) ${ASCII} NOT NULL,
                    schedule_key VARCHAR(64) ${ASCII} NOT NULL,
                    name VARCHAR(64) ${ASCII} NOT NULL,
                    value VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
                    PRIMARY KEY (lane, schedule_key, name),
                    KEY ${p}schedule_labels_value (name, value, lane, schedule_key)
                ) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin`,
                // A schedule that 10.x paused: the reason 'paused_globally', from its pause time
                `UPDATE ${p}schedules
                    SET pauses = JSON_ARRAY(JSON_OBJECT('reason', 'paused_globally',
                            'pausedAt', TIMESTAMPDIFF(MICROSECOND, '1970-01-01', paused_at) DIV 1000)),
                        next_scheduled_at = NULL, fire_at = NULL
                  WHERE paused_at IS NOT NULL AND pauses IS NULL`,
                // Health: the end of the last job (its status and error after its row is deleted), the failures in
                // a row since the last completion, in the order of their ends, and why runners do not add the jobs
                {
                    unlessColumnExists: [`${p}schedules`, 'failed_jobs_in_a_row'],
                    sql: `ALTER TABLE ${p}schedules
                        ADD COLUMN last_job_status VARCHAR(16) ${ASCII} NULL,
                        ADD COLUMN last_job_finished_at DATETIME(3) NULL,
                        ADD COLUMN last_job_error JSON NULL,
                        ADD COLUMN failed_jobs_in_a_row INT NOT NULL DEFAULT 0,
                        ADD COLUMN last_end_at DATETIME(3) NULL,
                        ADD COLUMN firing_problem_reason VARCHAR(16) ${ASCII} NULL,
                        ADD COLUMN firing_problem_since DATETIME(3) NULL,
                        ADD COLUMN firing_problem_scheduled_at DATETIME(3) NULL,
                        ADD COLUMN firing_problem_tries INT NULL,
                        ADD COLUMN firing_problem_error JSON NULL`,
                },
                // The ends of jobs whose schedule row was locked at their end: a sweep folds them into the row
                `CREATE TABLE IF NOT EXISTS ${p}schedule_job_ends (
                    id BIGINT NOT NULL AUTO_INCREMENT,
                    lane VARCHAR(128) ${ASCII} NOT NULL,
                    schedule_key VARCHAR(64) ${ASCII} NOT NULL,
                    job_id VARCHAR(255) ${ASCII} NOT NULL,
                    scheduled_at DATETIME(3) NOT NULL,
                    outcome VARCHAR(16) ${ASCII} NOT NULL,
                    ended_at DATETIME(3) NOT NULL,
                    error JSON NULL,
                    PRIMARY KEY (id),
                    KEY ${p}schedule_job_ends_schedule (lane, schedule_key, ended_at)
                ) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin`,
                // The list's filters and orders: failing, with a firing problem, by the next time (overdue too: a
                // fire_at is never before its next_scheduled_at)
                {
                    unlessIndexExists: [`${p}schedules`, `${p}schedules_failed`],
                    sql: `ALTER TABLE ${p}schedules ADD KEY ${p}schedules_failed (failed_jobs_in_a_row),
                        ADD KEY ${p}schedules_problem (firing_problem_reason),
                        ADD KEY ${p}schedules_next (next_scheduled_at, lane, \`key\`),
                        ADD KEY ${p}schedules_lane_next (lane, next_scheduled_at, \`key\`)`,
                },
            ],
            down: [
                // 10.x has no database-defined schedule: its rows would come back as code-defined ones that no code
                // defines. Their labels, ends and coverage go with the tables below; jobs already added stay. A cut
                // run runs again: the column may be gone
                {
                    ifColumnExists: [`${p}schedules`, 'defined_in'],
                    sql: `DELETE FROM ${p}schedules WHERE defined_in = 'database'`,
                },
                {
                    ifIndexExists: [`${p}schedules`, `${p}schedules_failed`],
                    sql: `ALTER TABLE ${p}schedules DROP KEY ${p}schedules_failed, DROP KEY ${p}schedules_problem,
                        DROP KEY ${p}schedules_next, DROP KEY ${p}schedules_lane_next`,
                },
                `DROP TABLE IF EXISTS ${p}schedule_job_ends`,
                {
                    ifColumnExists: [`${p}schedules`, 'failed_jobs_in_a_row'],
                    sql: `ALTER TABLE ${p}schedules DROP COLUMN last_job_status, DROP COLUMN last_job_finished_at,
                        DROP COLUMN last_job_error, DROP COLUMN failed_jobs_in_a_row, DROP COLUMN last_end_at,
                        DROP COLUMN firing_problem_reason, DROP COLUMN firing_problem_since,
                        DROP COLUMN firing_problem_scheduled_at, DROP COLUMN firing_problem_tries,
                        DROP COLUMN firing_problem_error`,
                },
                `DROP TABLE IF EXISTS ${p}schedule_labels`,
                {
                    ifColumnExists: [`${p}schedules`, 'labels'],
                    sql: `ALTER TABLE ${p}schedules DROP COLUMN labels, DROP COLUMN pauses, DROP COLUMN resumed_at`,
                },
                {
                    ifIndexExists: [`${p}schedules`, `${p}schedules_firing`],
                    sql: `ALTER TABLE ${p}schedules DROP KEY ${p}schedules_firing`,
                },
                {
                    ifColumnExists: [`${p}schedules`, 'write_token'],
                    sql: `ALTER TABLE ${p}schedules DROP COLUMN write_token`,
                },
                `DROP TABLE IF EXISTS ${p}schedule_coverage`,
                `DROP TABLE IF EXISTS ${p}schedule_unfinished_jobs`,
                {
                    ifIndexExists: [`${p}schedules`, `${p}schedules_lane_key`],
                    sql: `ALTER TABLE ${p}schedules DROP KEY ${p}schedules_lane_key`,
                },
                {
                    unlessColumnExists: [`${p}schedules`, 'spec'],
                    sql: `ALTER TABLE ${p}schedules ADD COLUMN spec VARCHAR(512) ${ASCII} NULL`,
                },
                {
                    ifColumnExists: [`${p}schedules`, 'key'],
                    sql: `UPDATE ${p}schedules
                        SET spec = CASE
                                WHEN timing_cron IS NOT NULL THEN CONCAT('cron ', timing_cron, ' ', timing_time_zone)
                                WHEN timing_every_ms IS NOT NULL THEN CONCAT('every ', timing_every_ms)
                                ELSE 'unknown'
                            END,
                            last_slot_at = COALESCE(last_slot_at, created_at)
                      WHERE spec IS NULL`,
                },
                {
                    ifColumnExists: [`${p}schedules`, 'key'],
                    sql: `ALTER TABLE ${p}schedules
                        MODIFY spec VARCHAR(512) ${ASCII} NOT NULL,
                        MODIFY last_slot_at DATETIME(3) NOT NULL,
                        DROP COLUMN \`key\`,
                        DROP COLUMN defined_in,
                        DROP COLUMN timing_cron,
                        DROP COLUMN timing_time_zone,
                        DROP COLUMN timing_every_ms,
                        DROP COLUMN every_from,
                        DROP COLUMN payload,
                        DROP COLUMN catch_up,
                        DROP COLUMN overlap,
                        DROP COLUMN jitter_ms,
                        DROP COLUMN jitter_offset_ms,
                        DROP COLUMN next_scheduled_at,
                        DROP COLUMN fire_at,
                        DROP COLUMN last_job_scheduled_at,
                        DROP COLUMN last_job_late,
                        DROP COLUMN definition_hash`,
                },
            ],
        },
        {
            // The turns of lanes with fair groups and global limits (store/mysql_turns.js): a row per key that several
            // groups share, held by a turn while it decides, and the lanes that take turns on it. Then the index of the
            // waiting jobs by key, lane and group. It is not partial, but only a job that waits for a key changes its
            // entry: the others add one, at the enqueue. In place, the table stays writable.
            id: '0015_limit_turns',
            version: '12.5.0',
            statements: [
                `CREATE TABLE IF NOT EXISTS ${p}limit_turns (
                    limit_key VARCHAR(255) ${ASCII} NOT NULL,
                    last_group VARCHAR(255) ${ASCII} NULL,
                    kept_for VARCHAR(255) ${ASCII} NULL,
                    kept_from DATETIME(6) NULL,
                    kept_until DATETIME(6) NULL,
                    kept_seen_at DATETIME(6) NULL,
                    used_at DATETIME(3) NOT NULL,
                    PRIMARY KEY (limit_key)
                ) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin`,
                `CREATE TABLE IF NOT EXISTS ${p}limit_lanes (
                    limit_key VARCHAR(255) ${ASCII} NOT NULL,
                    lane VARCHAR(128) ${ASCII} NOT NULL,
                    waits_since DATETIME(6) NULL,
                    seen_at DATETIME(3) NOT NULL,
                    PRIMARY KEY (limit_key, lane)
                ) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin`,
                {
                    unlessIndexExists: [`${p}jobs`, `${p}jobs_places`],
                    sql: `ALTER TABLE ${p}jobs ADD KEY ${p}jobs_places (blocked_on, lane, fair_group, run_at, id)`,
                },
            ],
            down: [
                // Old versions unblock the waiting jobs by jobs_blocked: they stay as they are
                {
                    ifIndexExists: [`${p}jobs`, `${p}jobs_places`],
                    sql: `ALTER TABLE ${p}jobs DROP KEY ${p}jobs_places`,
                },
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
export function mysqlMigrationsTable(p) {
    return `CREATE TABLE IF NOT EXISTS ${p}migrations (
        id VARCHAR(64) ${ASCII} NOT NULL,
        applied_at DATETIME(3) NOT NULL,
        PRIMARY KEY (id)
    ) ENGINE = InnoDB`;
}
