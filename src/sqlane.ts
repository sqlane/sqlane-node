// The interface of a sqlane instance: its methods and their parameters, documented for the editor's hover and
// signature help. Type-only: no code runs from this file, and the package ships its declarations (types/sqlane.d.ts).
// The full reference is docs/api.md.
import type {
    BulkParams,
    BulkResult,
    CloseOptions,
    DrainOptions,
    DrainResult,
    DropOptions,
    EnqueueManyItem,
    EnqueueOptions,
    EnqueuePayload,
    EnqueueResult,
    GroupStatsOptions,
    GroupStatsPage,
    HandlerPayload,
    HandlerResult,
    JobFilter,
    JobPage,
    JobRecord,
    KeyStatsOptions,
    KeyStatsPage,
    LaneDefinition,
    LanePauseParams,
    LaneHandler,
    LaneRunStatus,
    LaneStats,
    ListJobsOptions,
    MigrateOptions,
    MigrationStatus,
    MoveToLaneParams,
    MoveToLaneResult,
    RetryParams,
    RollbackOptions,
    ListSchedulesOptions,
    ScheduleChange,
    ScheduleDefinition,
    ScheduleFiring,
    ScheduleBulkResult,
    ScheduleItem,
    SchedulePage,
    SchedulePauseParams,
    ScheduleRecord,
    ScheduleRef,
    ScheduleRemoveParams,
    ScheduleRunStatus,
    ScheduleWriteResult,
    SchemaProblems,
} from './types.js';

/**
 * The tables of sqlane: `sqlane.schema`. Each migration is tagged with the lowest version of sqlane that ships it.
 * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlaneschemamigrate | schema}
 */
export interface SqlaneSchema {
    /**
     * Creates or updates the `sqlane_*` tables: applies the missing migrations, in order. It holds a database lock, so
     * several processes can run it at once. Run it from your own migration tool to pin a version, but not inside the
     * tool's transaction.
     * @param options `targetVersion`: apply only the migrations tagged at or below it, from `'6.0.0'` up to the
     *     installed version; default: every migration. `lockTimeout`: how long to wait for the lock; default `'10m'`.
     * @returns The ids of the migrations that it applied.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlaneschemamigrate | schema.migrate}
     */
    migrate(options?: MigrateOptions): Promise<{ applied: string[] }>;

    /**
     * Reverts the recorded migrations tagged above `targetVersion`, newest first: the down of each, then its record.
     * Each down is safe to run again, so a cut rollback is finished by running it again. A down that drops a column or
     * a table loses its data. Run it only when no process of a newer version uses the tables. Its DDL waits for the
     * locks of the tables, and the queries of the queue wait behind it: pass a short `lockTimeout` while processes run.
     *
     * Rejects with a `ConfigError` when a recorded migration is unknown to this version, or on a started or draining
     * instance.
     * @param options `targetVersion`: the version to go back to, from `'6.0.0'` up to the installed version.
     *     `lockTimeout`: how long to wait for the migration lock, and for each lock of a table; default `'10m'`.
     * @returns The ids of the migrations that it reverted, newest first.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlaneschemarollback | schema.rollback}
     */
    rollback(options: RollbackOptions): Promise<{ reverted: string[] }>;

    /**
     * Drops every table that sqlane created under the prefix, in any version, with their data: `<p>migrations` last.
     * Stop the other processes on the prefix first. It drops only the tables of sqlane: when `<p>jobs` is not a table
     * of sqlane and `<p>migrations` does not record `0001_initial`, it rejects with a `ConfigError` and drops nothing.
     * Also a `ConfigError` when a recorded migration is unknown to this version, or on a started or draining instance.
     * @param options `lockTimeout`: how long to wait for the migration lock, and for the locks of the tables; default
     *     `'10m'`.
     * @returns The tables that existed.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlaneschemadrop | schema.drop}
     */
    drop(options?: DropOptions): Promise<{ dropped: string[] }>;

