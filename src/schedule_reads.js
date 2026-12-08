// `sqlane.schedules.get()` and `list()`: the checks of the arguments and the cursor of the list. The SQL is in
// store/schedule_reads.js. See docs/design.md › Schedules.
import { InvalidParamsError } from './errors.js';
import { scheduleOf } from './global_pauses.js';
import { withSchemaError } from './schema_error.js';
import { shown } from './jobs_api.js';
import { checkedLaneName } from './lane_names.js';
import { isScheduleKey, labelsProblem } from './schedule.js';
import { parseDuration } from './duration.js';
import { checkNoExtraArguments, checkObject, isPlainObject, NAME_REGEXP } from './validate.js';

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;
/** The cursor of the order `'laneAndKey'`: `[1, lane, key]` */
const CURSOR_VERSION = 1;
/** The cursor of the order `'nextScheduledAt'`: `[2, phase, next time (ms) or null, lane, key]` */
const NEXT_CURSOR_VERSION = 2;
/** A valid cursor has at most 460 characters: a name of 128 and a key of 64 that JSON escapes, and a time */
const MAX_CURSOR_LENGTH = 700;
const CURSOR_REGEXP = /^[A-Za-z0-9_-]+$/;
const FIRING_PROBLEMS = new Set(['no_runner', 'job_not_added']);

/**
 * @param {import('./store/schedule_reads.js').ListPosition} last
 * @returns {string} Opaque: base64url of a JSON array.
 */
function encodeCursor(last) {
    const parts = 'phase' in last
        ? [NEXT_CURSOR_VERSION, last.phase, last.nextMs, last.lane, last.key]
        : [CURSOR_VERSION, last.lane, last.key];

    return Buffer.from(JSON.stringify(parts)).toString('base64url');
}

/**
 * @param {unknown} value
 * @param {'laneAndKey' | 'nextScheduledAt'} orderBy
 * @returns {import('./store/schedule_reads.js').ListPosition}
 */
function decodeCursor(value, orderBy) {
    /** @type {unknown} */
    let parts = null;

    if (typeof value === 'string' && value.length <= MAX_CURSOR_LENGTH && CURSOR_REGEXP.test(value)) {
        const bytes = Buffer.from(value, 'base64url');

        if (bytes.toString('base64url') === value) {
            try {
                parts = JSON.parse(bytes.toString('utf8'));
            } catch {
                parts = null;
            }
        }
    }

    const error = new InvalidParamsError(`schedules.list: "cursor" must be the nextCursor of a list with orderBy '${
        orderBy}'`);

    if (!Array.isArray(parts)) {
        throw error;
    }

    if (orderBy === 'laneAndKey') {
        if (parts.length !== 3 || parts[0] !== CURSOR_VERSION || !isPosition(parts[1], parts[2])) {
            throw error;
        }

        return { lane: parts[1], key: parts[2] };
    }

    const [version, phase, nextMs, lane, key] = parts;

    if (parts.length !== 5 || version !== NEXT_CURSOR_VERSION || !isPosition(lane, key)
        || !((phase === 1 && Number.isSafeInteger(nextMs)) || (phase === 2 && nextMs === null))) {
        throw error;
    }

    return { phase, nextMs, lane, key };
}

/**
 * @param {unknown} lane
 * @param {unknown} key
 * @returns {boolean}
 */
function isPosition(lane, key) {
    return typeof lane === 'string' && NAME_REGEXP.test(lane) && isScheduleKey(key);
}

/**
 * @typedef {Omit<import('./store/schedule_reads.js').ListSchedulesParams, 'limit' | 'after' | 'includePayload'
 *     | 'orderBy'>} ListFilter
 */

/**
 * @param {unknown} filter
 * @returns {ListFilter}
 */
