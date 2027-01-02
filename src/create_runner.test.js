import { describe, expect, test, vi } from 'vitest';
import { createRunner } from './create_runner.js';
import { createSqlane } from './create_sqlane.js';
import { defineConcurrencyLimit } from './define_concurrency_limit.js';
import { defineHandler } from './define_handler.js';
import { defineLane } from './define_lane.js';
import { defineSchedule } from './define_schedule.js';
import { defineDatabaseScheduleFiring } from './define_schedule_firing.js';
import { ClosedError, ConfigError, InvalidParamsError, InvalidStateError, SchemaNotReadyError } from './errors.js';

/**
 * An adapter over a PostgreSQL 18 with no rows: every statement gives none, but the version of the server and the
 * recorded migrations.
 * @param {object} [options]
 * @param {string[] | null} [options.migrations] The ids in `sqlane_migrations`; null: no such table. Default: the
 *     ones that the runner needs.
 * @returns {import('./types.js').Adapter<any>}
 */
function fakeAdapter({ migrations = ['0010_pause', '0012_replies', '0013_progress', '0014_schedules_as_data'] } = {}) {
    /** @type {import('./types.js').Executor} */
    const executor = {
        query: async (sql) => {
            if (sql === 'SELECT VERSION() AS version') {
                return [{ version: 'PostgreSQL 18.6 on x86_64' }];
            }

            if (sql === 'SELECT id FROM sqlane_migrations') {
                if (!migrations) {
                    throw Object.assign(new Error('relation "sqlane_migrations" does not exist'), { code: '42P01' });
                }

                return migrations.map(id => ({ id }));
            }

            return [];
        },
        run: async () => 0,
    };

    return /** @type {import('./types.js').Adapter<any>} */ (/** @type {unknown} */ ({
        dialect: 'postgres',
        queue: executor,
        queueTransaction: (/** @type {(executor: unknown) => Promise<unknown>} */ func) => func(executor),
        withConnection: (/** @type {(executor: unknown) => Promise<unknown>} */ func) => func(executor),
        inTransaction: (/** @type {unknown} */ _connection, /** @type {(executor: unknown) => unknown} */ func) => (
            func(executor)
        ),
    }));
}

/**
 * The inserts of the adapter give a job: an enqueue creates it.
 * @param {import('./types.js').Adapter<any>} adapter
 * @param {string} id
 */
function insertGives(adapter, id) {
    const { query } = adapter.queue;

    adapter.queue.query = async (sql, params) => (sql.includes('INSERT') ? [{ id }] : query(sql, params));
}

const report = defineLane({ name: 'report' });
const daily = defineSchedule({ lane: report, key: 'daily', timing: { cron: '0 6 * * *' }, payload: {} });

describe('createRunner', () => {
    test('one runner per sqlane: a second one is a ConfigError', () => {
        const sqlane = createSqlane({ adapter: fakeAdapter() });

        createRunner({ sqlane });
        expect(() => createRunner({ sqlane })).toThrow(new ConfigError(
            'createRunner(): this sqlane has a runner already: one runner per sqlane',
        ));
    });

    test('a sqlane that createSqlane() of this copy of the package did not make: a ConfigError', () => {
        expect(() => createRunner({ sqlane: /** @type {any} */ ({ enqueue: () => {} }) })).toThrow(new ConfigError(
            'createRunner(): "sqlane" must be an instance of createSqlane(), from this copy of @sqlane/core (two copies '
            + 'of the package: one runs the runner, the other made the sqlane)',
        ));
        expect(() => createRunner({ sqlane: /** @type {any} */ (null) })).toThrow('from this copy of @sqlane/core');
        expect(() => createRunner(/** @type {any} */ ({}))).toThrow('from this copy of @sqlane/core');
    });

    test('a positional call, or more arguments: a ConfigError that names the one-object form', () => {
        const sqlane = createSqlane({ adapter: fakeAdapter() });
        const message = 'createRunner(): takes one object: createRunner({ sqlane, … })';
        const call = /** @type {(...args: unknown[]) => unknown} */ (createRunner);

        expect(() => call(sqlane)).toThrow(new ConfigError(message));
        expect(() => call(sqlane, { localMaxConcurrency: 2 })).toThrow(new ConfigError(message));
        expect(() => call({ sqlane }, {})).toThrow(new ConfigError(message));
        expect(() => call(undefined)).toThrow(new ConfigError(message));
        // A duck-typed sqlane of another copy, passed bare: positional too (it has enqueue, not sqlane)
        expect(() => call({ enqueue: () => {} })).toThrow(new ConfigError(message));
        // The failed calls made no runner
        expect(createRunner({ sqlane })).toBeDefined();
    });

    test.each([
        ['an unknown option', { pollInterval: '1s' }, 'unknown options: pollInterval'],
        ['a localMaxConcurrency of 0', { localMaxConcurrency: 0 }, '"localMaxConcurrency" must be an integer'],
    ])('%s: a ConfigError', (_, options, message) => {
        const sqlane = createSqlane({ adapter: fakeAdapter() });

        expect(() => createRunner(/** @type {any} */ ({ sqlane, ...options }))).toThrow(ConfigError);
        expect(() => createRunner(/** @type {any} */ ({ sqlane, ...options }))).toThrow(message);
    });

    test('after sqlane.close(): a ClosedError', async () => {
        const sqlane = createSqlane({ adapter: fakeAdapter() });

        await sqlane.close();
        expect(() => createRunner({ sqlane })).toThrow(new ClosedError('createRunner() after sqlane.close()'));
    });

    test('the logger of the sqlane by default; its own when given', async () => {
        const sqlaneLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
        const runnerLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
        // No database: each check of the server fails, and the dispatcher logs it
        const adapter = /** @type {import('./types.js').Adapter<any>} */ ({ dialect: 'mysql' });
        const first = createRunner({ sqlane: createSqlane({ adapter, logger: sqlaneLogger, pollInterval: '100ms' }) });
        const second = createRunner({
            sqlane: createSqlane({ adapter, logger: sqlaneLogger, pollInterval: '100ms' }),
            logger: runnerLogger,
        });

        first.mount([defineHandler({ lane: report, handler: () => {} })]);
        second.mount([defineHandler({ lane: report, handler: () => {} })]);
        await Promise.all([first.start(), second.start()]);
        await vi.waitFor(() => {
            expect(runnerLogger.error).toHaveBeenCalledWith(
                expect.objectContaining({ err: expect.any(Error), operation: 'server_check' }),
                'sqlane: server_check failed',
            );
        });
        expect(sqlaneLogger.error.mock.calls.filter(([details]) => details.operation === 'server_check'))
            .not.toHaveLength(0);
        await Promise.all([first.close({ deadline: 0 }), second.close({ deadline: 0 })]);
    });
});

