import { describe, expect, test, vi } from 'vitest';
import {
    ClosedError,
    ConfigError,
    InvalidParamsError,
    InvalidScheduleError,
    InvalidStateError,
    SchemaNotReadyError,
} from './errors.js';
import { createSqlane } from './create_sqlane.js';
import { defineConcurrencyLimit } from './define_concurrency_limit.js';
import { defineLane } from './define_lane.js';
import { internalsOf } from './sqlane_internals.js';
import { handle, runnerOf, schedule, testLane } from '../test/support/runners.js';

test('createSqlane needs an adapter', () => {
    expect(() => createSqlane(/** @type {any} */ ({}))).toThrow(ConfigError);
});

test.each([
    ['an uppercase prefix', 'Q_'],
    ['a prefix with a quote', 'q`; DROP'],
    ['a prefix of 33 characters', `q${'_'.repeat(32)}`],
])('createSqlane rejects %s', (_, tablePrefix) => {
    expect(() => createSqlane({ adapter: fakeAdapter().adapter, tablePrefix })).toThrow(ConfigError);
});

describe('progressInterval and maxProgressBytes', () => {
    test.each([
        ['a progressInterval of 0', { progressInterval: 0 }, 'createSqlane: "progressInterval" must be a positive'],
        ['a negative progressInterval', { progressInterval: -1 }, '"progressInterval" must be a positive duration'],
        ['a progressInterval that is not a duration', { progressInterval: 'often' }, '"progressInterval" must be'],
        ['a maxProgressBytes of 0', { maxProgressBytes: 0 },
            '"maxProgressBytes" must be an integer from 1 to "maxPayloadBytes" (262144), got 0'],
        ['a maxProgressBytes that is not an integer', { maxProgressBytes: 1.5 }, '"maxProgressBytes" must be'],
        ['a maxProgressBytes as a string', { maxProgressBytes: '10' }, '"maxProgressBytes" must be'],
        ['a maxProgressBytes above maxPayloadBytes', { maxPayloadBytes: 1000, maxProgressBytes: 1001 },
            '"maxProgressBytes" must be an integer from 1 to "maxPayloadBytes" (1000), got 1001'],
    ])('%s: a ConfigError', (_, options, message) => {
        expect(() => createSqlane(/** @type {any} */ ({ adapter: fakeAdapter().adapter, ...options })))
            .toThrow(ConfigError);
        expect(() => createSqlane(/** @type {any} */ ({ adapter: fakeAdapter().adapter, ...options })))
            .toThrow(message);
    });

    test.each([
        ['the defaults', {}, { progressIntervalMs: 5000, maxProgressBytes: 4096 }],
        ['a maxPayloadBytes below 4 KiB: the default is it', { maxPayloadBytes: 1000 },
            { progressIntervalMs: 5000, maxProgressBytes: 1000 }],
        ['a maxProgressBytes of maxPayloadBytes', { maxPayloadBytes: 1000, maxProgressBytes: 1000 },
            { progressIntervalMs: 5000, maxProgressBytes: 1000 }],
        ['given values', { progressInterval: '250ms', maxProgressBytes: 1 },
            { progressIntervalMs: 250, maxProgressBytes: 1 }],
    ])('%s', (_, options, expected) => {
        const sqlane = createSqlane({ adapter: fakeAdapter().adapter, ...options });

        expect(internalsOf(sqlane, 'test')).toMatchObject(expected);
    });
});

describe('leaseDuration', () => {
    test.each([
        ['below 10 s', '9s'],
        ['above 1 day', '1d1ms'],
        ['0', 0],
        ['not a duration', 'long'],
        ['negative', -10_000],
        ['null', null],
    ])('%s: a ConfigError', (_, leaseDuration) => {
        const create = () => createSqlane(/** @type {any} */ ({ adapter: fakeAdapter().adapter, leaseDuration }));

        expect(create).toThrow(ConfigError);
        expect(create).toThrow(`createSqlane: "leaseDuration" must be a duration from '10s' to '1d', got ${
            JSON.stringify(leaseDuration)}`);
    });

    test.each([
        ['the default: 4 minutes', undefined, 240_000],
        ['the minimum', '10s', 10_000],
        ['the maximum', '1d', 86_400_000],
        ['milliseconds', 30_000, 30_000],
    ])('%s', (_, leaseDuration, leaseMs) => {
        const sqlane = createSqlane({ adapter: fakeAdapter().adapter, leaseDuration });

        expect(internalsOf(sqlane, 'test').leaseMs).toBe(leaseMs);
    });
});

/**
 * An adapter over no database: every statement gives no row, the statements on the schedules are recorded. The
 * server is PostgreSQL 18 by default.
 * @param {object} [options]
 * @param {boolean} [options.missingTable]
 * @param {import('./types.js').Dialect} [options.dialect] Default: `'postgres'`.
 * @param {string} [options.version] What `VERSION()` returns.
 * @param {boolean} [options.allowUnsupportedDbVersion]
 * @param {boolean} [options.allowUnsupportedDbConfiguration]
 * @param {string} [options.sqlMode] What `@@SESSION.sql_mode` returns. Default: the default of MySQL 8.4.
 * @param {string[]} [options.migrations] The ids in `sqlane_migrations`. Default: the ones that start() needs.
 * @returns {{ adapter: import('./types.js').Adapter<any>, statements: string[], versionQueries: () => number }}
 */
