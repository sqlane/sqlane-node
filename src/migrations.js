import { parseDuration } from './duration.js';
import { ConfigError, InvalidParamsError, MigrationLockTimeoutError, SchemaNotReadyError } from './errors.js';
import { mariadbMigrations, mariadbMigrationsTable } from './schema/mariadb.js';
import { mysqlMigrations, mysqlMigrationsTable } from './schema/mysql.js';
import { postgresMigrations, postgresMigrationsTable } from './schema/postgres.js';
import { columnExists, indexExists, readColumns, recordedIds } from './store/schema_reads.js';
import { isLockTimeoutError } from './transient_error.js';
import { baseVersion, compareVersions, installedVersion, parseVersion } from './version.js';

/** @typedef {import('./types.js').Executor} Executor */

/**
 * A statement of a migration: plain SQL, or SQL that runs only if an index or a column exists, or only if a column is
 * missing, by the catalog when the step runs (MySQL has no `DROP KEY IF EXISTS`, no `RENAME COLUMN IF EXISTS` and no
 * `ADD COLUMN IF NOT EXISTS`, no `ADD KEY IF NOT EXISTS`): a cut run runs again.
 * @typedef {string
 *     | { ifIndexExists: [table: string, index: string], sql: string }
 *     | { unlessIndexExists: [table: string, index: string], sql: string }
 *     | { ifColumnExists: [table: string, column: string], sql: string }
 *     | { unlessColumnExists: [table: string, column: string], sql: string }} Step
 */

/**
 * @typedef {object} Migration
 * @property {string} id Such as `0001_initial`. The order of the migrations.
 * @property {string} version The lowest version of sqlane that ships it, on this dialect. Never below the tag of an
 *     earlier id.
 * @property {readonly Step[]} statements Its SQL, in order.
 * @property {readonly Step[]} [down] Reverts it: every migration tagged above 6.0.0 has one.
 */

/** Every table that sqlane created in any version: `drop()` drops those that exist, in this order */
const ALL_TABLES = [
    'jobs', 'payloads', 'schedules', 'schedule_unfinished_jobs', 'schedule_coverage', 'schedule_labels',
    'schedule_job_ends',
    'concurrency_slots', 'rate_limits', 'paused_lanes', 'replies', 'progress', 'limit_turns', 'limit_lanes', 'mutexes', 'job_keys', 'migrations',
];

/**
 * What the instance gives to the methods of `sqlane.schema`.
 * @typedef {object} SchemaContext
 * @property {() => Promise<void>} [checkServer] The check of the server: after the options are checked, before the
 *     lock.
 * @property {string} [installedVersion] For the tests of sqlane. Default: the version of package.json.
 */

/** The lowest `targetVersion`: 0005 and 0006 turned the mutex keys of 5.x into slots, with no way back */
const MIN_TARGET_VERSION = '6.0.0';

const MIGRATIONS = { mysql: mysqlMigrations, mariadb: mariadbMigrations, postgres: postgresMigrations };
const MIGRATIONS_TABLES = {
    mysql: mysqlMigrationsTable,
    mariadb: mariadbMigrationsTable,
    postgres: postgresMigrationsTable,
};

/**
 * @param {import('./types.js').Dialect} dialect
 * @param {string} p The table prefix, checked.
 * @returns {Migration[]} In id order.
 */
export function migrationsOf(dialect, p) {
    return MIGRATIONS[dialect](p);
}

/**
 * Checks a `targetVersion`: from 6.0.0 up to the installed version, or to the highest tag when it is above (a
 * migration merged before its release).
 * @param {unknown} targetVersion
 * @param {Migration[]} migrations
 * @param {string} installed The installed version: a pre-release counts as its base version.
 * @param {string} where The caller, for the error.
 * @returns {string} The target.
 */
function checkTarget(targetVersion, migrations, installed, where) {
    const highestTag = /** @type {Migration} */ (migrations.at(-1)).version;
    const base = baseVersion(installed);
    const maxTarget = compareVersions(base, highestTag) > 0 ? base : highestTag;

    if (
        !parseVersion(targetVersion)
        || compareVersions(/** @type {string} */ (targetVersion), MIN_TARGET_VERSION) < 0
        || compareVersions(/** @type {string} */ (targetVersion), maxTarget) > 0
    ) {
        throw new InvalidParamsError(
            `${where}: "targetVersion" must be a version 'X.Y.Z' from ${MIN_TARGET_VERSION} to ${maxTarget}`,
        );
    }

    return /** @type {string} */ (targetVersion);
}

/**
 * @param {import('./types.js').Duration | undefined} lockTimeout
 * @param {string} where The caller, for the error.
 * @returns {number} The ms. Default: 10 minutes.
 */
