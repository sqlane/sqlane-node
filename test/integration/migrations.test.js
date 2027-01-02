import mysql from 'mysql2/promise';
import { afterAll, beforeAll, expect, inject, test, vi } from 'vitest';
import {
    ConfigError,
    createSqlane,
    defineRateLimit,
    InvalidParamsError,
    MigrationLockTimeoutError,
    SchemaNotReadyError,
} from '../../src/index.js';
import { migrationsOf } from '../../src/migrations.js';
import { mysql2Adapter } from '../../src/adapters/mysql2.js';
import { parseServerVersion, SERVER_VERSION_SQL } from '../../src/server_check.js';
import { createTestAdapter } from './helpers/test_adapter.js';
import { checkSchemaNotReady, SCHEMA_NOT_READY } from './helpers/schema_checks.js';
import { connectTestDatabase } from '../support/test_database.js';
import { handle, testLane, runnerOf } from '../support/runners.js';

/** @type {Record<'mysql' | 'postgres', (table: string) => string>} */
const INSERT_TWO_PAYLOADS_SQL = {
    mysql: table => `INSERT INTO ${table} (id, payload) VALUES (?, '{}'), (?, '{}')`,
    postgres: table => `INSERT INTO ${table} (id, payload) VALUES ($1, '{}'), ($2, '{}')`,
};

/** @type {Record<'mysql' | 'postgres', { lock: string, unlock: string }>} */
const LOCK_SQL = {
    mysql: { lock: 'SELECT GET_LOCK(?, 0)', unlock: 'SELECT RELEASE_LOCK(?)' },
    postgres: { lock: 'SELECT pg_advisory_lock(hashtext($1))', unlock: 'SELECT pg_advisory_unlock(hashtext($1))' },
};

/** The migrations of the dialect, in order */
const SIX = ['0005_concurrency_limits', '0006_concurrency_slots'];
const RATE_LIMITS = ['0007_rate_limits'];
const JOB_LIST = ['0008_job_list'];
const LANES = ['0009_lanes'];
const PAUSE = ['0010_pause'];
const FAIR_GROUPS = ['0011_fair_groups'];
const TURN_TABLES = ['limit_turns', 'limit_lanes'];
const LIMIT_TURNS = ['0015_limit_turns'];
const REPLIES = ['0012_replies', '0013_progress', '0014_schedules_as_data'];
/** The migrations of 11.0 and later */
const SINCE_11 = [...REPLIES, ...LIMIT_TURNS];
/** In the order of their revert */
const REPLIES_REVERTED = SINCE_11.toReversed();
/** The migrations of 9.0 and later */
const SINCE_LANES = [...LANES, ...PAUSE, ...FAIR_GROUPS, ...SINCE_11];
/** The migrations of 7.1 and later */
const SINCE_JOB_LIST = [...JOB_LIST, ...SINCE_LANES];
// No 0003 on MySQL and MariaDB
const UP_TO_4X = inject('databaseDialect') === 'postgres'
    ? ['0001_initial', '0002_pending_order', '0003_job_keys', '0004_schedules']
    : ['0001_initial', '0002_job_keys', '0004_schedules'];
const ALL_MIGRATIONS = [
    ...UP_TO_4X, ...SIX, ...RATE_LIMITS, ...JOB_LIST, ...LANES, ...PAUSE, ...FAIR_GROUPS, ...SINCE_11,
];

const isMysqlFamily = inject('databaseDialect') !== 'postgres';
/** paused_at in ms since 1970 */
const PAUSED_AT_MS = isMysqlFamily
    ? 'TIMESTAMPDIFF(MICROSECOND, \'1970-01-01\', paused_at) DIV 1000'
    : 'floor(EXTRACT(EPOCH FROM paused_at) * 1000)::bigint';
/** The index of the fair groups, without its prefix */
const FAIR_GROUP_INDEX = isMysqlFamily ? 'jobs_status_lane_group' : 'jobs_pending_group';

/** @type {Record<'mysql' | 'postgres', string>} The index of 0008 by the catalog: a row if it exists */
const JOBS_LIST_SQL = {
    mysql: `SELECT 1 AS found FROM information_schema.statistics
             WHERE table_schema = DATABASE() AND index_name = CONCAT(?, 'jobs_list')`,
    postgres: 'SELECT 1 AS found WHERE to_regclass($1 || \'jobs_list\') IS NOT NULL',
};

/** @type {Record<'mysql' | 'postgres', (p: string) => string>} The index of 0008, dropped by hand */
const DROP_JOBS_LIST_SQL = {
    mysql: p => `ALTER TABLE ${p}jobs DROP KEY ${p}jobs_list`,
    postgres: p => `DROP INDEX ${p}jobs_list`,
};

/** @type {Record<'mysql' | 'postgres', { time: string, now: string }>} */
const TIME_SQL = {
    mysql: { time: 'datetime(3)', now: 'UTC_TIMESTAMP(3)' },
    postgres: { time: 'timestamptz(3)', now: 'now()' },
};

/**
 * @param {unknown} value A JSON column: a text on MySQL and MariaDB, parsed on PostgreSQL.
 * @returns {unknown}
 */
function parsedJson(value) {
    return typeof value === 'string' ? JSON.parse(value) : value;
}

/** @type {Record<'mysql' | 'postgres', (p: string) => string[]>} A job of 5.x with 2 mutex keys, a hold of one */
const FIVE_X_ROWS_SQL = {
    mysql: p => [
        `INSERT INTO ${p}jobs (id, job_name, status, run_at, max_attempts, max_stalls, mutex_keys, enqueue_token,
            completed_retention_ms, failed_retention_ms, created_at, updated_at)
         VALUES ('j1', 'sync', 'pending', UTC_TIMESTAMP(3), 3, 2, JSON_ARRAY('order:1', 'order:2'), 't', 0, 0,
            UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))`,
        `INSERT INTO ${p}mutexes (mutex_key, job_id, lock_token, held_until, created_at)
         VALUES ('order:1', 'j0', 'old', NULL, UTC_TIMESTAMP(3))`,
    ],
    postgres: p => [
        `INSERT INTO ${p}jobs (id, job_name, status, run_at, max_attempts, max_stalls, mutex_keys, enqueue_token,
            completed_retention_ms, failed_retention_ms, created_at, updated_at)
         VALUES ('j1', 'sync', 'pending', now(), 3, 2, ARRAY['order:1', 'order:2'], 't', 0, 0, now(), now())`,
        `INSERT INTO ${p}mutexes (mutex_key, job_id, lock_token, held_until, created_at)
         VALUES ('order:1', 'j0', 'old', NULL, now())`,
    ],
};

/** @type {Record<'mysql' | 'postgres', (p: string) => string[]>} A job of 6.0 with a global limit */
const SIX_ROWS_SQL = {
    mysql: p => [
        `INSERT INTO ${p}jobs (id, job_name, status, run_at, max_attempts, max_stalls, limit_keys, limit_maxes,
            enqueue_token, completed_retention_ms, failed_retention_ms, created_at, updated_at)
         VALUES ('j1', 'sync', 'pending', UTC_TIMESTAMP(3), 3, 2, JSON_ARRAY('order:1'), JSON_ARRAY(2), 't', 0, 0,
            UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))`,
    ],
    postgres: p => [
        `INSERT INTO ${p}jobs (id, job_name, status, run_at, max_attempts, max_stalls, limit_keys, limit_maxes,
            enqueue_token, completed_retention_ms, failed_retention_ms, created_at, updated_at)
         VALUES ('j1', 'sync', 'pending', now(), 3, 2, ARRAY['order:1'], ARRAY[2], 't', 0, 0, now(), now())`,
    ],
};

/** @type {Record<'mysql' | 'postgres', (p: string) => { insert: string, read: string }>} A time in µs */
const RATE_ROW_SQL = {
    mysql: p => ({
        insert: `INSERT INTO ${p}rate_limits (limit_key, tat) VALUES ('@api:1', '2030-01-02 03:04:05.123456')`,
        read: `SELECT limit_key, TIMESTAMPDIFF(MICROSECOND, '1970-01-01', tat) AS tat_us FROM ${p}rate_limits`,
    }),
    postgres: p => ({
        insert: `INSERT INTO ${p}rate_limits (limit_key, tat) VALUES ('@api:1', '2030-01-02 03:04:05.123456+00')`,
        read: `SELECT limit_key, (EXTRACT(EPOCH FROM tat) * 1000000)::bigint AS tat_us FROM ${p}rate_limits`,
    }),
};

/** @type {import('../support/test_database.js').TestDatabaseConnection} */
let database;
/** @type {import('./helpers/test_adapter.js').TestAdapter} */
let testAdapter;
let prefixCount = 0;

beforeAll(async () => {
    database = await connectTestDatabase();
    testAdapter = createTestAdapter();
});

afterAll(async () => {
    await testAdapter?.close();
    await database?.close();
});

/**
 * A prefix of its own for each test: it starts with the prefix of the file, so close() drops its tables.
 * @returns {string}
 */
function nextPrefix() {
    prefixCount++;

    return `${database.tablePrefix}${prefixCount}_`;
}

/**
 * @param {string} tablePrefix
 * @param {string} [installedVersion] In place of the version of package.json.
 * @returns {import('../../src/types.js').Sqlane<any>}
 */
function sqlaneOf(tablePrefix, installedVersion) {
    return createSqlane(/** @type {import('../../src/types.js').SqlaneOptions<any>} */ ({
        adapter: testAdapter.adapter,
        tablePrefix,
        installedVersion,
    }));
}

/**
 * @param {import('../../src/migrations.js').Step} step
 * @returns {string} Its SQL, run or not.
 */
const stepSql = step => (typeof step === 'string' ? step : step.sql);

/**
 * Applies the migrations but the last `count`, as the version that had them left the database.
 * @param {string} tablePrefix
 * @param {number} count
 * @param {string[]} rowsSql Rows of that version, added before the record of the migrations.
 */
async function migrateAllBut(tablePrefix, count, rowsSql) {
    const migrations = migrationsOf(database.dialect, tablePrefix).slice(0, -count);

    for (const sql of [...migrations.flatMap(migration => migration.statements.map(stepSql)), ...rowsSql]) {
        // oxlint-disable-next-line no-await-in-loop -- DDL in order
        await database.query(sql);
    }

    const { time, now } = TIME_SQL[database.family];

    await database.query(`CREATE TABLE IF NOT EXISTS ${tablePrefix}migrations (id varchar(64) NOT NULL PRIMARY KEY, `
        + `applied_at ${time} NOT NULL)`);

    for (const migration of migrations) {
        // oxlint-disable-next-line no-await-in-loop -- in order
        await database.query(`INSERT INTO ${tablePrefix}migrations (id, applied_at) VALUES ('${migration.id}', ${now})`);
    }
}

/**
 * @param {string} tablePrefix
 * @returns {Promise<string[]>}
 */
