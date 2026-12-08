// The items of the writes of `sqlane.schedules` (create, upsert, update and their …Many): the checks of the call's
// shape (`InvalidParamsError`) and of each field (`InvalidScheduleField`), all in JS before the first statement. Pure.
// See docs/design.md › Schedules.
import { InvalidParamsError, InvalidScheduleError } from './errors.js';
import { isLaneDefinition } from './local_settings.js';
import { buildNewJob } from './new_job.js';
import { serializePayload } from './payload.js';
import { isScheduleKey, labelsProblem, MAX_KEY_LENGTH, parseJitter } from './schedule.js';
import { parseTiming } from './schedule_timing.js';
import { isPlainObject, NAME_REGEXP } from './validate.js';

/** The most items of one call */
const MAX_ITEMS = 1000;
const ITEM_FIELDS = new Set(['lane', 'key', 'timing', 'payload', 'labels', 'catchUp', 'overlap', 'jitter']);

/** @typedef {import('./types.js').InvalidScheduleField} InvalidScheduleField */
/** @typedef {import('./schedule_timing.js').Timing} Timing */

/**
 * An item that passed its checks: the given fields, normalized. `undefined`: not given (a change keeps it).
 * @typedef {object} CheckedItem
 * @property {number} index In the call.
 * @property {string} lane
 * @property {string} key
 * @property {string} id `<lane>:<key>`: the primary key of its row.
 * @property {Timing | undefined} timing An interval counts from 0 here: the write sets its start.
 * @property {string | undefined} payloadJson
 * @property {Record<string, string> | undefined} labels
 * @property {'latest' | 'none' | undefined} catchUp
 * @property {'allow' | 'prevent' | undefined} overlap
 * @property {number | null | undefined} jitterMs Null: none.
 */

/**
 * @typedef {object} CheckedItems
 * @property {string} lane The lane of the call.
 * @property {(CheckedItem | null)[]} items In the order of the call; null: an invalid item.
 * @property {InvalidScheduleField[][]} invalid The invalid fields of each item, in the order of the call.
 */

/**
 * @typedef {object} ItemRules
 * @property {string} where The method, for the messages: `schedules.createMany`.
 * @property {boolean} full `timing` and `payload` are required (create, upsert); else only `lane` and `key` (update).
 * @property {boolean} laneName `lane` may be a lane name (update); else a lane definition.
 * @property {import('./defaults.js').ResolvedDefaults} defaults
 * @property {number} maxPayloadBytes
 */

/**
 * @param {unknown} value
 * @returns {string}
 */
function shownValue(value) {
    return typeof value === 'string' ? JSON.stringify(value) : String(value);
}

/**
 * The name of the lane of an item, also when the item is not valid: for the one-lane rule.
 * @param {unknown} lane
 * @returns {string | null}
 */
function laneNameOf(lane) {
    const name = isPlainObject(lane) ? lane.name : lane;

    return typeof name === 'string' && NAME_REGEXP.test(name) ? name : null;
}

/**
 * Checks the shape of a call: an array of 1 to 1000 objects without unknown fields, of one lane, each key once.
 * @param {unknown} given
 * @param {string} where
 * @param {string} label The parameter: `schedules`.
 * @returns {Record<string, unknown>[]}
 */
export function checkItemsShape(given, where, label) {
    if (!Array.isArray(given)) {
        throw new InvalidParamsError(`${where}: "${label}" must be an array of schedules`);
    }

    if (given.length < 1 || given.length > MAX_ITEMS) {
        throw new InvalidParamsError(`${where}: "${label}" takes 1 to ${MAX_ITEMS} schedules, got ${given.length}: write them in `
            + `chunks of ${MAX_ITEMS}`);
    }

    return given.map(item => checkItemShape(item, where));
}

/**
 * Checks that an item is an object without unknown fields: an unknown field is rejected even when it is `undefined`
 * too; a known field set to `undefined` counts as absent.
 * @param {unknown} item
 * @param {string} where
 * @returns {Record<string, unknown>}
 */
export function checkItemShape(item, where) {
    if (!isPlainObject(item)) {
        throw new InvalidParamsError(`${where}: a schedule must be an object: { lane, key, timing, payload, … }`);
    }

    const unknown = Object.keys(item).filter(name => !ITEM_FIELDS.has(name));

    if (unknown.length) {
        throw new InvalidParamsError(`${where}: unknown fields of a schedule: ${unknown.join(', ')}`);
    }

    return item;
}

/**
 * Checks the fields of the items of a call. A field problem is an `InvalidScheduleField`; the shape of the call
 * (`checkItemsShape`), two lanes or a repeated key an `InvalidParamsError`.
 * @param {Record<string, unknown>[]} given
 * @param {ItemRules} rules
 * @returns {CheckedItems}
 */
export function checkItems(given, rules) {
    const lanes = [...new Set(given.map(item => laneNameOf(item.lane)).filter(name => name !== null))];

    if (lanes.length > 1) {
        throw new InvalidParamsError(`${rules.where}: the schedules of one call must be of one lane, got ${
            lanes.slice(0, 2).map(name => JSON.stringify(name)).join(' and ')}`);
    }

    /** @type {Set<string>} */
    const keys = new Set();

    for (const { key } of given) {
        if (typeof key === 'string' && keys.has(key)) {
            throw new InvalidParamsError(`${rules.where}: the key ${JSON.stringify(key)} is given twice: give each `
                + 'key once');
        }

        if (typeof key === 'string') {
            keys.add(key);
        }
    }

    /** @type {(CheckedItem | null)[]} */
    const items = [];
    /** @type {InvalidScheduleField[][]} */
    const invalid = [];

    for (const [index, item] of given.entries()) {
        const checked = checkItem(item, index, rules);

        items.push(checked.item);
        invalid.push(checked.invalid);
    }

    return { lane: lanes[0] ?? '', items, invalid };
}

