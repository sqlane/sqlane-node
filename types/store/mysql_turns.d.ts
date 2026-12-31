export type Executor = import('../types.js').Executor;
export type TurnView = import('../limit_turns.js').TurnView;
export type TurnChoice = import('../limit_turns.js').TurnChoice;
export type TurnJob = import('../limit_turns.js').TurnJob;
export type Place = import('../limit_turns.js').Place;
export type PlaceRequest = import('../limit_turns.js').PlaceRequest;
export type StartableJob = import('./store.js').StartableJob;
export declare const JOB_COLUMNS: string;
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
     * Of a place (`placeName`).
     */
    groups: Map<string, KnownGroups>;
    /**
     * The places of keys with more groups than a turn reads: the next scout learns them.
     */
    toLearn: Set<string>;
    /**
     * Of the keys with several lanes: them.
     */
    lanes: Map<string, Set<string>>;
    /**
     * The greatest max of keys whose jobs have several (store.js).
     */
    maxes: ReadonlyMap<string, number>;
};
export type KnownGroups = {
    names: string[] | null;
    at: number;
};
/**
 * Of the keys that a process saw. All of it only saves reads: a wrong value costs a turn, never a job.
 * @typedef {object} TurnMemory
 * @property {Set<string>} homes The keys without a value with jobs lately.
 * @property {Set<string>} steps Where the walk over the keys goes on: after each home, and after all `name:value`.
 * @property {Map<string, import('../concurrency_keys.js').GlobalLimit | import('../rate_keys.js').GlobalRateLimit>}
 *     limits The limit of a key, by its last job.
 * @property {Map<string, KnownGroups>} groups Of a place (`placeName`).
 * @property {Set<string>} toLearn The places of keys with more groups than a turn reads: the next scout learns them.
 * @property {Map<string, Set<string>>} lanes Of the keys with several lanes: them.
 * @property {ReadonlyMap<string, number>} maxes The greatest max of keys whose jobs have several (store.js).
 */
/**
 * @typedef {{ names: string[] | null, at: number }} KnownGroups `names`: all groups of the place, sorted; the reads
 *     keep them right. Null: more than MAX_KNOWN_GROUPS. `at`: when that was seen.
 */
/**
 * @param {ReadonlyMap<string, number>} [maxes]
 * @returns {TurnMemory}
 */
export declare const createTurnMemory: (maxes?: ReadonlyMap<string, number>) => TurnMemory;
export type TurnContext = {
    memory: TurnMemory;
    sql: TurnSql;
    passed?: readonly string[];
};
/**
 * @typedef {{ memory: TurnMemory, sql: TurnSql, passed?: readonly string[] }} TurnContext `passed`: jobs to read past.
 */
/**
 * @param {string} idle The variable that ends a silent session.
 * @param {string} isolation The variable of the isolation level.
 * @returns {{ on: string, off: string, isolation: string }} `on`: bounds the waits of the session, and remembers them.
 *     `isolation`: for `on`, READ COMMITTED for the next transaction only. `off`: gives the values back.
 */
export declare const limitsOfTime: (idle: string, isolation: string) => {
    on: string;
    off: string;
    isolation: string;
};
export type GroupJobs = {
    n: number;
    /**
     * A SELECT of the groups as `grp`.
     */
    groups: string;
    groupsParams: readonly unknown[];
    /**
     * `<p>jobs`
     */
    table: string;
    index: string;
    /**
     * The condition of the place and of its due jobs.
     */
    place: (alias: string) => string;
    placeParams: readonly unknown[];
    /**
     * The most jobs of a group.
     */
    depth: number;
};
export type TurnSql = {
    limits: {
        on: string;
        off: string;
        isolation: string;
    };
    /**
     * The oldest jobs of each group: `n`,
     * `grp`, and JOB_COLUMNS.
     */
    jobsOfGroups: (place: GroupJobs) => {
        sql: string;
        params: unknown[];
    };
    /**
     * After the VALUES of an upsert.
     */
    newRow: string;
    /**
     * In its ON DUPLICATE KEY UPDATE.
     */
    newValue: (column: string) => string;
};
/**
 * What a place asks of its groups. The conditions name no table; `alias` puts one before each column.
 * @typedef {object} GroupJobs
 * @property {number} n
 * @property {string} groups A SELECT of the groups as `grp`.
 * @property {readonly unknown[]} groupsParams
 * @property {string} table `<p>jobs`
 * @property {string} index
 * @property {(alias: string) => string} place The condition of the place and of its due jobs.
 * @property {readonly unknown[]} placeParams
 * @property {number} depth The most jobs of a group.
 */