function fakeAdapter({
    missingTable = false,
    dialect = 'postgres',
    version = 'PostgreSQL 18.6 (Debian 18.6-1.pgdg13+1) on aarch64-unknown-linux-gnu',
    allowUnsupportedDbVersion = false,
    allowUnsupportedDbConfiguration = false,
    sqlMode = 'ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,'
        + 'NO_ENGINE_SUBSTITUTION',
    migrations = ['0010_pause', '0012_replies', '0013_progress', '0014_schedules_as_data'],
} = {}) {
    /** @type {string[]} */
    const statements = [];
    let versionQueries = 0;
    /** @type {import('./types.js').Executor} */
    const executor = {
        query: async (sql) => {
            if (sql === 'SELECT VERSION() AS version') {
                versionQueries++;

                return [{ version }];
            }

            if (sql === 'SELECT @@SESSION.sql_mode AS sql_mode') {
                return [{ sql_mode: sqlMode }];
            }

            if (sql === 'SELECT id FROM sqlane_migrations') {
                return migrations.map(id => ({ id }));
            }

            if (!sql.includes('schedules')) {
                return [];
            }

            statements.push(sql);

            if (missingTable) {
                throw Object.assign(new Error('relation "sqlane_schedules" does not exist'), { code: '42P01' });
            }

            // The reads of the fire; the list reads none
            return sql.includes('db_now_ms') && !sql.includes('AS no_runner') ? [{ id: null, db_now_ms: Date.now() }] : [];
        },
        run: async () => 0,
    };

    return {
        statements,
        versionQueries: () => versionQueries,
        adapter: /** @type {import('./types.js').Adapter<any>} */ (/** @type {unknown} */ ({
            dialect,
            allowUnsupportedDbVersion,
            allowUnsupportedDbConfiguration,
            queue: executor,
            queueTransaction: (/** @type {(executor: unknown) => Promise<unknown>} */ func) => func(executor),
            withConnection: (/** @type {(executor: unknown) => Promise<unknown>} */ func) => func(executor),
        })),
    };
}

describe('schedules and start()', () => {
    test('a mount after start() is fine; after close(), a ClosedError', async () => {
        const { adapter } = fakeAdapter();
        const sqlane = createSqlane({ adapter });

        await runnerOf(sqlane).start();
        expect(() => runnerOf(sqlane).mount([schedule('tick', { every: '1m' })])).not.toThrow();
        await sqlane.close({ deadline: 0 });
        expect(() => runnerOf(sqlane).mount([schedule('tock', { every: '1m' })])).toThrow(ClosedError);
    });

    test('a second schedule with the same id throws a ConfigError', () => {
        const sqlane = createSqlane({ adapter: fakeAdapter().adapter });

        runnerOf(sqlane).mount([schedule('tick', { every: '1m' })]);
        expect(() => runnerOf(sqlane).mount([schedule('tick', { cron: '* * * * *' })])).toThrow(ConfigError);
    });

    test('a payload above maxPayloadBytes: the mount throws a ConfigError, before any statement', async () => {
        const { adapter, statements } = fakeAdapter();
        const sqlane = createSqlane({ adapter, maxPayloadBytes: 10 });

        expect(() => runnerOf(sqlane).mount([schedule('tick', { every: '1m', payload: { text: 'x'.repeat(20) } })]))
            .toThrow(ConfigError);
        await runnerOf(sqlane).start();
        expect(statements).toStrictEqual([]);
        await sqlane.close({ deadline: 0 });
    });

    test('the mount checks the global limits of the definition', () => {
        const bad = defineConcurrencyLimit({ name: 'bad', max: 1 });
        const job = defineLane({ name: 'keyed', timeout: '1m', globalConcurrencyLimits: () => [bad.key(' bad')] });
        const sqlane = createSqlane({ adapter: fakeAdapter().adapter });

        expect(() => runnerOf(sqlane).mount([schedule(job, { every: '1m' })])).toThrow(/the schedule "k" of lane "keyed"/);
    });

    test('a schema of 9.0: start() throws a SchemaNotReadyError that says to run schema.migrate(), before any '
        + 'statement on the schedules, and can be called again', async () => {
        const { adapter, statements } = fakeAdapter({ migrations: ['0009_lanes'] });
        const sqlane = createSqlane({ adapter });

        runnerOf(sqlane).mount([schedule('tick', { every: '1m' })]);

        await expect(runnerOf(sqlane).start()).rejects.toThrow(new SchemaNotReadyError(
            'start(): the migration 0010_pause is not applied: run schema.migrate()',
            { reason: 'missing_migrations' },
        ));
        await expect(runnerOf(sqlane).start()).rejects.toThrow(SchemaNotReadyError);
        expect(statements).toStrictEqual([]);
        await sqlane.close({ deadline: 0 });
    });

    test('start() on a closed instance throws a ClosedError first', async () => {
        const sqlane = createSqlane({ adapter: fakeAdapter().adapter });

        runnerOf(sqlane).mount([schedule('tick', { every: '1m' })]);
        await sqlane.close({ deadline: 0 });

        await expect(runnerOf(sqlane).start()).rejects.toThrow(ClosedError);
    });

    test('concurrent start() calls register once; a second start() does nothing', async () => {
        const { adapter, statements } = fakeAdapter();
        const sqlane = createSqlane({ adapter });

        runnerOf(sqlane).mount([schedule('tick', { every: '1m' })]);
        await Promise.all([runnerOf(sqlane).start(), runnerOf(sqlane).start()]);
        await runnerOf(sqlane).start();

        // The insert and the read of the registration
        expect(statements).toHaveLength(2);
        await sqlane.close({ deadline: 0 });
    });

    test('without schedules: no statement on the schedules', async () => {
        const { adapter, statements } = fakeAdapter();
        const sqlane = createSqlane({ adapter });

        await runnerOf(sqlane).start();
        await sqlane.close({ deadline: 0 });

        expect(statements).toStrictEqual([]);
    });

    test('close() during start(): no schedule runs', async () => {
        const { adapter, statements } = fakeAdapter();
        const sqlane = createSqlane({ adapter });

        runnerOf(sqlane).mount([schedule('tick', { every: '1s' })]);

        const starting = runnerOf(sqlane).start();

        await sqlane.close({ deadline: 0 });
        await starting;
        await new Promise((resolve) => {
            setTimeout(resolve, 1500);
        });

        expect(statements.filter(sql => sql.includes('FOR UPDATE'))).toStrictEqual([]);
    });

    test('schedules.list() and get(): the rows only; a missing table: SchemaNotReadyError, asks for schema.migrate()',
        async () => {
            const sqlane = createSqlane({ adapter: fakeAdapter().adapter });

            expect(Object.isFrozen(sqlane.schedules)).toBe(true);
            // Mounted, not registered: no row
            runnerOf(sqlane).mount([schedule('tick', { every: '1m', key: 'a' })]);
            await expect(sqlane.schedules.list()).resolves.toStrictEqual({ schedules: [], nextCursor: null });

            const missing = createSqlane({ adapter: fakeAdapter({ missingTable: true }).adapter });

            await expect(missing.schedules.list()).rejects.toThrow(new SchemaNotReadyError(
                'schedules.list: the schema is not migrated: run schema.migrate()',
                { reason: 'missing_migrations' },
            ));
            await expect(missing.schedules.get({ schedule: { lane: 'tick', key: 'a' } }))
                .rejects.toThrow(SchemaNotReadyError);
        });
});

