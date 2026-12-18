// The params of `sqlane.enqueue()`, `enqueueMany()` and a run's `forwardReply()`: one object each, checked before
// any query. A positional call throws with the one-object form in the message. Then the internal enqueuer (positional)
// builds the jobs and checks their settings (new_job.js).
import { InvalidParamsError } from './errors.js';
import { isLaneDefinition } from './local_settings.js';
import { ENQUEUE_OPTION_NAMES } from './new_job.js';
import { checkConnection, checkObject, isPlainObject } from './validate.js';

const ENQUEUE_NAMES = ['connection', 'lane', 'payload', ...ENQUEUE_OPTION_NAMES];
const ENQUEUE_MANY_NAMES = ['connection', 'lane', 'jobs'];
const JOB_NAMES = ['payload', ...ENQUEUE_OPTION_NAMES];
/** The keys of a job of `enqueueMany` without a lane at the top: its own lane, then those of a job. */
const LANE_JOB_NAMES = ['lane', ...JOB_NAMES];
/**
 * The keys of `forwardReply`: those of an enqueue but `connection` (the run's) and the settings a forward sets itself,
 * `dedupeKey` and `replyTo`. Each is an unknown key, `undefined` too.
 */
const FORWARD_NAMES = ENQUEUE_NAMES.filter(name => !['connection', 'dedupeKey', 'replyTo'].includes(name));

const ONE_OBJECT = {
    enqueue: 'enqueue(): takes one object: enqueue({ connection, lane, payload, ...settings })',
    enqueueMany: 'enqueueMany(): takes one object: enqueueMany({ connection, lane, jobs }), or with a lane on each job: '
        + 'enqueueMany({ connection, jobs })',
    forwardReply: 'forwardReply(): takes one object: forwardReply({ lane, payload, ...settings })',
};

/**
 * @typedef {object} CheckedEnqueue
 * @property {any} connection Not undefined or null: one of the adapter's connections, as given.
 * @property {import('./types.js').LaneDefinition} lane
 * @property {unknown} payload Not undefined.
 * @property {import('./types.js').EnqueueSettings} settings The other keys: the job's settings.
 */

/**
 * @typedef {object} CheckedEnqueueMany
 * @property {any} connection Not undefined or null: one of the adapter's connections, as given.
 * @property {import('./enqueue.js').EnqueueItem[]} items The jobs: each its lane (the one at the top, or its own), its
 *     payload and its settings apart, and the prefix of its errors (`enqueueMany("<lane>"): jobs[i]`).
 */

/**
 * @typedef {object} CheckedForward
 * @property {import('./types.js').LaneDefinition} lane
 * @property {unknown} payload Not undefined.
 * @property {import('./types.js').JobSettings} settings The other keys: the job's settings.
 */

/**
 * A positional call, or no object: arguments after the params, or a first argument that is not an object. An object
 * without `lane` that is not a plain record (a pool or a client, as the first argument of a positional call) or that
 * is a lane definition (a lane passed bare) too: the message then names the one-object form instead of the object's own
 * keys. It only picks the message: every such call throws.
 * @param {unknown} params
 * @param {number} extra The count of the arguments after the params.
 * @returns {params is Record<string, unknown>} False: not one object.
 */
function isOneObject(params, extra) {
    if (extra > 0 || !isPlainObject(params)) {
        return false;
    }

    if ('lane' in params) {
        return true;
    }

    const prototype = Object.getPrototypeOf(params);

    return (prototype === Object.prototype || prototype === null) && !isLaneDefinition(params);
}

/**
 * @param {string} method
 * @param {unknown} lane
 * @returns {string} E.g. `enqueue("send_email")`; `enqueue()` without a lane definition.
 */
function whereOf(method, lane) {
    return isPlainObject(lane) && typeof lane.name === 'string'
        ? `${method}(${JSON.stringify(lane.name)})`
        : `${method}()`;
}

/**
 * @param {unknown} lane
 * @param {string} where
 * @returns {asserts lane is import('./types.js').LaneDefinition}
 */
function checkLane(lane, where) {
    if (!isPlainObject(lane) || typeof lane.name !== 'string') {
        throw new InvalidParamsError(`${where}: "lane" must be a lane definition, from defineLane()`);
    }
}

/**
 * @param {unknown} payload
 * @param {string} where
 */