    /**
     * What `migrate()` would do, by the records of the migrations: a read, for a readiness probe. It never throws on a
     * mismatch.
     * @returns `ok` when no migration that the installed major needs is missing; the missing ids, required (tagged up
     *     to `X.0.0` of the installed major) or optional; the recorded ids unknown to this version.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlaneschemagetmigrationstatus}
     */
    getMigrationStatus(): Promise<MigrationStatus>;

    /**
     * Whether the queries of this version find what they need, by the catalog: the tables, columns (type, nullability,
     * collation) and indexes that its migrations create, by name. Anything extra is ignored. A read, for a readiness
     * probe: it never throws on a mismatch.
     * @returns `ok` when no problem is required, and the problems.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlaneschemafindschemaproblems}
     */
    findSchemaProblems(): Promise<SchemaProblems>;
}

/**
 * The lanes in the database: `sqlane.lanes`. A lane is the jobs that share a name; their default options come from its
 * definition. A runner runs a lane in a process: `runner.mount([defineHandler(lane, fn)])`.
 * @template C The connections that the pauses accept as `connection`: those of the adapter.
 * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlanelanesstats | lanes}
 */
export interface SqlaneLanes<C = any> {
    /**
     * Pauses a lane in every process: no runner claims its jobs, from its next poll (or hint). Stored in the
     * database: it holds across restarts and deploys, until `resumeGlobally()`. The running jobs finish; enqueues and
     * schedules go on, and their jobs wait pending. Its blocked jobs take no room of a key that other lanes share. A
     * lane with no job yet is fine: pause it before its first deploy. Idempotent.
     * @param params `connection` (required): a client in your transaction, or a pool. `lane`: a lane definition, or
     *     the name of a lane.
     * @returns Once the pause is written.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlanelanespauseglobally-and-resumeglobally | lanes.pauseGlobally}
     */
    pauseGlobally(params: LanePauseParams<C>): Promise<void>;

    /**
     * Resumes a lane that `pauseGlobally()` paused: its blocked jobs are unblocked as far as their keys allow, this
     * process wakes, and the hint (if configured) wakes the others: after the commit of `connection`, when the adapter
     * can tell; else at once. A lane that is not paused: nothing to resume. Idempotent.
     * @param params `connection` (required): a client in your transaction, or a pool. `lane`: a lane definition, or
     *     the name of a lane.
     * @returns Once the resume is written; with a pool (or an ORM instance), also once the blocked jobs of the lane are
     *     unblocked and this process is woken. In your transaction, that work waits for your commit.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlanelanespauseglobally-and-resumeglobally | lanes.resumeGlobally}
     */
    resumeGlobally(params: LanePauseParams<C>): Promise<void>;

    /**
     * Counts the jobs of each lane, for monitoring and alerts. A growing `oldestDueAgeMs` usually means that no
     * process runs the lane, or that the workers can't keep up; a growing `blocked`, that a key of a global limit
     * holds its jobs back (see `jobs.keyStats`). It reads every row kept: mind the interval of a metric scrape.
     * @returns One entry per lane with jobs in any status, and per globally paused lane, sorted by name. The failed and
     *     completed jobs count until the cleanup deletes them.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlanelanesstats | lanes.stats}
     */
    stats(): Promise<LaneStats[]>;

    /**
     * The fair groups of one lane with a pending, blocked or running job, worst first: for alerts such as "a tenant
     * has waited too long", and to see who holds the backlog. A paused lane's `oldestDueAgeMs` keeps growing: check
     * `stats()` `pausedGlobally` too. It reads the unfinished rows of the lane: mind the interval of a metric scrape.
     * Rejects with a `ConfigError` when the schema lacks `0011_fair_groups`.
     * @param lane A lane definition, or the name of a lane.
     * @param options `limit` (1–1000, default 100) and `orderBy` (`'oldestDue'`, default, or `'pending'`).
     * @returns At most `limit` groups, and `truncated` when more matched. A lane without groups: one entry, `null`.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlanelanesgroupstats | lanes.groupStats}
     */
    groupStats(lane: LaneDefinition | string, options?: GroupStatsOptions): Promise<GroupStatsPage>;
}

