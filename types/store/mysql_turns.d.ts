export type Executor = import('../types.js').Executor;
export type TurnView = import('../limit_turns.js').TurnView;
export type TurnChoice = import('../limit_turns.js').TurnChoice;
export type TurnJob = import('../limit_turns.js').TurnJob;
export type Place = import('../limit_turns.js').Place;
export type PlaceRequest = import('../limit_turns.js').PlaceRequest;
export type StartableJob = import('./store.js').StartableJob;
export type TurnMemory = {
    /**
     * The keys without a value with jobs lately.
     */
    homes: Set<string>;
    /**
     * Where the walk over the keys goes on: after each home, and after all `name:value`.
     */
    steps: Set<string>;
    /**
     * The limit of a key, by its last job.
     */
    limits: Map<string, import('../concurrency_keys.js').GlobalLimit | import('../rate_keys.js').GlobalRateLimit>;
    /**
     * The groups of a place, at its last read that saw them all.
     */
    groups: Map<string, number>;
};
/**
 * Of the keys that a process saw. All of it only saves reads: a wrong value costs a turn, never a job.
 * @typedef {object} TurnMemory
 * @property {Set<string>} homes The keys without a value with jobs lately.
 * @property {Set<string>} steps Where the walk over the keys goes on: after each home, and after all `name:value`.
 * @property {Map<string, import('../concurrency_keys.js').GlobalLimit | import('../rate_keys.js').GlobalRateLimit>}
 *     limits The limit of a key, by its last job.
 * @property {Map<string, number>} groups The groups of a place, at its last read that saw them all.
 */
/** @returns {TurnMemory} */
export declare const createTurnMemory: () => TurnMemory;
/**
 * A transaction that holds the rows of keys: a process that stops in it loses them after `ROW_HOLD_S`. The limits are
 * session variables: they get their values back after the commit, on the same connection. A connection that cannot
 * take them back is broken, and its pool drops it. The isolation is that of the next transaction only.
 * @template T, R
 * @param {import('../types.js').Adapter<any>} adapter
 * @param {(executor: Executor) => Promise<T>} func
 * @param {(result: T) => Promise<R>} then At once after the commit, beside the end of the limits: on another
 *     connection, or on this one once it is free.
 * @returns {Promise<R>}
 */
export declare function holdingRows<T, R>(adapter: import('../types.js').Adapter<any>, func: (executor: Executor) => Promise<T>, then: (result: T) => Promise<R>): Promise<R>;
export type Scout = {
    /**
     * Of the lanes.
     */
    paused: Set<string>;
    /**
     * There are blocked jobs, of any lane.
     */
    blocked: boolean;
    /**
     * The lanes with jobs in the place of a key: of the asked keys, the homes.
     */
    lanesOf: Map<string, Set<string>>;
    /**
     * The held slots of the homes, counted.
     */
    held: Map<string, number>;
    /**
     * Of the rate keys among the homes.
     */
    debts: Map<string, number>;
    /**
     * The asked keys that have a row.
     */
    rows: Set<string>;
    /**
     * Until the next future job of the lanes.
     */
    nextDelayMs: number | null;
    /**
     * Homes that no turn here had seen: their lanes and slots were not read.
     */
    newHomes: ReadonlySet<string>;
    /**
     * The time of the database.
     */
    nowMs: () => number;
};
/**
 * @typedef {object} Scout What a turn reads before it holds the rows.
 * @property {Set<string>} paused Of the lanes.
 * @property {boolean} blocked There are blocked jobs, of any lane.
 * @property {Map<string, Set<string>>} lanesOf The lanes with jobs in the place of a key: of the asked keys, the homes.
 * @property {Map<string, number>} held The held slots of the homes, counted.
 * @property {Map<string, number>} debts Of the rate keys among the homes.
 * @property {Set<string>} rows The asked keys that have a row.
 * @property {number | null} nextDelayMs Until the next future job of the lanes.
 * @property {ReadonlySet<string>} newHomes Homes that no turn here had seen: their lanes and slots were not read.
 * @property {() => number} nowMs The time of the database.
 */
/**
 * @param {Executor} executor
 * @param {string} p
 * @param {{ lanes: readonly string[], keys: readonly string[], memory: TurnMemory }} params
 * @returns {Promise<Scout>}
 */
export declare function scoutTurn(executor: Executor, p: string, { lanes, keys, memory }: {
    lanes: readonly string[];
    keys: readonly string[];
    memory: TurnMemory;
}): Promise<Scout>;
export type PlaceRead = {
    request: PlaceRequest;
    groups: string[];
    jobs: TurnJob[];
    need: number;
    depth: number;
    isShort: boolean;
};
/**
 * Several lanes wait at the same key, each read as far as its part: the turn goes no further than the shortest read. A
 * group behind its end may have older jobs there, or its turn before the others.
 * @param {Map<PlaceRequest, PlaceRead>} reads
 */
export declare function endTogether(reads: Map<PlaceRequest, PlaceRead>): void;
/**
 * The ready jobs of the lanes. Before the rows are held: a ready job that needs one goes to its home first.
 * @param {Executor} executor
 * @param {string} p
 * @param {{ lanes: readonly string[], after: string, want: number, wide: boolean, memory: TurnMemory }} params
 * @returns {Promise<Map<string, PlaceRead>>} By lane.
 */
