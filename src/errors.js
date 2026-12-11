import { parseDuration } from './duration.js';
import { isRateLimit, isRateLimitKey, MAX_PER_MS, rateKeyOf } from './rate_limit_shape.js';
import { checkObject } from './validate.js';

/**
 * The docs of an error code on the website: the heading of its class, by the anchor of the code. Unversioned: the
 * anchors of the codes stay in every major.
 * @param {SqlaneErrorCode} code
 * @returns {string}
 */
function docsUrlOf(code) {
    return `https://node.sqlane.com/api#${code.toLowerCase()}`;
}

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
export class SqlaneError extends Error {
    /**
     * @readonly
     * @type {SqlaneErrorCode}
     */
    code;

    /**
     * The docs of the error on the website: its cause and what to do, such as
     * `https://node.sqlane.com/api#lease_lost`. Not part of the message.
     * @readonly
     * @type {string}
     */
    docsUrl;

    /**
     * @param {SqlaneErrorCode} code A stable code, e.g. `CONFIG`.
     * @param {string} message
     * @param {ErrorOptions} [options]
     */
    constructor(code, message, options) {
        super(message, options);
        this.name = 'SqlaneError';
        this.code = code;
        this.docsUrl = docsUrlOf(code);
    }
}

/** Bad options of `createSqlane`, `createRunner`, a definition or a mount. */
export class ConfigError extends SqlaneError {
    /**
     * @readonly
     * @type {'CONFIG'}
     */
    code = 'CONFIG';

    /**
     * @param {string} message
     * @param {ErrorOptions} [options]
     */
    constructor(message, options) {
        super('CONFIG', message, options);
        this.name = 'ConfigError';
    }
}

/**
 * A bad argument of a call that is not a setup call: `enqueue`, `forwardReply`, a method of `sqlane.jobs`, `.lanes`,
 * `.schedules` or `.schema`, of a runner, `nextScheduledTimes`, `backoffDelay`. A bad name, an unknown key, `delay`
 * with `runAt`, a bad `connection`.
 */
export class InvalidParamsError extends SqlaneError {
    /**
     * @readonly
     * @type {'INVALID_PARAMS'}
     */
    code = 'INVALID_PARAMS';

    /**
     * @param {string} message
     * @param {ErrorOptions} [options]
     */
    constructor(message, options) {
        super('INVALID_PARAMS', message, options);
        this.name = 'InvalidParamsError';
    }
}

/** The payload is above `maxPayloadBytes`. */
export class PayloadTooLargeError extends SqlaneError {
    /**
     * @readonly
     * @type {'PAYLOAD_TOO_LARGE'}
     */
    code = 'PAYLOAD_TOO_LARGE';

    /**
     * @param {string} message
     * @param {ErrorOptions} [options]
     */
    constructor(message, options) {
        super('PAYLOAD_TOO_LARGE', message, options);
        this.name = 'PayloadTooLargeError';
    }
}

/** More than 10 global concurrency limits, a key that breaks the rules, or one key with two maxes. */
export class InvalidConcurrencyLimitError extends SqlaneError {
    /**
     * @readonly
     * @type {'INVALID_CONCURRENCY_LIMIT'}
     */
    code = 'INVALID_CONCURRENCY_LIMIT';

    /**
     * @param {string} message
     * @param {ErrorOptions} [options]
     */
    constructor(message, options) {
        super('INVALID_CONCURRENCY_LIMIT', message, options);
        this.name = 'InvalidConcurrencyLimitError';
    }
}

/**
 * More than 10 global keys with the concurrency limits, a key or a cost that breaks the rules, one key with two
 * settings, or bad options of a `RateLimitedError`.
 */
export class InvalidRateLimitError extends SqlaneError {
    /**
     * @readonly
     * @type {'INVALID_RATE_LIMIT'}
     */
    code = 'INVALID_RATE_LIMIT';