/**
 * The jobs in the database: `sqlane.jobs`. Read them; retry, rerun, cancel or remove them in bulk; see the keys of the
 * global limits. Before `start()` and after `close()` too.
 * @template C The connections that the bulk methods accept as `connection`: those of the adapter.
 * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlanejobsget | jobs}
 */
export interface SqlaneJobs<C = any> {
    /**
     * Reads one job, with its payload.
     * @param jobId The full id, as `enqueue` returns it: `<lane>:<dedupeKey>`, a schedule's job id, or a ULID.
     * @returns The job. Null: no job has this id, or the string cannot be a job id.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlanejobsget | jobs.get}
     */
    get<P = any>(jobId: string): Promise<JobRecord<P> | null>;

    /**
     * Lists the jobs of one lane, or of one reply lane across all lanes, newest first: by enqueue time, then by id. A
     * page has at most `limit` jobs; pass its `nextCursor` to read the next one, with the same filter.
     * @param filter `lane`, a lane definition or the name of a lane; `replyLane`, a reply lane or its name, with or
     *     without `lane`; and `status`, one status or a list. Without `status`: every status. Without `lane`: payloads
     *     typed `any`. `scheduleKey`, with `lane`: the jobs of that schedule of the lane.
     * @param options `limit` (1 to 1000, default 100), `cursor` (the `nextCursor` of the previous page),
     *     `includePayload` (default `false`).
     * @returns A page: its jobs, and the cursor of the next page, null on the last page.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlanejobslist | jobs.list}
     */
    list<J extends LaneDefinition | string>(
        filter: JobFilter<J>,
        options?: ListJobsOptions,
    ): Promise<JobPage<HandlerPayload<J>>>;

    /**
     * Runs failed jobs again: pending, due now, or when the lingering slots of an earlier run end, with the same id
     * and enqueue time. A job without a payload is not retried.
     * @param params `connection` (required: a client in your transaction, or a pool), and `jobIds`, up to 1000 full
     *     ids, or `matching`: `lane`, `replyLane` or both, and `status` (`'failed'`, the default). Or `mode: 'batches'`
     *     with `matching` and no `connection`: short transactions on sqlane's own pool. `budget` (`'reset'`, the
     *     default: attempts and stalls back to 0; `'one_more'`: one more attempt), `strict` (with `jobIds`),
     *     `includeAffectedJobIds`.
     * @returns The count of the retried jobs, their ids with `includeAffectedJobIds`, and the ignored ids.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlanejobsretry | jobs.retry}
     */
    retry(params: RetryParams<C>): Promise<BulkResult>;

    /**
     * Runs completed jobs again: pending, due now, or when the lingering slots of an earlier run end, with the same
     * id, enqueue time and payload; attempts and stalls back to 0. A job without a payload is not rerun.
     * @param params `connection` (required: a client in your transaction, or a pool), and `jobIds`, up to 1000 full
     *     ids, or `matching`: `lane`, `replyLane` or both, and `status` (`'completed'`, the default). Or
     *     `mode: 'batches'` with `matching` and no `connection`: short transactions on sqlane's own pool. `strict`
     *     (with `jobIds`), `includeAffectedJobIds`.
     * @returns The count of the rerun jobs, their ids with `includeAffectedJobIds`, and the ignored ids.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlanejobsrerun | jobs.rerun}
     */
    rerun(params: BulkParams<C>): Promise<BulkResult>;