export declare function readReady(executor: Executor, p: string, { lanes, after, want, wide, memory }: {
    lanes: readonly string[];
    after: string;
    want: number;
    wide: boolean;
    memory: TurnMemory;
}): Promise<Map<string, PlaceRead>>;
export type HeldKey = {
    row: import('../limit_turns.js').KeyRow;
    slots: Map<number, boolean>;
    lanes: import('../limit_turns.js').LaneRow[];
};
/**
 * @typedef {{ row: import('../limit_turns.js').KeyRow, slots: Map<number, boolean>,
 *     lanes: import('../limit_turns.js').LaneRow[] }} HeldKey `slots`: of the key; false: its linger ended.
 */
/**
 * Holds the rows of the keys, in their order, and reads them with the slots and the waiting lanes of the keys. One
 * statement: the derived table takes all the locks before the subqueries open the read view. Its LIMIT keeps it one.
 * And the rows of the rate keys, which the claims of other lanes hold too: a locking read sees their last version.
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {readonly string[]} keys Sorted.
 * @param {readonly string[]} rateKeys Sorted.
 * @returns {Promise<{ rows: Map<string, HeldKey>, debts: Map<string, number>, nowMs: number | null }>} `debts`: of the
 *     rate keys that have a row. `nowMs`: the time of this read, after its waits. It is the start of the jobs: an
 *     earlier one would put more starts into a window than the quota.
 */
export declare function lockTurns(executor: Executor, p: string, keys: readonly string[], rateKeys: readonly string[]): Promise<{
    rows: Map<string, HeldKey>;
    debts: Map<string, number>;
    nowMs: number | null;
}>;
/**
 * Creates the missing rows of the keys. On its own, with no row held.
 * @param {Executor} executor
 * @param {string} p
 * @param {readonly string[]} keys Sorted.
 * @returns {Promise<void>}
 */
export declare function createTurns(executor: Executor, p: string, keys: readonly string[]): Promise<void>;
/**
 * Moves the oldest jobs of groups to the key that they wait for. The jobs of the group with other keys stay, and are
 * its oldest ones now.
 * @param {import('../types.js').Adapter<any>} adapter
 * @param {string} p
 * @param {TurnChoice['moves']} moves
 * @returns {Promise<number>} The moved jobs.
 */
export declare function moveJobs(adapter: import('../types.js').Adapter<any>, p: string, moves: TurnChoice['moves']): Promise<number>;
/**
 * The next keys with lines, and those of them with room (postgres_turns.js).
 * @param {Executor} executor
 * @param {string} p
 * @param {string} after
 * @param {readonly string[]} [lanes] Only the lines of these lanes, if they are not paused: a turn starts no other.
 *     None: of all lanes, for a process without turns.
 * @returns {Promise<{ room: string[], last: string | null, any: boolean }>}
 */
export declare function lookAtLines(executor: Executor, p: string, after: string, lanes?: readonly string[]): Promise<{
    room: string[];
    last: string | null;
    any: boolean;
}>;
/**
 * Of keys whose lines got jobs: those with room now.
 * @param {Executor} executor
 * @param {string} p
 * @param {readonly { key: string }[]} lines
 * @returns {Promise<string[]>}
 */
export declare function openLines(executor: Executor, p: string, lines: readonly {
    key: string;
}[]): Promise<string[]>;
/**
 * The keys that a lane without turns waits for: only these are for the unblocks. A job at its home is `blocked`: an
 * unblock would make it ready, and the next turn would bring it home again.
 * @param {Executor} executor
 * @param {string} p
 * @param {readonly string[]} keys
 * @param {readonly string[]} turnLanes
 * @returns {Promise<string[]>}
 */
export declare function keysBeside(executor: Executor, p: string, keys: readonly string[], turnLanes: readonly string[]): Promise<string[]>;
/**
 * The unblock of the lanes with limits only, in a process with turns: the lines of the turns stay. The jobs without a
 * group of other lanes, each lane by its own range of the index, however long the lines of the turns are.
 * @param {Executor} executor
 * @param {string} p
 * @param {readonly string[]} keys
 * @param {{ turnLanes: readonly string[],
 *     inTransaction: (func: (executor: Executor) => Promise<string[]>) => Promise<string[]> }} options
 * @returns {Promise<string[]>} The lanes of the jobs that it made pending.
 */
export declare function unblockBeside(executor: Executor, p: string, keys: readonly string[], { turnLanes, inTransaction }: {
    turnLanes: readonly string[];
    inTransaction: (func: (executor: Executor) => Promise<string[]>) => Promise<string[]>;
}): Promise<string[]>;
/**
 * A turn (store.js, `takeTurn`).
 * @param {import('../types.js').Adapter<any>} adapter
 * @param {string} p
 * @param {import('./store.js').TakeTurnParams} params
 * @param {{ memory: TurnMemory, release: (ids: readonly string[], lockToken: string) => Promise<void> }} context
 *     `release` puts started jobs back whose payloads could not be read.
 * @returns {Promise<import('./store.js').TurnTaken>}
 */
export declare function takeTurn(adapter: import('../types.js').Adapter<any>, p: string, params: import('./store.js').TakeTurnParams, { memory, release }: {
    memory: TurnMemory;
    release: (ids: readonly string[], lockToken: string) => Promise<void>;
}): Promise<import('./store.js').TurnTaken>;
