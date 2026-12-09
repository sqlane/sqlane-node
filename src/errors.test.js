import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { defineRateLimit } from './define_rate_limit.js';
import {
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
import * as root from './index.js';

/** @type {[new (message: string, options?: ErrorOptions) => SqlaneError, string][]} */
const ERRORS = [
    [ClosedError, 'CLOSED'],
    [ConfigError, 'CONFIG'],
    [DrainTimeoutError, 'DRAIN_TIMEOUT'],
    [FatalJobError, 'FATAL_JOB'],
    [InvalidConcurrencyLimitError, 'INVALID_CONCURRENCY_LIMIT'],
    [InvalidParamsError, 'INVALID_PARAMS'],
    [InvalidRateLimitError, 'INVALID_RATE_LIMIT'],
    [InvalidResultError, 'INVALID_RESULT'],
    [InvalidStateError, 'INVALID_STATE'],
    [JobCancelledError, 'JOB_CANCELLED'],
    [JobRemovedError, 'JOB_REMOVED'],
    [JobTimeoutError, 'JOB_TIMEOUT'],
    [LeaseLostError, 'LEASE_LOST'],
    [MigrationLockTimeoutError, 'MIGRATION_LOCK_TIMEOUT'],
    [MissingPayloadError, 'MISSING_PAYLOAD'],
    [PayloadTooLargeError, 'PAYLOAD_TOO_LARGE'],
    [ShutdownError, 'SHUTDOWN'],
];

test.each(ERRORS)('%o has its name and code, and extends SqlaneError', (ErrorClass, code) => {
    const cause = new Error('cause');
    const error = new ErrorClass('message', { cause });

    expect(error).toBeInstanceOf(SqlaneError);
    expect({ name: error.name, code: error.code, message: error.message, cause: error.cause })
        .toStrictEqual({ name: ErrorClass.name, code, message: 'message', cause });
});

test('ClosedError is an InvalidStateError: the closed state is a lifecycle state', () => {
    const error = new ClosedError('closed');

    expect(error).toBeInstanceOf(InvalidStateError);
    expect(error).toBeInstanceOf(SqlaneError);
    expect({ name: error.name, code: error.code }).toStrictEqual({ name: 'ClosedError', code: 'CLOSED' });
    expect(new InvalidStateError('x')).not.toBeInstanceOf(ClosedError);
});

test.each(/** @type {const} */ (['missing_migrations', 'unknown_migrations']))(
    'SchemaNotReadyError keeps its reason %s and its cause',
    (reason) => {
        const cause = new Error('42P01');
        const error = new SchemaNotReadyError('not migrated', { reason, cause });

        expect(error).toBeInstanceOf(SqlaneError);
        expect({ name: error.name, code: error.code, message: error.message, reason: error.reason, cause: error.cause })
            .toStrictEqual({ name: 'SchemaNotReadyError', code: 'SCHEMA_NOT_READY', message: 'not migrated', reason,
                cause });
        expect('cause' in new SchemaNotReadyError('x', { reason })).toBe(false);
    },
);

test('SchemaNotReadyError requires a reason (a type error without it)', () => {
    // @ts-expect-error the options and their reason are required
    expect(() => new SchemaNotReadyError('x')).toThrow(TypeError);
    // @ts-expect-error the reason is required
    expect(new SchemaNotReadyError('x', {}).reason).toBeUndefined();
    // @ts-expect-error not a reason
    expect(new SchemaNotReadyError('x', { reason: 'missing_tables' }).reason).toBe('missing_tables');
});

// The error classes of the root: SqlaneError and its subclasses
const ROOT_ERRORS = Object.entries(root).filter(([, value]) => value === SqlaneError
    || (typeof value === 'function' && value.prototype instanceof SqlaneError)).map(([name]) => name);

test('the root exports the 26 error classes', () => {
    expect(ROOT_ERRORS.toSorted()).toStrictEqual([
        'ClosedError', 'ConfigError', 'DrainTimeoutError', 'FatalJobError', 'IgnoredJobsError',
        'InvalidConcurrencyLimitError', 'InvalidParamsError', 'InvalidRateLimitError', 'InvalidResultError',
        'InvalidScheduleError', 'InvalidStateError', 'JobCancelledError', 'JobRemovedError', 'JobTimeoutError',
        'LeaseLostError', 'MigrationLockTimeoutError', 'MissingPayloadError', 'PayloadTooLargeError', 'RateLimitedError',
        'RetryJobError', 'ScheduleAlreadyExistsError', 'ScheduleDefinedInCodeError', 'ScheduleNotFoundError',
        'SchemaNotReadyError', 'ShutdownError', 'SqlaneError',
    ]);
});

test.each([
    [JobCancelledError, 'Cancelled'],
    [JobRemovedError, 'Removed'],
    [InvalidResultError, 'Invalid result'],
])('%o has a default message', (ErrorClass, message) => {
    expect(new ErrorClass().message).toBe(message);
});

test('FatalJobError keeps its details as given; undefined without them', () => {
    const details = { fields: ['email'], at: new Date(0), big: 1n };
    const cause = new Error('cause');
    const error = new FatalJobError('invalid', { details, cause });

    expect({ details: error.details, cause: error.cause, hasDetails: Object.hasOwn(error, 'details') })
        .toStrictEqual({ details, cause, hasDetails: true });
    expect(error.details).toBe(details);
    expect(new FatalJobError('x', { details: null }).details).toBeNull();
    expect(new FatalJobError('x').details).toBeUndefined();
    expect('cause' in new FatalJobError('x')).toBe(false);
    expect('cause' in new FatalJobError('x', { details: 1 })).toBe(false);
});

test('RetryJobError keeps its delay', () => {
    const error = new RetryJobError('rate limited', { delay: '1m' });

    expect({ name: error.name, code: error.code, delay: error.delay })
        .toStrictEqual({ name: 'RetryJobError', code: 'RETRY_JOB', delay: '1m' });
});

const github = defineRateLimit({ name: 'github', max: 5000, per: '1h' });

test('RateLimitedError keeps its limit and retryAfter; the message names the key', () => {
    const key = github.key('t1');
    const cause = new Error('429');
    const error = new RateLimitedError({ limit: key, retryAfter: '30s', cause });

    expect(error).toBeInstanceOf(SqlaneError);
    const { name, code, message, limit, retryAfter } = error;

    expect({ name, code, message, limit, retryAfter, cause: error.cause })
        .toStrictEqual({
            name: 'RateLimitedError',
            code: 'RATE_LIMITED',
            message: 'Rate limited on github:t1: retry after 30000 ms',
            limit: key,
            retryAfter: '30s',
            cause,
        });
});

test('RateLimitedError(message, options) keeps the message; (options) still generates it', () => {
    const key = github.key('t1');
    const cause = new Error('429');
    const error = new RateLimitedError('ERP returned 429', { limit: key, retryAfter: '30s', cause });
    const { name, code, message, limit, retryAfter } = error;

    expect({ name, code, message, limit, retryAfter, cause: error.cause }).toStrictEqual({
        name: 'RateLimitedError',
        code: 'RATE_LIMITED',
        message: 'ERP returned 429',
        limit: key,
        retryAfter: '30s',
        cause,
    });
    expect('cause' in new RateLimitedError('ERP 429', { retryAfter: 1000 })).toBe(false);
    expect(new RateLimitedError('', { retryAfter: 1000 }).message).toBe('');
    expect(new RateLimitedError({ retryAfter: 1000 }).message).toBe('Rate limited: retry after 1000 ms');
});

test('RateLimitedError: the limit is optional; a limit, a cost of it, 0 and 7 d pass', () => {
    const error = new RateLimitedError({ retryAfter: 0 });

    expect({ message: error.message, limit: error.limit, hasCause: 'cause' in error })
        .toStrictEqual({ message: 'Rate limited: retry after 0 ms', limit: undefined, hasCause: false });
    expect(new RateLimitedError({ limit: github, retryAfter: '7d' }).message).toBe('Rate limited on github: retry after 604800000 ms');
    expect(new RateLimitedError({ limit: github.cost(1), retryAfter: 1 }).limit).toStrictEqual(github.cost(1));
});

test.each([
    ['no options', undefined, 'new RateLimitedError(): options must be an object'],
    ['no retryAfter', {}, '"retryAfter" must be a duration from 0 to 7 d'],
    ['a bad retryAfter', { retryAfter: 'soon' }, '"retryAfter" must be a duration from 0 to 7 d (\'30s\', or milliseconds), got "soon"'],
    ['a retryAfter above 7 d', { retryAfter: '7d 1ms' }, '"retryAfter" must be a duration from 0 to 7 d'],
    ['a stored key as the limit', { limit: '@github:t1', retryAfter: '1s' }, '"limit" must be a limit from defineRateLimit(), its key() or its cost()'],
    ['a copy of a key', { limit: { ...github.key('t1') }, retryAfter: '1s' }, '"limit" must be a limit from defineRateLimit()'],
    ['an unknown option', { retryAfter: '1s', delay: '1s' }, 'new RateLimitedError(): unknown options: delay'],
])('RateLimitedError throws an InvalidRateLimitError for %s, with or without a message', (_, options, message) => {
    expect(() => new RateLimitedError(/** @type {any} */ (options))).toThrow(InvalidRateLimitError);
    expect(() => new RateLimitedError(/** @type {any} */ (options))).toThrow(message);
    expect(() => new RateLimitedError('ERP 429', /** @type {any} */ (options))).toThrow(InvalidRateLimitError);
    expect(() => new RateLimitedError('ERP 429', /** @type {any} */ (options))).toThrow(message);
});

test.each([
    ['undefined', undefined, 'undefined'],
    ['null', null, 'object'],
    ['the options', { retryAfter: '1s' }, 'object'],
    ['a String object', new Object('ERP 429'), 'object'],
])('RateLimitedError with two arguments: a message of %s throws an InvalidRateLimitError', (_, message, type) => {
    const create = () => new RateLimitedError(/** @type {any} */ (message), { retryAfter: '1s' });

    expect(create).toThrow(InvalidRateLimitError);
    expect(create).toThrow(`new RateLimitedError(): "message" must be a string, got ${type}`);
});

test('code, docsUrl and reason are own enumerable properties (readonly in the types only)', () => {
    expect(Object.getOwnPropertyDescriptor(new ClosedError('m'), 'code'))
        .toStrictEqual({ value: 'CLOSED', writable: true, enumerable: true, configurable: true });
    expect(Object.keys(new SchemaNotReadyError('m', { reason: 'missing_migrations' })).toSorted())
        .toStrictEqual(['code', 'docsUrl', 'name', 'reason']);
});

// One error of each class but SqlaneError
const EACH_ERROR = [
    ...ERRORS.map(([ErrorClass]) => new ErrorClass('message')),
    new SchemaNotReadyError('message', { reason: 'missing_migrations' }),
    new IgnoredJobsError('message', { ignoredJobs: [] }),
    new RetryJobError('message', { delay: '1s' }),
    new RateLimitedError('message', { retryAfter: '1s' }),
    new InvalidScheduleError('message', { invalidFields: [] }),
    new ScheduleAlreadyExistsError('message', { schedules: [] }),
    new ScheduleNotFoundError('message', { schedules: [] }),
    new ScheduleDefinedInCodeError('message', { schedules: [] }),
];

test('EACH_ERROR has one error of each class of the root but SqlaneError', () => {
    expect(EACH_ERROR.map(error => error.constructor.name).toSorted())
        .toStrictEqual(ROOT_ERRORS.filter(name => name !== 'SqlaneError').toSorted());
});

// The anchors of docs/api.md: `<a id="lease_lost"></a>` before the cause of each class
const API_DOCS = readFileSync(join(import.meta.dirname, '../docs/api.md'), 'utf8');
const API_ANCHORS = new Set([...API_DOCS.matchAll(/<a id="([^"]+)"><\/a>/gu)].map(match => match[1]));

test.each(EACH_ERROR.map(error => [error.name, error]))(
    '%s links the anchor of its code in docs/api.md; the message stays as given',
    (_, error) => {
        const anchor = error.code.toLowerCase();

        expect({ docsUrl: error.docsUrl, message: error.message })
            .toStrictEqual({ docsUrl: `https://node.sqlane.com/api#${anchor}`, message: 'message' });
        expect(API_ANCHORS).toContain(anchor);
    },
);

test('a SqlaneError links the anchor of the code it is given', () => {
    expect(new SqlaneError('LEASE_LOST', 'message').docsUrl).toBe('https://node.sqlane.com/api#lease_lost');
});

test.each([
    [ScheduleAlreadyExistsError, 'SCHEDULE_ALREADY_EXISTS', [{ lane: 'a', key: 'k', definedIn: 'code' }]],
    [ScheduleNotFoundError, 'SCHEDULE_NOT_FOUND', [{ lane: 'a', key: 'k' }]],
    [ScheduleDefinedInCodeError, 'SCHEDULE_DEFINED_IN_CODE', [{ lane: 'a', key: 'k' }]],
])('%o has its name, code and schedules, and extends SqlaneError', (ErrorClass, code, schedules) => {
    const error = new ErrorClass('message', /** @type {any} */ ({ schedules }));

    expect(error).toBeInstanceOf(SqlaneError);
    expect({ name: error.name, code: error.code, schedules: error.schedules })
        .toStrictEqual({ name: ErrorClass.name, code, schedules });
});
