// sqlane.jobs: the checks of the arguments and the cursors of the lists. The SQL is in store/job_reads.js.
import { inspect } from 'node:util';
import { InvalidParamsError } from './errors.js';
import { isConcurrencyLimit, isConcurrencyLimitKey } from './define_concurrency_limit.js';
import { checkedLaneName } from './lane_names.js';
import { isRateLimit, isRateLimitKey } from './rate_limit_shape.js';
import { schemaErrorOf } from './schema_error.js';
import { isScheduleKey } from './schedule.js';
import { checkNoExtraArguments, checkObject, isPlainObject, NAME_REGEXP, PRINTABLE_ID_REGEXP } from './validate.js';

/** @typedef {import('./types.js').JobStatus} JobStatus */

/** @type {readonly JobStatus[]} The order in which a set of statuses is normalized */
const STATUSES = ['pending', 'blocked', 'running', 'completed', 'failed'];
/** The keys of a `JobFilter`: at the top level of the params of `jobs.list`, they throw */
const FILTER_KEYS = ['lane', 'status', 'replyLane', 'scheduleKey'];
/** The one-object form of the reads, for the message of a positional call */
const ONE_OBJECT = {
    get: 'takes one object: jobs.get({ jobId })',
    list: 'takes one object: jobs.list({ filter, pageSize, cursor, includePayload })',
};
/** The message of an argument after the params of `keyStats` */
const KEY_STATS_FORM = 'jobs.keyStats(): takes one object: jobs.keyStats({ limit, type, top, orderBy })';
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;
/** The longest job id: ids of the database are varchar(255) */
const MAX_ID_LENGTH = 255;
/** The cursors of this major. A cursor of another version is malformed */
const CURSOR_VERSION = 1;
/**
 * The longest cursor. A valid one has at most 1304 characters: two names of 128, an id of 255 and a schedule key of 64
 * quotes or backslashes that JSON escapes, the five statuses. A longer one is not decoded.
 */
const MAX_CURSOR_LENGTH = 1400;
/** base64url without padding: what `encodeCursor` writes. Buffer would decode much more, leniently */
const CURSOR_REGEXP = /^[A-Za-z0-9_-]+$/;
/** The last ms of the year 9999: a later time is not one of the database */
const MAX_TIME_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);

/**
 * @typedef {object} ListCursor The filter of a list and the last job of its page: the next page starts after it.
 * @property {string | null} lane Null: every lane, with a `replyLane`.
 * @property {string | null} replyLane Null: no filter by reply lane.
 * @property {string | null} scheduleKey Null: no filter by schedule.
 * @property {readonly JobStatus[] | null} statuses Sorted; null: every status.
 * @property {number} enqueuedAtMs
 * @property {string} id
 */

/**
 * @param {unknown} id
 * @returns {boolean} A string that can be the id of a job: printable ASCII, no space at the ends, at most 255
 *     characters. Other strings have no job, on every database.
 */
export function isPossibleJobId(id) {
    return typeof id === 'string' && id.length <= MAX_ID_LENGTH && PRINTABLE_ID_REGEXP.test(id);
}

/**
 * @param {ListCursor} cursor
 * @returns {string} Opaque: base64url of a JSON array. A later field of the filter goes at its end, only when it is
 *     not its default, so that every release of the major reads the cursors of the default filters.
 */
export function encodeCursor({ lane, replyLane, scheduleKey, statuses, enqueuedAtMs, id }) {
    const parts = [CURSOR_VERSION, lane, statuses, enqueuedAtMs, id];

    if (scheduleKey !== null) {
        parts.push(replyLane, scheduleKey);
    } else if (replyLane !== null) {
        parts.push(replyLane);
    }

    return Buffer.from(JSON.stringify(parts)).toString('base64url');
}

/**
 * @param {unknown} value
 * @returns {ListCursor}
 * @throws {InvalidParamsError} The value is not a cursor of `list`.
 */