async function listTables(tablePrefix) {
    const rows = database.family === 'mysql'
        ? await database.query(`
            SELECT table_name AS name FROM information_schema.tables
             WHERE table_schema = DATABASE() AND LEFT(table_name, CHAR_LENGTH(?)) = ? ORDER BY table_name
        `, [tablePrefix, tablePrefix])
        : await database.query(`
            SELECT table_name AS name FROM information_schema.tables
             WHERE table_schema = current_schema() AND starts_with(table_name, $1) ORDER BY table_name
        `, [tablePrefix]);

    // In JS: the collation of information_schema orders `_` before or after letters
    return rows.map(row => String(row.name)).toSorted();
}

test('applies the migrations once', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix);

    await expect(sqlane.schema.migrate()).resolves.toStrictEqual({ applied: ALL_MIGRATIONS });
    await expect(listTables(tablePrefix)).resolves.toStrictEqual(
        ['concurrency_slots', 'jobs', 'migrations', 'paused_lanes', 'payloads', 'progress', 'rate_limits', 'replies',
            'schedule_coverage', 'schedule_job_ends', 'schedule_labels', 'schedule_unfinished_jobs', 'schedules',
            ...TURN_TABLES]
            .map(table => `${tablePrefix}${table}`).toSorted(),
    );
    await expect(sqlane.schema.migrate()).resolves.toStrictEqual({ applied: [] });
});

test('a database of 3.x applies 0004_schedules and the next ones, and keeps its jobs', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix);
    const next = ALL_MIGRATIONS.slice(ALL_MIGRATIONS.indexOf('0004_schedules'));

    await migrateAllBut(tablePrefix, next.length, FIVE_X_ROWS_SQL[database.family](tablePrefix));

    await expect(sqlane.schema.migrate()).resolves.toStrictEqual({ applied: next });
    await expect(database.query(`SELECT lane FROM ${tablePrefix}jobs`)).resolves.toStrictEqual([{ lane: 'sync' }]);
    await expect(database.query(`SELECT id FROM ${tablePrefix}schedules`)).resolves.toStrictEqual([]);
});

test('a database of 5.x: mutex keys become global limits with max 1, a hold becomes slot 0', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix);

    await migrateAllBut(
        tablePrefix,
        SIX.length + RATE_LIMITS.length + SINCE_JOB_LIST.length,
        FIVE_X_ROWS_SQL[database.family](tablePrefix),
    );

    await expect(sqlane.schema.migrate())
        .resolves.toStrictEqual({ applied: [...SIX, ...RATE_LIMITS, ...SINCE_JOB_LIST] });

    const [job] = await database.query(`SELECT limit_keys, limit_maxes, blocked_on, rate_limits FROM ${tablePrefix}jobs`);

    expect([job.limit_keys, job.limit_maxes, job.blocked_on, job.rate_limits].map(parsedJson))
        .toStrictEqual([['order:1', 'order:2'], [1, 1], null, null]);
    await expect(database.query(`SELECT limit_key, slot, job_id FROM ${tablePrefix}concurrency_slots`))
        .resolves.toStrictEqual([{ limit_key: 'order:1', slot: 0, job_id: 'j0' }]);
});

test('a database of 6.0: 0007 adds the rate keys in µs and the rate limits of the jobs, and keeps the jobs', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix);
    const api = defineRateLimit({ name: 'api', max: 10, per: '1s', burst: 2 });

    await migrateAllBut(
        tablePrefix,
        RATE_LIMITS.length + SINCE_JOB_LIST.length,
        SIX_ROWS_SQL[database.family](tablePrefix),
    );

    await expect(sqlane.schema.migrate())
        .resolves.toStrictEqual({ applied: [...RATE_LIMITS, ...SINCE_JOB_LIST] });

    const [job] = await database.query(`SELECT limit_keys, limit_maxes, rate_limits FROM ${tablePrefix}jobs`);

    expect([job.limit_keys, job.limit_maxes, job.rate_limits].map(parsedJson)).toStrictEqual([['order:1'], [2], null]);

    const { insert, read } = RATE_ROW_SQL[database.family](tablePrefix);

    await database.query(insert);
    await expect(database.query(read)).resolves.toMatchObject([{ limit_key: '@api:1' }]);
    expect(Number((await database.query(read))[0].tat_us)).toBe(Date.UTC(2030, 0, 2, 3, 4, 5, 123) * 1000 + 456);

    // An enqueue after the migration writes the column
    const { id } = await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('sync'), payload: {}, globalRateLimits: [api.key(1)] });
    const [enqueued] = await database.query(`SELECT rate_limits FROM ${tablePrefix}jobs WHERE id = '${id}'`);

    expect(parsedJson(enqueued.rate_limits))
        .toStrictEqual([{ key: '@api:1', max: 10, per_us: 1_000_000, burst: 2, cost: 1 }]);
});

test('a database of 7.x: 0008 adds the index of the lists; jobs.list pages through the jobs', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix);

    await migrateAllBut(tablePrefix, SINCE_JOB_LIST.length, []);
    await expect(sqlane.schema.migrate()).resolves.toStrictEqual({ applied: SINCE_JOB_LIST });

    const added = await sqlane.enqueueMany({ connection: testAdapter.pool, lane: testLane('ping'), jobs: [{ payload: {} }, { payload: {} }, { payload: {} }] });
    const page1 = await sqlane.jobs.list({ filter: { lane: 'ping' }, pageSize: 2 });
    const page2 = await sqlane.jobs.list({ filter: { lane: 'ping' }, pageSize: 2, cursor: page1.nextCursor });

    expect([page1.jobs.length, page2.jobs.length, page2.nextCursor]).toStrictEqual([2, 1, null]);
    expect([...page1.jobs, ...page2.jobs].map(job => job.id).toSorted())
        .toStrictEqual(added.map(({ id }) => id).toSorted());
});

/** @type {Record<'mysql' | 'postgres', (p: string) => string[]>} A job of 8.0 with a failure job, and a schedule */
const EIGHT_ROWS_SQL = {
    mysql: p => [
        `INSERT INTO ${p}jobs (id, job_name, status, run_at, max_attempts, max_stalls, enqueue_token,
            completed_retention_ms, failed_retention_ms, failure_job, created_at, updated_at)
         VALUES ('j1', 'build', 'pending', UTC_TIMESTAMP(3), 3, 2, 't', 0, 0, 'report', UTC_TIMESTAMP(3),
            UTC_TIMESTAMP(3))`,
        `INSERT INTO ${p}schedules (id, job_name, spec, last_slot_at, created_at, updated_at)
         VALUES ('build:nightly', 'build', 'cron 0 3 * * * UTC', UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))`,
    ],
    postgres: p => [
        `INSERT INTO ${p}jobs (id, job_name, status, run_at, max_attempts, max_stalls, enqueue_token,
            completed_retention_ms, failed_retention_ms, failure_job, created_at, updated_at)
         VALUES ('j1', 'build', 'pending', now(), 3, 2, 't', 0, 0, 'report', now(), now())`,
        `INSERT INTO ${p}schedules (id, job_name, spec, last_slot_at, created_at, updated_at)
         VALUES ('build:nightly', 'build', 'cron 0 3 * * * UTC', now(), now(), now())`,
    ],
};

/**
 * @type {Record<'mysql' | 'postgres', { columns: string, indexes: string | null }>} By the catalog, for a table prefix.
 *     PostgreSQL: its indexes keep their names.
 */
const LANE_NAMES_SQL = {
    mysql: {
        columns: `SELECT table_name AS t, column_name AS c FROM information_schema.columns
                   WHERE table_schema = DATABASE() AND LEFT(table_name, CHAR_LENGTH(?)) = ?
                     AND column_name IN ('job_name', 'lane', 'failure_job', 'failure_lane')`,
        indexes: `SELECT DISTINCT table_name AS t, index_name AS c FROM information_schema.statistics
                   WHERE table_schema = DATABASE() AND LEFT(table_name, CHAR_LENGTH(?)) = ?
                     AND index_name LIKE '%status%run_at'`,
    },
    postgres: {
        columns: `SELECT table_name AS t, column_name AS c FROM information_schema.columns
                   WHERE table_schema = current_schema() AND starts_with(table_name, $1)
                     AND column_name IN ('job_name', 'lane', 'failure_job', 'failure_lane')`,
        indexes: null,
    },
};

/**
 * @param {string} tablePrefix
 * @returns {Promise<string[]>} The columns of the lane, of either version, as `<table>.<column>` without the prefix,
 *     and on MySQL and MariaDB the index of the due jobs: sorted.
 */
async function laneNames(tablePrefix) {
    const { columns, indexes } = LANE_NAMES_SQL[database.family];
    const params = database.family === 'mysql' ? [tablePrefix, tablePrefix] : [tablePrefix];
    const rows = [...await database.query(columns, params), ...indexes ? await database.query(indexes, params) : []];

    // paused_lanes (0010) and the tables of 0014 have a lane of their own: not a column of 0009
    return rows.map(row => `${String(row.t)}.${String(row.c)}`.replaceAll(tablePrefix, ''))
        .filter(name => !/^(paused_lanes|schedule_(unfinished_jobs|coverage|labels|job_ends))\./.test(name))
        .toSorted();
}

const NAMES_OF_8 = isMysqlFamily
    ? ['jobs.failure_job', 'jobs.job_name', 'jobs.jobs_status_name_run_at', 'schedules.job_name']
    : ['jobs.failure_job', 'jobs.job_name', 'schedules.job_name'];
const NAMES_OF_9 = isMysqlFamily
    ? ['jobs.failure_lane', 'jobs.jobs_status_lane_run_at', 'jobs.lane', 'schedules.lane']
    : ['jobs.failure_lane', 'jobs.lane', 'schedules.lane'];

/**
 * @param {string} tablePrefix
 * @returns {Promise<unknown>} The job and the schedule of EIGHT_ROWS_SQL, by their columns of 9.0.
 */
async function laneRows(tablePrefix) {
    return [
        ...(await database.query(`SELECT id, lane, failure_lane FROM ${tablePrefix}jobs`)),
        ...(await database.query(`SELECT id, lane FROM ${tablePrefix}schedules`)),
    ];
}

const LANE_ROWS = [{ id: 'j1', lane: 'build', failure_lane: 'report' }, { id: 'build:nightly', lane: 'build' }];
const STATUS_OF_9 = {
    ok: true, missingRequired: [], missingOptional: [...PAUSE, ...FAIR_GROUPS, ...SINCE_11], unknownApplied: [],
};
const NO_PROBLEM = { ok: true, problems: [] };
const STATUS_OK = { ok: true, missingRequired: [], missingOptional: [], unknownApplied: [] };

/** The columns that 0014 adds to the schedules */
const SCHEDULE_COLUMNS_OF_14 = [
    'key', 'defined_in', 'timing_cron', 'timing_time_zone', 'timing_every_ms', 'every_from', 'payload', 'catch_up',
    'overlap', 'jitter_ms', 'jitter_offset_ms', 'next_scheduled_at', 'fire_at', 'last_job_scheduled_at',
    'last_job_late', 'definition_hash',
];
/** The columns of the schedules that 0014 adds after `write_token` (MySQL, MariaDB) */
const SCHEDULE_COLUMNS_OF_14_S4 = ['labels', 'pauses', 'resumed_at'];
/** The columns of the health of the schedules that 0014 adds */
const SCHEDULE_COLUMNS_OF_14_S5 = [
    'last_job_status', 'last_job_finished_at', 'last_job_error', 'failed_jobs_in_a_row', 'last_end_at',
    'firing_problem_reason', 'firing_problem_since', 'firing_problem_scheduled_at', 'firing_problem_tries',
    'firing_problem_error',
];

