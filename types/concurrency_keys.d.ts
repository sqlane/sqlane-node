export declare const MAX_GLOBAL_LIMITS = 10;
export declare const MAX_LIMIT_KEY_LENGTH = 255;
export type GlobalLimit = {
    key: string;
    max: number;
    slot?: number;
};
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
export declare function normalizeGlobalLimits(entries: unknown, where: string): GlobalLimit[];
/**
 * A stored concurrency key as the outputs show it: the limit name, the text before the first `:`, and the key value,
 * the rest. Lossless: a limit name has no `:`, a key value may; a stored value is never
 * empty (`normalizeGlobalLimits`).
 * @param {string} stored `<limit name>` or `<limit name>:<key value>`.
 * @returns {{ limit: string, key: string | null }} `key` null: the limit itself (keyless).
 */
export declare function splitConcurrencyKey(stored: string): {
    limit: string;
    key: string | null;
};
/**
 * The keys with room of jobs that a claim blocked on another key. An unblock may have given such a job the room of one
 * of them: the next job of that key can have it, and no release comes to unblock it.
 * @param {readonly { id: string, limits: readonly GlobalLimit[] }[]} locked The jobs of the claim.
 * @param {readonly { id: string }[]} blocked Those that it blocked.
 * @param {ReadonlyMap<string, number>} held The held slots of their keys.
 * @returns {string[]}
 */
export declare function roomKeysOf(locked: readonly {
    id: string;
    limits: readonly GlobalLimit[];
}[], blocked: readonly {
    id: string;
}[], held: ReadonlyMap<string, number>): string[];