    /**
     * @param {string} message
     * @param {ErrorOptions} [options]
     */
    constructor(message, options) {
        super('INVALID_RATE_LIMIT', message, options);
        this.name = 'InvalidRateLimitError';
    }
}

/**
 * A call that the lifecycle state of a sqlane or a runner does not allow (idle, starting, started, draining, closing,
 * closed): the fix is the order of the calls. The closed case is its subclass `ClosedError` (`CLOSED`).
 */
export class InvalidStateError extends SqlaneError {
    /**
     * @readonly
     * @type {'INVALID_STATE' | 'CLOSED'}
     */
    code = 'INVALID_STATE';

    /**
     * @param {string} message
     * @param {ErrorOptions} [options]
     */
    constructor(message, options) {
        super('INVALID_STATE', message, options);
        this.name = 'InvalidStateError';
    }
}

/**
 * A method of a runner after its `close()`, or `createRunner` or a schema change after `sqlane.close()`. An
 * `InvalidStateError`: a closed instance never reopens, the fix is a new one.
 */
export class ClosedError extends InvalidStateError {
    /**
     * @readonly
     * @type {'CLOSED'}
     */
    code = 'CLOSED';

    /**
     * The docs of the error on the website: `https://node.sqlane.com/api#closed`, not those of an `InvalidStateError`.
     * @readonly
     * @type {string}
     */
    docsUrl = docsUrlOf('CLOSED');

    /**
     * @param {string} message
     * @param {ErrorOptions} [options]
     */
    constructor(message, options) {
        super(message, options);
        this.name = 'ClosedError';
    }
}

/**
 * Sqlane's own tables or recorded migrations are not what the call needs. `reason`: `missing_migrations`, a table,
 * column, index or required migration is missing (run `schema.migrate()`); `unknown_migrations`, the database has
 * migrations that this version does not know, and the call cannot proceed without them (use the newer version).
 */
export class SchemaNotReadyError extends SqlaneError {
    /**
     * @readonly
     * @type {'SCHEMA_NOT_READY'}
     */
    code = 'SCHEMA_NOT_READY';

    /**
     * @readonly
     * @type {SchemaNotReadyReason}
     */
    reason;

    /**
     * @param {string} message
     * @param {SchemaNotReadyErrorOptions} options
     */
    constructor(message, options) {
        const { reason, ...errorOptions } = options;

        super('SCHEMA_NOT_READY', message, errorOptions);
        this.name = 'SchemaNotReadyError';
        this.reason = reason;
    }
}

/** `drain()` did not finish in its `timeout`. */
export class DrainTimeoutError extends SqlaneError {
    /**
     * @readonly
     * @type {'DRAIN_TIMEOUT'}
     */
    code = 'DRAIN_TIMEOUT';

    /**
     * @param {string} message
     * @param {ErrorOptions} [options]
     */
    constructor(message, options) {
        super('DRAIN_TIMEOUT', message, options);
        this.name = 'DrainTimeoutError';
    }
}

/** The `signal.reason` on a timeout; the error of the attempt. */
export class JobTimeoutError extends SqlaneError {
    /**
     * @readonly
     * @type {'JOB_TIMEOUT'}
     */
    code = 'JOB_TIMEOUT';

    /**
     * @param {string} message
     * @param {ErrorOptions} [options]
     */
    constructor(message, options) {
        super('JOB_TIMEOUT', message, options);
        this.name = 'JobTimeoutError';
    }
}

/** The `signal.reason` at the close deadline. */
export class ShutdownError extends SqlaneError {
    /**
     * @readonly
     * @type {'SHUTDOWN'}
     */
    code = 'SHUTDOWN';

    /**
     * @param {string} message
     * @param {ErrorOptions} [options]
     */
    constructor(message, options) {
        super('SHUTDOWN', message, options);
        this.name = 'ShutdownError';
    }
}

