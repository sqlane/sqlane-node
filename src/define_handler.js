import { ConfigError } from './errors.js';
import { checkLocalSettings, isLaneDefinition } from './local_settings.js';
import { checkObject, isPlainObject } from './validate.js';

/** @import { HandlerOptions, HandlerPayload, LaneDefinition, LaneHandler } from './types.js' */

const HANDLER_OPTION_NAMES = ['lane', 'handler', 'localConcurrencyLimits', 'localRateLimits', 'fairShareWeight'];
const ONE_OBJECT = 'defineHandler(): takes one object: defineHandler({ lane, handler, ...settings })';

/**
 * Defines how a process runs the jobs of a lane: its function, and the settings of the lane in that process. A runner
 * mounts it (`runner.mount([handler])`). The handler code and its dependencies stay out of the producers, which
 * import the lane only.
 * @template {LaneDefinition} J
 * @param {HandlerOptions<J>} options `lane`: the lane definition, from `defineLane()`. `handler`: gets `{ payload, job,
 *     signal, setProgress, forwardReply }`, the payload typed by the lane, and returns the lane's result.
 *     `localConcurrencyLimits`, `localRateLimits`, `fairShareWeight`: per process.
 * @returns {LaneHandler<HandlerPayload<J>>} Frozen, with the fields of the options.
 */
export function defineHandler(options) {
    // Not a rest parameter: it would show in the declared signature. A lane passed bare, or more arguments, throws
    if (arguments.length > 1 || !isPlainObject(options) || (isLaneDefinition(options) && !('lane' in options))) {
        throw new ConfigError(ONE_OBJECT);
    }

    const { lane } = options;
    const where = `defineHandler(${JSON.stringify(isLaneDefinition(lane) ? lane.name : '')})`;
    const given = checkObject(options, HANDLER_OPTION_NAMES, 'options', { where, ErrorClass: ConfigError });

    if (!isLaneDefinition(lane)) {
        throw new ConfigError(`${where}: "lane" must be a lane definition, from defineLane()`);
    }

    if (typeof given.handler !== 'function') {
        throw new ConfigError(`${where}: "handler" must be a function`);
    }

    return /** @type {any} */ (Object.freeze({ lane, handler: given.handler, ...checkLocalSettings(given, where) }));
}

/**
 * @param {unknown} value
 * @returns {value is LaneHandler} A handler as `defineHandler()` makes it: frozen, with a lane definition and a
 *     function.
 */
export function isLaneHandler(value) {
    return typeof value === 'object' && value !== null && Object.isFrozen(value)
        && 'handler' in value && typeof value.handler === 'function'
        && 'lane' in value && isLaneDefinition(value.lane);
}
