import { ConfigError } from './errors.js';
import { isLaneDefinition } from './local_settings.js';

/** @type {WeakSet<object>} The parts that defineScheduleFiring() made */
const firings = new WeakSet();

// Returns the alias of index.js, not of types.js: the declaration of an exported definition then names '@sqlane/core'
// (scripts/check_declaration_emit.js)
/**
 * Defines a mount part that fires the database-defined schedules of a lane without running its jobs: for a process
 * that adds the jobs and leaves them to the runners of other processes. A mounted handler of the lane fires them too.
 * @template {import('./types.js').LaneDefinition} J
 * @param {J} lane The lane definition, from `defineLane()`: its jobs get its options.
 * @returns {import('./index.js').ScheduleFiring<import('./types.js').HandlerPayload<J>>} Frozen.
 */
export function defineScheduleFiring(lane) {
    if (!isLaneDefinition(lane)) {
        throw new ConfigError('defineScheduleFiring(): the lane must be a lane definition, from defineLane()');
    }

    const firing = Object.freeze({ lane });

    firings.add(firing);

    return /** @type {any} */ (firing);
}

/**
 * @param {unknown} value
 * @returns {value is import('./types.js').ScheduleFiring} A part as `defineScheduleFiring()` makes it.
 */
export function isScheduleFiring(value) {
    return typeof value === 'object' && value !== null && firings.has(value);
}
