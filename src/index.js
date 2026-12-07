// The public API of sqlane. See docs/design.md.

export { backoffDelay } from './backoff.js';
export { createRunner } from './create_runner.js';
export { createSqlane } from './create_sqlane.js';
export { defineConcurrencyLimit } from './define_concurrency_limit.js';
export { defineHandler } from './define_handler.js';
export { defineLane } from './define_lane.js';
export { defineRateLimit } from './define_rate_limit.js';
export { defineSchedule } from './define_schedule.js';
export { defineScheduleFiring } from './define_schedule_firing.js';
export { nextScheduledTimes } from './schedule_timing.js';
export {
    ClosedError,
    ConfigError,
    DrainTimeoutError,
    FatalJobError,
    IgnoredJobsError,
    InvalidConcurrencyLimitError,
    InvalidOptionsError,
    InvalidRateLimitError,
    InvalidResultError,
    InvalidScheduleError,
    JobCancelledError,
    JobRemovedError,
    JobTimeoutError,
    LeaseLostError,
    MigrationLockTimeoutError,
    MissingPayloadError,
    PayloadTooLargeError,
    RateLimitedError,
    RetryJobError,
    ScheduleAlreadyExistsError,
    ScheduleDefinedInCodeError,
    ScheduleNotFoundError,
    ShutdownError,
    SqlaneError,
} from './errors.js';

/**
 * @typedef {import('./types.js').Adapter<C>} Adapter
 * @template C
 */
/**
 * @typedef {import('./types.js').Sqlane<C>} Sqlane
 * @template C
 */
/**
 * @typedef {import('./sqlane.js').SqlaneJobs<C>} SqlaneJobs
 * @template [C=any]
 */
/** @typedef {import('./sqlane.js').SqlaneLanes} SqlaneLanes */
/**
 * @typedef {import('./sqlane.js').SqlaneSchedules<C>} SqlaneSchedules
 * @template [C=any]
 */
/** @typedef {import('./sqlane.js').SqlaneSchema} SqlaneSchema */
/**
 * @typedef {import('./types.js').SqlaneOptions<C>} SqlaneOptions
 * @template C
 */
/**
 * @typedef {import('./types.js').Jsonable<T>} Jsonable
 * @template T
 */
/**
 * @typedef {import('./types.js').Backoff<P>} Backoff
 * @template [P=any]
 */
/**
 * @typedef {import('./types.js').BackoffContext<P>} BackoffContext
 * @template [P=any]
 */
/** @typedef {import('./types.js').BackoffDelayParams} BackoffDelayParams */
/**
 * @typedef {import('./types.js').BackoffFunction<P>} BackoffFunction
 * @template [P=any]
 */
/** @typedef {import('./types.js').BackoffRule} BackoffRule */
/**
 * @typedef {import('./types.js').BulkParams<C>} BulkParams
 * @template [C=any]
 */
/** @typedef {import('./types.js').BulkResult} BulkResult */
/** @typedef {import('./types.js').CloseOptions} CloseOptions */
/** @typedef {import('./types.js').ConcurrencyLimit} ConcurrencyLimit */
/** @typedef {import('./types.js').ConcurrencyLimitOptions} ConcurrencyLimitOptions */
/** @typedef {import('./types.js').ConcurrencyLimitKey} ConcurrencyLimitKey */
/** @typedef {import('./types.js').Dialect} Dialect */
/** @typedef {import('./types.js').DrainOptions} DrainOptions */
/** @typedef {import('./types.js').DrainResult} DrainResult */
/** @typedef {import('./types.js').Duration} Duration */
/**
 * @typedef {import('./types.js').EnqueueManyItem<J, P, Correlation, V>} EnqueueManyItem
 * @template J
 * @template P
 * @template Correlation
 * @template V
 */
/**
 * @typedef {import('./types.js').EnqueueOptions<R, Correlation, V>} EnqueueOptions
 * @template [R=any]
 * @template [Correlation=any]
 * @template [V=Correlation]
 */
/** @typedef {import('./types.js').EnqueueOptionsWithoutReply} EnqueueOptionsWithoutReply */
/** @typedef {import('./types.js').EnqueueResult} EnqueueResult */
/** @typedef {import('./types.js').Executor} Executor */
/** @typedef {import('./types.js').FailedJobPayload} FailedJobPayload */
/**
 * @typedef {import('./types.js').ForwardedReply<R>} ForwardedReply
 * @template [R=unknown]
 */