/**
 * Holds the insert of the registration until `release()`.
 * @param {import('./types.js').Adapter<any>} adapter
 * @returns {{ release: () => void }}
 */
function holdRegistration(adapter) {
    const held = Promise.withResolvers();
    const { query } = adapter.queue;

    adapter.queue.query = async (sql, params) => {
        await (sql.includes('INSERT INTO sqlane_schedules') ? held.promise : null);

        return query(sql, params);
    };

    return { release: () => held.resolve(undefined) };
}

describe('close()', () => {
    test('closes at once: mount(), start() and schema.migrate() then throw a ClosedError', async () => {
        const sqlane = createSqlane({ adapter: fakeAdapter().adapter });
        const runner = runnerOf(sqlane);
        const closing = sqlane.close({ deadline: 0 });

        expect(() => runner.mount([handle('tick', () => {})])).toThrow(ClosedError);
        expect(() => runner.mount([schedule('tick', { every: '1m' })])).toThrow(ClosedError);
        await expect(runner.start()).rejects.toThrow(ClosedError);
        await expect(sqlane.schema.migrate()).rejects.toThrow(new ClosedError('schema.migrate() after close()'));
        await expect(sqlane.schema.rollback({ targetVersion: '6.0.0' }))
            .rejects.toThrow(new ClosedError('schema.rollback() after close()'));
        await expect(sqlane.schema.drop()).rejects.toThrow(new ClosedError('schema.drop() after close()'));
        await closing;
    });

    test('a second call returns the same promise', async () => {
        const sqlane = createSqlane({ adapter: fakeAdapter().adapter });

        expect(sqlane.close()).toBe(sqlane.close());
        await sqlane.close();
    });

    test('waits for the registration of a pending start(), and runs nothing after it', async () => {
        const { adapter, statements } = fakeAdapter();
        const { release } = holdRegistration(adapter);

        const sqlane = createSqlane({ adapter });

        runnerOf(sqlane).mount([schedule('tick', { every: '1s' })]);

        const starting = runnerOf(sqlane).start();
        let closed = false;
        const closing = (async () => {
            await sqlane.close({ deadline: 0 });
            closed = true;
        })();

        await new Promise((resolve) => {
            setTimeout(resolve, 50);
        });
        expect(closed).toBe(false);
        release();
        await Promise.all([starting, closing]);
        await new Promise((resolve) => {
            setTimeout(resolve, 1500);
        });

        expect(statements.filter(sql => sql.includes('FOR UPDATE'))).toStrictEqual([]);
    });
});

/**
 * A worker whose database is down at start(), then up.
 * @param {Parameters<typeof fakeAdapter>[0]} [options]
 * @param {object} [sqlaneOptions] More options of createSqlane: `pollInterval`, the undocumented `timings`.
 * @returns {{ sqlane: ReturnType<typeof createSqlane>, down: Error, state: { up: boolean }, statements: string[],
 *     events: import('./types.js').SqlaneEvent[] }}
 */
function workerStartedWhileDown(options, sqlaneOptions = {}) {
    const { adapter } = fakeAdapter(options);
    const down = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const query = adapter.queue.query;
    const state = { up: false };
    /** @type {string[]} The statements once the database is up */
    const statements = [];

    vi.spyOn(adapter.queue, 'query').mockImplementation(async (sql, params) => {
        if (!state.up) {
            throw down;
        }

        statements.push(sql);

        return query(sql, params);
    });

    /** @type {import('./types.js').SqlaneEvent[]} */
    const events = [];
    // The lane of the schedules of the tests too
    const job = testLane('a');
    const sqlane = createSqlane({ adapter, onEvent: event => events.push(event), ...sqlaneOptions });

    runnerOf(sqlane).mount([handle(job, async () => {})]);

    return { sqlane, down, state, statements, events };
}

