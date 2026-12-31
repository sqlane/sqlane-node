import { expect, test } from 'vitest';
import { migrationsOf, rollbackMigrations, runMigrations } from './migrations.js';
import { compareVersions, parseVersion } from './version.js';

/**
 * The migrations of 6.0, of the rate limits, of the lists of jobs, of the lanes, of the pauses, of the groups, of the
 * replies and of the progress
 */
const LIMIT_TURNS = '0015_limit_turns';
const SIX = [
    '0005_concurrency_limits', '0006_concurrency_slots', '0007_rate_limits', '0008_job_list', '0009_lanes', '0010_pause',
    '0011_fair_groups', '0012_replies', '0013_progress', '0014_schedules_as_data',
];

/**
 * @param {import('./migrations.js').Step} step
 * @returns {string} Its SQL, run or not.
 */
const stepSql = step => (typeof step === 'string' ? step : step.sql);

/**
 * @param {import('./migrations.js').Step} step
 * @returns {import('./migrations.js').Step} The step with its SQL on one line.
 */
const flatStep = step => (typeof step === 'string'
    ? step.replaceAll(/\s+/gu, ' ')
    : { ...step, sql: step.sql.replaceAll(/\s+/gu, ' ') });

test.each([
    // No 0003 on MySQL and MariaDB: the ids are matched, never counted
    { dialect: 'mysql', ids: ['0001_initial', '0002_job_keys', '0004_schedules', ...SIX, LIMIT_TURNS] },
    { dialect: 'mariadb', ids: ['0001_initial', '0002_job_keys', '0004_schedules', ...SIX] },
    { dialect: 'postgres', ids: ['0001_initial', '0002_pending_order', '0003_job_keys', '0004_schedules', ...SIX, LIMIT_TURNS] },
])('$dialect: the migrations use the table prefix', ({ dialect, ids }) => {
    const migrations = migrationsOf(/** @type {import('./types.js').Dialect} */ (dialect), 'q_');

    expect(migrations.map(({ id }) => id)).toStrictEqual(ids);
    expect(migrations[0].statements.map(stepSql).join('\n')).toMatch(/CREATE TABLE IF NOT EXISTS q_jobs /);
    expect(migrations[0].statements.map(stepSql).join('\n')).not.toMatch(/sqlane_/);
});

test.each(['mysql', 'mariadb', 'postgres'])('%s: each migration is tagged with a version; tags never decrease', (
    dialect,
) => {
    const migrations = migrationsOf(/** @type {import('./types.js').Dialect} */ (dialect), 'q_');
    const versions = migrations.map(({ version }) => version);

    expect(versions.filter(version => !parseVersion(version))).toStrictEqual([]);
    expect(versions.toSorted(compareVersions)).toStrictEqual(versions);
});

test.each(['mysql', 'mariadb', 'postgres'])('%s: each migration tagged above 6.0.0 has a down', (dialect) => {
    const migrations = migrationsOf(/** @type {import('./types.js').Dialect} */ (dialect), 'q_')
        .filter(({ version }) => compareVersions(version, '6.0.0') > 0);

    expect(migrations.map(({ id }) => id)).toContain('0008_job_list');
    expect(migrations.filter(({ down }) => !down?.length).map(({ id }) => id)).toStrictEqual([]);
});

test.each(['mysql', 'mariadb', 'postgres'])('%s: 0004_schedules creates the table of the schedules', (dialect) => {
    const migrations = migrationsOf(/** @type {import('./types.js').Dialect} */ (dialect), 'q_');
    const sql = migrations.find(({ id }) => id === '0004_schedules')?.statements.map(stepSql).join('\n');

    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS q_schedules /);
});

test('mariadb: the collation of MariaDB 10.11 (it has no utf8mb4_0900_bin)', () => {
    const sql = migrationsOf('mariadb', 'sqlane_').flatMap(({ statements }) => statements.map(stepSql)).join('\n');

    expect(sql).toMatch(/COLLATE = utf8mb4_bin/);
    expect(sql).not.toMatch(/utf8mb4_0900_bin/);
});