/**
 * The statements that MySQL and MariaDB write differently (mariadb_turns.js).
 * @typedef {object} TurnSql
 * @property {{ on: string, off: string, isolation: string }} limits
 * @property {(place: GroupJobs) => { sql: string, params: unknown[] }} jobsOfGroups The oldest jobs of each group: `n`,
 *     `grp`, and JOB_COLUMNS.
 * @property {string} newRow After the VALUES of an upsert.
 * @property {(column: string) => string} newValue In its ON DUPLICATE KEY UPDATE.
 */
/** @type {TurnSql} */
export declare const MYSQL: TurnSql;
/**
 * A transaction that holds the rows of keys: a process that stops in it loses them after `ROW_HOLD_S`. The limits are
 * session variables: they get their values back after the commit, on the same connection. A connection that cannot
 * take them back is broken, and its pool drops it. The isolation is that of the next transaction only.
 * @template T, R
 * @param {import('../types.js').Adapter<any>} adapter
 * @param {(executor: Executor) => Promise<T>} func
 * @param {(result: T) => Promise<R>} then At once after the commit, beside the end of the limits: on another
 *     connection, or on this one once it is free.
 * @param {TurnSql} [sql]
 * @returns {Promise<R>}
 */
export declare function holdingRows<T, R>(adapter: import('../types.js').Adapter<any>, func: (executor: Executor) => Promise<T>, then: (result: T) => Promise<R>, { limits }?: TurnSql): Promise<R>;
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
export type Part = {
    sql: string;
    params: unknown[];
};
/**
 * @param {Executor} executor
 * @param {string} p
 * @param {readonly string[]} keys
 * @param {TurnMemory} memory
 * @returns {Promise<{ key: string, lane: string }[]>} The lanes of the lines of the keys.
 */
export declare function readLanes(executor: Executor, p: string, keys: readonly string[], memory: TurnMemory): Promise<{
    key: string;
    lane: string;
}[]>;
export type PlaceRead = {
    request: PlaceRequest;
    groups: string[];
    jobs: TurnJob[];
    need: number;
    depth: number;
    isShort: boolean;
};
/**
 * Where the reads of a place start: after the pointer, then after each known group in turn. The groups that came
 * meanwhile show up between them.
 * @param {readonly string[]} names All its known groups, sorted.
 * @param {string} after
 * @param {number} need The most groups.
 * @returns {{ starts: string[], isAll: boolean }}
 */
export declare function startsOf(names: readonly string[], after: string, need: number): {
    starts: string[];
    isAll: boolean;
};
/**
 * Corrects the known groups by what a read found after each start.
 * @param {string[]} names Changed.
 * @param {ReadonlyMap<string, string | null>} nextOf The next group after each start. Null: none.
 * @returns {boolean} A group is new: others may come right after it.
 */
export declare function correctGroups(names: string[], nextOf: ReadonlyMap<string, string | null>): boolean;
/**
 * @param {Executor} executor
 * @param {string} p
 * @param {readonly { request: PlaceRequest, need: number, room: number }[]} wanted `need`: groups. `room`: jobs. Of the
 *     key, for all its lanes together.
 * @param {TurnContext} context
 * @returns {Promise<Map<PlaceRequest, PlaceRead>>}
 */
export declare function readPlaces(executor: Executor, p: string, wanted: readonly {
    request: PlaceRequest;
    need: number;
    room: number;
}[], { memory, passed, sql: dialectSql }: TurnContext): Promise<Map<PlaceRequest, PlaceRead>>;
/**
 * The ready jobs of the lanes. Before the rows are held: a ready job that needs one goes to its home first.
 * @param {Executor} executor
 * @param {string} p
 * @param {{ lanes: readonly string[], after: string, want: number, wide: boolean, context: TurnContext }} params
 * @returns {Promise<Map<string, PlaceRead>>} By lane.
 */
