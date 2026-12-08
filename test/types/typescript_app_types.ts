// Type tests of the one-object calls and the public type names: usage scenarios and the cases that must not compile,
// as a TypeScript app writes them. Checked by tsc (pnpm typecheck), never run.
import type { Pool } from 'pg';
import { expectTypeOf } from 'vitest';
import {
    ClosedError,
    ConfigError,
    FatalJobError,
    IgnoredJobsError,
    InvalidParamsError,
    InvalidScheduleError,
    InvalidStateError,
    RateLimitedError,
    RetryJobError,
    ScheduleAlreadyExistsError,
    ScheduleDefinedInCodeError,
    ScheduleNotFoundError,
    SchemaNotReadyError,
    SqlaneError,
    createRunner,
    createSqlane,
    defineConcurrencyLimit,
    defineDatabaseScheduleFiring,
    defineHandler,
    defineLane,
    defineRateLimit,
    defineSchedule,
} from '@sqlane/core';
import type {
    FatalJobErrorOptions,
    MigrationStatus,
    Runner,
    Sqlane,
    IgnoredJobsErrorOptions,
    InvalidScheduleErrorOptions,
    RateLimitedErrorOptions,
    RetryJobErrorOptions,
    ScheduleAlreadyExistsErrorOptions,
    ScheduleDefinedInCodeErrorOptions,
    ScheduleNotFoundErrorOptions,
    SchemaNotReadyErrorOptions,
    SchemaNotReadyReason,
    SqlaneErrorCode,
    Adapter,
    AdapterSettings,
    BlockedOn,
    BulkIgnoredJob,
    EnqueueResult,
    JobConcurrencyLimit,
    JobInfo,
    JobRateLimit,
    JobRecord,
    KeyStats,
    LaneStats,
    LaneStatsResult,
    CloseParams,
    DeclaredPayload,
    ErrorEvent,
    ErrorOperation,
    Executor,
    ExponentialBackoff,
    FixedBackoff,
    JobEvent,
    Logger,
    LaneDefinition,
    ListBackoff,
    LogFn,
    NextScheduledTimesParams,
    RateLimitKeyOptions,
    RunnerDrainParams,
    ScheduleGetParams,
    ScheduleRemoveResult,
    ScheduleUpdateManyParams,
    ScheduleUpdateParams,
    SchemaDropParams,
    SchemaDropResult,
    SchemaIssue,
    SchemaMigrateParams,
    SchemaMigrateResult,
    SchemaRollbackParams,
    SchemaRollbackResult,
    SqlaneEvent,
    SqlaneLanes,
    EnqueueManyJob,
    EnqueueManyParams,
    EnqueueParams,
    EnqueueSettings,
    ForwardedReply,
    ForwardReplyParams,
    HandlerContext,
    JobSettings,
    JsonValue,
    PayloadField,
    ReplyPayload,
    // @ts-expect-error internal (src/internal_types.js): index.js re-exports every typedef of types.js, no other
    IsAny,
    RunnerGetLaneStatusParams,
    RunnerGetScheduleStatusParams,
    RunnerLaneStatus,
    RunnerPauseParams,
    RunnerScheduleStatus,
    ScheduleDefinition,
    ScheduleRef,
    BulkParams,
    JobGetParams,
    JobListParams,
    JobPage,
    JobTargets,
    RetryParams,
    ScheduleListParams,
    SchedulePage,
    ScheduleRecord,
    ConcurrencyLimit,
    FairGroupStats,
    JobKeyStatsParams,
    JobKeyStatsResult,
    LaneFairGroupStatsParams,
    LaneFairGroupStatsResult,
    RateLimit,
    DatabaseScheduleFiring,
    DatabaseScheduleFiringOptions,
    Handler,
    HandlerOptions,
    HandlerSettings,
    LaneHandler,
    RunnerOptions,
    ScheduleCreateManyParams,
    ScheduleCreateParams,
    HandlerPayload,
    ScheduleOptions,
    ScheduleRunNowParams,
    ScheduleUpsertManyParams,
    ScheduleUpsertParams,
    ScheduleWriteResult,
} from '@sqlane/core';
import {
    knexAdapter,
    // @ts-expect-error an internal of the adapter: not exported
    knexDriverOf,
} from '@sqlane/core/adapter-knex';
import type {
    KnexAdapterOptions,
    KnexConnection,
    // @ts-expect-error an internal of the adapter: not exported
    ToExecutor,
    // @ts-expect-error from the root only
    Executor as KnexExecutor,
} from '@sqlane/core/adapter-knex';
import type {
    KyselyAdapterOptions,
    // @ts-expect-error from the root only
    Executor as KyselyExecutor,
} from '@sqlane/core/adapter-kysely';
import type { EntityManagerLike, MikroOrmAdapterOptions, MikroOrmConnection } from '@sqlane/core/adapter-mikro-orm';
import type { Mysql2AdapterOptions } from '@sqlane/core/adapter-mysql2';
import type { PgAdapterOptions } from '@sqlane/core/adapter-pg';
import type { PrismaAdapterOptions, PrismaClientLike, PrismaConnection } from '@sqlane/core/adapter-prisma';
import type {
    TypeOrmAdapterOptions,
    // @ts-expect-error an internal of the adapter: not exported
    StructuredResult,
    // @ts-expect-error an internal of the adapter: not exported
    ManagerLike,
    // @ts-expect-error an internal of the adapter: not exported
    QueryRunnerLike,
} from '@sqlane/core/adapter-typeorm';

// Every SqlaneError code narrows in a switch; the classes of a schema that is not ready and of a call order
export function errorCodes(caught: unknown) {
    if (caught instanceof SchemaNotReadyError) {
        expectTypeOf(caught.reason).toEqualTypeOf<'missing_migrations' | 'unknown_migrations'>();
        expectTypeOf(caught.code).toEqualTypeOf<'SCHEMA_NOT_READY'>();
    }

    if (caught instanceof ClosedError) {
        expectTypeOf(caught).toExtend<InvalidStateError>();
        expectTypeOf(caught.code).toEqualTypeOf<'CLOSED'>();
    }

    if (caught instanceof InvalidStateError) {
        expectTypeOf(caught.code).toEqualTypeOf<'INVALID_STATE' | 'CLOSED'>();
    }

    if (caught instanceof SqlaneError) {
        expectTypeOf(caught.code).toEqualTypeOf<SqlaneErrorCode>();

        switch (caught.code) {
            case 'PAYLOAD_TOO_LARGE':
            case 'INVALID_PARAMS':
            case 'SCHEMA_NOT_READY':
            case 'INVALID_STATE':
            case 'CLOSED':
            case 'CONFIG':
                break;
            // @ts-expect-error not a code
            case 'NOPE':
                break;
            default:
                break;
        }
    }

    if (caught instanceof ConfigError) {
        expectTypeOf(caught.code).toEqualTypeOf<'CONFIG'>();
    }

    if (caught instanceof InvalidParamsError) {
        expectTypeOf(caught.code).toEqualTypeOf<'INVALID_PARAMS'>();
        expectTypeOf(caught).toExtend<SqlaneError>();
    }
}

// The codes of the other classes are literal too
export function literalCodes() {
    expectTypeOf(new FatalJobError('m').code).toEqualTypeOf<'FATAL_JOB'>();
    expectTypeOf(new RetryJobError('m', { delay: '1s' }).code).toEqualTypeOf<'RETRY_JOB'>();
    expectTypeOf(new IgnoredJobsError('m', { ignoredJobs: [] }).code).toEqualTypeOf<'IGNORED_JOBS'>();
    expectTypeOf(new RateLimitedError({ retryAfter: '1s' }).code).toEqualTypeOf<'RATE_LIMITED'>();
    expectTypeOf(new InvalidScheduleError('m', { invalidFields: [] }).code).toEqualTypeOf<'INVALID_SCHEDULE'>();
    expectTypeOf(new SqlaneError('CONFIG', 'm').code).toEqualTypeOf<SqlaneErrorCode>();
    // @ts-expect-error a code of its own is not a SqlaneErrorCode
    void new SqlaneError('MY_CODE', 'm');
}

// `code` and `reason` are readonly
export function readonlyFields(caught: SqlaneError, notReady: SchemaNotReadyError, config: ConfigError) {
    // @ts-expect-error readonly
    caught.code = 'CONFIG';
    // @ts-expect-error readonly
    config.code = 'CONFIG';
    // @ts-expect-error readonly
    notReady.reason = 'unknown_migrations';
}

// A 429 with a message of its own; the options alone generate the message
export function rateLimitedMessage() {
    const erpRate = defineRateLimit({ name: 'erp', max: 100, per: '1m' });

    void new RateLimitedError('ERP returned 429', { retryAfter: 1000, limit: erpRate.key('t', { cost: 2 }) });
    void new RateLimitedError({ retryAfter: '30s', limit: erpRate });
    // @ts-expect-error the options are required
    void new RateLimitedError('ERP returned 429');
}