test.each([
    { dialect: 'mysql', time: /tat DATETIME\(6\) NOT NULL/, column: /ADD COLUMN rate_limits JSON NULL/,
        index: /KEY q_rate_limits_tat \(tat\)/ },
    { dialect: 'mariadb', time: /tat DATETIME\(6\) NOT NULL/, column: /ADD COLUMN IF NOT EXISTS rate_limits JSON NULL/,
        index: /KEY q_rate_limits_tat \(tat\)/ },
    { dialect: 'postgres', time: /tat timestamptz\(6\) NOT NULL/, column: /ADD COLUMN IF NOT EXISTS rate_limits jsonb/,
        index: /CREATE INDEX IF NOT EXISTS q_rate_limits_tat ON q_rate_limits \(tat\)/ },
])('$dialect: 0007_rate_limits: the table of the rate keys, in µs, with an index on tat, and the column of the jobs', ({
    dialect, time, column, index,
}) => {
    const migrations = migrationsOf(/** @type {import('./types.js').Dialect} */ (dialect), 'q_');
    const sql = migrations.find(({ id }) => id === '0007_rate_limits')?.statements.map(stepSql).join('\n');

    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS q_rate_limits /);
    expect(sql).toMatch(time);
    expect(sql).toMatch(column);
    expect(sql).toMatch(index);
});

test.each([
    { dialect: 'mysql', index: /^ALTER TABLE q_jobs ADD KEY q_jobs_list \(job_name, created_at, id\)$/ },
    { dialect: 'mariadb', index: /^ALTER TABLE q_jobs ADD KEY IF NOT EXISTS q_jobs_list \(job_name, created_at, id\)$/ },
    { dialect: 'postgres', index: /^CREATE INDEX IF NOT EXISTS q_jobs_list ON q_jobs \(job_name, created_at, id\)$/ },
])('$dialect: 0008_job_list: an index for the lists of a name, newest first', ({ dialect, index }) => {
    const migrations = migrationsOf(/** @type {import('./types.js').Dialect} */ (dialect), 'q_');

    expect(migrations.find(({ id }) => id === '0008_job_list')?.statements).toMatchObject([expect.stringMatching(index)]);
});

/**
 * The statements of a migration on PostgreSQL, against a database that has all the migrations.
 * @param {string} lockTimeout
 * @returns {Promise<{ sql: string, params: readonly unknown[] }[]>}
 */
async function postgresStatements(lockTimeout) {
    /** @type {{ sql: string, params: readonly unknown[] }[]} */
    const statements = [];
    const applied = migrationsOf('postgres', 'sqlane_').map(({ id }) => ({ id }));
    /** @type {import('./types.js').Executor} */
    const executor = {
        query: async (sql, params) => {
            statements.push({ sql, params });

            return sql.startsWith('SELECT id FROM') ? applied : [{}];
        },
        run: async () => 0,
    };
    /**
     * @param {(executor: import('./types.js').Executor) => Promise<unknown>} func
     * @returns {Promise<unknown>}
     */
    const withConnection = func => func(executor);
    const adapter = /** @type {import('./types.js').Adapter<unknown>} */ (/** @type {unknown} */ ({
        dialect: 'postgres',
        withConnection,
    }));

    await runMigrations(adapter, 'sqlane_', { lockTimeout });

    return statements;
}

test('postgres: the SQL of migrate does not depend on lockTimeout: one prepared statement each', async () => {
    const short = await postgresStatements('1s');
    const long = await postgresStatements('7m');

    expect(short.map(({ sql }) => sql)).toStrictEqual(long.map(({ sql }) => sql));
    const sql = 'SELECT set_config(\'lock_timeout\', $1, true) AS lock_timeout';

    expect(short).toContainEqual({ sql, params: ['1000ms'] });
    expect(long).toContainEqual({ sql, params: ['420000ms'] });
});