function checkLockTimeout(lockTimeout, where) {
    const lockTimeoutMs = parseDuration(lockTimeout ?? '10m');

    if (lockTimeoutMs === null) {
        throw new InvalidParamsError(`${where}: "lockTimeout" must be a duration`);
    }

    return lockTimeoutMs;
}

/**
 * Runs a step: its condition is read when it runs, after the steps before it.
 * @param {Executor} executor
 * @param {Step} step
 * @returns {Promise<void>}
 */
async function runStep(executor, step) {
    if (typeof step === 'string') {
        await executor.query(step, []);
    } else if (await shouldRun(executor, step)) {
        await executor.query(step.sql, []);
    }
}

/**
 * @param {Executor} executor
 * @param {Exclude<Step, string>} step
 * @returns {Promise<boolean>} Its condition holds, by the catalog now.
 */
async function shouldRun(executor, step) {
    if ('ifIndexExists' in step) {
        return indexExists(executor, ...step.ifIndexExists);
    }

    if ('unlessIndexExists' in step) {
        return !await indexExists(executor, ...step.unlessIndexExists);
    }

    if ('ifColumnExists' in step) {
        return columnExists(executor, ...step.ifColumnExists);
    }

    return !await columnExists(executor, ...step.unlessColumnExists);
}

/**
 * Runs the steps one after the other: DDL in order.
 * @param {Executor} executor
 * @param {readonly Step[]} steps
 * @returns {Promise<void>}
 */
async function runInOrder(executor, steps) {
    for (const step of steps) {
        // oxlint-disable-next-line no-await-in-loop -- each step needs the previous one
        await runStep(executor, step);
    }
}

/**
 * @typedef {object} MigrationLock
 * @property {number} lockTimeoutMs
 * @property {string} where The caller, for the errors.
 * @property {boolean} [boundTableLocks] PostgreSQL: `lock_timeout` stays at `lockTimeoutMs` for the table locks of
 *     the DDL, instead of 0. A rollback: its DDL waits behind the queries of the running processes.
 */

/**
 * MySQL and MariaDB: under `GET_LOCK`. Each DDL commits on its own.
 * @template T
 * @param {Executor} executor
 * @param {string} p
 * @param {MigrationLock} lock
 * @param {(executor: Executor) => Promise<T>} func
 * @returns {Promise<T>}
 */
async function withMysqlLock(executor, p, { lockTimeoutMs, where }, func) {
    const lockName = `${p}migrations`;
    // GET_LOCK waits whole seconds; -1 is forever, so at least 1
    const [{ locked }] = await executor.query('SELECT GET_LOCK(?, ?) AS locked', [
        lockName,
        Math.max(1, Math.ceil(lockTimeoutMs / 1000)),
    ]);

    if (Number(locked) !== 1) {
        throw new MigrationLockTimeoutError(`${where}: the lock "${lockName}" was not free in ${lockTimeoutMs} ms`);
    }

    try {
        return await func(executor);
    } finally {
        await executor.query('SELECT RELEASE_LOCK(?)', [lockName]);
    }
}

/**
 * PostgreSQL: one transaction under `pg_advisory_xact_lock`, without a statement timeout.
 * @template T
 * @param {Executor} executor
 * @param {string} p
 * @param {MigrationLock & { inTransaction: boolean }} lock `inTransaction`: the connection is in a transaction
 *     already, its owner commits it.
 * @param {(executor: Executor) => Promise<T>} func
 * @returns {Promise<T>}
 */
async function withPostgresLock(executor, p, { lockTimeoutMs, where, boundTableLocks, inTransaction }, func) {
    if (!inTransaction) {
        await executor.query('BEGIN', []);
    }

    try {
        // SET LOCAL: until the end of the transaction, then the pooled connection gets its settings back
        await executor.query('SET LOCAL statement_timeout = 0', []);
        // set_config(…, true) is SET LOCAL with a parameter: one SQL text for every timeout (one prepared statement)
        await executor.query('SELECT set_config(\'lock_timeout\', $1, true) AS lock_timeout', [
            `${Math.max(1, lockTimeoutMs)}ms`,
        ]);

        try {
            // In FROM: the function returns void, a type that some clients cannot read (Prisma)
            await executor.query('SELECT true AS locked FROM pg_advisory_xact_lock(hashtext($1))', [`${p}migrations`]);
        } catch (error) {
            if (isLockTimeoutError(error)) {
                throw new MigrationLockTimeoutError(
                    `${where}: the lock of "${p}migrations" was not free in ${lockTimeoutMs} ms`,
                    { cause: error },
                );
            }

            throw error;
        }

        if (!boundTableLocks) {
            await executor.query('SET LOCAL lock_timeout = 0', []);
        }

        const result = await func(executor);

        if (!inTransaction) {
            await executor.query('COMMIT', []);
        }

        return result;
    } catch (error) {
        if (!inTransaction) {
            await executor.query('ROLLBACK', []);
        }

        throw error;
    }
}

