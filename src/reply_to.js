// The reply address of an enqueue: `replyTo`, checked.
import { InvalidOptionsError } from './errors.js';
import { isLaneDefinition } from './local_settings.js';
import { serializePayload } from './payload.js';
import { checkObject } from './validate.js';

/** The largest correlation, in UTF-8 bytes of its JSON. */
export const MAX_CORRELATION_BYTES = 4096;

/**
 * A checked `replyTo`.
 * @typedef {object} CheckedReplyTo
 * @property {import('./types.js').LaneDefinition} lane The reply lane.
 * @property {string} correlationJson The correlation as JSON: `null` when not given.
 */

/**
 * Checks the `replyTo` option of an enqueue.
 * @param {unknown} replyTo
 * @param {string} jobLane The lane of the job.
 * @param {string} where For the error message.
 * @returns {CheckedReplyTo | null} Null: no address.
 */
export function checkReplyTo(replyTo, jobLane, where) {
    if (replyTo === null || replyTo === undefined) {
        return null;
    }

    const { lane, correlation = null } = checkObject(replyTo, ['lane', 'correlation'], '"replyTo" options', {
        where,
        ErrorClass: InvalidOptionsError,
    });

    if (!isLaneDefinition(lane)) {
        throw new InvalidOptionsError(`${where}: "replyTo.lane" must be a lane definition, from defineLane()`);
    }

    if (lane.name === jobLane) {
        throw new InvalidOptionsError(`${where}: "replyTo.lane" must not be the job's own lane`);
    }

    // A reply job is added by the end of another job: it has no limit key to compute, and no group
    if (lane.globalConcurrencyLimits || lane.globalRateLimits || lane.fairGroup) {
        throw new InvalidOptionsError(`${where}: "replyTo.lane" ${JSON.stringify(lane.name)}: a reply lane may not `
            + 'have global limits or a fair group');
    }

    const correlationJson = serializePayload(correlation, Infinity, where, '"replyTo.correlation"');
    const bytes = Buffer.byteLength(correlationJson);

    if (bytes > MAX_CORRELATION_BYTES) {
        throw new InvalidOptionsError(`${where}: "replyTo.correlation" has ${bytes} bytes of JSON, at most `
            + `${MAX_CORRELATION_BYTES}`);
    }

    return { lane, correlationJson };
}