// The options of the constructors have names
export function constructorOptions() {
    const reason: SchemaNotReadyReason = 'unknown_migrations';
    const notReady: SchemaNotReadyErrorOptions = { reason, cause: new Error('42P01') };

    void new SchemaNotReadyError('not migrated', notReady);
    // @ts-expect-error the reason is required
    void new SchemaNotReadyError('not migrated', { cause: new Error('42P01') });
    // @ts-expect-error not a reason
    void new SchemaNotReadyError('not migrated', { reason: 'missing_tables' });

    const rateLimited: RateLimitedErrorOptions = { retryAfter: '1s' };
    const ignored: IgnoredJobsErrorOptions = { ignoredJobs: [{ jobId: 'a', reason: 'not_found' }] };
    const fatal: FatalJobErrorOptions = { details: { fields: ['email'] } };
    const retry: RetryJobErrorOptions = { delay: '1m' };
    const invalid: InvalidScheduleErrorOptions = { invalidFields: [] };
    const exists: ScheduleAlreadyExistsErrorOptions = { schedules: [{ lane: 'a', key: 'k', definedIn: 'code' }] };
    const notFound: ScheduleNotFoundErrorOptions = { schedules: [{ lane: 'a', key: 'k' }] };
    const inCode: ScheduleDefinedInCodeErrorOptions = { schedules: [{ lane: 'a', key: 'k' }], cause: new Error('x') };

    void new RateLimitedError(rateLimited);
    void new IgnoredJobsError('m', ignored);
    void new FatalJobError('m', fatal);
    void new RetryJobError('m', retry);
    void new InvalidScheduleError('m', invalid);
    void new ScheduleAlreadyExistsError('m', exists);
    void new ScheduleNotFoundError('m', notFound);
    void new ScheduleDefinedInCodeError('m', inCode);
}

// start() rejects only for a schema that is behind; the status, field by field, tells a newer schema;
// unknown_migrations comes from rollback() and drop()
export async function schemaNotReady(sqlane: Sqlane<unknown>, runner: Runner) {
    try {
        await runner.start();
    } catch (error) {
        if (error instanceof SchemaNotReadyError) {
            expectTypeOf(error.reason).toEqualTypeOf<SchemaNotReadyReason>();
        }

        throw error;
    }

    const status = await sqlane.schema.getMigrationStatus();

    expectTypeOf(status).toEqualTypeOf<MigrationStatus>();
    expectTypeOf(status).toEqualTypeOf<{
        ok: boolean;
        missingRequired: string[];
        missingOptional: string[];
        unknownApplied: string[];
    }>();

    const { ok, missingRequired, unknownApplied } = status;

    if (!ok) {
        throw new Error(`not migrated: ${missingRequired.join(', ')}`);
    }

    try {
        await sqlane.schema.drop();
    } catch (error) {
        if (error instanceof SchemaNotReadyError && error.reason === 'unknown_migrations') {
            return unknownApplied;
        }

        throw error;
    }

    return [];
}

// The 28 operations that src/ emits
type Operations28 = 'after_commit' | 'backoff' | 'delete_expired_jobs' | 'dispatch' | 'drain' | 'error_details'
    | 'failure_job' | 'fold_schedule_ends' | 'hint_listen' | 'hint_message' | 'hint_publish' | 'hint_unsubscribe'
    | 'mark_timed_out' | 'progress_value' | 'progress_write' | 'read_payloads' | 'recover_stale_jobs' | 'release'
    | 'renew_leases' | 'reply_job' | 'resume' | 'run_job' | 'schedule_defined_in_database' | 'schedule_fire'
    | 'server_check' | 'start_job' | 'unblock' | 'write_result';

// The operation of an error event is a union of 28 names; a default branch still compiles
export function errorOperations(event: SqlaneEvent) {
    expectTypeOf<ErrorEvent['operation']>().toEqualTypeOf<ErrorOperation>();
    expectTypeOf<ErrorOperation>().toEqualTypeOf<Operations28>();

    if (event.type === 'error') {
        switch (event.operation) {
            case 'server_check':
            case 'schedule_fire':
                return 'retried';
            // @ts-expect-error not an operation
            case 'hint':
                return null;
            default:
                return event.operation;
        }
    }

    // The job events have a name
    if (event.type === 'completed') {
        expectTypeOf(event).toExtend<JobEvent>();
    }

    return null;
}

// SqlaneLanes keeps its connection type
export async function lanesOfAPool(sqlane: Sqlane<Pool>, pool: Pool) {
    const lanes: SqlaneLanes<Pool> = sqlane.lanes;

    expectTypeOf(sqlane.lanes).toEqualTypeOf<SqlaneLanes<Pool>>();
    await lanes.pauseGlobally({ connection: pool, lane: 'reports' });
    // @ts-expect-error a connection of another type
    await lanes.pauseGlobally({ connection: 'pool', lane: 'reports' });
}

// The named parameter and result types
export async function namedTypes(
    sqlane: Sqlane<Pool>,
    runner: Runner,
    pool: Pool,
    lane: LaneDefinition<{ id: string }>,
) {
    const migrate: SchemaMigrateParams = { targetVersion: '12.0.0', lockTimeout: '1m' };
    const rollback: SchemaRollbackParams = { targetVersion: '11.0.0' };
    const drop: SchemaDropParams = {};
    const drain: RunnerDrainParams = { timeout: '5s', includeDelayed: true };
    const close: CloseParams = { deadline: '10s', mode: 'release', exitsBy: '1m' };

    expectTypeOf(await sqlane.schema.migrate(migrate)).toEqualTypeOf<SchemaMigrateResult>();
    expectTypeOf(await sqlane.schema.rollback(rollback)).toEqualTypeOf<SchemaRollbackResult>();
    expectTypeOf(await sqlane.schema.drop(drop)).toEqualTypeOf<SchemaDropResult>();
    expectTypeOf<SchemaMigrateResult>().toEqualTypeOf<{ applied: string[] }>();
    expectTypeOf<SchemaRollbackResult>().toEqualTypeOf<{ reverted: string[] }>();
    expectTypeOf<SchemaDropResult>().toEqualTypeOf<{ dropped: string[] }>();
    await runner.drain(drain);
    await runner.close(close);
    await sqlane.close(close);
    // @ts-expect-error rollback needs targetVersion
    void ({} satisfies SchemaRollbackParams);

    const get: ScheduleGetParams<typeof lane> = { schedule: { lane, key: 'nightly' } };
    const update: ScheduleUpdateParams<Pool> = { connection: pool, schedule: { lane: 'reports', key: 'k', labels: {} } };
    const updateMany: ScheduleUpdateManyParams<Pool, typeof lane> = {
        connection: pool,
        schedules: [{ lane, key: 'k', payload: { id: 'r' } }],
        ifNotFound: 'report',
        ifInvalid: 'report',
    };

    expectTypeOf((await sqlane.schedules.get(get))?.payload).toEqualTypeOf<{ id: string } | undefined>();
    await sqlane.schedules.update(update);
    await sqlane.schedules.updateMany(updateMany);

    const removed = await sqlane.schedules.remove({ connection: pool, schedule: { lane, key: 'k' } });

    expectTypeOf(removed).toEqualTypeOf<ScheduleRemoveResult>();
    expectTypeOf(removed.cancelledJobCount).toEqualTypeOf<number>();
}

// Exported names of the parts of other types: a blocked job's cause, an ignored job, a schema issue, the backoffs
export function nowExported(blockedOn: BlockedOn, ignored: BulkIgnoredJob, issue: SchemaIssue, log: LogFn) {
    const backoffs: [ExponentialBackoff, FixedBackoff, ListBackoff] = [
        { type: 'exponential', delay: '1s', maxDelay: '1m' },
        { type: 'fixed', delay: '5s' },
        { type: 'list', delays: ['1s', '1m'] },
    ];
    const next: NextScheduledTimesParams = { timing: { every: '1h' }, count: 3, after: new Date() };
    const keyOptions: RateLimitKeyOptions = { cost: 2 };
    const declared: DeclaredPayload<LaneDefinition<{ id: string }>> = { id: 'r' };

    expectTypeOf(ignored.jobId).toEqualTypeOf<string>();
    expectTypeOf(issue).toExtend<string>();
    expectTypeOf(blockedOn.type).toEqualTypeOf<'concurrency' | 'rate'>();
    log({ backoffs, next, keyOptions, declared }, 'named');
}