/**
 * Runs func under the migration lock of the prefix, on a connection of its own.
 * @template T, C
 * @param {import('./types.js').Adapter<C>} adapter
 * @param {string} p
 * @param {MigrationLock} lock
 * @param {(executor: Executor) => Promise<T>} func
 * @returns {Promise<T>}
 */
function withMigrationLock(adapter, p, lock, func) {
    return adapter.withConnection(executor => (adapter.dialect === 'postgres'
        ? withPostgresLock(executor, p, { ...lock, inTransaction: adapter.transactionalConnection === true }, func)
        : withMysqlLock(executor, p, lock, func)));
}

/**
 * Applies the missing migrations, up to `targetVersion` if given, under a DB lock, on a connection of its own, without
 * a statement timeout.
 * @template C
 * @param {import('./types.js').Adapter<C>} adapter
 * @param {string} tablePrefix Checked.
 * @param {import('./types.js').SchemaMigrateParams} [options]
 * @param {SchemaContext} [context] The version of package.json is read only with a `targetVersion`.
 * @returns {Promise<string[]>} The ids of the applied migrations.
 */
export async function runMigrations(adapter, tablePrefix, options = {}, context = {}) {
    const where = 'schema.migrate()';
    const lockTimeoutMs = checkLockTimeout(options.lockTimeout, where);
    const known = migrationsOf(adapter.dialect, tablePrefix);
    const target = options.targetVersion === undefined
        ? null
        : checkTarget(options.targetVersion, known, context.installedVersion ?? installedVersion(), where);
    const migrations = target === null ? known : known.filter(({ version }) => compareVersions(version, target) <= 0);
    const recordSql = adapter.dialect === 'postgres'
        ? `INSERT INTO ${tablePrefix}migrations (id, applied_at) VALUES ($1, clock_timestamp())`
        : `INSERT INTO ${tablePrefix}migrations (id, applied_at) VALUES (?, UTC_TIMESTAMP(3))`;

    await context.checkServer?.();

    return withMigrationLock(adapter, tablePrefix, { lockTimeoutMs, where }, async (executor) => {
        await executor.query(MIGRATIONS_TABLES[adapter.dialect](tablePrefix), []);

        const applied = await recordedIds(executor, tablePrefix);
        const missing = migrations.filter(({ id }) => !applied.has(id));

        for (const { id, statements } of missing) {
            // oxlint-disable-next-line no-await-in-loop -- the migrations in order
            await runInOrder(executor, statements);
            // oxlint-disable-next-line no-await-in-loop -- after its statements
            await executor.query(recordSql, [id]);
        }

        return missing.map(({ id }) => id);
    });
}

/**
 * MySQL and MariaDB: each DDL waits for its table lock up to `lockTimeoutMs` (`lock_wait_timeout`, whole seconds).
 * @param {Executor} executor
 * @param {number} lockTimeoutMs
 * @returns {Promise<() => Promise<void>>} Restores the value of the session.
 */
async function boundMysqlTableLocks(executor, lockTimeoutMs) {
    const [{ seconds }] = await executor.query('SELECT @@SESSION.lock_wait_timeout AS seconds', []);

    await executor.query('SET SESSION lock_wait_timeout = ?', [Math.max(1, Math.ceil(lockTimeoutMs / 1000))]);

    return async () => {
        await executor.query('SET SESSION lock_wait_timeout = ?', [Number(seconds)]);
    };
}

/**
 * @param {Set<string>} recorded
 * @param {Migration[]} known
 * @returns {string[]} The recorded ids unknown to this version, sorted: a newer version applied them.
 */
export function unknownIds(recorded, known) {
    return [...recorded].filter(id => !known.some(migration => migration.id === id)).toSorted();
}

/**
 * A DDL that waited longer than `lockTimeout` for its table lock: a `MigrationLockTimeoutError`.
 * @template T
 * @param {string} where
 * @param {number} lockTimeoutMs
 * @param {() => Promise<T>} func
 * @returns {Promise<T>}
 */
async function withTableLockError(where, lockTimeoutMs, func) {
    try {
        return await func();
    } catch (error) {
        if (isLockTimeoutError(error) && !(error instanceof MigrationLockTimeoutError)) {
            throw new MigrationLockTimeoutError(`${where}: a table lock was not free in ${lockTimeoutMs} ms`, {
                cause: error,
            });
        }

        throw error;
    }
}

/**
 * Reverts the recorded migrations tagged above `targetVersion`, newest first: the down of each, then the delete of its
 * record. Under the lock of `runMigrations`; PostgreSQL: in its one transaction.
 * @template C
 * @param {import('./types.js').Adapter<C>} adapter
 * @param {string} tablePrefix Checked.
 * @param {import('./types.js').SchemaRollbackParams} options
 * @param {SchemaContext} [context]
 * @returns {Promise<string[]>} The ids of the reverted migrations, in the order of their revert.
 */