describe('the rules of a runner', () => {
    test('start() during drain(): an InvalidStateError', async () => {
        const runner = createRunner({ sqlane: createSqlane({ adapter: fakeAdapter() }) });

        runner.mount([defineHandler({ lane: report, handler: () => {} })]);

        const draining = runner.drain({ timeout: '1s' });

        await expect(runner.start()).rejects.toThrow(new InvalidStateError(
            'start() during drain(): start the runner after drain()',
        ));
        await draining;
        await runner.start();
        await runner.close({ deadline: 0 });
    });

    test('mount() and unmount() during drain(): an InvalidStateError; drain() after start(): an InvalidStateError',
        async () => {
            const runner = createRunner({ sqlane: createSqlane({ adapter: fakeAdapter() }) });
            const mount = runner.mount([defineHandler({ lane: report, handler: () => {} })]);
            const draining = runner.drain({ timeout: '1s' });

            expect(() => runner.mount([daily])).toThrow(new InvalidStateError(
                'mount() during drain(): mount and unmount before drain() or after it',
            ));
            expect(() => mount.unmount()).toThrow(InvalidStateError);
            await draining;
            await runner.start();
            await expect(runner.drain()).rejects.toThrow(new InvalidStateError(
                'drain() after start(): drain() is for tests, without start()',
            ));
            expect(() => mount.unmount()).not.toThrow();
            await runner.close({ deadline: 0 });
        });

    test('drain() while start() is pending: an InvalidStateError', async () => {
        const adapter = fakeAdapter();
        const held = Promise.withResolvers();
        const { query } = adapter.queue;

        // The server check of start() waits
        adapter.queue.query = async (sql, params) => {
            await held.promise;

            return query(sql, params);
        };

        const runner = createRunner({ sqlane: createSqlane({ adapter }) });
        const starting = runner.start();

        await expect(runner.drain()).rejects.toThrow(new InvalidStateError(
            'drain() after start(): drain() is for tests, without start()',
        ));
        held.resolve(undefined);
        await starting;
        await runner.close({ deadline: 0 });
    });

    test('after close(), or after sqlane.close(): mount() is a ClosedError; unmount() does nothing', async () => {
        const sqlane = createSqlane({ adapter: fakeAdapter() });
        const runner = createRunner({ sqlane });
        const mount = runner.mount([defineHandler({ lane: report, handler: () => {} })]);

        await runner.close({ deadline: 0 });
        expect(() => runner.mount([daily])).toThrow(new ClosedError('mount() after close()'));
        expect(() => mount.unmount()).not.toThrow();
        await expect(runner.start()).rejects.toThrow(ClosedError);

        const other = createSqlane({ adapter: fakeAdapter() });
        const otherRunner = createRunner({ sqlane: other });

        await other.close({ deadline: 0 });
        expect(() => otherRunner.mount([daily])).toThrow(ClosedError);
    });

    test.each([
        ['a number', 3],
        ['a name with an uppercase letter', 'Report'],
        ['the id of a schedule', 'report:daily'],
    ])('pauseLocally() and resumeLocally() of %s: an InvalidParamsError', (_, lane) => {
        const runner = createRunner({ sqlane: createSqlane({ adapter: fakeAdapter() }) });

        expect(() => runner.pauseLocally({ lane: /** @type {any} */ (lane) })).toThrow(InvalidParamsError);
        expect(() => runner.resumeLocally({ lane: /** @type {any} */ (lane) })).toThrow(
            'resumeLocally(): "lane" must be a lane definition or a name matching',
        );
    });

    test.each([
        ['a name', ['report']],
        ['a lane definition passed bare', [report]],
        ['an extra argument', [{ lane: report }, {}]],
        ['no argument', []],
        ['null', [null]],
        ['a lane-like object passed bare', [{ name: 'report' }]],
    ])('pauseLocally() and resumeLocally() of %s: an InvalidParamsError that names { lane }, at once', (_, args) => {
        const runner = createRunner({ sqlane: createSqlane({ adapter: fakeAdapter() }) });
        /** @type {any} */
        const loose = runner;

        expect(() => loose.pauseLocally(...args)).toThrow(
            new InvalidParamsError('pauseLocally(): takes one object: pauseLocally({ lane })'));
        expect(() => loose.resumeLocally(...args)).toThrow(
            new InvalidParamsError('resumeLocally(): takes one object: resumeLocally({ lane })'));
        expect(runner.getLaneStatus({ lane: report }).pausedLocally).toBe(false);
    });

    test('pauseLocally() with another key: an InvalidParamsError, nothing paused', () => {
        const runner = createRunner({ sqlane: createSqlane({ adapter: fakeAdapter() }) });

        expect(() => runner.pauseLocally(/** @type {any} */ ({ lane: report, connection: {} }))).toThrow(
            new InvalidParamsError('pauseLocally(): unknown params: connection'));
        expect(runner.getLaneStatus({ lane: report }).pausedLocally).toBe(false);
    });
});