// AdapterSettings in every <Lib>AdapterOptions; the connection types of Prisma and MikroORM;
// Adapter and Executor from the root (opaque)
export function adapterTypes(adapter: Adapter<Pool>, executor: Executor) {
    expectTypeOf<PgAdapterOptions>().toExtend<AdapterSettings<'postgres'>>();
    expectTypeOf<Mysql2AdapterOptions>().toExtend<AdapterSettings<'mysql' | 'mariadb'>>();
    expectTypeOf<KnexAdapterOptions>().toExtend<AdapterSettings>();
    expectTypeOf<KyselyAdapterOptions>().toEqualTypeOf<AdapterSettings>();
    expectTypeOf<TypeOrmAdapterOptions>().toEqualTypeOf<AdapterSettings>();
    expectTypeOf<PrismaAdapterOptions>().toEqualTypeOf<AdapterSettings>();
    expectTypeOf<MikroOrmAdapterOptions>().toExtend<AdapterSettings>();
    expectTypeOf<PrismaConnection>().toEqualTypeOf<PrismaClientLike>();
    expectTypeOf<MikroOrmConnection>().toEqualTypeOf<EntityManagerLike>();
    expectTypeOf<AdapterSettings>().toEqualTypeOf<{
        dialect: 'mysql' | 'mariadb' | 'postgres';
        allowUnsupportedDbVersion?: boolean;
        allowUnsupportedDbConfiguration?: boolean;
    }>();

    const settings: AdapterSettings<'postgres'> = { dialect: 'postgres', allowUnsupportedDbVersion: true };
    // @ts-expect-error pg takes only 'postgres'
    const mysql: PgAdapterOptions = { dialect: 'mysql' };
    const knexConnection: KnexConnection | null = null;

    void [adapter, executor, settings, mysql, knexConnection, knexAdapter];
    void [knexDriverOf, {} as ToExecutor, {} as KnexExecutor, {} as KyselyExecutor, {} as StructuredResult,
        {} as ManagerLike, {} as QueryRunnerLike];
}

// The outputs: attemptsMade; a limit key as { limit, key } everywhere; lanes.stats()
// → { lanes }; runNow → EnqueueResult
export async function outputs(
    sqlane: Sqlane<Pool>,
    pool: Pool,
    syncOrder: LaneDefinition<{ tenantId: string }>,
    info: JobInfo,
) {
    const page = await sqlane.jobs.list({ filter: { lane: syncOrder, status: 'failed' }, includePayload: true });

    for (const job of page.jobs) {
        expectTypeOf(job.attemptsMade).toEqualTypeOf<number>();
    }

    expectTypeOf<JobRecord['attemptsMade']>().toEqualTypeOf<number>();

    const job = await sqlane.jobs.get<{ tenantId: string }>({ jobId: 'sync_order:acme' });

    if (job?.blockedOn?.type === 'concurrency') {
        expectTypeOf(job.blockedOn).toEqualTypeOf<{ type: 'concurrency'; limit: string; key: string | null }>();
    } else if (job?.blockedOn?.type === 'rate') {
        expectTypeOf(job.blockedOn).toEqualTypeOf<{ type: 'rate'; limit: string; key: string | null }>();
    }

    expectTypeOf(job!.globalConcurrencyLimits).toEqualTypeOf<readonly JobConcurrencyLimit[]>();
    expectTypeOf(job!.globalRateLimits).toEqualTypeOf<readonly JobRateLimit[]>();
    expectTypeOf(info.globalConcurrencyLimits).toEqualTypeOf<readonly JobConcurrencyLimit[]>();
    expectTypeOf<JobConcurrencyLimit>().toEqualTypeOf<{ limit: string; key: string | null; max: number }>();
    expectTypeOf<JobRateLimit>().toEqualTypeOf<{
        limit: string;
        key: string | null;
        max: number;
        per: number;
        burst: number;
        cost: number;
    }>();

    const { keys } = await sqlane.jobs.keyStats({ type: 'concurrency', top: 10 });

    for (const row of keys) {
        if (row.type === 'concurrency') {
            expectTypeOf(row.limit).toEqualTypeOf<string>();
            expectTypeOf(row.key).toEqualTypeOf<string | null>(); // 'acme': no parsing
        }
    }

    expectTypeOf<KeyStats['key']>().toEqualTypeOf<string | null>();

    const stats = await sqlane.lanes.stats();
    const { lanes: [first] } = stats;

    expectTypeOf(stats).toEqualTypeOf<LaneStatsResult>();
    expectTypeOf(stats.lanes).toEqualTypeOf<LaneStats[]>();
    expectTypeOf(first!.lane).toEqualTypeOf<string>();
    // @ts-expect-error lanes.stats() returns { lanes }, not an array
    void stats.map(row => row.lane);

    const ran = await sqlane.schedules.runNow({ connection: pool, schedule: { lane: syncOrder, key: 'nightly' } });

    expectTypeOf(ran).toEqualTypeOf<EnqueueResult>();
    expectTypeOf(ran.id).toEqualTypeOf<string>();
}

type Connection = { query(sql: string): Promise<unknown> };

const sendWelcome = defineLane<{ userId: number }>({ name: 'send_welcome' });
const renderInvoice = defineLane<{ invoiceId: string }, { url: string }>({ name: 'render_invoice' });
const invoiceRendered = defineLane<ReplyPayload<{ url: string }, { orderId: number }>>({ name: 'invoice_rendered' });
const nightlyCleanup = defineLane({ name: 'nightly_cleanup' });

// enqueue and enqueueMany take one flat object; connection and payload required
export async function enqueueFamily(sqlane: Sqlane<Connection>, pool: Connection, client: Connection) {
    const userId = 1;
    const invoiceId = 'i1';
    const orderId = 7;
    const { id, created } = await sqlane.enqueue({
        connection: client,
        lane: sendWelcome,
        payload: { userId },
        dedupeKey: `welcome-${userId}`,
    });

    expectTypeOf(id).toEqualTypeOf<string>();
    expectTypeOf(created).toEqualTypeOf<boolean>();
    await sqlane.enqueue({
        connection: client,
        lane: renderInvoice,
        payload: { invoiceId },
        delay: '10s',
        replyTo: { lane: invoiceRendered, correlation: { orderId } },
    });
    await sqlane.enqueue({ connection: pool, lane: nightlyCleanup, payload: {} }); // no payload type: still required

    const users = [{ id: 1 }, { id: 2 }];
    const results = await sqlane.enqueueMany({
        connection: pool,
        lane: sendWelcome,
        jobs: users.map(user => ({ payload: { userId: user.id }, dedupeKey: `welcome-${user.id}`, maxAttempts: 5 })),
    });

    expectTypeOf(results).toEqualTypeOf<EnqueueResult[]>();
    // @ts-expect-error wrong payload type
    await sqlane.enqueue({ connection: pool, lane: sendWelcome, payload: { userId: 'x' } });
    // @ts-expect-error payload required (typed lane)
    await sqlane.enqueue({ connection: pool, lane: sendWelcome });
    // @ts-expect-error payload required (untyped lane too)
    await sqlane.enqueue({ connection: pool, lane: nightlyCleanup });
    // @ts-expect-error a Date is not JSON
    await sqlane.enqueue({ connection: pool, lane: nightlyCleanup, payload: { at: new Date() } });
    // @ts-expect-error delay with runAt
    await sqlane.enqueue({ connection: pool, lane: sendWelcome, payload: { userId }, delay: '1s', runAt: new Date() });
    // @ts-expect-error unknown option
    await sqlane.enqueue({ connection: pool, lane: sendWelcome, payload: { userId }, dedupKey: 'x' });
    // @ts-expect-error connection of another type
    await sqlane.enqueue({ connection: 'nope', lane: sendWelcome, payload: { userId } });
    // @ts-expect-error connection required
    await sqlane.enqueue({ lane: sendWelcome, payload: { userId } });
    // @ts-expect-error a positional call
    await sqlane.enqueue(pool, sendWelcome, { userId });
    // @ts-expect-error a positional call of enqueueMany
    await sqlane.enqueueMany(pool, sendWelcome, [{ payload: { userId } }]);
    // @ts-expect-error mode is not an enqueue key
    await sqlane.enqueue({ connection: pool, lane: nightlyCleanup, payload: {}, mode: 'batches' });
    // @ts-expect-error jobs is not an enqueue key
    await sqlane.enqueue({ connection: pool, lane: nightlyCleanup, payload: {}, jobs: [] });
    const noCorrelation = { lane: invoiceRendered };
    const otherR = { lane: invoiceRendered, correlation: { orderId } };

    // @ts-expect-error correlation required
    await sqlane.enqueue({ connection: pool, lane: renderInvoice, payload: { invoiceId }, replyTo: noCorrelation });
    // @ts-expect-error reply lane of another R
    await sqlane.enqueue({ connection: pool, lane: sendWelcome, payload: { userId }, replyTo: otherR });
    // @ts-expect-error item payload wrong
    await sqlane.enqueueMany({ connection: pool, lane: sendWelcome, jobs: [{ payload: { userId: 'x' } }] });
    // @ts-expect-error item without payload
    await sqlane.enqueueMany({ connection: pool, lane: nightlyCleanup, jobs: [{}] });
    await sqlane.enqueueMany({
        connection: pool,
        lane: sendWelcome,
        // @ts-expect-error per-item lane is not a key
        jobs: [{ lane: sendWelcome, payload: { userId } }],
    });

    const options = { delay: '1s' };

    // @ts-expect-error an item key options: the settings sit beside payload
    await sqlane.enqueueMany({ connection: pool, lane: sendWelcome, jobs: [{ payload: { userId }, options }] });

    // An item spreads into an enqueue call; a pre-built params object
    const item: EnqueueManyJob<typeof sendWelcome> = { payload: { userId: 3 }, maxAttempts: 5 };
    const params: EnqueueParams<Connection, typeof sendWelcome> = {
        connection: pool,
        lane: sendWelcome,
        payload: { userId },
    };
    const many: EnqueueManyParams<Connection, typeof sendWelcome> = {
        connection: pool,
        lane: sendWelcome,
        jobs: [item],
    };

    await sqlane.enqueue({ connection: pool, lane: sendWelcome, ...item });
    await sqlane.enqueue(params);
    await sqlane.enqueueMany(many);
}

