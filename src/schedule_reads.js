// `sqlane.schedules.get()` and `list()`: the checks of the arguments and the cursor of the list. The SQL is in
// store/schedule_reads.js. See docs/design.md › Schedules.
import { InvalidOptionsError } from './errors.js';
import { scheduleOf, withSchemaError } from './global_pauses.js';
import { shown } from './jobs_api.js';
import { checkedLaneName } from './lane_names.js';
import { isScheduleKey, labelsProblem } from './schedule.js';
import { checkObject, isPlainObject, NAME_REGEXP } from './validate.js';

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;
const CURSOR_VERSION = 1;
/** A valid cursor has at most 420 characters: a name of 128 and a key of 64 that JSON escapes */
const MAX_CURSOR_LENGTH = 600;
const CURSOR_REGEXP = /^[A-Za-z0-9_-]+$/;
/** The filters of later slices of 11.0: refused until they ship */
const LATER_FILTERS = new Set(['minFailedJobsInARow', 'minOverdue', 'firingProblem']);

/**
 * @param {{ lane: string, key: string }} last
 * @returns {string} Opaque: base64url of a JSON array.
 */
function encodeCursor({ lane, key }) {
    return Buffer.from(JSON.stringify([CURSOR_VERSION, lane, key])).toString('base64url');
}

/**
 * @param {unknown} value
 * @returns {{ lane: string, key: string }}
 */
function decodeCursor(value) {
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

    if (!Array.isArray(parts) || parts.length !== 3 || parts[0] !== CURSOR_VERSION
        || typeof parts[1] !== 'string' || !NAME_REGEXP.test(parts[1]) || !isScheduleKey(parts[2])) {
        throw new InvalidOptionsError('schedules.list: "cursor" must be the nextCursor of a list');
    }

    return { lane: parts[1], key: parts[2] };
}

/**
 * @param {unknown} filter
 * @returns {{ lanes: string[] | null, definedIn: 'code' | 'database' | null,
 *     labels: Record<string, string> | null, paused: boolean | null }}
 */
function filterOf(filter) {
    const where = 'schedules.list';
    const scope = { where, ErrorClass: InvalidOptionsError };

    if (isPlainObject(filter)) {
        const later = Object.keys(filter).find(name => LATER_FILTERS.has(name));

        if (later) {
            throw new InvalidOptionsError(`${where}: the filter "${later}" is not supported yet`);
        }
    }

    const { lane, definedIn, labels, paused } = checkObject(filter, ['lane', 'definedIn', 'labels', 'paused'], 'filter',
        scope);

    if (labels !== undefined) {
        const problem = labelsProblem(labels);

        if (problem) {
            throw new InvalidOptionsError(`${where}: "filter.${problem.field}" ${problem.message}`);
        }
    }

    if (paused !== undefined && typeof paused !== 'boolean') {
        throw new InvalidOptionsError(`${where}: "paused" must be a boolean, got ${shown(paused)}`);
    }

    if (definedIn !== undefined && definedIn !== 'code' && definedIn !== 'database') {
        throw new InvalidOptionsError(`${where}: "definedIn" must be 'code' or 'database', got ${shown(definedIn)}`);
    }

    /** @type {string[] | null} */
    let lanes = null;

    if (Array.isArray(lane)) {
        if (!lane.length || lane.length > MAX_LIMIT) {
            throw new InvalidOptionsError(`${where}: "lane" must list 1 to ${MAX_LIMIT} lanes`);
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
    };
}

/**
 * @param {{ store: import('./store/store.js').Store }} params
 * @returns {Pick<import('./sqlane.js').SqlaneSchedules, 'get' | 'list'>}
 */
export function createScheduleReads({ store }) {
    return {
        get: async (params) => {
            const where = 'schedules.get';
            const { schedule } = checkObject(params, ['schedule'], 'params', {
                where,
                ErrorClass: InvalidOptionsError,
            });

            // The caller names the type of the payload: the database has JSON
            const ref = scheduleOf(schedule, where);

            return /** @type {any} */ (await withSchemaError(where, () => store.getSchedule(ref)));
        },
        list: async (params = {}) => {
            const where = 'schedules.list';
            const { filter = {}, limit = DEFAULT_LIMIT, cursor, orderBy = 'laneAndKey', includePayload = false }
                = checkObject(params, ['filter', 'limit', 'cursor', 'orderBy', 'includePayload'], 'params', {
                    where,
                    ErrorClass: InvalidOptionsError,
                });
            const { lanes, definedIn, labels, paused } = filterOf(filter);

            if (!Number.isSafeInteger(limit) || /** @type {number} */ (limit) < 1
                || /** @type {number} */ (limit) > MAX_LIMIT) {
                throw new InvalidOptionsError(`${where}: "limit" must be an integer from 1 to ${MAX_LIMIT}, got ${
                    shown(limit)}`);
            }

            if (orderBy !== 'laneAndKey') {
                throw new InvalidOptionsError(`${where}: "orderBy" must be 'laneAndKey', got ${shown(orderBy)}`);
            }

            if (typeof includePayload !== 'boolean') {
                throw new InvalidOptionsError(`${where}: "includePayload" must be a boolean`);
            }

            const after = cursor === undefined || cursor === null ? null : decodeCursor(cursor);
            const { schedules, last } = await withSchemaError(where, () => store.listSchedules({
                lanes,
                definedIn,
                labels,
                paused,
                limit: /** @type {number} */ (limit),
                after,
                includePayload,
            }));

            return { schedules, nextCursor: last && encodeCursor(last) };
        },
    };
}
