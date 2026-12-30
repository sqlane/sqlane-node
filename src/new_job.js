import { createMonotonicUlid } from './ulid.js';
import { parseDuration } from './duration.js';
import { InvalidParamsError } from './errors.js';
import { MAX_LIMIT_KEY_LENGTH, normalizeGlobalLimits } from './concurrency_keys.js';
import { normalizeGlobalRateLimits } from './rate_keys.js';
import { serializePayload } from './payload.js';
import { checkReplyTo } from './reply_to.js';
import { runNowDedupeKeyOf, SCHEDULE_DEDUPE_PREFIX, scheduledDedupeKeyOf } from './schedule_ids.js';
import {
    checkOptionFields,
    checkObject,
    NAME_REGEXP,
    PRINTABLE_ID_REGEXP,
} from './validate.js';

/** The settings of an enqueued job: `EnqueueSettings` */
export const ENQUEUE_OPTION_NAMES = [
    'dedupeKey', 'delay', 'runAt', 'maxAttempts', 'maxStalls', 'retention', 'globalConcurrencyLimits', 'globalRateLimits',
    'replyTo',
];
const MAX_DEDUPE_KEY_LENGTH = 120;
/** Sorted by creation order in this process, also within one millisecond */
const ulid = createMonotonicUlid();

/**
 * A job to insert, with every value frozen at enqueue.
 * @typedef {object} NewJob
 * @property {string} id `<lane>:<dedupeKey>`, or a ULID.
 * @property {boolean} hasJobId
 * @property {string} lane
 * @property {string} payloadJson
 * @property {readonly import('./concurrency_keys.js').GlobalLimit[]} limits Its global limits: sorted by key, without
 *     duplicates.
 * @property {boolean} [takesTurns] Its lane has fair groups and global limits (limit_turns.js).
 * @property {readonly import('./rate_keys.js').GlobalRateLimit[]} rateLimits Its global rate limits: sorted by key,
 *     without duplicates. At most 10 keys with `limits`.
 * @property {number} maxAttempts
 * @property {number} maxStalls
 * @property {number} completedRetentionMs
 * @property {number} failedRetentionMs
 * @property {number} delayMs From the DB clock at insert. 0 with `runAt`.
 * @property {Date | null} runAt
 * @property {string | null} fairGroup Its fair group, from the definition's `fairGroup`; null: none.
 * @property {ReplyAddress | null} reply Its reply address, from `replyTo`; null: none.
 */

/**
 * The reply address of a new job: the row of `replies`.
 * @typedef {object} ReplyAddress
 * @property {string} lane The reply lane.
 * @property {string} correlationJson
 * @property {string} requestJobId The job the client enqueued: kept through forwarding.
 * @property {string} requestLane
 * @property {number} replyCount The replies added so far.
 * @property {number} maxAttempts Of the reply job: from the reply lane's definition, then the defaults.
 * @property {number} maxStalls Of the reply job.
 * @property {number} completedRetentionMs Of the reply job.
 * @property {number} failedRetentionMs Of the reply job.
 */

/**
 * The settings of a job that its enqueue freezes.
 * @typedef {object} JobSettings
 * @property {number} maxAttempts
 * @property {number} maxStalls
 * @property {number} completedRetentionMs
 * @property {number} failedRetentionMs
 */

/**
 * @typedef {object} NewJobParams
 * @property {string} lane
 * @property {import('./types.js').LaneDefinition} definition Its options: over the defaults.
 * @property {import('./defaults.js').ResolvedDefaults} defaults
 * @property {unknown} payload
 * @property {import('./types.js').EnqueueSettings | undefined} options
 * @property {number} maxPayloadBytes
 * @property {string} [where] The prefix of its errors, e.g. `enqueueMany("convert"): jobs[2]`. Default:
 *     `enqueue("<lane>")`.
 * @property {{ at: number, key: string, runNow?: string }} [slot] The scheduled time of a schedule: the job gets its
 *     dedupe key, which an enqueue cannot give (its prefix is reserved). For the scheduler. `runNow`: the ULID of a
 *     run-now job instead (`schedules.runNow`).
 */

/**
 * @param {unknown} dedupeKey
 * @param {string} where
 */
function checkDedupeKey(dedupeKey, where) {
    if (typeof dedupeKey !== 'string' || dedupeKey.length > MAX_DEDUPE_KEY_LENGTH
        || !PRINTABLE_ID_REGEXP.test(dedupeKey)) {
        throw new InvalidParamsError(
            `${where}: "dedupeKey" must have 1 to ${MAX_DEDUPE_KEY_LENGTH} printable ASCII characters, without spaces `
            + `at the ends: ${JSON.stringify(dedupeKey)}`,
        );
    }

    if (dedupeKey.startsWith(SCHEDULE_DEDUPE_PREFIX)) {
        throw new InvalidParamsError(`${where}: the "dedupeKey" prefix "${SCHEDULE_DEDUPE_PREFIX}" is reserved for `
            + 'the jobs of schedules');
    }
}

/**
 * The fair group of a job, from the definition's function: the rule of a limit key.
 * @param {import('./types.js').LaneDefinition} definition
 * @param {() => { payload: unknown }} contextOf The context of the definition's functions.
 * @param {Record<string, unknown>} options
 * @param {string} where
 * @returns {string | null} Null: no group.
 */