export function decodeCursor(value) {
    /** @type {unknown} */
    let parts = null;

    if (typeof value === 'string' && value.length <= MAX_CURSOR_LENGTH && CURSOR_REGEXP.test(value)) {
        const bytes = Buffer.from(value, 'base64url');

        // Canonical only: Buffer also decodes one more character, or unused bits set, to the same bytes
        if (bytes.toString('base64url') === value) {
            try {
                parts = JSON.parse(bytes.toString('utf8'));
            } catch {
                parts = null;
            }
        }
    }

    // 5 parts; a 6th, the reply lane, only when the filter has one (the lane may be null only then); a 7th, the
    // schedule key, only when the filter has one, with a lane (the 6th is then null without a reply lane)
    if (!Array.isArray(parts) || parts.length < 5 || parts.length > 7 || parts[0] !== CURSOR_VERSION
        || !(isName(parts[1]) || (parts[1] === null && parts.length === 6))
        || !(parts[2] === null || isStatusSet(parts[2]))
        || !Number.isSafeInteger(parts[3]) || parts[3] < 0 || parts[3] > MAX_TIME_MS
        || !isPossibleJobId(parts[4])
        || !(parts.length === 5 || isName(parts[5]) || (parts[5] === null && parts.length === 7))
        || !(parts.length < 7 || isScheduleKey(parts[6]))) {
        throw new InvalidParamsError('jobs.list: "cursor" must be the nextCursor of a list');
    }

    return {
        lane: parts[1],
        replyLane: parts.length >= 6 ? parts[5] : null,
        scheduleKey: parts.length === 7 ? parts[6] : null,
        statuses: parts[2],
        enqueuedAtMs: parts[3],
        id: parts[4],
    };
}

/**
 * @param {unknown} value
 * @returns {value is string} A valid lane name.
 */
function isName(value) {
    return typeof value === 'string' && NAME_REGEXP.test(value);
}

/**
 * @param {unknown} value
 * @returns {string} The value for an error message, whatever it is: JSON.stringify throws on a BigInt or a cycle.
 */
export function shown(value) {
    return inspect(value, { depth: 2, breakLength: Infinity });
}

/**
 * @param {unknown} value
 * @returns {value is JobStatus[]} A non-empty list of statuses, sorted as `STATUSES`, once each.
 */
function isStatusSet(value) {
    return Array.isArray(value) && value.length > 0
        && JSON.stringify(STATUSES.filter(status => value.includes(status))) === JSON.stringify(value);
}

/**
 * @param {unknown} status
 * @param {string} where The method, for the message.
 * @returns {readonly JobStatus[] | null} The set, sorted. Null: every status.
 */
export function statusesOf(status, where) {
    if (status === undefined) {
        return null;
    }

    const list = Array.isArray(status) ? status : [status];

    if (!list.length || list.some(item => !STATUSES.includes(/** @type {JobStatus} */ (item)))
        || new Set(list).size !== list.length) {
        throw new InvalidParamsError(`${where}: "status" must be a status or a non-empty list of statuses without `
            + `duplicates, of ${STATUSES.join(', ')}; got ${shown(status)}`);
    }

    return STATUSES.filter(item => list.includes(item));
}

/**
 * The lanes of a filter: a lane, a reply lane, or both.
 * @param {unknown} lane A lane definition or a name; undefined: every lane, when `replyLane` is given.
 * @param {unknown} replyLane A lane definition or a name; undefined: none.
 * @param {string} where The method, for the message.
 * @returns {{ lane: string | null, replyLane: string | null }} The names. `lane` null: every lane, with a `replyLane`.
 * @throws {InvalidParamsError} A lane that is neither a definition nor a valid name; neither of them.
 */
export function laneFilterOf(lane, replyLane, where) {
    return {
        lane: lane === undefined && replyLane !== undefined ? null : checkedLaneName(lane, where, '"lane"'),
        replyLane: replyLane === undefined ? null : checkedLaneName(replyLane, where, '"replyLane"'),
    };
}

/**
 * The `limit` filter of `keyStats`: a limit definition, or a limit name.
 * @param {unknown} limit
 * @param {string} where
 * @returns {{ name: string, type: 'concurrency' | 'rate' | null } | null} Its name, and the type of a definition (null:
 *     a name, of either type); null: no filter.
 * @throws {InvalidParamsError} Another value: a number (a page size: that is `top`), a bad name, a key of a limit.
 */