describe('the error class says where the fix lives', () => {
    test('an unknown key: of a setup call (createRunner), a ConfigError; of another call (schedules.create), an '
        + 'InvalidParamsError', async () => {
        const sqlane = createSqlane({ adapter: fakeAdapter() });

        expect(() => createRunner(/** @type {any} */ ({ sqlane, pollInterval: '1s' }))).toThrow(new ConfigError(
            'createRunner(): unknown options: pollInterval',
        ));
        await expect(sqlane.schedules.create(/** @type {any} */ ({
            connection: {},
            schedule: { lane: report, key: 'nightly', timing: { cron: '0 3 * * *' }, payload: {} },
            ifMissing: 'keep',
        }))).rejects.toThrow(new InvalidParamsError('schedules.create: unknown params: ifMissing'));
    });

    test('a bad part of a mount, idle: a ConfigError; a mount during drain(): an InvalidStateError; after close(): a '
        + 'ClosedError, an InvalidStateError too', async () => {
        const runner = createRunner({ sqlane: createSqlane({ adapter: fakeAdapter() }) });

        expect(() => runner.mount(/** @type {any} */ ([{ lane: 'report' }]))).toThrow(ConfigError);

        const draining = runner.drain({ timeout: '1s' });

        expect(() => runner.mount([daily])).toThrow(InvalidStateError);
        await draining;
        await runner.close({ deadline: 0 });
        expect(() => runner.mount([daily])).toThrow(ClosedError);
        expect(() => runner.mount([daily])).toThrow(InvalidStateError);
    });
});