/**
 * A MySQL or MariaDB connection that records the SQL it gets: the recorded ids and the columns of the catalog are
 * given.
 * @param {import('./types.js').Dialect} dialect
 * @param {string[]} applied
 * @param {string[]} columns `<table>.<column>`.
 * @returns {{ adapter: import('./types.js').Adapter<unknown>, sent: string[] }}
 */
function mysqlRecorder(dialect, applied, columns) {
    /** @type {string[]} */
    const sent = [];
    /** @type {import('./types.js').Executor} */
    const executor = {
        query: async (sql, params) => {
            sent.push(sql);

            if (sql.startsWith('SELECT GET_LOCK')) {
                return [{ locked: 1 }];
            }

            if (sql.startsWith('SELECT id FROM')) {
                return applied.map(id => ({ id }));
            }

            if (sql.includes('information_schema.tables')) {
                return [{ table_name: 'q_migrations', column_name: 'id', column_type: 'varchar(64)', is_nullable: 'NO',
                    collation_name: null }];
            }

            if (sql.includes('information_schema.columns')) {
                return columns.includes(`${params[0]}.${params[1]}`) ? [{ found: 1 }] : [];
            }

            return sql.startsWith('SELECT @@SESSION') ? [{ seconds: 50 }] : [];
        },
        run: async () => 0,
    };
    /**
     * @param {(executor: import('./types.js').Executor) => Promise<unknown>} func
     * @returns {Promise<unknown>}
     */
    const withConnection = func => func(executor);
    const adapter = /** @type {import('./types.js').Adapter<unknown>} */ (/** @type {unknown} */ ({
        dialect,
        withConnection,
    }));

    return { adapter, sent };
}

const LANES_CONTEXT = { installedVersion: '9.0.0' };

/**
 * @param {string} dialect
 * @returns {string[]} The ids of the dialect up to 0008_job_list: 0009_lanes and the next ones missing.
 */
const upToJobList = dialect => migrationsOf(/** @type {import('./types.js').Dialect} */ (dialect), 'q_')
    .map(({ id }) => id).filter(id => id < '0009');

test.each(['mysql', 'mariadb'])('%s: a cut 0009_lanes (jobs renamed, not the schedules) runs again: its ALTER of the '
    + 'schedules only, checked after the step before', async (dialect) => {
    const { adapter, sent } = mysqlRecorder(/** @type {import('./types.js').Dialect} */ (dialect), upToJobList(
        dialect,
    ), ['q_jobs.lane', 'q_schedules.job_name']);

    await expect(runMigrations(adapter, 'q_', { targetVersion: '9.0.0' }, LANES_CONTEXT))
        .resolves.toStrictEqual(['0009_lanes']);

    const alters = sent.filter(sql => sql.startsWith('ALTER TABLE'));

    expect(alters).toStrictEqual(['ALTER TABLE q_schedules RENAME COLUMN job_name TO lane']);
    expect(sent.slice(sent.findIndex(sql => sql.includes('information_schema.columns')))).toStrictEqual([
        expect.stringContaining('information_schema.columns'),
        expect.stringContaining('information_schema.columns'),
        alters[0],
        'INSERT INTO q_migrations (id, applied_at) VALUES (?, UTC_TIMESTAMP(3))',
        'SELECT RELEASE_LOCK(?)',
    ]);
});

test.each(['mysql', 'mariadb'])('%s: 0009_lanes renames the columns and the index of the jobs in one ALTER, then '
    + 'those of the schedules', async (dialect) => {
    const { adapter, sent } = mysqlRecorder(/** @type {import('./types.js').Dialect} */ (dialect), upToJobList(
        dialect,
    ), ['q_jobs.job_name', 'q_schedules.job_name']);

    await runMigrations(adapter, 'q_', { targetVersion: '9.0.0' }, LANES_CONTEXT);

    expect(sent.filter(sql => sql.startsWith('ALTER TABLE')).map(sql => sql.replaceAll(/\s+/gu, ' '))).toStrictEqual([
        'ALTER TABLE q_jobs RENAME COLUMN job_name TO lane, RENAME COLUMN failure_job TO failure_lane, '
        + 'RENAME INDEX q_jobs_status_name_run_at TO q_jobs_status_lane_run_at',
        'ALTER TABLE q_schedules RENAME COLUMN job_name TO lane',
    ]);
});