// The default P is JsonValue, so a named type over an untyped lane takes any JSON value; payloads of different
// shapes in one enqueueMany
export async function payloadDefaults(sqlane: Sqlane<Connection>, pool: Connection) {
    const job: EnqueueManyJob<typeof nightlyCleanup> = { payload: {} };
    const params: EnqueueParams<Connection, typeof nightlyCleanup> = {
        connection: pool,
        lane: nightlyCleanup,
        payload: {},
    };
    const forward: ForwardReplyParams<typeof nightlyCleanup> = { lane: nightlyCleanup, payload: {} };
    const field: PayloadField<typeof nightlyCleanup> = { payload: [1, 'x', null] };

    await sqlane.enqueue(params);
    await sqlane.enqueue({ connection: pool, lane: nightlyCleanup, ...job });
    expectTypeOf(field.payload).toExtend<JsonValue>();
    // @ts-expect-error a Date is not JSON (named type, untyped lane)
    const notJson: EnqueueManyJob<typeof nightlyCleanup> = { payload: { at: new Date() } };
    // @ts-expect-error payload required (named type, untyped lane)
    const noPayload: EnqueueManyJob<typeof nightlyCleanup> = { maxAttempts: 2 };

    await sqlane.enqueueMany({
        connection: pool,
        lane: nightlyCleanup,
        jobs: [{ payload: { a: 1 } }, { payload: { b: 'x' } }],
    });

    // an interface payload (no index signature) on an untyped lane
    interface Order { id: number; note: string }
    const order: Order = { id: 1, note: 'x' };

    await sqlane.enqueue({ connection: pool, lane: nightlyCleanup, payload: order });
    await sqlane.enqueueMany({
        connection: pool,
        lane: nightlyCleanup,
        jobs: [{ payload: order }, { payload: { ...order, note: 'y' } }],
    });
    const at = new Date();

    await sqlane.enqueueMany({
        connection: pool,
        lane: nightlyCleanup,
        // @ts-expect-error one item of a mixed call is not JSON
        jobs: [{ payload: { a: 1 } }, { payload: { at } }],
    });
    // @ts-expect-error one item without payload in a mixed call
    await sqlane.enqueueMany({ connection: pool, lane: nightlyCleanup, jobs: [{ payload: {} }, { maxAttempts: 2 }] });
    // @ts-expect-error a typed lane still checks every item
    await sqlane.enqueueMany({ connection: pool, lane: sendWelcome, jobs: [{ payload: { userId: 1 } }, { payload: { userId: 'x' } }] });
    // primitives of different kinds in one call; an explicit generic compiles too
    await sqlane.enqueueMany({ connection: pool, lane: nightlyCleanup, jobs: [{ payload: 1 }, { payload: 'x' }] });
    await sqlane.enqueueMany<typeof nightlyCleanup, JsonValue>({
        connection: pool,
        lane: nightlyCleanup,
        jobs: [{ payload: 1 }, { payload: 'x' }],
    });
    void [forward, notJson, noPayload];
}

// The fragments of the settings; forwardReply = enqueue − connection − dedupeKey − replyTo
export function settingsFragments(context: HandlerContext<{ invoiceId: string }, { url: string }>) {
    const settings: JobSettings = { delay: '1s', maxAttempts: 3 };
    const enqueueSettings: EnqueueSettings = { ...settings, dedupeKey: 'a', replyTo: null };
    // Settings with a dedupe key, without replyTo
    const withoutReply: JobSettings & { dedupeKey?: string } = { dedupeKey: 'a', runAt: new Date() };
    // @ts-expect-error delay or runAt, not both
    const both: JobSettings = { delay: '1s', runAt: new Date() };
    // @ts-expect-error a job setting, not dedupeKey
    const dedupe: JobSettings = { dedupeKey: 'a' };

    expectTypeOf(context.forwardReply({ lane: renderInvoice, payload: { invoiceId: 'n' }, delay: '1s' }))
        .toEqualTypeOf<Promise<ForwardedReply<{ url: string }>>>();
    // @ts-expect-error forwardReply takes no dedupeKey
    void context.forwardReply({ lane: renderInvoice, payload: { invoiceId: 'n' }, dedupeKey: 'a' });
    // @ts-expect-error forwardReply takes no replyTo
    void context.forwardReply({ lane: renderInvoice, payload: { invoiceId: 'n' }, replyTo: null });
    // @ts-expect-error forwardReply lane of another R
    void context.forwardReply({ lane: sendWelcome, payload: { userId: 1 } });
    // @ts-expect-error forwardReply payload required
    void context.forwardReply({ lane: renderInvoice });
    // @ts-expect-error a positional forwardReply
    void context.forwardReply(renderInvoice, { invoiceId: 'n' });
    void [enqueueSettings, withoutReply, both, dedupe];
    void [{} as IsAny<1>];
}

// Wrappers generic over the lane, typed with the names of '@sqlane/core', pass their params on without
// `<J>`: index.js re-exports the typedefs of types.js, so the signatures and the app name the same aliases, and
// TypeScript infers P from the alias's type arguments. The callers are still checked. A spread job leaves no alias to
// infer from: that call names J.
export function enqueueWrappers(sqlane: Sqlane<Connection>, pool: Connection) {
    const enqueueOn = <J extends LaneDefinition>(params: EnqueueParams<Connection, J>) => sqlane.enqueue(params);
    const enqueueOfPayload = <J extends LaneDefinition, P = JsonValue>(params: EnqueueParams<Connection, J, P>) => (
        sqlane.enqueue(params)
    );
    const enqueueManyOn = <J extends LaneDefinition>(params: EnqueueManyParams<Connection, J>) => (
        sqlane.enqueueMany(params)
    );
    const enqueueJobs = <J extends LaneDefinition>(lane: J, jobs: readonly EnqueueManyJob<J>[]) => (
        sqlane.enqueueMany({ connection: pool, lane, jobs })
    );
    const enqueueJob = <J extends LaneDefinition>(lane: J, job: EnqueueManyJob<J>) => (
        sqlane.enqueue<J>({ connection: pool, lane, ...job })
    );

    expectTypeOf(enqueueOn({ connection: pool, lane: sendWelcome, payload: { userId: 1 } }))
        .toEqualTypeOf<Promise<EnqueueResult>>();
    void enqueueOn({ connection: pool, lane: nightlyCleanup, payload: { any: ['json'] }, delay: '1s' });
    void enqueueOfPayload({ connection: pool, lane: nightlyCleanup, payload: 1 });
    void enqueueManyOn({ connection: pool, lane: sendWelcome, jobs: [{ payload: { userId: 1 }, dedupeKey: 'a' }] });
    expectTypeOf(enqueueJobs(sendWelcome, [{ payload: { userId: 1 } }])).toEqualTypeOf<Promise<EnqueueResult[]>>();
    void enqueueJob(sendWelcome, { payload: { userId: 1 }, maxAttempts: 2 });
    // @ts-expect-error a wrong payload through the wrapper
    void enqueueOn({ connection: pool, lane: sendWelcome, payload: { userId: 'x' } });
    // @ts-expect-error a Date through the wrapper of an untyped lane
    void enqueueOfPayload({ connection: pool, lane: nightlyCleanup, payload: { at: new Date() } });
    // @ts-expect-error a wrong job payload through the wrapper
    void enqueueManyOn({ connection: pool, lane: sendWelcome, jobs: [{ payload: { userId: 'x' } }] });
    // @ts-expect-error a wrong job payload through the jobs wrapper
    void enqueueJobs(sendWelcome, [{ payload: { userId: 'x' } }]);
    // @ts-expect-error a wrong job payload through the spread wrapper
    void enqueueJob(sendWelcome, { payload: { userId: 'x' } });
}