describe('the migrations: 0010_pause, 0012_replies, 0013_progress and 0014_schedules_as_data are required', () => {
    test('applied: start() and drain() read the records once per runner', async () => {
        const adapter = fakeAdapter();
        const sent = recordSql(adapter);
        const runner = createRunner({ sqlane: createSqlane({ adapter }) });

        await runner.drain({ timeout: '1s' });
        await runner.drain({ timeout: '1s' });
        await runner.start();
        expect(sent.filter(sql => sql === 'SELECT id FROM sqlane_migrations')).toHaveLength(1);
        await runner.close({ deadline: 0 });
    });

    test.each([
        ['not recorded', ['0009_lanes'], 'start(): the migration 0010_pause is not applied: run schema.migrate()'],
        ['a schema of 10.x: the first missing one named', ['0010_pause', '0011_fair_groups'],
            'start(): the migration 0012_replies is not applied: run schema.migrate()'],
        ['0013_progress not recorded', ['0010_pause', '0011_fair_groups', '0012_replies'],
            'start(): the migration 0013_progress is not applied: run schema.migrate()'],
        ['0014_schedules_as_data not recorded', ['0010_pause', '0011_fair_groups', '0012_replies', '0013_progress'],
            'start(): the migration 0014_schedules_as_data is not applied: run schema.migrate()'],
        ['no table of the migrations', null, 'start(): the table sqlane_migrations is missing: run schema.migrate()'],
    ])('%s: start() rejects with a SchemaNotReadyError, and claims nothing; again at the next call', async (
        _,
        migrations,
        message,
    ) => {
        const adapter = fakeAdapter({ migrations });
        const sent = recordSql(adapter);
        const runner = createRunner({ sqlane: createSqlane({ adapter }) });

        runner.mount([defineHandler({ lane: report, handler: () => {} }), daily]);
        await expect(runner.start()).rejects.toThrow(new SchemaNotReadyError(message, {
            reason: 'missing_migrations',
        }));
        await expect(runner.start()).rejects.toThrow(SchemaNotReadyError);
        expect(sent.filter(sql => /FOR UPDATE|sqlane_schedules|sqlane_jobs/u.test(sql))).toStrictEqual([]);
        await runner.close({ deadline: 0 });
    });

    test.each([
        [['0009_lanes'], '0010_pause'],
        [['0010_pause', '0011_fair_groups'], '0012_replies'],
        [['0010_pause', '0011_fair_groups', '0012_replies'], '0013_progress'],
        [['0010_pause', '0011_fair_groups', '0012_replies', '0013_progress'], '0014_schedules_as_data'],
    ])('drain() on %j rejects with a SchemaNotReadyError that names %s, before any claim', async (
        migrations,
        missing,
    ) => {
        const adapter = fakeAdapter({ migrations });
        const sent = recordSql(adapter);
        const runner = createRunner({ sqlane: createSqlane({ adapter }) });

        runner.mount([defineHandler({ lane: report, handler: () => {} })]);
        await expect(runner.drain()).rejects.toThrow(new SchemaNotReadyError(
            `drain(): the migration ${missing} is not applied: run schema.migrate()`,
            { reason: 'missing_migrations' },
        ));
        expect(sent.filter(sql => sql.includes('sqlane_jobs'))).toStrictEqual([]);
    });

    test('start() on an unmigrated database rejects with a SchemaNotReadyError (missing_migrations): it does not '
        + 'resolve', async () => {
        const runner = createRunner({ sqlane: createSqlane({ adapter: fakeAdapter({ migrations: null }) }) });
        const starting = runner.start();

        await expect(starting).rejects.toBeInstanceOf(SchemaNotReadyError);
        await expect(starting).rejects.toHaveProperty('reason', 'missing_migrations');
        await expect(starting).rejects.toHaveProperty('cause.code', '42P01');
        await runner.close({ deadline: 0 });
    });

    test('the database down at start(): start() resolves; back unmigrated, the check before the first turn gives '
        + 'one `error` event with the SchemaNotReadyError, then no retry and no claim', async () => {
        vi.useFakeTimers();

        try {
            const adapter = fakeAdapter({ migrations: ['0009_lanes'] });
            const sent = recordSql(adapter);
            const database = downAtFirst(adapter);

            /** @type {import('./types.js').SqlaneEvent[]} */
            const events = [];
            const runner = createRunner({
                sqlane: createSqlane({
                    adapter,
                    pollInterval: '100ms',
                    onEvent: event => events.push(event),
                }),
            });
            const checks = () => events.filter(event => /** @type {any} */ (event).operation === 'server_check');

            runner.mount([defineHandler({ lane: report, handler: () => {} }), daily]);
            await runner.start();
            database.up();
            await vi.advanceTimersByTimeAsync(10_000);

            // The checks while the database was down, then one with the schema: the last event
            const errors = checks().map(event => /** @type {any} */ (event).error);
            const back = errors.findIndex(error => error.code !== 'ECONNREFUSED');
            const [schema, ...more] = errors.slice(back);

            expect(back).toBeGreaterThan(0);
            expect(schema).toStrictEqual(new SchemaNotReadyError(
                'start(): the migration 0010_pause is not applied: run schema.migrate()',
                { reason: 'missing_migrations' },
            ));
            expect(more).toStrictEqual([]);
            expect(sent.filter(sql => /FOR UPDATE|sqlane_schedules|sqlane_jobs/u.test(sql))).toStrictEqual([]);
            expect(sent.filter(sql => sql === 'SELECT id FROM sqlane_migrations')).toHaveLength(1);
            await runner.close({ deadline: 0 });
        } finally {
            vi.useRealTimers();
        }
    });

    test('drain() after close() or with a bad timeout: its error, before the read of the migrations', async () => {
        const adapter = fakeAdapter();
        const sent = recordSql(adapter);
        const runner = createRunner({ sqlane: createSqlane({ adapter }) });

        await expect(runner.drain({ timeout: /** @type {any} */ ('soon') })).rejects.toThrow(new InvalidParamsError(
            'drain(): "timeout" must be a duration',
        ));
        await runner.close({ deadline: 0 });
        await expect(runner.drain()).rejects.toThrow(new ClosedError('drain() after close()'));
        expect(sent).toStrictEqual([]);
    });

    test('while drain() reads the migrations: it counts as draining', async () => {
        const adapter = fakeAdapter();
        const held = holdMigrationsRead(adapter);
        const sqlane = createSqlane({ adapter });
        const runner = createRunner({ sqlane });
        const mount = runner.mount([defineHandler({ lane: report, handler: () => {} })]);
        const draining = runner.drain({ timeout: '1s' });

        expect(() => runner.mount([daily])).toThrow(new InvalidStateError(
            'mount() during drain(): mount and unmount before drain() or after it',
        ));
        expect(() => mount.unmount()).toThrow(InvalidStateError);
        await expect(runner.start()).rejects.toThrow(new InvalidStateError(
            'start() during drain(): start the runner after drain()',
        ));
        await expect(runner.drain()).rejects.toThrow(new InvalidStateError(
            'drain() runs without start(), and one at a time',
        ));
        await expect(sqlane.schema.rollback({ targetVersion: '9.0.0' })).rejects.toThrow(
            'schema.rollback() while started or draining',
        );
        held.release();
        await expect(draining).resolves.toStrictEqual({ completed: 0, retried: 0, failed: 0 });
        expect(() => mount.unmount()).not.toThrow();
    });

    test('schema.migrate() does not read it: a sqlane on a 9.0 schema migrates', async () => {
        const adapter = fakeAdapter({ migrations: ['0009_lanes'] });
        const sqlane = createSqlane({ adapter });

        createRunner({ sqlane });
        await expect(sqlane.schema.migrate()).resolves.toMatchObject({ applied: expect.any(Array) });
    });
});