test.each(['mysql', 'mariadb'])('%s: a cut rollback of 0009_lanes (jobs renamed back, not the schedules) runs again',
    async (dialect) => {
        const known = migrationsOf(/** @type {import('./types.js').Dialect} */ (dialect), 'q_')
            .map(({ id }) => id).filter(id => id < '0010');
        const { adapter, sent } = mysqlRecorder(/** @type {import('./types.js').Dialect} */ (dialect), known, [
            'q_jobs.job_name', 'q_schedules.lane',
        ]);

        await expect(rollbackMigrations(adapter, 'q_', { targetVersion: '8.0.0' }, LANES_CONTEXT))
            .resolves.toStrictEqual(['0009_lanes']);
        expect(sent.filter(sql => sql.startsWith('ALTER TABLE')))
            .toStrictEqual(['ALTER TABLE q_schedules RENAME COLUMN lane TO job_name']);
        expect(sent).toContain('DELETE FROM q_migrations WHERE id = ?');
    });

test('postgres: 0009_lanes renames the columns in the transaction of the migration, and back', () => {
    const lanes = migrationsOf('postgres', 'q_').find(({ id }) => id === '0009_lanes');

    expect(lanes).toStrictEqual({
        id: '0009_lanes',
        version: '9.0.0',
        statements: [
            'ALTER TABLE q_jobs RENAME COLUMN job_name TO lane',
            'ALTER TABLE q_jobs RENAME COLUMN failure_job TO failure_lane',
            'ALTER TABLE q_schedules RENAME COLUMN job_name TO lane',
        ],
        down: [
            'ALTER TABLE q_jobs RENAME COLUMN lane TO job_name',
            'ALTER TABLE q_jobs RENAME COLUMN failure_lane TO failure_job',
            'ALTER TABLE q_schedules RENAME COLUMN lane TO job_name',
        ],
    });
});