/**
 * @param {Record<string, unknown>} item
 * @param {number} index
 * @param {ItemRules} rules
 * @returns {{ item: CheckedItem | null, invalid: InvalidScheduleField[] }}
 */
function checkItem(item, index, rules) {
    const key = typeof item.key === 'string' ? item.key : null;
    /** @type {InvalidScheduleField[]} */
    const invalid = [];
    /**
     * @param {string} field
     * @param {string} message
     */
    const fail = (field, message) => {
        invalid.push({ itemIndex: index, key, field, message });
    };
    let lane = '';

    if (isLaneDefinition(item.lane) && NAME_REGEXP.test(item.lane.name)) {
        lane = item.lane.name;
    } else if (rules.laneName && typeof item.lane === 'string' && NAME_REGEXP.test(item.lane)) {
        lane = item.lane;
    } else {
        fail('lane', rules.laneName
            ? `must be a lane definition or a name matching ${NAME_REGEXP}`
            : 'must be a lane definition, from defineLane(): it checks the payload');
    }

    if (item.key === undefined) {
        fail('key', 'is required: it names the schedule within its lane');
    } else if (!isScheduleKey(item.key)) {
        fail('key', `must have 1 to ${MAX_KEY_LENGTH} printable ASCII characters, without spaces at the ends`);
    }

    /** @type {Timing | undefined} */
    let timing;

    if (item.timing === undefined) {
        if (rules.full) {
            fail('timing', 'is required: { cron, timeZone? } or { every }');
        }
    } else {
        const parsed = parseTiming(item.timing, 0);

        if (parsed.problem) {
            fail(parsed.problem.field, parsed.problem.message);
        } else {
            ({ timing } = parsed);
        }
    }

    const payloadJson = checkPayload(item, lane, rules, fail);
    /** @type {Record<string, string> | undefined} */
    let labels;

    if (item.labels !== undefined) {
        const problem = labelsProblem(item.labels);

        if (problem) {
            fail(problem.field, problem.message);
        } else {
            labels = { ...(item.labels) };
        }
    }

    if (item.catchUp !== undefined && item.catchUp !== 'latest' && item.catchUp !== 'none') {
        fail('catchUp', `must be 'latest' or 'none', got ${shownValue(item.catchUp)}`);
    }

    if (item.overlap !== undefined && item.overlap !== 'allow' && item.overlap !== 'prevent') {
        fail('overlap', `must be 'allow' or 'prevent', got ${shownValue(item.overlap)}`);
    }

    /** @type {number | null | undefined} */
    let jitterMs;

    if (item.jitter !== undefined) {
        // Against the given timing; without one, against the stored timing at the write
        const jitter = parseJitter(item.jitter, timing ?? /** @type {Timing} */ (/** @type {unknown} */ ({ kind: 'cron' })));

        if (jitter.problem) {
            fail(jitter.problem.field, jitter.problem.message);
        } else {
            ({ jitterMs } = jitter);
        }
    }

    if (invalid.length) {
        return { item: null, invalid };
    }

    return {
        item: {
            index,
            lane,
            key: /** @type {string} */ (key),
            id: `${lane}:${key}`,
            timing,
            payloadJson,
            labels,
            catchUp: /** @type {'latest' | 'none' | undefined} */ (item.catchUp),
            overlap: /** @type {'allow' | 'prevent' | undefined} */ (item.overlap),
            jitterMs,
        },
        invalid,
    };
}

/**
 * The payload of an item: JSON within `maxPayloadBytes`; with a lane definition, also a job that the lane takes (its
 * `fairGroup` and limit functions), as an enqueue would build it.
 * @param {Record<string, unknown>} item
 * @param {string} lane The name, or '' when the lane is not valid.
 * @param {ItemRules} rules
 * @param {(field: string, message: string) => void} fail
 * @returns {string | undefined} Its JSON; undefined: not given, or not valid.
 */
function checkPayload(item, lane, rules, fail) {
    if (item.payload === undefined) {
        if (rules.full) {
            fail('payload', 'is required: the payload of each job');
        }

        return undefined;
    }

    const where = rules.where;

    try {
        if (isLaneDefinition(item.lane) && lane) {
            // The job of a time, as the fire builds it: its payload, fair group and limits
            return buildNewJob({
                lane,
                definition: /** @type {import('./types.js').LaneDefinition} */ (item.lane),
                defaults: rules.defaults,
                payload: item.payload,
                options: undefined,
                maxPayloadBytes: rules.maxPayloadBytes,
                slot: { at: 0, key: isScheduleKey(item.key) ? item.key : 'k' },
            }).payloadJson;
        }

        return serializePayload(item.payload, rules.maxPayloadBytes, where);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);

        fail('payload', message.startsWith(`${where}: `) ? message.slice(where.length + 2) : message);

        return undefined;
    }
}

/**
 * @param {string} where
 * @param {readonly InvalidScheduleField[]} fields At least one.
 * @returns {InvalidScheduleError}
 */
export function invalidScheduleError(where, fields) {
    const [first] = fields;
    const more = fields.length > 1 ? ` (and ${fields.length - 1} more)` : '';

    const key = first.key === null ? '' : ` (key ${JSON.stringify(first.key)})`;

    return new InvalidScheduleError(`${where}: item ${first.itemIndex}${key}: "${first.field}" ${first.message}${more}`,
        { invalidFields: [...fields] });
}
