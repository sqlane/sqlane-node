import { freezeBackoff } from './backoff.js';
import { ConfigError } from './errors.js';
import { isLaneDefinition } from './local_settings.js';
import { checkNoExtraArguments, checkOptionFields, checkObject, NAME_REGEXP } from './validate.js';

const LANE_OPTION_NAMES = [
    'name', 'maxAttempts', 'maxStalls', 'backoff', 'retention', 'timeout', 'failureLane', 'globalConcurrencyLimits',
    'globalRateLimits', 'fairGroup',
];

/**
 * Defines a lane and its options: what a job is. Producers and workers import the definition.
 * `defineLane<{ reportId: string }>(…)` declares the payload: `enqueue`, `defineHandler`, `defineSchedule`,
 * `globalConcurrencyLimits` and `globalRateLimits` then check it. `defineLane<P, R>(…)` also declares what its handler
 * returns, carried by a reply: `defineHandler` and the `replyTo` of `enqueue` then check it.
 * @template [P=any]
 * @template [R=unknown]
 * @param {import('./types.js').LaneOptions<P>} options
 * @returns {import('./types.js').LaneDefinition<P, R>} Frozen.
 */
export function defineLane(options) {
    // Not a rest parameter: it would show in the declared signature
    checkNoExtraArguments(arguments.length - 1, 'defineLane(): takes one object: defineLane({ name, … })', ConfigError);

    const name = typeof options?.name === 'string' ? options.name : '';
    const where = `defineLane(${JSON.stringify(name)})`;

    const scope = { where, ErrorClass: ConfigError };

    checkObject(options, LANE_OPTION_NAMES, 'options', scope);

    if (!NAME_REGEXP.test(name)) {
        throw new ConfigError(`${where}: "name" must match ${NAME_REGEXP}`);
    }

    checkOptionFields(options, scope);

    if (options.globalConcurrencyLimits !== undefined && typeof options.globalConcurrencyLimits !== 'function') {
        throw new ConfigError(`${where}: "globalConcurrencyLimits" must be a function of the context, ({ payload })`);
    }

    if (options.globalRateLimits !== undefined && typeof options.globalRateLimits !== 'function') {
        throw new ConfigError(`${where}: "globalRateLimits" must be a function of the context, ({ payload })`);
    }

    if (options.fairGroup !== undefined) {
        if (typeof options.fairGroup !== 'function') {
            throw new ConfigError(`${where}: "fairGroup" must be a function of the context, ({ payload })`);
        }

        // Not supported: a key shared by groups would claim its jobs in the order of the key, not by group
        if (options.globalConcurrencyLimits !== undefined || options.globalRateLimits !== undefined) {
            throw new ConfigError(`${where}: "fairGroup" does not combine with "globalConcurrencyLimits" or `
                + '"globalRateLimits"');
        }
    }

    const { failureLane } = options;

    if (failureLane !== undefined) {
        if (!isLaneDefinition(failureLane)) {
            throw new ConfigError(`${where}: "failureLane" must be a lane definition, from defineLane()`);
        }

        if (failureLane.name === name) {
            throw new ConfigError(`${where}: a lane cannot be its own failure lane`);
        }

        // No chains: a failure job never has a failure job of its own
        if (failureLane.failureLane !== undefined) {
            throw new ConfigError(`${where}: the failure lane "${failureLane.name}" has a failure lane of its own`);
        }
    }

    return Object.freeze({
        ...options,
        ...(options.backoff && { backoff: freezeBackoff(options.backoff) }),
        ...(options.retention && { retention: Object.freeze({ ...options.retention }) }),
    });
}