/**
 * Holds the read of the migrations until `release()`.
 * @param {import('./types.js').Adapter<any>} adapter
 * @returns {{ release: () => void }}
 */
function holdMigrationsRead(adapter) {
    const held = Promise.withResolvers();
    const { query } = adapter.queue;

    adapter.queue.query = async (sql, params) => {
        await (sql === 'SELECT id FROM sqlane_migrations' ? held.promise : null);

        return query(sql, params);
    };

    return { release: () => held.resolve(undefined) };
}

/**
 * The queue of the adapter fails with a refused connection, until `up()`.
 * @param {import('./types.js').Adapter<any>} adapter
 * @returns {{ up: () => void }}
 */
function downAtFirst(adapter) {
    const { query } = adapter.queue;
    const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    /** @type {() => Promise<void>} */
    let answer = () => Promise.reject(refused);

    adapter.queue.query = async (sql, params) => {
        await answer();

        return query(sql, params);
    };

    return {
        up: () => {
            answer = () => Promise.resolve();
        },
    };
}

/**
 * Records the SQL that the adapter's queue gets.
 * @param {import('./types.js').Adapter<any>} adapter
 * @returns {string[]}
 */
function recordSql(adapter) {
    /** @type {string[]} */
    const sent = [];
    const { query } = adapter.queue;

    adapter.queue.query = async (sql, params) => {
        sent.push(sql);

        return query(sql, params);
    };

    return sent;
}