describe('the check of the server', () => {
    test('schema.migrate() then start(): one statement; a process that only enqueues runs none', async () => {
        const { adapter, versionQueries } = fakeAdapter();
        const sqlane = createSqlane({ adapter });

        expect(versionQueries()).toBe(0);
        await sqlane.schema.migrate();
        await runnerOf(sqlane).start();
        await sqlane.schema.migrate();
        await sqlane.close({ deadline: 0 });

        expect(versionQueries()).toBe(1);
    });

    test('concurrent start() and schema.migrate(): one statement', async () => {
        const { adapter, versionQueries } = fakeAdapter();
        const sqlane = createSqlane({ adapter });

        await Promise.all([runnerOf(sqlane).start(), sqlane.schema.migrate(), runnerOf(sqlane).start()]);
        await sqlane.close({ deadline: 0 });

        expect(versionQueries()).toBe(1);
    });

    test.each([
        { dialect: 'mysql', version: '11.8.9-MariaDB-ubu2404', server: 'MariaDB 11.8.9', fix: 'mariadb' },
        { dialect: 'mariadb', version: '8.4.13', server: 'MySQL 8.4.13', fix: 'mysql' },
        { dialect: 'postgres', version: '8.4.13', server: 'MySQL 8.4.13', fix: 'mysql' },
        { dialect: 'mysql', version: 'PostgreSQL 15.19 on x86_64-pc-linux-gnu', server: 'PostgreSQL 15.19', fix: 'postgres' },
    ])('"$dialect" on $server: start() and schema.migrate() throw a ConfigError', async ({ dialect, version, server, fix }) => {
        const { adapter, versionQueries } = fakeAdapter({ dialect: /** @type {any} */ (dialect), version });
        const sqlane = createSqlane({ adapter });
        const message = `"dialect" is "${dialect}", but the database is ${server}: pass dialect: '${fix}' to the adapter`;

        await expect(runnerOf(sqlane).start()).rejects.toThrow(new ConfigError(`start(): ${message}`));
        await expect(sqlane.schema.migrate()).rejects.toThrow(new ConfigError(`schema.migrate(): ${message}`));
        // A failed check runs again
        expect(versionQueries()).toBe(2);
        await sqlane.close({ deadline: 0 });
    });

    test('"postgres" on another database: a ConfigError with its version', async () => {
        const version = 'CockroachDB CCL v24.1.0 (x86_64-pc-linux-gnu)';
        const sqlane = createSqlane({ adapter: fakeAdapter({ version }).adapter });

        const message = `"dialect" is "postgres", but the database is ${JSON.stringify(version)}`;

        await expect(sqlane.schema.migrate()).rejects.toThrow(`schema.migrate(): ${message}`);
    });

    test.each([
        { dialect: 'mysql', version: '8.0.39-0ubuntu0.22.04.1', message: 'MySQL 8.0.39 is below the supported minimum 8.4' },
        { dialect: 'mariadb', version: '10.6.18-MariaDB', message: 'MariaDB 10.6.18 is below the supported minimum 10.11' },
        { dialect: 'postgres', version: 'PostgreSQL 14.12 on x86_64', message: 'PostgreSQL 14.12 is below the supported minimum 15' },
    ])('$dialect below the minimum: start() and schema.migrate() throw a ConfigError', async ({ dialect, version, message }) => {
        const { adapter } = fakeAdapter({ dialect: /** @type {any} */ (dialect), version });
        const sqlane = createSqlane({ adapter });
        const hint = 'upgrade it, or pass allowUnsupportedDbVersion: true to the adapter';

        await expect(runnerOf(sqlane).start()).rejects.toThrow(new ConfigError(`start(): ${message}: ${hint}`));
        await expect(sqlane.schema.migrate()).rejects.toThrow(new ConfigError(`schema.migrate(): ${message}: ${hint}`));
        await sqlane.close({ deadline: 0 });
    });

    test('allowUnsupportedDbVersion: below the minimum, one warning for the instance', async () => {
        const { adapter, versionQueries } = fakeAdapter({ version: 'PostgreSQL 14.12', allowUnsupportedDbVersion: true });
        const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
        const sqlane = createSqlane({ adapter, logger });

        await sqlane.schema.migrate();
        await runnerOf(sqlane).start();
        await sqlane.close({ deadline: 0 });

        expect(versionQueries()).toBe(1);
        expect(logger.warn.mock.calls).toStrictEqual([[
            { dialect: 'postgres', version: '14.12', minimum: '15' },
            'sqlane: PostgreSQL 14.12 is below the supported minimum 15',
        ]]);
    });

    test('allowUnsupportedDbVersion does not skip the check of the dialect', async () => {
        const adapter = fakeAdapter({ dialect: 'mysql', version: '10.6.18-MariaDB', allowUnsupportedDbVersion: true }).adapter;
        const sqlane = createSqlane({ adapter });

        await expect(sqlane.schema.migrate())
            .rejects.toThrow('"dialect" is "mysql", but the database is MariaDB 10.6.18');
    });

    test('allowUnsupportedDbVersion without a logger: silent', async () => {
        const adapter = fakeAdapter({ version: 'PostgreSQL 13.16', allowUnsupportedDbVersion: true }).adapter;
        const sqlane = createSqlane({ adapter });

        await expect(sqlane.schema.migrate()).resolves.toStrictEqual({ applied: expect.any(Array) });
    });

    test('a sql_mode without strict mode: start() and schema.migrate() throw a ConfigError', async () => {
        const { adapter, versionQueries } = fakeAdapter({ dialect: 'mysql', version: '8.4.13', sqlMode: 'NO_ENGINE_SUBSTITUTION' });
        const sqlane = createSqlane({ adapter });
        const message = 'the sql_mode of MySQL lacks STRICT_TRANS_TABLES or STRICT_ALL_TABLES, NO_ZERO_DATE, '
            + 'NO_ZERO_IN_DATE and ERROR_FOR_DIVISION_BY_ZERO';

        await expect(runnerOf(sqlane).start()).rejects.toThrow(`start(): ${message}: `);
        await expect(sqlane.schema.migrate()).rejects.toThrow(`schema.migrate(): ${message}: `);
        await expect(sqlane.schema.migrate()).rejects.toThrow(ConfigError);
        expect(versionQueries()).toBe(3);
        await sqlane.close({ deadline: 0 });
    });

    test('allowUnsupportedDbConfiguration: one warning for the instance', async () => {
        const { adapter, versionQueries } = fakeAdapter({
            dialect: 'mariadb',
            version: '11.8.9-MariaDB-ubu2404',
            allowUnsupportedDbConfiguration: true,
            sqlMode: 'NO_ENGINE_SUBSTITUTION',
        });
        const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
        const sqlane = createSqlane({ adapter, logger });

        await runnerOf(sqlane).start();
        await sqlane.close({ deadline: 0 });

        expect(versionQueries()).toBe(1);
        expect(logger.warn.mock.calls).toStrictEqual([[
            {
                dialect: 'mariadb',
                sqlMode: 'NO_ENGINE_SUBSTITUTION',
                missing: ['STRICT_TRANS_TABLES or STRICT_ALL_TABLES', 'ERROR_FOR_DIVISION_BY_ZERO'],
                forbidden: [],
            },
            'sqlane: the sql_mode of MariaDB lacks STRICT_TRANS_TABLES or STRICT_ALL_TABLES and ERROR_FOR_DIVISION_BY_ZERO',
        ]]);
    });

    test('a database that is down: schema.migrate() rejects, and checks again', async () => {
        const { adapter, versionQueries } = fakeAdapter();
        const down = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });

        vi.spyOn(adapter.queue, 'query').mockRejectedValueOnce(down);

        const sqlane = createSqlane({ adapter });

        await expect(sqlane.schema.migrate()).rejects.toThrow(down);
        await sqlane.schema.migrate();
        await runnerOf(sqlane).start();
        await sqlane.close({ deadline: 0 });

        expect(versionQueries()).toBe(1);
    });

    test('a database that is down at start(): start() resolves; the worker claims nothing before the check passes', async () => {
        const { sqlane, down, state, statements, events } = workerStartedWhileDown();

        await runnerOf(sqlane).start();
        expect(events[0]).toStrictEqual({ type: 'error', operation: 'server_check', error: down });

        state.up = true;
        // The dispatcher checks again after its back-off (1 s at most)
        await new Promise((resolve) => {
            setTimeout(resolve, 1500);
        });
        await sqlane.close({ deadline: 0 });

        // The check first: the probes of the dispatcher (`delay_ms`), the recovery and the cleanup come after it
        const firstProbe = statements.findIndex(sql => sql.includes('delay_ms'));

        expect(statements.filter(sql => sql === 'SELECT VERSION() AS version')).toHaveLength(1);
        expect(statements[0]).toBe('SELECT VERSION() AS version');
        expect(firstProbe).toBeGreaterThan(0);
    });

    test('a database that is down at start(), then the wrong one: an error event, and no claim', async () => {
        const { sqlane, state, statements, events } = workerStartedWhileDown({
            dialect: 'mysql',
            version: '11.8.9-MariaDB-ubu2404',
        });

        await runnerOf(sqlane).start();
        state.up = true;
        await new Promise((resolve) => {
            setTimeout(resolve, 1500);
        });
        await sqlane.close({ deadline: 0 });

        // The checks while the database is down report the error of the connection
        expect(events.filter(event => /** @type {any} */ (event).error instanceof ConfigError)).toStrictEqual([{
            type: 'error',
            operation: 'server_check',
            error: new ConfigError('start(): "dialect" is "mysql", but the database is MariaDB 11.8.9: pass dialect: '
                + '\'mariadb\' to the adapter'),
        }]);
        // No probe, no claim, no recovery, no cleanup
        expect(statements.filter(sql => /delay_ms|FOR UPDATE|SKIP LOCKED/u.test(sql))).toStrictEqual([]);
    });

    // The recovery and the cleanup each 10 ms, the back-off of the check 50 ms: they would run many times in the waits
    const fastMaintenance = { pollInterval: '50ms', timings: { recoveryIntervalMs: 10, cleanupIntervalMs: 10 } };

    test('a database that is down at start(): no recovery and no cleanup before the check passes, then both run', async () => {
        const { sqlane, state, statements, events } = workerStartedWhileDown(undefined, fastMaintenance);

        await runnerOf(sqlane).start();
        await new Promise((resolve) => {
            setTimeout(resolve, 200);
        });
        // While the database is down, only the check runs
        expect(new Set(events.map(event => /** @type {any} */ (event).operation))).toStrictEqual(new Set(['server_check']));

        state.up = true;
        await new Promise((resolve) => {
            setTimeout(resolve, 300);
        });
        await sqlane.close({ deadline: 0 });

        expect(statements[0]).toBe('SELECT VERSION() AS version');
        expect(statements.some(sql => sql.includes('stale.id'))).toBe(true);
        expect(statements.some(sql => sql.includes('expires_at'))).toBe(true);
    });

    test('a database that is down at start(), then the wrong one: no recovery and no cleanup, ever', async () => {
        const { sqlane, state, statements, events } = workerStartedWhileDown({
            dialect: 'mysql',
            version: '11.8.9-MariaDB-ubu2404',
        }, fastMaintenance);

        await runnerOf(sqlane).start();
        await new Promise((resolve) => {
            setTimeout(resolve, 200);
        });
        state.up = true;
        await new Promise((resolve) => {
            setTimeout(resolve, 300);
        });
        await sqlane.close({ deadline: 0 });

        expect(statements).toStrictEqual(['SELECT VERSION() AS version']);
        expect(events.filter(event => /** @type {any} */ (event).operation !== 'server_check')).toStrictEqual([]);
        expect(events.at(-1)).toMatchObject({ type: 'error', operation: 'server_check', error: expect.any(ConfigError) });
    });

    // The registration of the schedules retries each 20 ms: it would run many times in the waits
    const fastSchedules = { pollInterval: '50ms', timings: { schedules: { retryMs: 20, maxRetryMs: 20 } } };

    test('a database that is down at start(): the schedules register and fire once the check passes', async () => {
        const { sqlane, state, statements } = workerStartedWhileDown(undefined, fastSchedules);

        runnerOf(sqlane).mount([schedule('a', { every: '1s' })]);
        await runnerOf(sqlane).start();
        await new Promise((resolve) => {
            setTimeout(resolve, 200);
        });
        state.up = true;
        await new Promise((resolve) => {
            setTimeout(resolve, 1300);
        });
        await sqlane.close({ deadline: 0 });

        const registered = statements.findIndex(sql => sql.includes('INSERT INTO sqlane_schedules'));

        expect(statements[0]).toBe('SELECT VERSION() AS version');
        expect(registered).toBeGreaterThan(0);
        // A fire: the lock of the row of the schedule, after the registration
        expect(statements.findIndex(sql => /FROM sqlane_schedules[^]*FOR UPDATE/u.test(sql)))
            .toBeGreaterThan(registered);
    });

    test('a database that is down at start(), then the wrong one: no statement on the schedules, no slot job', async () => {
        const { sqlane, state, statements, events } = workerStartedWhileDown({
            dialect: 'mysql',
            version: '11.8.9-MariaDB-ubu2404',
        }, fastSchedules);

        runnerOf(sqlane).mount([schedule('a', { every: '1s' })]);
        await runnerOf(sqlane).start();
        await new Promise((resolve) => {
            setTimeout(resolve, 200);
        });
        state.up = true;
        await new Promise((resolve) => {
            setTimeout(resolve, 1300);
        });
        await sqlane.close({ deadline: 0 });

        expect(statements).toStrictEqual(['SELECT VERSION() AS version']);
        expect(events.at(-1)).toMatchObject({ type: 'error', operation: 'server_check', error: expect.any(ConfigError) });
    });

    test('a database that is down at start(), then a sql_mode with NO_BACKSLASH_ESCAPES: an error event, and no claim', async () => {
        const { sqlane, state, statements, events } = workerStartedWhileDown({
            dialect: 'mysql',
            version: '8.4.13',
            allowUnsupportedDbConfiguration: true,
            sqlMode: 'STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_BACKSLASH_ESCAPES',
        });

        await runnerOf(sqlane).start();
        state.up = true;
        await new Promise((resolve) => {
            setTimeout(resolve, 1500);
        });
        await sqlane.close({ deadline: 0 });

        const configErrors = events.filter(event => /** @type {any} */ (event).error instanceof ConfigError);

        expect(configErrors).toMatchObject([{ type: 'error', operation: 'server_check' }]);
        expect(String(/** @type {any} */ (configErrors[0]).error.message))
            .toMatch(/^start\(\): the sql_mode of MySQL has NO_BACKSLASH_ESCAPES: /u);
        expect(statements.filter(sql => /delay_ms|FOR UPDATE|SKIP LOCKED/u.test(sql))).toStrictEqual([]);
    });

    test('a bad lockTimeout: schema.migrate() rejects before any statement', async () => {
        const { adapter, versionQueries } = fakeAdapter();
        const sqlane = createSqlane({ adapter });

        await expect(sqlane.schema.migrate({ lockTimeout: 'soon' }))
            .rejects.toThrow('schema.migrate(): "lockTimeout" must be a duration');
        expect(versionQueries()).toBe(0);
    });
});

