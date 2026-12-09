export type SqlaneErrorCode = 'CONFIG' | 'INVALID_PARAMS' | 'INVALID_STATE' | 'SCHEMA_NOT_READY' | 'PAYLOAD_TOO_LARGE' | 'INVALID_CONCURRENCY_LIMIT' | 'INVALID_RATE_LIMIT' | 'CLOSED' | 'DRAIN_TIMEOUT' | 'JOB_TIMEOUT' | 'SHUTDOWN' | 'LEASE_LOST' | 'MISSING_PAYLOAD' | 'JOB_CANCELLED' | 'IGNORED_JOBS' | 'JOB_REMOVED' | 'INVALID_RESULT' | 'FATAL_JOB' | 'RETRY_JOB' | 'RATE_LIMITED' | 'MIGRATION_LOCK_TIMEOUT' | 'INVALID_SCHEDULE' | 'SCHEDULE_ALREADY_EXISTS' | 'SCHEDULE_NOT_FOUND' | 'SCHEDULE_DEFINED_IN_CODE';
export type SchemaNotReadyReason = 'missing_migrations' | 'unknown_migrations';
export type SchemaNotReadyErrorOptions = ErrorOptions & {
    reason: SchemaNotReadyReason;
};
export type RateLimitedErrorOptions = {
    /**
     * From 0 to 7 d.
     */
    retryAfter: import('./types.js').Duration;
    /**
     * The rate limit, or the key of
     * it, to push back; without it, all the global rate keys of the job.
     */
    limit?: import('./types.js').RateLimit | import('./types.js').RateLimitKey;
    cause?: unknown;
};
export type IgnoredJobsErrorOptions = ErrorOptions & {
    ignoredJobs: readonly import('./types.js').BulkIgnoredJob[];
};
export type FatalJobErrorOptions = ErrorOptions & {
    details?: unknown;
};
export type RetryJobErrorOptions = ErrorOptions & {
    delay: import('./types.js').Duration;
};
export type InvalidScheduleErrorOptions = ErrorOptions & {
    invalidFields: readonly import('./types.js').InvalidScheduleField[];
};
export type ScheduleAlreadyExistsErrorOptions = ErrorOptions & {
    schedules: readonly {
        lane: string;
        key: string;
        definedIn: import('./types.js').DefinedIn;
    }[];
};
export type ScheduleNotFoundErrorOptions = ErrorOptions & {
    schedules: readonly {
        lane: string;
        key: string;
    }[];
};
export type ScheduleDefinedInCodeErrorOptions = ErrorOptions & {
    schedules: readonly {
        lane: string;
        key: string;
    }[];
};
/**
 * The `code` of a sqlane error: one per class, `CLOSED` and `INVALID_STATE` for an `InvalidStateError`. The list may
 * grow in a minor release.
 * @typedef {'CONFIG' | 'INVALID_PARAMS' | 'INVALID_STATE' | 'SCHEMA_NOT_READY' | 'PAYLOAD_TOO_LARGE'
 *     | 'INVALID_CONCURRENCY_LIMIT' | 'INVALID_RATE_LIMIT' | 'CLOSED' | 'DRAIN_TIMEOUT' | 'JOB_TIMEOUT' | 'SHUTDOWN'
 *     | 'LEASE_LOST' | 'MISSING_PAYLOAD' | 'JOB_CANCELLED' | 'IGNORED_JOBS' | 'JOB_REMOVED' | 'INVALID_RESULT'
 *     | 'FATAL_JOB' | 'RETRY_JOB' | 'RATE_LIMITED' | 'MIGRATION_LOCK_TIMEOUT' | 'INVALID_SCHEDULE'
 *     | 'SCHEDULE_ALREADY_EXISTS' | 'SCHEDULE_NOT_FOUND' | 'SCHEDULE_DEFINED_IN_CODE'} SqlaneErrorCode
 */
/**
 * Why sqlane's tables cannot serve a call: `missing_migrations`, a table, column, index or required migration is
 * missing (run `schema.migrate()`); `unknown_migrations`, the database has migrations that this version does not know
 * (a newer version migrated it). The list may grow in a minor release.
 * @typedef {'missing_migrations' | 'unknown_migrations'} SchemaNotReadyReason
 */
