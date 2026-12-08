// The database-defined schedules: the writes of sqlane.schedules (create, upsert, update and their …Many) and their
// fire by the runners that mount their lane. The scenarios are in schedule_scenarios.test.js.
import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, inject, test, vi } from 'vitest';
import {
    createSqlane,
    defineLane,
    defineDatabaseScheduleFiring,
    InvalidParamsError,
    InvalidScheduleError,
    ScheduleAlreadyExistsError,
    ScheduleDefinedInCodeError,
    ScheduleNotFoundError,
} from '../../src/index.js';
import { pgAdapter } from '../../src/adapters/pg.js';
import { createScheduleFiring } from '../../src/schedule_firing.js';
import { createStore } from '../../src/store/store.js';
import { skipReadCap } from '../../src/store/schedule_sql.js';
import { recordingAdapter, rowsReadBy } from './helpers/statements.js';
import { createTestAdapter } from './helpers/test_adapter.js';
import { connectTestDatabase } from '../support/test_database.js';
import { handle, runnerOf, testLane } from '../support/runners.js';

/** @typedef {import('../../src/types.js').Sqlane<any>} Sqlane */
/** @typedef {import('../../src/types.js').SqlaneEvent} SqlaneEvent */

const dialect = inject('databaseDialect');
const isPostgres = dialect === 'postgres';
const report = testLane('report');
const AN_HOUR = isPostgres ? `interval '1 hour'` : 'INTERVAL 1 HOUR';

/** @type {import('../support/test_database.js').TestDatabaseConnection} */
let database;
/** @type {import('./helpers/test_adapter.js').TestAdapter} */
let testAdapter;
let prefixCount = 0;
/** @type {Sqlane[]} */
let instances = [];

beforeAll(async () => {
    database = await connectTestDatabase();
    testAdapter = createTestAdapter();
});

afterEach(async () => {
    await Promise.all(instances.map(sqlane => sqlane.close({ deadline: 0, mode: 'abandon' })));
    instances = [];
});

afterAll(async () => {
    await testAdapter?.close();
    await database?.close();
});

/** @returns {string} */
function nextPrefix() {
    prefixCount++;

    return `${database.tablePrefix}${prefixCount}_`;
}

/**
 * @param {string} p
 * @param {Record<string, unknown>} [options]
 * @returns {{ sqlane: Sqlane, events: SqlaneEvent[] }}
 */
function instanceOn(p, options = {}) {
    /** @type {SqlaneEvent[]} */
    const events = [];
    const sqlane = createSqlane(/** @type {any} */ ({
        adapter: testAdapter.adapter,
        tablePrefix: p,
        pollInterval: '100ms',
        onEvent: (/** @type {SqlaneEvent} */ event) => events.push(event),
        ...options,
    }));

    instances.push(sqlane);

    return { sqlane, events };
}

/**
 * @param {Record<string, unknown>} [options]
 * @returns {Promise<{ sqlane: Sqlane, p: string, events: SqlaneEvent[] }>}
 */
async function freshSqlane(options = {}) {
    const p = nextPrefix();
    const { sqlane, events } = instanceOn(p, options);

    await sqlane.schema.migrate();

    return { sqlane, p, events };
}

/**
 * @param {string} sql With `?` placeholders: `$n` on PostgreSQL.
 * @param {unknown[]} [params]
 * @returns {Promise<Record<string, unknown>[]>}
 */
function query(sql, params = []) {
    let index = 0;

    return database.query(isPostgres ? sql.replaceAll('?', () => `$${++index}`) : sql, params);
}

/**
 * @param {string} column
 * @returns {string}
 */
function epochMs(column) {
    return isPostgres
        ? `floor(EXTRACT(EPOCH FROM ${column}) * 1000)::bigint`
        : `TIMESTAMPDIFF(MICROSECOND, '1970-01-01', ${column}) DIV 1000`;
}

/**
 * The rows of the schedules, as stored: the columns that the writes must keep or change.
 * @param {string} p
 * @returns {Promise<Record<string, unknown>[]>}
 */
async function rowsOf(p) {
    const rows = await query(`
        SELECT s.key, s.defined_in, ${epochMs('s.updated_at')} AS updated_ms, ${epochMs('s.created_at')} AS created_ms,
               ${epochMs('s.next_scheduled_at')} AS next_ms, ${epochMs('s.last_slot_at')} AS last_slot_ms,
               s.last_job_id, ${epochMs('s.paused_at')} AS paused_ms
          FROM ${p}schedules s ORDER BY s.id`);

    return rows.map(row => Object.fromEntries(Object.entries(row).map(([name, value]) => [
        name,
        typeof value === 'string' && /^-?[0-9]+$/.test(value) ? Number(value) : value,
    ])));
}

/**
 * @param {string} key
 * @param {Record<string, unknown>} [fields]
 * @returns {import('../../src/types.js').ScheduleOptions<any>}
 */
function item(key, fields = {}) {
    return /** @type {any} */ ({ lane: report, key, timing: { every: '1h' }, payload: { key }, ...fields });
}

/**
 * Runs func in a transaction of a connection of the pool, with a row of the app first; after func, one more
 * statement, then the commit: the transaction is still usable.
 * @param {string} p
 * @param {(connection: any) => Promise<unknown>} func
 * @returns {Promise<unknown>} What func threw; null: nothing.
 */
async function inAppTransaction(p, func) {
    const connection = await testAdapter.connect();
    let thrown = null;

    try {
        await connection.begin();
        await connection.execute(`INSERT INTO ${p}app_rows (id) VALUES (1)`);

        try {
            await func(connection.raw);
        } catch (error) {
            thrown = error;
        }

        await connection.execute(`INSERT INTO ${p}app_rows (id) VALUES (2)`);
        await connection.commit();
    } finally {
        connection.release();
    }

    return thrown;
}

/**
 * @returns {import('../../src/types.js').Hint} A hint between the instances of this process.
 */
function memoryHint() {
    const bus = new EventEmitter();

    return {
        publish: async (channel, message) => {
            bus.emit(channel, message);
        },
        subscribe: async (channel, onMessage) => {
            bus.on(channel, onMessage);

            return async () => {
                bus.off(channel, onMessage);
            };
        },
    };
}

/**
 * @param {() => Promise<boolean> | boolean} condition
 * @param {number} [timeoutMs]
 */
async function waitFor(condition, timeoutMs = 5000) {
    await vi.waitFor(async () => {
        await expect(Promise.resolve(condition())).resolves.toBe(true);
    }, { timeout: timeoutMs, interval: 20 });
}

/**
 * @param {Promise<unknown>} promise
 * @returns {Promise<unknown>} What it threw; null: nothing.
 */
async function thrownBy(promise) {
    try {
        await promise;

        return null;
    } catch (error) {
        return error;
    }
}