/**
 * @param {string} p
 * @param {boolean} required
 * @returns {import('../../src/types.js').SchemaProblem[]} Of a schema without 0014, in the order of the check: first
 *     the nullable cursor (before paused_at, by the order of the columns).
 */
function schedulesProblems(p, required) {
    return [
        {
            table: `${p}schedules`,
            column: 'last_slot_at',
            issue: 'wrong_nullability',
            expected: 'null',
            found: 'not null',
            required,
        },
        // MySQL and MariaDB: the token of the writes of sqlane.schedules (store/mysql_schedule_writes.js)
        ...[...SCHEDULE_COLUMNS_OF_14, ...(isMysqlFamily ? ['write_token'] : []), ...SCHEDULE_COLUMNS_OF_14_S4,
            ...SCHEDULE_COLUMNS_OF_14_S5]
            .map(column => ({ table: `${p}schedules`, column, issue: /** @type {const} */ ('missing_column'), required })),
        ...['lane_key', 'firing', 'failed', 'problem', 'next', 'lane_next'].map(index => ({
            table: `${p}schedules`, index: `${p}schedules_${index}`, issue: /** @type {const} */ ('missing_index'),
            required,
        })),
        { table: `${p}schedule_unfinished_jobs`, issue: 'missing_table', required },
        { table: `${p}schedule_coverage`, issue: 'missing_table', required },
        { table: `${p}schedule_labels`, issue: 'missing_table', required },
        { table: `${p}schedule_job_ends`, issue: 'missing_table', required },
    ];
}

/**
 * @param {string} p
 * @returns {import('../../src/types.js').SchemaProblem[]} The indexes of 0015 that miss, not required before 12.5.
 */
const turnIndexProblems = p => (isMysqlFamily ? ['jobs_places'] : ['jobs_places', 'jobs_lines']).map(index => ({
    table: `${p}jobs`, index: `${p}${index}`, issue: /** @type {const} */ ('missing_index'), required: false,
}));
/**
 * @param {string} p
 * @returns {import('../../src/types.js').SchemaProblem[]} The tables of 0015 that miss.
 */
const turnTableProblems = p => TURN_TABLES.map(table => (
    { table: `${p}${table}`, issue: /** @type {const} */ ('missing_table'), required: false }));

/**
 * @param {string} p
 * @returns {import('../../src/types.js').SchemaProblems} Of a schema of 9.0, under 9.0: 0010 to 0013 missing, not
 *     required.
 */
const problemsOf9 = p => ({ ok: true, problems: [
    { table: `${p}jobs`, column: 'fair_group', issue: 'missing_column', required: false },
    { table: `${p}jobs`, column: 'reply_lane', issue: 'missing_column', required: false },
    {
        table: `${p}jobs`,
        index: `${p}${FAIR_GROUP_INDEX}`,
        issue: 'missing_index',
        required: false,
    },
    ...turnIndexProblems(p),
    schedulesProblems(p, false)[0],
    { table: `${p}schedules`, column: 'paused_at', issue: 'missing_column', required: false },
    ...schedulesProblems(p, false).slice(1),
    { table: `${p}paused_lanes`, issue: 'missing_table', required: false },
    { table: `${p}replies`, issue: 'missing_table', required: false },
    { table: `${p}progress`, issue: 'missing_table', required: false },
    ...turnTableProblems(p),
] });

test('a fresh migrate() ends with the columns of the lane', async () => {
    const tablePrefix = nextPrefix();

    await sqlaneOf(tablePrefix, '9.0.0').schema.migrate();
    await expect(laneNames(tablePrefix)).resolves.toStrictEqual([...NAMES_OF_9, 'limit_lanes.lane'].toSorted());
});

test('a database of 8.0: 0009 renames job_name and failure_job to lane and failure_lane; the rows stay', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix, '9.0.0');

    await migrateAllBut(tablePrefix, SINCE_LANES.length, EIGHT_ROWS_SQL[database.family](tablePrefix));
    await expect(laneNames(tablePrefix)).resolves.toStrictEqual(NAMES_OF_8);
    await expect(sqlane.schema.getMigrationStatus()).resolves.toStrictEqual({
        ok: false, missingRequired: LANES, missingOptional: [...PAUSE, ...FAIR_GROUPS, ...SINCE_11], unknownApplied: [],
    });

    await expect(sqlane.schema.migrate({ targetVersion: '9.0.0' })).resolves.toStrictEqual({ applied: LANES });
    await expect(laneNames(tablePrefix)).resolves.toStrictEqual(NAMES_OF_9);
    await expect(laneRows(tablePrefix)).resolves.toStrictEqual(LANE_ROWS);
    await expect(sqlane.schema.getMigrationStatus()).resolves.toStrictEqual(STATUS_OF_9);
    await expect(sqlane.schema.findSchemaProblems()).resolves.toStrictEqual(problemsOf9(tablePrefix));
});

test('rollback to 8.0.0: job_name and failure_job again, 0009 missing and required by 9.0; migrate() renames them '
    + 'again', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix, '9.0.0');

    await migrateAllBut(tablePrefix, SINCE_LANES.length, EIGHT_ROWS_SQL[database.family](tablePrefix));
    await sqlane.schema.migrate({ targetVersion: '9.0.0' });

    await expect(sqlane.schema.rollback({ targetVersion: '8.0.0' })).resolves.toStrictEqual({ reverted: LANES });
    await expect(laneNames(tablePrefix)).resolves.toStrictEqual(NAMES_OF_8);
    await expect(database.query(`SELECT id, job_name, failure_job FROM ${tablePrefix}jobs`))
        .resolves.toStrictEqual([{ id: 'j1', job_name: 'build', failure_job: 'report' }]);
    await expect(sqlane.schema.getMigrationStatus()).resolves.toStrictEqual({
        ok: false, missingRequired: LANES, missingOptional: [...PAUSE, ...FAIR_GROUPS, ...SINCE_11], unknownApplied: [],
    });
    await expect(sqlane.schema.findSchemaProblems()).resolves.toMatchObject({ ok: false });

    await expect(sqlane.schema.migrate({ targetVersion: '9.0.0' })).resolves.toStrictEqual({ applied: LANES });
    await expect(laneNames(tablePrefix)).resolves.toStrictEqual(NAMES_OF_9);
    await expect(laneRows(tablePrefix)).resolves.toStrictEqual(LANE_ROWS);
    await expect(sqlane.schema.findSchemaProblems()).resolves.toStrictEqual(problemsOf9(tablePrefix));
});

/**
 * @param {string} tablePrefix
 * @param {string} [id]
 * @returns {import('../../src/migrations.js').Migration} The migration of the id: by default 0009_lanes.
 */
function migrationOf(tablePrefix, id = '0009_lanes') {
    return /** @type {import('../../src/migrations.js').Migration} */ (
        migrationsOf(database.dialect, tablePrefix).find(migration => migration.id === id));
}

test.runIf(isMysqlFamily)('0009 cut after the ALTER of the jobs (no record): migrate() runs it again', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix, '9.0.0');
    const [jobsStep] = migrationOf(tablePrefix).statements;

    await migrateAllBut(tablePrefix, SINCE_LANES.length, EIGHT_ROWS_SQL[database.family](tablePrefix));
    await database.query(stepSql(jobsStep));

    await expect(sqlane.schema.migrate({ targetVersion: '9.0.0' })).resolves.toStrictEqual({ applied: LANES });
    await expect(laneNames(tablePrefix)).resolves.toStrictEqual(NAMES_OF_9);
    await expect(laneRows(tablePrefix)).resolves.toStrictEqual(LANE_ROWS);
    await expect(sqlane.schema.findSchemaProblems()).resolves.toStrictEqual(problemsOf9(tablePrefix));
});

test.runIf(isMysqlFamily)('a rollback of 0009 cut after the ALTER of the jobs (record kept) runs again', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix, '9.0.0');
    const [jobsStep] = /** @type {import('../../src/migrations.js').Step[]} */ (migrationOf(tablePrefix).down);

    await sqlane.schema.migrate({ targetVersion: '9.0.0' });
    await database.query(stepSql(jobsStep));

    await expect(sqlane.schema.rollback({ targetVersion: '8.0.0' })).resolves.toStrictEqual({ reverted: LANES });
    await expect(laneNames(tablePrefix)).resolves.toStrictEqual(NAMES_OF_8);
    await expect(recordedIds(tablePrefix)).resolves.not.toContain('0009_lanes');
});

/** @type {Record<'mysql' | 'postgres', string>} The parts of 0010 by the catalog, for a table prefix */
const PAUSE_PARTS_SQL = {
    mysql: `SELECT table_name AS t, column_name AS c FROM information_schema.columns
             WHERE table_schema = DATABASE() AND LEFT(table_name, CHAR_LENGTH(?)) = ?
               AND (column_name = 'paused_at' OR table_name = CONCAT(?, 'paused_lanes'))`,
    postgres: `SELECT table_name AS t, column_name AS c FROM information_schema.columns
                WHERE table_schema = current_schema() AND starts_with(table_name, $1)
                  AND (column_name = 'paused_at' OR table_name = $1 || 'paused_lanes')`,
};

/**
 * @param {string} tablePrefix
 * @returns {Promise<string[]>} The columns of 0010, as `<table>.<column>` without the prefix, sorted.
 */
async function pauseParts(tablePrefix) {
    const params = database.family === 'mysql' ? [tablePrefix, tablePrefix, tablePrefix] : [tablePrefix];
    const rows = await database.query(PAUSE_PARTS_SQL[database.family], params);

    return rows.map(row => `${String(row.t)}.${String(row.c)}`.replace(tablePrefix, '')).toSorted();
}

const PAUSE_COLUMNS = ['paused_lanes.lane', 'paused_lanes.paused_at', 'schedules.paused_at'];

/** @type {Record<'mysql' | 'postgres', (p: string) => string[]>} A paused lane and a paused schedule */
const PAUSE_ROWS_SQL = {
    mysql: p => [
        `INSERT INTO ${p}paused_lanes (lane, paused_at) VALUES ('build', UTC_TIMESTAMP(3))`,
        `UPDATE ${p}schedules SET paused_at = UTC_TIMESTAMP(3)`,
    ],
    postgres: p => [
        `INSERT INTO ${p}paused_lanes (lane, paused_at) VALUES ('build', now())`,
        `UPDATE ${p}schedules SET paused_at = now()`,
    ],
};