/** @typedef {import('./types.js').ForwardReplyOptions} ForwardReplyOptions */
/**
 * @typedef {import('./types.js').Handler<P, R>} Handler
 * @template [P=any]
 * @template [R=any]
 */
/**
 * @typedef {import('./types.js').HandlerContext<P, R>} HandlerContext
 * @template [P=any]
 * @template [R=any]
 */
/**
 * @typedef {import('./types.js').HandlerPayload<J>} HandlerPayload
 * @template J
 */
/**
 * @typedef {import('./types.js').HandlerResult<J>} HandlerResult
 * @template J
 */
/**
 * @typedef {import('./types.js').HandlerReturn<R>} HandlerReturn
 * @template R
 */
/** @typedef {import('./types.js').HandlerOptions} HandlerOptions */
/** @typedef {import('./types.js').Hint} Hint */
/** @typedef {import('./types.js').JobDefaults} JobDefaults */
/**
 * @typedef {import('./types.js').LaneDefinition<P, R>} LaneDefinition
 * @template [P=any]
 * @template [R=unknown]
 */
/**
 * @typedef {import('./types.js').LaneHandler<P>} LaneHandler
 * @template [P=any]
 */
/** @typedef {import('./types.js').JobError} JobError */
/**
 * @typedef {import('./types.js').JobFilter<J>} JobFilter
 * @template {import('./types.js').LaneDefinition | string} [J=import('./types.js').LaneDefinition | string]
 */
/** @typedef {import('./types.js').JobInfo} JobInfo */
/** @typedef {import('./types.js').JsonValue} JsonValue */
/**
 * @typedef {import('./types.js').JobPage<P>} JobPage
 * @template [P=any]
 */
/**
 * @typedef {import('./types.js').JobRecord<P>} JobRecord
 * @template [P=any]
 */
/**
 * @typedef {import('./types.js').LaneOptions<P>} LaneOptions
 * @template [P=any]
 */
/** @typedef {import('./types.js').JobScope} JobScope */
/**
 * @typedef {import('./types.js').JobTargets<C>} JobTargets
 * @template [C=any]
 */
/**
 * @typedef {import('./types.js').LanePauseParams<C>} LanePauseParams
 * @template [C=any]
 */
/** @typedef {import('./types.js').LaneStats} LaneStats */
/** @typedef {import('./types.js').LaneRunStatus} LaneRunStatus */
/** @typedef {import('./sqlane.js').Mount} Mount */
/** @typedef {import('./sqlane.js').Runner} Runner */
/** @typedef {import('./types.js').RunnerOptions} RunnerOptions */
/** @typedef {import('./types.js').ScheduleRunStatus} ScheduleRunStatus */
/** @typedef {import('./types.js').JobStatus} JobStatus */
/** @typedef {import('./types.js').ListJobsOptions} ListJobsOptions */
/** @typedef {import('./types.js').KeyStats} KeyStats */
/** @typedef {import('./types.js').KeyStatsOptions} KeyStatsOptions */
/** @typedef {import('./types.js').KeyStatsPage} KeyStatsPage */
/** @typedef {import('./types.js').GroupStatsOptions} GroupStatsOptions */
/** @typedef {import('./types.js').GroupStats} GroupStats */
/** @typedef {import('./types.js').GroupStatsPage} GroupStatsPage */
/** @typedef {import('./types.js').Logger} Logger */
/** @typedef {import('./types.js').MigrateOptions} MigrateOptions */
/** @typedef {import('./types.js').RollbackOptions} RollbackOptions */
/** @typedef {import('./types.js').DropOptions} DropOptions */
/** @typedef {import('./types.js').MigrationStatus} MigrationStatus */
/** @typedef {import('./types.js').SchemaProblem} SchemaProblem */
/** @typedef {import('./types.js').SchemaProblems} SchemaProblems */
/** @typedef {import('./types.js').RateLimit} RateLimit */
/** @typedef {import('./types.js').RateLimitKey} RateLimitKey */
/** @typedef {import('./types.js').RateLimitOptions} RateLimitOptions */
/**
 * @typedef {import('./types.js').ReplyPayload<R, Correlation>} ReplyPayload
 * @template [R=any]
 * @template [Correlation=null]
 */
/**
 * @typedef {import('./types.js').ReplyResult<R>} ReplyResult
 * @template R
 */
/**
 * @typedef {import('./types.js').ReplyTo<R, Correlation, V>} ReplyTo
 * @template R
 * @template [Correlation=null]
 * @template [V=Correlation]
 */