// The same for forwardReply: a wrapper over ForwardReplyParams needs no `<J>`
export function forwardWrapper<J extends LaneDefinition<any, { url: string }>>(
    context: HandlerContext<any, { url: string }>,
    params: ForwardReplyParams<J>,
): Promise<ForwardedReply<{ url: string }>> {
    return context.forwardReply(params);
}

export function forwardWrapperCallers(context: HandlerContext<any, { url: string }>) {
    void forwardWrapper(context, { lane: renderInvoice, payload: { invoiceId: 'n' }, delay: '1s' });
    // @ts-expect-error a wrong payload through the wrapper
    void forwardWrapper(context, { lane: renderInvoice, payload: { invoiceId: 1 } });
    // @ts-expect-error a lane of another R through the wrapper
    void forwardWrapper(context, { lane: sendWelcome, payload: { userId: 1 } });
}

// The runner's lane and schedule status, and its local pause, take one object
export async function runnerStatus(
    sqlane: Sqlane<Connection>,
    runner: Runner,
    syncOrder: LaneDefinition<{ orderId: number }>,
    nightlyReport: ScheduleDefinition<{}>,
) {
    const lane = runner.getLaneStatus({ lane: syncOrder });

    expectTypeOf(lane).toEqualTypeOf<RunnerLaneStatus>();
    expectTypeOf(lane).toEqualTypeOf<{
        mounted: boolean;
        pausedLocally: boolean;
        running: number;
        claimsByFairGroup: boolean;
        firesDatabaseSchedules: boolean;
    }>();
    expectTypeOf(runner.getLaneStatus({ lane: 'sync_order' }).claimsByFairGroup).toEqualTypeOf<boolean>();
    expectTypeOf(runner.getScheduleStatus({ schedule: nightlyReport })).toEqualTypeOf<RunnerScheduleStatus>();
    expectTypeOf(runner.getScheduleStatus({ schedule: nightlyReport }).mounted).toEqualTypeOf<boolean>();
    // A ScheduleRef, the lane as a name or a definition
    expectTypeOf(runner.getScheduleStatus({ schedule: { lane: 'nightly_cleanup', key: 'hourly' } }).mounted)
        .toEqualTypeOf<boolean>();
    void runner.getScheduleStatus({ schedule: { lane: syncOrder, key: 'hourly' } });
    runner.pauseLocally({ lane: syncOrder }); // this process only
    runner.resumeLocally({ lane: 'sync_order' });
    await sqlane.close({ deadline: '30s' });

    const pause: RunnerPauseParams = { lane: syncOrder };
    const byLane: RunnerGetLaneStatusParams = { lane: 'sync_order' };
    const ref: ScheduleRef = { lane: syncOrder, key: 'nightly' };
    const bySchedule: RunnerGetScheduleStatusParams = { schedule: ref };

    runner.pauseLocally(pause);
    expectTypeOf(runner.getLaneStatus(byLane)).toEqualTypeOf<RunnerLaneStatus>();
    expectTypeOf(runner.getScheduleStatus(bySchedule)).toEqualTypeOf<RunnerScheduleStatus>();
    expectTypeOf<RunnerScheduleStatus>().toEqualTypeOf<{ mounted: boolean }>();

    // @ts-expect-error a lane:key string is not a schedule
    runner.getScheduleStatus({ schedule: 'nightly_cleanup:hourly' });
    // @ts-expect-error a lane passed bare
    runner.pauseLocally(syncOrder);
    // @ts-expect-error a lane name passed bare
    runner.resumeLocally('sync_order');
    // @ts-expect-error a lane alone is not the params
    runner.getLaneStatus(syncOrder);
    // @ts-expect-error a schedule definition alone is not the params
    runner.getScheduleStatus(nightlyReport);
    // @ts-expect-error no top-level lane and key: the schedule is nested
    runner.getScheduleStatus({ lane: syncOrder, key: 'nightly' });
}

// jobs.get and jobs.list take one object, a page size is pageSize,
// paging is list({ ...params, cursor }); schedules.list is generic over filter.lane; the bulk policy is ifIgnored
export async function reads(
    sqlane: Sqlane<Pool>,
    pool: Pool,
    syncOrder: LaneDefinition<{ tenantId: string; orderId: string; lines: number }>,
    report: LaneDefinition<{ reportId: string }>,
) {
    const logger: Logger = console;

    const jobId = 'sync_order:acme';

    const erpTenant = defineConcurrencyLimit({ name: 'erp_tenant', max: 2 });

    // Paging by params = { ...params, cursor }
    {
        // The paging idiom: new params for each page
        // oxlint-disable no-accumulating-spread
        let params: JobListParams<typeof syncOrder> = {
            filter: { lane: syncOrder, status: 'failed' },
            pageSize: 200,
            includePayload: true, // default false: without it, job.payload is absent
        };
        for (;;) {
            // oxlint-disable-next-line no-await-in-loop -- one page after the other
            const page: JobPage<{ tenantId: string; orderId: string; lines: number }> = await sqlane.jobs.list(params);
            for (const job of page.jobs) {
                logger.info({ id: job.id, tenant: job.payload?.tenantId, attempts: `${job.attemptsMade}/${job.maxAttempts}`,
                    error: job.lastError?.message }, 'failed job');
            }
            if (page.nextCursor === null) break;
            params = { ...params, cursor: page.nextCursor };
        }
        // oxlint-enable no-accumulating-spread

        const job = await sqlane.jobs.get<{ tenantId: string }>({ jobId });
        if (job?.blockedOn?.type === 'concurrency') {
            logger.info({ limit: job.blockedOn.limit, key: job.blockedOn.key }, 'waits for a slot'); // 'erp_tenant', 'acme'
        }
        await sqlane.jobs.retry({ connection: pool, jobIds: [jobId], budget: 'one_more', ifIgnored: 'throw' });

        // The 10 busiest tenants of erp_tenant (oldest blocked job first). The filter applies before top, so no key of
        // the limit is crowded out by other limits' keys; limit: 'erp_tenant' (the name) does the same.
        const { keys, truncated } = await sqlane.jobs.keyStats({ limit: erpTenant, top: 10 });
        for (const row of keys) {
            if (row.type === 'concurrency') {
                // always, for a ConcurrencyLimit
                logger.info({ tenant: row.key, held: row.held, blocked: row.blocked }, 'busy tenant'); // 'acme': no parsing
            }
        }
        if (truncated) logger.info({}, 'more tenants are blocked');
        const rateKeys = await sqlane.jobs.keyStats({ limit: 'erp_rate', type: 'rate' }); // by name, one kind

        const { lanes } = await sqlane.lanes.stats();
        const backlog = lanes.map(({ lane, due, oldestDueAgeMs }) => ({ lane, due, oldestDueAgeMs }));
        const { fairGroups } = await sqlane.lanes.fairGroupStats({ lane: syncOrder, top: 10, orderBy: 'pending' });

        void [backlog, rateKeys, fairGroups];
    }

    const params: JobListParams<typeof syncOrder> = {
        filter: { lane: syncOrder, status: 'failed' },
        pageSize: 200,
        includePayload: true, // default false: without it, job.payload is absent
    };
    let next: string | null = null;

    do {
        // A page variable in a paging loop gets its type named: the call is generic over the params
        // oxlint-disable-next-line no-await-in-loop -- one page after the other
        const page: JobPage<{ tenantId: string; orderId: string; lines: number }> = await sqlane.jobs.list({
            ...params,
            cursor: next,
        });

        for (const job of page.jobs) {
            expectTypeOf(job.payload?.tenantId).toEqualTypeOf<string | undefined>();
            expectTypeOf(`${job.attemptsMade}/${job.maxAttempts}`).toEqualTypeOf<string>();
        }

        next = page.nextCursor;
    } while (next !== null);

    // The lane of the filter types the payloads; without one, any
    expectTypeOf((await sqlane.jobs.list({ filter: { lane: syncOrder } })).jobs[0]?.payload?.orderId)
        .toEqualTypeOf<string | undefined>();
    expectTypeOf((await sqlane.jobs.list({ filter: { replyLane: 'built' } })).jobs).toEqualTypeOf<JobRecord<any>[]>();

    const job = await sqlane.jobs.get<{ tenantId: string }>({ jobId });

    expectTypeOf(job).toEqualTypeOf<JobRecord<{ tenantId: string }> | null>();

    if (job?.blockedOn?.type === 'concurrency') {
        expectTypeOf(job.blockedOn.limit).toEqualTypeOf<string>();
    }

    await sqlane.jobs.retry({ connection: pool, jobIds: [jobId], budget: 'one_more', ifIgnored: 'throw' });
    await sqlane.jobs.cancel({ connection: pool, jobIds: [jobId], ifIgnored: 'report' });
    await sqlane.jobs.cancel({ connection: pool, matching: { lane: syncOrder }, ifIgnored: undefined });
    await sqlane.jobs.remove({ mode: 'batches', matching: { lane: syncOrder, status: 'failed' } });

    const get: JobGetParams = { jobId };
    const targets: JobTargets<Pool> = { connection: pool, jobIds: [jobId], ifIgnored: 'throw' };
    const bulk: BulkParams<Pool> = { ...targets, includeAffectedJobIds: true };
    const retry: RetryParams<Pool> = { ...bulk, budget: 'reset' };

    expectTypeOf(await sqlane.jobs.get(get)).toEqualTypeOf<JobRecord<any> | null>();
    await sqlane.jobs.retry(retry);
    expectTypeOf<JobGetParams>().toEqualTypeOf<{ jobId: string }>();

    // schedules.list takes ScheduleListParams, and the lane of filter.lane types the payloads
    const schedules = await sqlane.schedules.list({ filter: { lane: report }, pageSize: 50 });

    expectTypeOf(schedules).toEqualTypeOf<SchedulePage<{ reportId: string }>>();
    expectTypeOf(schedules.schedules[0]?.payload?.reportId).toEqualTypeOf<string | undefined>();
    expectTypeOf(await sqlane.schedules.list<typeof report>({ filter: { lane: report } }))
        .toEqualTypeOf<SchedulePage<{ reportId: string }>>();
    // Several lanes, a name, or none: any payload
    expectTypeOf((await sqlane.schedules.list({ filter: { lane: [report, 'other'] } })).schedules)
        .toEqualTypeOf<readonly ScheduleRecord<any>[]>();
    expectTypeOf((await sqlane.schedules.list()).schedules).toEqualTypeOf<readonly ScheduleRecord<any>[]>();

    const listed: ScheduleListParams<typeof report> = { filter: { lane: report, paused: false }, pageSize: 10 };
    const first = await sqlane.schedules.list(listed);

    expectTypeOf(first).toEqualTypeOf<SchedulePage<{ reportId: string }>>();
    // Paging: the same params and the cursor
    let cursor: string | null = first.nextCursor;

    while (cursor !== null) {
        // oxlint-disable-next-line no-await-in-loop -- one page after the other
        const page: SchedulePage<{ reportId: string }> = await sqlane.schedules.list({ ...listed, cursor });

        cursor = page.nextCursor;
    }

    expectTypeOf(await sqlane.schedules.get({ schedule: { lane: report, key: 'daily' } }))
        .toEqualTypeOf<ScheduleRecord<{ reportId: string }> | null>();

    // @ts-expect-error a positional get
    await sqlane.jobs.get('x');
    // @ts-expect-error no connection on the reads
    await sqlane.jobs.get({ jobId, connection: pool });
    // @ts-expect-error no connection on the reads
    await sqlane.jobs.list({ filter: { lane: syncOrder }, connection: pool });
    // @ts-expect-error the id of jobs.get is a string
    await sqlane.jobs.get({ jobId: 42 });
    // @ts-expect-error a positional (filter, options) call of jobs.list
    await sqlane.jobs.list({ lane: syncOrder }, { limit: 10 });
    // @ts-expect-error filter keys at the top level: they go in filter
    await sqlane.jobs.list({ lane: syncOrder, status: 'failed' });
    // @ts-expect-error filter is required
    await sqlane.jobs.list({ pageSize: 10 });
    // @ts-expect-error limit is pageSize
    await sqlane.jobs.list({ filter: { lane: syncOrder }, limit: 10 });
    // @ts-expect-error the page size of schedules.list is pageSize
    await sqlane.schedules.list({ limit: 50 });
    // @ts-expect-error ifIgnored only with jobIds
    await sqlane.jobs.cancel({ connection: pool, matching: { lane: syncOrder }, ifIgnored: 'report' });
    // @ts-expect-error ifIgnored is 'report' or 'throw', not a boolean
    await sqlane.jobs.cancel({ connection: pool, jobIds: ['a'], ifIgnored: true });
    // @ts-expect-error a page of report has its payload type
    expectTypeOf(schedules.schedules[0]?.payload).toEqualTypeOf<{ other: number } | undefined>();
}