    /**
     * Cancels pending and blocked jobs: they fail at once, with a `JobCancelledError`, without a failure job. A
     * running job is not changed. A job with a reply address replies an `error` with the `JobCancelledError`, in the
     * same transaction.
     * @param params `connection` (required: a client in your transaction, or a pool), and `jobIds`, up to 1000 full
     *     ids, or `matching`: `lane`, `replyLane` or both, and `status` (`'pending'`, `'blocked'`; both by default). Or
     *     `mode: 'batches'` with `matching` and no `connection`: short transactions on sqlane's own pool. `strict`
     *     (with `jobIds`), `includeAffectedJobIds`.
     * @returns The count of the cancelled jobs, their ids with `includeAffectedJobIds`, and the ignored ids.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlanejobscancel | jobs.cancel}
     */
    cancel(params: BulkParams<C>): Promise<BulkResult>;

    /**
     * Deletes jobs with their payloads, reply addresses and progress, in any status but running. Their dedupe keys are
     * free again. A pending or blocked job with a reply address replies an `error` with a `JobRemovedError`, in the
     * same transaction.
     * @param params `connection` (required: a client in your transaction, or a pool), and `jobIds`, up to 1000 full
     *     ids, or `matching`: `lane`, `replyLane` or both, and `status` (`'pending'`, `'blocked'`, `'completed'`,
     *     `'failed'`; all four by default). Or `mode: 'batches'` with `matching` and no `connection`: short
     *     transactions on sqlane's own pool. `strict` (with `jobIds`), `includeAffectedJobIds`.
     * @returns The count of the removed jobs, their ids with `includeAffectedJobIds`, and the ignored ids.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlanejobsremove | jobs.remove}
     */
    remove(params: BulkParams<C>): Promise<BulkResult>;

    /**
     * The keys of the global limits with blocked jobs, or with held or lingering slots, worst first: for alerts on a
     * blocked chain (`orderBy: 'blocked'`) or a key held too long (`orderBy: 'held'`). One statement, whose cost grows
     * with the number of blocked keys: poll it at the pace of an alert.
     * @param options `limit` (1 to 1000, default 100), `type` (`'concurrency'` or `'rate'`; default: all types),
     *     `orderBy` (`'blocked'`, the default, or `'held'`).
     * @returns The keys of the page, and `truncated` when more keys matched.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlanejobskeystats | jobs.keyStats}
     */
    keyStats(options?: KeyStatsOptions): Promise<KeyStatsPage>;
}

/**
 * The schedules in the database: `sqlane.schedules`. No runner needed, before `start()` and after `close()` too.
 * @template C The connections that the pauses accept as `connection`: those of the adapter.
 * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlaneschedulesget | schedules}
 */
export interface SqlaneSchedules<C = any> {
    /**
     * Reads one schedule. No runner needed. A code-defined schedule has a row once a started runner has mounted it.
     * @param params `schedule`: its lane and key, or its definition.
     * @returns The schedule, or null when the lane has none with the key.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlaneschedulesget | schedules.get}
     */
    get<L extends LaneDefinition | string>(params: {
        readonly schedule: ScheduleRef<L> | ScheduleDefinition<any>;
    }): Promise<ScheduleRecord<HandlerPayload<L>> | null>;

    /**
     * Lists the schedules, by lane then key (each exactly once while you page), or by next scheduled time. A page has
     * at most `limit` schedules; pass its `nextCursor` to read the next one, with the same filter and order.
     * @param params `filter` (`lane`: one or several; `labels`; `definedIn`; `paused`; `minFailedJobsInARow`;
     *     `minOverdue`; `firingProblem`), `limit` (1 to 1000, default 100), `cursor`, `orderBy` (`'laneAndKey'`,
     *     default, or `'nextScheduledAt'`), `includePayload` (default `false`).
     * @returns A page: its schedules, and the cursor of the next page, null on the last page.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlanescheduleslist | schedules.list}
     */
    list(params?: ListSchedulesOptions): Promise<SchedulePage>;