/** @typedef {import('./types.js').Retention} Retention */
/**
 * @typedef {import('./types.js').RetryParams<C>} RetryParams
 * @template [C=any]
 */
/** @typedef {import('./types.js').ScheduleFiredEvent} ScheduleFiredEvent */
/** @typedef {import('./types.js').ScheduleJobNotAddedEvent} ScheduleJobNotAddedEvent */
/**
 * @typedef {import('./types.js').ScheduleDefinition<P>} ScheduleDefinition
 * @template [P=any]
 */
/**
 * @typedef {import('./types.js').ScheduleOptions<J, P>} ScheduleOptions
 * @template J
 * @template [P=any]
 */
/** @typedef {import('./types.js').ScheduleSettings} ScheduleSettings */
/** @typedef {import('./types.js').ScheduleTiming} ScheduleTiming */
/** @typedef {import('./types.js').CronTiming} CronTiming */
/** @typedef {import('./types.js').IntervalTiming} IntervalTiming */
/** @typedef {import('./types.js').StoredScheduleTiming} StoredScheduleTiming */
/** @typedef {import('./types.js').Labels} Labels */
/** @typedef {import('./types.js').CatchUp} CatchUp */
/** @typedef {import('./types.js').Overlap} Overlap */
/** @typedef {import('./types.js').DefinedIn} DefinedIn */
/**
 * @typedef {import('./types.js').ScheduleRef<L>} ScheduleRef
 * @template {import('./types.js').LaneDefinition | string} [L=import('./types.js').LaneDefinition | string]
 */
/** @typedef {import('./types.js').InvalidScheduleField} InvalidScheduleField */
/**
 * @typedef {import('./types.js').ScheduleItem<J>} ScheduleItem
 * @template {import('./types.js').LaneDefinition} [J=import('./types.js').LaneDefinition]
 */
/**
 * @typedef {import('./types.js').ScheduleChange<J>} ScheduleChange
 * @template {import('./types.js').LaneDefinition | string} [J=import('./types.js').LaneDefinition | string]
 */
/** @typedef {import('./types.js').ScheduleField} ScheduleField */
/** @typedef {import('./types.js').ScheduleWriteOutcome} ScheduleWriteOutcome */
/** @typedef {import('./types.js').ScheduleWriteResult} ScheduleWriteResult */
/** @typedef {import('./types.js').ScheduleScope} ScheduleScope */
/**
 * @typedef {import('./types.js').InTransaction<C>} InTransaction
 * @template [C=any]
 */
/** @typedef {import('./types.js').InBatches} InBatches */
/**
 * @typedef {import('./types.js').ScheduleTargets<C>} ScheduleTargets
 * @template [C=any]
 */
/**
 * @typedef {import('./types.js').SchedulePauseParams<C>} SchedulePauseParams
 * @template [C=any]
 */
/**
 * @typedef {import('./types.js').ScheduleRemoveParams<C>} ScheduleRemoveParams
 * @template [C=any]
 */
/** @typedef {import('./types.js').ScheduleBulkResult} ScheduleBulkResult */
/**
 * @typedef {import('./types.js').MoveToLaneParams<C>} MoveToLaneParams
 * @template [C=any]
 */
/** @typedef {import('./types.js').MoveToLaneResult} MoveToLaneResult */
/**
 * @typedef {import('./types.js').ScheduleFiring<P>} ScheduleFiring
 * @template [P=any]
 */
/** @typedef {import('./types.js').SchedulePause} SchedulePause */
/** @typedef {import('./types.js').ScheduleLastJob} ScheduleLastJob */
/** @typedef {import('./types.js').FiringProblem} FiringProblem */
/**
 * @typedef {import('./types.js').ScheduleRecord<P>} ScheduleRecord
 * @template [P=any]
 */
/** @typedef {import('./types.js').ScheduleFilter} ScheduleFilter */
/** @typedef {import('./types.js').ListSchedulesOptions} ListSchedulesOptions */
/**
 * @typedef {import('./types.js').SchedulePage<P>} SchedulePage
 * @template [P=any]
 */
/** @typedef {import('./types.js').JobSchedule} JobSchedule */
/** @typedef {import('./types.js').JobEventScheduleFields} JobEventScheduleFields */
/** @typedef {import('./types.js').ErrorEvent} ErrorEvent */
/** @typedef {import('./types.js').SqlaneEvent} SqlaneEvent */