describe('getLaneStatus and getScheduleStatus', () => {
    const IDLE_STATUS = { mounted: false, pausedLocally: false, running: 0, claimsByFairGroup: false,
        firesDatabaseSchedules: false };
    const PAUSED_STATUS = { mounted: true, pausedLocally: true, running: 0, claimsByFairGroup: false,
        firesDatabaseSchedules: true };

    test('a lane: mounted, paused here, its running jobs; a typo: not mounted', () => {
        const runner = createRunner({ sqlane: createSqlane({ adapter: fakeAdapter() }) });

        expect(runner.getLaneStatus({ lane: report })).toStrictEqual(IDLE_STATUS);

        const mount = runner.mount([defineHandler({ lane: report, handler: () => {} })]);

        runner.pauseLocally({ lane: 'report' });
        expect(runner.getLaneStatus({ lane: report })).toStrictEqual(PAUSED_STATUS);
        expect(runner.getLaneStatus({ lane: 'report' })).toStrictEqual(PAUSED_STATUS);
        expect(runner.getLaneStatus({ lane: 'unknown_lane' })).toStrictEqual(IDLE_STATUS);
        expect(runner.getLaneStatus({ lane: 'Not a lane' })).toStrictEqual(IDLE_STATUS);
        mount.unmount();
        runner.resumeLocally({ lane: report });
        expect(runner.getLaneStatus({ lane: report })).toStrictEqual(IDLE_STATUS);
    });

    test('claimsByFairGroup: a mounted lane with a fairGroup and global limits too', () => {
        const runner = createRunner({ sqlane: createSqlane({ adapter: fakeAdapter() }) });
        const limit = defineConcurrencyLimit({ name: 'shared', max: 1 });
        const both = defineLane({ name: 'both', fairGroup: () => 'a', globalConcurrencyLimits: () => [limit], timeout: '1m' });

        expect(runner.getLaneStatus({ lane: both }).claimsByFairGroup).toBe(false);
        runner.mount([defineHandler({ lane: both, handler: () => {} })]);
        expect(runner.getLaneStatus({ lane: both }).claimsByFairGroup).toBe(true);
    });

    test('claimsByFairGroup: a mounted lane with a fairGroup', () => {
        const runner = createRunner({ sqlane: createSqlane({ adapter: fakeAdapter() }) });
        const grouped = defineLane({ name: 'grouped', fairGroup: () => 'a' });

        expect(runner.getLaneStatus({ lane: grouped }).claimsByFairGroup).toBe(false);
        runner.mount([
            defineHandler({ lane: grouped, handler: () => {} }),
            defineHandler({ lane: report, handler: () => {} }),
        ]);
        expect(runner.getLaneStatus({ lane: grouped })).toStrictEqual({ ...IDLE_STATUS, mounted: true,
            claimsByFairGroup: true, firesDatabaseSchedules: true });
        expect(runner.getLaneStatus({ lane: report }).claimsByFairGroup).toBe(false);
    });

    test('a schedule: by its definition, or { lane, key } with the lane as a definition or a name', () => {
        const runner = createRunner({ sqlane: createSqlane({ adapter: fakeAdapter() }) });
        const mount = runner.mount([daily]);

        expect(runner.getScheduleStatus({ schedule: daily })).toStrictEqual({ mounted: true });
        expect(runner.getScheduleStatus({ schedule: { lane: report, key: 'daily' } })).toStrictEqual({ mounted: true });
        expect(runner.getScheduleStatus({ schedule: { lane: 'report', key: 'daily' } }))
            .toStrictEqual({ mounted: true });
        expect(runner.getScheduleStatus({
            schedule: defineSchedule({ lane: report, key: 'nightly', timing: { cron: '0 6 * * *' }, payload: {} }),
        })).toStrictEqual({ mounted: false });
        expect(runner.getScheduleStatus({ schedule: { lane: 'report', key: 'nightly' } }))
            .toStrictEqual({ mounted: false });
        expect(runner.getScheduleStatus({ schedule: { lane: 'unknown_lane', key: 'daily' } }))
            .toStrictEqual({ mounted: false });
        // A schedule mounts without the handler of its lane
        expect(runner.getLaneStatus({ lane: report }).mounted).toBe(false);
        mount.unmount();
        expect(runner.getScheduleStatus({ schedule: daily })).toStrictEqual({ mounted: false });
        expect(runner.getScheduleStatus({ schedule: { lane: report, key: 'daily' } })).toStrictEqual({ mounted: false });
    });

    test('a database-defined schedule is never mounted: its firing shows in getLaneStatus()', () => {
        const runner = createRunner({ sqlane: createSqlane({ adapter: fakeAdapter() }) });

        runner.mount([defineDatabaseScheduleFiring({ lane: report })]);
        expect(runner.getScheduleStatus({ schedule: { lane: report, key: 'stored' } })).toStrictEqual({ mounted: false });
        expect(runner.getLaneStatus({ lane: report })).toStrictEqual({ ...IDLE_STATUS, firesDatabaseSchedules: true });
    });

    test('firesDatabaseSchedules: a handler of the lane or defineDatabaseScheduleFiring({ lane }); a schedule alone does not', () => {
        const runner = createRunner({ sqlane: createSqlane({ adapter: fakeAdapter() }) });
        const scheduleOnly = runner.mount([daily]);

        expect(runner.getLaneStatus({ lane: report }).firesDatabaseSchedules).toBe(false);
        scheduleOnly.unmount();

        const firing = runner.mount([defineDatabaseScheduleFiring({ lane: report })]);

        expect(runner.getLaneStatus({ lane: report })).toStrictEqual({ ...IDLE_STATUS, firesDatabaseSchedules: true });
        firing.unmount();
        expect(runner.getLaneStatus({ lane: report }).firesDatabaseSchedules).toBe(false);
    });

    test.each([
        ['a name', ['report']],
        ['a lane definition passed bare', [report]],
        ['a schedule definition', [daily]],
        ['an extra argument', [{ lane: report }, {}]],
        ['no argument', []],
    ])('getLaneStatus() of %s: an InvalidParamsError that names { lane }', (_, args) => {
        /** @type {any} */
        const runner = createRunner({ sqlane: createSqlane({ adapter: fakeAdapter() }) });

        expect(() => runner.getLaneStatus(...args)).toThrow(
            new InvalidParamsError('getLaneStatus(): takes one object: getLaneStatus({ lane })'));
    });

    test.each([
        ['a name', ['report:daily']],
        ['a schedule definition passed bare', [daily]],
        ['a lane definition', [report]],
        ['an extra argument', [{ schedule: daily }, {}]],
        ['no argument', []],
    ])('getScheduleStatus() of %s: an InvalidParamsError that names { schedule }', (_, args) => {
        /** @type {any} */
        const runner = createRunner({ sqlane: createSqlane({ adapter: fakeAdapter() }) });

        expect(() => runner.getScheduleStatus(...args)).toThrow(
            new InvalidParamsError('getScheduleStatus(): takes one object: getScheduleStatus({ schedule })'));
    });

    test('the keys and values of the params: an InvalidParamsError', () => {
        /** @type {any} */
        const runner = createRunner({ sqlane: createSqlane({ adapter: fakeAdapter() }) });

        expect(() => runner.getLaneStatus({ lane: 3 })).toThrow(
            new InvalidParamsError('getLaneStatus(): "lane" must be a lane definition or a name'));
        expect(() => runner.getLaneStatus({ lane: report, key: 'daily' })).toThrow(
            new InvalidParamsError('getLaneStatus(): unknown params: key'));
        // No top-level lane and key: the schedule is nested, as in schedules.get()
        expect(() => runner.getScheduleStatus({ lane: report, key: 'daily' })).toThrow(
            new InvalidParamsError('getScheduleStatus(): unknown params: lane, key'));
        for (const schedule of ['report:daily', report, undefined]) {
            expect(() => runner.getScheduleStatus({ schedule })).toThrow(new InvalidParamsError(
                'getScheduleStatus(): "schedule" must be a schedule definition or { lane, key }'));
        }

        expect(() => runner.getScheduleStatus({})).toThrow(new InvalidParamsError(
            'getScheduleStatus(): "schedule" must be a schedule definition or { lane, key }'));
        expect(() => runner.getScheduleStatus({ schedule: { lane: 'Report', key: 'daily' } })).toThrow(
            'getScheduleStatus(): "lane" must be a lane definition or a name matching');
        expect(() => runner.getScheduleStatus({ schedule: { lane: report, key: 'daily', timing: {} } })).toThrow(
            new InvalidParamsError('getScheduleStatus(): unknown fields of "schedule": timing'));
        expect(() => runner.getScheduleStatus({ schedule: { lane: report } })).toThrow(InvalidParamsError);
        expect(() => runner.getScheduleStatus({ schedule: { lane: 3, key: 'daily' } })).toThrow(InvalidParamsError);
    });

    test('the methods of the runner', () => {
        const runner = createRunner({ sqlane: createSqlane({ adapter: fakeAdapter() }) });

        expect(Object.keys(runner).toSorted()).toStrictEqual(['close', 'drain', 'getLaneStatus', 'getScheduleStatus',
            'mount', 'pauseLocally', 'resumeLocally', 'start']);
    });
});