    /**
     * Creates a database-defined schedule: its first scheduled time is the first after the write, by the database
     * clock (an `every` counts from the write). In your transaction, under a savepoint: a refusal writes nothing and
     * leaves the transaction usable. The runners that mount a handler of the lane, or `defineScheduleFiring(lane)`,
     * fire it.
     * @param params `connection`: your transaction, or a pool (required). `schedule`: its lane definition, key, timing
     *     and payload; `labels`, `catchUp`, `overlap`, `jitter`. `ifExists`: when the lane has a schedule with the key,
     *     of either kind: `'throw'` (default, `ScheduleAlreadyExistsError`) or `'keep'` (outcome `'kept_existing'`).
     * @returns Its outcome and next scheduled time.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlaneschedulescreate-and-createmany | schedules.create}
     */
    create<J extends LaneDefinition>(params: {
        readonly connection: C;
        readonly schedule: ScheduleItem<J>;
        readonly ifExists?: 'throw' | 'keep';
    }): Promise<ScheduleWriteResult>;

    /**
     * Creates 1 to 1000 database-defined schedules of one lane, with different keys, in one call.
     * @param params As `create`, with `schedules`; `ifInvalid`: `'throw'` (default: one invalid item rejects the call,
     *     nothing written) or `'report'` (outcome `'invalid'`, the others written).
     * @returns One result per item, in order.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlaneschedulescreate-and-createmany | schedules.createMany}
     */
    createMany<J extends LaneDefinition>(params: {
        readonly connection: C;
        readonly schedules: readonly ScheduleItem<J>[];
        readonly ifExists?: 'throw' | 'keep';
        readonly ifInvalid?: 'throw' | 'report';
    }): Promise<ScheduleWriteResult[]>;

    /**
     * Creates the schedule, or changes the given fields of the stored database-defined one. An omitted optional field
     * gets its default on create and keeps its value on change. Never touches pauses or history. Throws
     * `ScheduleDefinedInCodeError` for a code-defined key.
     * @param params `connection` (required), `schedule`: as in `create`.
     * @returns `'created'`, `'updated'` (with `changedFields`) or `'unchanged'` (nothing written).
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlaneschedulesupsert-and-upsertmany | schedules.upsert}
     */
    upsert<J extends LaneDefinition>(params: {
        readonly connection: C;
        readonly schedule: ScheduleItem<J>;
    }): Promise<ScheduleWriteResult>;

    /**
     * `upsert` of 1 to 1000 schedules of one lane, with different keys. A code-defined key: outcome
     * `'defined_in_code'`, not written.
     * @param params `connection` (required), `schedules`, `ifInvalid` (`'throw'` or `'report'`).
     * @returns One result per item, in order.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlaneschedulesupsert-and-upsertmany | schedules.upsertMany}
     */
    upsertMany<J extends LaneDefinition>(params: {
        readonly connection: C;
        readonly schedules: readonly ScheduleItem<J>[];
        readonly ifInvalid?: 'throw' | 'report';
    }): Promise<ScheduleWriteResult[]>;

    /**
     * Changes the given fields of a database-defined schedule. `timing` and `payload` are replaced whole; a changed
     * timing starts from the write. Throws `ScheduleNotFoundError` (unless `ifNotFound: 'report'`: outcome
     * `'not_found'`) and `ScheduleDefinedInCodeError`.
     * @param params `connection` (required), `schedule`: its lane (definition or name), key, and the fields to change.
     * @returns `'updated'` (with `changedFields`), `'unchanged'` or `'not_found'`.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlaneschedulesupdate-and-updatemany | schedules.update}
     */
    update<J extends LaneDefinition | string>(params: {
        readonly connection: C;
        readonly schedule: ScheduleChange<J>;
        readonly ifNotFound?: 'throw' | 'report';
    }): Promise<ScheduleWriteResult>;

    /**
     * `update` of 1 to 1000 schedules of one lane, with different keys. A code-defined key: outcome
     * `'defined_in_code'`.
     * @param params `connection` (required), `schedules`, `ifNotFound`, `ifInvalid`.
     * @returns One result per item, in order.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlaneschedulesupdate-and-updatemany | schedules.updateMany}
     */
    updateMany<J extends LaneDefinition | string>(params: {
        readonly connection: C;
        readonly schedules: readonly ScheduleChange<J>[];
        readonly ifNotFound?: 'throw' | 'report';
        readonly ifInvalid?: 'throw' | 'report';
    }): Promise<ScheduleWriteResult[]>;

