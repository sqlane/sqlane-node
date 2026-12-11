// Type tests of the public API: checked by tsc (pnpm typecheck), never run.
import mysql from 'mysql2/promise';
import { Pool } from 'pg';
import { expectTypeOf } from 'vitest';
import {
    backoffDelay,
    createRunner,
    createSqlane,
    defineConcurrencyLimit,
    defineHandler,
    defineLane,
    defineRateLimit,
    defineSchedule,
    defineDatabaseScheduleFiring,
    FatalJobError,
    IgnoredJobsError,
    InvalidResultError,
    InvalidScheduleError,
    JobCancelledError,
    JobRemovedError,
    nextScheduledTimes,
    RateLimitedError,
    RetryJobError,
    ScheduleAlreadyExistsError,
    ScheduleDefinedInCodeError,
    ScheduleNotFoundError,
} from '@sqlane/core';
import knex from 'knex';
import { drizzleAdapter } from '@sqlane/core/adapter-drizzle';
import { knexAdapter } from '@sqlane/core/adapter-knex';
import { kyselyAdapter } from '@sqlane/core/adapter-kysely';
import { mikroOrmAdapter } from '@sqlane/core/adapter-mikro-orm';
import { mysql2Adapter } from '@sqlane/core/adapter-mysql2';
import { pgAdapter } from '@sqlane/core/adapter-pg';
import { postgresJsAdapter } from '@sqlane/core/adapter-postgres-js';
import { prismaAdapter } from '@sqlane/core/adapter-prisma';
import { sequelizeAdapter } from '@sqlane/core/adapter-sequelize';
import { typeOrmAdapter } from '@sqlane/core/adapter-typeorm';

/**
 * @returns {Promise<any>} A method of a mock.
 */
async function anyMethod() {
    return null;
}

/**
 * @returns {any} A value of any type.
 */
function anyValue() {
    return null;
}

