export type Executor = import('../types.js').Executor;
export type TurnView = import('../limit_turns.js').TurnView;
export type TurnChoice = import('../limit_turns.js').TurnChoice;
export type PlaceRequest = import('../limit_turns.js').PlaceRequest;
/**
 * Holds the rows of the keys, in their order. A statement of its own: the read after it has a new snapshot. Its limits
 * of time are for this transaction only: a process that stops in it loses the rows.
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {readonly string[]} keys Sorted.
 * @param {readonly string[]} create Of them: those that need a row. The others are held if they have one.
 * @returns {Promise<Map<string, import('../limit_turns.js').KeyRow> | null>} The row of each held key. Null: a row is
 *     missing. `createTurns` adds it once this transaction has ended: two processes that create rows while they hold
 *     others would wait for each other.
 */
export declare function lockTurns(executor: Executor, p: string, keys: readonly string[], create: readonly string[]): Promise<Map<string, import('../limit_turns.js').KeyRow> | null>;
/**
 * Creates the missing rows of the keys. On its own, with no row held.
 * @param {Executor} executor
 * @param {string} p
 * @param {readonly string[]} keys
 * @returns {Promise<void>}
 */
export declare function createTurns(executor: Executor, p: string, keys: readonly string[]): Promise<void>;
/**
 * Reads the places with room: their next groups and the oldest jobs of each, with the held slots of all their keys. And
 * the homes with room that it was not asked for. No lock: the start of the jobs checks them again.
 * @param {Executor} executor
 * @param {string} p
 * @param {{ lanes: readonly string[], places: readonly PlaceRequest[], held: readonly string[], want: number,
 *     wide: boolean, passed?: readonly string[], owners?: readonly string[], homesAfter?: string,
 *     maxes?: Record<string, number> }} params
 *     `held`: the keys whose rows are held. `wide`: many groups, the last turn only moved jobs. `passed`: jobs to pass
 *     over. `owners`: the jobs for which the held keys keep a slot. `homesAfter`: where the walk over the homes begins.
 *     `maxes`: the greatest max seen of each key.
 * @returns {Promise<TurnView>}
 */
export declare function readTurn(executor: Executor, p: string, { lanes, places, held, want, wide, passed, owners, homesAfter, maxes, }: {
    lanes: readonly string[];
    places: readonly PlaceRequest[];
    held: readonly string[];
    want: number;
    wide: boolean;
    passed?: readonly string[];
    owners?: readonly string[];
    homesAfter?: string;
    maxes?: Record<string, number>;
}): Promise<TurnView>;
/**
 * Writes how the lanes of this process wait for the keys, with their rows held.
 * @param {Executor} executor
 * @param {string} p
 * @param {readonly import('../limit_turns.js').LaneWait[]} waits
 * @returns {Promise<void>}
 */
export declare function writeWaits(executor: Executor, p: string, waits: readonly import('../limit_turns.js').LaneWait[]): Promise<void>;
/**
 * A slot of each key stays free for a job that needs several of them, from now on; or still, as this process could
 * start it. With their rows held, after the start of the jobs: that ends the kept slots that they took.
 * @param {Executor} executor
 * @param {string} p
 * @param {Pick<TurnChoice, 'keeps' | 'seenKeeps'>} choice
 * @returns {Promise<void>}
 */
export declare function keepSlots(executor: Executor, p: string, { keeps, seenKeeps }: Pick<TurnChoice, 'keeps' | 'seenKeeps'>): Promise<void>;
/**
 * Starts the chosen jobs that nobody took and that get all their slots, straight from their places, moves the last
 * group of the held keys, and reads the payloads: one statement. The order of the locks: the jobs (a locked one is
 * skipped), then the slots by key. A started job names its home again: a retry goes back there.
 * @param {Executor} executor
 * @param {string} p
 * @param {{ choice: TurnChoice, lockToken: string, lockedBy: string, leaseMs: number }} params
 * @returns {Promise<{ jobs: import('./store.js').StartableJob[], lost: string[] }>} `lost`: the jobs that did
 *     not get all their slots. They may hold some (`freePartial`).
 */
export declare function startTurn(executor: Executor, p: string, { choice, lockToken, lockedBy, leaseMs }: {
    choice: TurnChoice;
    lockToken: string;
    lockedBy: string;
    leaseMs: number;
}): Promise<{
    jobs: import('./store.js').StartableJob[];
    lost: string[];
}>;
/**
 * @param {Executor} executor
 * @param {string} p
 * @param {readonly string[]} ids
 * @param {string} lockToken
 * @returns {Promise<void>}
 */
export declare function freePartial(executor: Executor, p: string, ids: readonly string[], lockToken: string): Promise<void>;
/**
 * Moves the oldest due jobs of groups to the key that they wait for: to its home (pending), or its line (blocked). The
 * jobs of the group with other keys stay, and are its oldest ones now.
 * @param {Executor} executor
 * @param {string} p
 * @param {TurnChoice['moves']} moves
 * @returns {Promise<number>} The moved jobs.
 */
export declare function moveJobs(executor: Executor, p: string, moves: TurnChoice['moves']): Promise<number>;
/**
 * The next keys with lines of some lanes, and those of them with room: nobody took their jobs (a process that stopped,
 * jobs that the app held for a while), or their slots ended by time. A paused lane has none: nobody may take them.
 * @param {Executor} executor
 * @param {string} p
 * @param {string} after
 * @param {readonly string[]} lanes
 * @returns {Promise<{ room: string[], last: string | null, any: boolean }>} `last`: null after the last key. `any`: a
 *     key has a line of these lanes.
 */
export declare function lookAtLines(executor: Executor, p: string, after: string, lanes: readonly string[]): Promise<{
    room: string[];
    last: string | null;
    any: boolean;
}>;
/**
 * Of keys whose lines got jobs: those with room now. A job of the key may have ended meanwhile, and its process did not
 * see the new ones.
 * @param {Executor} executor
 * @param {string} p
 * @param {readonly { lane: string, key: string }[]} lines
 * @returns {Promise<string[]>}
 */
export declare function openLines(executor: Executor, p: string, lines: readonly {
    lane: string;
    key: string;
}[]): Promise<string[]>;
/**
 * The keys with a line of another lane than these: for the unblock of the lanes with limits only.
 * @param {Executor} executor
 * @param {string} p
 * @param {readonly string[]} keys
 * @param {readonly string[]} lanes
 * @returns {Promise<string[]>}
 */
export declare function keysOfOthers(executor: Executor, p: string, keys: readonly string[], lanes: readonly string[]): Promise<string[]>;
/**
 * Deletes a batch of the rows of keys and lanes that no turn used for a day: a key that comes back gets a new row, and
 * begins with the first group. SKIP LOCKED: a turn holds the rows of its keys.
 * @param {Executor} executor
 * @param {string} p
 * @param {number} limit
 * @returns {Promise<number>} The deleted rows.
 */
export declare function deleteIdleTurns(executor: Executor, p: string, limit: number): Promise<number>;
