// What this version's migrations create, per dialect, for findSchemaProblems(): the tables (`<p>migrations` left
// out), their columns and their indexes, by name, each with the migration that gives it this name and definition.
// Written by hand from the migrations: the test of a fresh and of an upgraded schema on every server checks it.

/**
 * @typedef {object} ExpectedTable
 * @property {string} migration The id of the migration that gives it this name and definition: also that of its
 *     columns and indexes, unless they name one.
 * @property {[name: string, type: string, notNull: boolean, migration?: string][]} columns The type as the catalog
 *     reports it (MySQL `COLUMN_TYPE` without display widths, PostgreSQL `format_type`), with ` collate <name>` where
 *     the migration sets one.
 * @property {[name: string, definition: string, migration?: string][]} indexes The name without the prefix (MySQL's
 *     primary key: `PRIMARY`); the definition as `readIndexes` writes it.
 */

const LIMITS = '0005_concurrency_limits';
const LANES = '0009_lanes';
const PAUSE = '0010_pause';
const FAIR_GROUPS = '0011_fair_groups';
const REPLIES = '0012_replies';
const PROGRESS = '0013_progress';
const SCHEDULES = '0014_schedules_as_data';
const LIMIT_TURNS = '0015_limit_turns';
const ASCII = ' collate ascii_bin';

