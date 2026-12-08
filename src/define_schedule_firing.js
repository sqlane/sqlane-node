import { ConfigError } from './errors.js';
import { isLaneDefinition } from './local_settings.js';
import { checkObject, isPlainObject } from './validate.js';

const WHERE = 'defineDatabaseScheduleFiring()';

/** @type {WeakSet<object>} The parts that defineDatabaseScheduleFiring() made */
const firings = new WeakSet();

/**
 * Defines a mount part that fires the database-defined schedules of a lane without running its jobs: for a process
 * that adds the jobs and leaves them to the runners of other processes. A mounted handler of the lane fires them too.
 * @template {import('./types.js').LaneDefinition} J
 * @param {import('./types.js').DatabaseScheduleFiringOptions<J>} options `lane`: the lane definition, from
 *     `defineLane()`: its jobs get its options.
 * @returns {import('./types.js').DatabaseScheduleFiring<import('./types.js').HandlerPayload<J>>} Frozen.
 */
export function defineDatabaseScheduleFiring(options) {
    // Not a rest parameter: it would show in the declared signature. A lane passed bare, or more arguments, throws
    if (arguments.length > 1 || !isPlainObject(options) || (isLaneDefinition(options) && !('lane' in options))) {
        throw new ConfigError(`${WHERE}: takes one object: defineDatabaseScheduleFiring({ lane })`);
    }

    const { lane } = checkObject(options, ['lane'], 'options', { where: WHERE, ErrorClass: ConfigError });

    if (!isLaneDefinition(lane)) {
        throw new ConfigError(`${WHERE}: "lane" must be a lane definition, from defineLane()`);
    }

    const firing = Object.freeze({ lane });

    firings.add(firing);

    return /** @type {any} */ (firing);
}

/**
 * @param {unknown} value
 * @returns {value is import('./types.js').DatabaseScheduleFiring} A part as `defineDatabaseScheduleFiring()` makes it.
 */
export function isDatabaseScheduleFiring(value) {
    return typeof value === 'object' && value !== null && firings.has(value);
}
