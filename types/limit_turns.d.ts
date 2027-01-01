export type PlaceRequest = {
    status: 'pending' | 'blocked';
    lane: string;
    key: string;
    after: string | null;
};
export type TurnJob = {
    id: string;
    lane: string;
    group: string;
    runAtMs: number;
    behind: string[];
    limits: import('./concurrency_keys.js').GlobalLimit[];
    rateLimits: import('./rate_keys.js').GlobalRateLimit[];
};
export type Place = PlaceRequest & {
    exists: boolean;
    room: number;
    cut: boolean;
    depth: number;
    jobs: TurnJob[];
};
export type KeyRow = {
    lastGroup: string | null;
    keptMs: number | null;
};
export type LaneRow = {
    key: string;
    lane: string;
    since: number | null;
    seenMs: number;
};
export type LaneWait = {
    key: string;
    lane: string;
    wait: 'none' | 'keep' | 'back';
};
export type TurnView = {
    places: Place[];
    /**
     * The held slots of the keys.
     */
    held: Map<string, Set<number>>;
    /**
     * Of the rate keys of the held rows and of the jobs, in µs. None: no debt.
     */
    debts: Map<string, number>;
    /**
     * The keys of the jobs with a line of these lanes.
     */
    lines: Set<string>;
    /**
     * The other homes of these lanes with room.
     */
    openHomes: string[];
    /**
     * There are homes without room.
     */
    fullHomes: boolean;
    /**
     * There are more homes after this one that were not read.
     */
    lastHome?: string | null;
    /**
     * Until a rate key without quota has some.
     */
    waitMs: number | null;
    /**
     * The lanes of other processes with a line of a key that was read.
     */
    others: {
        key: string;
        lane: string;
    }[];
    /**
     * The lanes that take turns on the held keys.
     */
    lanes: LaneRow[];
    /**
     * There are blocked jobs, of any lane.
     */
    blocked: boolean;
    /**
     * Until the next future job of the lanes.
     */
    nextDelayMs: number | null;
};
export type TurnChoice = {
    chosen: TurnJob[];
    /**
     * Their slots, in the order of (key, slot).
     */
    holds: {
        key: string;
        slot: number;
        id: string;
    }[];
    /**
     * Of the chosen jobs with a home: its key.
     */
    homes: Map<string, string>;
    /**
     * Of the held keys that the chosen jobs carry: the last group.
     */
    lastGroups: Map<string, string>;
    /**
     * The last group that started from the ready jobs.
     */
    lastReady: string | null;
    /**
     * The groups whose oldest jobs go to the key that they wait for, at most
     * `most` of each.
     */
    moves: {
        status: 'pending' | 'blocked';
        lane: string;
        place: string;
        group: string;
        key: string;
        home: boolean;
        most: number;
    }[];
    /**
     * The keys whose rows are missing for a job that could start.
     */
    rows: Set<string>;
    /**
     * The places of these jobs.
     */
    reads: Set<string>;
    /**
     * The keys whose places have room and jobs, though none could start or has to move.
     */
    idle: Set<string>;
    /**
     * Of the held keys: the lanes with jobs left that could start with a slot
     * of it: not those that wait for another key.
     */
    waiting: Map<string, Set<string>>;
    /**
     * The lanes that started nothing at a held key with
     * a slot for them. `others`: the other keys of their jobs.
     */
    stuck: {
        key: string;
        lane: string;
        others: string[];
    }[];
    /**
     * The lanes with jobs left that could start with more slots of the process.
     */
    hungry: Set<string>;
    /**
     * Until the first group in turn has its quota.
     */
    rateWaitMs: number | null;
    /**
     * The keys that keep a slot from now on, for a job with two homes.
     */
    keeps: Set<string>;
    /**
     * Until a kept slot is free for all.
     */
    keptForMs: number | null;
    /**
     * The keys whose places have room and jobs still, for want of a slot or of a read: the
     * next turn reads them again.
     */
    left: Set<string>;
    /**
     * The keys whose kept slot a job with two homes took.
     */
    usedKeeps: Set<string>;
    /**
     * The keys of the places that started a job; '' for the ready jobs.
     */
    served: Set<string>;
    /**
     * A place with room has jobs that were not read.
     */
    more: boolean;
};
/** A slot of a key stays free for so long for a job that needs a slot of another home too */
export declare const KEEP_MS = 100;
/** A lane that was not seen for so long does not use the key any more. One that does says so more often */
export declare const LANE_USED_MS = 3600000;
/**
 * @param {Partial<import('./types.js').LaneDefinition>} [lane]
 * @returns {boolean} It has fair groups and global limits: its jobs start in turns, not by the claims of other lanes.
 */
