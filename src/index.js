// The public API of sqlane. See docs/design.md.

export { backoffDelay } from './backoff.js';
export { createRunner } from './create_runner.js';
export { createSqlane } from './create_sqlane.js';
export { defineConcurrencyLimit } from './define_concurrency_limit.js';
export { defineDatabaseScheduleFiring } from './define_schedule_firing.js';
export { defineHandler } from './define_handler.js';
export { defineLane } from './define_lane.js';
export { defineRateLimit } from './define_rate_limit.js';
export { defineSchedule } from './define_schedule.js';
export { nextScheduledTimes } from './schedule_timing.js';
export {
    ClosedError,
    ConfigError,
    DrainTimeoutError,
    FatalJobError,
    IgnoredJobsError,
    InvalidConcurrencyLimitError,
    InvalidParamsError,
    InvalidRateLimitError,
    InvalidResultError,
    InvalidScheduleError,
    InvalidStateError,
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
    SchemaNotReadyError,
    ShutdownError,
    SqlaneError,
} from './errors.js';

// Every typedef of types.js, as itself: a signature of sqlane and the type that an app imports from '@sqlane/core' are
// then one alias, and TypeScript infers a generic alias's type arguments only from the same alias (a wrapper
// `<J>(params: EnqueueParams<C, J>) => sqlane.enqueue(params)` needs no `<J>`). A typedef here would be a new alias.
export * from './types.js';

// The interfaces of sqlane.ts and the typedefs of errors.js: not aliases of a generic type (an interface is one type
// whatever names it; a non-generic alias of an alias is the same type), so a typedef keeps them the same type.
/**
 * @typedef {import('./sqlane.js').SqlaneJobs<C>} SqlaneJobs
 * @template [C=any]
 */
/**
 * @typedef {import('./sqlane.js').SqlaneLanes<C>} SqlaneLanes
 * @template [C=any]
 */
/**
 * @typedef {import('./sqlane.js').SqlaneSchedules<C>} SqlaneSchedules
 * @template [C=any]
 */
/** @typedef {import('./sqlane.js').SqlaneSchema} SqlaneSchema */
/** @typedef {import('./sqlane.js').Mount} Mount */
/** @typedef {import('./sqlane.js').Runner} Runner */
/** @typedef {import('./errors.js').SqlaneErrorCode} SqlaneErrorCode */
/** @typedef {import('./errors.js').SchemaNotReadyReason} SchemaNotReadyReason */
/** @typedef {import('./errors.js').SchemaNotReadyErrorOptions} SchemaNotReadyErrorOptions */
/** @typedef {import('./errors.js').RateLimitedErrorOptions} RateLimitedErrorOptions */
/** @typedef {import('./errors.js').IgnoredJobsErrorOptions} IgnoredJobsErrorOptions */
/** @typedef {import('./errors.js').FatalJobErrorOptions} FatalJobErrorOptions */
/** @typedef {import('./errors.js').RetryJobErrorOptions} RetryJobErrorOptions */
/** @typedef {import('./errors.js').InvalidScheduleErrorOptions} InvalidScheduleErrorOptions */
/** @typedef {import('./errors.js').ScheduleAlreadyExistsErrorOptions} ScheduleAlreadyExistsErrorOptions */
/** @typedef {import('./errors.js').ScheduleNotFoundErrorOptions} ScheduleNotFoundErrorOptions */
/** @typedef {import('./errors.js').ScheduleDefinedInCodeErrorOptions} ScheduleDefinedInCodeErrorOptions */