/**
 * Runs func in a REPEATABLE READ transaction whose snapshot comes first, as an app's read does. MariaDB 11.6+
 * (innodb_snapshot_isolation) refuses a write of a row changed since the snapshot (1020, "Record has changed since
 * last read"), as PostgreSQL does: the app retries its transaction.
 * @template T
 * @param {string} p
 * @param {(connection: any) => Promise<T>} func
 * @param {unknown[]} failures Each error, retried or thrown.
 * @returns {Promise<T>}
 */
async function inRepeatableRead(p, func, failures) {
    const connection = await testAdapter.connect();

    try {
        await connection.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        await connection.begin();
        await connection.raw.query(`SELECT count(*) FROM ${p}schedules`);

        const value = await func(connection.raw);

        await sleep(50);
        await connection.commit();

        return value;
    } catch (error) {
        failures.push(error);
        await connection.rollback();

        if (/** @type {any} */ (error).errno !== 1020) {
            throw error;
        }
    } finally {
        connection.release();
    }

    return inRepeatableRead(p, func, failures);
}

/**
 * @param {Sqlane} sqlane
 * @param {any} connection
 * @returns {Promise<string>} The outcome of a create of the key `form`, `refused` when it exists.
 */
async function submitForm(sqlane, connection) {
    try {
        return (await sqlane.schedules.create({ connection, schedule: item('form') })).outcome;
    } catch (error) {
        if (error instanceof ScheduleAlreadyExistsError) {
            return 'refused';
        }

        throw error;
    }
}

/**
 * @returns {Record<string, unknown>} The options of the instances of a wake test: NOTIFY on PostgreSQL, else a hint
 *     between them.
 */
function wakeOptions() {
    return isPostgres
        ? { adapter: pgAdapter(testAdapter.pool, { dialect: 'postgres', notify: true }) }
        : { hint: memoryHint() };
}

/**
 * @param {SqlaneEvent[]} events
 * @returns {string[]} The keys of the schedule_fired events.
 */
const firedKeys = events => events.flatMap(event => (event.type === 'schedule_fired' ? [event.scheduleKey] : []));

/**
 * @param {SqlaneEvent[]} events
 * @returns {string[]} The operations of the error events.
 */
const errorOperations = events => events.flatMap(event => (event.type === 'error' ? [event.operation] : []));

/**
 * @param {SqlaneEvent[]} events
 * @returns {string[]} `key scheduledAt` of the schedule_fired events.
 */
const firedTimes = events => events.flatMap(event => (event.type === 'schedule_fired'
    ? [`${event.scheduleKey} ${event.scheduledAt.toISOString()}`]
    : []));

/**
 * @param {string} p
 * @returns {Promise<string[]>}
 */
async function jobIds(p) {
    return (await query(`SELECT id FROM ${p}jobs ORDER BY id`)).map(row => String(row.id));
}

describe('create and createMany', () => {
    test('created: the next time after the write; get reads it back, defined in the database', async () => {
        const { sqlane } = await freshSqlane();
        const before = Date.now();
        const result = await sqlane.schedules.create({ connection: testAdapter.pool, schedule: item('a') });

        expect(result).toMatchObject({ lane: 'report', key: 'a', outcome: 'created', changedFields: [],
            invalidFields: [] });
        expect(/** @type {Date} */ (result.nextScheduledAt).getTime())
            .toBeGreaterThanOrEqual(before + 3_600_000 - 1000);
        await expect(sqlane.schedules.get({ schedule: { lane: 'report', key: 'a' } })).resolves.toMatchObject({
            definedIn: 'database',
            timing: { cron: null, timeZone: null, every: 3_600_000 },
            nextScheduledAt: result.nextScheduledAt,
            payload: { key: 'a' },
        });
        await expect(sqlane.schedules.list({ filter: { definedIn: 'database' } })).resolves.toMatchObject({
            schedules: [{ key: 'a' }],
        });
    });

    test('a key that exists, of either kind: ScheduleAlreadyExistsError, nothing written; or kept_existing', async () => {
        const { sqlane, p } = await freshSqlane();

        await sqlane.schedules.create({ connection: testAdapter.pool, schedule: item('a') });
        await insertCodeRow(p, 'report', 'code');

        const error = await sqlane.schedules.createMany({
            connection: testAdapter.pool,
            schedules: [item('a'), item('b'), item('code')],
        }).catch(error_ => error_);

        expect(error).toBeInstanceOf(ScheduleAlreadyExistsError);
        expect(error).toMatchObject({ code: 'SCHEDULE_ALREADY_EXISTS', schedules: [
            { lane: 'report', key: 'a', definedIn: 'database' },
            { lane: 'report', key: 'code', definedIn: 'code' },
        ] });
        expect((await rowsOf(p)).map(row => row.key)).toStrictEqual(['a', 'code']);

        const results = await sqlane.schedules.createMany({
            connection: testAdapter.pool,
            schedules: [item('a', { payload: 'new' }), item('b'), item('code')],
            ifExists: 'keep',
        });

        expect(results.map(({ key, outcome }) => `${key} ${outcome}`))
            .toStrictEqual(['a kept_existing', 'b created', 'code kept_existing']);
        await expect(sqlane.schedules.get({ schedule: { lane: 'report', key: 'a' } }))
            .resolves.toMatchObject({ payload: { key: 'a' } });
    });

    test('ifInvalid: throw writes nothing; report writes the valid items, in order', async () => {
        const { sqlane, p } = await freshSqlane();
        const items = [item('a'), item('b', { timing: { cron: '0 8 * * *', timeZone: 'Europe/Berln' } }), item('c')];

        await expect(sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: items }))
            .rejects.toMatchObject({ name: 'InvalidScheduleError', invalidFields: [
                { itemIndex: 1, key: 'b', field: 'timing.timeZone' },
            ] });
        await expect(rowsOf(p)).resolves.toStrictEqual([]);

        const results = await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: items,
            ifInvalid: 'report' });

        expect(results.map(({ key, outcome, invalidFields }) => [key, outcome, invalidFields.length]))
            .toStrictEqual([['a', 'created', 0], ['b', 'invalid', 1], ['c', 'created', 0]]);
        expect(results[1].nextScheduledAt).toBeNull();
    });

    test('the shape of a call: InvalidParamsError before any statement', async () => {
        const { sqlane } = await freshSqlane();
        const many = Array.from({ length: 1001 }, (_, index) => item(`k${index}`));

        await expect(sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: many }))
            .rejects.toThrow('schedules.createMany: "schedules" takes 1 to 1000 schedules, got 1001: write them in chunks of 1000');
        await expect(sqlane.schedules.create(/** @type {any} */ ({ schedule: item('a') })))
            .rejects.toThrow(InvalidParamsError);
        await expect(sqlane.schedules.create(/** @type {any} */ ({ connection: undefined, schedule: item('a') })))
            .rejects.toThrow('"connection" is required');
        await expect(sqlane.schedules.create(/** @type {any} */ ({ connection: testAdapter.pool, schedule: item('a'),
            ifExists: 'replace' }))).rejects.toThrow('"ifExists" must be \'throw\' or \'keep\'');
    });
});

