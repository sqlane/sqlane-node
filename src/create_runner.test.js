import { describe, expect, test, vi } from 'vitest';
import { createRunner } from './create_runner.js';
import { createSqlane } from './create_sqlane.js';
import { defineHandler } from './define_handler.js';
import { defineLane } from './define_lane.js';
import { defineSchedule } from './define_schedule.js';
import { defineScheduleFiring } from './define_schedule_firing.js';
import { ClosedError, ConfigError, InvalidOptionsError } from './errors.js';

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
const daily = defineSchedule(report, { key: 'daily', timing: { cron: '0 6 * * *' } });

describe('createRunner', () => {
    test('one runner per sqlane: a second one is a ConfigError', () => {
        const sqlane = createSqlane({ adapter: fakeAdapter() });

        createRunner(sqlane);
        expect(() => createRunner(sqlane)).toThrow(new ConfigError(
            'createRunner(): this sqlane has a runner already: one runner per sqlane',
        ));
    });

    test('a sqlane that createSqlane() of this copy of the package did not make: a ConfigError', () => {
        expect(() => createRunner(/** @type {any} */ ({ enqueue: () => {} }))).toThrow(ConfigError);
        expect(() => createRunner(/** @type {any} */ (null))).toThrow('from this copy of @sqlane/core');
    });

    test.each([
        ['an unknown option', { pollInterval: '1s' }, 'unknown options: pollInterval'],
        ['a localMaxConcurrency of 0', { localMaxConcurrency: 0 }, '"localMaxConcurrency" must be an integer'],
    ])('%s: a ConfigError', (_, options, message) => {
        const sqlane = createSqlane({ adapter: fakeAdapter() });

        expect(() => createRunner(sqlane, /** @type {any} */ (options))).toThrow(ConfigError);
        expect(() => createRunner(sqlane, /** @type {any} */ (options))).toThrow(message);
    });

    test('after sqlane.close(): a ClosedError', async () => {
        const sqlane = createSqlane({ adapter: fakeAdapter() });

        await sqlane.close();
        expect(() => createRunner(sqlane)).toThrow(new ClosedError('createRunner() after sqlane.close()'));
    });

    test('the logger of the sqlane by default; its own when given', async () => {
        const sqlaneLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
        const runnerLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
        // No database: each check of the server fails, and the dispatcher logs it
        const adapter = /** @type {import('./types.js').Adapter<any>} */ ({ dialect: 'mysql' });
        const first = createRunner(createSqlane({ adapter, logger: sqlaneLogger, pollInterval: '100ms' }));
        const second = createRunner(createSqlane({ adapter, logger: sqlaneLogger, pollInterval: '100ms' }), {
            logger: runnerLogger,
        });

        first.mount([defineHandler(report, () => {})]);
        second.mount([defineHandler(report, () => {})]);
        await Promise.all([first.start(), second.start()]);
        await vi.waitFor(() => {
            expect(runnerLogger.error).toHaveBeenCalledWith(
                expect.objectContaining({ operation: 'server_check' }),
                'sqlane: server_check failed',
            );
        });
        expect(sqlaneLogger.error.mock.calls.filter(([details]) => details.operation === 'server_check'))
            .not.toHaveLength(0);
        await Promise.all([first.close({ deadline: 0 }), second.close({ deadline: 0 })]);
    });
});