test('a database of 9.0: 0010 adds the paused lanes and the pause of the schedules; the rows stay, unpaused', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix, '10.0.0');

    await migrateAllBut(tablePrefix, SINCE_LANES.length, EIGHT_ROWS_SQL[database.family](tablePrefix));
    await sqlane.schema.migrate({ targetVersion: '9.0.0' });
    await expect(pauseParts(tablePrefix)).resolves.toStrictEqual([]);
    await expect(sqlane.schema.getMigrationStatus()).resolves.toStrictEqual({
        ok: false, missingRequired: PAUSE, missingOptional: [...FAIR_GROUPS, ...SINCE_11], unknownApplied: [],
    });

    await expect(sqlane.schema.migrate()).resolves.toStrictEqual({ applied: [...PAUSE, ...FAIR_GROUPS, ...SINCE_11] });
    await expect(pauseParts(tablePrefix)).resolves.toStrictEqual(PAUSE_COLUMNS);
    await expect(database.query(`SELECT id, lane, paused_at FROM ${tablePrefix}schedules`))
        .resolves.toStrictEqual([{ id: 'build:nightly', lane: 'build', paused_at: null }]);
    await expect(database.query(`SELECT lane FROM ${tablePrefix}paused_lanes`)).resolves.toStrictEqual([]);
    await expect(sqlane.schema.getMigrationStatus()).resolves.toStrictEqual(STATUS_OK);
    await expect(sqlane.schema.findSchemaProblems()).resolves.toStrictEqual(NO_PROBLEM);
});

/**
 * @param {string} p
 * @returns {import('../../src/types.js').SchemaProblem[]} Of a schema without 0012 and 0013, under 11.0.
 */
const replyProblems = p => [
    { table: `${p}replies`, issue: 'missing_table', required: true },
    { table: `${p}progress`, issue: 'missing_table', required: true },
];

test('a database of 10.0 under 11.0: 0011 to 0013 are required; the status and the problems are not ok', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix, '11.0.0');

    await sqlane.schema.migrate({ targetVersion: '10.0.0' });
    await expect(sqlane.schema.getMigrationStatus()).resolves.toStrictEqual({
        ok: false, missingRequired: [...FAIR_GROUPS, ...REPLIES], missingOptional: LIMIT_TURNS, unknownApplied: [],
    });
    await expect(sqlane.schema.findSchemaProblems()).resolves.toStrictEqual({ ok: false, problems: [
        { table: `${tablePrefix}jobs`, column: 'fair_group', issue: 'missing_column', required: true },
        { table: `${tablePrefix}jobs`, column: 'reply_lane', issue: 'missing_column', required: true },
        {
            table: `${tablePrefix}jobs`,
            index: `${tablePrefix}${FAIR_GROUP_INDEX}`,
            issue: 'missing_index',
            required: true,
        },
        ...turnIndexProblems(tablePrefix),
        ...schedulesProblems(tablePrefix, true),
        ...replyProblems(tablePrefix),
        ...turnTableProblems(tablePrefix),
    ] });
});

/** The jobs of TEN_X_SCHEDULES_SQL: of the schedule tick:a:b, unfinished or not, and an ordinary one */
const TEN_X_JOBS = [
    ['tick:schedule:a:b:2026-01-01T00:00:00.000Z', 'pending'],
    ['tick:schedule:a:b:2026-01-01T00:01:00.000Z', 'running'],
    ['tick:schedule:a:b:2025-12-31T23:59:00.000Z', 'completed'],
    ['tick:schedule', 'pending'],
    ['tick:ordinary', 'blocked'],
];

/** @type {Record<'mysql' | 'postgres', (p: string) => string[]>} Schedules and jobs as 11.0 before 0014 left them */
const TEN_X_SCHEDULES_SQL = {
    mysql: p => [
        `INSERT INTO ${p}schedules (id, lane, spec, last_slot_at, created_at, updated_at, paused_at) VALUES
            ('report:k', 'report', 'cron 0 3 * * * Europe/Berlin', UTC_TIMESTAMP(3), UTC_TIMESTAMP(3),
                UTC_TIMESTAMP(3), UTC_TIMESTAMP(3)),
            ('tick:a:b', 'tick', 'every 60000', UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), NULL),
            ('odd:k', 'odd', 'unknown', UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), NULL),
            ('keyless', 'keyless', 'every 1000', UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), NULL)`,
        ...TEN_X_JOBS.map(([id, status]) => `INSERT INTO ${p}jobs (id, lane, status, run_at, max_attempts, max_stalls,
            enqueue_token, completed_retention_ms, failed_retention_ms, created_at, updated_at)
            VALUES ('${id}', 'tick', '${status}', UTC_TIMESTAMP(3), 3, 2, 't', 0, 0, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))`),
    ],
    postgres: p => [
        `INSERT INTO ${p}schedules (id, lane, spec, last_slot_at, created_at, updated_at, paused_at) VALUES
            ('report:k', 'report', 'cron 0 3 * * * Europe/Berlin', now(), now(), now(), now()),
            ('tick:a:b', 'tick', 'every 60000', now(), now(), now(), NULL),
            ('odd:k', 'odd', 'unknown', now(), now(), now(), NULL),
            ('keyless', 'keyless', 'every 1000', now(), now(), now(), NULL)`,
        ...TEN_X_JOBS.map(([id, status]) => `INSERT INTO ${p}jobs (id, lane, status, run_at, max_attempts, max_stalls,
            enqueue_token, completed_retention_ms, failed_retention_ms, created_at, updated_at)
            VALUES ('${id}', 'tick', '${status}', now(), 3, 2, 't', 0, 0, now(), now())`),
    ],
};

/** @type {Record<'mysql' | 'postgres', string>} The interval start, in ms */
const EVERY_FROM_MS_SQL = {
    mysql: 'TIMESTAMPDIFF(MICROSECOND, \'1970-01-01\', every_from) DIV 1000',
    postgres: '(extract(epoch FROM every_from) * 1000)::bigint',
};

/**
 * @param {string} tablePrefix
 * @returns {Promise<Record<string, unknown>[]>} The rows of the schedules after 0014, numbers as numbers.
 */
async function convertedRows(tablePrefix) {
    const quote = isMysqlFamily ? '`' : '"';
    const rows = await database.query(`
        SELECT id, lane, ${quote}key${quote}, defined_in, timing_cron, timing_time_zone, timing_every_ms,
               ${EVERY_FROM_MS_SQL[database.family]} AS every_from_ms, catch_up, overlap, paused_at IS NOT NULL AS paused,
               payload IS NULL AND definition_hash IS NULL AND next_scheduled_at IS NULL AND fire_at IS NULL
                   AS no_copy,
               last_slot_at = created_at AS slot_kept
          FROM ${tablePrefix}schedules ORDER BY id`);

    return rows.map(row => Object.assign(row, {
        timing_every_ms: row.timing_every_ms === null ? null : Number(row.timing_every_ms),
        every_from_ms: row.every_from_ms === null ? null : Number(row.every_from_ms),
        paused: Boolean(Number(row.paused)),
        no_copy: Boolean(Number(row.no_copy)),
        slot_kept: Boolean(Number(row.slot_kept)),
    }));
}

/** The rows of TEN_X_SCHEDULES_SQL after 0014: no definition copy, no next time yet, the latest handled time kept */
const CONVERTED = [
    {
        id: 'odd:k', lane: 'odd', key: 'k', defined_in: 'code', timing_cron: null, timing_time_zone: null,
        timing_every_ms: null, every_from_ms: null, catch_up: 'latest', overlap: 'allow', paused: false,
    },
    {
        id: 'report:k', lane: 'report', key: 'k', defined_in: 'code', timing_cron: '0 3 * * *',
        timing_time_zone: 'Europe/Berlin', timing_every_ms: null, every_from_ms: null, catch_up: 'latest',
        overlap: 'allow', paused: true,
    },
    {
        id: 'tick:a:b', lane: 'tick', key: 'a:b', defined_in: 'code', timing_cron: null, timing_time_zone: null,
        timing_every_ms: 60_000, every_from_ms: 0, catch_up: 'latest', overlap: 'allow', paused: false,
    },
].map(row => Object.assign(row, { no_copy: true, slot_kept: true }));

/**
 * @param {string} tablePrefix
 * @returns {Promise<Record<string, unknown>[]>} The rows of the unfinished jobs.
 */
function unfinishedRows(tablePrefix) {
    return database.query(
        `SELECT lane, schedule_key, job_id FROM ${tablePrefix}schedule_unfinished_jobs ORDER BY job_id`,
    );
}

/** The unfinished rows of TEN_X_JOBS: the pending and the running job of tick:a:b */
const UNFINISHED_OF_TEN_X = TEN_X_JOBS.slice(0, 2).toSorted().map(([jobId]) => ({
    lane: 'tick', schedule_key: 'a:b', job_id: jobId,
}));

test('a database of 11.0 before 0014: the rows of 10.x convert, keyless rows go, unfinished jobs are found; '
    + 'rollback brings the spec back and deletes the database-defined schedules', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix, '11.0.0');

    await migrateAllBut(tablePrefix, 2, TEN_X_SCHEDULES_SQL[database.family](tablePrefix));
    await expect(sqlane.schema.getMigrationStatus())
        .resolves.toMatchObject({ ok: false, missingRequired: ['0014_schedules_as_data'], missingOptional: LIMIT_TURNS });
    await expect(sqlane.schema.migrate()).resolves.toStrictEqual({ applied: ['0014_schedules_as_data', ...LIMIT_TURNS] });

    await expect(convertedRows(tablePrefix)).resolves.toStrictEqual(CONVERTED);
    await expect(unfinishedRows(tablePrefix)).resolves.toStrictEqual(UNFINISHED_OF_TEN_X);
    await expect(sqlane.schema.findSchemaProblems()).resolves.toStrictEqual(NO_PROBLEM);

    // The paused row of 10.x: one reason, 'paused_globally', from its pause time; no next time
    const [{ ms: pausedMs }] = await database.query(`SELECT ${PAUSED_AT_MS} AS ms FROM ${tablePrefix}schedules
        WHERE id = 'report:k'`);

    await expect(sqlane.schedules.get({ schedule: { lane: 'report', key: 'k' } })).resolves.toMatchObject({
        paused: true,
        pauses: [{ reason: 'paused_globally', pausedAt: new Date(Number(pausedMs)) }],
        nextScheduledAt: null,
        labels: {},
    });
    await expect(sqlane.schedules.get({ schedule: { lane: 'tick', key: 'a:b' } }))
        .resolves.toMatchObject({ paused: false, pauses: [] });
    // A database-defined schedule, with a label: 10.x cannot have it
    await sqlane.schedules.create({ connection: testAdapter.pool, schedule: { lane: testLane('digest'), key: 'u1',
        timing: { every: '1h' }, payload: { userId: 1 }, labels: { tenant: '1' } } });

    await expect(sqlane.schema.rollback({ targetVersion: '10.1.0' }))
        .resolves.toStrictEqual({ reverted: REPLIES_REVERTED });
    // paused_at stays: a rollback keeps the schedule paused
    await expect(database.query(`SELECT id FROM ${tablePrefix}schedules WHERE paused_at IS NOT NULL`))
        .resolves.toStrictEqual([{ id: 'report:k' }]);
    await expect(database.query(`SELECT id, spec FROM ${tablePrefix}schedules ORDER BY id`)).resolves.toStrictEqual([
        { id: 'odd:k', spec: 'unknown' },
        { id: 'report:k', spec: 'cron 0 3 * * * Europe/Berlin' },
        { id: 'tick:a:b', spec: 'every 60000' },
    ]);
    await expect(listTables(tablePrefix)).resolves.not.toContain(`${tablePrefix}schedule_coverage`);
    await expect(sqlane.schema.migrate()).resolves.toStrictEqual({ applied: SINCE_11 });
    await expect(sqlane.schema.findSchemaProblems()).resolves.toStrictEqual(NO_PROBLEM);
    // Migrated again: no code-defined row in its place
    await expect(sqlane.schedules.get({ schedule: { lane: 'digest', key: 'u1' } })).resolves.toBeNull();
});