describe('schema.rollback()', () => {
    test.each([
        ['no targetVersion', {}],
        ['a targetVersion below 6.0.0', { targetVersion: '5.0.0' }],
        ['a bad lockTimeout', { targetVersion: '6.0.0', lockTimeout: 'soon' }],
    ])('%s: an InvalidParamsError before any statement', async (_, options) => {
        const { adapter, versionQueries } = fakeAdapter();
        const sqlane = createSqlane({ adapter });

        await expect(sqlane.schema.rollback(/** @type {any} */ (options))).rejects.toThrow(InvalidParamsError);
        expect(versionQueries()).toBe(0);
    });
});

describe.each([
    { method: 'rollback', call: (/** @type {any} */ sqlane) => sqlane.schema.rollback({ targetVersion: '6.0.0' }) },
    { method: 'drop', call: (/** @type {any} */ sqlane) => sqlane.schema.drop() },
])('schema.$method()', ({ method, call }) => {
    test('while started, starting or draining: an InvalidStateError', async () => {
        const job = defineLane({ name: 'a' });
        const sqlane = createSqlane({ adapter: fakeAdapter().adapter });
        const message = `schema.${method}() while started or draining: run it on an instance that is not started`;

        runnerOf(sqlane).mount([handle(job, async () => {})]);

        const starting = runnerOf(sqlane).start();

        await expect(call(sqlane)).rejects.toThrow(new InvalidStateError(message));
        await starting;
        await expect(call(sqlane)).rejects.toThrow(new InvalidStateError(message));
        await sqlane.close({ deadline: 0 });

        const drained = createSqlane({ adapter: fakeAdapter().adapter });

        runnerOf(drained).mount([handle(job, async () => {})]);

        const draining = runnerOf(drained).drain();

        await expect(call(drained)).rejects.toThrow(new InvalidStateError(message));
        await draining;
        await drained.close({ deadline: 0 });
    });
});