/**
 * @returns {{ hint: import('./types.js').Hint, published: string[], unsubscribed: () => number }}
 */
function recordedHint() {
    /** @type {string[]} */
    const published = [];
    let unsubscribed = 0;

    return {
        hint: {
            publish: async (_channel, message) => {
                published.push(message);
            },
            subscribe: async () => async () => {
                unsubscribed++;
            },
        },
        published,
        unsubscribed: () => unsubscribed,
    };
}

describe('close', () => {
    test('runner.close(): the runner stops listening to the hint; the enqueues of the sqlane still send it', async () => {
        const { hint, published, unsubscribed } = recordedHint();
        const adapter = fakeAdapter();

        insertGives(adapter, 'report:k');
        const sqlane = createSqlane({ adapter, hint });
        const runner = createRunner({ sqlane });

        await runner.start();
        await runner.close({ deadline: 0 });
        expect(unsubscribed()).toBe(1);
        await sqlane.enqueue({ connection: {}, lane: report, payload: {}, dedupeKey: 'k' });
        expect(published).toStrictEqual(['report']);
        await sqlane.close();
        expect(unsubscribed()).toBe(1);
    });

    test('sqlane.close(): closes the runner, then the hint', async () => {
        const { hint, unsubscribed } = recordedHint();
        const sqlane = createSqlane({ adapter: fakeAdapter(), hint });
        const runner = createRunner({ sqlane });

        await runner.start();
        await sqlane.close({ deadline: 0 });
        expect(unsubscribed()).toBe(1);
        expect(() => runner.mount([daily])).toThrow(ClosedError);
    });
});