    /**
     * Pauses schedules with a reason, in every process: no runner fires them; their scheduled times during the pause
     * are skipped. A schedule is paused while it has a reason: a pause with another reason adds it (both kept, oldest
     * first); a pause with a reason already there changes nothing. Never creates a schedule. Writes never touch pauses.
     * @param params `connection` (required, except `mode: 'batches'`); exactly one of `schedule`, `schedules` (1 to
     *     1000) and `matching` (`lane` or `labels`, `definedIn`); `ifNotFound` (`'throw'`, default, or `'report'`);
     *     `reason` (1 to 64 printable ASCII).
     * @returns `matchedCount`, `affectedCount`, `notFound`.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlaneschedulespause-and-resume | schedules.pause}
     */
    pause(params: SchedulePauseParams<C>): Promise<ScheduleBulkResult>;

    /**
     * Removes one reason of the pause of schedules. When none is left, the schedule fires again from the first time
     * after the resume: no backlog.
     * @param params As `pause`.
     * @returns `matchedCount`, `affectedCount` (the schedules that had the reason), `notFound`.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlaneschedulespause-and-resume | schedules.resume}
     */
    resume(params: SchedulePauseParams<C>): Promise<ScheduleBulkResult>;

    /**
     * Deletes schedules with their labels, pauses and history. Their jobs stay, unless `cancelWaitingJobs`. After the
     * commit no runner adds a job of them; a fire in flight ends first (the remove waits for it).
     * @param params As `pause`, without `reason`; `allowCodeDefined` (default false: a code-defined one throws
     *     `ScheduleDefinedInCodeError`), `cancelWaitingJobs` (default false).
     * @returns `matchedCount`, `affectedCount`, `notFound`, `cancelledJobCount`.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlaneschedulesremove | schedules.remove}
     */
    remove(params: ScheduleRemoveParams<C>): Promise<ScheduleBulkResult & { cancelledJobCount: number }>;

    /**
     * Adds one extra job now, in your transaction, with the stored payload and the lane definition's options. Paused or
     * not; no jitter; it is not the schedule's `lastJob`. Its id: `<lane>:schedule:<key>:run_now:<ULID>`. Throws
     * `ScheduleNotFoundError`.
     * @param params `connection` (required), `schedule`: its lane definition and key.
     * @returns The id of the job.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlaneschedulesrunnow | schedules.runNow}
     */
    runNow<J extends LaneDefinition>(params: {
        readonly connection: C;
        readonly schedule: ScheduleRef<J>;
    }): Promise<{ jobId: string }>;

    /**
     * Moves every database-defined schedule of `from` to `to`, keeping key, timing, payload, labels, pauses, next time
     * and history. A key that `to` has stays in `from`.
     * @param params `connection` (required, except `mode: 'batches'`), `from`, `to` (a lane definition).
     * @returns `movedCount`, `conflictingKeys` (the first 1000), `conflictingCount`.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlaneschedulesmovetolane | schedules.moveToLane}
     */
    moveToLane(params: MoveToLaneParams<C>): Promise<MoveToLaneResult>;
}

/**
 * A sqlane, made by `createSqlane()`: the database side, one per process. It enqueues jobs, and reads and changes the
 * jobs, the schedules and the tables, for every process. A process that runs jobs adds a runner over it:
 * `createRunner()`.
 * @template C The connections that `enqueue` accepts: those of the adapter's driver or ORM.
 * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md | API reference}
 */
