export type Executor = import('../types.js').Executor;
export type TurnView = import('../limit_turns.js').TurnView;
export type TurnChoice = import('../limit_turns.js').TurnChoice;
/**
 * Locks the rows of the keys in their order, and creates the missing ones. A statement of its own: the read after it
 * has a new snapshot, and sees the slots of the claim that it waited for.
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {readonly string[]} keys
 * @returns {Promise<Map<string, string | null>>} The last group of each key.
 */
export declare function lockTurns(executor: Executor, p: string, keys: readonly string[]): Promise<Map<string, string | null>>;
/**
 * The next due groups of the lane after a group, the oldest due jobs of each, and the held slots of their keys. No
 * lock: the start of the jobs checks them again.
 * @param {Executor} executor
 * @param {string} p
 * @param {{ lane: string, after: string | null, most: number, want: number, keys: readonly string[],
 *     deep: boolean }} params `deep`: the lines of all the groups, not only of those whose oldest jobs wait. `most`:
 *     the groups to read; `want`: the jobs to find; `keys`: read their slots too.
 * @returns {Promise<TurnView>}
 */
export declare function readTurn(executor: Executor, p: string, { lane, after, most, want, keys, deep }: {
    lane: string;
    after: string | null;
    most: number;
    want: number;
    keys: readonly string[];
    deep: boolean;
}): Promise<TurnView>;
/**
 * Writes how the lane waits for the keys, with their rows held.
 * @param {Executor} executor
 * @param {string} p
 * @param {string} lane
 * @param {readonly import('../limit_turns.js').LaneWait[]} waits
 * @returns {Promise<void>}
 */
export declare function writeWaits(executor: Executor, p: string, lane: string, waits: readonly import('../limit_turns.js').LaneWait[]): Promise<void>;
/**
 * Starts the chosen jobs that are still pending and get all their slots, moves the last group of the keys, and reads
 * the payloads: one statement. The order of the locks: the jobs (a locked one is skipped), then the slots by key.
 * @param {Executor} executor
 * @param {string} p
 * @param {{ choice: TurnChoice, lockToken: string, lockedBy: string, leaseMs: number }} params
 * @returns {Promise<import('./store.js').StartableJob[]>}
 */
export declare function startTurn(executor: Executor, p: string, { choice, lockToken, lockedBy, leaseMs }: {
    choice: TurnChoice;
    lockToken: string;
    lockedBy: string;
    leaseMs: number;
}): Promise<import('./store.js').StartableJob[]>;
/**
 * Blocks the due jobs of groups on a full key, as a claim of a lane with limits only does: they leave the lines, until
 * the end of a job of the key unblocks them. For a crowd of groups at their own limit, and a group with too many lines.
 * @param {Executor} executor
 * @param {string} p
 * @param {string} lane
 * @param {readonly { group: string | null, key: string }[]} full
 * @returns {Promise<number>} The blocked jobs.
 */
export declare function blockGroups(executor: Executor, p: string, lane: string, full: readonly {
    group: string | null;
    key: string;
}[]): Promise<number>;
/**
 * The next keys with blocked jobs, and those of them with room: their unblock was missed (a process that stopped), or
 * their slots ended by time.
 * @param {Executor} executor
 * @param {string} p
 * @param {string} after
 * @returns {Promise<{ room: string[], last: string | null }>} `last`: null after the last key.
 */
export declare function lookAtBlocked(executor: Executor, p: string, after: string): Promise<{
    room: string[];
    last: string | null;
}>;