test.runIf(isMysqlFamily)('0014 cut after each of its steps (no record): migrate() runs it again, the rows convert '
    + 'once', async () => {
    const steps = migrationOf('', '0014_schedules_as_data').statements.length;

    for (let cut = 1; cut < steps; cut++) {
        const tablePrefix = nextPrefix();
        const sqlane = sqlaneOf(tablePrefix, '11.0.0');
        const done = migrationOf(tablePrefix, '0014_schedules_as_data').statements.slice(0, cut);

        // oxlint-disable-next-line no-await-in-loop -- one cut after the other
        await migrateAllBut(tablePrefix, 2, [
            ...TEN_X_SCHEDULES_SQL[database.family](tablePrefix),
            ...done.map(stepSql),
        ]);
        // oxlint-disable-next-line no-await-in-loop -- one cut after the other
        await expect(sqlane.schema.migrate()).resolves.toStrictEqual({ applied: ['0014_schedules_as_data', ...LIMIT_TURNS] });
        // oxlint-disable-next-line no-await-in-loop -- one cut after the other
        await expect(convertedRows(tablePrefix)).resolves.toStrictEqual(CONVERTED);
        // oxlint-disable-next-line no-await-in-loop -- one cut after the other
        await expect(unfinishedRows(tablePrefix)).resolves.toStrictEqual(UNFINISHED_OF_TEN_X);
        // oxlint-disable-next-line no-await-in-loop -- one cut after the other
        await expect(sqlane.schema.findSchemaProblems()).resolves.toStrictEqual(NO_PROBLEM);
    }
}, 120_000);

test('a database of 10.1 under 11.0: 0012 and 0013 are required; migrate() adds them; the jobs stay', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix, '11.0.0');

    await sqlane.schema.migrate({ targetVersion: '10.1.0' });
    await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('build'), payload: {} });
    await expect(sqlane.schema.getMigrationStatus()).resolves.toStrictEqual({
        ok: false, missingRequired: REPLIES, missingOptional: LIMIT_TURNS, unknownApplied: [],
    });
    await expect(sqlane.schema.findSchemaProblems()).resolves.toStrictEqual({ ok: false, problems: [
        { table: `${tablePrefix}jobs`, column: 'reply_lane', issue: 'missing_column', required: true },
        ...turnIndexProblems(tablePrefix),
        ...schedulesProblems(tablePrefix, true),
        ...replyProblems(tablePrefix),
        ...turnTableProblems(tablePrefix),
    ] });

    await expect(sqlane.schema.migrate()).resolves.toStrictEqual({ applied: SINCE_11 });
    await expect(database.query(`SELECT lane, reply_lane FROM ${tablePrefix}jobs`))
        .resolves.toStrictEqual([{ lane: 'build', reply_lane: null }]);
    await expect(sqlane.schema.getMigrationStatus()).resolves.toStrictEqual(STATUS_OK);
    await expect(sqlane.schema.findSchemaProblems()).resolves.toStrictEqual(NO_PROBLEM);
});

/**
 * @param {string} tablePrefix
 * @returns {Promise<string[]>} The parts of 0012 and 0013 that exist, by the catalog: `<table>.<column>`, sorted.
 */
async function replyParts(tablePrefix) {
    const rows = database.family === 'mysql'
        ? await database.query(`
            SELECT table_name AS t, column_name AS c FROM information_schema.columns
             WHERE table_schema = DATABASE() AND (
                (table_name = CONCAT(?, 'jobs') AND column_name = 'reply_lane')
                OR table_name IN (CONCAT(?, 'replies'), CONCAT(?, 'progress')))
        `, [tablePrefix, tablePrefix, tablePrefix])
        : await database.query(`
            SELECT table_name AS t, column_name AS c FROM information_schema.columns
             WHERE table_schema = current_schema() AND (
                (table_name = $1 || 'jobs' AND column_name = 'reply_lane')
                OR table_name IN ($1 || 'replies', $1 || 'progress'))
        `, [tablePrefix]);

    return rows.map(row => `${String(row.t).slice(tablePrefix.length)}.${String(row.c)}`).toSorted();
}

test('rollback to 10.1.0: the addresses, reply_lane and the progress are dropped; again: nothing; migrate() adds '
    + 'them again', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix, '11.0.0');

    await sqlane.schema.migrate();
    await expect(replyParts(tablePrefix)).resolves.toHaveLength(18);

    await expect(sqlane.schema.rollback({ targetVersion: '10.1.0' }))
        .resolves.toStrictEqual({ reverted: REPLIES_REVERTED });
    await expect(replyParts(tablePrefix)).resolves.toStrictEqual([]);
    await expect(recordedIds(tablePrefix)).resolves.toStrictEqual(ALL_MIGRATIONS.slice(0, -SINCE_11.length).toSorted());
    await expect(sqlane.schema.rollback({ targetVersion: '10.1.0' })).resolves.toStrictEqual({ reverted: [] });

    await expect(sqlane.schema.migrate()).resolves.toStrictEqual({ applied: SINCE_11 });
    await expect(sqlane.schema.migrate()).resolves.toStrictEqual({ applied: [] });
    await expect(replyParts(tablePrefix)).resolves.toHaveLength(18);
    await expect(sqlane.schema.findSchemaProblems()).resolves.toStrictEqual(NO_PROBLEM);
});

test.runIf(isMysqlFamily)('0012 cut after the CREATE TABLE (no column, no record): migrate() runs it again', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix, '11.0.0');
    const [createStep] = migrationOf(tablePrefix, '0012_replies').statements;

    await sqlane.schema.migrate({ targetVersion: '10.1.0' });
    await database.query(stepSql(createStep));

    await expect(sqlane.schema.migrate()).resolves.toStrictEqual({ applied: SINCE_11 });
    await expect(sqlane.schema.findSchemaProblems()).resolves.toStrictEqual(NO_PROBLEM);
});

test.runIf(isMysqlFamily)('a rollback of 0012 cut after the DROP TABLE (column and record kept) runs again', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix, '11.0.0');

    await sqlane.schema.migrate({ targetVersion: '11.0.0' });
    // 0014 and 0013 reverted, then 0012 cut after its first step
    await database.query(`DROP TABLE ${tablePrefix}schedule_coverage`);
    await database.query(`DROP TABLE ${tablePrefix}schedule_unfinished_jobs`);
    await database.query(`DELETE FROM ${tablePrefix}migrations WHERE id = '0014_schedules_as_data'`);
    await database.query(`DROP TABLE ${tablePrefix}progress`);
    await database.query(`DELETE FROM ${tablePrefix}migrations WHERE id = '0013_progress'`);
    await database.query(`DROP TABLE ${tablePrefix}replies`);

    await expect(sqlane.schema.rollback({ targetVersion: '10.1.0' }))
        .resolves.toStrictEqual({ reverted: ['0012_replies'] });
    await expect(replyParts(tablePrefix)).resolves.toStrictEqual([]);
    await expect(recordedIds(tablePrefix)).resolves.not.toContain('0012_replies');
});

test('rollback to 9.0.0: the paused lanes and the pause of the schedules are dropped; migrate() adds them again, '
    + 'empty', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix, '10.0.0');

    await migrateAllBut(tablePrefix, SINCE_LANES.length, EIGHT_ROWS_SQL[database.family](tablePrefix));
    await sqlane.schema.migrate();
    await runAll(PAUSE_ROWS_SQL[database.family](tablePrefix));

    await expect(sqlane.schema.rollback({ targetVersion: '9.0.0' }))
        .resolves.toStrictEqual({ reverted: [...REPLIES_REVERTED, ...FAIR_GROUPS, ...PAUSE] });
    await expect(pauseParts(tablePrefix)).resolves.toStrictEqual([]);
    await expect(sqlane.schema.findSchemaProblems()).resolves.toMatchObject({
        ok: false,
        problems: expect.arrayContaining([
            { table: `${tablePrefix}schedules`, column: 'paused_at', issue: 'missing_column', required: true },
            { table: `${tablePrefix}paused_lanes`, issue: 'missing_table', required: true },
        ]),
    });

    await expect(sqlane.schema.migrate()).resolves.toStrictEqual({ applied: [...PAUSE, ...FAIR_GROUPS, ...SINCE_11] });
    await expect(database.query(`SELECT id, paused_at FROM ${tablePrefix}schedules`))
        .resolves.toStrictEqual([{ id: 'build:nightly', paused_at: null }]);
    await expect(database.query(`SELECT lane FROM ${tablePrefix}paused_lanes`)).resolves.toStrictEqual([]);
});

test.runIf(isMysqlFamily)('0010 cut after its statements (no record): migrate() runs it again', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix, '10.0.0');

    await sqlane.schema.migrate({ targetVersion: '9.0.0' });
    await runAll(migrationOf(tablePrefix, '0010_pause').statements.map(stepSql));

    await expect(sqlane.schema.migrate()).resolves.toStrictEqual({ applied: [...PAUSE, ...FAIR_GROUPS, ...SINCE_11] });
    await expect(pauseParts(tablePrefix)).resolves.toStrictEqual(PAUSE_COLUMNS);
    await expect(sqlane.schema.findSchemaProblems()).resolves.toStrictEqual(NO_PROBLEM);
});

test.runIf(isMysqlFamily)('a rollback of 0010 cut after its statements (record kept) runs again', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix, '10.0.0');

    await sqlane.schema.migrate();
    await runAll(/** @type {import('../../src/migrations.js').Step[]} */ (
        migrationOf(tablePrefix, '0010_pause').down).map(stepSql));

    await expect(sqlane.schema.rollback({ targetVersion: '9.0.0' }))
        .resolves.toStrictEqual({ reverted: [...REPLIES_REVERTED, ...FAIR_GROUPS, ...PAUSE] });
    await expect(pauseParts(tablePrefix)).resolves.toStrictEqual([]);
    await expect(recordedIds(tablePrefix)).resolves.not.toContain('0010_pause');
});