// The stats: keyStats filters by a limit before top; fairGroupStats takes
// one object
export async function keyAndFairGroupStats(sqlane: Sqlane<Pool>, syncOrder: LaneDefinition<{ tenantId: string }>) {
    const erpCalls = defineConcurrencyLimit({ name: 'erp_calls', max: 5 });
    const erpRate = defineRateLimit({ name: 'erp_rate', max: 100, per: '1m' });

    expectTypeOf(sqlane.jobs.keyStats).parameters.toEqualTypeOf<[params?: JobKeyStatsParams]>();
    expectTypeOf(sqlane.jobs.keyStats).returns.resolves.toEqualTypeOf<JobKeyStatsResult>();
    expectTypeOf<JobKeyStatsParams>().toEqualTypeOf<{
        limit?: ConcurrencyLimit | RateLimit | string | undefined;
        type?: 'concurrency' | 'rate' | undefined;
        top?: number | undefined;
        orderBy?: 'blocked' | 'held' | undefined;
    }>();
    expectTypeOf<JobKeyStatsResult>().toEqualTypeOf<{ keys: KeyStats[]; truncated: boolean }>();

    const { keys, truncated } = await sqlane.jobs.keyStats({ type: 'concurrency', top: 20, orderBy: 'held' });

    for (const k of keys) {
        expectTypeOf(k.limit).toEqualTypeOf<string>();
        expectTypeOf(k.key).toEqualTypeOf<string | null>();
    }

    expectTypeOf(truncated).toEqualTypeOf<boolean>();
    // The limit filter, by definition (either kind) or by name; top counts after it
    await sqlane.jobs.keyStats({ limit: erpCalls, top: 10 });
    await sqlane.jobs.keyStats({ limit: erpRate, orderBy: 'blocked' });
    await sqlane.jobs.keyStats({ limit: 'erp_calls', type: 'concurrency', top: 10, orderBy: 'held' });
    await sqlane.jobs.keyStats();
    // @ts-expect-error a number limit: the page size is top
    await sqlane.jobs.keyStats({ limit: 20 });
    // @ts-expect-error a key is not a limit
    await sqlane.jobs.keyStats({ limit: erpCalls.key('acme') });
    // @ts-expect-error a rate key is not a limit
    await sqlane.jobs.keyStats({ limit: erpRate.key('acme') });
    // @ts-expect-error a limit is a definition or a name
    await sqlane.jobs.keyStats({ limit: { name: 'erp_calls' } });
    // @ts-expect-error the cost of a rate limit is a key too
    await sqlane.jobs.keyStats({ limit: erpRate.cost(1) });

    expectTypeOf(sqlane.lanes.fairGroupStats).parameters.toEqualTypeOf<[params: LaneFairGroupStatsParams]>();
    expectTypeOf<LaneFairGroupStatsParams>().toEqualTypeOf<{
        lane: LaneDefinition | string;
        top?: number | undefined;
        orderBy?: 'oldestDue' | 'pending' | undefined;
    }>();
    expectTypeOf<LaneFairGroupStatsResult>().toEqualTypeOf<{ fairGroups: FairGroupStats[]; truncated: boolean }>();
    expectTypeOf<FairGroupStats>().toEqualTypeOf<{
        fairGroup: string | null;
        pending: number;
        due: number;
        blocked: number;
        running: number;
        oldestDueAgeMs: number | null;
    }>();

    const fg = await sqlane.lanes.fairGroupStats({ lane: syncOrder, top: 20, orderBy: 'pending' });

    expectTypeOf(fg.fairGroups).toEqualTypeOf<FairGroupStats[]>();
    await sqlane.lanes.fairGroupStats({ lane: 'sync_order' });
    // @ts-expect-error the lane is a named param, not positional
    await sqlane.lanes.fairGroupStats(syncOrder, { top: 10 });
    // @ts-expect-error limit is top
    await sqlane.lanes.fairGroupStats({ lane: syncOrder, limit: 10 });
    // @ts-expect-error the lane is required
    await sqlane.lanes.fairGroupStats({ top: 10 });
}

// createRunner takes one object; a positional call and an unknown key fail to compile
export function setupRunner(pool: Pool) {
    const sqlane = createSqlane({ adapter: {} as Adapter<Pool> });
    const runner: Runner = createRunner({ sqlane, localMaxConcurrency: 20 });
    const options: RunnerOptions = { sqlane, logger: console };
    const rest: Omit<RunnerOptions, 'sqlane'> = { localMaxConcurrency: 2 };

    void createRunner(options);
    void createRunner({ sqlane, ...rest });
    expectTypeOf<RunnerOptions['sqlane']>().toEqualTypeOf<Sqlane<any>>();
    // @ts-expect-error a positional createRunner
    createRunner(sqlane, { localMaxConcurrency: 2 });
    // @ts-expect-error a sqlane alone is not the options
    createRunner(sqlane);
    // @ts-expect-error sqlane is required
    createRunner({ localMaxConcurrency: 2 });
    // @ts-expect-error an unknown option
    createRunner({ sqlane, pollInterval: '1s' });
    void [runner, pool];
}