/** @typedef {ErrorOptions & { reason: SchemaNotReadyReason }} SchemaNotReadyErrorOptions */
/**
 * @typedef {object} RateLimitedErrorOptions
 * @property {import('./types.js').Duration} retryAfter From 0 to 7 d.
 * @property {import('./types.js').RateLimit | import('./types.js').RateLimitKey} [limit] The rate limit, or the key of
 *     it, to push back; without it, all the global rate keys of the job.
 * @property {unknown} [cause]
 */
/** @typedef {ErrorOptions & { ignoredJobs: readonly import('./types.js').BulkIgnoredJob[] }} IgnoredJobsErrorOptions */
/** @typedef {ErrorOptions & { details?: unknown }} FatalJobErrorOptions */
/** @typedef {ErrorOptions & { delay: import('./types.js').Duration }} RetryJobErrorOptions */
/**
 * @typedef {ErrorOptions & { invalidFields: readonly import('./types.js').InvalidScheduleField[] }}
 *     InvalidScheduleErrorOptions
 */
/**
 * @typedef {ErrorOptions & {
 *     schedules: readonly { lane: string, key: string, definedIn: import('./types.js').DefinedIn }[],
 * }} ScheduleAlreadyExistsErrorOptions
 */
/** @typedef {ErrorOptions & { schedules: readonly { lane: string, key: string }[] }} ScheduleNotFoundErrorOptions */
/**
 * @typedef {ErrorOptions & { schedules: readonly { lane: string, key: string }[] }} ScheduleDefinedInCodeErrorOptions
 */
/**
 * The base of the errors of sqlane.
 */
export declare class SqlaneError extends Error {
    /**
     * @readonly
     * @type {SqlaneErrorCode}
     */
    readonly code: SqlaneErrorCode;
    /**
     * The docs of the error on the website: its cause and what to do, such as
     * `https://node.sqlane.com/api#lease_lost`. Not part of the message.
     * @readonly
     * @type {string}
     */
    readonly docsUrl: string;
    /**
     * @param {SqlaneErrorCode} code A stable code, e.g. `CONFIG`.
     * @param {string} message
     * @param {ErrorOptions} [options]
     */
    constructor(code: SqlaneErrorCode, message: string, options?: ErrorOptions);
}
/** Bad options of `createSqlane`, `createRunner`, a definition or a mount. */
export declare class ConfigError extends SqlaneError {
    /**
     * @readonly
     * @type {'CONFIG'}
     */
    readonly code: 'CONFIG';
    /**
     * @param {string} message
     * @param {ErrorOptions} [options]
     */
    constructor(message: string, options?: ErrorOptions);
}
/**
 * A bad argument of a call that is not a setup call: `enqueue`, `forwardReply`, a method of `sqlane.jobs`, `.lanes`,
 * `.schedules` or `.schema`, of a runner, `nextScheduledTimes`, `backoffDelay`. A bad name, an unknown key, `delay`
 * with `runAt`, a bad `connection`.
 */
export declare class InvalidParamsError extends SqlaneError {
    /**
     * @readonly
     * @type {'INVALID_PARAMS'}
     */
    readonly code: 'INVALID_PARAMS';
    /**
     * @param {string} message
     * @param {ErrorOptions} [options]
     */
    constructor(message: string, options?: ErrorOptions);
}
/** The payload is above `maxPayloadBytes`. */
export declare class PayloadTooLargeError extends SqlaneError {
    /**
     * @readonly
     * @type {'PAYLOAD_TOO_LARGE'}
     */
    readonly code: 'PAYLOAD_TOO_LARGE';
    /**
     * @param {string} message
     * @param {ErrorOptions} [options]
     */
    constructor(message: string, options?: ErrorOptions);
}
/** More than 10 global concurrency limits, a key that breaks the rules, or one key with two maxes. */
export declare class InvalidConcurrencyLimitError extends SqlaneError {
    /**
     * @readonly
     * @type {'INVALID_CONCURRENCY_LIMIT'}
     */
    readonly code: 'INVALID_CONCURRENCY_LIMIT';
    /**
     * @param {string} message
     * @param {ErrorOptions} [options]
     */
    constructor(message: string, options?: ErrorOptions);
}
/**
 * More than 10 global keys with the concurrency limits, a key or a cost that breaks the rules, one key with two
 * settings, or bad options of a `RateLimitedError`.
 */