test('a runner without 0010 or 0012: start() and drain() reject with a SchemaNotReadyError (missing_migrations); after '
    + 'migrate(), they run',
async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix, '10.0.0');
    const runner = runnerOf(sqlane);
    const message = 'the migration 0010_pause is not applied: run schema.migrate()';
    const reason = 'missing_migrations';

    runner.mount([handle('build', () => {})]);
    await expect(runner.drain()).rejects.toThrow(new SchemaNotReadyError(
        `drain(): the table ${tablePrefix}migrations is missing: run schema.migrate()`,
        { reason },
    ));
    await sqlane.schema.migrate({ targetVersion: '9.0.0' });
    await expect(runner.drain()).rejects.toThrow(new SchemaNotReadyError(`drain(): ${message}`, { reason }));
    await expect(runner.start()).rejects.toThrow(new SchemaNotReadyError(`start(): ${message}`, { reason }));
    await sqlane.schema.migrate({ targetVersion: '10.1.0' });
    await expect(runner.start()).rejects.toThrow(new SchemaNotReadyError(
        'start(): the migration 0012_replies is not applied: run schema.migrate()',
        { reason },
    ));

    await sqlane.schema.migrate();
    await sqlane.enqueue({ connection: testAdapter.pool, lane: testLane('build'), payload: {} });
    await expect(runner.drain()).resolves.toStrictEqual({ completed: 1, retried: 0, failed: 0 });
    await runner.start();
    await sqlane.close({ deadline: 0 });
});

test('concurrent migrations apply each version once', async () => {
    const tablePrefix = nextPrefix();
    const results = await Promise.all([sqlaneOf(tablePrefix).schema.migrate(), sqlaneOf(tablePrefix).schema.migrate()]);

    expect(results.flatMap(result => result.applied)).toStrictEqual(ALL_MIGRATIONS);
});

test('ids are case-sensitive', async () => {
    const tablePrefix = nextPrefix();
    await sqlaneOf(tablePrefix).schema.migrate();
    await database.query(INSERT_TWO_PAYLOADS_SQL[database.family](`${tablePrefix}payloads`), ['job:ABC', 'job:abc']);

    await expect(database.query(`SELECT id FROM ${tablePrefix}payloads ORDER BY id`))
        .resolves.toStrictEqual([{ id: 'job:ABC' }, { id: 'job:abc' }]);
});

test('waits for the migration lock up to lockTimeout', async () => {
    const tablePrefix = nextPrefix();
    const lockName = `${tablePrefix}migrations`;
    const { lock, unlock } = LOCK_SQL[database.family];

    await database.query(lock, [lockName]);

    try {
        await expect(sqlaneOf(tablePrefix).schema.migrate({ lockTimeout: '1s' }))
            .rejects.toThrow(MigrationLockTimeoutError);
    } finally {
        await database.query(unlock, [lockName]);
    }

    await expect(sqlaneOf(tablePrefix).schema.migrate({ lockTimeout: '1s' }))
        .resolves.toStrictEqual({ applied: ALL_MIGRATIONS });
});

test('targetVersion: the migrations tagged up to it, then the next ones', async () => {
    const sqlane = sqlaneOf(nextPrefix());

    await expect(sqlane.schema.migrate({ targetVersion: '6.0.0' }))
        .resolves.toStrictEqual({ applied: ALL_MIGRATIONS.slice(0, -SINCE_JOB_LIST.length) });
    await expect(sqlane.schema.migrate({ targetVersion: '7.1.0' })).resolves.toStrictEqual({ applied: JOB_LIST });
    await expect(sqlane.schema.migrate({ targetVersion: '9.0.0' })).resolves.toStrictEqual({ applied: LANES });
    await expect(sqlane.schema.migrate({ targetVersion: '10.0.0' })).resolves.toStrictEqual({ applied: PAUSE });
    await expect(sqlane.schema.migrate({ targetVersion: '10.1.0' })).resolves.toStrictEqual({ applied: FAIR_GROUPS });
    await expect(sqlane.schema.migrate()).resolves.toStrictEqual({ applied: SINCE_11 });
    await expect(sqlane.schema.migrate()).resolves.toStrictEqual({ applied: [] });
});

test('a targetVersion with no migration of its own: the migrations tagged below it', async () => {
    await expect(sqlaneOf(nextPrefix()).schema.migrate({ targetVersion: '7.0.4' }))
        .resolves.toStrictEqual({ applied: ALL_MIGRATIONS.slice(0, -SINCE_JOB_LIST.length) });
});

test('without targetVersion: every known migration, also those tagged above the installed version', async () => {
    await expect(sqlaneOf(nextPrefix(), '7.0.4').schema.migrate()).resolves.toStrictEqual({ applied: ALL_MIGRATIONS });
});

test('a targetVersion above the installed version, up to the highest tag (merged before its release)', async () => {
    await expect(sqlaneOf(nextPrefix(), '7.0.4').schema.migrate({ targetVersion: '12.5.0' }))
        .resolves.toStrictEqual({ applied: ALL_MIGRATIONS });
});

test('an installed pre-release counts as its base version', async () => {
    await expect(sqlaneOf(nextPrefix(), '10.0.0-rc.1').schema.migrate({ targetVersion: '10.0.0' }))
        .resolves.toStrictEqual({ applied: ALL_MIGRATIONS.slice(0, -(FAIR_GROUPS.length + SINCE_11.length)) });
});

test.each([
    { targetVersion: '5.9.0', installed: '7.1.0' },
    { targetVersion: '12.5.1', installed: '10.0.0' },
    { targetVersion: '12.5.1', installed: '7.0.4' },
    { targetVersion: '12.5.1', installed: '10.0.0-rc.1' },
    { targetVersion: 'v7.1.0', installed: '7.1.0' },
    { targetVersion: '7.1.0-rc.1', installed: '7.1.0' },
    { targetVersion: null, installed: '7.1.0' },
])('targetVersion $targetVersion, $installed installed: an InvalidParamsError, nothing applied', async ({
    targetVersion, installed,
}) => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix, installed);

    await expect(sqlane.schema.migrate({ targetVersion: /** @type {any} */ (targetVersion) }))
        .rejects.toThrow(InvalidParamsError);
    await expect(listTables(tablePrefix)).resolves.toStrictEqual([]);
});

/**
 * @param {string} tablePrefix
 * @returns {Promise<boolean>} The index of 0008_job_list exists, by the catalog.
 */
async function hasJobsList(tablePrefix) {
    return (await database.query(JOBS_LIST_SQL[database.family], [tablePrefix])).length > 0;
}

/**
 * @param {string} tablePrefix
 * @returns {Promise<string[]>} The recorded ids, sorted.
 */
async function recordedIds(tablePrefix) {
    const rows = await database.query(`SELECT id FROM ${tablePrefix}migrations ORDER BY id`);

    return rows.map(row => String(row.id));
}

test('a database that a newer version migrated (an unknown recorded migration): start(), drain() and enqueue run; '
    + 'migrate() ignores it; getMigrationStatus() lists it, ok; rollback() and drop() reject before any change',
async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix);
    const runner = runnerOf(sqlane);
    const build = testLane('build');

    await sqlane.schema.migrate();
    await database.query(`INSERT INTO ${tablePrefix}migrations (id, applied_at) VALUES ('0099_future', `
        + `${TIME_SQL[database.family].now})`);

    const tables = await listTables(tablePrefix);

    runner.mount([handle(build, () => {})]);
    await sqlane.enqueue({ connection: testAdapter.pool, lane: build, payload: {} });
    await expect(runner.drain()).resolves.toStrictEqual({ completed: 1, retried: 0, failed: 0 });
    await expect(sqlane.schema.migrate()).resolves.toStrictEqual({ applied: [] });
    await expect(sqlane.schema.getMigrationStatus()).resolves.toStrictEqual({
        ok: true,
        missingRequired: [],
        missingOptional: [],
        unknownApplied: ['0099_future'],
    });

    const reason = 'unknown_migrations';

    await expect(sqlane.schema.rollback({ targetVersion: '6.0.0' })).rejects.toMatchObject({ reason });
    await expect(sqlane.schema.rollback({ targetVersion: '6.0.0' })).rejects.toBeInstanceOf(SchemaNotReadyError);
    await expect(sqlane.schema.drop()).rejects.toMatchObject({ reason });
    await expect(sqlane.schema.drop()).rejects.toBeInstanceOf(SchemaNotReadyError);
    await expect(listTables(tablePrefix)).resolves.toStrictEqual(tables);
    await expect(recordedIds(tablePrefix)).resolves.toStrictEqual([...ALL_MIGRATIONS, '0099_future'].toSorted());
    await runner.start();
    await expect(sqlane.enqueue({
        connection: testAdapter.pool,
        lane: build,
        payload: {},
    })).resolves.toMatchObject({ created: true });
    await sqlane.close({ deadline: 0 });
});

test('without the tables, through mysql2 or pg: enqueue, in a transaction too, and jobs.get reject with a '
    + 'SchemaNotReadyError, the error of the driver as its cause', async () => {
    const sqlane = sqlaneOf(nextPrefix());

    await sqlane.schema.migrate();
    await expect(checkSchemaNotReady(sqlane, testAdapter.pool, async (func) => {
        const connection = await testAdapter.connect();

        try {
            await connection.begin();

            const result = await func(connection.raw);

            await connection.commit();

            return result;
        } catch (error) {
            await connection.rollback();

            throw error;
        } finally {
            connection.release();
        }
    })).resolves.toStrictEqual(SCHEMA_NOT_READY);
});

test('rollback: reverts the migrations tagged above targetVersion; migrate() applies them again', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix);

    await sqlane.schema.migrate();
    await expect(sqlane.schema.rollback({ targetVersion: '6.0.0' }))
        .resolves.toStrictEqual({ reverted: [...REPLIES_REVERTED, ...FAIR_GROUPS, ...PAUSE, ...LANES, ...JOB_LIST] });
    await expect(hasJobsList(tablePrefix)).resolves.toBe(false);
    await expect(recordedIds(tablePrefix))
        .resolves.toStrictEqual(ALL_MIGRATIONS.slice(0, -SINCE_JOB_LIST.length));
    await expect(sqlane.schema.migrate()).resolves.toStrictEqual({ applied: SINCE_JOB_LIST });
    await expect(hasJobsList(tablePrefix)).resolves.toBe(true);
});

test('rollback: nothing above targetVersion, or no table: nothing reverted', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix);

    await expect(sqlane.schema.rollback({ targetVersion: '6.0.0' })).resolves.toStrictEqual({ reverted: [] });
    await expect(listTables(tablePrefix)).resolves.toStrictEqual([]);
    await sqlane.schema.migrate({ targetVersion: '6.0.0' });
    await expect(sqlane.schema.rollback({ targetVersion: '6.0.0' })).resolves.toStrictEqual({ reverted: [] });
    await sqlane.schema.migrate();
    await expect(sqlane.schema.rollback({ targetVersion: '12.5.0' })).resolves.toStrictEqual({ reverted: [] });
    await expect(recordedIds(tablePrefix)).resolves.toStrictEqual(ALL_MIGRATIONS.toSorted());
});

test('rollback: a cut run is finished by running it again (the index gone, its record kept)', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix);

    await sqlane.schema.migrate();
    await database.query(DROP_JOBS_LIST_SQL[database.family](tablePrefix));

    await expect(sqlane.schema.rollback({ targetVersion: '6.0.0' }))
        .resolves.toStrictEqual({ reverted: [...REPLIES_REVERTED, ...FAIR_GROUPS, ...PAUSE, ...LANES, ...JOB_LIST] });
    await expect(recordedIds(tablePrefix))
        .resolves.toStrictEqual(ALL_MIGRATIONS.slice(0, -SINCE_JOB_LIST.length));
});