export interface Sqlane<C> {
    /**
     * Adds one job with your connection, in your transaction: the job commits or rolls back with your data, and a
     * worker runs it after the commit.
     *
     * A connection or a transaction client must be in a transaction: sqlane cannot always detect one. A pool: sqlane
     * runs the insert in a short transaction of its own.
     * @param connection Your transaction, or a connection in one, of the adapter's library; or a pool.
     * @param lane A lane definition: it gives the job its options.
     * @param payload JSON. With a typed definition, such as `defineLane<{ orderId: number }>(…)`, its type is checked.
     * @param options `dedupeKey` to dedupe; `delay` or `runAt`; overrides of the definition for this job; `replyTo`,
     *     the reply lane that gets a reply job at each end of the job, and its `correlation`. An existing job
     *     (`created: false`) keeps its own options and address.
     * @returns The job id, and `created: false` when a job with this id exists already: nothing was added.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlaneenqueue | enqueue}
     */
    enqueue<J extends LaneDefinition, P, Correlation = any, V = Correlation>(
        connection: C,
        lane: J,
        payload: EnqueuePayload<J, P>,
        options?: EnqueueOptions<HandlerResult<J>, Correlation, V>,
    ): Promise<EnqueueResult>;

    /**
     * Adds several jobs of one lane in one call, with your connection, in your transaction. sqlane checks all the items
     * before it writes, so one bad item adds no job.
     * @param connection Your transaction, or a connection in one, of the adapter's library; or a pool.
     * @param lane A lane definition: it gives the jobs their options.
     * @param items Each a `payload` and optional `options`, as in `enqueue`. All items share one reply lane type: make
     *     one call per reply lane type.
     * @returns The results, in the order of the items. Two items with one `dedupeKey`: the first adds the job, the
     *     next get `created: false`.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlaneenqueuemany | enqueueMany}
     */
    enqueueMany<J extends LaneDefinition, P, Correlation = any, V = Correlation>(
        connection: C,
        lane: J,
        items: readonly EnqueueManyItem<J, P, Correlation, V>[],
    ): Promise<EnqueueResult[]>;

    /**
     * Closes the runner of this sqlane, if any (see `runner.close()`), with these options, then stops publishing hints
     * and unsubscribes from the hint. It never ends your pools: close them after it. The enqueues still work after it,
     * without a hint.
     * @param options `deadline` (default `'30s'`); `mode`: `'release'` (default) puts unfinished jobs back in the
     *     queue without using an attempt; `exitsBy`: the latest time the process exits.
     * @returns Resolves when the runner is closed: its handlers have settled or the deadline has passed. It never
     *     rejects because of its options.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#runnerclose | close}
     */
    close(options?: CloseOptions): Promise<void>;

    /** The lanes: count the jobs of each lane; pause and resume a lane in every process. */
    readonly lanes: SqlaneLanes<C>;

    /** The jobs in the database: read them; retry, rerun, cancel or remove them in bulk. */
    readonly jobs: SqlaneJobs<C>;

    /** The schedules: create, change, list, pause, resume, remove, run now and move them. */
    readonly schedules: SqlaneSchedules<C>;

    /** The `sqlane_*` tables: create, update, roll back or drop them; check them. */
    readonly schema: SqlaneSchema;
}

/**
 * The parts of one `runner.mount()` call.
 * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#runnermount | Mount}
 */
export interface Mount {
    /**
     * Removes the parts of the mount from this process: it stops claiming their lanes and firing their schedules here,
     * at once. A claim or a fire in flight completes with the old parts; the jobs that run go on to their end, and
     * `close()` waits for them. The lanes can be mounted again at once, with any handler: the old jobs still running
     * count toward its local limits and its share. Sync and idempotent. During `drain()`: a `ConfigError`.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#mountunmount | Mount.unmount}
     */
    unmount(): void;
}

/**
 * The runner of this process, made by `createRunner()`: it runs the handlers and fires the
 * schedules that it mounts. Its methods act on this process, sync, but `start`, `drain` and `close`. The
 * methods of the sqlane act on the database, for every process.
 * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlane-runner | Runner}
 */
