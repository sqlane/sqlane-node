// The global concurrency limits of a job: frozen at enqueue, as `{ key, max }` sorted by key.
import { isConcurrencyLimit, isConcurrencyLimitKey } from './define_concurrency_limit.js';
import { InvalidConcurrencyLimitError } from './errors.js';
import { PRINTABLE_ID_REGEXP } from './validate.js';

export const MAX_GLOBAL_LIMITS = 10;
export const MAX_LIMIT_KEY_LENGTH = 255;

/**
 * A global limit of a job: `<limit name>`, or `<limit name>:<key>`, and the max of its limit.
 * `slot`: of a started job, the slot that it holds, if its claim tells it (mysql_turns.js).
 * @typedef {{ key: string, max: number, slot?: number }} GlobalLimit
 */

/**
 * Checks the global limits of a job.
 * @param {unknown} entries Limits and keys of limits.
 * @param {string} where For the error message.
 * @returns {GlobalLimit[]} Without duplicates, sorted by key (the lock order).
 */
export function normalizeGlobalLimits(entries, where) {
    if (!Array.isArray(entries)) {
        throw new InvalidConcurrencyLimitError(
            `${where}: the global concurrency limits must be an array of limits and keys from defineConcurrencyLimit()`,
        );
    }

    /** @type {Map<string, number>} */
    const maxByKey = new Map();

    for (const entry of entries) {
        let key;
        let max;

        if (isConcurrencyLimit(entry)) {
            key = entry.name;
            max = entry.max;
        } else if (isConcurrencyLimitKey(entry)) {
            key = `${entry.limit.name}:${entry.key}`;
            max = entry.limit.max;

            if (key.length > MAX_LIMIT_KEY_LENGTH || !PRINTABLE_ID_REGEXP.test(entry.key)) {
                throw new InvalidConcurrencyLimitError(
                    `${where}: a key of a limit has printable ASCII characters, without spaces at the ends, and with `
                    + `the limit name at most ${MAX_LIMIT_KEY_LENGTH}: ${JSON.stringify(key)}`,
                );
            }
        } else {
            throw new InvalidConcurrencyLimitError(
                `${where}: a global concurrency limit must be a limit from defineConcurrencyLimit() or its key()`,
            );
        }

        const known = maxByKey.get(key);

        if (known !== undefined && known !== max) {
            throw new InvalidConcurrencyLimitError(
                `${where}: the key ${JSON.stringify(key)} has two maxes: ${known} and ${max}`,
            );
        }

        maxByKey.set(key, max);
    }

    if (maxByKey.size > MAX_GLOBAL_LIMITS) {
        throw new InvalidConcurrencyLimitError(
            `${where}: at most ${MAX_GLOBAL_LIMITS} global concurrency limits, got ${maxByKey.size}`,
        );
    }

    return [...maxByKey].toSorted(([a], [b]) => (a < b ? -1 : 1)).map(([key, max]) => ({ key, max }));
}

/**
 * A stored concurrency key as the outputs show it: the limit name, the text before the first `:`, and the key value,
 * the rest. Lossless: a limit name has no `:`, a key value may; a stored value is never
 * empty (`normalizeGlobalLimits`).
 * @param {string} stored `<limit name>` or `<limit name>:<key value>`.
 * @returns {{ limit: string, key: string | null }} `key` null: the limit itself (keyless).
 */
export function splitConcurrencyKey(stored) {
    const colon = stored.indexOf(':');

    return colon === -1
        ? { limit: stored, key: null }
        : { limit: stored.slice(0, colon), key: stored.slice(colon + 1) };
}

/**
 * The keys with room of jobs that a claim blocked on another key. An unblock may have given such a job the room of one
 * of them: the next job of that key can have it, and no release comes to unblock it.
 * @param {readonly { id: string, limits: readonly GlobalLimit[] }[]} locked The jobs of the claim.
 * @param {readonly { id: string }[]} blocked Those that it blocked.
 * @param {ReadonlyMap<string, number>} held The held slots of their keys.
 * @returns {string[]}
 */
export function roomKeysOf(locked, blocked, held) {
    const blockedIds = new Set(blocked.map(job => job.id));

    return [...new Set(locked.filter(job => blockedIds.has(job.id)).flatMap(job => job.limits)
        .filter(({ key, max }) => (held.get(key) ?? 0) < max).map(limit => limit.key))];
}