function checkPayload(payload, where) {
    if (payload === undefined) {
        throw new InvalidParamsError(`${where}: "payload" is required: pass {} for none`);
    }
}

/**
 * The params of `sqlane.enqueue()`.
 * @param {unknown} params
 * @param {number} extra The count of the arguments after the params.
 * @returns {CheckedEnqueue}
 */
export function checkEnqueue(params, extra) {
    if (!isOneObject(params, extra)) {
        throw new InvalidParamsError(ONE_OBJECT.enqueue);
    }

    const where = whereOf('enqueue', params.lane);
    const scope = { where, ErrorClass: InvalidParamsError };
    const { connection, lane, payload, ...settings } = checkObject(params, ENQUEUE_NAMES, 'params', scope);

    checkConnection(connection, scope);
    checkLane(lane, where);
    checkPayload(payload, where);

    return { connection, lane, payload, settings };
}

/**
 * The params of `sqlane.enqueueMany()`: `connection` is checked before the jobs, so also for `jobs: []`. Two forms: one
 * `lane` at the top for all the jobs, or a `lane` on each job (none at the top); a lane at both places throws.
 * @param {unknown} params
 * @param {number} extra The count of the arguments after the params.
 * @returns {CheckedEnqueueMany}
 */
export function checkEnqueueMany(params, extra) {
    if (!isOneObject(params, extra)) {
        throw new InvalidParamsError(ONE_OBJECT.enqueueMany);
    }

    const where = whereOf('enqueueMany', params.lane);
    const scope = { where, ErrorClass: InvalidParamsError };
    const { connection, lane, jobs } = checkObject(params, ENQUEUE_MANY_NAMES, 'params', scope);
    // A lane of undefined counts as absent, as a setting: the form with a lane on each job
    const laneOnEachJob = lane === undefined;

    checkConnection(connection, scope);

    if (!laneOnEachJob) {
        checkLane(lane, where);
    }

    if (!Array.isArray(jobs)) {
        throw new InvalidParamsError(`${where}: "jobs" must be an array`);
    }

    /** @type {import('./enqueue.js').EnqueueItem[]} */
    const items = [];

    // An index loop, not map(): a hole of a sparse array is a job that is not an object
    for (let at = 0; at < jobs.length; at++) {
        const job = jobs[at];
        const jobWhere = `${laneOnEachJob && isPlainObject(job) ? whereOf('enqueueMany', job.lane) : where}: jobs[${at}]`;

        if (!isPlainObject(job)) {
            throw new InvalidParamsError(`${jobWhere} must be an object`);
        }

        if (job.options !== undefined) {
            throw new InvalidParamsError(`${jobWhere}: "options" is not a key: put the settings beside "payload": `
                + '{ payload, ...settings }');
        }

        if (!laneOnEachJob && job.lane !== undefined) {
            throw new InvalidParamsError(`${jobWhere}: "lane" is at the top and on the job: put one lane at the top, `
                + 'or a lane on each job');
        }

        const { lane: jobLane, payload, ...options } = checkObject(job, laneOnEachJob ? LANE_JOB_NAMES : JOB_NAMES,
            'params', { where: jobWhere, ErrorClass: InvalidParamsError });

        if (laneOnEachJob) {
            if (jobLane === undefined) {
                throw new InvalidParamsError(`${jobWhere}: "lane" is required: on each job, or one at the top`);
            }

            checkLane(jobLane, jobWhere);
        }

        checkPayload(payload, jobWhere);
        items.push({
            lane: /** @type {import('./types.js').LaneDefinition} */ (laneOnEachJob ? jobLane : lane),
            payload,
            options,
            where: jobWhere,
        });
    }

    return { connection, items };
}

/**
 * The params of a run's `forwardReply()`. `dedupeKey` and `replyTo` are unknown keys: the forward sets them.
 * @param {unknown} params
 * @param {number} extra The count of the arguments after the params.
 * @returns {CheckedForward}
 */
export function checkForwardReply(params, extra) {
    const where = 'forwardReply()';

    if (!isOneObject(params, extra)) {
        throw new InvalidParamsError(ONE_OBJECT.forwardReply);
    }

    const scope = { where, ErrorClass: InvalidParamsError };
    const { lane, payload, ...settings } = checkObject(params, FORWARD_NAMES, 'params', scope);

    checkLane(lane, where);
    checkPayload(payload, where);

    return { lane, payload, settings: /** @type {import('./types.js').JobSettings} */ (settings) };
}