test('rollback: a migration recorded but unknown to this version: a SchemaNotReadyError (unknown_migrations), nothing '
    + 'reverted', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix);

    await sqlane.schema.migrate();
    await database.query(`INSERT INTO ${tablePrefix}migrations (id, applied_at) VALUES ('0099_future', `
        + `${TIME_SQL[database.family].now})`);

    await expect(sqlane.schema.rollback({ targetVersion: '6.0.0' })).rejects.toThrow(new SchemaNotReadyError(
        'schema.rollback(): migrations unknown to this version are recorded (0099_future): a newer version of sqlane '
        + 'applied them, and their down statements are not in this code',
        { reason: 'unknown_migrations' },
    ));
    await expect(hasJobsList(tablePrefix)).resolves.toBe(true);
    await expect(recordedIds(tablePrefix)).resolves.toContain('0008_job_list');
});

test('rollback: waits for the lock of a table up to lockTimeout, then a MigrationLockTimeoutError', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix);
    const holder = await testAdapter.connect();

    await sqlane.schema.migrate();
    // A transaction that read the table: it holds its lock (PostgreSQL ACCESS SHARE, a MySQL metadata lock)
    await holder.begin();
    await holder.execute(`SELECT count(*) FROM ${tablePrefix}jobs`);

    try {
        const startedAt = Date.now();

        await expect(sqlane.schema.rollback({ targetVersion: '6.0.0', lockTimeout: '1s' }))
            .rejects.toThrow(MigrationLockTimeoutError);
        expect(Date.now() - startedAt).toBeLessThan(5000);
    } finally {
        await holder.rollback();
        holder.release();
    }

    await expect(hasJobsList(tablePrefix)).resolves.toBe(true);
    await expect(recordedIds(tablePrefix)).resolves.toContain('0008_job_list');
});

test.runIf(isMysqlFamily)('rollback: the lock_wait_timeout of the session is restored, after a timeout too', async () => {
    const pool = mysql.createPool({ uri: inject('databaseUrl'), connectionLimit: 1 });
    const dialect = /** @type {'mysql' | 'mariadb'} */ (database.dialect);
    const tablePrefix = nextPrefix();
    const sqlane = createSqlane({ adapter: mysql2Adapter(pool, { dialect }), tablePrefix });
    const holder = await testAdapter.connect();
    const sessionTimeout = async () => {
        const [rows] = await pool.query('SELECT @@SESSION.lock_wait_timeout AS seconds');

        return Number(/** @type {any} */ (rows)[0].seconds);
    };

    try {
        await pool.query('SET SESSION lock_wait_timeout = 77');
        await sqlane.schema.migrate();
        await holder.begin();
        await holder.execute(`SELECT count(*) FROM ${tablePrefix}jobs`);
        await expect(sqlane.schema.rollback({ targetVersion: '6.0.0', lockTimeout: '1s' }))
            .rejects.toThrow(MigrationLockTimeoutError);
        await expect(sessionTimeout()).resolves.toBe(77);
        await holder.rollback();
        await sqlane.schema.rollback({ targetVersion: '6.0.0', lockTimeout: '1s' });
        await expect(sessionTimeout()).resolves.toBe(77);
    } finally {
        // An assertion that failed before the rollback above leaves the holder's transaction open
        await holder.rollback().catch(() => {});
        holder.release();
        await sqlane.close({ deadline: 0 });
        await pool.end();
    }
});

/** The tables of a migrate to 6.0.0, in the order that drop() names them: migrations last */
const TABLES_OF_6 = ['jobs', 'payloads', 'schedules', 'concurrency_slots', 'rate_limits', 'migrations'];
/** The tables of a full migrate, in the order that drop() names them: migrations last */
const ALL_TABLES = [
    'jobs', 'payloads', 'schedules', 'schedule_unfinished_jobs', 'schedule_coverage', 'schedule_labels',
    'schedule_job_ends', 'concurrency_slots', 'rate_limits', 'paused_lanes', 'replies', 'progress', ...TURN_TABLES,
    'migrations',
];

test('drop: every table of the prefix, migrations last; migrate() works again', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix);

    await sqlane.schema.migrate();
    await expect(sqlane.schema.drop()).resolves.toStrictEqual({ dropped: ALL_TABLES.map(t => `${tablePrefix}${t}`) });
    await expect(listTables(tablePrefix)).resolves.toStrictEqual([]);
    await expect(sqlane.schema.migrate()).resolves.toStrictEqual({ applied: ALL_MIGRATIONS });
});

test('drop: a prefix pinned at 6.0.0, dropped whole', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix);

    await sqlane.schema.migrate({ targetVersion: '6.0.0' });
    await expect(sqlane.schema.drop()).resolves.toStrictEqual({ dropped: TABLES_OF_6.map(t => `${tablePrefix}${t}`) });
    await expect(listTables(tablePrefix)).resolves.toStrictEqual([]);
});

test('drop: a prefix of 5.x, with its mutexes and job_keys, dropped whole', async () => {
    const tablePrefix = nextPrefix();

    await migrateAllBut(
        tablePrefix,
        SIX.length + RATE_LIMITS.length + SINCE_JOB_LIST.length,
        FIVE_X_ROWS_SQL[database.family](tablePrefix),
    );

    await expect(sqlaneOf(tablePrefix).schema.drop()).resolves.toStrictEqual({
        dropped: ['jobs', 'payloads', 'schedules', 'mutexes', 'job_keys', 'migrations'].map(t => `${tablePrefix}${t}`),
    });
    await expect(listTables(tablePrefix)).resolves.toStrictEqual([]);
});

test('drop: an empty prefix: nothing dropped', async () => {
    await expect(sqlaneOf(nextPrefix()).schema.drop()).resolves.toStrictEqual({ dropped: [] });
});

test.each([
    { tables: 'a jobs table of the app', sql: [
        (/** @type {string} */ p) => `CREATE TABLE ${p}jobs (id int PRIMARY KEY)`,
    ] },
    { tables: 'a migrations table of the app, with integer ids', sql: [
        (/** @type {string} */ p) => `CREATE TABLE ${p}migrations (id int PRIMARY KEY, name varchar(100))`,
        (/** @type {string} */ p) => `INSERT INTO ${p}migrations (id, name) VALUES (1, 'users')`,
    ] },
    { tables: 'a migrations table of the app, with its own ids', sql: [
        (/** @type {string} */ p) => `CREATE TABLE ${p}migrations (id varchar(64) PRIMARY KEY)`,
        (/** @type {string} */ p) => `INSERT INTO ${p}migrations (id) VALUES ('20260101_users')`,
    ] },
])('drop: $tables under the prefix: a ConfigError, nothing dropped', async ({ sql }) => {
    const tablePrefix = nextPrefix();

    for (const statement of sql) {
        // oxlint-disable-next-line no-await-in-loop -- in order
        await database.query(statement(tablePrefix));
    }

    const tables = await listTables(tablePrefix);

    await expect(sqlaneOf(tablePrefix).schema.drop()).rejects.toThrow(new ConfigError(
        `schema.drop(): ${tables.join(', ')} not created by sqlane: ${tablePrefix}jobs has no enqueue_token and `
        + `lock_token, and ${tablePrefix}migrations does not record 0001_initial. Nothing dropped`,
    ));
    await expect(listTables(tablePrefix)).resolves.toStrictEqual(tables);
});

test('drop: a migration recorded but unknown to this version: a SchemaNotReadyError (unknown_migrations), nothing '
    + 'dropped', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix);

    await sqlane.schema.migrate();
    await database.query(`INSERT INTO ${tablePrefix}migrations (id, applied_at) VALUES ('0099_future', `
        + `${TIME_SQL[database.family].now})`);

    await expect(sqlane.schema.drop()).rejects.toThrow(new SchemaNotReadyError(
        'schema.drop(): migrations unknown to this version are recorded (0099_future): a newer version of sqlane '
        + 'applied them, and its tables would be left behind',
        { reason: 'unknown_migrations' },
    ));
    await expect(listTables(tablePrefix)).resolves.toHaveLength(ALL_TABLES.length);
});

test('drop: waits for the lock of a table up to lockTimeout, then a MigrationLockTimeoutError', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix);
    const holder = await testAdapter.connect();

    await sqlane.schema.migrate();
    await holder.begin();
    await holder.execute(`SELECT count(*) FROM ${tablePrefix}jobs`);

    try {
        const startedAt = Date.now();

        await expect(sqlane.schema.drop({ lockTimeout: '1s' })).rejects.toThrow(MigrationLockTimeoutError);
        expect(Date.now() - startedAt).toBeLessThan(5000);
    } finally {
        await holder.rollback();
        holder.release();
    }

    await expect(listTables(tablePrefix)).resolves.toHaveLength(ALL_TABLES.length);
});

/** @type {Record<'mysql' | 'postgres', (p: string) => string[]>} A column dropped, a type, a collation, a NOT NULL */
const BROKEN_COLUMNS_SQL = {
    mysql: p => [
        `ALTER TABLE ${p}jobs DROP COLUMN rate_limits`,
        `ALTER TABLE ${p}jobs MODIFY finished_at DATETIME NULL`,
        `ALTER TABLE ${p}jobs MODIFY failure_lane VARCHAR(128) CHARACTER SET utf8mb4 NULL`,
        `ALTER TABLE ${p}jobs MODIFY updated_at DATETIME(3) NULL`,
    ],
    postgres: p => [
        `ALTER TABLE ${p}jobs DROP COLUMN rate_limits`,
        `ALTER TABLE ${p}jobs ALTER COLUMN finished_at TYPE timestamptz`,
        `ALTER TABLE ${p}jobs ALTER COLUMN failure_lane TYPE varchar(128) COLLATE "default"`,
        `ALTER TABLE ${p}jobs ALTER COLUMN updated_at DROP NOT NULL`,
    ],
};

/** @type {Record<'mysql' | 'postgres', { finishedAt: string[], failureLane: RegExp }>} Expected and found */
const BROKEN_TYPES = {
    mysql: { finishedAt: ['datetime(3)', 'datetime'], failureLane: /^varchar\(128\) collate utf8mb4_/u },
    postgres: {
        finishedAt: ['timestamp(3) with time zone', 'timestamp with time zone'],
        failureLane: /^character varying\(128\) collate default$/u,
    },
};

/** @type {Record<'mysql' | 'postgres', (p: string, columns: string) => string>} jobs_list again, on other columns */
const JOBS_LIST_ON_SQL = {
    mysql: (p, columns) => `ALTER TABLE ${p}jobs ADD KEY ${p}jobs_list (${columns})`,
    postgres: (p, columns) => `CREATE INDEX ${p}jobs_list ON ${p}jobs (${columns})`,
};

/**
 * @param {string[]} statements
 */
async function runAll(statements) {
    for (const sql of statements) {
        // oxlint-disable-next-line no-await-in-loop -- in order
        await database.query(sql);
    }
}