describe('the rules of a runner', () => {
    test('start() during drain(): a ConfigError', async () => {
        const runner = createRunner(createSqlane({ adapter: fakeAdapter() }));

        runner.mount([defineHandler(report, () => {})]);

        const draining = runner.drain({ timeout: '1s' });

        await expect(runner.start()).rejects.toThrow(new ConfigError(
            'start() during drain(): start the runner after drain()',
        ));
        await draining;
        await runner.start();
        await runner.close({ deadline: 0 });
    });

    test('mount() and unmount() during drain(): a ConfigError; drain() after start(): a ConfigError', async () => {
        const runner = createRunner(createSqlane({ adapter: fakeAdapter() }));
        const mount = runner.mount([defineHandler(report, () => {})]);
        const draining = runner.drain({ timeout: '1s' });

        expect(() => runner.mount([daily])).toThrow(new ConfigError(
            'mount() during drain(): mount and unmount before drain() or after it',
        ));
        expect(() => mount.unmount()).toThrow(ConfigError);
        await draining;
        await runner.start();
        await expect(runner.drain()).rejects.toThrow(new ConfigError(
            'drain() after start(): drain() is for tests, without start()',
        ));
        expect(() => mount.unmount()).not.toThrow();
        await runner.close({ deadline: 0 });
    });

    test('drain() while start() is pending: a ConfigError', async () => {
        const adapter = fakeAdapter();
        const held = Promise.withResolvers();
        const { query } = adapter.queue;

        // The server check of start() waits
        adapter.queue.query = async (sql, params) => {
            await held.promise;

            return query(sql, params);
        };

        const runner = createRunner(createSqlane({ adapter }));
        const starting = runner.start();

        await expect(runner.drain()).rejects.toThrow(new ConfigError(
            'drain() after start(): drain() is for tests, without start()',
        ));
        held.resolve(undefined);
        await starting;
        await runner.close({ deadline: 0 });
    });

    test('after close(), or after sqlane.close(): mount() is a ClosedError; unmount() does nothing', async () => {
        const sqlane = createSqlane({ adapter: fakeAdapter() });
        const runner = createRunner(sqlane);
        const mount = runner.mount([defineHandler(report, () => {})]);

        await runner.close({ deadline: 0 });
        expect(() => runner.mount([daily])).toThrow(new ClosedError('mount() after close()'));
        expect(() => mount.unmount()).not.toThrow();
        await expect(runner.start()).rejects.toThrow(ClosedError);

        const other = createSqlane({ adapter: fakeAdapter() });
        const otherRunner = createRunner(other);

        await other.close({ deadline: 0 });
        expect(() => otherRunner.mount([daily])).toThrow(ClosedError);
    });

    test.each([
        ['a number', 3],
        ['a name with an uppercase letter', 'Report'],
        ['the id of a schedule', 'report:daily'],
    ])('pauseLocally() and resumeLocally() of %s: an InvalidOptionsError', (_, lane) => {
        const runner = createRunner(createSqlane({ adapter: fakeAdapter() }));

        expect(() => runner.pauseLocally(/** @type {any} */ (lane))).toThrow(InvalidOptionsError);
        expect(() => runner.resumeLocally(/** @type {any} */ (lane))).toThrow(
            'resumeLocally(): the lane must be a lane definition or a name matching',
        );
    });
});