function limitFilterOf(limit, where) {
    if (limit === undefined) {
        return null;
    }

    if (typeof limit === 'number') {
        throw new InvalidParamsError(`${where}: "limit" filters by a limit; the page size is "top": keyStats({ top: 20 })`);
    }

    if (typeof limit === 'string') {
        if (!NAME_REGEXP.test(limit)) {
            throw new InvalidParamsError(`${where}: "limit" must be a limit definition or a limit name matching ${
                NAME_REGEXP}, got ${shown(limit)}`);
        }

        return { name: limit, type: null };
    }

    if (isConcurrencyLimitKey(limit) || isRateLimitKey(limit)) {
        throw new InvalidParamsError(`${where}: "limit" takes the limit, not one of its keys: pass the definition or its `
            + 'name');
    }

    if (isConcurrencyLimit(limit)) {
        return { name: limit.name, type: 'concurrency' };
    }

    if (isRateLimit(limit)) {
        return { name: limit.name, type: 'rate' };
    }

    throw new InvalidParamsError(`${where}: "limit" must be a limit definition or a limit name, got ${shown(limit)}`);
}

/**
 * For `.catch()` on the promise of a store call: no await frame of its own.
 * @param {string} where
 * @returns {(error: unknown) => never} Throws a missing table, column or index as a `SchemaNotReadyError`
 *     (schemaErrorOf), another error as it is.
 */
function schemaErrorIn(where) {
    return (error) => {
        throw schemaErrorOf(where, error);
    };
}

/**
 * @param {import('./store/store.js').Store} store
 * @param {(operation: 'retry' | 'rerun' | 'cancel' | 'remove', params: unknown, extra: number)
 *     => Promise<import('./types.js').BulkResult>} bulk The bulk methods (jobs_bulk.js): the params, and the count of
 *     the arguments after them.
 * @returns {import('./sqlane.js').SqlaneJobs}
 */