/** The type tests: never called. */
export async function publicApiTypes() {
    const mysqlPool = mysql.createPool({});
    const connection = await mysqlPool.getConnection();
    const pgPool = new Pool();
    const heavy = defineConcurrencyLimit({ name: 'heavy', max: 2 });
    const job = defineLane({
        name: 'build_report',
        globalConcurrencyLimits: ({ payload }) => [heavy.key(payload.reportId)],
        timeout: '1m',
    });
    const sqlane = createSqlane({ adapter: mysql2Adapter(mysqlPool, { dialect: 'mysql' }) });
    const runner = createRunner({ sqlane, localMaxConcurrency: 10 });

    // enqueue: the result
    expectTypeOf(await sqlane.enqueue({ connection, lane: job, payload: { reportId: 'r1' } }))
        .toEqualTypeOf(/** @type {{ id: string, created: boolean }} */ ({ id: '', created: true }));
    expectTypeOf(await sqlane.enqueueMany({ connection: mysqlPool, lane: job, jobs: [{ payload: { a: 1 } }] }))
        .toEqualTypeOf(/** @type {import('@sqlane/core').EnqueueResult[]} */ ([]));

    // enqueue: the connections of the adapter
    await sqlane.enqueue({ connection: mysqlPool, lane: job, payload: {} });
    // @ts-expect-error a lane name is not a definition: the definition gives the job its options
    await sqlane.enqueue({ connection, lane: 'build_report', payload: {} });
    // @ts-expect-error a pg client is not a connection of the mysql2 adapter
    await sqlane.enqueue({ connection: await pgPool.connect(), lane: job, payload: {} });

    const pgSqlane = createSqlane({ adapter: pgAdapter(pgPool, { dialect: 'postgres', notify: true }) });

    // MariaDB: the mysql2 adapter with its dialect
    expectTypeOf(mysql2Adapter(mysqlPool, { dialect: 'mariadb' }).dialect)
        .toEqualTypeOf(/** @type {import('@sqlane/core').Dialect} */ ('mariadb'));
    // @ts-expect-error mysql2 is not a PostgreSQL driver
    mysql2Adapter(mysqlPool, { dialect: 'postgres' });

    // schema.migrate: up to a version, or every migration
    expectTypeOf(await sqlane.schema.migrate({ targetVersion: '7.1.0', lockTimeout: '10s' }))
        .toEqualTypeOf(/** @type {{ applied: string[] }} */ ({ applied: [] }));
    await sqlane.schema.migrate();
    expectTypeOf(await sqlane.schema.rollback({ targetVersion: '7.0.0', lockTimeout: '10s' }))
        .toEqualTypeOf(/** @type {{ reverted: string[] }} */ ({ reverted: [] }));
    expectTypeOf(await sqlane.schema.drop({ lockTimeout: '10s' }))
        .toEqualTypeOf(/** @type {{ dropped: string[] }} */ ({ dropped: [] }));
    expectTypeOf((await sqlane.schema.getMigrationStatus()).missingRequired)
        .toEqualTypeOf(/** @type {string[]} */ ([]));
    expectTypeOf((await sqlane.schema.findSchemaProblems()).problems)
        .toEqualTypeOf(/** @type {import('@sqlane/core').SchemaProblem[]} */ ([]));
    // @ts-expect-error rollback needs a target
    await sqlane.schema.rollback({});

    await pgSqlane.enqueue({ connection: await pgPool.connect(), lane: job, payload: {} });
    // @ts-expect-error a mysql2 connection is not a connection of the pg adapter
    await pgSqlane.enqueue({ connection, lane: job, payload: {} });

    // Named prepared statements: opt-in for knex, Sequelize and MikroORM (PostgreSQL)
    const pgKnex = knex({ client: 'pg' });
    const sequelize = /** @type {Parameters<typeof sequelizeAdapter>[0]} */ (/** @type {unknown} */ ({}));
    const em = /** @type {Parameters<typeof mikroOrmAdapter>[0]} */ (/** @type {unknown} */ ({}));

    pgAdapter(pgPool, { dialect: 'postgres', prepare: false });
    knexAdapter(pgKnex, { dialect: 'postgres', prepare: true });
    sequelizeAdapter(sequelize, { dialect: 'postgres', prepare: true });
    mikroOrmAdapter(em, { dialect: 'postgres', prepare: true });
    // @ts-expect-error prepare is a boolean
    knexAdapter(pgKnex, { dialect: 'postgres', prepare: 'yes' });
    // @ts-expect-error prepare is a boolean
    sequelizeAdapter(sequelize, { dialect: 'postgres', prepare: 1 });

    // The dialect: required on every adapter, one of the dialects of the adapter
    const sql = /** @type {Parameters<typeof postgresJsAdapter>[0]} */ (/** @type {unknown} */ ({}));
    const kysely = /** @type {Parameters<typeof kyselyAdapter>[0]} */ (/** @type {unknown} */ ({}));
    const drizzle = /** @type {Parameters<typeof drizzleAdapter>[0]} */ (/** @type {unknown} */ ({}));
    const prisma = /** @type {Parameters<typeof prismaAdapter>[0]} */ (/** @type {unknown} */ ({}));
    const dataSource = {};

    mysql2Adapter(mysqlPool, { dialect: 'mysql' });
    postgresJsAdapter(sql, { dialect: 'postgres', notify: true });
    knexAdapter(pgKnex, { dialect: 'mariadb' });
    kyselyAdapter(kysely, { dialect: 'mysql' });
    drizzleAdapter(drizzle, { dialect: 'mariadb' });
    prismaAdapter(prisma, { dialect: 'postgres' });
    sequelizeAdapter(sequelize, { dialect: 'mysql' });
    typeOrmAdapter(dataSource, { dialect: 'mariadb' });
    mikroOrmAdapter(em, { dialect: 'mysql' });
    // @ts-expect-error the options are required
    mysql2Adapter(mysqlPool);
    // @ts-expect-error the options are required
    pgAdapter(pgPool);
    // @ts-expect-error the options are required
    postgresJsAdapter(sql);
    // @ts-expect-error the options are required
    knexAdapter(pgKnex);
    // @ts-expect-error the options are required
    kyselyAdapter(kysely);
    // @ts-expect-error the options are required
    drizzleAdapter(drizzle);
    // @ts-expect-error the options are required
    prismaAdapter(prisma);
    // @ts-expect-error the options are required
    sequelizeAdapter(sequelize);
    // @ts-expect-error the options are required
    typeOrmAdapter(dataSource);
    // @ts-expect-error the options are required
    mikroOrmAdapter(em);
    // @ts-expect-error the dialect is required
    pgAdapter(pgPool, { notify: true });
    // @ts-expect-error the dialect is required
    postgresJsAdapter(sql, { notify: true });
    // @ts-expect-error the dialect is required
    knexAdapter(pgKnex, { prepare: true });
    // @ts-expect-error the dialect is required
    kyselyAdapter(kysely, {});
    // @ts-expect-error the dialect is required
    drizzleAdapter(drizzle, { notify: true });
    // @ts-expect-error the dialect is required
    prismaAdapter(prisma, {});
    // @ts-expect-error the dialect is required
    sequelizeAdapter(sequelize, { prepare: true });
    // @ts-expect-error the dialect is required
    typeOrmAdapter(dataSource, {});
    // @ts-expect-error the dialect is required
    mikroOrmAdapter(em, { prepare: true });
    // @ts-expect-error pg is a PostgreSQL driver
    pgAdapter(pgPool, { dialect: 'mysql' });
    // @ts-expect-error postgres.js is a PostgreSQL driver
    postgresJsAdapter(sql, { dialect: 'mariadb' });
    // @ts-expect-error no aliases: 'postgres'
    knexAdapter(pgKnex, { dialect: 'postgresql' });
    // @ts-expect-error no aliases: 'postgres'
    prismaAdapter(prisma, { dialect: 'postgresql' });
    // @ts-expect-error not a dialect of sqlane
    kyselyAdapter(kysely, { dialect: 'sqlite' });

    // allowUnsupportedDbVersion: a boolean, on every adapter
    expectTypeOf(pgAdapter(pgPool, { dialect: 'postgres', allowUnsupportedDbVersion: true }).allowUnsupportedDbVersion)
        .toEqualTypeOf(/** @type {boolean | undefined} */ (true));
    mysql2Adapter(mysqlPool, { dialect: 'mysql', allowUnsupportedDbVersion: true });
    postgresJsAdapter(sql, { dialect: 'postgres', allowUnsupportedDbVersion: true });
    knexAdapter(pgKnex, { dialect: 'postgres', allowUnsupportedDbVersion: true });
    kyselyAdapter(kysely, { dialect: 'postgres', allowUnsupportedDbVersion: true });
    drizzleAdapter(drizzle, { dialect: 'postgres', allowUnsupportedDbVersion: true });
    prismaAdapter(prisma, { dialect: 'postgres', allowUnsupportedDbVersion: true });
    sequelizeAdapter(sequelize, { dialect: 'postgres', allowUnsupportedDbVersion: true });
    typeOrmAdapter(dataSource, { dialect: 'postgres', allowUnsupportedDbVersion: true });
    mikroOrmAdapter(em, { dialect: 'postgres', allowUnsupportedDbVersion: true });
    // @ts-expect-error allowUnsupportedDbVersion is a boolean
    mysql2Adapter(mysqlPool, { dialect: 'mysql', allowUnsupportedDbVersion: 'yes' });

    // allowUnsupportedDbConfiguration: a boolean, on every adapter
    expectTypeOf(mysql2Adapter(mysqlPool, { dialect: 'mysql', allowUnsupportedDbConfiguration: true })
        .allowUnsupportedDbConfiguration).toEqualTypeOf(/** @type {boolean | undefined} */ (true));
    pgAdapter(pgPool, { dialect: 'postgres', allowUnsupportedDbConfiguration: true });
    postgresJsAdapter(sql, { dialect: 'postgres', allowUnsupportedDbConfiguration: true });
    knexAdapter(pgKnex, { dialect: 'postgres', allowUnsupportedDbConfiguration: true });
    kyselyAdapter(kysely, { dialect: 'mysql', allowUnsupportedDbConfiguration: true });
    drizzleAdapter(drizzle, { dialect: 'mysql', allowUnsupportedDbConfiguration: true });
    prismaAdapter(prisma, { dialect: 'mariadb', allowUnsupportedDbConfiguration: true });
    sequelizeAdapter(sequelize, { dialect: 'mysql', allowUnsupportedDbConfiguration: true });
    typeOrmAdapter(dataSource, { dialect: 'mysql', allowUnsupportedDbConfiguration: true });
    mikroOrmAdapter(em, { dialect: 'mariadb', allowUnsupportedDbVersion: true, allowUnsupportedDbConfiguration: true });
    // @ts-expect-error allowUnsupportedDbConfiguration is a boolean
    mysql2Adapter(mysqlPool, { dialect: 'mysql', allowUnsupportedDbConfiguration: 'yes' });

    // enqueue: JSON payloads
    /**
     * @typedef {{ reportId: string, note?: string, tags: readonly string[], nested: { at: number | null } }} Payload
     */
    /** @type {Payload} */
    const payload = { reportId: 'r1', tags: [], nested: { at: null } };

    await sqlane.enqueue({ connection, lane: job, payload }); // an interface with optional fields
    // @ts-expect-error a Date is not JSON
    await sqlane.enqueue({ connection, lane: job, payload: { at: new Date() } });
    // @ts-expect-error a Map is not JSON
    await sqlane.enqueue({ connection, lane: job, payload: { ids: new Map() } });
    // @ts-expect-error a function is not JSON
    await sqlane.enqueue({ connection, lane: job, payload: { callback: () => 1 } });
    // @ts-expect-error a bigint is not JSON
    await sqlane.enqueue({ connection, lane: job, payload: { id: 1n } });
    // @ts-expect-error a Date in an array is not JSON
    await sqlane.enqueue({ connection, lane: job, payload: { dates: [new Date()] } });
    await sqlane.enqueueMany({ connection, lane: job, jobs: [{ payload: { a: 1 } }, { payload: { a: 2 }, dedupeKey: 'a2' }] });
    // @ts-expect-error a Date is not JSON, in enqueueMany too
    await sqlane.enqueueMany({ connection, lane: job, jobs: [{ payload: { at: new Date() } }] });

    // enqueue: the options
    await sqlane.enqueue({
        connection,
        lane: job,
        payload: {},
        dedupeKey: 'r1',
        delay: '10s',
        maxAttempts: 5,
        globalConcurrencyLimits: [heavy, heavy.key('a'), heavy.key(1)],
    });
    // @ts-expect-error a global limit is a limit or its key, not a string
    await sqlane.enqueue({ connection, lane: job, payload: {}, globalConcurrencyLimits: ['heavy:a'] });
    await sqlane.enqueue({ connection, lane: job, payload: {}, runAt: new Date() });
    // @ts-expect-error delay or runAt, not both
    await sqlane.enqueue({ connection, lane: job, payload: {}, delay: '1s', runAt: new Date() });
    // @ts-expect-error dedupeKey is a string
    await sqlane.enqueue({ connection, lane: job, payload: {}, dedupeKey: 42 });
    // @ts-expect-error no failureLane at enqueue: the definition of the process that fails the job decides
    await sqlane.enqueue({ connection, lane: job, payload: {}, failureLane: 'build_failed' });

    // Handlers: the local limits and the weight are in the handler, per process
    runner.mount([
        defineHandler({ lane: job, handler: () => {}, fairShareWeight: 2, localConcurrencyLimits: [heavy] }),
    ]);
    // @ts-expect-error a local limit is an object from defineConcurrencyLimit()
    defineHandler({ lane: job, handler: () => {}, localConcurrencyLimits: ['heavy'] });
    // @ts-expect-error the local settings are not in the definition of the lane
    defineLane({ name: 'a', localConcurrencyLimits: [heavy] });
    // @ts-expect-error the lanes are not options of the sqlane
    createSqlane({ adapter: mysql2Adapter(mysqlPool, { dialect: 'mysql' }), lanes: [job] });
    // @ts-expect-error localMaxConcurrency is an option of the runner
    createSqlane({ adapter: mysql2Adapter(mysqlPool, { dialect: 'mysql' }), localMaxConcurrency: 2 });
    // @ts-expect-error maxConcurrency is not an option: localMaxConcurrency
    createRunner({ sqlane, maxConcurrency: 2 });
    expectTypeOf(heavy.max).toBeNumber();

    /** @type {import('@sqlane/core').Sqlane<import('@sqlane/core/adapter-mysql2').Mysql2Connection>} */
    const typedSqlane = sqlane;

    void typedSqlane;

    // The handler context
    defineHandler({
        lane: job,
        handler: ({ payload: jobPayload, job: info, signal }) => {
            expectTypeOf(jobPayload).toBeAny();
            expectTypeOf(info.attempt).toBeNumber();
            expectTypeOf(info.enqueuedAt).toEqualTypeOf(new Date());
            expectTypeOf(info.globalConcurrencyLimits)
                .toEqualTypeOf(/** @type {readonly import('@sqlane/core').JobConcurrencyLimit[]} */ ([]));
            expectTypeOf(signal).toEqualTypeOf(new AbortController().signal);
        },
    });

    // A declared payload: defineLane<P>(…) in TypeScript; in JSDoc, the type of the definition
    /** @type {import('@sqlane/core').LaneDefinition<{ orderId: number, note?: string }>} */
    const syncOrder = defineLane({
        name: 'sync_order',
        globalConcurrencyLimits: ({ payload: order }) => {
            expectTypeOf(order).toEqualTypeOf(/** @type {{ orderId: number, note?: string }} */ ({ orderId: 1 }));

            return [heavy.key(order.orderId)];
        },
        timeout: '1m',
    });

    await sqlane.enqueue({ connection, lane: syncOrder, payload: { orderId: 1 } });
    await sqlane.enqueue({ connection, lane: syncOrder, payload: { orderId: 1, note: 'n' }, dedupeKey: 'o1' });
    // @ts-expect-error orderId is a number
    await sqlane.enqueue({ connection, lane: syncOrder, payload: { orderId: '1' } });
    // @ts-expect-error orderId is required
    await sqlane.enqueue({ connection, lane: syncOrder, payload: {} });
    // @ts-expect-error not a field of the payload
    await sqlane.enqueue({ connection, lane: syncOrder, payload: { orderId: 1, other: 1 } });
    await sqlane.enqueueMany({
        connection,
        lane: syncOrder,
        jobs: [{ payload: { orderId: 1 } }, { payload: { orderId: 2 } }],
    });
    // @ts-expect-error orderId is a number, in enqueueMany too
    await sqlane.enqueueMany({ connection, lane: syncOrder, jobs: [{ payload: { orderId: '1' } }] });
    defineHandler({
        lane: syncOrder,
        handler: ({ payload: order }) => {
            expectTypeOf(order.orderId).toBeNumber();
            expectTypeOf(order.note).toEqualTypeOf(/** @type {string | undefined} */ (undefined));
        },
    });

    // A declared payload must be JSON
    /** @type {import('@sqlane/core').LaneDefinition<{ at: Date }>} */
    const dated = defineLane({ name: 'dated' });

    // @ts-expect-error a Date is not JSON: the handler would get a string
    await sqlane.enqueue({ connection, lane: dated, payload: { at: new Date() } });

    // A declared payload with defineLane<P>: a type argument, also in JSDoc
    const typed = defineLane(/** @type {import('@sqlane/core').LaneOptions<{ id: string }>} */ ({ name: 'typed' }));

    // LaneDefinition is Readonly<LaneOptions>, and its result in the type only
    /** @type {Readonly<import('@sqlane/core').LaneOptions<{ id: string }>>} */
    const readonlyOptions = anyValue();
    /** @type {import('@sqlane/core').LaneDefinition<{ id: string }, unknown>} */
    const typedDefinition = anyValue();

    expectTypeOf(typed).toEqualTypeOf(typedDefinition);
    expectTypeOf(typed).toMatchTypeOf(readonlyOptions);
    await sqlane.enqueue({ connection, lane: typed, payload: { id: 'a' } });
    // @ts-expect-error id is a string
    await sqlane.enqueue({ connection, lane: typed, payload: { id: 1 } });

    // defineLane
    // @ts-expect-error the name is required
    defineLane({ maxAttempts: 3 });
    // @ts-expect-error an unknown backoff type
    defineLane({ name: 'a', backoff: { type: 'linear', delay: '1s' } });
    defineLane({ name: 'a', backoff: { type: 'list', delays: ['10s', '1m', 0], jitter: 0.5 } });
    // @ts-expect-error a list has no delay
    defineLane({ name: 'a', backoff: { type: 'list', delays: ['1s'], delay: '1s' } });

    // A backoff function: the lane's payload, the job, the error; a Duration
    /** @type {import('@sqlane/core').BackoffRule} */
    const normalWaits = { type: 'exponential', delay: '5s', maxDelay: '1h' };
    const sync = defineLane(/** @type {import('@sqlane/core').LaneOptions<{ provider: string }>} */ ({
        name: 'sync',
        backoff: (context) => {
            expectTypeOf(context.payload).toEqualTypeOf(/** @type {{ provider: string }} */ (anyValue()));
            expectTypeOf(context.job.attempt).toBeNumber();
            expectTypeOf(context.error).toBeUnknown();

            return context.payload.provider === 'stripe'
                ? '5s'
                : backoffDelay({ rule: normalWaits, attempt: context.job.attempt });
        },
    }));

    expectTypeOf(sync).toMatchTypeOf(/** @type {import('@sqlane/core').LaneDefinition} */ (anyValue()));
    expectTypeOf(backoffDelay({ rule: { type: 'list', delays: ['1m'] }, attempt: 1 })).toBeNumber();
    // @ts-expect-error a backoff function is synchronous
    defineLane({ name: 'a', backoff: async () => '1s' });
    // @ts-expect-error backoffDelay takes a rule, not a function
    backoffDelay({ rule: () => '1s', attempt: 1 });
    // @ts-expect-error backoffDelay takes named params
    backoffDelay(normalWaits, 1);
    createSqlane({
        adapter: mysql2Adapter(mysqlPool, { dialect: 'mysql' }),
        defaults: { backoff: context => context.job.attempt * 1000 },
    });
    // @ts-expect-error globalConcurrencyLimits returns limits and their keys
    defineLane({ name: 'a', globalConcurrencyLimits: () => ['a'] });
    // @ts-expect-error an unknown option
    defineLane({ name: 'a', unknownOption: true });

    // Rate limits: global per key, at a cost; local keyless
    const github = defineRateLimit({ name: 'github', max: 5000, per: '1h' });
    const sms = defineRateLimit({ name: 'sms', max: 10, per: 1000, burst: 10 });

    expectTypeOf(github.per).toBeNumber();
    expectTypeOf(github.burst).toBeNumber();
    expectTypeOf(github.key('t1', { cost: 1 })).toEqualTypeOf(sms.cost(2));
    expectTypeOf(sms.cost(2).key).toEqualTypeOf(/** @type {string | null} */ (null));
    defineLane({
        name: 'sync_repo',
        globalRateLimits: ({ payload: repo }) => [sms, sms.cost(2), github.key(repo.tokenId)],
        globalConcurrencyLimits: () => [heavy],
        timeout: '1m',
    });
    // @ts-expect-error per is required
    defineRateLimit({ name: 'a', max: 1 });
    // @ts-expect-error a local rate limit is keyless
    defineLane({ name: 'a', localRateLimits: [github.key('t1')] });
    // @ts-expect-error globalRateLimits returns rate limits and their keys
    defineLane({ name: 'a', globalRateLimits: () => [heavy] });
    // @ts-expect-error a cost is a number
    github.key('t1', { cost: '1' });
    await sqlane.enqueue({ connection, lane: job, payload: {}, globalRateLimits: [github.key('t1'), sms] });
    // @ts-expect-error a global rate limit is a rate limit or its key
    await sqlane.enqueue({ connection, lane: job, payload: {}, globalRateLimits: ['@github:t1'] });
    expectTypeOf(new RateLimitedError({ limit: github.key('t1'), retryAfter: '30s' }).retryAfter)
        .toEqualTypeOf(/** @type {import('@sqlane/core').Duration} */ ('30s'));
    void new RateLimitedError({ retryAfter: 30_000, cause: new Error('429') });
    // @ts-expect-error retryAfter is required
    void new RateLimitedError({ limit: github });
    // A definition is a lane: its `name`
    expectTypeOf(defineLane({ name: 'x' }).name).toBeString();

    // errors
    // @ts-expect-error RetryJobError needs a delay
    const error = new RetryJobError('rate limited', {});
    void error;
    expectTypeOf(new RetryJobError('rate limited', { delay: '1m' }).code).toBeString();

    // createSqlane: the options
    // @ts-expect-error the adapter is required
    createSqlane({});
    // @ts-expect-error unknownLanes is gone: enqueue takes a definition
    createSqlane({ adapter: mysql2Adapter(mysqlPool, { dialect: 'mysql' }), unknownLanes: 'reject' });
    createSqlane({
        adapter: mysql2Adapter(mysqlPool, { dialect: 'mysql' }),
        onEvent: (event) => {
            if (event.type === 'retried') {
                expectTypeOf(event.delayMs).toBeNumber();
            }

            if (event.type === 'rate_limited') {
                expectTypeOf(event.limit).toBeString();
                expectTypeOf(event.key).toEqualTypeOf(/** @type {string | null} */ (null));
                expectTypeOf(event.scope).toEqualTypeOf(/** @type {'global' | 'local'} */ ('global'));
                expectTypeOf(event.retryAt).toEqualTypeOf(new Date());
                expectTypeOf(event.durationMs).toBeNumber();
                expectTypeOf(event.attempt).toBeNumber();
            }

            if (event.type === 'error') {
                expectTypeOf(event.operation).toBeString();
            }
        },
    });

    // A failure job: the error of the failed job, with its string `code` if it had one
    /** @type {import('@sqlane/core').FailedJobPayload} */
    const failure = { job: { id: 'a', lane: 'a', payload: null, attempt: 3, maxAttempts: 3 }, error: { name: 'E', message: 'm' } };

    expectTypeOf(failure.error.code).toEqualTypeOf(/** @type {string | undefined} */ (undefined));

    // @ts-expect-error wake() is gone: the enqueues and the hints wake the runner
    void sqlane.wake;

    // defineSchedule: a key and a timing (a cron in a zone, or an interval); labels, catchUp, overlap, jitter
    defineSchedule({
        lane: job,
        key: 'nightly',
        timing: { cron: '0 3 * * *', timeZone: 'Europe/Berlin' },
        labels: { team: 'billing' },
        catchUp: 'none',
        overlap: 'prevent',
        jitter: '5m',
        payload: {},
    });
    defineSchedule({ lane: job, key: 'tenant-42', timing: { every: '15m' }, payload: { tenantId: 42 }, jitter: '1m' });
    // @ts-expect-error cron or every, not both
    defineSchedule({ lane: job, key: 'a', timing: { cron: '* * * * *', every: '1m' }, payload: {} });
    // @ts-expect-error a time zone is only for cron
    defineSchedule({ lane: job, key: 'a', timing: { every: '1m', timeZone: 'UTC' }, payload: {} });
    // @ts-expect-error a timing is required
    defineSchedule({ lane: job, key: 'a', payload: {} });
    // @ts-expect-error an unknown option: every goes in timing
    defineSchedule({ lane: job, key: 'a', every: '1m', payload: {} });
    // @ts-expect-error an unknown catchUp value
    defineSchedule({ lane: job, key: 'a', timing: { every: '1m' }, catchUp: 'all', payload: {} });
    // @ts-expect-error an unknown overlap value
    defineSchedule({ lane: job, key: 'a', timing: { every: '1m' }, overlap: 'skip', payload: {} });
    // @ts-expect-error a payload is JSON
    defineSchedule({ lane: job, key: 'a', timing: { every: '1m' }, payload: { at: new Date() } });
    defineSchedule({ lane: syncOrder, key: 'a', timing: { every: '1h' }, payload: { orderId: 1 } });
    // @ts-expect-error a declared payload is required
    defineSchedule({ lane: syncOrder, key: 'a', timing: { every: '1m' } });
    // @ts-expect-error a declared payload is checked
    defineSchedule({ lane: syncOrder, key: 'a', timing: { every: '1m' }, payload: { orderId: '1' } });
    // The scheduled times of a timing, without a database
    expectTypeOf(nextScheduledTimes({ timing: { cron: '0 3 * * *' }, count: 3 })).toEqualTypeOf([new Date()]);

    // Options built apart, in a variable of the exported type: the whole input, or the options without the lane
    /** @type {import('@sqlane/core').ScheduleOptions<typeof syncOrder, { orderId: number, note?: string }>} */
    const perOrder = { lane: syncOrder, timing: { every: '1h' }, key: 'order-1', payload: { orderId: 1 } };

    defineSchedule(perOrder);
    /** @type {Omit<import('@sqlane/core').ScheduleOptions<import('@sqlane/core').LaneDefinition, any>, 'lane'>} */
    const untyped = { key: 'nightly', timing: { cron: '0 3 * * *' }, payload: { any: 'json' } };

    defineSchedule({ lane: defineLane({ name: 'untyped' }), ...untyped });
    /** @type {import('@sqlane/core').ScheduleOptions<typeof syncOrder, { orderId: number }>} */
    // @ts-expect-error with a payload type, the payload is required
    const withoutPayload = { lane: syncOrder, key: 'a', timing: { every: '1h' } };
    /** @type {import('@sqlane/core').ScheduleOptions} */
    // @ts-expect-error without a payload type too
    const untypedWithoutPayload = { lane: job, key: 'a', timing: { every: '1h' } };

    void [withoutPayload, untypedWithoutPayload];
    /** @type {Omit<import('@sqlane/core').ScheduleOptions<import('@sqlane/core').LaneDefinition<{ orderId: string }>,
     *     { orderId: string }>, 'lane'>} */
    const otherPayload = { key: 'other', timing: { every: '1h' }, payload: { orderId: '1' } };

    // @ts-expect-error the payload type of the options is not the one of the definition
    defineSchedule({ lane: syncOrder, ...otherPayload });

    /** @type {import('@sqlane/core').SqlaneSchedules} */
    const schedules = sqlane.schedules;
    const { schedules: [schedule], nextCursor } = await schedules.list({
        filter: { lane: [job, 'other'], definedIn: 'code' },
        pageSize: 10,
        includePayload: true,
    });

    /** @type {import('@sqlane/core').ScheduleListParams} */
    const laterFilters = {
        // The final types: these filters and the order are refused at run time until they ship
        filter: { labels: { team: 'billing' }, paused: true, minFailedJobsInARow: 1, minOverdue: '5m', firingProblem: 'no_runner' },
        orderBy: 'nextScheduledAt',
    };

    void laterFilters;
    // @ts-expect-error not an order of the schedules
    await schedules.list({ orderBy: 'createdAt' });

    expectTypeOf(nextCursor).toEqualTypeOf(/** @type {string | null} */ (null));
    expectTypeOf(schedule.nextScheduledAt).toEqualTypeOf(/** @type {Date | null} */ (null));
    expectTypeOf(schedule.lastScheduledAt).toEqualTypeOf(/** @type {Date | null} */ (null));
    expectTypeOf(schedule.definedIn).toEqualTypeOf(/** @type {'code' | 'database'} */ ('code'));
    expectTypeOf(schedule.timing.everyFrom).toEqualTypeOf(/** @type {Date | null} */ (null));
    expectTypeOf(schedule.paused).toBeBoolean();

    // The writes of database-defined schedules: one params object, `connection` required (a connection of the adapter)
    const created = await schedules.create({
        connection,
        schedule: { lane: syncOrder, key: 'user:5', timing: { cron: '0 8 * * *', timeZone: 'Asia/Kolkata' },
            payload: { orderId: 5 }, jitter: '1m', catchUp: 'none', overlap: 'prevent', labels: { team: 'x' } },
        ifExists: 'keep',
    });

    expectTypeOf(created).toEqualTypeOf(/** @type {import('@sqlane/core').ScheduleWriteResult} */ (anyValue()));
    expectTypeOf(created.outcome).toEqualTypeOf(/** @type {import('@sqlane/core').ScheduleWriteOutcome} */ ('created'));
    expectTypeOf(created.changedFields)
        .toEqualTypeOf(/** @type {import('@sqlane/core').ScheduleField[]} */ ([]));
    expectTypeOf(created.nextScheduledAt).toEqualTypeOf(/** @type {Date | null} */ (null));
    expectTypeOf(await schedules.createMany({ connection: mysqlPool, ifInvalid: 'report',
        schedules: [{ lane: syncOrder, key: 'a', timing: { every: '1h' }, payload: { orderId: 1 } }] }))
        .toEqualTypeOf(/** @type {import('@sqlane/core').ScheduleWriteResult[]} */ ([]));
    await schedules.upsert({ connection, schedule: { lane: job, key: 'a', timing: { every: '1h' }, payload: {} } });
    await schedules.upsertMany({ connection, schedules: [{ lane: job, key: 'a', timing: { every: '1h' }, payload: {} }] });
    // update: a lane name or definition; only the fields to change
    await schedules.update({ connection, schedule: { lane: 'build_report', key: 'a', payload: { any: 1 } },
        ifNotFound: 'report' });
    await schedules.update({ connection, schedule: { lane: syncOrder, key: 'a', payload: { orderId: 2 } } });
    await schedules.updateMany({ connection, schedules: [{ lane: syncOrder, key: 'a', jitter: null }],
        ifNotFound: 'report', ifInvalid: 'report' });
    // @ts-expect-error the connection is required
    await schedules.create({ schedule: { lane: job, key: 'a', timing: { every: '1h' }, payload: {} } });
    // @ts-expect-error a pg pool is not a connection of the mysql2 adapter
    await sqlane.schedules.create({ connection: pgPool, schedule: { lane: job, key: 'a', timing: { every: '1h' }, payload: {} } });
    // @ts-expect-error create takes a lane definition, not a name
    await schedules.create({ connection, schedule: { lane: 'build_report', key: 'a', timing: { every: '1h' }, payload: {} } });
    // @ts-expect-error the payload of the lane
    await schedules.create({ connection, schedule: { lane: syncOrder, key: 'a', timing: { every: '1h' }, payload: {} } });
    // @ts-expect-error create needs a timing
    await schedules.create({ connection, schedule: { lane: job, key: 'a', payload: {} } });
    // @ts-expect-error not a choice of create
    await schedules.create({ connection, schedule: { lane: job, key: 'a', timing: { every: '1h' }, payload: {} }, ifExists: 'replace' });
    // @ts-expect-error upsert has no ifExists
    await schedules.upsert({ connection, schedule: { lane: job, key: 'a', timing: { every: '1h' }, payload: {} }, ifExists: 'keep' });
    // The errors of the writes: the schedules they refer to
    /** @type {readonly { lane: string, key: string }[]} */
    const refs = [];

    expectTypeOf(new ScheduleAlreadyExistsError('', { schedules: [] }).schedules)
        .toEqualTypeOf(/** @type {readonly { lane: string, key: string, definedIn: 'code' | 'database' }[]} */ ([]));
    expectTypeOf(new ScheduleNotFoundError('', { schedules: refs }).schedules).toEqualTypeOf(refs);
    expectTypeOf(new ScheduleDefinedInCodeError('', { schedules: refs }).schedules).toEqualTypeOf(refs);
    expectTypeOf(new InvalidScheduleError('', { invalidFields: [] }).invalidFields)
        .toEqualTypeOf(/** @type {readonly import('@sqlane/core').InvalidScheduleField[]} */ ([]));
    // defineDatabaseScheduleFiring: a part of a mount
    runner.mount([defineDatabaseScheduleFiring({ lane: job })]);
    expectTypeOf(runner.getLaneStatus({ lane: job }).firesDatabaseSchedules).toBeBoolean();

    // get: by lane and key, or by definition; the payload type of a lane definition
    const one = await schedules.get({ schedule: { lane: syncOrder, key: 'a' } });

    expectTypeOf(one?.payload).toEqualTypeOf(/** @type {{ orderId: number, note?: string } | undefined} */ (undefined));
    expectTypeOf(await schedules.get({ schedule: { lane: 'build_report', key: 'daily' } }))
        .toEqualTypeOf(/** @type {import('@sqlane/core').ScheduleRecord<any> | null} */ (null));

    // sqlane.jobs: without a declared type the payload is any; the types are exported
    const read = await sqlane.jobs.get({ jobId: 'build_report:r1' });

    expectTypeOf(read).toEqualTypeOf(/** @type {import('@sqlane/core').JobRecord<any> | null} */ (null));
    /** @typedef {import('@sqlane/core').JobRecord['blockedOn']} BlockedOn */
    expectTypeOf(read?.blockedOn).toEqualTypeOf(/** @type {BlockedOn | undefined} */ (undefined));
    // A record refers to its lane: `lane`, not `name`
    expectTypeOf(read?.lane).toEqualTypeOf(/** @type {string | undefined} */ (undefined));
    // @ts-expect-error JobRecord has no failureLane: the definition of the process that fails the job decides
    void read?.failureLane;
    // @ts-expect-error JobRecord has no name: its lane is `lane`
    void read?.name;

    /** @type {import('@sqlane/core').JobFilter} */
    const filter = { lane: job, status: ['pending', 'blocked'] };
    /** @type {import('@sqlane/core').JobListParams} */
    const listParams = { filter, pageSize: 10, cursor: null, includePayload: undefined };
    /** @type {import('@sqlane/core').JobPage} */
    const page = await sqlane.jobs.list(listParams);
    /** @type {import('@sqlane/core').JobStatus[]} */
    const statuses = page.jobs.map(item => item.status);
    /** @type {import('@sqlane/core').SqlaneJobs} */
    const jobs = sqlane.jobs;

    void statuses;
    void jobs;
    expectTypeOf(page.nextCursor).toEqualTypeOf(/** @type {string | null} */ (null));
    expectTypeOf(page.jobs[0].lastError).toEqualTypeOf(/** @type {import('@sqlane/core').JobError | null} */ (null));
    expectTypeOf(/** @type {import('@sqlane/core').FailedJobPayload['error']} */ ({ name: '', message: '' }))
        .toEqualTypeOf(/** @type {import('@sqlane/core').JobError} */ ({ name: '', message: '' }));
    await sqlane.jobs.list({ filter: { lane: 'build_report', status: undefined }, cursor: undefined });
    // @ts-expect-error not a status
    await sqlane.jobs.list({ filter: { lane: 'build_report', status: 'done' } });
    // @ts-expect-error a list has the jobs of one name
    await sqlane.jobs.list({ filter: { status: 'failed' } });

    // The bulk methods: one object; a connection of the instance's adapter, required unless mode 'batches'; ids or
    // matching, not both
    /** @type {import('@sqlane/core').BulkResult} */
    const retried = await sqlane.jobs.retry({
        connection,
        jobIds: ['build_report:r1'],
        budget: 'one_more',
        includeAffectedJobIds: true,
    });

    expectTypeOf(retried.affectedJobIds).toEqualTypeOf(/** @type {string[] | undefined} */ (undefined));
    expectTypeOf(retried.ignoredJobs[0].reason)
        .toEqualTypeOf(/** @type {'not_found' | 'status' | 'no_payload'} */ ('status'));
    const rerun = await sqlane.jobs.rerun({ connection, matching: { lane: job, status: 'completed' } });

    expectTypeOf(rerun).toEqualTypeOf(/** @type {import('@sqlane/core').BulkResult} */ (retried));
    await sqlane.jobs.cancel({ mode: 'batches', matching: { lane: job, status: 'blocked' } });
    await sqlane.jobs.remove({ connection: mysqlPool, mode: 'atomic', matching: { lane: 'build_report' } });
    await sqlane.jobs.cancel({ connection: mysqlPool, jobIds: ['a'], ifIgnored: 'throw' });

    // keyStats: the keys, by type; top of them
    const keyPage = await sqlane.jobs.keyStats({ top: 10, type: 'concurrency', orderBy: 'held' });

    expectTypeOf(keyPage.truncated).toBeBoolean();

    for (const key of keyPage.keys) {
        switch (key.type) {
            case 'concurrency':
                // The limit's name and the key value: null for the limit without a key
                expectTypeOf({ limit: key.limit, key: key.key })
                    .toEqualTypeOf(/** @type {{ limit: string, key: string | null }} */ ({ limit: '', key: null }));
                expectTypeOf(key.max).toEqualTypeOf(/** @type {number | null} */ (null));
                expectTypeOf(key.oldestHeldAgeMs).toEqualTypeOf(/** @type {number | null} */ (null));
                break;
            case 'rate':
                expectTypeOf(key.key).toEqualTypeOf(/** @type {string | null} */ (null));
                expectTypeOf(key.nextStartInMs).toBeNumber();
                expectTypeOf(key.oldestBlockedAgeMs).toBeNumber();
                break;
            default:
                break;
        }
    }

    // @ts-expect-error not a type of key
    await sqlane.jobs.keyStats({ type: 'mutex' });
    // @ts-expect-error not an order
    await sqlane.jobs.keyStats({ orderBy: 'age' });
    /** @type {import('@sqlane/core').JobKeyStatsParams} */
    const keyStatsParams = { limit: heavy, top: 5 };
    /** @type {import('@sqlane/core').JobKeyStatsResult} */
    const keyResult = await sqlane.jobs.keyStats(keyStatsParams);

    void keyResult;
    // The limit filter: a definition of either type, or a name
    await sqlane.jobs.keyStats({ limit: github, type: 'rate' });
    await sqlane.jobs.keyStats({ limit: 'heavy', orderBy: 'held' });
    // @ts-expect-error a number limit: the page size is top
    await sqlane.jobs.keyStats({ limit: 5, top: 5 });
    // @ts-expect-error a key is not a limit
    await sqlane.jobs.keyStats({ limit: heavy.key('a'), top: 10 });
    // @ts-expect-error a key of a rate limit is not a limit
    await sqlane.jobs.keyStats({ limit: sms.cost(1), top: 10 });

    // KeyStats is the union of the contract, exactly
    expectTypeOf(/** @type {import('@sqlane/core').KeyStats} */ (/** @type {any} */ (null))).toEqualTypeOf(
        /** @type {{
         *     type: 'concurrency', limit: string, key: string | null, max: number | null, held: number,
         *     lingering: number, blocked: number, blockedTruncated: boolean, oldestBlockedAgeMs: number | null,
         *     oldestHeldAgeMs: number | null,
         * } | {
         *     type: 'rate', limit: string, key: string | null, blocked: number, blockedTruncated: boolean,
         *     oldestBlockedAgeMs: number, nextStartInMs: number,
         * }} */ (/** @type {any} */ (null)),
    );

    // lanes.stats: { lanes }; blocked apart from pending, and completed; an entry refers to a lane: its `lane`
    const { lanes: [stats] } = await sqlane.lanes.stats();

    expectTypeOf(stats.lane).toBeString();

    expectTypeOf(stats.blocked).toBeNumber();
    expectTypeOf(stats.completed).toBeNumber();
    expectTypeOf(stats.oldestDueAgeMs).toEqualTypeOf(/** @type {number | null} */ (null));
    expectTypeOf(stats.pausedGlobally).toBeBoolean();

    // The global pauses of lanes: by definition or name, with a required connection
    /** @type {import('@sqlane/core').LanePauseParams<import('mysql2/promise').Pool>} */
    const pauseParams = { connection: mysqlPool, lane: syncOrder };

    expectTypeOf(await sqlane.lanes.pauseGlobally(pauseParams)).toBeVoid();
    expectTypeOf(await sqlane.lanes.resumeGlobally({ connection, lane: 'build_report' })).toBeVoid();

    // The pauses of schedules: exactly one of schedule, schedules and matching; a reason
    /** @type {import('@sqlane/core').SchedulePauseParams<import('mysql2/promise').Pool>} */
    const schedulePause = { connection: mysqlPool, schedule: { lane: 'build_report', key: 'daily' }, reason: 'ops' };
    /** @type {import('@sqlane/core').ScheduleScope} */
    const tenant812 = { labels: { tenant: '812' }, definedIn: 'database' };

    expectTypeOf(await sqlane.schedules.pause(schedulePause)).toEqualTypeOf(
        /** @type {import('@sqlane/core').ScheduleBulkResult} */ (/** @type {any} */ (null)),
    );
    await sqlane.schedules.resume({ connection, schedules: [{ lane: job, key: 'daily' }], ifNotFound: 'report',
        reason: 'ops' });
    await sqlane.schedules.pause({ mode: 'batches', matching: { lane: job }, reason: 'incident' });
    await sqlane.schedules.pause({ connection, matching: tenant812, reason: 'billing' });

    const removed = await sqlane.schedules.remove({ connection, matching: tenant812, cancelWaitingJobs: true,
        allowCodeDefined: false });

    expectTypeOf(removed.cancelledJobCount).toBeNumber();
    expectTypeOf(removed.notFound).toEqualTypeOf(/** @type {{ lane: string, key: string }[]} */ ([]));
    // @ts-expect-error two selectors
    await sqlane.schedules.pause({ connection, schedule: { lane: job, key: 'a' }, matching: { lane: job }, reason: 'r' });
    // @ts-expect-error batches takes no connection
    await sqlane.schedules.pause({ connection, mode: 'batches', matching: { lane: job }, reason: 'r' });
    // @ts-expect-error a reason is required
    await sqlane.schedules.pause({ connection, schedule: { lane: job, key: 'a' } });
    // @ts-expect-error a schedule is its lane and key: the lane alone is "matching"
    await sqlane.schedules.pause({ connection, schedule: { lane: job }, reason: 'r' });
    // @ts-expect-error ifNotFound is for schedule and schedules
    await sqlane.schedules.remove({ connection, matching: { lane: job }, ifNotFound: 'report' });
    // @ts-expect-error matching needs lane or labels
    await sqlane.schedules.remove({ connection, matching: { definedIn: 'code' } });
    // @ts-expect-error a positional (schedule, options) call
    await sqlane.schedules.remove({ lane: 'build_report', key: 'daily' }, { connection });

    // runNow: a lane definition; moveToLane: to a definition
    const runNowResult = await sqlane.schedules.runNow({ connection, schedule: { lane: job, key: 'daily' } });

    expectTypeOf(runNowResult).toEqualTypeOf(/** @type {import('@sqlane/core').EnqueueResult} */ ({ id: '', created: true }));
    // @ts-expect-error runNow needs the lane definition: the job takes its options
    await sqlane.schedules.runNow({ connection, schedule: { lane: 'build_report', key: 'daily' } });
    expectTypeOf(await sqlane.schedules.moveToLane({ mode: 'batches', from: 'old_reports', to: job })).toEqualTypeOf(
        /** @type {import('@sqlane/core').MoveToLaneResult} */ (/** @type {any} */ (null)),
    );
    // @ts-expect-error to is a lane definition
    await sqlane.schedules.moveToLane({ connection, from: job, to: 'build_report' });
    // @ts-expect-error a lane is a definition or a name
    await sqlane.lanes.pauseGlobally({ connection, lane: 7 });
    // @ts-expect-error the connection is required
    await sqlane.lanes.pauseGlobally({ lane: 'build_report' });
    // @ts-expect-error a positional (lane, options) call
    await sqlane.lanes.resumeGlobally('build_report', { connection });
    // fairGroup: from the declared payload; a string, null or undefined
    const typedConvert = defineLane(/** @type {import('@sqlane/core').LaneOptions<{ queue: string }>} */ ({
        name: 'convert',
        fairGroup: context => context.payload.queue,
    }));

    // @ts-expect-error a fair group is a string, null or undefined
    defineLane({ name: 'convert', fairGroup: () => 42 });

    // fairGroupStats: the fair groups of a lane, top of them
    const groupPage = await sqlane.lanes.fairGroupStats({ lane: typedConvert, top: 10, orderBy: 'pending' });

    expectTypeOf(groupPage.truncated).toBeBoolean();
    expectTypeOf(groupPage.fairGroups[0].fairGroup).toEqualTypeOf(/** @type {string | null} */ (null));
    expectTypeOf(groupPage.fairGroups[0].oldestDueAgeMs).toEqualTypeOf(/** @type {number | null} */ (null));
    // @ts-expect-error not an order of the groups
    await sqlane.lanes.fairGroupStats({ lane: 'convert', orderBy: 'running' });
    // @ts-expect-error the lane is a named param
    await sqlane.lanes.fairGroupStats('convert');
    // @ts-expect-error limit is top
    await sqlane.lanes.fairGroupStats({ lane: 'convert', limit: 10 });
    expectTypeOf(runner.getLaneStatus({ lane: typedConvert }).claimsByFairGroup).toBeBoolean();

    // @ts-expect-error pauseGlobally() takes no duration
    await sqlane.lanes.pauseGlobally({ connection, lane: 'build_report', duration: '1h' });
    // @ts-expect-error stats() is lanes.stats()
    void sqlane.jobs.stats;

    // A mock of SqlaneJobs needs keyStats; one of SqlaneLanes, add and stats
    /** @type {import('@sqlane/core').SqlaneJobs} */
    // @ts-expect-error keyStats is missing
    const mockWithoutKeyStats = {
        get: anyMethod, list: anyMethod, retry: anyMethod, rerun: anyMethod, cancel: anyMethod, remove: anyMethod,
    };
    /** @type {import('@sqlane/core').SqlaneJobs} */
    const mock = {
        get: anyMethod,
        list: anyMethod,
        retry: anyMethod,
        rerun: anyMethod,
        cancel: anyMethod,
        remove: anyMethod,
        keyStats: anyMethod,
    };
    /** @type {import('@sqlane/core').SqlaneLanes} */
    const lanesMock = {
        stats: anyMethod,
        pauseGlobally: anyMethod,
        resumeGlobally: anyMethod,
        fairGroupStats: anyMethod,
    };

    void mockWithoutKeyStats;
    void mock;
    void lanesMock;
    /** @type {import('@sqlane/core').JobScope} */
    const scope = { replyLane: 'report_built' };
    /** @type {import('@sqlane/core').JobTargets} */
    const targets = { mode: 'batches', matching: scope };
    /** @type {import('@sqlane/core').BulkParams} */
    const bulkParams = { connection: mysqlPool, jobIds: ['a'], includeAffectedJobIds: true };
    /** @type {import('@sqlane/core').RetryParams} */
    const retryParams = { ...targets, budget: 'reset' };

    void bulkParams;
    void retryParams;
    // ifIgnored: with ids only ('report', the default, or 'throw')
    await sqlane.jobs.cancel({ ...targets });
    await sqlane.jobs.cancel({ connection, matching: scope });
    // @ts-expect-error a pg client is not a connection of the mysql2 adapter
    await sqlane.jobs.cancel({ connection: pgPool, jobIds: ['a'] });
    // @ts-expect-error the connection is required
    await sqlane.jobs.cancel({ jobIds: ['a'] });
    // @ts-expect-error the connection is required, also for matching
    await sqlane.jobs.remove({ matching: { lane: 'build_report' } });
    // @ts-expect-error a positional (selector, options) call
    await sqlane.jobs.cancel({ jobIds: ['a'] }, { connection });
    // @ts-expect-error ids or matching, not both
    await sqlane.jobs.cancel({ connection, jobIds: ['a'], matching: { lane: 'build_report' } });
    // @ts-expect-error ids or matching
    await sqlane.jobs.cancel({ connection });
    // @ts-expect-error matching needs a lane or a reply lane
    await sqlane.jobs.cancel({ connection, matching: { status: 'pending' } });
    // @ts-expect-error a filter is in matching
    await sqlane.jobs.remove({ connection, lane: 'build_report' });
    // @ts-expect-error mode 'batches' takes no connection: it runs on sqlane's own pool
    await sqlane.jobs.cancel({ connection, mode: 'batches', matching: { lane: 'build_report' } });
    // @ts-expect-error mode 'batches' takes matching, not ids
    await sqlane.jobs.cancel({ mode: 'batches', jobIds: ['a'] });
    // @ts-expect-error ifIgnored is for ids
    await sqlane.jobs.cancel({ connection, matching: { lane: 'build_report' }, ifIgnored: 'throw' });
    // @ts-expect-error budget is for retry
    await sqlane.jobs.cancel({ connection, jobIds: ['a'], budget: 'reset' });
    // @ts-expect-error budget is for retry: a rerun resets the attempts
    await sqlane.jobs.rerun({ connection, jobIds: ['a'], budget: 'reset' });
    // @ts-expect-error not a mode
    await sqlane.jobs.cancel({ connection, jobIds: ['a'], mode: 'fast' });
    expectTypeOf(new JobCancelledError().code).toEqualTypeOf(/** @type {'JOB_CANCELLED'} */ ('JOB_CANCELLED'));
    expectTypeOf(new JobRemovedError().code).toEqualTypeOf(/** @type {'JOB_REMOVED'} */ ('JOB_REMOVED'));
    expectTypeOf(new InvalidResultError('m', { cause: new Error('a') }).code).toEqualTypeOf(/** @type {'INVALID_RESULT'} */ ('INVALID_RESULT'));
    // The docs of an error: a string, read-only
    expectTypeOf(new JobCancelledError().docsUrl).toBeString();
    // @ts-expect-error docsUrl is read-only
    new JobRemovedError().docsUrl = 'https://example.com';
    // The details of a FatalJobError: as given; JSON in a JobError
    expectTypeOf(new FatalJobError('invalid', { details: { fields: ['a'] } }).details).toBeUnknown();
    void new FatalJobError('invalid', { details: 1n, cause: new Error('a') });
    expectTypeOf(/** @type {import('@sqlane/core').JobError} */ ({ name: '', message: '' }).details)
        .toEqualTypeOf(/** @type {import('@sqlane/core').JsonValue | undefined} */ (undefined));
    expectTypeOf(new IgnoredJobsError('m', { ignoredJobs: [] }).ignoredJobs).toEqualTypeOf(
        /** @type {readonly import('@sqlane/core').BulkResult['ignoredJobs'][number][]} */ ([]),
    );

    // The schedule of a job
    defineHandler({
        lane: job,
        handler: ({ job: info }) => {
            expectTypeOf(info.schedule).toEqualTypeOf(/** @type {import('@sqlane/core').JobSchedule | null} */ (null));
            expectTypeOf(info.schedule?.addedBy)
                .toEqualTypeOf(/** @type {'scheduled_time' | 'run_now' | undefined} */ (undefined));
        },
    });
    /** @type {import('@sqlane/core').JobInfo} */
    // @ts-expect-error schedule is required in a context built by hand
    const builtByHand = {
        id: 'a', lane: 'a', attempt: 1, maxAttempts: 1, enqueuedAt: new Date(), globalConcurrencyLimits: [],
        runAt: new Date(), startedAt: new Date(),
    };
    /** @type {import('@sqlane/core').JobInfo} */
    // @ts-expect-error runAt is required in a context built by hand
    const withoutRunAt = {
        id: 'a', lane: 'a', attempt: 1, maxAttempts: 1, enqueuedAt: new Date(), globalConcurrencyLimits: [],
        schedule: null, startedAt: new Date(),
    };
    /** @type {import('@sqlane/core').JobInfo} */
    // @ts-expect-error startedAt is required in a context built by hand
    const withoutStartedAt = {
        id: 'a', lane: 'a', attempt: 1, maxAttempts: 1, enqueuedAt: new Date(), globalConcurrencyLimits: [],
        schedule: null, runAt: new Date(),
    };
    const claimedBase = {
        type: /** @type {const} */ ('claimed'), jobId: 'a', lane: 'a', attempt: 1, fairGroup: null, schedule: null,
    };
    /** @type {import('@sqlane/core').SqlaneEvent} */
    // @ts-expect-error a claimed event built by hand needs runAt
    const claimedWithoutRunAt = { ...claimedBase, enqueuedAt: new Date(), startedAt: new Date() };
    /** @type {import('@sqlane/core').SqlaneEvent} */
    // @ts-expect-error a claimed event built by hand needs enqueuedAt
    const claimedWithoutEnqueuedAt = { ...claimedBase, runAt: new Date(), startedAt: new Date() };
    /** @type {import('@sqlane/core').SqlaneEvent} */
    // @ts-expect-error a claimed event built by hand needs startedAt
    const claimedWithoutStartedAt = { ...claimedBase, runAt: new Date(), enqueuedAt: new Date() };
    /** @type {import('@sqlane/core').SqlaneEvent} */
    const claimedEvent = { ...claimedBase, runAt: new Date(), enqueuedAt: new Date(), startedAt: new Date() };
    /** @type {import('@sqlane/core').JobInfo} */
    const complete = {
        id: 'a', lane: 'a', attempt: 1, maxAttempts: 1, enqueuedAt: new Date(), globalConcurrencyLimits: [],
        schedule: null, runAt: new Date(), startedAt: new Date(), fairGroup: null,
    };

    void builtByHand;
    void withoutRunAt;
    void withoutStartedAt;
    void complete;
    void claimedWithoutRunAt;
    void claimedWithoutEnqueuedAt;
    void claimedWithoutStartedAt;
    void claimedEvent;
    defineHandler({
        lane: job,
        handler: ({ job: info }) => {
            expectTypeOf(info.runAt).toEqualTypeOf(new Date());
            expectTypeOf(info.startedAt).toEqualTypeOf(new Date());
        },
    });

    // jobs.list: the jobs of one schedule, by its key, with the lane
    expectTypeOf((await sqlane.jobs.list({ filter: { lane: job, scheduleKey: 'daily' } })).jobs[0].schedule)
        .toEqualTypeOf(/** @type {import('@sqlane/core').JobSchedule | null} */ (null));
    /** @type {import('@sqlane/core').JobFilter} */
    const bySchedule = { lane: 'build_report', scheduleKey: 'daily' };

    void bySchedule;
    // @ts-expect-error scheduleKey needs the lane
    await sqlane.jobs.list({ filter: { replyLane: 'done', scheduleKey: 'daily' } });

    // The event of a slot
    createSqlane({
        adapter: mysql2Adapter(mysqlPool, { dialect: 'mysql' }),
        onEvent: (event) => {
            if (event.type === 'claimed') {
                expectTypeOf(event.runAt).toEqualTypeOf(new Date());
                expectTypeOf(event.enqueuedAt).toEqualTypeOf(new Date());
                expectTypeOf(event.startedAt).toEqualTypeOf(new Date());
            }

            if (event.type === 'reply_not_added') {
                expectTypeOf(event.replyLane).toBeString();
                expectTypeOf(event.error).toBeUnknown();
                expectTypeOf(event.fairGroup).toEqualTypeOf(/** @type {string | null} */ (null));
                expectTypeOf(event.attempt).toBeNumber();
            }

            if (event.type === 'completed') {
                expectTypeOf(event.schedule)
                    .toEqualTypeOf(/** @type {import('@sqlane/core').JobSchedule | null} */ (null));
            }

            if (event.type === 'schedule_fired') {
                expectTypeOf(event.lane).toBeString();
                expectTypeOf(event.scheduleKey).toBeString();
                expectTypeOf(event.scheduledAt).toEqualTypeOf(new Date());
                expectTypeOf(event.jobId).toEqualTypeOf(/** @type {string | null} */ (null));
                expectTypeOf(event.late).toBeBoolean();
            }

            if (event.type === 'schedule_job_not_added') {
                expectTypeOf(event.lane).toBeString();
                expectTypeOf(event.scheduleKey).toBeString();
                expectTypeOf(event.scheduledAt).toEqualTypeOf(new Date());
                expectTypeOf(event.failedTriesInARow).toBeNumber();
                expectTypeOf(event.error).toEqualTypeOf(/** @type {import('@sqlane/core').JobError} */ (
                    /** @type {any} */ (null)));
            }

            if (event.type === 'failed') {
                expectTypeOf(event.failedJobsInARow).toEqualTypeOf(/** @type {number | null} */ (null));
            }
        },
    });

    // close, drain
    await sqlane.close({ deadline: '30s', mode: 'release', exitsBy: '1m' });
    await runner.close({ deadline: '30s' });
    // @ts-expect-error an unknown close mode
    await sqlane.close({ mode: 'kill' });
    expectTypeOf(await runner.drain()).toEqualTypeOf({ completed: 0, retried: 0, failed: 0 });
    // @ts-expect-error drain() is a method of the runner
    void sqlane.drain;
}