describe('upsert and upsertMany', () => {
    test('created, updated with the changed fields, unchanged (nothing written); history and pauses kept', async () => {
        const { sqlane, p } = await freshSqlane();

        await expect(sqlane.schedules.upsert({ connection: testAdapter.pool, schedule: item('a') }))
            .resolves.toMatchObject({ outcome: 'created' });
        await query(`UPDATE ${p}schedules SET last_job_id = 'j1', last_slot_at = created_at`);

        const [before] = await rowsOf(p);

        await sleep(5);
        await expect(sqlane.schedules.upsert({ connection: testAdapter.pool, schedule: item('a') }))
            .resolves.toMatchObject({ outcome: 'unchanged', changedFields: [],
                nextScheduledAt: new Date(Number(before.next_ms)) });
        await expect(rowsOf(p)).resolves.toStrictEqual([before]);

        const changed = await sqlane.schedules.upsert({ connection: testAdapter.pool, schedule: item('a', {
            payload: { key: 'a', more: 1 },
            catchUp: 'none',
            overlap: 'prevent',
            jitter: '10m',
            labels: { team: 'x' },
        }) });

        expect(changed).toMatchObject({ outcome: 'updated',
            changedFields: ['payload', 'labels', 'catchUp', 'overlap', 'jitter'],
            nextScheduledAt: new Date(Number(before.next_ms)) });

        const [after] = await rowsOf(p);

        expect(after).toMatchObject({ created_ms: before.created_ms, last_slot_ms: before.last_slot_ms,
            last_job_id: 'j1', next_ms: before.next_ms, paused_ms: null });
        expect(Number(after.updated_ms)).toBeGreaterThan(Number(before.updated_ms));
    });

    test('a changed every counts again from the write; an omitted field keeps its value (N1)', async () => {
        const { sqlane } = await freshSqlane();

        await sqlane.schedules.upsert({ connection: testAdapter.pool, schedule: item('a', { catchUp: 'none' }) });

        const result = await sqlane.schedules.upsert({ connection: testAdapter.pool,
            schedule: item('a', { timing: { every: '2h' } }) });
        const record = await sqlane.schedules.get({ schedule: { lane: 'report', key: 'a' } });

        expect(result.changedFields).toStrictEqual(['timing']);
        expect(record).toMatchObject({ catchUp: 'none', timing: { every: 7_200_000 } });
        expect(/** @type {Date} */ (result.nextScheduledAt).getTime() - /** @type {any} */ (record).timing.everyFrom
            .getTime())
            .toBe(7_200_000);
    });

    test('a code-defined key: ScheduleDefinedInCodeError in upsert, defined_in_code in upsertMany', async () => {
        const { sqlane, p } = await freshSqlane();

        await insertCodeRow(p, 'report', 'code');
        await expect(sqlane.schedules.upsert({ connection: testAdapter.pool, schedule: item('code') }))
            .rejects.toMatchObject({ name: 'ScheduleDefinedInCodeError', code: 'SCHEDULE_DEFINED_IN_CODE',
                schedules: [{ lane: 'report', key: 'code' }] });

        const results = await sqlane.schedules.upsertMany({ connection: testAdapter.pool,
            schedules: [item('code'), item('new')] });

        expect(results.map(({ key, outcome, nextScheduledAt }) => [key, outcome, nextScheduledAt === null]))
            .toStrictEqual([['code', 'defined_in_code', true], ['new', 'created', false]]);
        expect((await rowsOf(p)).map(row => [row.key, row.defined_in]))
            .toStrictEqual([['code', 'code'], ['new', 'database']]);
    });
});

describe('update and updateMany', () => {
    test('by the lane name; not_found throws or is reported; a code-defined key', async () => {
        const { sqlane, p } = await freshSqlane();

        await sqlane.schedules.create({ connection: testAdapter.pool, schedule: item('a') });
        await insertCodeRow(p, 'report', 'code');
        await expect(sqlane.schedules.update({ connection: testAdapter.pool,
            schedule: { lane: 'report', key: 'a', payload: [1] } })).resolves.toMatchObject({ outcome: 'updated',
            changedFields: ['payload'] });
        await expect(sqlane.schedules.update({ connection: testAdapter.pool, schedule: { lane: 'report', key: 'x' } }))
            .rejects.toMatchObject({ name: 'ScheduleNotFoundError', code: 'SCHEDULE_NOT_FOUND',
                schedules: [{ lane: 'report', key: 'x' }] });
        await expect(sqlane.schedules.update({ connection: testAdapter.pool, schedule: { lane: 'report', key: 'x' },
            ifNotFound: 'report' })).resolves.toMatchObject({ outcome: 'not_found', nextScheduledAt: null });
        await expect(sqlane.schedules.update({ connection: testAdapter.pool,
            schedule: { lane: 'report', key: 'code', catchUp: 'none' } })).rejects.toThrow(ScheduleDefinedInCodeError);

        const results = await sqlane.schedules.updateMany({
            connection: testAdapter.pool,
            schedules: [
                { lane: report, key: 'a', payload: [1] },
                { lane: report, key: 'code', payload: 1 },
                { lane: report, key: 'x' },
                { lane: report, key: 'bad', timing: { every: 'never' } },
            ],
            ifNotFound: 'report',
            ifInvalid: 'report',
        });

        expect(results.map(({ outcome }) => outcome))
            .toStrictEqual(['unchanged', 'defined_in_code', 'not_found', 'invalid']);
    });
});

describe('a refused call writes nothing and leaves the caller\'s transaction usable', () => {
    test.each([
        ['InvalidScheduleError', InvalidScheduleError, (/** @type {Sqlane} */ sqlane, /** @type {any} */ connection) =>
            sqlane.schedules.create({ connection, schedule: item('n', { timing: { cron: 'x' } }) })],
        ['ScheduleAlreadyExistsError', ScheduleAlreadyExistsError, (/** @type {Sqlane} */ sqlane,
            /** @type {any} */ connection) => sqlane.schedules.createMany({ connection,
            schedules: [item('n'), item('a')] })],
        ['ScheduleNotFoundError', ScheduleNotFoundError, (/** @type {Sqlane} */ sqlane, /** @type {any} */ connection) =>
            sqlane.schedules.updateMany({ connection, schedules: [{ lane: report, key: 'a', payload: 'changed' },
                { lane: report, key: 'n' }] })],
        ['ScheduleDefinedInCodeError', ScheduleDefinedInCodeError, (/** @type {Sqlane} */ sqlane,
            /** @type {any} */ connection) => sqlane.schedules.update({ connection,
            schedule: { lane: report, key: 'code', payload: 1 } })],
        ['InvalidScheduleError of a stored field', InvalidScheduleError, (/** @type {Sqlane} */ sqlane,
            /** @type {any} */ connection) => sqlane.schedules.update({ connection,
            schedule: { lane: report, key: 'a', timing: { every: '1m' } } })],
        ['InvalidParamsError', InvalidParamsError, (/** @type {Sqlane} */ sqlane, /** @type {any} */ connection) =>
            sqlane.schedules.createMany({ connection, schedules: [item('n'), item('n')] })],
    ])('%s', async (_name, ErrorClass, call) => {
        const { sqlane, p } = await freshSqlane();

        await query(`CREATE TABLE ${p}app_rows (id int PRIMARY KEY)`);
        await sqlane.schedules.create({ connection: testAdapter.pool, schedule: item('a', { jitter: '30m' }) });
        await insertCodeRow(p, 'report', 'code');

        const rows = await rowsOf(p);
        const thrown = await inAppTransaction(p, connection => call(sqlane, connection));

        expect(thrown).toBeInstanceOf(ErrorClass);
        await expect(rowsOf(p)).resolves.toStrictEqual(rows);
        await expect(query(`SELECT id FROM ${p}app_rows ORDER BY id`)).resolves.toStrictEqual([{ id: 1 }, { id: 2 }]);
    });

    test('in the caller\'s transaction, its rollback drops the write; its commit keeps it', async () => {
        const { sqlane, p } = await freshSqlane();

        await query(`CREATE TABLE ${p}app_rows (id int PRIMARY KEY)`);

        const connection = await testAdapter.connect();

        try {
            await connection.begin();
            await sqlane.schedules.create({ connection: connection.raw, schedule: item('a') });
            await connection.rollback();
            await expect(rowsOf(p)).resolves.toStrictEqual([]);
            await connection.begin();
            await sqlane.schedules.create({ connection: connection.raw, schedule: item('a') });
            await connection.commit();
        } finally {
            connection.release();
        }

        expect((await rowsOf(p)).map(row => row.key)).toStrictEqual(['a']);
    });
});