/** The `signal.reason` when the lease could not be renewed in time. */
export class LeaseLostError extends SqlaneError {
    /**
     * @readonly
     * @type {'LEASE_LOST'}
     */
    code = 'LEASE_LOST';

    /**
     * @param {string} message
     * @param {ErrorOptions} [options]
     */
    constructor(message, options) {
        super('LEASE_LOST', message, options);
        this.name = 'LeaseLostError';
    }
}

/** The error of a job without its payload. */
export class MissingPayloadError extends SqlaneError {
    /**
     * @readonly
     * @type {'MISSING_PAYLOAD'}
     */
    code = 'MISSING_PAYLOAD';

    /**
     * @param {string} message
     * @param {ErrorOptions} [options]
     */
    constructor(message, options) {
        super('MISSING_PAYLOAD', message, options);
        this.name = 'MissingPayloadError';
    }
}

/**
 * The error of a job that `sqlane.jobs.cancel()` cancelled: its `lastError`. A handler that throws it throws an
 * ordinary error.
 */
export class JobCancelledError extends SqlaneError {
    /**
     * @readonly
     * @type {'JOB_CANCELLED'}
     */
    code = 'JOB_CANCELLED';

    /**
     * @param {string} [message] Default: `'Cancelled'`.
     * @param {ErrorOptions} [options]
     */
    constructor(message, options) {
        super('JOB_CANCELLED', message ?? 'Cancelled', options);
        this.name = 'JobCancelledError';
    }
}

/**
 * A bulk method of `sqlane.jobs` with `ifIgnored: 'throw'` would have ignored some of its ids: it changed nothing.
 * `ignoredJobs` lists them, as the result would have.
 */
export class IgnoredJobsError extends SqlaneError {
    /**
     * @readonly
     * @type {'IGNORED_JOBS'}
     */
    code = 'IGNORED_JOBS';

    /**
     * @param {string} message
     * @param {IgnoredJobsErrorOptions} options
     */
    constructor(message, options) {
        const { ignoredJobs, ...errorOptions } = options;

        super('IGNORED_JOBS', message, errorOptions);
        this.name = 'IgnoredJobsError';
        /** @readonly */
        this.ignoredJobs = ignoredJobs;
    }
}

/**
 * The error of a job that `sqlane.jobs.remove()` deleted while it waited: the `error` of its reply. A handler that
 * throws it throws an ordinary error.
 */
export class JobRemovedError extends SqlaneError {
    /**
     * @readonly
     * @type {'JOB_REMOVED'}
     */
    code = 'JOB_REMOVED';

    /**
     * @param {string} [message] Default: `'Removed'`.
     * @param {ErrorOptions} [options]
     */
    constructor(message, options) {
        super('JOB_REMOVED', message ?? 'Removed', options);
        this.name = 'JobRemovedError';
    }
}

/**
 * The handler of a job with a reply address returned a value that is not JSON, or larger than `maxPayloadBytes`: the
 * job completes, its reply and its `lastError` carry this error, and a warning is logged; no failure job runs.
 */
export class InvalidResultError extends SqlaneError {
    /**
     * @readonly
     * @type {'INVALID_RESULT'}
     */
    code = 'INVALID_RESULT';

    /**
     * @param {string} [message] Default: `'Invalid result'`.
     * @param {ErrorOptions} [options]
     */
    constructor(message, options) {
        super('INVALID_RESULT', message ?? 'Invalid result', options);
        this.name = 'InvalidResultError';
    }
}

/**
 * Thrown by a handler: the job fails at once, without retries; its failure job runs. `details`: structured data, such
 * as invalid fields, kept as given; the runner writes it to `lastError` when it is JSON of at most 16 KiB, and drops it
 * otherwise (an `error` event with the operation `error_details`, and a warning).
 */
export class FatalJobError extends SqlaneError {
    /**
     * @readonly
     * @type {'FATAL_JOB'}
     */
    code = 'FATAL_JOB';