test.each([
    { path: 'a fresh migrate()', prepare: async (/** @type {string} */ p) => {
        await sqlaneOf(p).schema.migrate();
    } },
    { path: 'the 5.x path', prepare: async (/** @type {string} */ p) => {
        await migrateAllBut(
            p,
            SIX.length + RATE_LIMITS.length + SINCE_JOB_LIST.length,
            FIVE_X_ROWS_SQL[database.family](p),
        );
        await sqlaneOf(p).schema.migrate();
    } },
])('status and problems: none after $path', async ({ prepare }) => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix, '7.1.0');

    await prepare(tablePrefix);

    await expect(sqlane.schema.findSchemaProblems()).resolves.toStrictEqual(NO_PROBLEM);
    await expect(sqlane.schema.getMigrationStatus()).resolves.toStrictEqual(STATUS_OK);
});

test('problems: a column dropped, a type, a collation and a nullability changed', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix, '9.0.0');
    const table = `${tablePrefix}jobs`;
    const { finishedAt, failureLane } = BROKEN_TYPES[database.family];

    await sqlane.schema.migrate();
    await runAll(BROKEN_COLUMNS_SQL[database.family](tablePrefix));

    await expect(sqlane.schema.findSchemaProblems()).resolves.toStrictEqual({ ok: false, problems: [
        { table, column: 'failure_lane', issue: 'wrong_type', expected: expect.any(String),
            found: expect.stringMatching(failureLane), required: true },
        { table, column: 'finished_at', issue: 'wrong_type', expected: finishedAt[0], found: finishedAt[1],
            required: true },
        { table, column: 'updated_at', issue: 'wrong_nullability', expected: 'not null', found: 'null', required: true },
        { table, column: 'rate_limits', issue: 'missing_column', required: true },
    ] });
});

test('problems: jobs_list missing, required from the major that its tag belongs to (9.0.0: over the lane)', async () => {
    const tablePrefix = nextPrefix();
    const problem = { table: `${tablePrefix}jobs`, index: `${tablePrefix}jobs_list`, issue: 'missing_index' };

    await sqlaneOf(tablePrefix).schema.migrate();
    await database.query(DROP_JOBS_LIST_SQL[database.family](tablePrefix));

    await expect(sqlaneOf(tablePrefix, '8.0.0').schema.findSchemaProblems())
        .resolves.toStrictEqual({ ok: true, problems: [{ ...problem, required: false }] });
    await expect(sqlaneOf(tablePrefix, '9.0.0-rc.1').schema.findSchemaProblems())
        .resolves.toStrictEqual({ ok: false, problems: [{ ...problem, required: true }] });
});

test('problems: an index on its columns in another order', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix, '7.1.0');

    await sqlane.schema.migrate();
    await database.query(DROP_JOBS_LIST_SQL[database.family](tablePrefix));
    await database.query(JOBS_LIST_ON_SQL[database.family](tablePrefix, 'created_at, lane, id'));

    await expect(sqlane.schema.findSchemaProblems()).resolves.toStrictEqual({ ok: true, problems: [{
        table: `${tablePrefix}jobs`,
        index: `${tablePrefix}jobs_list`,
        issue: 'wrong_index',
        expected: '(lane, created_at, id)',
        found: '(created_at, lane, id)',
        required: false,
    }] });
});

test.runIf(!isMysqlFamily)('problems: an invalid index (a failed concurrent build)', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix, '7.1.0');

    await sqlane.schema.migrate();
    await database.query('UPDATE pg_index SET indisvalid = false WHERE indexrelid = to_regclass($1)', [
        `${tablePrefix}jobs_list`,
    ]);

    await expect(sqlane.schema.findSchemaProblems()).resolves.toMatchObject({ problems: [{
        issue: 'wrong_index', found: '(lane, created_at, id) invalid',
    }] });
});

test('problems: an extra column and an extra index are ignored', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix, '7.1.0');

    await sqlane.schema.migrate();
    await database.query(`ALTER TABLE ${tablePrefix}jobs ADD COLUMN extra int NULL`);
    await database.query(`CREATE INDEX ${tablePrefix}jobs_extra ON ${tablePrefix}jobs (extra)`);

    await expect(sqlane.schema.findSchemaProblems()).resolves.toStrictEqual(NO_PROBLEM);
});

test('an empty prefix: every table missing, every migration missing; no throw', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix, '7.1.0');

    await expect(sqlane.schema.findSchemaProblems()).resolves.toStrictEqual({
        ok: false,
        problems: [
            ['jobs', true], ['payloads', true], ['schedules', true], ['schedule_unfinished_jobs', false],
            ['schedule_coverage', false], ['schedule_labels', false], ['schedule_job_ends', false],
            ['concurrency_slots', true], ['rate_limits', true],
            ['paused_lanes', false], ['replies', false], ['progress', false],
            ...TURN_TABLES.map(table => [table, false]),
        ].map(([table, required]) => ({ table: `${tablePrefix}${table}`, issue: 'missing_table', required })),
    });
    await expect(sqlane.schema.getMigrationStatus()).resolves.toStrictEqual({
        ok: false,
        missingRequired: ALL_MIGRATIONS.slice(0, -SINCE_JOB_LIST.length),
        missingOptional: SINCE_JOB_LIST,
        unknownApplied: [],
    });
    await expect(listTables(tablePrefix)).resolves.toStrictEqual([]);
});

test('status: a record deleted, and a migration unknown to this version', async () => {
    const tablePrefix = nextPrefix();
    const sqlane = sqlaneOf(tablePrefix, '7.1.0');

    await sqlane.schema.migrate();
    await database.query(`DELETE FROM ${tablePrefix}migrations WHERE id IN ('0004_schedules', '0008_job_list')`);
    await database.query(`INSERT INTO ${tablePrefix}migrations (id, applied_at) VALUES ('0099_future', `
        + `${TIME_SQL[database.family].now})`);

    await expect(sqlane.schema.getMigrationStatus()).resolves.toStrictEqual({
        ok: false,
        missingRequired: ['0004_schedules'],
        missingOptional: JOB_LIST,
        unknownApplied: ['0099_future'],
    });
});

test('the check of the server: the version of the database, through the adapter', async () => {
    const [{ version }] = await testAdapter.adapter.queue.query(SERVER_VERSION_SQL, []);
    const server = parseServerVersion(String(version));
    // `mysql-8.4`, `mariadb-10.11`, `postgres-15`
    const [, major] = database.name.split('-');

    expect(server.dialect).toBe(database.dialect);
    expect(`${server.version}.`.startsWith(`${major}.`)).toBe(true);
});

test('the check of the server: another dialect, a ConfigError before any table', async () => {
    const other = /** @type {const} */ ({ mysql: 'mariadb', mariadb: 'mysql', postgres: 'mysql' })[database.dialect];
    const p = nextPrefix();
    const sqlane = createSqlane({ adapter: { ...testAdapter.adapter, dialect: other }, tablePrefix: p });

    await expect(sqlane.schema.migrate()).rejects.toThrow(ConfigError);
    await expect(sqlane.schema.migrate())
        .rejects.toThrow(`schema.migrate(): "dialect" is "${other}", but the database is `);
    await expect(runnerOf(sqlane).start()).rejects.toThrow(ConfigError);
    await sqlane.close({ deadline: 0 });
    await expect(listTables(p)).resolves.toStrictEqual([]);
});

/**
 * A mysql2 pool of one connection, with the sql_mode of its session: the check of the server reads that session.
 * @param {string} sqlMode
 * @param {{ allowUnsupportedDbConfiguration?: boolean }} [options]
 * @returns {Promise<{ adapter: import('../../src/types.js').Adapter<any>, pool: import('mysql2/promise').Pool }>}
 */
async function adapterWithSqlMode(sqlMode, options = {}) {
    const pool = mysql.createPool({ uri: inject('databaseUrl'), connectionLimit: 1 });
    const dialect = /** @type {'mysql' | 'mariadb'} */ (database.dialect);

    await pool.query(`SET SESSION sql_mode = ${sqlMode}`);

    return { adapter: mysql2Adapter(pool, { dialect, ...options }), pool };
}

const LACKING_STRICT = `the sql_mode of ${inject('databaseDialect') === 'mariadb' ? 'MariaDB' : 'MySQL'} lacks `
    + 'STRICT_TRANS_TABLES or STRICT_ALL_TABLES';

test.runIf(isMysqlFamily)('the check of the server: a sql_mode without strict mode, a ConfigError before any table', async () => {
    const { adapter, pool } = await adapterWithSqlMode('\'NO_ENGINE_SUBSTITUTION\'');
    const p = nextPrefix();
    const sqlane = createSqlane({ adapter, tablePrefix: p });

    try {
        await expect(sqlane.schema.migrate()).rejects.toThrow(ConfigError);
        await expect(sqlane.schema.migrate()).rejects.toThrow(`schema.migrate(): ${LACKING_STRICT}`);
        await expect(runnerOf(sqlane).start()).rejects.toThrow(`start(): ${LACKING_STRICT}`);
        await expect(listTables(p)).resolves.toStrictEqual([]);
    } finally {
        await sqlane.close({ deadline: 0 });
        await pool.end();
    }
});

test.runIf(isMysqlFamily)('the check of the server: allowUnsupportedDbConfiguration, a warning', async () => {
    const { adapter, pool } = await adapterWithSqlMode('\'NO_ENGINE_SUBSTITUTION\'', {
        allowUnsupportedDbConfiguration: true,
    });
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const sqlane = createSqlane({ adapter, tablePrefix: nextPrefix(), logger });

    try {
        await expect(sqlane.schema.migrate()).resolves.toStrictEqual({ applied: ALL_MIGRATIONS });
        expect(logger.warn).toHaveBeenCalledOnce();
        expect(logger.warn).toHaveBeenCalledWith(
            expect.objectContaining({ dialect: database.dialect, sqlMode: 'NO_ENGINE_SUBSTITUTION', forbidden: [] }),
            expect.stringContaining(`sqlane: ${LACKING_STRICT}`),
        );
    } finally {
        await sqlane.close({ deadline: 0 });
        await pool.end();
    }
});

test.runIf(isMysqlFamily)('the check of the server: NO_BACKSLASH_ESCAPES, a ConfigError also with allowUnsupportedDbConfiguration', async () => {
    const { adapter, pool } = await adapterWithSqlMode('CONCAT(@@SESSION.sql_mode, \',NO_BACKSLASH_ESCAPES\')', {
        allowUnsupportedDbConfiguration: true,
    });
    const p = nextPrefix();
    const sqlane = createSqlane({ adapter, tablePrefix: p });

    try {
        await expect(sqlane.schema.migrate()).rejects.toThrow(ConfigError);
        await expect(sqlane.schema.migrate())
            .rejects.toThrow(/^schema\.migrate\(\): the sql_mode of (MySQL|MariaDB) has NO_BACKSLASH_ESCAPES: /u);
        await expect(listTables(p)).resolves.toStrictEqual([]);
    } finally {
        await sqlane.close({ deadline: 0 });
        await pool.end();
    }
});