export async function rollbackMigrations(adapter, tablePrefix, options, context = {}) {
    const where = 'schema.rollback()';
    const { dialect } = adapter;
    const lockTimeoutMs = checkLockTimeout(options?.lockTimeout, where);
    const known = migrationsOf(dialect, tablePrefix);
    const target = checkTarget(options?.targetVersion, known, context.installedVersion ?? installedVersion(), where);
    const deleteSql = dialect === 'postgres'
        ? `DELETE FROM ${tablePrefix}migrations WHERE id = $1`
        : `DELETE FROM ${tablePrefix}migrations WHERE id = ?`;

    await context.checkServer?.();

    const lock = { lockTimeoutMs, where, boundTableLocks: true };

    return withTableLockError(where, lockTimeoutMs, () => withMigrationLock(adapter, tablePrefix, lock, async (
        executor,
    ) => {
        const recorded = await recordedIds(executor, tablePrefix, await readColumns(executor, dialect, tablePrefix));
        const unknown = unknownIds(recorded, known);

        if (unknown.length > 0) {
            throw new SchemaNotReadyError(`${where}: migrations unknown to this version are recorded (${
                unknown.join(', ')}): a newer version of sqlane applied them, and their down statements are not in this `
                + 'code', { reason: 'unknown_migrations' });
        }

        const reverted = known
            .filter(({ id, version }) => recorded.has(id) && compareVersions(version, target) > 0)
            .toReversed();
        const restore = dialect === 'postgres' ? null : await boundMysqlTableLocks(executor, lockTimeoutMs);

        try {
            for (const { id, down = [] } of reverted) {
                // oxlint-disable-next-line no-await-in-loop -- the migrations in order
                await runInOrder(executor, down);
                // oxlint-disable-next-line no-await-in-loop -- after its down
                await executor.query(deleteSql, [id]);
            }
        } finally {
            await restore?.();
        }

        return reverted.map(({ id }) => id);
    }));
}

/**
 * Drops every table that sqlane created under the prefix, in any version, under the lock of `runMigrations`. Only
 * the tables of sqlane: `<p>jobs` has `enqueue_token` and `lock_token` (every version), or `<p>migrations` records
 * `0001_initial`.
 * @template C
 * @param {import('./types.js').Adapter<C>} adapter
 * @param {string} tablePrefix Checked.
 * @param {import('./types.js').SchemaDropParams} [options]
 * @param {SchemaContext} [context]
 * @returns {Promise<string[]>} The tables that existed, in the order of the drop: `<p>migrations` last.
 */
export async function dropTables(adapter, tablePrefix, options = {}, context = {}) {
    const where = 'schema.drop()';
    const { dialect } = adapter;
    const lockTimeoutMs = checkLockTimeout(options.lockTimeout, where);
    const known = migrationsOf(dialect, tablePrefix);
    const lock = { lockTimeoutMs, where, boundTableLocks: true };

    await context.checkServer?.();

    return withTableLockError(where, lockTimeoutMs, () => withMigrationLock(adapter, tablePrefix, lock, async (
        executor,
    ) => {
        const columns = await readColumns(executor, dialect, tablePrefix);
        const tables = new Set(columns.map(({ table }) => table));
        const found = ALL_TABLES.map(name => `${tablePrefix}${name}`).filter(table => tables.has(table));

        if (found.length === 0) {
            return [];
        }

        const jobsColumns = new Set(columns
            .filter(({ table }) => table === `${tablePrefix}jobs`)
            .map(({ column }) => column));
        const recorded = await recordedIds(executor, tablePrefix, columns);
        const ofSqlane = (jobsColumns.has('enqueue_token') && jobsColumns.has('lock_token'))
            || recorded.has('0001_initial');

        if (!ofSqlane) {
            throw new ConfigError(`${where}: ${found.join(', ')} not created by sqlane: ${tablePrefix}jobs has no `
                + `enqueue_token and lock_token, and ${tablePrefix}migrations does not record 0001_initial. `
                + 'Nothing dropped');
        }

        const unknown = unknownIds(recorded, known);

        if (unknown.length > 0) {
            throw new SchemaNotReadyError(`${where}: migrations unknown to this version are recorded (${
                unknown.join(', ')}): a newer version of sqlane applied them, and its tables would be left behind`, {
                reason: 'unknown_migrations',
            });
        }

        const restore = dialect === 'postgres' ? null : await boundMysqlTableLocks(executor, lockTimeoutMs);

        try {
            // One statement: MySQL 8.4 drops them atomically
            await executor.query(`DROP TABLE IF EXISTS ${found.join(', ')}`, []);
        } finally {
            await restore?.();
        }

        return found;
    }));
}