test.each([
    {
        dialect: 'mysql',
        table: 'lane VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL',
        time: 'paused_at DATETIME(3) NOT NULL',
        column: { unlessColumnExists: ['q_schedules', 'paused_at'],
            sql: 'ALTER TABLE q_schedules ADD COLUMN paused_at DATETIME(3) NULL' },
        dropColumn: { ifColumnExists: ['q_schedules', 'paused_at'], sql: 'ALTER TABLE q_schedules DROP COLUMN paused_at' },
    },
    {
        dialect: 'mariadb',
        table: 'lane VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL',
        time: 'paused_at DATETIME(3) NOT NULL',
        column: 'ALTER TABLE q_schedules ADD COLUMN IF NOT EXISTS paused_at DATETIME(3) NULL',
        dropColumn: 'ALTER TABLE q_schedules DROP COLUMN IF EXISTS paused_at',
    },
    {
        dialect: 'postgres',
        table: 'lane varchar(128) COLLATE "C" NOT NULL PRIMARY KEY',
        time: 'paused_at timestamptz(3) NOT NULL',
        column: 'ALTER TABLE q_schedules ADD COLUMN IF NOT EXISTS paused_at timestamptz(3)',
        dropColumn: 'ALTER TABLE q_schedules DROP COLUMN IF EXISTS paused_at',
    },
])('$dialect: 0010_pause (10.0.0): the paused lanes, by lane as the jobs have it, and the pause of a schedule; its '
    + 'down drops both', ({ dialect, table, time, column, dropColumn }) => {
    const pause = /** @type {import('./migrations.js').Migration} */ (migrationsOf(
        /** @type {import('./types.js').Dialect} */ (dialect),
        'q_',
    ).find(({ id }) => id === '0010_pause'));
    const [create, addColumn] = pause.statements;

    expect(pause.id).toBe('0010_pause');
    expect(pause.version).toBe('10.0.0');
    expect(pause.statements).toHaveLength(2);
    expect(create).toMatch(/^CREATE TABLE IF NOT EXISTS q_paused_lanes \(/);
    expect(stepSql(create).replaceAll(/\s+/gu, ' ')).toContain(table);
    expect(stepSql(create).replaceAll(/\s+/gu, ' ')).toContain(time);
    expect(addColumn).toStrictEqual(column);
    expect(pause.down).toStrictEqual(['DROP TABLE IF EXISTS q_paused_lanes', dropColumn]);
});

test.each([
    { dialect: 'mysql', alters: [] },
    { dialect: 'mariadb', alters: ['ALTER TABLE q_schedules ADD COLUMN IF NOT EXISTS paused_at DATETIME(3) NULL'] },
])('$dialect: a cut 0010_pause (the table and the column there, no record) runs again: MySQL checks the column, '
    + 'MariaDB adds it IF NOT EXISTS', async ({ dialect, alters }) => {
    const known = migrationsOf(/** @type {import('./types.js').Dialect} */ (dialect), 'q_').map(({ id }) => id);
    const { adapter, sent } = mysqlRecorder(/** @type {import('./types.js').Dialect} */ (dialect), known.filter(
        id => id < '0010',
    ), ['q_schedules.paused_at']);

    await expect(runMigrations(adapter, 'q_', { targetVersion: '10.0.0' }, LANES_CONTEXT))
        .resolves.toStrictEqual(['0010_pause']);
    expect(sent.filter(sql => sql.startsWith('ALTER TABLE'))).toStrictEqual(alters);
    expect(sent).toContain('INSERT INTO q_migrations (id, applied_at) VALUES (?, UTC_TIMESTAMP(3))');
});

test('mysql: a cut rollback of 0010_pause (the column dropped, the record kept) runs again', async () => {
    const known = migrationsOf('mysql', 'q_').map(({ id }) => id).filter(id => id < '0011');
    const { adapter, sent } = mysqlRecorder('mysql', known, []);

    await expect(rollbackMigrations(adapter, 'q_', { targetVersion: '9.0.0' }, LANES_CONTEXT))
        .resolves.toStrictEqual(['0010_pause']);
    expect(sent.filter(sql => /^(?:ALTER|DROP) /u.test(sql))).toStrictEqual(['DROP TABLE IF EXISTS q_paused_lanes']);
    expect(sent).toContain('DELETE FROM q_migrations WHERE id = ?');
});

test.each([
    {
        dialect: 'mysql',
        statements: [
            { unlessColumnExists: ['q_jobs', 'fair_group'],
                sql: 'ALTER TABLE q_jobs ADD COLUMN fair_group VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NULL' },
            { unlessIndexExists: ['q_jobs', 'q_jobs_status_lane_group'],
                sql: 'ALTER TABLE q_jobs ADD KEY q_jobs_status_lane_group (status, lane, fair_group, run_at, id)' },
        ],
        down: [
            { ifIndexExists: ['q_jobs', 'q_jobs_status_lane_group'],
                sql: 'ALTER TABLE q_jobs DROP KEY q_jobs_status_lane_group' },
            { ifColumnExists: ['q_jobs', 'fair_group'], sql: 'ALTER TABLE q_jobs DROP COLUMN fair_group' },
        ],
    },
    {
        dialect: 'mariadb',
        statements: [
            'ALTER TABLE q_jobs ADD COLUMN IF NOT EXISTS fair_group VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NULL',
            'ALTER TABLE q_jobs ADD KEY IF NOT EXISTS q_jobs_status_lane_group (status, lane, fair_group, run_at, id)',
        ],
        down: [
            'ALTER TABLE q_jobs DROP KEY IF EXISTS q_jobs_status_lane_group',
            'ALTER TABLE q_jobs DROP COLUMN IF EXISTS fair_group',
        ],
    },
    {
        dialect: 'postgres',
        statements: [
            'ALTER TABLE q_jobs ADD COLUMN IF NOT EXISTS fair_group varchar(255) COLLATE "C"',
            'CREATE INDEX IF NOT EXISTS q_jobs_pending_group ON q_jobs (lane, fair_group, run_at, id) '
            + 'WHERE status = \'pending\'',
        ],
        down: ['DROP INDEX IF EXISTS q_jobs_pending_group', 'ALTER TABLE q_jobs DROP COLUMN IF EXISTS fair_group'],
    },
])('$dialect: 0011_fair_groups (10.1.0): the column of the group, then the index of the claim by group; its down '
    + 'drops both', ({ dialect, statements, down }) => {
    const groups = /** @type {import('./migrations.js').Migration} */ (migrationsOf(
        /** @type {import('./types.js').Dialect} */ (dialect),
        'q_',
    ).find(({ id }) => id === '0011_fair_groups'));

    expect(groups.version).toBe('10.1.0');
    expect(groups.statements.map(flatStep)).toStrictEqual(statements);
    expect(groups.down?.map(flatStep)).toStrictEqual(down);
});

test('mysql: a cut 0011_fair_groups (the column there, no index, no record) runs again: the index only', async () => {
    const known = migrationsOf('mysql', 'q_').map(({ id }) => id).filter(id => id < '0011');
    const { adapter, sent } = mysqlRecorder('mysql', known, ['q_jobs.fair_group']);

    await expect(runMigrations(adapter, 'q_', { targetVersion: '10.1.0' }, LANES_CONTEXT))
        .resolves.toStrictEqual(['0011_fair_groups']);
    expect(sent.filter(sql => sql.startsWith('ALTER TABLE')).map(sql => sql.replaceAll(/\s+/gu, ' '))).toStrictEqual([
        'ALTER TABLE q_jobs ADD KEY q_jobs_status_lane_group (status, lane, fair_group, run_at, id)',
    ]);
    expect(sent).toContain('INSERT INTO q_migrations (id, applied_at) VALUES (?, UTC_TIMESTAMP(3))');
});

test('mysql: a cut rollback of 0011_fair_groups (the index dropped, the record kept) runs again: the column only',
    async () => {
        const known = migrationsOf('mysql', 'q_').map(({ id }) => id).filter(id => id < '0012');
        const { adapter, sent } = mysqlRecorder('mysql', known, ['q_jobs.fair_group']);

        await expect(rollbackMigrations(adapter, 'q_', { targetVersion: '10.0.0' }, LANES_CONTEXT))
            .resolves.toStrictEqual(['0011_fair_groups']);
        expect(sent.filter(sql => /^(?:ALTER|DROP) /u.test(sql)))
            .toStrictEqual(['ALTER TABLE q_jobs DROP COLUMN fair_group']);
        expect(sent).toContain('DELETE FROM q_migrations WHERE id = ?');
    });

/** The columns of `<p>replies`, as the migration of each dialect writes them, on one line */
const REPLIES_COLUMNS = {
    mysql: [
        'id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL',
        'reply_lane VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL',
        'correlation JSON NOT NULL',
        'request_job_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL',
        'request_lane VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL',
        'reply_count INT NOT NULL',
        'max_attempts INT NOT NULL',
        'max_stalls INT NOT NULL',
        'completed_retention_ms BIGINT NOT NULL',
        'failed_retention_ms BIGINT NOT NULL',
        'forwarded_to_job_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NULL',
        'last_reply_job_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NULL',
        'created_at DATETIME(3) NOT NULL',
        'PRIMARY KEY (id)',
        'KEY q_replies_lane (reply_lane, created_at, id)',
    ],
    postgres: [
        'id varchar(255) COLLATE "C" NOT NULL PRIMARY KEY',
        'reply_lane varchar(128) COLLATE "C" NOT NULL',
        'correlation jsonb NOT NULL',
        'request_job_id varchar(255) COLLATE "C" NOT NULL',
        'request_lane varchar(128) COLLATE "C" NOT NULL',
        'reply_count integer NOT NULL',
        'max_attempts integer NOT NULL',
        'max_stalls integer NOT NULL',
        'completed_retention_ms bigint NOT NULL',
        'failed_retention_ms bigint NOT NULL',
        'forwarded_to_job_id varchar(255) COLLATE "C"',
        'last_reply_job_id varchar(255) COLLATE "C"',
        'created_at timestamptz(3) NOT NULL',
    ],
};

/**
 * @param {import('./migrations.js').Step} step A CREATE TABLE.
 * @returns {string[]} Its columns and keys, each on one line.
 */
const tableParts = step => stepSql(step).replaceAll(/\s+/gu, ' ')
    .replace(/^[^(]*\( /u, '').replace(/ \)[^)]*$/u, '').split(/, (?![^(]*\))/u);

test.each([
    {
        dialect: 'mysql',
        columns: REPLIES_COLUMNS.mysql,
        statements: [
            expect.stringMatching(/^CREATE TABLE IF NOT EXISTS q_replies \(.*\) ENGINE = InnoDB .* utf8mb4_0900_bin$/u),
            { unlessColumnExists: ['q_jobs', 'reply_lane'],
                sql: 'ALTER TABLE q_jobs ADD COLUMN reply_lane VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NULL' },
        ],
        down: [
            'DROP TABLE IF EXISTS q_replies',
            { ifColumnExists: ['q_jobs', 'reply_lane'], sql: 'ALTER TABLE q_jobs DROP COLUMN reply_lane' },
        ],
    },
    {
        dialect: 'mariadb',
        columns: REPLIES_COLUMNS.mysql,
        statements: [
            expect.stringMatching(/^CREATE TABLE IF NOT EXISTS q_replies \(.*\) ENGINE = InnoDB .* utf8mb4_bin$/u),
            'ALTER TABLE q_jobs ADD COLUMN IF NOT EXISTS reply_lane VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NULL',
        ],
        down: ['DROP TABLE IF EXISTS q_replies', 'ALTER TABLE q_jobs DROP COLUMN IF EXISTS reply_lane'],
    },
    {
        dialect: 'postgres',
        columns: REPLIES_COLUMNS.postgres,
        statements: [
            'ALTER TABLE q_jobs ADD COLUMN IF NOT EXISTS reply_lane varchar(128) COLLATE "C"',
            expect.stringMatching(/^CREATE TABLE IF NOT EXISTS q_replies \(.*\)$/u),
            'CREATE INDEX IF NOT EXISTS q_replies_lane ON q_replies (reply_lane, created_at, id)',
        ],
        down: ['DROP TABLE IF EXISTS q_replies', 'ALTER TABLE q_jobs DROP COLUMN IF EXISTS reply_lane'],
    },
])('$dialect: 0012_replies (11.0.0): the table of the addresses with the index of a reply lane, and the nullable '
    + 'reply_lane of the jobs, never indexed; its down drops both', ({ dialect, columns, statements, down }) => {
    const replies = /** @type {import('./migrations.js').Migration} */ (migrationsOf(
        /** @type {import('./types.js').Dialect} */ (dialect),
        'q_',
    ).find(({ id }) => id === '0012_replies'));
    const create = /** @type {import('./migrations.js').Step} */ (replies.statements.find(
        step => stepSql(step).startsWith('CREATE TABLE'),
    ));

    expect(replies.version).toBe('11.0.0');
    expect(replies.statements.map(flatStep)).toStrictEqual(statements);
    expect(tableParts(create)).toStrictEqual(columns);
    expect(replies.down?.map(flatStep)).toStrictEqual(down);
});

test.each([
    {
        dialect: 'mysql',
        columns: [
            'id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL',
            'lock_token VARCHAR(26) CHARACTER SET ascii COLLATE ascii_bin NOT NULL',
            'value JSON NOT NULL',
            'updated_at DATETIME(3) NOT NULL',
            'PRIMARY KEY (id)',
        ],
    },
    {
        dialect: 'mariadb',
        columns: [
            'id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL',
            'lock_token VARCHAR(26) CHARACTER SET ascii COLLATE ascii_bin NOT NULL',
            'value JSON NOT NULL',
            'updated_at DATETIME(3) NOT NULL',
            'PRIMARY KEY (id)',
        ],
    },
    {
        dialect: 'postgres',
        columns: [
            'id varchar(255) COLLATE "C" NOT NULL PRIMARY KEY',
            'lock_token varchar(26) COLLATE "C" NOT NULL',
            'value jsonb NOT NULL',
            'updated_at timestamptz(3) NOT NULL',
        ],
    },
])('$dialect: 0013_progress (11.0.0): the table of the progress, by job, with no other index; its down drops it', ({
    dialect, columns,
}) => {
    const progress = /** @type {import('./migrations.js').Migration} */ (migrationsOf(
        /** @type {import('./types.js').Dialect} */ (dialect),
        'q_',
    ).find(({ id }) => id === '0013_progress'));

    expect(progress.version).toBe('11.0.0');
    expect(progress.statements).toHaveLength(1);
    expect(progress.statements[0]).toMatch(/^CREATE TABLE IF NOT EXISTS q_progress \(/u);
    expect(tableParts(progress.statements[0])).toStrictEqual(columns);
    expect(progress.down).toStrictEqual(['DROP TABLE IF EXISTS q_progress']);
});

/**
 * @param {string} sql
 * @returns {boolean} An ALTER or CREATE of a table other than those of the schedules (0014 has its own tests).
 */
function isDdlNotOfSchedules(sql) {
    return /^(?:ALTER|CREATE) /u.test(sql) && !/schedule/u.test(sql);
}

test('mysql: a cut 0012_replies (the table there, no column, no record) runs again: CREATE TABLE IF NOT EXISTS, then '
    + 'the column', async () => {
    const known = migrationsOf('mysql', 'q_').map(({ id }) => id).filter(id => id < '0012');
    const { adapter, sent } = mysqlRecorder('mysql', known, []);

    await expect(runMigrations(adapter, 'q_', { targetVersion: '11.0.0' }, LANES_CONTEXT))
        .resolves.toStrictEqual(['0012_replies', '0013_progress', '0014_schedules_as_data']);
    // 0014_schedules_as_data: its own steps
    expect(sent.filter(isDdlNotOfSchedules).map(sql => sql.replaceAll(/\s+/gu, ' '))).toStrictEqual([
        expect.stringMatching(/^CREATE TABLE IF NOT EXISTS q_migrations /u),
        expect.stringMatching(/^CREATE TABLE IF NOT EXISTS q_replies /u),
        'ALTER TABLE q_jobs ADD COLUMN reply_lane VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NULL',
        expect.stringMatching(/^CREATE TABLE IF NOT EXISTS q_progress /u),
    ]);
});

test('mysql: a cut 0012_replies (the table and the column there, no record) runs again: no ALTER', async () => {
    const known = migrationsOf('mysql', 'q_').map(({ id }) => id).filter(id => id < '0012');
    const { adapter, sent } = mysqlRecorder('mysql', known, ['q_jobs.reply_lane']);

    await expect(runMigrations(adapter, 'q_', { targetVersion: '11.0.0' }, LANES_CONTEXT))
        .resolves.toStrictEqual(['0012_replies', '0013_progress', '0014_schedules_as_data']);
    expect(sent.filter(isDdlNotOfSchedules).filter(sql => sql.startsWith('ALTER TABLE'))).toStrictEqual([]);
});

test('mysql: a cut rollback of 0012_replies (the table dropped, the column there, the record kept) runs again',
    async () => {
        const known = migrationsOf('mysql', 'q_').map(({ id }) => id).filter(id => id < '0013');
        const { adapter, sent } = mysqlRecorder('mysql', known, ['q_jobs.reply_lane']);

        await expect(rollbackMigrations(adapter, 'q_', { targetVersion: '10.1.0' }, LANES_CONTEXT))
            .resolves.toStrictEqual(['0012_replies']);
        expect(sent.filter(sql => /^(?:ALTER|DROP) /u.test(sql)))
            .toStrictEqual(['DROP TABLE IF EXISTS q_replies', 'ALTER TABLE q_jobs DROP COLUMN reply_lane']);
        expect(sent).toContain('DELETE FROM q_migrations WHERE id = ?');
    });