describe('the migrations: 0010_pause, 0012_replies, 0013_progress and 0014_schedules_as_data are required', () => {
    test('applied: start() and drain() read the records once per runner', async () => {
        const adapter = fakeAdapter();
        const sent = recordSql(adapter);
        const runner = createRunner(createSqlane({ adapter }));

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
    ])('%s: start() rejects with a ConfigError, and claims nothing; again at the next call', async (
        _,
        migrations,
        message,
    ) => {
        const adapter = fakeAdapter({ migrations });
        const sent = recordSql(adapter);
        const runner = createRunner(createSqlane({ adapter }));

        runner.mount([defineHandler(report, () => {}), daily]);
        await expect(runner.start()).rejects.toThrow(new ConfigError(message));
        await expect(runner.start()).rejects.toThrow(ConfigError);
        expect(sent.filter(sql => /FOR UPDATE|sqlane_schedules|sqlane_jobs/u.test(sql))).toStrictEqual([]);
        await runner.close({ deadline: 0 });
    });

    test.each([
        [['0009_lanes'], '0010_pause'],
        [['0010_pause', '0011_fair_groups'], '0012_replies'],
        [['0010_pause', '0011_fair_groups', '0012_replies'], '0013_progress'],
        [['0010_pause', '0011_fair_groups', '0012_replies', '0013_progress'], '0014_schedules_as_data'],
    ])('drain() on %j rejects with a ConfigError that names %s, before any claim', async (migrations, missing) => {
        const adapter = fakeAdapter({ migrations });
        const sent = recordSql(adapter);
        const runner = createRunner(createSqlane({ adapter }));

        runner.mount([defineHandler(report, () => {})]);
        await expect(runner.drain()).rejects.toThrow(new ConfigError(
            `drain(): the migration ${missing} is not applied: run schema.migrate()`,
        ));
        expect(sent.filter(sql => sql.includes('sqlane_jobs'))).toStrictEqual([]);
    });

    test('the database down at start(): start() resolves; the check before the first turn gives the ConfigError, an '
        + '`error` event, and no claim', async () => {
        const adapter = fakeAdapter({ migrations: ['0009_lanes'] });
        const sent = recordSql(adapter);
        const database = downAtFirst(adapter);

        /** @type {import('./types.js').SqlaneEvent[]} */
        const events = [];
        const runner = createRunner(createSqlane({ adapter, pollInterval: '100ms', onEvent: event => events.push(event) }));

        runner.mount([defineHandler(report, () => {}), daily]);
        await runner.start();
        database.up();
        await vi.waitFor(() => {
            expect(events).toContainEqual(expect.objectContaining({
                type: 'error',
                operation: 'server_check',
                error: new ConfigError('start(): the migration 0010_pause is not applied: run schema.migrate()'),
            }));
        }, { timeout: 3000 });
        expect(sent.filter(sql => /FOR UPDATE|sqlane_schedules|sqlane_jobs/u.test(sql))).toStrictEqual([]);
        await runner.close({ deadline: 0 });
    });

    test('drain() after close() or with a bad timeout: its error, before the read of the migrations', async () => {
        const adapter = fakeAdapter();
        const sent = recordSql(adapter);
        const runner = createRunner(createSqlane({ adapter }));

        await expect(runner.drain({ timeout: /** @type {any} */ ('soon') })).rejects.toThrow(new InvalidOptionsError(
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
        const runner = createRunner(sqlane);
        const mount = runner.mount([defineHandler(report, () => {})]);
        const draining = runner.drain({ timeout: '1s' });

        expect(() => runner.mount([daily])).toThrow(new ConfigError(
            'mount() during drain(): mount and unmount before drain() or after it',
        ));
        expect(() => mount.unmount()).toThrow(ConfigError);
        await expect(runner.start()).rejects.toThrow(new ConfigError(
            'start() during drain(): start the runner after drain()',
        ));
        await expect(runner.drain()).rejects.toThrow(new ConfigError(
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

        createRunner(sqlane);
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

describe('getStatus', () => {
    const IDLE_STATUS = { mounted: false, pausedLocally: false, running: 0, fairGroups: false,
        firesDatabaseSchedules: false };
    const PAUSED_STATUS = { mounted: true, pausedLocally: true, running: 0, fairGroups: false,
        firesDatabaseSchedules: true };

    test('a lane: mounted, paused here, its running jobs; a typo: not mounted', () => {
        const runner = createRunner(createSqlane({ adapter: fakeAdapter() }));

        expect(runner.getStatus(report)).toStrictEqual(IDLE_STATUS);

        const mount = runner.mount([defineHandler(report, () => {})]);

        runner.pauseLocally('report');
        expect(runner.getStatus(report)).toStrictEqual(PAUSED_STATUS);
        expect(runner.getStatus('report')).toStrictEqual(PAUSED_STATUS);
        expect(runner.getStatus('unknown_lane')).toStrictEqual(IDLE_STATUS);
        mount.unmount();
        runner.resumeLocally(report);
        expect(runner.getStatus(report)).toStrictEqual(IDLE_STATUS);
    });

    test('a schedule: by its definition; a string names a lane', () => {
        const runner = createRunner(createSqlane({ adapter: fakeAdapter() }));
        const mount = runner.mount([daily]);

        expect(runner.getStatus(daily)).toStrictEqual({ mounted: true });
        expect(runner.getStatus(defineSchedule(report, { key: 'nightly', timing: { cron: '0 6 * * *' } })))
            .toStrictEqual({ mounted: false });
        expect(runner.getStatus('report:daily')).toStrictEqual(IDLE_STATUS);
        // A schedule mounts without the handler of its lane
        expect(runner.getStatus(report).mounted).toBe(false);
        mount.unmount();
        expect(runner.getStatus(daily)).toStrictEqual({ mounted: false });
    });

    test('firesDatabaseSchedules: a handler of the lane or defineScheduleFiring(lane); a schedule alone does not', () => {
        const runner = createRunner(createSqlane({ adapter: fakeAdapter() }));
        const scheduleOnly = runner.mount([daily]);

        expect(runner.getStatus(report).firesDatabaseSchedules).toBe(false);
        scheduleOnly.unmount();

        const firing = runner.mount([defineScheduleFiring(report)]);

        expect(runner.getStatus(report)).toStrictEqual({ ...IDLE_STATUS, firesDatabaseSchedules: true });
        firing.unmount();
        expect(runner.getStatus(report).firesDatabaseSchedules).toBe(false);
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
        const runner = createRunner(sqlane);

        await runner.start();
        await runner.close({ deadline: 0 });
        expect(unsubscribed()).toBe(1);
        await sqlane.enqueue({}, report, {}, { dedupeKey: 'k' });
        expect(published).toStrictEqual(['report']);
        await sqlane.close();
        expect(unsubscribed()).toBe(1);
    });

    test('sqlane.close(): closes the runner, then the hint', async () => {
        const { hint, unsubscribed } = recordedHint();
        const sqlane = createSqlane({ adapter: fakeAdapter(), hint });
        const runner = createRunner(sqlane);

        await runner.start();
        await sqlane.close({ deadline: 0 });
        expect(unsubscribed()).toBe(1);
        expect(() => runner.mount([daily])).toThrow(ClosedError);
    });
});