describe('onEvent', () => {
    test('the events of the sqlane reach it without a runner: an error of an after-commit hook', async () => {
        /** @type {import('./types.js').SqlaneEvent[]} */
        const events = [];
        const failure = new Error('hook');
        /** @type {import('./types.js').Executor} */
        const executor = {
            query: async () => [{ id: 'a:k' }],
            run: async () => 0,
        };
        const adapter = /** @type {import('./types.js').Adapter<any>} */ (/** @type {unknown} */ ({
            dialect: 'postgres',
            queue: executor,
            inTransaction: (/** @type {unknown} */ _connection, /** @type {(executor: unknown) => unknown} */ func) => (
                func(executor)
            ),
            afterCommit: () => {
                throw failure;
            },
        }));
        const sqlane = createSqlane({ adapter, onEvent: event => events.push(event) });

        await expect(sqlane.enqueue({ connection: {}, lane: defineLane({ name: 'a' }), payload: {}, dedupeKey: 'k' }))
            .resolves.toStrictEqual({ id: 'a:k', created: true });
        expect(events).toStrictEqual([{ type: 'error', operation: 'after_commit', error: failure }]);
    });

    test('the events of the runner reach the onEvent of its sqlane: the checks of the server that its dispatcher retries',
        async () => {
        /** @type {import('./types.js').SqlaneEvent[]} */
            const events = [];
            // No database: each check of the server fails
            const adapter = /** @type {import('./types.js').Adapter<any>} */ ({ dialect: 'mysql' });
            const sqlane = createSqlane({ adapter, onEvent: event => events.push(event), pollInterval: '100ms' });

            runnerOf(sqlane).mount([handle('a', () => {})]);
            await runnerOf(sqlane).start();
            await vi.waitFor(() => {
                expect(events.filter(event => /** @type {{ operation?: string }} */ (event).operation === 'server_check'))
                    .toHaveLength(3);
            });
            await sqlane.close({ deadline: 0 });
        });
});

