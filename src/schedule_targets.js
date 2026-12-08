// The checks of the params of `schedules.pause`, `resume`, `remove`, `moveToLane` and `runNow`: exactly one selector
// (`schedule`, `schedules` or `matching`), the mode, `ifNotFound`, the reason. Pure: no database. See
// schedules_bulk.js.
import { isScheduleDefinition } from './define_schedule.js';
import { InvalidParamsError } from './errors.js';
import { scheduleOf } from './global_pauses.js';
import { shown } from './jobs_api.js';
import { checkedLaneName } from './lane_names.js';
import { isLaneDefinition } from './local_settings.js';
import { labelsProblem } from './schedule.js';
import { checkObject, checkWriteMode, isPlainObject } from './validate.js';

/** Schedules named by one call */
const MAX_NAMED = 1000;
/** A pause reason: 1 to 64 printable ASCII characters, no space at either end */
const REASON_REGEXP = /^[\x21-\x7E](?:[\x20-\x7E]{0,62}[\x21-\x7E])?$/;

/** @typedef {'pause' | 'resume' | 'remove'} TargetMethod */

/**
 * The targets of a call, checked.
 * @typedef {object} TargetCall
 * @property {string} where `schedules.pause`
 * @property {{ id: string, lane: string, key: string }[] | null} named Distinct, sorted by id. Null: `matching`.
 * @property {import('./store/schedule_bulk.js').Scope | null} scope `matching`.
 * @property {'atomic' | 'batches'} mode
 * @property {'throw' | 'report'} ifNotFound
 * @property {unknown} connection
 * @property {string} reason pause, resume.
 * @property {boolean} allowCodeDefined remove.
 * @property {boolean} cancelWaitingJobs remove.
 */

/**
 * @param {string} where
 * @returns {InvalidParamsError} For a positional `(schedule, options)` call.
 */
function positionalError(where) {
    return new InvalidParamsError(`${where}: takes one object, { connection, schedule: { lane, key } } (or `
        + '"schedules", or "matching"), not (schedule, options)');
}

/**
 * @param {unknown} value
 * @param {string} name
 * @param {string} where
 * @returns {boolean}
 */
function booleanOf(value, name, where) {
    if (value === undefined) {
        return false;
    }

    if (typeof value !== 'boolean') {
        throw new InvalidParamsError(`${where}: "${name}" must be a boolean, got ${shown(value)}`);
    }

    return value;
}

/**
 * @param {unknown} schedule
 * @param {string} where
 * @param {string} label
 * @returns {{ id: string, lane: string, key: string }}
 */
function refOf(schedule, where, label) {
    if (isPlainObject(schedule) && !isScheduleDefinition(schedule) && schedule.key === undefined) {
        throw new InvalidParamsError(`${where}: ${label} needs "lane" and "key"; to select every schedule of a lane, `
            + 'use "matching": { lane }');
    }

    return scheduleOf(schedule, where);
}

/**
 * @param {unknown} matching
 * @param {string} where
 * @returns {import('./store/schedule_bulk.js').Scope}
 */
function scopeOf(matching, where) {
    if (!isPlainObject(matching)) {
        throw new InvalidParamsError(`${where}: "matching" must be an object`);
    }

    const { lane, labels, definedIn } = checkObject(matching, ['lane', 'labels', 'definedIn'], 'fields of "matching"', {
        where,
        ErrorClass: InvalidParamsError,
    });

    if (labels !== undefined) {
        const problem = labelsProblem(labels);

        if (problem) {
            throw new InvalidParamsError(`${where}: "matching.${problem.field}" ${problem.message}`);
        }
    }

    const given = labels !== undefined && Object.keys(/** @type {object} */ (labels)).length
        ? /** @type {Record<string, string>} */ (labels)
        : null;

    if (lane === undefined && !given) {
        throw new InvalidParamsError(`${where}: "matching" needs "lane" or non-empty "labels"`);
    }

    if (definedIn !== undefined && definedIn !== 'code' && definedIn !== 'database') {
        throw new InvalidParamsError(`${where}: "matching.definedIn" must be 'code' or 'database', got ${
            shown(definedIn)}`);
    }

    return {
        lane: lane === undefined ? null : checkedLaneName(lane, where, '"matching.lane"'),
        labels: given,
        definedIn: /** @type {'code' | 'database' | undefined} */ (definedIn) ?? null,
    };
}

/**
 * @param {TargetMethod} method
 * @param {unknown} params
 * @param {number} extra The count of the arguments after the params.
 * @returns {TargetCall}
 * @throws {InvalidParamsError}
 */