    /**
     * @param {string} message
     * @param {FatalJobErrorOptions} [options]
     */
    constructor(message, options) {
        const { details, ...errorOptions } = options ?? {};

        super('FATAL_JOB', message, options && errorOptions);
        this.name = 'FatalJobError';
        /**
         * @readonly
         * @type {unknown}
         */
        this.details = details;
    }
}

/** Thrown by a handler: the job is retried after `delay` instead of the backoff. It still uses an attempt. */
export class RetryJobError extends SqlaneError {
    /**
     * @readonly
     * @type {'RETRY_JOB'}
     */
    code = 'RETRY_JOB';

    /**
     * @param {string} message
     * @param {RetryJobErrorOptions} options
     */
    constructor(message, options) {
        const { delay, ...errorOptions } = options;

        super('RETRY_JOB', message, errorOptions);
        this.name = 'RetryJobError';
        /** @readonly */
        this.delay = delay;
    }
}

/**
 * Thrown by a handler when the other side limits the rate (an HTTP 429): the job waits for the limit, without using an
 * attempt. `limit`: the rate limit, or the key of it, to push back to at least `retryAfter` from now; without it, all
 * the global rate keys of the job. A job without rate keys is retried after `retryAfter`, as by a `RetryJobError`.
 * Without a `message`, the message names the key and the wait: `Rate limited on erp:acme: retry after 30000 ms`.
 */
export class RateLimitedError extends SqlaneError {
    /**
     * @readonly
     * @type {'RATE_LIMITED'}
     */
    code = 'RATE_LIMITED';

    /**
     * @overload
     * @param {string} message
     * @param {RateLimitedErrorOptions} options
     */
    /**
     * @overload
     * @param {RateLimitedErrorOptions} options
     */
    /**
     * @param {string | RateLimitedErrorOptions} messageOrOptions
     * @param {RateLimitedErrorOptions} [maybeOptions]
     */
    constructor(messageOrOptions, maybeOptions) {
        const where = 'new RateLimitedError()';
        // Two arguments, or a string: `(message, options)`
        const withMessage = typeof messageOrOptions === 'string' || maybeOptions !== undefined;

        if (withMessage && typeof messageOrOptions !== 'string') {
            throw new InvalidRateLimitError(`${where}: "message" must be a string, got ${typeof messageOrOptions}`);
        }

        const message = withMessage ? /** @type {string} */ (messageOrOptions) : undefined;
        const options = withMessage ? maybeOptions : messageOrOptions;
        const { limit, retryAfter, ...rest } = checkObject(options, ['limit', 'retryAfter', 'cause'], 'options', {
            where,
            ErrorClass: InvalidRateLimitError,
        });

        if (limit !== undefined && !isRateLimit(limit) && !isRateLimitKey(limit)) {
            throw new InvalidRateLimitError(
                `${where}: "limit" must be a limit from defineRateLimit(), its key() or its cost()`,
            );
        }

        const retryAfterMs = parseDuration(retryAfter);

        if (retryAfterMs === null || retryAfterMs > MAX_PER_MS) {
            throw new InvalidRateLimitError(`${where}: "retryAfter" must be a duration from 0 to 7 d ('30s', or `
                + `milliseconds), got ${JSON.stringify(retryAfter)}`);
        }

        const on = limit === undefined ? '' : ` on ${rateKeyOf(limit).slice(1)}`;

        super('RATE_LIMITED', message ?? `Rate limited${on}: retry after ${retryAfterMs} ms`,
            'cause' in rest ? rest : undefined);
        this.name = 'RateLimitedError';
        /**
         * @readonly
         * @type {import('./types.js').RateLimit | import('./types.js').RateLimitKey | undefined}
         */
        this.limit = limit;
        /**
         * @readonly
         * @type {import('./types.js').Duration}
         */
        this.retryAfter = /** @type {import('./types.js').Duration} */ (retryAfter);
    }
}