test('schema.drop(): a bad lockTimeout, an InvalidParamsError before any statement', async () => {
    const { adapter, versionQueries } = fakeAdapter();
    const sqlane = createSqlane({ adapter });

    await expect(sqlane.schema.drop({ lockTimeout: 'soon' }))
        .rejects.toThrow(new InvalidParamsError('schema.drop(): "lockTimeout" must be a duration'));
    expect(versionQueries()).toBe(0);
});

describe('one object: an argument the call does not take', () => {
    test('createSqlane(options, x): a ConfigError (a setup call)', () => {
        /** @type {any} */
        const loose = createSqlane;

        expect(() => loose({ adapter: fakeAdapter().adapter }, {}))
            .toThrow(new ConfigError('createSqlane(): takes one object: createSqlane({ adapter, … })'));
    });

    const ref = { lane: 'report', key: 'daily' };
    const item = { lane: 'report', key: 'daily', timing: { every: '1h' }, payload: {} };

    test.each([
        ['lanes.stats(x)', (/** @type {any} */ s) => s.lanes.stats({}), 'lanes.stats(): takes no argument'],
        ['lanes.stats(undefined)', (/** @type {any} */ s) => s.lanes.stats(undefined),
            'lanes.stats(): takes no argument'],
        ['schema.migrate(params, x)', (/** @type {any} */ s) => s.schema.migrate({}, {}),
            'schema.migrate(): takes one object: schema.migrate({ targetVersion, lockTimeout })'],
        ['schema.rollback(params, x)', (/** @type {any} */ s) => s.schema.rollback({ targetVersion: '11.0.0' }, {}),
            'schema.rollback(): takes one object: schema.rollback({ targetVersion, lockTimeout })'],
        ['schema.drop(params, x)', (/** @type {any} */ s) => s.schema.drop({}, {}),
            'schema.drop(): takes one object: schema.drop({ lockTimeout })'],
        ['schema.getMigrationStatus(x)', (/** @type {any} */ s) => s.schema.getMigrationStatus({}),
            'schema.getMigrationStatus(): takes no argument'],
        ['schema.findSchemaProblems(x)', (/** @type {any} */ s) => s.schema.findSchemaProblems({}),
            'schema.findSchemaProblems(): takes no argument'],
        ['schedules.get(params, x)', (/** @type {any} */ s) => s.schedules.get({ schedule: ref }, {}),
            'schedules.get(): takes one object: schedules.get({ schedule })'],
        ['schedules.list(params, x)', (/** @type {any} */ s) => s.schedules.list({}, {}),
            'schedules.list(): takes one object: schedules.list({ filter, pageSize, cursor, orderBy, '
            + 'includePayload })'],
        ['schedules.list(params, undefined)', (/** @type {any} */ s) => s.schedules.list({}, undefined),
            'schedules.list(): takes one object: schedules.list({ filter, pageSize, cursor, orderBy, '
            + 'includePayload })'],
        ['schedules.create(params, x)', (/** @type {any} */ s) => s.schedules.create({ connection: {}, schedule: item },
            {}), 'schedules.create(): takes one object: schedules.create({ connection, schedule, ifExists })'],
        ['schedules.createMany(params, x)', (/** @type {any} */ s) => s.schedules.createMany({ connection: {},
            schedules: [item] }, {}), 'schedules.createMany(): takes one object: schedules.createMany({ connection, '
            + 'schedules, ifExists, ifInvalid })'],
        ['schedules.upsert(params, x)', (/** @type {any} */ s) => s.schedules.upsert({ connection: {}, schedule: item },
            {}), 'schedules.upsert(): takes one object: schedules.upsert({ connection, schedule })'],
        ['schedules.upsertMany(params, x)', (/** @type {any} */ s) => s.schedules.upsertMany({ connection: {},
            schedules: [item] }, {}), 'schedules.upsertMany(): takes one object: schedules.upsertMany({ connection, '
            + 'schedules, ifInvalid })'],
        ['schedules.update(params, x)', (/** @type {any} */ s) => s.schedules.update({ connection: {},
            schedule: { ...ref, paused: true } }, {}),
        'schedules.update(): takes one object: schedules.update({ connection, schedule, ifNotFound })'],
        ['schedules.updateMany(params, x)', (/** @type {any} */ s) => s.schedules.updateMany({ connection: {},
            schedules: [{ ...ref, paused: true }] }, {}), 'schedules.updateMany(): takes one object: '
            + 'schedules.updateMany({ connection, schedules, ifNotFound, ifInvalid })'],
    ])('%s: an InvalidParamsError, before any statement', async (_, call, message) => {
        const { adapter, statements, versionQueries } = fakeAdapter();
        const sqlane = createSqlane({ adapter });

        await expect(call(sqlane)).rejects.toThrow(new InvalidParamsError(message));
        expect(statements).toStrictEqual([]);
        expect(versionQueries()).toBe(0);
    });

    test.each([
        ['schema.migrate({ bogus })', (/** @type {any} */ s) => s.schema.migrate({ bogus: 1 }),
            'schema.migrate(): unknown params: bogus'],
        ['schema.migrate({ bogus: undefined })', (/** @type {any} */ s) => s.schema.migrate({ bogus: undefined }),
            'schema.migrate(): unknown params: bogus'],
        ['schema.migrate(null)', (/** @type {any} */ s) => s.schema.migrate(null),
            'schema.migrate(): params must be an object'],
        ['schema.migrate(version)', (/** @type {any} */ s) => s.schema.migrate('11.0.0'),
            'schema.migrate(): params must be an object'],
        ['schema.rollback({ targetVersion, bogus })', (/** @type {any} */ s) => s.schema.rollback({
            targetVersion: '11.0.0', force: true, bogus: undefined }), 'schema.rollback(): unknown params: force, bogus'],
        ['schema.rollback(version)', (/** @type {any} */ s) => s.schema.rollback('11.0.0'),
            'schema.rollback(): params must be an object'],
        ['schema.drop({ bogus })', (/** @type {any} */ s) => s.schema.drop({ bogus: 1 }),
            'schema.drop(): unknown params: bogus'],
        ['schema.drop({ targetVersion })', (/** @type {any} */ s) => s.schema.drop({ targetVersion: '11.0.0' }),
            'schema.drop(): unknown params: targetVersion'],
    ])('%s: an unknown key or params that are not an object, an InvalidParamsError before any statement', async (
        _,
        call,
        message,
    ) => {
        const { adapter, statements, versionQueries } = fakeAdapter();
        const sqlane = createSqlane({ adapter });

        await expect(call(sqlane)).rejects.toThrow(new InvalidParamsError(message));
        expect(statements).toStrictEqual([]);
        expect(versionQueries()).toBe(0);
    });

    const TIMING = 'has unknown fields: at';
    const full = { ...item, lane: defineLane({ name: 'report' }) };

    // An unknown key of a schedule item or of its timing, also one set to undefined
    test.each([
        ['schedules.create: an item key', (/** @type {any} */ s) => s.schedules.create({ connection: {},
            schedule: { ...item, bogus: undefined } }), InvalidParamsError,
        `schedules.create: unknown fields of a schedule: bogus`],
        ['schedules.createMany: an item key', (/** @type {any} */ s) => s.schedules.createMany({ connection: {},
            schedules: [item, { ...item, key: 'b', bogus: undefined }], ifInvalid: 'report' }), InvalidParamsError,
        `schedules.createMany: unknown fields of a schedule: bogus`],
        ['schedules.upsert: an item key', (/** @type {any} */ s) => s.schedules.upsert({ connection: {},
            schedule: { ...item, bogus: undefined } }), InvalidParamsError,
        `schedules.upsert: unknown fields of a schedule: bogus`],
        ['schedules.update: an item key', (/** @type {any} */ s) => s.schedules.update({ connection: {},
            schedule: { ...ref, payload: {}, bogus: undefined } }), InvalidParamsError,
        `schedules.update: unknown fields of a schedule: bogus`],
        ['schedules.updateMany: an item key', (/** @type {any} */ s) => s.schedules.updateMany({ connection: {},
            schedules: [{ ...ref, payload: {}, bogus: undefined }] }), InvalidParamsError,
        `schedules.updateMany: unknown fields of a schedule: bogus`],
        ['schedules.create: a timing key', (/** @type {any} */ s) => s.schedules.create({ connection: {},
            schedule: { ...full, timing: { every: '1h', at: undefined } } }), InvalidScheduleError,
        `schedules.create: item 0 (key "daily"): "timing" ${TIMING}`],
        ['schedules.upsertMany: a timing key', (/** @type {any} */ s) => s.schedules.upsertMany({ connection: {},
            schedules: [{ ...full, timing: { every: '1h', at: undefined } }] }), InvalidScheduleError,
        `schedules.upsertMany: item 0 (key "daily"): "timing" ${TIMING}`],
        ['schedules.update: a timing key', (/** @type {any} */ s) => s.schedules.update({ connection: {},
            schedule: { ...ref, timing: { cron: '0 * * * *', at: undefined } } }), InvalidScheduleError,
        `schedules.update: item 0 (key "daily"): "timing" ${TIMING}`],
    ])('%s set to undefined: rejected before any statement', async (_, call, ErrorClass, message) => {
        const { adapter, statements, versionQueries } = fakeAdapter();
        const sqlane = createSqlane({ adapter });

        await expect(call(sqlane)).rejects.toBeInstanceOf(ErrorClass);
        await expect(call(sqlane)).rejects.toHaveProperty('message', message);
        expect(statements).toStrictEqual([]);
        expect(versionQueries()).toBe(0);
    });

    test('schema.rollback(): an unknown key is checked before the state of the instance', async () => {
        const sqlane = createSqlane({ adapter: fakeAdapter().adapter });

        await sqlane.close();
        await expect(sqlane.schema.rollback(/** @type {any} */ ({ targetVersion: '11.0.0', bogus: 1 })))
            .rejects.toThrow(new InvalidParamsError('schema.rollback(): unknown params: bogus'));
    });
});