export function checkTargets(method, params, extra) {
    const where = `schedules.${method}`;
    const scope = { where, ErrorClass: InvalidParamsError };

    // A positional (schedule, options) call: a definition or its lane and key first
    if (extra > 0 || isScheduleDefinition(params)
        || (isPlainObject(params) && params.key !== undefined && params.schedule === undefined)) {
        throw positionalError(where);
    }

    const names = ['connection', 'mode', 'schedule', 'schedules', 'matching', 'ifNotFound',
        ...method === 'remove' ? ['allowCodeDefined', 'cancelWaitingJobs'] : ['reason']];
    const given = checkObject(params, names, 'params', scope);
    const selectors = ['schedule', 'schedules', 'matching'].filter(name => given[name] !== undefined);

    if (selectors.length !== 1) {
        throw new InvalidParamsError(`${where}: takes exactly one of "schedule", "schedules" or "matching"${
            selectors.length ? `, got ${selectors.map(name => `"${name}"`).join(' and ')}` : ''}`);
    }

    if (given.mode === 'batches' && given.matching === undefined) {
        throw new InvalidParamsError(`${where}: mode 'batches' takes "matching", not "schedule" or "schedules"`);
    }

    const mode = checkWriteMode({ connection: given.connection, mode: given.mode }, scope);

    if (given.matching !== undefined && given.ifNotFound !== undefined) {
        throw new InvalidParamsError(`${where}: "ifNotFound" is for "schedule" and "schedules": "matching" finds no `
            + 'missing schedule');
    }

    const ifNotFound = given.ifNotFound ?? 'throw';

    if (ifNotFound !== 'throw' && ifNotFound !== 'report') {
        throw new InvalidParamsError(`${where}: "ifNotFound" must be 'throw' or 'report', got ${shown(ifNotFound)}`);
    }

    let reason = '';

    if (method !== 'remove') {
        if (typeof given.reason !== 'string' || !REASON_REGEXP.test(given.reason)) {
            throw new InvalidParamsError(`${where}: "reason" must be a string of 1 to 64 printable ASCII characters, `
                + `no space at either end, got ${shown(given.reason)}`);
        }

        ({ reason } = given);
    }

    /** @type {TargetCall['named']} */
    let named = null;

    if (given.schedule !== undefined) {
        named = [refOf(given.schedule, where, '"schedule"')];
    } else if (given.schedules !== undefined) {
        if (!Array.isArray(given.schedules) || !given.schedules.length || given.schedules.length > MAX_NAMED) {
            throw new InvalidParamsError(`${where}: "schedules" must be an array of 1 to ${MAX_NAMED} schedules`);
        }

        const byId = new Map(given.schedules.map((schedule, index) => {
            const ref = refOf(schedule, where, `"schedules[${index}]"`);

            return [ref.id, ref];
        }));

        named = [...byId.values()].toSorted((a, b) => (a.id < b.id ? -1 : 1));
    }

    return {
        where,
        named,
        scope: named ? null : scopeOf(given.matching, where),
        mode,
        ifNotFound,
        connection: given.connection,
        reason,
        allowCodeDefined: booleanOf(given.allowCodeDefined, 'allowCodeDefined', where),
        cancelWaitingJobs: booleanOf(given.cancelWaitingJobs, 'cancelWaitingJobs', where),
    };
}

/**
 * @param {unknown} params
 * @param {number} extra
 * @returns {{ connection: unknown, mode: 'atomic' | 'batches', from: string, to: string }}
 */
export function checkMove(params, extra) {
    const where = 'schedules.moveToLane';
    const scope = { where, ErrorClass: InvalidParamsError };

    if (extra > 0) {
        throw new InvalidParamsError(`${where}: takes one object, { connection, from, to }`);
    }

    const given = checkObject(params, ['connection', 'mode', 'from', 'to'], 'params', scope);
    const mode = checkWriteMode({ connection: given.connection, mode: given.mode }, scope);
    const from = checkedLaneName(given.from, where, '"from"');

    if (!isLaneDefinition(given.to)) {
        throw new InvalidParamsError(`${where}: "to" must be a lane definition, from defineLane(): its jobs are checked `
            + 'and run by it');
    }

    const to = checkedLaneName(given.to, where, '"to"');

    if (from === to) {
        throw new InvalidParamsError(`${where}: "from" and "to" are the same lane, ${JSON.stringify(from)}`);
    }

    return { connection: given.connection, mode, from, to };
}

/**
 * @param {unknown} params
 * @param {number} extra
 * @returns {{ connection: unknown, definition: import('./types.js').LaneDefinition, lane: string, key: string,
 *     id: string }}
 */
export function checkRunNow(params, extra) {
    const where = 'schedules.runNow';
    const scope = { where, ErrorClass: InvalidParamsError };

    if (extra > 0 || isScheduleDefinition(params)) {
        throw new InvalidParamsError(`${where}: takes one object, { connection, schedule: { lane, key } }`);
    }

    const given = checkObject(params, ['connection', 'schedule'], 'params', scope);

    checkWriteMode({ connection: given.connection, mode: undefined }, scope, { batches: false });

    const lane = isPlainObject(given.schedule) ? given.schedule.lane : undefined;

    if (!isLaneDefinition(lane)) {
        throw new InvalidParamsError(`${where}: "schedule.lane" must be a lane definition, from defineLane(): the job `
            + 'takes its options');
    }

    const ref = refOf(given.schedule, where, '"schedule"');

    return {
        connection: given.connection,
        definition: /** @type {import('./types.js').LaneDefinition} */ (lane),
        ...ref,
    };
}