/**
 * `schema.migrate()`, `schema.rollback()` or `schema.drop()` did not get the migration lock in its `lockTimeout`; for
 * `schema.rollback()` and `schema.drop()`, also the lock of a table.
 */
export class MigrationLockTimeoutError extends SqlaneError {
    /**
     * @readonly
     * @type {'MIGRATION_LOCK_TIMEOUT'}
     */
    code = 'MIGRATION_LOCK_TIMEOUT';

    /**
     * @param {string} message
     * @param {ErrorOptions} [options]
     */
    constructor(message, options) {
        super('MIGRATION_LOCK_TIMEOUT', message, options);
        this.name = 'MigrationLockTimeoutError';
    }
}

/**
 * A schedule's key, timing, payload or label is not valid: `invalidFields` lists each field, with its path. Thrown
 * before any write, and by `nextScheduledTimes()` for an invalid or unknown timing.
 */
export class InvalidScheduleError extends SqlaneError {
    /**
     * @readonly
     * @type {'INVALID_SCHEDULE'}
     */
    code = 'INVALID_SCHEDULE';

    /**
     * @param {string} message
     * @param {InvalidScheduleErrorOptions} options
     */
    constructor(message, options) {
        const { invalidFields, ...errorOptions } = options;

        super('INVALID_SCHEDULE', message, errorOptions);
        this.name = 'InvalidScheduleError';
        /** @readonly */
        this.invalidFields = invalidFields;
    }
}

/**
 * `sqlane.schedules.create()` or `createMany()` with `ifExists: 'throw'` found schedules with the keys: `schedules`
 * lists each, with where it is defined. Nothing was written.
 */
export class ScheduleAlreadyExistsError extends SqlaneError {
    /**
     * @readonly
     * @type {'SCHEDULE_ALREADY_EXISTS'}
     */
    code = 'SCHEDULE_ALREADY_EXISTS';

    /**
     * @param {string} message
     * @param {ScheduleAlreadyExistsErrorOptions} options
     */
    constructor(message, options) {
        const { schedules, ...errorOptions } = options;

        super('SCHEDULE_ALREADY_EXISTS', message, errorOptions);
        this.name = 'ScheduleAlreadyExistsError';
        /** @readonly */
        this.schedules = schedules;
    }
}

/**
 * A call named schedules that do not exist, without `ifNotFound: 'report'`: `schedules` lists them. Nothing was
 * written.
 */
export class ScheduleNotFoundError extends SqlaneError {
    /**
     * @readonly
     * @type {'SCHEDULE_NOT_FOUND'}
     */
    code = 'SCHEDULE_NOT_FOUND';

    /**
     * @param {string} message
     * @param {ScheduleNotFoundErrorOptions} options
     */
    constructor(message, options) {
        const { schedules, ...errorOptions } = options;

        super('SCHEDULE_NOT_FOUND', message, errorOptions);
        this.name = 'ScheduleNotFoundError';
        /** @readonly */
        this.schedules = schedules;
    }
}

/**
 * A write of a definition (`upsert`, `update`) named a code-defined schedule, or a `remove` without
 * `allowCodeDefined` named or matched one: `schedules` lists them. Nothing was written. A code-defined schedule changes
 * with a deploy.
 */
export class ScheduleDefinedInCodeError extends SqlaneError {
    /**
     * @readonly
     * @type {'SCHEDULE_DEFINED_IN_CODE'}
     */
    code = 'SCHEDULE_DEFINED_IN_CODE';

    /**
     * @param {string} message
     * @param {ScheduleDefinedInCodeErrorOptions} options
     */
    constructor(message, options) {
        const { schedules, ...errorOptions } = options;

        super('SCHEDULE_DEFINED_IN_CODE', message, errorOptions);
        this.name = 'ScheduleDefinedInCodeError';
        /** @readonly */
        this.schedules = schedules;
    }
}
