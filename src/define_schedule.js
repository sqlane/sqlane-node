import { ConfigError } from './errors.js';
import { isLaneDefinition } from './local_settings.js';
import { checkSchedule, scheduleEntryOf as entryOf } from './schedule.js';
import { isPlainObject } from './validate.js';

// Returns the alias of index.js, not of types.js: the declaration of an exported definition then names '@sqlane/core'
// (scripts/check_declaration_emit.js)
/**
 * Defines a code-defined schedule: a timing that adds a job of the lane at each scheduled time. A runner fires it
 * while it is mounted (`runner.mount([schedule])`). It holds no handler code: define it next to its lane.
 * @template {import('./types.js').LaneDefinition} J
 * @template P
 * @param {J} lane The lane definition, from `defineLane()`.
 * @param {import('./types.js').ScheduleOptions<J, P>} options `key` and `timing` (required); `payload`, `labels`,
 *     `catchUp`, `overlap` and `jitter`.
 * @returns {import('./index.js').ScheduleDefinition<import('./types.js').HandlerPayload<J>>} Frozen.
 */
export function defineSchedule(lane, options) {
    const name = isLaneDefinition(lane) ? lane.name : '';

    if (!isLaneDefinition(lane)) {
        throw new ConfigError(`defineSchedule(${JSON.stringify(name)}): the lane must be a lane definition, from `
            + 'defineLane()');
    }

    const checked = checkSchedule(lane, options);
    const given = /** @type {Record<string, unknown>} */ (options);
    const timing = /** @type {Record<string, unknown>} */ (given.timing);
    const definition = Object.freeze({
        lane,
        key: checked.key,
        timing: Object.freeze(Object.fromEntries(Object.entries(timing).filter(([, value]) => value !== undefined))),
        payload: deepFreeze(structuredClone(checked.payload)),
        labels: Object.freeze({ ...checked.labels }),
        catchUp: checked.catchUp,
        overlap: checked.overlap,
        jitter: given.jitter ?? null,
    });

    return /** @type {any} */ (definition);
}

/**
 * @param {unknown} value
 * @returns {value is import('./types.js').ScheduleDefinition} A schedule as `defineSchedule()` makes it.
 */
export function isScheduleDefinition(value) {
    return isPlainObject(value) && Object.isFrozen(value) && typeof value.key === 'string'
        && isPlainObject(value.timing) && typeof value.catchUp === 'string' && isLaneDefinition(value.lane);
}

/**
 * A new entry of the scheduler for a schedule: each mount gets its own, with its times in memory.
 * @param {import('./types.js').ScheduleDefinition} schedule From `defineSchedule()`.
 * @returns {import('./schedule.js').ScheduleEntry}
 */
export function scheduleEntryOf(schedule) {
    const { lane, key, timing, payload, labels, catchUp, overlap, jitter } = schedule;

    return entryOf(checkSchedule(lane, { key, timing, payload, labels, catchUp, overlap, jitter }), lane);
}

/**
 * @template T
 * @param {T} value A JSON value.
 * @returns {T} The same value, frozen to its leaves.
 */
function deepFreeze(value) {
    if (typeof value === 'object' && value !== null) {
        for (const child of Object.values(value)) {
            deepFreeze(child);
        }

        Object.freeze(value);
    }

    return value;
}