export interface Runner {
    /**
     * Runs the handlers and fires the schedules of the parts in this process, from now on: before `start()`, or after
     * it (it claims and fires at once). A schedule fires here whether its lane is handled here or not.
     *
     * Throws a `ConfigError` for a lane handled here already, a schedule id mounted here already, two definitions
     * with one name among the mounted lanes and their failure lanes, two maxes of one local limit, global limits
     * without a `timeout`, or a schedule whose job would be refused (payload size, limits); nothing is mounted then.
     * During `drain()`: a `ConfigError`. After `close()`: a `ClosedError`.
     * @param parts Handlers from `defineHandler()`, schedules from `defineSchedule()`, and firings from
     *     `defineScheduleFiring()`. A handler of a lane also fires its database-defined schedules.
     * @returns The mount: `unmount()` removes all its parts.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#runnermount | runner.mount}
     */
    mount(parts: readonly (LaneHandler<any> | ScheduleDefinition<any> | ScheduleFiring<any>)[]): Mount;

    /**
     * This process stops claiming the jobs of the lane, for the life of the runner: before it is mounted too, and
     * across an unmount and a mount. Its running jobs finish; its schedules go on; the enqueues of the lane in this
     * process send the hint to the others. Idempotent.
     * @param lane A lane definition or the name of a lane.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#runnerpauselocally-and-resumelocally | runner.pauseLocally}
     */
    pauseLocally(lane: LaneDefinition | string): void;

    /**
     * This process claims the jobs of the lane again, at once. Idempotent.
     * @param lane A lane definition or the name of a lane.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#runnerpauselocally-and-resumelocally | runner.resumeLocally}
     */
    resumeLocally(lane: LaneDefinition | string): void;

    /**
     * A schedule in this process: by its lane and key.
     * @param schedule A schedule definition.
     * @returns Whether a schedule of its lane and key is mounted here.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#runnergetstatus | runner.getStatus}
     */
    getStatus(schedule: ScheduleDefinition<any>): ScheduleRunStatus;

    /**
     * A lane in this process. An unknown name: `mounted: false`.
     * @param lane A lane definition or the name of a lane.
     * @returns Whether a handler of the lane is mounted here, whether it is paused here, and its jobs that run here.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#runnergetstatus | runner.getStatus}
     */
    getStatus(lane: LaneDefinition | string): LaneRunStatus;

    /**
     * Starts this process: it claims and runs the due jobs of the mounted lanes that no pause holds, renews leases,
     * recovers stalled jobs, deletes expired ones and fires the mounted schedules. A second call does nothing.
     *
     * Rejects with a `ConfigError` for a missing table, a server that fails the check of the adapter's `dialect`, or a
     * call during `drain()`.
     * If the database is down, it resolves anyway, emits an `error` event, and retries.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#runnerstart | runner.start}
     */
    start(): Promise<void>;

    /**
     * For tests: runs the due jobs of the mounted lanes that no pause holds, until none is left, without `start()`. It
     * fires no schedule. After `start()`: a `ConfigError`.
     * @param options `timeout` (default `'10s'`), and `includeDelayed` to run delayed jobs and retries at once.
     * @returns The jobs that completed, the attempts that will be retried, and the jobs that failed for good.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#runnerdrain | runner.drain}
     */
    drain(options?: DrainOptions): Promise<DrainResult>;

    /**
     * Stops this process: it claims no more jobs, fires no more schedules, waits for the running handlers until the
     * deadline, then aborts their `signal`. It never ends your pools. `sqlane.close()` closes the runner too.
     * @param options `deadline` (default `'30s'`); `mode`: `'release'` (default) puts unfinished jobs back in the
     *     queue without using an attempt; `exitsBy`: the latest time the process exits.
     * @returns Resolves when the handlers have settled or the deadline has passed. It never rejects because of its
     *     options.
     * @see {@link https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#runnerclose | runner.close}
     */
    close(options?: CloseOptions): Promise<void>;
}