describe('concurrent writes', () => {
    test('two creates of one key: the second waits, then throws; if the first rolls back, the second creates',
        async () => {
            const { sqlane } = await freshSqlane();
            const first = await testAdapter.connect();

            try {
                await first.begin();
                await sqlane.schedules.create({ connection: first.raw, schedule: item('a') });

                const second = thrownBy(sqlane.schedules.create({ connection: testAdapter.pool, schedule: item('a') }));

                await sleep(200);
                await first.commit();
                await expect(second).resolves.toBeInstanceOf(ScheduleAlreadyExistsError);

                await first.begin();
                await sqlane.schedules.create({ connection: first.raw, schedule: item('b') });

                const third = sqlane.schedules.create({ connection: testAdapter.pool, schedule: item('b') });

                await sleep(200);
                await first.rollback();
                await expect(third).resolves.toMatchObject({ outcome: 'created' });
            } finally {
                first.release();
            }
        });

    test.runIf(!isPostgres)('REPEATABLE READ callers: a double submit and two upsertMany of common keys, no deadlock',
        async () => {
            const { sqlane, p } = await freshSqlane();
            const keys = Array.from({ length: 50 }, (_, index) => `k${String(index).padStart(2, '0')}`);
            /** @type {unknown[]} */
            const failures = [];
            /**
             * @param {(connection: any) => Promise<unknown>} func
             * @returns {Promise<unknown>}
             */
            const inRr = func => inRepeatableRead(p, func, failures);

            await Promise.all([
                inRr(connection => sqlane.schedules.upsertMany({ connection,
                    schedules: keys.map(key => item(key, { payload: 'first' })) })),
                inRr(connection => sqlane.schedules.upsertMany({ connection,
                    schedules: keys.toReversed().map(key => item(key, { payload: 'second' })) })),
                inRr(connection => sqlane.schedules.upsertMany({ connection,
                    schedules: keys.slice(10, 30).map(key => item(key, { payload: 'third' })) })),
            ]);
            expect((await rowsOf(p)).map(row => row.key)).toStrictEqual(keys);

            // A double submit of a create: one created, one refused
            const created = await Promise.all([1, 2].map(() => inRr(connection => submitForm(sqlane, connection))));

            expect(created.toSorted()).toStrictEqual(['created', 'refused']);
            // Never a deadlock: at most the refusals of a snapshot (MariaDB 11.6+)
            expect(failures.filter(error => /** @type {any} */ (error).errno !== 1020)).toStrictEqual([]);
        });
});