export declare const takesTurns: (lane?: Partial<import('./types.js').LaneDefinition>) => boolean;
/**
 * @param {string} key
 * @returns {boolean} The limit has no value: many groups share it, and its jobs are at home there from their enqueue.
 */
export declare const isHome: (key: string) => boolean;
/**
 * @param {{ limits: readonly { key: string }[], rateLimits: readonly { key: string }[] }} job
 * @returns {string | null} The key where the job is at home.
 */
export declare const homeOf: ({ limits, rateLimits }: {
    limits: readonly {
        key: string;
    }[];
    rateLimits: readonly {
        key: string;
    }[];
}) => string | null;
/**
 * @param {readonly string[]} groups Distinct.
 * @param {string | null} after
 * @returns {string[]} In turn, from the first group after `after`.
 */
export declare function inTurn(groups: readonly string[], after: string | null): string[];
/**
 * The lanes of other processes that wait for a key take turns too: a turn leaves a free slot for each that waits
 * longer. The order is total and decided with the row of the key held: the lane that waits longest is never held back.
 * @param {readonly LaneRow[]} rows
 * @param {readonly string[]} own The lanes of this process.
 * @returns {{ key: string, lane: string }[]} The lanes before the own ones.
 */
export declare function lanesBefore(rows: readonly LaneRow[], own: readonly string[]): {
    key: string;
    lane: string;
}[];
/**
 * What a turn writes about its lanes: that they use the key, once; and, when lanes of other processes use it, how they
 * wait.
 * @param {readonly LaneRow[]} rows
 * @param {readonly string[]} own
 * @param {TurnChoice} choice
 * @param {(lane: string) => boolean} canStart The lane has a free slot of its process after the turn. Without one, it
 *     could not take a slot of the key: nobody has to leave it one.
 * @returns {LaneWait[]}
 */
export declare function waitsOf(rows: readonly LaneRow[], own: readonly string[], { waiting, chosen }: TurnChoice, canStart: (lane: string) => boolean): LaneWait[];
export type Queue = {
    key: string;
    places: Place[];
    groups: string[];
    jobsOf: Map<string, TurnJob[]>;
    at: number;
    started: number;
    waiting: Map<string, {
        job: TurnJob;
        key: string;
    }>;
    more: Set<string>;
    skipped: boolean;
};
/**
 * @param {TurnView} view
 * @param {object} params
 * @param {number} params.want The most jobs to start.
 * @param {(lane: string) => number} params.freeOf The jobs of the lane that may start.
 * @param {ReadonlySet<string>} params.rows The keys whose rows are held.
 * @param {readonly { key: string }[]} [params.kept] A slot of the key to leave free, each.
 * @param {ReadonlyMap<string, number | null>} [params.keptMs] Of the held keys (`KeyRow`).
 * @param {(lane: string, key: string) => boolean} [params.isStuck] The jobs of the lane at the key wait for other keys,
 *     as an earlier turn read: while the key is full, they are not read.
 * @param {(key: string) => number} [params.since] Since when the place of a key waits for its turn ('': the ready
 *     jobs). The round starts with the longest.
 * @returns {TurnChoice}
 */
export declare function chooseTurn(view: TurnView, { want, freeOf, rows, kept, keptMs, isStuck, since, }: {
    want: number;
    freeOf: (lane: string) => number;
    rows: ReadonlySet<string>;
    kept?: readonly {
        key: string;
    }[];
    keptMs?: ReadonlyMap<string, number | null>;
    isStuck?: (lane: string, key: string) => boolean;
    since?: (key: string) => number;
}): TurnChoice;