function fairGroupOf(definition, contextOf, options, where) {
    if (!definition.fairGroup) {
        return null;
    }

    // With the limits of the definition, those of the options may replace them: the lane takes turns within its limits
    for (const name of /** @type {('globalConcurrencyLimits' | 'globalRateLimits')[]} */ (
        definition.globalConcurrencyLimits || definition.globalRateLimits ? [] : ['globalConcurrencyLimits', 'globalRateLimits'])) {
        const limits = options[name];

        if (limits !== undefined && !(Array.isArray(limits) && limits.length === 0)) {
            throw new InvalidParamsError(`${where}: "${name}" does not combine with the "fairGroup" of the lane: `
                + 'only [] is allowed');
        }
    }

    // From the payload as the handler gets it: as JSON gives it back. A throw propagates
    const group = definition.fairGroup(contextOf());

    if (group === null || group === undefined) {
        return null;
    }

    if (typeof group !== 'string' || group.length > MAX_LIMIT_KEY_LENGTH || !PRINTABLE_ID_REGEXP.test(group)) {
        throw new InvalidParamsError(`${where}: a fair group has 1 to ${MAX_LIMIT_KEY_LENGTH} printable ASCII `
            + `characters, without spaces at the ends: ${JSON.stringify(group)}`);
    }

    return group;
}

/**
 * @param {Record<string, unknown>} options
 * @param {string} where
 * @returns {{ delayMs: number, runAt: Date | null }}
 */
function getSchedule(options, where) {
    if (options.delay !== undefined && options.runAt !== undefined) {
        throw new InvalidParamsError(`${where}: "delay" or "runAt", not both`);
    }

    if (options.runAt !== undefined) {
        if (!(options.runAt instanceof Date) || Number.isNaN(options.runAt.getTime())) {
            throw new InvalidParamsError(`${where}: "runAt" must be a valid Date`);
        }

        return { delayMs: 0, runAt: options.runAt };
    }

    const delayMs = options.delay === undefined ? 0 : parseDuration(options.delay);

    if (delayMs === null) {
        throw new InvalidParamsError(`${where}: "delay" must be a duration, got ${JSON.stringify(options.delay)}`);
    }

    return { delayMs, runAt: null };
}

/**
 * The settings of a job: the enqueue's options, then the definition, then the defaults.
 * @param {import('./types.js').LaneDefinition} definition
 * @param {import('./defaults.js').ResolvedDefaults} defaults
 * @param {Record<string, any>} [options] Checked.
 * @returns {JobSettings}
 */
function resolveJobSettings(definition, defaults, options = {}) {
    const retention = { ...definition.retention, ...options.retention };

    return {
        maxAttempts: options.maxAttempts ?? definition.maxAttempts ?? defaults.maxAttempts,
        maxStalls: options.maxStalls ?? definition.maxStalls ?? defaults.maxStalls,
        completedRetentionMs: parseDuration(retention.completed) ?? defaults.retention.completedMs,
        failedRetentionMs: parseDuration(retention.failed) ?? defaults.retention.failedMs,
    };
}

/**
 * Checks an enqueue and computes the job to insert: options, then the definition, then the defaults.
 * @param {NewJobParams} params
 * @returns {NewJob}
 */
export function buildNewJob({
    lane, definition, defaults, payload, options = {}, maxPayloadBytes, where = `enqueue(${JSON.stringify(lane)})`, slot,
}) {
    if (typeof lane !== 'string' || !NAME_REGEXP.test(lane)) {
        throw new InvalidParamsError(`${where}: the lane name must match ${NAME_REGEXP}`);
    }

    const scope = { where, ErrorClass: InvalidParamsError };

    checkObject(options, ENQUEUE_OPTION_NAMES, 'options', scope);
    checkOptionFields(options, scope);

    let { dedupeKey } = options;

    if (dedupeKey !== undefined) {
        checkDedupeKey(dedupeKey, where);
    }

    if (slot) {
        dedupeKey = slot.runNow === undefined
            ? scheduledDedupeKeyOf(slot.key, slot.at)
            : runNowDedupeKeyOf(slot.key, slot.runNow);
    }

    const replyTo = checkReplyTo(options.replyTo, lane, where);

    const payloadJson = serializePayload(payload, maxPayloadBytes, where);
    /** @type {{ payload: unknown } | null} The payload as the handler gets it, as JSON gives it back: parsed once */
    let context = null;
    const contextOf = () => (context ??= { payload: JSON.parse(payloadJson) });
    const fairGroup = fairGroupOf(definition, contextOf, options, where);
    const rawLimits = options.globalConcurrencyLimits ?? definition.globalConcurrencyLimits?.(contextOf()) ?? [];
    const rawRateLimits = options.globalRateLimits ?? definition.globalRateLimits?.(contextOf()) ?? [];
    const limits = normalizeGlobalLimits(rawLimits, where);
    const takesTurns = Boolean(definition.fairGroup
        && (definition.globalConcurrencyLimits || definition.globalRateLimits));
    const id = dedupeKey === undefined ? ulid() : `${lane}:${dedupeKey}`;

    return {
        id,
        hasJobId: dedupeKey !== undefined,
        lane,
        payloadJson,
        limits,
        rateLimits: normalizeGlobalRateLimits(rawRateLimits, where, limits.length),
        ...resolveJobSettings(definition, defaults, options),
        ...getSchedule(options, where),
        fairGroup,
        ...takesTurns && { takesTurns },
        reply: replyTo && {
            lane: replyTo.lane.name,
            correlationJson: replyTo.correlationJson,
            requestJobId: id,
            requestLane: lane,
            replyCount: 0,
            // As an enqueue of the reply lane without options
            ...resolveJobSettings(replyTo.lane, defaults),
        },
    };
}