describe('the fire of database-defined schedules', () => {
    test('a runner that mounts a handler of the lane fires them; firesDatabaseSchedules', async () => {
        const { sqlane, p, events } = await freshSqlane();
        const runner = runnerOf(sqlane);
        /** @type {unknown[]} */
        const payloads = [];

        runner.mount([handle(report, async (/** @type {any} */ job) => {
            payloads.push(job.payload);
        })]);
        expect(runner.getLaneStatus({ lane: report }).firesDatabaseSchedules).toBe(true);
        await runner.start();
        await sqlane.schedules.create({ connection: testAdapter.pool, schedule: item('a', { timing: { every: '1s' } }) });
        await waitFor(() => payloads.length >= 1);
        expect(payloads[0]).toStrictEqual({ key: 'a' });
        expect(events.find(event => event.type === 'schedule_fired')).toMatchObject({ lane: 'report',
            scheduleKey: 'a', late: false });

        const [row] = await rowsOf(p);

        expect(String(row.last_job_id)).toMatch(/^report:schedule:a:/);
        await expect(sqlane.schedules.get({ schedule: { lane: 'report', key: 'a' } })).resolves.toMatchObject({
            lastJob: { id: row.last_job_id },
        });
    });

    test('defineDatabaseScheduleFiring alone fires them, its jobs left to the runners of the lane; another lane does not',
        async () => {
            const { sqlane, p } = await freshSqlane();
            const other = defineLane({ name: 'other' });
            const runner = runnerOf(sqlane);

            runner.mount([handle(other, async () => {})]);
            await runner.start();
            await sqlane.schedules.create({ connection: testAdapter.pool,
                schedule: item('a', { timing: { every: '1s' } }) });
            await sleep(1500);
            await expect(jobIds(p)).resolves.toStrictEqual([]);
            expect(runner.getLaneStatus({ lane: report }).firesDatabaseSchedules).toBe(false);

            const firing = runner.mount([defineDatabaseScheduleFiring({ lane: report })]);

            expect(runner.getLaneStatus({ lane: report }))
                .toMatchObject({ mounted: false, firesDatabaseSchedules: true });
            await waitFor(async () => (await jobIds(p)).length >= 1);
            firing.unmount();
            await expect(query(`SELECT status FROM ${p}jobs`)).resolves.toMatchObject([{ status: 'pending' }]);
        });

    test('a write wakes the runners of another process: by NOTIFY on PostgreSQL, else by the hint', async () => {
        const p = nextPrefix();
        const options = wakeOptions();
        // A poll far away: only the wake makes the read
        const { sqlane: runnerSide } = instanceOn(p, { ...options, pollInterval: '1m' });
        const { sqlane: writer } = instanceOn(p, options);

        await runnerSide.schema.migrate();

        const runner = runnerOf(runnerSide);
        /** @type {number[]} */
        const ran = [];

        runner.mount([handle(report, async () => {
            ran.push(Date.now());
        })]);
        await runner.start();
        await sleep(200);

        const before = Date.now();

        await writer.schedules.create({ connection: testAdapter.pool, schedule: item('a', { timing: { every: '1s' } }) });
        await waitFor(() => ran.length >= 1, 4000);
        expect(ran[0] - before).toBeLessThan(3000);
    });

    test('two releases with different definitions of the lane fire each time once', async () => {
        const p = nextPrefix();
        const older = defineLane({ name: 'report', maxAttempts: 2 });
        const newer = defineLane({ name: 'report', maxAttempts: 5, timeout: '1m' });
        const first = instanceOn(p);
        const second = instanceOn(p);

        await first.sqlane.schema.migrate();
        runnerOf(first.sqlane).mount([handle(older, async () => {})]);
        runnerOf(second.sqlane).mount([handle(newer, async () => {})]);
        await Promise.all([runnerOf(first.sqlane).start(), runnerOf(second.sqlane).start()]);
        await first.sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: [
            item('a', { lane: older, timing: { every: '1s' } }),
            item('b', { lane: older, timing: { every: '1s' } }),
        ] });
        await sleep(3500);

        const fired = firedTimes([...first.events, ...second.events]);

        expect(fired.length).toBeGreaterThanOrEqual(4);
        expect(new Set(fired).size).toBe(fired.length);
        expect((await jobIds(p))).toHaveLength(fired.length);
    });

    test('a job that cannot be built: schedule_job_not_added, no error; the row waits, the others fire', async () => {
        const { sqlane, events } = await freshSqlane();
        const strict = defineLane({ name: 'report', fairGroup: (/** @type {any} */ { payload }) => payload.group });
        const runner = runnerOf(sqlane);

        // Written with the name only: the lane of the runner refuses its payload
        await sqlane.schedules.createMany({ connection: testAdapter.pool, schedules: [
            item('bad', { timing: { every: '1s' }, payload: { group: 5 } }),
            item('good', { timing: { every: '1s' }, payload: { group: 'g' } }),
        ] });
        runner.mount([handle(strict, async () => {})]);
        await runner.start();
        await waitFor(() => firedKeys(events).length > 0);
        await waitFor(() => events.some(({ type }) => type === 'schedule_job_not_added'));
        expect(new Set(firedKeys(events))).toStrictEqual(new Set(['good']));
        expect(errorOperations(events)).toStrictEqual([]);
        expect(events.find(({ type }) => type === 'schedule_job_not_added')).toMatchObject({
            lane: 'report', scheduleKey: 'bad', failedTriesInARow: 1, error: { name: 'InvalidParamsError' },
        });
    });

    test('rows of a timing that this version cannot read: left out of its locks; the rows after them fire', async () => {
        const { sqlane, p, events } = await freshSqlane();
        const runner = runnerOf(sqlane);
        const unreadable = Array.from({ length: 150 }, (_, index) => `report:k${index}`);

        // 300 rows due an hour ago, created before; the first 150, of a later timing form (no column this version
        // reads), due earlier: more than a batch of the fire
        await insertDatabaseRows(p, 'report', 300, 300);
        await query(`UPDATE ${p}schedules SET created_at = created_at - ${AN_HOUR} - ${AN_HOUR}`);
        await query(`UPDATE ${p}schedules SET timing_every_ms = NULL, every_from = NULL,
            fire_at = fire_at - ${AN_HOUR}
            WHERE id IN (${unreadable.map(() => '?').join(', ')})`, unreadable);

        const before = await query(`SELECT ${epochMs('fire_at')} AS fire_ms FROM ${p}schedules
            WHERE id IN (${unreadable.map(() => '?').join(', ')}) ORDER BY id`, unreadable);

        runner.mount([defineDatabaseScheduleFiring({ lane: report })]);
        await runner.start();
        await waitFor(() => firedKeys(events).length === 150, 15_000);
        expect(firedKeys(events).filter(key => Number(key.slice(1)) < 150)).toStrictEqual([]);
        await expect(query(`SELECT ${epochMs('fire_at')} AS fire_ms FROM ${p}schedules
            WHERE id IN (${unreadable.map(() => '?').join(', ')}) ORDER BY id`, unreadable)).resolves
            .toStrictEqual(before);
        expect(errorOperations(events)).toStrictEqual([]);
    }, 20_000);
});

const ANALYZE = isPostgres ? 'ANALYZE' : 'ANALYZE TABLE';

/**
 * @param {{ sql: string }} statement
 * @returns {boolean} The lock of the due rows of a lane.
 */
const isLockDue = ({ sql }) => /SKIP LOCKED/.test(sql) && /fire_at <=/.test(sql);

/**
 * @param {{ sql: string }} statement
 * @returns {boolean} A read of the soonest fire_at of the lanes (PostgreSQL's skip: the first entry of each lane).
 */
const isLanesRead = ({ sql }) => sql.includes('fire_at IS NOT NULL') || sql.includes('WITH RECURSIVE d(lane, fire_at)');

/**
 * @param {{ sql: string, params: unknown[] }} statement
 * @returns {boolean} The read of every lane with rows, without a list (readAllDatabaseLanes).
 */
const isSkipRead = statement => isLanesRead(statement) && !statement.params.length;

/**
 * @param {{ sql: string, params: unknown[] }} statement
 * @returns {boolean} The read of the lanes listed (readDatabaseLanes).
 */
const isListRead = statement => isLanesRead(statement) && statement.params.length > 0;

/**
 * @param {string} prefix
 * @param {number} count
 * @returns {string[]} Lane names that sort in their order.
 */
const laneNames = (prefix, count) => Array.from({ length: count }, (_, index) => `${prefix}${String(index)
    .padStart(5, '0')}`);

/**
 * @param {{ sql: string, params: unknown[] }[]} statements
 * @returns {boolean[]} Whether each statement text that read the lanes, in order, is the skip (else the list).
 */
const lanesReadsOf = statements => [...new Map(statements.filter(isLanesRead)
    .map(statement => [statement.sql, statement])).values()].map(isSkipRead);

/** The reads of 1000 lanes that all have rows: over the cap of PostgreSQL (H/4), the skip then the list; under that of
 * MySQL and MariaDB (4·H), the skip alone */
const OVER_POSTGRES_CAP = isPostgres ? [true, false] : [true];

/**
 * @param {{ lanes: unknown[] } | null} read
 * @returns {unknown[] | null}
 */
const lanesOrNull = read => read?.lanes ?? null;

/**
 * @param {unknown} value
 * @returns {unknown} Null on PostgreSQL, else the value: a read over a cap of PostgreSQL, not of MySQL and MariaDB.
 */
const nullOnPostgres = value => (isPostgres ? null : value);

/**
 * @param {{ lane: string, fireAtMs: number }[]} lanes
 * @returns {string[]} `lane fireAtMs`, sorted.
 */
const byLane = lanes => lanes.map(({ lane, fireAtMs }) => `${lane} ${fireAtMs}`).toSorted();

/**
 * @param {SqlaneEvent[]} events
 * @returns {Set<string>} The lanes of the schedule_fired events.
 */