/** @type {Record<string, ExpectedTable>} MySQL; MariaDB with its JSON as `longtext` */
const MYSQL = {
    jobs: {
        migration: '0001_initial',
        columns: [
            ['id', `varchar(255)${ASCII}`, true],
            ['lane', `varchar(128)${ASCII}`, true, LANES],
            ['status', `varchar(16)${ASCII}`, true],
            ['run_at', 'datetime(3)', true],
            ['attempts', 'int', true],
            ['max_attempts', 'int', true],
            ['stalls', 'int', true],
            ['max_stalls', 'int', true],
            ['limit_keys', 'json', false, LIMITS],
            ['limit_maxes', 'json', false, LIMITS],
            ['enqueue_token', `varchar(26)${ASCII}`, true],
            ['lock_token', `varchar(26)${ASCII}`, false],
            ['locked_by', 'varchar(255)', false],
            ['locked_until', 'datetime(3)', false],
            ['timed_out_at', 'datetime(3)', false],
            ['last_error', 'json', false],
            ['completed_retention_ms', 'bigint', true],
            ['failed_retention_ms', 'bigint', true],
            ['failure_lane', `varchar(128)${ASCII}`, false, LANES],
            ['created_at', 'datetime(3)', true],
            ['started_at', 'datetime(3)', false],
            ['finished_at', 'datetime(3)', false],
            ['expires_at', 'datetime(3)', false],
            ['updated_at', 'datetime(3)', true],
            ['blocked_on', `varchar(255)${ASCII}`, false, LIMITS],
            ['rate_limits', 'json', false, '0007_rate_limits'],
            ['fair_group', `varchar(255)${ASCII}`, false, FAIR_GROUPS],
            ['reply_lane', `varchar(128)${ASCII}`, false, REPLIES],
        ],
        indexes: [
            ['PRIMARY', 'unique (id)'],
            ['jobs_status_lane_run_at', '(status, lane, run_at)', LANES],
            ['jobs_expires_at', '(expires_at)'],
            ['jobs_blocked', '(status, blocked_on, run_at, id)', LIMITS],
            ['jobs_list', '(lane, created_at, id)', LANES],
            ['jobs_status_lane_group', '(status, lane, fair_group, run_at, id)', FAIR_GROUPS],
            ['jobs_places', '(blocked_on, lane, fair_group, run_at, id)', LIMIT_TURNS],
        ],
    },
    payloads: {
        migration: '0001_initial',
        columns: [['id', `varchar(255)${ASCII}`, true], ['payload', 'json', true]],
        indexes: [['PRIMARY', 'unique (id)']],
    },
    schedules: {
        migration: '0004_schedules',
        columns: [
            ['id', `varchar(255)${ASCII}`, true],
            ['lane', `varchar(128)${ASCII}`, true, LANES],
            ['last_slot_at', 'datetime(3)', false, SCHEDULES],
            ['last_job_id', `varchar(255)${ASCII}`, false],
            ['created_at', 'datetime(3)', true],
            ['updated_at', 'datetime(3)', true],
            ['paused_at', 'datetime(3)', false, PAUSE],
            ['key', `varchar(64)${ASCII}`, true, SCHEDULES],
            ['defined_in', `varchar(8)${ASCII}`, true, SCHEDULES],
            ['timing_cron', `varchar(256)${ASCII}`, false, SCHEDULES],
            ['timing_time_zone', `varchar(64)${ASCII}`, false, SCHEDULES],
            ['timing_every_ms', 'bigint', false, SCHEDULES],
            ['every_from', 'datetime(3)', false, SCHEDULES],
            ['payload', 'json', false, SCHEDULES],
            ['catch_up', `varchar(8)${ASCII}`, true, SCHEDULES],
            ['overlap', `varchar(8)${ASCII}`, true, SCHEDULES],
            ['jitter_ms', 'bigint', false, SCHEDULES],
            ['jitter_offset_ms', 'bigint', true, SCHEDULES],
            ['next_scheduled_at', 'datetime(3)', false, SCHEDULES],
            ['fire_at', 'datetime(3)', false, SCHEDULES],
            ['last_job_scheduled_at', 'datetime(3)', false, SCHEDULES],
            ['last_job_late', 'tinyint', false, SCHEDULES],
            ['definition_hash', `varchar(64)${ASCII}`, false, SCHEDULES],
            ['write_token', `varchar(26)${ASCII}`, false, SCHEDULES],
            ['labels', 'json', false, SCHEDULES],
            ['pauses', 'json', false, SCHEDULES],
            ['resumed_at', 'datetime(3)', false, SCHEDULES],
            ['last_job_status', `varchar(16)${ASCII}`, false, SCHEDULES],
            ['last_job_finished_at', 'datetime(3)', false, SCHEDULES],
            ['last_job_error', 'json', false, SCHEDULES],
            ['failed_jobs_in_a_row', 'int', true, SCHEDULES],
            ['last_end_at', 'datetime(3)', false, SCHEDULES],
            ['firing_problem_reason', `varchar(16)${ASCII}`, false, SCHEDULES],
            ['firing_problem_since', 'datetime(3)', false, SCHEDULES],
            ['firing_problem_scheduled_at', 'datetime(3)', false, SCHEDULES],
            ['firing_problem_tries', 'int', false, SCHEDULES],
            ['firing_problem_error', 'json', false, SCHEDULES],
        ],
        indexes: [
            ['PRIMARY', 'unique (id)'],
            ['schedules_lane_key', 'unique (lane, key)', SCHEDULES],
            ['schedules_firing', '(defined_in, lane, fire_at)', SCHEDULES],
            ['schedules_failed', '(failed_jobs_in_a_row)', SCHEDULES],
            ['schedules_problem', '(firing_problem_reason)', SCHEDULES],
            ['schedules_next', '(next_scheduled_at, lane, key)', SCHEDULES],
            ['schedules_lane_next', '(lane, next_scheduled_at, key)', SCHEDULES],
        ],
    },
    schedule_unfinished_jobs: {
        migration: SCHEDULES,
        columns: [
            ['lane', `varchar(128)${ASCII}`, true],
            ['schedule_key', `varchar(64)${ASCII}`, true],
            ['job_id', `varchar(255)${ASCII}`, true],
        ],
        indexes: [['PRIMARY', 'unique (lane, schedule_key, job_id)']],
    },
    schedule_coverage: {
        migration: SCHEDULES,
        columns: [
            ['lane', `varchar(128)${ASCII}`, true],
            ['scope', `varchar(64)${ASCII}`, true],
            ['covered_since', 'datetime(3)', true],
            ['last_fired_at', 'datetime(3)', false],
        ],
        indexes: [['PRIMARY', 'unique (lane, scope)']],
    },
    schedule_labels: {
        migration: SCHEDULES,
        columns: [
            ['lane', `varchar(128)${ASCII}`, true],
            ['schedule_key', `varchar(64)${ASCII}`, true],
            ['name', `varchar(64)${ASCII}`, true],
            // utf8mb4, compared byte by byte with no padding: utf8mb4_0900_bin on MySQL, utf8mb4_nopad_bin on MariaDB
            ['value', 'varchar(128)', true],
        ],
        indexes: [
            ['PRIMARY', 'unique (lane, schedule_key, name)'],
            ['schedule_labels_value', '(name, value, lane, schedule_key)'],
        ],
    },
    schedule_job_ends: {
        migration: SCHEDULES,
        columns: [
            ['id', 'bigint', true],
            ['lane', `varchar(128)${ASCII}`, true],
            ['schedule_key', `varchar(64)${ASCII}`, true],
            ['job_id', `varchar(255)${ASCII}`, true],
            ['scheduled_at', 'datetime(3)', true],
            ['outcome', `varchar(16)${ASCII}`, true],
            ['ended_at', 'datetime(3)', true],
            ['error', 'json', false],
        ],
        indexes: [
            ['PRIMARY', 'unique (id)'],
            ['schedule_job_ends_schedule', '(lane, schedule_key, ended_at)'],
        ],
    },
    concurrency_slots: {
        migration: '0006_concurrency_slots',
        columns: [
            ['limit_key', `varchar(255)${ASCII}`, true],
            ['slot', 'int', true],
            ['job_id', `varchar(255)${ASCII}`, true],
            ['lock_token', `varchar(26)${ASCII}`, true],
            ['held_until', 'datetime(3)', false],
            ['created_at', 'datetime(3)', true],
        ],
        indexes: [['PRIMARY', 'unique (limit_key, slot)'], ['concurrency_slots_job_id', '(job_id)']],
    },
    rate_limits: {
        migration: '0007_rate_limits',
        columns: [['limit_key', `varchar(255)${ASCII}`, true], ['tat', 'datetime(6)', true]],
        indexes: [['PRIMARY', 'unique (limit_key)'], ['rate_limits_tat', '(tat)']],
    },
    paused_lanes: {
        migration: PAUSE,
        columns: [['lane', `varchar(128)${ASCII}`, true], ['paused_at', 'datetime(3)', true]],
        indexes: [['PRIMARY', 'unique (lane)']],
    },
    replies: {
        migration: REPLIES,
        columns: [
            ['id', `varchar(255)${ASCII}`, true],
            ['reply_lane', `varchar(128)${ASCII}`, true],
            ['correlation', 'json', true],
            ['request_job_id', `varchar(255)${ASCII}`, true],
            ['request_lane', `varchar(128)${ASCII}`, true],
            ['reply_count', 'int', true],
            ['max_attempts', 'int', true],
            ['max_stalls', 'int', true],
            ['completed_retention_ms', 'bigint', true],
            ['failed_retention_ms', 'bigint', true],
            ['forwarded_to_job_id', `varchar(255)${ASCII}`, false],
            ['last_reply_job_id', `varchar(255)${ASCII}`, false],
            ['created_at', 'datetime(3)', true],
        ],
        indexes: [['PRIMARY', 'unique (id)'], ['replies_lane', '(reply_lane, created_at, id)']],
    },
    progress: {
        migration: PROGRESS,
        columns: [
            ['id', `varchar(255)${ASCII}`, true],
            ['lock_token', `varchar(26)${ASCII}`, true],
            ['value', 'json', true],
            ['updated_at', 'datetime(3)', true],
        ],
        indexes: [['PRIMARY', 'unique (id)']],
    },
    limit_turns: {
        migration: LIMIT_TURNS,
        columns: [
            ['limit_key', `varchar(255)${ASCII}`, true],
            ['last_group', `varchar(255)${ASCII}`, false],
            ['kept_for', `varchar(255)${ASCII}`, false],
            ['kept_from', 'datetime(6)', false],
            ['kept_until', 'datetime(6)', false],
            ['kept_seen_at', 'datetime(6)', false],
            ['used_at', 'datetime(3)', true],
        ],
        indexes: [['PRIMARY', 'unique (limit_key)']],
    },
    limit_lanes: {
        migration: LIMIT_TURNS,
        columns: [
            ['limit_key', `varchar(255)${ASCII}`, true],
            ['lane', `varchar(128)${ASCII}`, true],
            ['waits_since', 'datetime(6)', false],
            ['seen_at', 'datetime(3)', true],
        ],
        indexes: [['PRIMARY', 'unique (limit_key, lane)']],
    },
};