describe('one object: an argument the call does not take', () => {
    test.each([
        ['start(x)', (/** @type {any} */ runner) => runner.start({}), 'start(): takes no argument'],
        ['start(undefined)', (/** @type {any} */ runner) => runner.start(undefined), 'start(): takes no argument'],
        ['drain(params, x)', (/** @type {any} */ runner) => runner.drain({}, {}),
            'drain(): takes one object: drain({ timeout, includeDelayed })'],
        ['drain({ bogus })', (/** @type {any} */ runner) => runner.drain({ timeout: '1s', bogus: 1 }),
            'drain(): unknown params: bogus'],
        ['drain({ bogus: undefined })', (/** @type {any} */ runner) => runner.drain({ bogus: undefined }),
            'drain(): unknown params: bogus'],
        ['drain({ deadline })', (/** @type {any} */ runner) => runner.drain({ deadline: '1s' }),
            'drain(): unknown params: deadline'],
        ['drain(null)', (/** @type {any} */ runner) => runner.drain(null), 'drain(): params must be an object'],
        ['drain(timeout)', (/** @type {any} */ runner) => runner.drain('1s'), 'drain(): params must be an object'],
    ])('%s: an InvalidParamsError; nothing starts', async (_, call, message) => {
        const runner = createRunner({ sqlane: createSqlane({ adapter: fakeAdapter() }) });

        await expect(call(runner)).rejects.toThrow(new InvalidParamsError(message));
        // Neither started nor draining: drain() runs
        await expect(runner.drain({ timeout: '1s' })).resolves.toBeDefined();
    });

    test('unmount(x): a ConfigError (a setup call), and the parts stay mounted', () => {
        const runner = createRunner({ sqlane: createSqlane({ adapter: fakeAdapter() }) });
        /** @type {any} */
        const mount = runner.mount([defineHandler({ lane: report, handler: () => {} })]);

        expect(() => mount.unmount({})).toThrow(new ConfigError('unmount(): takes no argument'));
        expect(runner.getLaneStatus({ lane: report }).mounted).toBe(true);
        mount.unmount();
        expect(runner.getLaneStatus({ lane: report }).mounted).toBe(false);
    });

    test.each([
        ['runner.close(params, x)', (/** @type {any} */ runner, /** @type {any} */ _sqlane) =>
            runner.close({ deadline: 0 }, {})],
        ['sqlane.close(params, x)', (/** @type {any} */ _runner, /** @type {any} */ sqlane) =>
            sqlane.close({ deadline: 0 }, {})],
    ])('%s: close() never rejects because of its params: a warning, and it closes', async (_, call) => {
        const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
        const sqlane = createSqlane({ adapter: fakeAdapter(), logger });
        const runner = createRunner({ sqlane });

        await runner.start();
        await expect(call(runner, sqlane)).resolves.toBeUndefined();
        expect(logger.warn).toHaveBeenCalledWith({ options: { deadline: 0 } },
            'sqlane: close() takes one object: close({ deadline, mode, exitsBy }): the arguments after it are ignored');
        expect(() => runner.mount([daily])).toThrow(ClosedError);
    });

    const unknownKeys = { deadline: 0, timeout: '1s', bogus: undefined };

    test.each([
        ['runner.close({ timeout, bogus: undefined })', (/** @type {any} */ sqlane) => {
            const runner = createRunner({ sqlane });

            return { start: () => runner.start(), call: () => runner.close(unknownKeys),
                closed: () => runner.mount([daily]) };
        }],
        ['sqlane.close({ timeout, bogus: undefined }) with a runner', (/** @type {any} */ sqlane) => {
            const runner = createRunner({ sqlane });

            return { start: () => runner.start(), call: () => sqlane.close(unknownKeys),
                closed: () => runner.mount([daily]) };
        }],
        ['sqlane.close({ timeout, bogus: undefined }) without a runner', (/** @type {any} */ sqlane) => ({
            start: async () => {}, call: () => sqlane.close(unknownKeys), closed: () => createRunner({ sqlane }) })],
    ])('%s: an unknown key is a warning on each call, and it closes', async (_, setup) => {
        const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
        const { start, call, closed } = setup(createSqlane({ adapter: fakeAdapter(), logger }));

        await start();
        await expect(call()).resolves.toBeUndefined();
        expect(logger.warn.mock.calls).toStrictEqual([
            [{ options: unknownKeys }, 'sqlane: close(): unknown params: timeout, bogus'],
        ]);
        // A second call warns again, and resolves as the first
        await expect(call()).resolves.toBeUndefined();
        expect(logger.warn).toHaveBeenCalledTimes(2);
        expect(closed).toThrow(ClosedError);
    });

    const closeCalls = [
        ['runner.close', (/** @type {any} */ sqlane) => {
            const runner = createRunner({ sqlane });

            return {
                start: () => runner.start(),
                close: (/** @type {any[]} */ ...args) => /** @type {any} */ (runner).close(...args),
            };
        }],
        ['sqlane.close with a runner', (/** @type {any} */ sqlane) => {
            const runner = createRunner({ sqlane });

            return { start: () => runner.start(), close: (/** @type {any[]} */ ...args) => sqlane.close(...args) };
        }],
        ['sqlane.close without a runner', (/** @type {any} */ sqlane) => ({
            start: async () => {}, close: (/** @type {any[]} */ ...args) => sqlane.close(...args) })],
    ];
    const validParams = [
        ['no params', []],
        ['{}', [{}]],
        ['every key', [{ deadline: '1s', mode: 'release', exitsBy: '2s' }]],
        ['known keys set to undefined', [{ deadline: undefined, mode: undefined, exitsBy: undefined }]],
    ];

    test.each(closeCalls.flatMap(([name, setup]) => validParams.map(([label, args]) => [name, label, setup, args])))(
        '%s(%s): no warning', async (_, _label, setup, args) => {
            const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
            const { start, close } = /** @type {any} */ (setup)(createSqlane({ adapter: fakeAdapter(), logger }));

            const params = /** @type {unknown[]} */ (args);

            await start();
            await expect(close(...params)).resolves.toBeUndefined();
            expect(logger.warn).not.toHaveBeenCalled();
        },
    );

    test.each([
        ['a string', '30s'],
        ['null', null],
    ])('close(%s): params that are not an object, a warning; the defaults are used', async (_, params) => {
        const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
        const sqlane = createSqlane({ adapter: fakeAdapter(), logger });
        /** @type {any} */
        const runner = createRunner({ sqlane });

        await runner.start();
        await expect(runner.close(params)).resolves.toBeUndefined();
        expect(logger.warn.mock.calls).toStrictEqual([
            [{ options: params }, 'sqlane: close(): params must be an object: the defaults are used'],
        ]);
    });

    test('sqlane.close(params, x) without a runner: the instance warns', async () => {
        const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
        /** @type {any} */
        const sqlane = createSqlane({ adapter: fakeAdapter(), logger });

        await expect(sqlane.close({}, {})).resolves.toBeUndefined();
        expect(logger.warn).toHaveBeenCalledWith({ options: {} },
            'sqlane: close() takes one object: close({ deadline, mode, exitsBy }): the arguments after it are ignored');
    });
});