export declare class InvalidRateLimitError extends SqlaneError {
    /**
     * @readonly
     * @type {'INVALID_RATE_LIMIT'}
     */
    readonly code: 'INVALID_RATE_LIMIT';
    /**
     * @param {string} message
     * @param {ErrorOptions} [options]
     */
    constructor(message: string, options?: ErrorOptions);
}
/**
 * A call that the lifecycle state of a sqlane or a runner does not allow (idle, starting, started, draining, closing,
 * closed): the fix is the order of the calls. The closed case is its subclass `ClosedError` (`CLOSED`).
 */
export declare class InvalidStateError extends SqlaneError {
    /**
     * @readonly
     * @type {'INVALID_STATE' | 'CLOSED'}
     */
    readonly code: 'INVALID_STATE' | 'CLOSED';
    /**
     * @param {string} message
     * @param {ErrorOptions} [options]
     */
    constructor(message: string, options?: ErrorOptions);
}
/**
 * A method of a runner after its `close()`, or `createRunner` or a schema change after `sqlane.close()`. An
 * `InvalidStateError`: a closed instance never reopens, the fix is a new one.
 */
export declare class ClosedError extends InvalidStateError {
    /**
     * @readonly
     * @type {'CLOSED'}
     */
    readonly code: 'CLOSED';
    /**
     * The docs of the error on the website: `https://node.sqlane.com/api#closed`, not those of an `InvalidStateError`.
     * @readonly
     * @type {string}
     */
    readonly docsUrl: string;
    /**
     * @param {string} message
     * @param {ErrorOptions} [options]
     */
    constructor(message: string, options?: ErrorOptions);
}
/**
 * Sqlane's own tables or recorded migrations are not what the call needs. `reason`: `missing_migrations`, a table,
 * column, index or required migration is missing (run `schema.migrate()`); `unknown_migrations`, the database has
 * migrations that this version does not know, and the call cannot proceed without them (use the newer version).
 */
export declare class SchemaNotReadyError extends SqlaneError {
    /**
     * @readonly
     * @type {'SCHEMA_NOT_READY'}
     */
    readonly code: 'SCHEMA_NOT_READY';
    /**
     * @readonly
     * @type {SchemaNotReadyReason}
     */
    readonly reason: SchemaNotReadyReason;
    /**
     * @param {string} message
     * @param {SchemaNotReadyErrorOptions} options
     */
    constructor(message: string, options: SchemaNotReadyErrorOptions);
}
/** `drain()` did not finish in its `timeout`. */
export declare class DrainTimeoutError extends SqlaneError {
    /**
     * @readonly
     * @type {'DRAIN_TIMEOUT'}
     */
    readonly code: 'DRAIN_TIMEOUT';
    /**
     * @param {string} message
     * @param {ErrorOptions} [options]
     */
    constructor(message: string, options?: ErrorOptions);
}
/** The `signal.reason` on a timeout; the error of the attempt. */
export declare class JobTimeoutError extends SqlaneError {
    /**
     * @readonly
     * @type {'JOB_TIMEOUT'}
     */
    readonly code: 'JOB_TIMEOUT';
    /**
     * @param {string} message
     * @param {ErrorOptions} [options]
     */
    constructor(message: string, options?: ErrorOptions);
}
/** The `signal.reason` at the close deadline. */
export declare class ShutdownError extends SqlaneError {
    /**
     * @readonly
     * @type {'SHUTDOWN'}
     */
    readonly code: 'SHUTDOWN';
    /**
     * @param {string} message
     * @param {ErrorOptions} [options]
     */
    constructor(message: string, options?: ErrorOptions);
}
/** The `signal.reason` when the lease could not be renewed in time. */
export declare class LeaseLostError extends SqlaneError {
    /**
     * @readonly
     * @type {'LEASE_LOST'}
     */
    readonly code: 'LEASE_LOST';
    /**
     * @param {string} message
     * @param {ErrorOptions} [options]
     */
    constructor(message: string, options?: ErrorOptions);
}
/** The error of a job without its payload. */
export declare class MissingPayloadError extends SqlaneError {
    /**
     * @readonly
     * @type {'MISSING_PAYLOAD'}
     */
    readonly code: 'MISSING_PAYLOAD';
    /**
     * @param {string} message
     * @param {ErrorOptions} [options]
     */
    constructor(message: string, options?: ErrorOptions);
}
/**
 * The error of a job that `sqlane.jobs.cancel()` cancelled: its `lastError`. A handler that throws it throws an
 * ordinary error.
 */