/** @type {Record<string, ExpectedTable>} MariaDB stores JSON as `longtext` */
const MARIADB = Object.fromEntries(Object.entries(MYSQL).map(([name, table]) => [name, {
    ...table,
    columns: table.columns.map(([column, type, ...rest]) => [column, type === 'json' ? 'longtext' : type, ...rest]),
}]));

const C = ' collate C';
const VARCHAR = 'character varying';
const TIME = 'timestamp(3) with time zone';

/**
 * @param {string} status
 * @returns {string} The predicate of a partial index on a status, as `pg_get_expr` writes it.
 */
const whereStatus = status => ` where ((status)::text = '${status}'::text)`;
/**
 * @param {string} status
 * @returns {string} Of the indexes of the turns (schema/postgres.js).
 */
const whereOddStatus = status => ` where (((status)::text || ''::text) = '${status}'::text)`;

/** @type {Record<string, ExpectedTable>} */
const POSTGRES = {
    jobs: {
        migration: '0001_initial',
        columns: [
            ['id', `${VARCHAR}(255)${C}`, true],
            ['lane', `${VARCHAR}(128)${C}`, true, LANES],
            ['status', `${VARCHAR}(16)${C}`, true],
            ['run_at', TIME, true],
            ['attempts', 'integer', true],
            ['max_attempts', 'integer', true],
            ['stalls', 'integer', true],
            ['max_stalls', 'integer', true],
            ['limit_keys', `text[]${C}`, false, LIMITS],
            ['limit_maxes', 'integer[]', false, LIMITS],
            ['enqueue_token', `${VARCHAR}(26)${C}`, true],
            ['lock_token', `${VARCHAR}(26)${C}`, false],
            ['locked_by', `${VARCHAR}(255)`, false],
            ['locked_until', TIME, false],
            ['timed_out_at', TIME, false],
            ['last_error', 'jsonb', false],
            ['completed_retention_ms', 'bigint', true],
            ['failed_retention_ms', 'bigint', true],
            ['failure_lane', `${VARCHAR}(128)${C}`, false, LANES],
            ['created_at', TIME, true],
            ['started_at', TIME, false],
            ['finished_at', TIME, false],
            ['expires_at', TIME, false],
            ['updated_at', TIME, true],
            ['blocked_on', `${VARCHAR}(255)${C}`, false, LIMITS],
            ['rate_limits', 'jsonb', false, '0007_rate_limits'],
            ['fair_group', `${VARCHAR}(255)${C}`, false, FAIR_GROUPS],
            ['reply_lane', `${VARCHAR}(128)${C}`, false, REPLIES],
        ],
        indexes: [
            ['jobs_pkey', 'unique (id)'],
            ['jobs_pending_group', `(lane, fair_group, run_at, id)${whereStatus('pending')}`, FAIR_GROUPS],
            ['jobs_pending', `(lane, run_at, id)${whereStatus('pending')}`, LANES],
            ['jobs_running', `(locked_until)${whereStatus('running')}`],
            ['jobs_expires_at', '(expires_at)'],
            ['jobs_blocked', `(blocked_on, run_at, id)${whereStatus('blocked')}`, LIMITS],
            ['jobs_list', '(lane, created_at, id)', LANES],
            // Without their columns that are expressions
            ['jobs_places', `(lane, run_at, id)${whereOddStatus('pending')}`, LIMIT_TURNS],
            ['jobs_lines', `(blocked_on, lane, run_at, id)${whereOddStatus('blocked')}`, LIMIT_TURNS],
        ],
    },
    payloads: {
        migration: '0001_initial',
        columns: [['id', `${VARCHAR}(255)${C}`, true], ['payload', 'jsonb', true]],
        indexes: [['payloads_pkey', 'unique (id)']],
    },
    schedules: {
        migration: '0004_schedules',
        columns: [
            ['id', `${VARCHAR}(255)${C}`, true],
            ['lane', `${VARCHAR}(128)${C}`, true, LANES],
            ['last_slot_at', TIME, false, SCHEDULES],
            ['last_job_id', `${VARCHAR}(255)${C}`, false],
            ['created_at', TIME, true],
            ['updated_at', TIME, true],
            ['paused_at', TIME, false, PAUSE],
            ['key', `${VARCHAR}(64)${C}`, true, SCHEDULES],
            ['defined_in', `${VARCHAR}(8)${C}`, true, SCHEDULES],
            ['timing_cron', `${VARCHAR}(256)${C}`, false, SCHEDULES],
            ['timing_time_zone', `${VARCHAR}(64)${C}`, false, SCHEDULES],
            ['timing_every_ms', 'bigint', false, SCHEDULES],
            ['every_from', TIME, false, SCHEDULES],
            ['payload', 'jsonb', false, SCHEDULES],
            ['catch_up', `${VARCHAR}(8)${C}`, true, SCHEDULES],
            ['overlap', `${VARCHAR}(8)${C}`, true, SCHEDULES],
            ['jitter_ms', 'bigint', false, SCHEDULES],
            ['jitter_offset_ms', 'bigint', true, SCHEDULES],
            ['next_scheduled_at', TIME, false, SCHEDULES],
            ['fire_at', TIME, false, SCHEDULES],
            ['last_job_scheduled_at', TIME, false, SCHEDULES],
            ['last_job_late', 'boolean', false, SCHEDULES],
            ['definition_hash', `${VARCHAR}(64)${C}`, false, SCHEDULES],
            ['labels', 'jsonb', false, SCHEDULES],
            ['pauses', 'jsonb', false, SCHEDULES],
            ['resumed_at', TIME, false, SCHEDULES],
            ['last_job_status', `${VARCHAR}(16)${C}`, false, SCHEDULES],
            ['last_job_finished_at', TIME, false, SCHEDULES],
            ['last_job_error', 'jsonb', false, SCHEDULES],
            ['failed_jobs_in_a_row', 'integer', true, SCHEDULES],
            ['last_end_at', TIME, false, SCHEDULES],
            ['firing_problem_reason', `${VARCHAR}(16)${C}`, false, SCHEDULES],
            ['firing_problem_since', TIME, false, SCHEDULES],
            ['firing_problem_scheduled_at', TIME, false, SCHEDULES],
            ['firing_problem_tries', 'integer', false, SCHEDULES],
            ['firing_problem_error', 'jsonb', false, SCHEDULES],
        ],
        indexes: [
            ['schedules_pkey', 'unique (id)'],
            ['schedules_lane_key', 'unique (lane, key)', SCHEDULES],
            ['schedules_firing', '(defined_in, lane, fire_at)', SCHEDULES],
            ['schedules_failed', '(failed_jobs_in_a_row) where (failed_jobs_in_a_row > 0)', SCHEDULES],
            ['schedules_problem', '(firing_problem_reason) where (firing_problem_reason IS NOT NULL)', SCHEDULES],
            ['schedules_next', '(next_scheduled_at, lane, key)', SCHEDULES],
            ['schedules_lane_next', '(lane, next_scheduled_at, key)', SCHEDULES],
        ],
    },
    schedule_unfinished_jobs: {
        migration: SCHEDULES,
        columns: [
            ['lane', `${VARCHAR}(128)${C}`, true],
            ['schedule_key', `${VARCHAR}(64)${C}`, true],
            ['job_id', `${VARCHAR}(255)${C}`, true],
        ],
        indexes: [['schedule_unfinished_jobs_pkey', 'unique (lane, schedule_key, job_id)']],
    },
    schedule_coverage: {
        migration: SCHEDULES,
        columns: [
            ['lane', `${VARCHAR}(128)${C}`, true],
            ['scope', `${VARCHAR}(64)${C}`, true],
            ['covered_since', TIME, true],
            ['last_fired_at', TIME, false],
        ],
        indexes: [['schedule_coverage_pkey', 'unique (lane, scope)']],
    },
    schedule_labels: {
        migration: SCHEDULES,
        columns: [
            ['lane', `${VARCHAR}(128)${C}`, true],
            ['schedule_key', `${VARCHAR}(64)${C}`, true],
            ['name', `${VARCHAR}(64)${C}`, true],
            ['value', `${VARCHAR}(128)${C}`, true],
        ],
        indexes: [
            ['schedule_labels_pkey', 'unique (lane, schedule_key, name)'],
            ['schedule_labels_value', '(name, value, lane, schedule_key)'],
        ],
    },
    schedule_job_ends: {
        migration: SCHEDULES,
        columns: [
            ['id', 'bigint', true],
            ['lane', `${VARCHAR}(128)${C}`, true],
            ['schedule_key', `${VARCHAR}(64)${C}`, true],
            ['job_id', `${VARCHAR}(255)${C}`, true],
            ['scheduled_at', TIME, true],
            ['outcome', `${VARCHAR}(16)${C}`, true],
            ['ended_at', TIME, true],
            ['error', 'jsonb', false],
        ],
        indexes: [
            ['schedule_job_ends_pkey', 'unique (id)'],
            ['schedule_job_ends_schedule', '(lane, schedule_key, ended_at)'],
        ],
    },
    concurrency_slots: {
        migration: '0006_concurrency_slots',
        columns: [
            ['limit_key', `${VARCHAR}(255)${C}`, true],
            ['slot', 'integer', true],
            ['job_id', `${VARCHAR}(255)${C}`, true],
            ['lock_token', `${VARCHAR}(26)${C}`, true],
            ['held_until', TIME, false],
            ['created_at', TIME, true],
        ],
        indexes: [['concurrency_slots_pkey', 'unique (limit_key, slot)'], ['concurrency_slots_job_id', '(job_id)']],
    },
    rate_limits: {
        migration: '0007_rate_limits',
        columns: [['limit_key', `${VARCHAR}(255)${C}`, true], ['tat', 'timestamp(6) with time zone', true]],
        indexes: [['rate_limits_pkey', 'unique (limit_key)'], ['rate_limits_tat', '(tat)']],
    },
    paused_lanes: {
        migration: PAUSE,
        columns: [['lane', `${VARCHAR}(128)${C}`, true], ['paused_at', TIME, true]],
        indexes: [['paused_lanes_pkey', 'unique (lane)']],
    },
    replies: {
        migration: REPLIES,
        columns: [
            ['id', `${VARCHAR}(255)${C}`, true],
            ['reply_lane', `${VARCHAR}(128)${C}`, true],
            ['correlation', 'jsonb', true],
            ['request_job_id', `${VARCHAR}(255)${C}`, true],
            ['request_lane', `${VARCHAR}(128)${C}`, true],
            ['reply_count', 'integer', true],
            ['max_attempts', 'integer', true],
            ['max_stalls', 'integer', true],
            ['completed_retention_ms', 'bigint', true],
            ['failed_retention_ms', 'bigint', true],
            ['forwarded_to_job_id', `${VARCHAR}(255)${C}`, false],
            ['last_reply_job_id', `${VARCHAR}(255)${C}`, false],
            ['created_at', TIME, true],
        ],
        indexes: [['replies_pkey', 'unique (id)'], ['replies_lane', '(reply_lane, created_at, id)']],
    },
    progress: {
        migration: PROGRESS,
        columns: [
            ['id', `${VARCHAR}(255)${C}`, true],
            ['lock_token', `${VARCHAR}(26)${C}`, true],
            ['value', 'jsonb', true],
            ['updated_at', TIME, true],
        ],
        indexes: [['progress_pkey', 'unique (id)']],
    },
    limit_turns: {
        migration: LIMIT_TURNS,
        columns: [
            ['limit_key', `${VARCHAR}(255)${C}`, true],
            ['last_group', `${VARCHAR}(255)${C}`, false],
            ['kept_for', `${VARCHAR}(255)${C}`, false],
            ['kept_from', 'timestamp(6) with time zone', false],
            ['kept_until', 'timestamp(6) with time zone', false],
            ['kept_seen_at', 'timestamp(6) with time zone', false],
            ['used_at', TIME, true],
        ],
        indexes: [['limit_turns_pkey', 'unique (limit_key)']],
    },
    limit_lanes: {
        migration: LIMIT_TURNS,
        columns: [
            ['limit_key', `${VARCHAR}(255)${C}`, true],
            ['lane', `${VARCHAR}(128)${C}`, true],
            ['waits_since', 'timestamp(6) with time zone', false],
            ['seen_at', TIME, true],
        ],
        indexes: [['limit_lanes_pkey', 'unique (limit_key, lane)']],
    },
};

/** @type {Record<import('../types.js').Dialect, Record<string, ExpectedTable>>} By table name without the prefix */
export const EXPECTED_SCHEMA = { mysql: MYSQL, mariadb: MARIADB, postgres: POSTGRES };