const syncOrder = defineLane<{ orderId: number }>({ name: 'sync_order' });
const nightlyReport = defineLane<{ reportId: string }, { url: string }>({ name: 'nightly_report' });

// defineHandler takes one object, in either key order; the payload and the result
// are typed from the lane; local limits; forwardReply in the handler; a generic wrapper over HandlerOptions<J>
export function setupHandlers() {
    const erpCalls = defineConcurrencyLimit({ name: 'erp_calls', max: 4 });
    const erpRate = defineRateLimit({ name: 'erp_rate', max: 100, per: '1m', burst: 10 });
    const sync = defineHandler({
        lane: syncOrder,
        localConcurrencyLimits: [erpCalls],
        localRateLimits: [erpRate],
        fairShareWeight: 2,
        handler: async ({ payload, job }) => {
            expectTypeOf(payload).toEqualTypeOf<{ orderId: number }>();
            expectTypeOf(job.id).toEqualTypeOf<string>();
        },
    });
    const handlerFirst = defineHandler({
        handler: async ({ payload }) => ({ url: payload.reportId }),
        lane: nightlyReport,
    });
    const forwarding = defineHandler({
        lane: nightlyReport,
        handler: async ({ payload, forwardReply }) => forwardReply({
            lane: nightlyReport,
            payload: { reportId: payload.reportId },
            delay: '1s',
        }),
    });

    expectTypeOf(sync).toEqualTypeOf<LaneHandler<{ orderId: number }>>();
    expectTypeOf(sync.fairShareWeight).toEqualTypeOf<number | undefined>();
    expectTypeOf(handlerFirst.lane).toEqualTypeOf<LaneDefinition<{ reportId: string }>>();
    void forwarding;
    // @ts-expect-error payload typed from lane
    defineHandler({ lane: syncOrder, handler: async ({ payload }) => payload.userId });
    // @ts-expect-error result typed from lane R
    defineHandler({ lane: nightlyReport, handler: async () => ({ link: 'x' }) });
    // @ts-expect-error unknown option
    defineHandler({ lane: syncOrder, handler: async () => {}, weight: 2 });
    // @ts-expect-error a positional call
    defineHandler(syncOrder, async () => {});
    // @ts-expect-error a positional call with settings
    defineHandler(syncOrder, async () => {}, { fairShareWeight: 2 });
    // @ts-expect-error the handler is required
    defineHandler({ lane: syncOrder });
    // @ts-expect-error a lane name is not a lane definition
    defineHandler({ lane: 'sync_order', handler: async () => {} });

    // The settings alone, and the whole input
    const settings: HandlerSettings = { localConcurrencyLimits: [erpCalls], fairShareWeight: 3 };
    const input: HandlerOptions<typeof syncOrder> = { lane: syncOrder, handler: async () => {}, ...settings };

    void defineHandler(input);
    void defineHandler({ lane: syncOrder, handler: async () => {}, ...settings });
    const other = (async () => {}) as Handler<{ other: 1 }>;

    // @ts-expect-error a handler of another payload
    void ({ lane: syncOrder, handler: other } satisfies HandlerOptions<typeof syncOrder>);
}

// Alias identity: a wrapper generic over the lane passes HandlerOptions<J> on without `<J>`
export function withLog<J extends LaneDefinition>(options: HandlerOptions<J>) {
    return defineHandler(options);
}

export function withLogCallers() {
    expectTypeOf(withLog({ lane: syncOrder, handler: async ({ payload }) => payload.orderId }))
        .toEqualTypeOf<LaneHandler<{ orderId: number }>>();
    // @ts-expect-error a wrong payload use through the wrapper
    withLog({ lane: syncOrder, handler: async ({ payload }) => payload.userId });
}

// defineSchedule takes the literal that schedules.create takes; payload required on every
// lane; runNow takes a definition; defineDatabaseScheduleFiring({ lane })
export async function setupSchedules(sqlane: Sqlane<Pool>, pool: Pool, runner: Runner) {
    const nightly = defineSchedule({
        lane: nightlyReport,
        key: 'nightly',
        timing: { cron: '0 3 * * *', timeZone: 'Europe/Berlin' },
        payload: { reportId: 'n' },
    });
    const hourly = defineSchedule({ lane: nightlyCleanup, key: 'hourly', timing: { every: '1h' }, payload: {} });
    const literal = {
        lane: nightlyReport,
        key: 'tenant-acme',
        timing: { cron: '0 6 * * 1' },
        payload: { reportId: 'acme' },
        labels: { tenant: 'acme' },
    } as const;

    expectTypeOf(nightly).toEqualTypeOf<ScheduleDefinition<{ reportId: string }>>();
    // The same literal: in code, and in the database
    void defineSchedule(literal);
    expectTypeOf(await sqlane.schedules.upsert({ connection: pool, schedule: literal }))
        .toEqualTypeOf<ScheduleWriteResult>();
    await sqlane.schedules.create({ connection: pool, schedule: literal, ifExists: 'keep' });
    // @ts-expect-error payload required, untyped lane
    defineSchedule({ lane: nightlyCleanup, key: 'h', timing: { every: '1h' } });
    // @ts-expect-error schedule payload typed
    defineSchedule({ lane: nightlyReport, key: 'n', timing: { every: '1h' }, payload: { reportId: 1 } });
    // @ts-expect-error create needs payload
    await sqlane.schedules.create({ connection: pool, schedule: { lane: nightlyCleanup, key: 'k', timing: { every: '1h' } } });
    // @ts-expect-error a positional call
    defineSchedule(nightlyReport, { key: 'n', timing: { every: '1h' }, payload: { reportId: 'n' } });

    const ran = await sqlane.schedules.runNow({ connection: pool, schedule: nightly });

    expectTypeOf(ran).toEqualTypeOf<EnqueueResult>();
    await sqlane.schedules.runNow({ connection: pool, schedule: { lane: nightlyReport, key: 'nightly' } });

    const firing = defineDatabaseScheduleFiring({ lane: nightlyCleanup });
    const firingOptions: DatabaseScheduleFiringOptions<typeof nightlyCleanup> = { lane: nightlyCleanup };

    expectTypeOf(firing).toEqualTypeOf<DatabaseScheduleFiring<any>>();
    void defineDatabaseScheduleFiring(firingOptions);
    // @ts-expect-error a positional call
    defineDatabaseScheduleFiring(nightlyCleanup);
    // @ts-expect-error a lane name is not a lane definition
    defineDatabaseScheduleFiring({ lane: 'nightly_cleanup' });
    runner.mount([nightly, hourly, firing, defineHandler({ lane: nightlyReport, handler: async () => ({ url: 'u' }) })]);
}

// The named params of the schedule writes; a bare ScheduleOptions and one of an untyped lane take any JSON
// payload; the items of one *Many call may differ in shape on an untyped lane
export async function scheduleParams(sqlane: Sqlane<Pool>, pool: Pool) {
    const bare: ScheduleOptions = { lane: nightlyCleanup, key: 'b', timing: { every: '1h' }, payload: { a: [1, 'x'] } };
    const untyped: ScheduleOptions<typeof nightlyCleanup> = {
        lane: nightlyCleanup,
        key: 'a',
        timing: { every: '1h' },
        payload: {},
    };
    const typed: ScheduleOptions<typeof nightlyReport> = {
        lane: nightlyReport,
        key: 'n',
        timing: { every: '1h' },
        payload: { reportId: 'n' },
    };
    const apart: Omit<ScheduleOptions<typeof nightlyReport>, 'lane'> = {
        key: 'w',
        timing: { every: '1h' },
        payload: { reportId: 'w' },
    };
    const create: ScheduleCreateParams<Pool, typeof nightlyReport> = { connection: pool, schedule: typed };
    const createMany: ScheduleCreateManyParams<Pool, typeof nightlyCleanup> = {
        connection: pool,
        schedules: [untyped],
        ifInvalid: 'report',
    };
    const upsert: ScheduleUpsertParams<Pool, typeof nightlyReport> = { connection: pool, schedule: typed };
    const upsertMany: ScheduleUpsertManyParams<Pool, typeof nightlyCleanup> = {
        connection: pool,
        schedules: [untyped],
    };
    const runNow: ScheduleRunNowParams<Pool, typeof nightlyReport> = { connection: pool, schedule: typed };

    void defineSchedule(bare);
    void defineSchedule(untyped);
    void defineSchedule({ lane: nightlyReport, ...apart });
    await sqlane.schedules.create(create);
    await sqlane.schedules.createMany(createMany);
    await sqlane.schedules.upsert(upsert);
    await sqlane.schedules.upsertMany(upsertMany);
    await sqlane.schedules.runNow(runNow);
    await sqlane.schedules.createMany({
        connection: pool,
        schedules: [
            { lane: nightlyCleanup, key: 'a', timing: { every: '1h' }, payload: { a: 1 } },
            { lane: nightlyCleanup, key: 'b', timing: { every: '1h' }, payload: { b: 'x' } },
        ],
    });
    await sqlane.schedules.upsertMany({
        connection: pool,
        schedules: [
            { lane: nightlyCleanup, key: 'a', timing: { every: '1h' }, payload: { a: 1 } },
            { lane: nightlyCleanup, key: 'b', timing: { every: '1h' }, payload: [] },
        ],
    });
    // @ts-expect-error payload required (named type, untyped lane)
    const noPayload: ScheduleOptions = { lane: nightlyCleanup, key: 'c', timing: { every: '1h' } };
    const at = new Date();

    await sqlane.schedules.createMany({
        connection: pool,
        schedules: [
            { lane: nightlyCleanup, key: 'a', timing: { every: '1h' }, payload: { a: 1 } },
            // @ts-expect-error one schedule of a mixed call is not JSON
            { lane: nightlyCleanup, key: 'b', timing: { every: '1h' }, payload: { at } },
        ],
    });
    void noPayload;
}