function filterOf(filter) {
    const where = 'schedules.list';
    const scope = { where, ErrorClass: InvalidParamsError };
    const { lane, definedIn, labels, paused, minFailedJobsInARow, minOverdue, firingProblem } = checkObject(filter,
        ['lane', 'definedIn', 'labels', 'paused', 'minFailedJobsInARow', 'minOverdue', 'firingProblem'], 'filter',
        scope);
    const minOverdueMs = minOverdue === undefined ? null : parseDuration(minOverdue);

    if (minFailedJobsInARow !== undefined && (!Number.isSafeInteger(minFailedJobsInARow)
        || /** @type {number} */ (minFailedJobsInARow) < 1)) {
        throw new InvalidParamsError(`${where}: "filter.minFailedJobsInARow" must be an integer from 1, got ${
            shown(minFailedJobsInARow)}`);
    }

    if (minOverdue !== undefined && minOverdueMs === null) {
        throw new InvalidParamsError(`${where}: "filter.minOverdue" must be a duration, such as '1h' or 60000, got ${
            shown(minOverdue)}`);
    }

    if (firingProblem !== undefined && !FIRING_PROBLEMS.has(/** @type {string} */ (firingProblem))) {
        throw new InvalidParamsError(`${where}: "filter.firingProblem" must be 'no_runner' or 'job_not_added', got ${
            shown(firingProblem)}`);
    }

    if (labels !== undefined) {
        const problem = labelsProblem(labels);

        if (problem) {
            throw new InvalidParamsError(`${where}: "filter.${problem.field}" ${problem.message}`);
        }
    }

    if (paused !== undefined && typeof paused !== 'boolean') {
        throw new InvalidParamsError(`${where}: "paused" must be a boolean, got ${shown(paused)}`);
    }

    if (definedIn !== undefined && definedIn !== 'code' && definedIn !== 'database') {
        throw new InvalidParamsError(`${where}: "definedIn" must be 'code' or 'database', got ${shown(definedIn)}`);
    }

    /** @type {string[] | null} */
    let lanes = null;

    if (Array.isArray(lane)) {
        if (!lane.length || lane.length > MAX_LIMIT) {
            throw new InvalidParamsError(`${where}: "lane" must list 1 to ${MAX_LIMIT} lanes`);
        }

        lanes = [...new Set(lane.map(item => checkedLaneName(item, where, '"lane"')))].toSorted();
    } else if (lane !== undefined) {
        lanes = [checkedLaneName(lane, where, '"lane"')];
    }

    return {
        lanes,
        definedIn: /** @type {'code' | 'database' | undefined} */ (definedIn) ?? null,
        labels: labels !== undefined && Object.keys(/** @type {object} */ (labels)).length
            ? /** @type {Record<string, string>} */ (labels)
            : null,
        paused: /** @type {boolean | undefined} */ (paused) ?? null,
        minFailedJobsInARow: /** @type {number | undefined} */ (minFailedJobsInARow) ?? null,
        minOverdueMs,
        firingProblem: /** @type {'no_runner' | 'job_not_added' | undefined} */ (firingProblem) ?? null,
    };
}

/**
 * @param {{ store: import('./store/store.js').Store }} params
 * @returns {Pick<import('./sqlane.js').SqlaneSchedules, 'get' | 'list'>}
 */
export function createScheduleReads({ store }) {
    return {
        get: async (params, ...extra) => {
            const where = 'schedules.get';

            checkNoExtraArguments(extra.length, 'schedules.get(): takes one object: schedules.get({ schedule })',
                InvalidParamsError);
            const { schedule } = checkObject(params, ['schedule'], 'params', {
                where,
                ErrorClass: InvalidParamsError,
            });

            // The caller names the type of the payload: the database has JSON
            const ref = scheduleOf(schedule, where);

            return /** @type {any} */ (await withSchemaError(where, () => store.getSchedule(ref)));
        },
        list: async (params = {}, ...extra) => {
            const where = 'schedules.list';

            checkNoExtraArguments(extra.length, 'schedules.list(): takes one object: schedules.list({ filter, '
            + 'pageSize, cursor, orderBy, includePayload })', InvalidParamsError);

            if (isPlainObject(params) && 'limit' in params) {
                throw new InvalidParamsError(`${where}: the page size is "pageSize": schedules.list({ pageSize })`);
            }

            const { filter = {}, pageSize = DEFAULT_LIMIT, cursor, orderBy = 'laneAndKey', includePayload = false }
                = checkObject(params, ['filter', 'pageSize', 'cursor', 'orderBy', 'includePayload'], 'params', {
                    where,
                    ErrorClass: InvalidParamsError,
                });
            const listFilter = filterOf(filter);

            if (!Number.isSafeInteger(pageSize) || /** @type {number} */ (pageSize) < 1
                || /** @type {number} */ (pageSize) > MAX_LIMIT) {
                throw new InvalidParamsError(`${where}: "pageSize" must be an integer from 1 to ${MAX_LIMIT}, got ${
                    shown(pageSize)}`);
            }

            if (orderBy !== 'laneAndKey' && orderBy !== 'nextScheduledAt') {
                throw new InvalidParamsError(`${where}: "orderBy" must be 'laneAndKey' or 'nextScheduledAt', got ${
                    shown(orderBy)}`);
            }

            if (typeof includePayload !== 'boolean') {
                throw new InvalidParamsError(`${where}: "includePayload" must be a boolean`);
            }

            const after = cursor === undefined || cursor === null ? null : decodeCursor(cursor, orderBy);
            const { schedules, last } = await withSchemaError(where, () => store.listSchedules({
                ...listFilter,
                orderBy,
                limit: /** @type {number} */ (pageSize),
                after,
                includePayload,
            }));

            return { schedules, nextCursor: last && encodeCursor(last) };
        },
    };
}