export declare function readReady(executor: Executor, p: string, { lanes, after, want, wide, context }: {
    lanes: readonly string[];
    after: string;
    want: number;
    wide: boolean;
    context: TurnContext;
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
 * Holds the rows of the keys, in their order, then those of the rate keys, which the claims of other lanes hold too.
 * And reads them with the slots and the waiting lanes of the keys. One statement: the derived table takes all the locks
 * before the subqueries open the read view. So they see what committed during its waits, and no lock meets a row that
 * is newer than an open view (an error 1020 on MariaDB). A SELECT for each key: of a list of them, MySQL reads all rows
 * of a small table, and waits for those of other keys. Both databases read a row by its key as a constant, in the
 * order of the statement.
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
 * @param {{ lanes: readonly string[], homes: Iterable<string> }} [turns] Only the lines of these lanes, if they are
 *     not paused: a turn starts no other. Without the homes: each turn looks at them, and their lines can be long.
 *     None: all lines, for a process without turns.
 * @returns {Promise<{ room: string[], last: string | null, any: boolean }>}
 */
export declare function lookAtLines(executor: Executor, p: string, after: string, turns?: {
    lanes: readonly string[];
    homes: Iterable<string>;
}): Promise<{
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
 * The first blocked lane that takes no turns comes right after a lane with turns, or is the first one of all.
 * @param {Executor} executor
 * @param {string} p
 * @param {readonly string[]} turnLanes
 * @returns {Promise<boolean>} A lane without turns has blocked jobs: the sweep has to look at their keys.
 */
export declare function hasBlockedBeside(executor: Executor, p: string, turnLanes: readonly string[]): Promise<boolean>;
/**
 * The unblock of the lanes with limits only, in a process with turns: the lines of the turns stay. The jobs without a
 * group of other lanes, each lane by its own range of the index, however long the lines of the turns are.
 * @param {Executor} executor
 * @param {string} p
 * @param {readonly string[]} keys
 * @param {{ turnLanes: readonly string[], memory: TurnMemory,
 *     inTransaction: (func: (executor: Executor) => Promise<string[]>) => Promise<string[]> }} options
 * @returns {Promise<string[]>} The lanes of the jobs that it made pending.
 */
export declare function unblockBeside(executor: Executor, p: string, keys: readonly string[], { turnLanes, memory, inTransaction }: {
    turnLanes: readonly string[];
    memory: TurnMemory;
    inTransaction: (func: (executor: Executor) => Promise<string[]>) => Promise<string[]>;
}): Promise<string[]>;
/**
 * Deletes a batch of the rows of keys and lanes that no turn used for a day: a key that comes back gets a new row, and
 * begins with the first group. Read without locks, then locked by the primary key: a scan with locks would stop the
 * turns of the keys in use.
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {number} limit
 * @returns {Promise<number>} The deleted rows.
 */
export declare function deleteIdleTurns(executor: Executor, p: string, limit: number): Promise<number>;
/**
 * A turn (store.js, `takeTurn`).
 * @param {import('../types.js').Adapter<any>} adapter
 * @param {string} p
 * @param {import('./store.js').TakeTurnParams} params
 * @param {{ memory: TurnMemory, sql?: TurnSql,
 *     release: (ids: readonly string[], lockToken: string) => Promise<void> }} context `sql`: of MySQL by default.
 *     `release` puts started jobs back whose payloads could not be read.
 * @returns {Promise<import('./store.js').TurnTaken>}
 */
export declare function takeTurn(adapter: import('../types.js').Adapter<any>, p: string, params: import('./store.js').TakeTurnParams, { memory, release, sql }: {
    memory: TurnMemory;
    sql?: TurnSql;
    release: (ids: readonly string[], lockToken: string) => Promise<void>;
}): Promise<import('./store.js').TurnTaken>;
