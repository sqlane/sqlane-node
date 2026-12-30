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
 *     wide: boolean }} params `wide`: many groups, the last turn only moved jobs.
 *     `held`: the keys whose rows are held.
 * @returns {Promise<TurnView>}
 */
export declare function readTurn(executor: Executor, p: string, { lanes, places, held, want, wide }: {
    lanes: readonly string[];
    places: readonly PlaceRequest[];
    held: readonly string[];
    want: number;
    wide: boolean;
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
 * A slot of each key stays free for a job that needs two of them, for a moment. With their rows held.
 * @param {Executor} executor
 * @param {string} p
 * @param {readonly string[]} keys
 * @returns {Promise<void>}
 */
export declare function keepSlots(executor: Executor, p: string, keys: readonly string[]): Promise<void>;
/**
 * Starts the chosen jobs that nobody took and that get all their slots, straight from their places, moves the last
 * group
 * of the held keys, and reads the payloads: one statement. The order of the locks: the jobs (a locked one is skipped),
 * then the slots by key. A started job names its home again: a retry goes back there.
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
 * Moves the oldest due jobs of groups to the key that they wait for: to its home (pending), or its line (blocked). The
 * jobs of the group with other keys stay, and are its oldest ones now.
 * @param {Executor} executor
 * @param {string} p
 * @param {TurnChoice['moves']} moves
 * @returns {Promise<number>} The moved jobs.
 */
export declare function moveJobs(executor: Executor, p: string, moves: TurnChoice['moves']): Promise<number>;
/**
 * The next keys with lines, and those of them with room: nobody took their jobs (a process that stopped, jobs that the
 * app held for a while), or their slots ended by time.
 * @param {Executor} executor
 * @param {string} p
 * @param {string} after
 * @returns {Promise<{ room: string[], last: string | null, any: boolean }>} `last`: null after the last key. `any`: a
 *     key has a line.
 */
export declare function lookAtLines(executor: Executor, p: string, after: string): Promise<{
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