export declare class JobCancelledError extends SqlaneError {
    /**
     * @readonly
     * @type {'JOB_CANCELLED'}
     */
    readonly code: 'JOB_CANCELLED';
    /**
     * @param {string} [message] Default: `'Cancelled'`.
     * @param {ErrorOptions} [options]
     */
    constructor(message?: string, options?: ErrorOptions);
}
/**
 * A bulk method of `sqlane.jobs` with `ifIgnored: 'throw'` would have ignored some of its ids: it changed nothing.
 * `ignoredJobs` lists them, as the result would have.
 */
export declare class IgnoredJobsError extends SqlaneError {
    /** @readonly */
    ignoredJobs: readonly import("./types.js").BulkIgnoredJob[];
    /**
     * @readonly
     * @type {'IGNORED_JOBS'}
     */
    readonly code: 'IGNORED_JOBS';
    /**
     * @param {string} message
     * @param {IgnoredJobsErrorOptions} options
     */
    constructor(message: string, options: IgnoredJobsErrorOptions);
}
/**
 * The error of a job that `sqlane.jobs.remove()` deleted while it waited: the `error` of its reply. A handler that
 * throws it throws an ordinary error.
 */
export declare class JobRemovedError extends SqlaneError {
    /**
     * @readonly
     * @type {'JOB_REMOVED'}
     */
    readonly code: 'JOB_REMOVED';
    /**
     * @param {string} [message] Default: `'Removed'`.
     * @param {ErrorOptions} [options]
     */
    constructor(message?: string, options?: ErrorOptions);
}
/**
 * The handler of a job with a reply address returned a value that is not JSON, or larger than `maxPayloadBytes`: the
 * job completes, its reply and its `lastError` carry this error, and a warning is logged; no failure job runs.
 */
export declare class InvalidResultError extends SqlaneError {
    /**
     * @readonly
     * @type {'INVALID_RESULT'}
     */
    readonly code: 'INVALID_RESULT';
    /**
     * @param {string} [message] Default: `'Invalid result'`.
     * @param {ErrorOptions} [options]
     */
    constructor(message?: string, options?: ErrorOptions);
}
/**
 * Thrown by a handler: the job fails at once, without retries; its failure job runs. `details`: structured data, such
 * as invalid fields, kept as given; the runner writes it to `lastError` when it is JSON of at most 16 KiB, and drops it
 * otherwise (an `error` event with the operation `error_details`, and a warning).
 */
export declare class FatalJobError extends SqlaneError {
    /**
     * @readonly
     * @type {unknown}
     */
    details: unknown;
    /**
     * @readonly
     * @type {'FATAL_JOB'}
     */
    readonly code: 'FATAL_JOB';
    /**
     * @param {string} message
     * @param {FatalJobErrorOptions} [options]
     */
    constructor(message: string, options?: FatalJobErrorOptions);
}
/** Thrown by a handler: the job is retried after `delay` instead of the backoff. It still uses an attempt. */
export declare class RetryJobError extends SqlaneError {
    /** @readonly */
    delay: import("./types.js").Duration;
    /**
     * @readonly
     * @type {'RETRY_JOB'}
     */
    readonly code: 'RETRY_JOB';
    /**
     * @param {string} message
     * @param {RetryJobErrorOptions} options
     */
    constructor(message: string, options: RetryJobErrorOptions);
}
/**
 * Thrown by a handler when the other side limits the rate (an HTTP 429): the job waits for the limit, without using an
 * attempt. `limit`: the rate limit, or the key of it, to push back to at least `retryAfter` from now; without it, all
 * the global rate keys of the job. A job without rate keys is retried after `retryAfter`, as by a `RetryJobError`.
 * Without a `message`, the message names the key and the wait: `Rate limited on erp:acme: retry after 30000 ms`.
 */