export function createJobsApi(store, bulk) {
    const scope = { where: 'jobs.list', ErrorClass: InvalidParamsError };
    /**
     * @param {'retry' | 'rerun' | 'cancel' | 'remove'} operation
     * @param {unknown} params
     * @param {unknown[]} extra The arguments after the params: a positional (selector, options) call.
     * @returns {Promise<import('./types.js').BulkResult>}
     */
    const bulkOf = (operation, params, extra) => bulk(operation, params, extra.length);

    return Object.freeze({
        get: async (/** @type {unknown} */ params, /** @type {unknown[]} */ ...extra) => {
            if (extra.length || !isPlainObject(params)) {
                throw new InvalidParamsError(`jobs.get(): ${ONE_OBJECT.get}`);
            }

            const { jobId } = checkObject(params, ['jobId'], 'params', {
                where: 'jobs.get',
                ErrorClass: InvalidParamsError,
            });

            if (typeof jobId !== 'string') {
                throw new InvalidParamsError(`jobs.get: "jobId" must be a string, got ${typeof jobId}`);
            }

            if (!isPossibleJobId(jobId)) {
                return null;
            }

            // The caller names the type of the payload: the database has JSON
            return /** @type {any} */ (await store.getJob(jobId).catch(schemaErrorIn('jobs.get')));
        },
        list: async (/** @type {unknown} */ params, /** @type {unknown[]} */ ...extra) => {
            if (extra.length || !isPlainObject(params)) {
                throw new InvalidParamsError(`jobs.list(): ${ONE_OBJECT.list}`);
            }

            // Filter keys at the top level: jobs.list({ lane, status })
            const filterKey = FILTER_KEYS.find(key => key in params);

            if (filterKey) {
                throw new InvalidParamsError(`jobs.list(): "${filterKey}" is a filter key: jobs.list({ filter: { ${
                    filterKey}, … } })`);
            }

            if ('limit' in params) {
                throw new InvalidParamsError('jobs.list: the page size is "pageSize": jobs.list({ filter, pageSize })');
            }

            const { filter, pageSize = DEFAULT_LIMIT, cursor, includePayload = false } = checkObject(
                params,
                ['filter', 'pageSize', 'cursor', 'includePayload'],
                'params',
                scope,
            );
            const { lane: given, status, replyLane: givenReply, scheduleKey: givenKey } = checkObject(
                filter,
                FILTER_KEYS,
                'filter',
                scope,
            );
            const { lane, replyLane } = laneFilterOf(given, givenReply, 'jobs.list');
            const scheduleKey = givenKey === undefined ? null : givenKey;

            if (scheduleKey !== null && (lane === null || !isScheduleKey(scheduleKey))) {
                throw new InvalidParamsError('jobs.list: "scheduleKey" must be the key of a schedule (1 to 64 printable '
                    + 'ASCII characters, without spaces at the ends), with "lane"');
            }

            const statuses = statusesOf(status, 'jobs.list');

            if (!Number.isSafeInteger(pageSize) || /** @type {number} */ (pageSize) < 1
                || /** @type {number} */ (pageSize) > MAX_LIMIT) {
                throw new InvalidParamsError(
                    `jobs.list: "pageSize" must be an integer from 1 to ${MAX_LIMIT}, got ${shown(pageSize)}`,
                );
            }

            if (typeof includePayload !== 'boolean') {
                throw new InvalidParamsError('jobs.list: "includePayload" must be a boolean');
            }

            const after = cursor === undefined || cursor === null ? null : decodeCursor(cursor);

            if (after && (after.lane !== lane || after.replyLane !== replyLane || after.scheduleKey !== scheduleKey
                || JSON.stringify(after.statuses) !== JSON.stringify(statuses))) {
                throw new InvalidParamsError('jobs.list: "cursor" is the cursor of a list with another filter');
            }

            const { jobs, last } = await store.listJobs({
                lane,
                replyLane,
                scheduleKey,
                statuses,
                limit: /** @type {number} */ (pageSize),
                after: after && { enqueuedAtMs: after.enqueuedAtMs, id: after.id },
                includePayload,
            }).catch(schemaErrorIn('jobs.list'));

            return {
                jobs: /** @type {any[]} */ (jobs),
                nextCursor: last && encodeCursor({ lane, replyLane, scheduleKey, statuses, ...last }),
            };
        },
        keyStats: async (/** @type {unknown} */ params = {}, /** @type {unknown[]} */ ...extra) => {
            const where = 'jobs.keyStats';

            checkNoExtraArguments(extra.length, KEY_STATS_FORM, InvalidParamsError);

            // keyStats(erpTenant): the limit is the filter, a key of the params
            if (isConcurrencyLimit(params) || isRateLimit(params)) {
                throw new InvalidParamsError(KEY_STATS_FORM);
            }

            const { limit, type, top = DEFAULT_LIMIT, orderBy = 'blocked' } = checkObject(
                params,
                ['limit', 'type', 'top', 'orderBy'],
                'params',
                { where, ErrorClass: InvalidParamsError },
            );
            const filter = limitFilterOf(limit, where);

            if (!Number.isSafeInteger(top) || /** @type {number} */ (top) < 1
                || /** @type {number} */ (top) > MAX_LIMIT) {
                throw new InvalidParamsError(`${where}: "top" must be an integer from 1 to ${MAX_LIMIT}, got ${
                    shown(top)}`);
            }

            if (type !== undefined && type !== 'concurrency' && type !== 'rate') {
                throw new InvalidParamsError(`${where}: "type" must be 'concurrency' or 'rate', got ${shown(type)}`);
            }

            if (orderBy !== 'blocked' && orderBy !== 'held') {
                throw new InvalidParamsError(`${where}: "orderBy" must be 'blocked' or 'held', got ${shown(orderBy)}`);
            }

            if (filter?.type && type !== undefined && type !== filter.type) {
                throw new InvalidParamsError(`${where}: "limit" is a ${filter.type} limit: "type: '${type}'" excludes it`);
            }

            // A definition implies its type
            const kind = type ?? filter?.type ?? null;

            if (kind === 'rate' && orderBy === 'held') {
                throw new InvalidParamsError(`${where}: rate keys hold no slot: "orderBy: 'held'" needs another type`);
            }

            return store.keyStats({
                top: /** @type {number} */ (top),
                type: kind,
                limitName: filter?.name ?? null,
                orderBy,
            }).catch(schemaErrorIn(where));
        },
        retry: (/** @type {unknown} */ params, /** @type {unknown[]} */ ...extra) => bulkOf('retry', params, extra),
        rerun: (/** @type {unknown} */ params, /** @type {unknown[]} */ ...extra) => bulkOf('rerun', params, extra),
        cancel: (/** @type {unknown} */ params, /** @type {unknown[]} */ ...extra) => bulkOf('cancel', params, extra),
        remove: (/** @type {unknown} */ params, /** @type {unknown[]} */ ...extra) => bulkOf('remove', params, extra),
    });
}