// The *Many writes on an untyped lane take payloads that TypeScript does not unite into one P: primitives of
// different kinds, and an array built before the call (its elements are not object literals any more: `{ a: number,
// b?: undefined } | { b: string, a?: undefined }`). Each is still checked as JSON; a typed lane still checks each item.
// Limit: payloads that differ in a nested object, in a prebuilt array, need the array annotated (the jobs that do not
// fit P are checked against JsonValue: no undefined field in it).
export async function mixedManyPayloads(sqlane: Sqlane<Pool>, pool: Pool) {
    const timing = { every: '1h' } as const;
    const at = new Date();
    interface Order { id: number; note: string }
    const order: Order = { id: 1, note: 'x' };

    await sqlane.schedules.createMany({
        connection: pool,
        schedules: [
            { lane: nightlyCleanup, key: 'a', timing, payload: 1 },
            { lane: nightlyCleanup, key: 'b', timing, payload: 'x' },
            { lane: nightlyCleanup, key: 'c', timing, payload: { a: 1 } },
        ],
    });
    const schedules = [
        { lane: nightlyCleanup, key: 'a', timing, payload: { a: 1 } },
        { lane: nightlyCleanup, key: 'b', timing, payload: { b: 'x' } },
        { lane: nightlyCleanup, key: 'c', timing, payload: 2 },
    ];

    await sqlane.schedules.createMany({ connection: pool, schedules });
    await sqlane.schedules.upsertMany({ connection: pool, schedules });
    const jobs = [{ payload: { a: 1 } }, { payload: { b: 'x' } }, { payload: 'x' }];

    await sqlane.enqueueMany({ connection: pool, lane: nightlyCleanup, jobs });
    await sqlane.enqueueMany({ connection: pool, lane: nightlyCleanup, jobs: [{ payload: { a: 1 } }, { payload: 2 }] });
    await sqlane.enqueueMany({
        connection: pool,
        lane: nightlyCleanup,
        jobs: [{ payload: order }, { payload: { b: 1 } }],
    });
    // the limit: a nested object that differs, in a prebuilt array; annotated, it compiles
    const nested: EnqueueManyJob<typeof nightlyCleanup>[] = [
        { payload: { u: { id: 1 } } },
        { payload: { u: { name: 'x' } } },
    ];
    const nestedSchedules: ScheduleOptions<typeof nightlyCleanup>[] = [
        { lane: nightlyCleanup, key: 'a', timing, payload: { u: { id: 1 } } },
        { lane: nightlyCleanup, key: 'b', timing, payload: { u: { name: 'x' } } },
    ];

    await sqlane.enqueueMany({ connection: pool, lane: nightlyCleanup, jobs: nested });
    await sqlane.schedules.upsertMany({ connection: pool, schedules: nestedSchedules });

    const notJsonJobs = [{ payload: 1 }, { payload: { at } }];
    // @ts-expect-error a prebuilt job that is not JSON
    await sqlane.enqueueMany({ connection: pool, lane: nightlyCleanup, jobs: notJsonJobs });
    const notJsonSchedules = [
        { lane: nightlyCleanup, key: 'a', timing, payload: 'x' },
        { lane: nightlyCleanup, key: 'b', timing, payload: { at } },
    ];
    // @ts-expect-error a prebuilt schedule that is not JSON
    await sqlane.schedules.upsertMany({ connection: pool, schedules: notJsonSchedules });
    const withFunction = [{ payload: 1 }, { payload: { f: () => 1 } }];
    // @ts-expect-error a function in a job of a mixed call
    await sqlane.enqueueMany({ connection: pool, lane: nightlyCleanup, jobs: withFunction });
    const typedJobs = [{ payload: { userId: 1 } }, { payload: { userId: 'x' } }];
    // @ts-expect-error a typed lane checks each prebuilt job
    await sqlane.enqueueMany({ connection: pool, lane: sendWelcome, jobs: typedJobs });
    const typedSchedules = [
        { lane: nightlyReport, key: 'a', timing, payload: { reportId: 'a' } },
        { lane: nightlyReport, key: 'b', timing, payload: { other: 1 } },
    ];
    // @ts-expect-error a typed lane checks each prebuilt schedule
    await sqlane.schedules.createMany({ connection: pool, schedules: typedSchedules });
    const otherJson = [{ payload: { userId: 1 } }, { payload: 1 }];
    // @ts-expect-error a typed lane takes no other JSON payload in a *Many call
    await sqlane.enqueueMany({ connection: pool, lane: sendWelcome, jobs: otherJson });
}

// An `any` lane is untyped (DeclaredPayload<any> is never): the named types over it take any JSON payload,
// required; HandlerPayload<any> is any
export function anyLanePayloads(pool: Pool) {
    const schedule: ScheduleOptions<any> = { lane: nightlyCleanup, key: 'a', timing: { every: '1h' }, payload: {} };
    const nestedSchedule: ScheduleOptions<any> = {
        lane: nightlyCleanup,
        key: 'b',
        timing: { every: '1h' },
        payload: { a: [1] },
    };
    const params: EnqueueParams<Pool, any> = { connection: pool, lane: nightlyCleanup, payload: { a: [1] } };
    const forward: ForwardReplyParams<any> = { lane: nightlyCleanup, payload: 'x' };

    expectTypeOf(params.payload).not.toBeNever();

    expectTypeOf<DeclaredPayload<any>>().toBeNever();
    expectTypeOf<HandlerPayload<any>>().toBeAny();
    // @ts-expect-error a Date is not JSON (ScheduleOptions<any>)
    const notJson: ScheduleOptions<any> = { lane: nightlyCleanup, key: 'c', timing: { every: '1h' }, payload: new Date() };
    // @ts-expect-error payload required (ScheduleOptions<any>)
    const noPayload: ScheduleOptions<any> = { lane: nightlyCleanup, key: 'd', timing: { every: '1h' } };
    // @ts-expect-error a Date is not JSON (EnqueueParams<C, any>)
    const notJsonParams: EnqueueParams<Pool, any> = { connection: pool, lane: nightlyCleanup, payload: new Date() };
    // @ts-expect-error a Date is not JSON (ForwardReplyParams<any>)
    const notJsonForward: ForwardReplyParams<any> = { lane: nightlyCleanup, payload: { at: new Date() } };
    void [schedule, nestedSchedule, forward, notJson, noPayload, notJsonParams, notJsonForward];
}

// A whole worker: mount, start, a global pause on the pool
export async function worker(pool: Pool) {
    const sqlane = createSqlane({ adapter: {} as Adapter<Pool> });
    const runner = createRunner({ sqlane, localMaxConcurrency: 8 });
    const nightly = defineSchedule({ lane: nightlyReport, key: 'nightly', timing: { every: '1d' }, payload: { reportId: 'n' } });

    runner.mount([
        defineHandler({ lane: syncOrder, handler: async ({ payload }) => { void payload.orderId; } }),
        defineHandler({ lane: nightlyReport, handler: async ({ payload }) => ({ url: payload.reportId }) }),
        nightly,
        defineDatabaseScheduleFiring({ lane: nightlyCleanup }),
    ]);
    await runner.start();
    await sqlane.lanes.pauseGlobally({ connection: pool, lane: syncOrder });
    expectTypeOf(runner.getScheduleStatus({ schedule: nightly }).mounted).toEqualTypeOf<boolean>();
    await runner.close({ deadline: '30s' });
}