export declare class RateLimitedError extends SqlaneError {
    /**
     * @readonly
     * @type {import('./types.js').RateLimit | import('./types.js').RateLimitKey | undefined}
     */
    limit: import('./types.js').RateLimit | import('./types.js').RateLimitKey | undefined;
    /**
     * @readonly
     * @type {import('./types.js').Duration}
     */
    retryAfter: import('./types.js').Duration;
    /**
     * @readonly
     * @type {'RATE_LIMITED'}
     */
    readonly code: 'RATE_LIMITED';
    constructor(message: string, options: RateLimitedErrorOptions);
    constructor(options: RateLimitedErrorOptions);
}
/**
 * `schema.migrate()`, `schema.rollback()` or `schema.drop()` did not get the migration lock in its `lockTimeout`; for
 * `schema.rollback()` and `schema.drop()`, also the lock of a table.
 */
export declare class MigrationLockTimeoutError extends SqlaneError {
    /**
     * @readonly
     * @type {'MIGRATION_LOCK_TIMEOUT'}
     */
    readonly code: 'MIGRATION_LOCK_TIMEOUT';
    /**
     * @param {string} message
     * @param {ErrorOptions} [options]
     */
    constructor(message: string, options?: ErrorOptions);
}
/**
 * A schedule's key, timing, payload or label is not valid: `invalidFields` lists each field, with its path. Thrown
 * before any write, and by `nextScheduledTimes()` for an invalid or unknown timing.
 */
export declare class InvalidScheduleError extends SqlaneError {
    /** @readonly */
    invalidFields: readonly import("./types.js").InvalidScheduleField[];
    /**
     * @readonly
     * @type {'INVALID_SCHEDULE'}
     */
    readonly code: 'INVALID_SCHEDULE';
    /**
     * @param {string} message
     * @param {InvalidScheduleErrorOptions} options
     */
    constructor(message: string, options: InvalidScheduleErrorOptions);
}
/**
 * `sqlane.schedules.create()` or `createMany()` with `ifExists: 'throw'` found schedules with the keys: `schedules`
 * lists each, with where it is defined. Nothing was written.
 */
export declare class ScheduleAlreadyExistsError extends SqlaneError {
    /** @readonly */
    schedules: readonly {
        lane: string;
        key: string;
        definedIn: import('./types.js').DefinedIn;
    }[];
    /**
     * @readonly
     * @type {'SCHEDULE_ALREADY_EXISTS'}
     */
    readonly code: 'SCHEDULE_ALREADY_EXISTS';
    /**
     * @param {string} message
     * @param {ScheduleAlreadyExistsErrorOptions} options
     */
    constructor(message: string, options: ScheduleAlreadyExistsErrorOptions);
}
/**
 * A call named schedules that do not exist, without `ifNotFound: 'report'`: `schedules` lists them. Nothing was
 * written.
 */
export declare class ScheduleNotFoundError extends SqlaneError {
    /** @readonly */
    schedules: readonly {
        lane: string;
        key: string;
    }[];
    /**
     * @readonly
     * @type {'SCHEDULE_NOT_FOUND'}
     */
    readonly code: 'SCHEDULE_NOT_FOUND';
    /**
     * @param {string} message
     * @param {ScheduleNotFoundErrorOptions} options
     */
    constructor(message: string, options: ScheduleNotFoundErrorOptions);
}
/**
 * A write of a definition (`upsert`, `update`) named a code-defined schedule, or a `remove` without
 * `allowCodeDefined` named or matched one: `schedules` lists them. Nothing was written. A code-defined schedule changes
 * with a deploy.
 */
export declare class ScheduleDefinedInCodeError extends SqlaneError {
    /** @readonly */
    schedules: readonly {
        lane: string;
        key: string;
    }[];
    /**
     * @readonly
     * @type {'SCHEDULE_DEFINED_IN_CODE'}
     */
    readonly code: 'SCHEDULE_DEFINED_IN_CODE';
    /**
     * @param {string} message
     * @param {ScheduleDefinedInCodeErrorOptions} options
     */
    constructor(message: string, options: ScheduleDefinedInCodeErrorOptions);
}