const firedLanes = events => new Set(events.flatMap(event => (event.type === 'schedule_fired' ? [event.lane] : [])));

const NOW_SQL = isPostgres ? 'now()' : 'UTC_TIMESTAMP(3)';
const KEY_COLUMN = isPostgres ? 'key' : '`key`';

/**
 * @template {unknown[]} A
 * @template R
 * @param {(...args: A) => Promise<R>} read
 * @returns {{ read: (...args: A) => Promise<R>, count: () => number, release: () => void }} `read`, whose first call
 *     returns only after `release()`.
 */
function holdingFirst(read) {
    const { promise: released, resolve } = Promise.withResolvers();
    let count = 0;

    return {
        read: async (...args) => {
            count++;

            const first = count === 1;
            const result = await read(...args);

            if (first) {
                await released;
            }

            return result;
        },
        count: () => count,
        release: () => resolve(undefined),
    };
}

/**
 * PostgreSQL: the index and table pages that a statement reads.
 * @param {{ sql: string, params: unknown[] }} statement
 * @returns {Promise<number>}
 */
async function blocksReadBy({ sql, params }) {
    const [{ Plan: plan }] = /** @type {any} */ ((await database.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`,
        params))[0]['QUERY PLAN']);

    return plan['Shared Hit Blocks'] + plan['Shared Read Blocks'];
}

/** The cap of a skip of a runner of 20 lanes */
const CAP_OF_20 = skipReadCap(isPostgres ? 20 / 4 : 20 * 4);

/**
 * @param {{ sql: string, params: unknown[] }} statement
 * @returns {Promise<number>} PostgreSQL: the pages that it reads (an index scan counts as rows neither the entries
 *     that it walks over nor the ones its index condition removes); MySQL and MariaDB: the index entries.
 */
const entriesReadBy = statement => (isPostgres ? blocksReadBy(statement) : rowsReadBy(database, statement));

/**
 * Inserts database-defined rows by SQL: `count` per lane, the first `due` of them due an hour ago.
 * @param {string} p
 * @param {string | string[]} lanes
 * @param {number} count
 * @param {number} due
 */
async function insertDatabaseRows(p, lanes, count, due) {
    const rows = [lanes].flat().flatMap(lane => Array.from({ length: count }, (_, index) => [
        `${lane}:k${index}`, lane, `k${index}`, index < due ? -3600 : 600 + index,
    ]));
    const key = isPostgres ? 'key' : '`key`';
    const fireAt = isPostgres ? 'now() + make_interval(secs => ?::int)' : 'UTC_TIMESTAMP(3) + INTERVAL ? SECOND';
    const now = isPostgres ? 'now()' : 'UTC_TIMESTAMP(3)';

    for (let start = 0; start < rows.length; start += 2000) {
        const chunk = rows.slice(start, start + 2000);

        // oxlint-disable-next-line no-await-in-loop -- in order
        await query(`INSERT INTO ${p}schedules (id, lane, ${key}, defined_in, timing_every_ms, every_from, payload,
                catch_up, overlap, jitter_offset_ms, created_at, updated_at, next_scheduled_at, fire_at)
            VALUES ${chunk.map(() => `(?, ?, ?, 'database', 3600000, ${now}, '{}', 'latest', 'allow', 0, ${now},
                ${now}, ${fireAt}, ${fireAt})`).join(', ')}`, chunk.flatMap(([id, lane, k, seconds]) => [id, lane, k,
            seconds, seconds]));
    }
}

/**
 * Inserts the paused database-defined rows of a lane by SQL (no fire_at), `k0`…: not by an update, which would leave
 * the index entries of the rows before it.
 * @param {string} p
 * @param {string} lane
 * @param {number} count
 */
async function insertPausedRows(p, lane, count) {
    const now = isPostgres ? 'now()' : 'UTC_TIMESTAMP(3)';

    for (let start = 0; start < count; start += 2000) {
        const keys = Array.from({ length: Math.min(2000, count - start) }, (_, index) => `k${start + index}`);

        // oxlint-disable-next-line no-await-in-loop -- in order
        await query(`INSERT INTO ${p}schedules (id, lane, ${KEY_COLUMN}, defined_in, timing_every_ms, every_from, payload,
                catch_up, overlap, jitter_offset_ms, created_at, updated_at, next_scheduled_at, paused_at)
            VALUES ${keys.map(() => `(?, ?, ?, 'database', 3600000, ${now}, '{}', 'latest', 'allow', 0, ${now},
                ${now}, ${now}, ${now})`).join(', ')}`, keys.flatMap(key => [`${lane}:${key}`, lane, key]));
    }
}

/**
 * The row of a code-defined schedule whose definition no runner has stored.
 * @param {string} p
 * @param {string} lane
 * @param {string} key
 */
async function insertCodeRow(p, lane, key) {
    const now = isPostgres ? 'now()' : 'UTC_TIMESTAMP(3)';

    await query(`INSERT INTO ${p}schedules (id, lane, ${isPostgres ? 'key' : '`key`'}, defined_in, created_at, updated_at)
        VALUES (?, ?, ?, 'code', ${now}, ${now})`, [`${lane}:${key}`, lane, key]);
}

describe('the caller\'s connection', () => {
    test('a write in the caller\'s transaction wakes another process after its commit: a hint before it', async () => {
        const p = nextPrefix();
        // A hint on every database: it comes before the commit (the adapter cannot tell the commit of a raw client)
        const options = { hint: memoryHint() };
        const { sqlane: runnerSide } = instanceOn(p, { ...options, pollInterval: '1m' });
        const { sqlane: writer } = instanceOn(p, options);

        await runnerSide.schema.migrate();

        const runner = runnerOf(runnerSide);
        /** @type {number[]} */
        const ran = [];

        runner.mount([handle(report, async () => {
            ran.push(Date.now());
        })]);
        await runner.start();
        await sleep(200);

        const connection = await testAdapter.connect();
        const before = Date.now();

        try {
            await connection.begin();
            await writer.schedules.create({ connection: connection.raw,
                schedule: item('a', { timing: { every: '1s' } }) });
            await sleep(300);
            await connection.commit();
        } finally {
            connection.release();
        }

        await waitFor(() => ran.length > 0, 5000);
        expect(ran[0] - before).toBeLessThan(3500);
    });

    test.runIf(!isPostgres)('MySQL and MariaDB, a client outside a transaction: a write applies, a refusal writes nothing',
        async () => {
            const { sqlane, p } = await freshSqlane();
            const connection = await testAdapter.connect();

            try {
                await sqlane.schedules.create({ connection: testAdapter.pool, schedule: item('a') });
                await expect(sqlane.schedules.create({ connection: connection.raw, schedule: item('b') })).resolves
                    .toMatchObject({ outcome: 'created' });
                await expect(sqlane.schedules.createMany({ connection: connection.raw,
                    schedules: [item('c'), item('a')] })).rejects.toThrow(ScheduleAlreadyExistsError);
            } finally {
                connection.release();
            }

            expect((await rowsOf(p)).map(row => row.key)).toStrictEqual(['a', 'b']);
        });

    test.runIf(isPostgres)('PostgreSQL, a client outside a transaction: refused by the database, nothing written',
        async () => {
            const { sqlane, p } = await freshSqlane();
            const connection = await testAdapter.connect();

            try {
                await expect(sqlane.schedules.create({ connection: connection.raw, schedule: item('b') })).rejects
                    .toThrow('SAVEPOINT can only be used in transaction blocks');
            } finally {
                connection.release();
            }

            await expect(rowsOf(p)).resolves.toStrictEqual([]);
        });
});

/**
 * A runner of `handled` lanes, each fired by defineDatabaseScheduleFiring, on an instance whose statements are
 * recorded.
 * @param {string} p
 * @param {string[]} handled
 * @returns {Promise<{ runner: import('../../src/sqlane.js').Runner, statements: { sql: string, params: unknown[] }[],
 *     events: SqlaneEvent[] }>}
 */
async function recordedFiring(p, handled) {
    /** @type {{ sql: string, params: unknown[] }[]} */
    const statements = [];
    const adapter = recordingAdapter(testAdapter.adapter, statements);
    const { sqlane, events } = instanceOn(p, { adapter, pollInterval: '200ms' });
    const runner = runnerOf(sqlane);

    runner.mount(handled.map(lane => defineDatabaseScheduleFiring({ lane: defineLane({ name: lane }) })));
    await runner.start();

    return { runner, statements, events };
}

describe('the cost of the reads of the firing', () => {
    test('1000 lanes and a lane of 20,000 rows: the reads of the lanes and the fire stay on the index', async () => {
        const p = nextPrefix();
        const lanes = laneNames('l', 999);

        await instanceOn(p).sqlane.schema.migrate();
        await insertDatabaseRows(p, 'big', 20_000, 5);
        await insertDatabaseRows(p, lanes, 1, 0);
        await query(`${ANALYZE} ${p}schedules`);

        const { runner, statements } = await recordedFiring(p, ['big', ...lanes]);

        await waitFor(() => statements.some(isLockDue));
        await runner.close();

        const lanesReads = [...new Map(statements.filter(isLanesRead).map(statement => [statement.sql, statement]))
            .values()];

        expect(lanesReadsOf(statements)).toStrictEqual(OVER_POSTGRES_CAP);

        // At most a few index entries per lane, never the rows of the big lane
        for (const lanesRead of lanesReads) {
            // oxlint-disable-next-line no-await-in-loop -- one statement at a time
            await expect(rowsReadBy(database, lanesRead)).resolves.toBeLessThan(5000);
        }

        await expect(rowsReadBy(database, /** @type {any} */ (statements.find(isLockDue)))).resolves.toBeLessThan(200);
    }, 60_000);

    test.each([[0, [true]], [10, [true]], [1000, OVER_POSTGRES_CAP]])('%i lanes with database-defined rows among 1000 '
        + 'handled: no list; one descent per lane with rows', async (withRows, expected) => {
        const p = nextPrefix();
        const handled = laneNames('h', 1000);

        await instanceOn(p).sqlane.schema.migrate();
        // 3 rows per lane, one of them paused; and the code-defined rows of 1000 lanes
        await insertDatabaseRows(p, handled.slice(0, withRows), 3, 0);
        await query(`UPDATE ${p}schedules SET paused_at = ${NOW_SQL}, fire_at = NULL WHERE ${KEY_COLUMN} = 'k0'`);

        for (const lane of laneNames('c', 1000)) {
            // oxlint-disable-next-line no-await-in-loop -- in order
            await insertCodeRow(p, lane, 'a');
        }

        await query(`${ANALYZE} ${p}schedules`);

        const { runner, statements } = await recordedFiring(p, handled);

        await waitFor(() => lanesReadsOf(statements).length === expected.length);
        await runner.close();

        const skipRead = /** @type {{ sql: string, params: unknown[] }} */ (statements.find(isSkipRead));

        // Over the cap of PostgreSQL, the list (one descent per handled lane): measured in the test above
        expect(lanesReadsOf(statements)).toStrictEqual(expected);
        expect(skipRead.params).toStrictEqual([]);
        await expect(rowsReadBy(database, skipRead)).resolves.toBeLessThanOrEqual(10 + (4 * withRows));
    }, 120_000);

    test('10,000 lanes of other runners with rows: over the cap, the list until readEveryMs passes; the lanes fire',
        async () => {
            const p = nextPrefix();
            const handled = laneNames('h', 20);

            await instanceOn(p).sqlane.schema.migrate();
            await insertDatabaseRows(p, laneNames('foreign', 10_000), 1, 0);
            // Due an hour ago, created before
            await insertDatabaseRows(p, handled, 1, 1);
            await query(`UPDATE ${p}schedules SET created_at = created_at - ${AN_HOUR} - ${AN_HOUR}`);

            const { runner, statements, events } = await recordedFiring(p, handled);

            // Bounded by the test's timeout: a loaded machine fires them late, not never
            await waitFor(() => firedKeys(events).length === 20, 100_000);
            // More reads of the lanes, all of them lists
            await waitFor(() => statements.filter(isListRead).length > 2, 100_000);
            await runner.close();

            const skipReads = statements.filter(isSkipRead);

            expect(skipReads).toHaveLength(1);
            expect(errorOperations(events)).toStrictEqual([]);
            // The skip stops at cap + 1 lanes, of the 10,020: a few index entries each
            await expect(rowsReadBy(database, skipReads[0])).resolves.toBeLessThanOrEqual(10 + (4 * (CAP_OF_20 + 1)));
        }, 120_000);

    test('a lane of 60,000 paused rows: the skip reads a few index entries of it, not each', async () => {
        const p = nextPrefix();
        /** @type {{ sql: string, params: unknown[] }[]} */
        const statements = [];
        const store = createStore(recordingAdapter(testAdapter.adapter, statements), p);

        await instanceOn(p).sqlane.schema.migrate();
        // Sorts before the lanes that fire. Inserted paused: an update would leave the entries of the rows before it,
        // which a scan checks in the table one by one until a VACUUM that other tests' transactions may hold back
        await insertPausedRows(p, 'a-paused', 60_000);
        await insertDatabaseRows(p, laneNames('h', 5), 1, 0);
        await query(`${ANALYZE} ${p}schedules`);

        const read = /** @type {NonNullable<Awaited<ReturnType<typeof store.readAllDatabaseLanes>>>} */ (
            await store.readAllDatabaseLanes(64));

        expect(read.lanes.map(({ lane }) => lane)).toStrictEqual(laneNames('h', 5));
        // 6 lanes, a few pages or entries each; PostgreSQL 15-17 walked the 60,000 entries, on about 50 index pages
        await expect(entriesReadBy(statements[0])).resolves.toBeLessThan(30);
    }, 60_000);

    test('the skip reads, of the lanes handled, what the list reads: paused rows, rows without fire_at, code-defined '
        + 'rows', async () => {
        const p = nextPrefix();
        const handled = laneNames('h', 40);
        const store = createStore(testAdapter.adapter, p);

        await instanceOn(p).sqlane.schema.migrate();
        // Lanes 0-29: 3 rows; lanes 30-39 none. Others: 20 lanes of other runners
        await insertDatabaseRows(p, [...handled.slice(0, 30), ...laneNames('other', 20)], 3, 1);
        // Lanes 0-4: all paused; 5-9: the soonest paused; 10-14: no fire_at (a row being written by an older release)
        await query(`UPDATE ${p}schedules SET paused_at = ${NOW_SQL}, fire_at = NULL
            WHERE lane < 'h00005' OR (lane < 'h00010' AND ${KEY_COLUMN} = 'k0')`);
        await query(`UPDATE ${p}schedules SET fire_at = NULL WHERE lane >= 'h00010' AND lane < 'h00015'`);

        // Code-defined rows: on lanes without database-defined ones, and next to them, with a soonest fire_at
        for (const [lane, key] of [['h00035', 'c'], ['h00020', 'c'], ['h00000', 'c']]) {
            // oxlint-disable-next-line no-await-in-loop -- in order
            await insertCodeRow(p, lane, key);
        }

        await query(`UPDATE ${p}schedules SET fire_at = ${NOW_SQL} - ${AN_HOUR} - ${AN_HOUR} WHERE defined_in = 'code'`);

        const listed = await store.readDatabaseLanes(handled);
        // Caps of 64 lanes or more: PostgreSQL H/4, MySQL and MariaDB 4·H
        const all = /** @type {NonNullable<Awaited<ReturnType<typeof store.readAllDatabaseLanes>>>} */ (
            await store.readAllDatabaseLanes(256));
        const handledSet = new Set(handled);

        // 20 lanes with rows that fire: 5-9 (their next row) and 15-29
        expect(listed.lanes).toHaveLength(20);
        expect(byLane(all.lanes.filter(({ lane }) => handledSet.has(lane)))).toStrictEqual(byLane(listed.lanes));
        expect(all.lanes.filter(({ lane }) => !handledSet.has(lane))).toHaveLength(20);
        expect(all.dbNowMs).toBeGreaterThan(Date.now() - 60_000);
        // 40 lanes with rows: over the cap of 16 lanes on PostgreSQL (16), not on MySQL and MariaDB (64); over the
        // floor of 16 on all
        expect(lanesOrNull(await store.readAllDatabaseLanes(16))).toStrictEqual(nullOnPostgres(all.lanes));
        await expect(store.readAllDatabaseLanes(4)).resolves.toBeNull();
    });
});

describe('a runner of more than 16 lanes', () => {
    test('fires the database-defined schedules of each, from a skip over the lanes with rows; not those of the lanes of '
        + 'other runners, nor covers them', async () => {
        const handled = laneNames('h', 24);
        const { sqlane, p } = await freshSqlane();
        // 5 lanes of other runners, due: under the cap with the 5 of this runner (PostgreSQL 16, MySQL and MariaDB 64)
        await insertDatabaseRows(p, laneNames('foreign', 5), 1, 1);
        const { runner, statements, events } = await recordedFiring(p, handled);

        for (const lane of handled.slice(0, 5)) {
            // oxlint-disable-next-line no-await-in-loop -- in order
            await sqlane.schedules.create({ connection: testAdapter.pool,
                schedule: item('a', { lane: defineLane({ name: lane }), timing: { every: '1s' } }) });
        }

        await waitFor(() => firedLanes(events).size === 5);
        // A few more reads, each with the lanes of other runners
        const skips = statements.filter(isSkipRead).length;

        await waitFor(() => statements.filter(isSkipRead).length >= skips + 3);
        await runner.close();
        expect(statements.filter(isListRead)).toStrictEqual([]);
        expect(errorOperations(events)).toStrictEqual([]);
        expect(firedLanes(events)).toStrictEqual(new Set(handled.slice(0, 5)));
        await expect(query(`SELECT lane FROM ${p}schedule_coverage ORDER BY lane`)).resolves.toStrictEqual(
            handled.slice(0, 5).map(lane => ({ lane })));
    });

    test('a lane mounted during a skip: not covered from that read (its since is not known), but from the next',
        async () => {
            const p = nextPrefix();
            const store = createStore(testAdapter.adapter, p);
            const skip = holdingFirst(store.readAllDatabaseLanes);
            /** @type {{ type: string }[]} */
            const events = [];

            await instanceOn(p).sqlane.schema.migrate();
            await insertDatabaseRows(p, 'late', 1, 0);

            const firing = createScheduleFiring({
                store: { ...store, readAllDatabaseLanes: skip.read }, defaults: /** @type {any} */ ({}),
                maxPayloadBytes: 1_000_000, notifyChannel: null, pollIntervalMs: 60_000, onCreated: () => {},
                emit: event => events.push(event), logger: undefined,
            });

            for (const lane of laneNames('h', 16)) {
                firing.add(/** @type {any} */ ({ name: lane }));
            }

            firing.start();

            try {
                await waitFor(() => skip.count() === 1);
                firing.add(/** @type {any} */ ({ name: 'late' }));
                skip.release();
                await waitFor(async () => (await query(`SELECT lane FROM ${p}schedule_coverage`)).length === 1);
            } finally {
                await firing.stop();
            }

            expect(events).toStrictEqual([]);
        });

    test('a lane unmounted during a skip: neither covered nor fired from that read', async () => {
        const p = nextPrefix();
        const store = createStore(testAdapter.adapter, p);
        const skip = holdingFirst(store.readAllDatabaseLanes);
        const handled = laneNames('h', 16);
        /** @type {string[]} */
        const fires = [];

        await instanceOn(p).sqlane.schema.migrate();
        // Both due; `gone` before the others in the index
        await insertDatabaseRows(p, ['gone', handled[0]], 1, 1);

        const firing = createScheduleFiring({
            store: {
                ...store,
                readAllDatabaseLanes: skip.read,
                // Records the fire, without a job: it is the read that is tested
                fireDatabaseSlots: async ({ lane }) => {
                    fires.push(lane);

                    return { clock: null, decided: [], busy: [], deferred: [], failed: [], unreadable: [], locked: 0 };
                },
            },
            defaults: /** @type {any} */ ({}), maxPayloadBytes: 1_000_000, notifyChannel: null, pollIntervalMs: 60_000,
            onCreated: () => {}, emit: () => {}, logger: undefined,
        });

        for (const lane of [...handled, 'gone']) {
            firing.add(/** @type {any} */ ({ name: lane }));
        }

        firing.start();

        try {
            await waitFor(() => skip.count() === 1);
            firing.remove(/** @type {any} */ ({ name: 'gone' }));
            skip.release();
            await waitFor(() => fires.includes(handled[0]));
        } finally {
            await firing.stop();
        }

        expect(fires).toStrictEqual([handled[0]]);
        await expect(query(`SELECT lane FROM ${p}schedule_coverage`)).resolves.toStrictEqual([{ lane: handled[0] }]);
    });
});
