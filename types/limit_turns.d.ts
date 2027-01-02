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
export type Keep = {
    id: string | null;
    ms: number;
    leftMs: number;
    seenMs: number;
};
export type KeyRow = {
    lastGroup: string | null;
    usedMs: number;
    keep: Keep | null;
};
export type LaneRow = {
    key: string;
    lane: string;
    since: number | null;
    waitedMs: number | null;
    seenMs: number;
};
export type LaneWait = {
    key: string;
    lane: string;
    keep: boolean;
    sinceMs: number | null;
    seenMs: number;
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
     * Those without room.
     */
    fullHomes: string[];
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
     * The jobs for which a held key keeps a slot: those that still wait,
     * of every lane. `held` and `debts` have all their keys.
     */
    owners: (TurnJob & {
        place: string;
    })[];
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
     * The groups whose oldest jobs go to the key that they
     * wait for, at most `most` of each. `hidden`: only those before a job without this key.
     */
    moves: {
        status: 'pending' | 'blocked';
        lane: string;
        place: string;
        group: string;
        key: string;
        home: boolean;
        most: number;
        hidden?: boolean;
    }[];
    /**
     * Of the groups that start nothing where others do: all their read jobs wait.
     */
    hidden: TurnChoice['moves'];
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
     * Of the held keys: the lanes with jobs left for which it has no slot.
     */
    waiting: Map<string, Set<string>>;
    /**
     * Those that started nothing, though it has one.
     */
    unused: Map<string, Set<string>>;
    /**
     * The lanes with jobs left that could start with more slots of the process.
     */
    hungry: Set<string>;
    /**
     * Until the first group in turn has its quota.
     */
    rateWaitMs: number | null;
    /**
     * The keys that keep a slot from now on, for this job.
     */
    keeps: Map<string, {
        id: string;
        ms: number;
    }>;
    /**
     * The keys that keep a slot for a job of these lanes: until the next look, in ms.
     */
    owned: Map<string, number>;
    /**
     * Of them: those whose sign of life is old.
     */
    seenKeeps: Set<string>;
    /**
     * The keys whose places have room and jobs still, for want of a slot or of a read: the
     * next turn reads them again.
     */
    left: Set<string>;
    /**
     * The keys where a job with several limits started: the kept slot ends there.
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
/** A claim without a sign of life for so long keeps no slot free: its process stopped, or has no free slot */
export declare const LANE_GONE_MS = 800;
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
 * @param {Iterable<KeyRow>} rows
 * @returns {string[]} The jobs for which these keys keep a slot now.
 */
export declare const keptJobs: (rows: Iterable<KeyRow>) => string[];
/**
 * @param {readonly string[]} groups Distinct.
 * @param {string | null} after
 * @returns {string[]} In turn, from the first group after `after`.
 */
export declare function inTurn(groups: readonly string[], after: string | null): string[];
/**
 * The lanes of other processes that wait for a key take turns too: a turn leaves a free slot for each claim that is
 * older. The order is total and decided with the row of the key held: the oldest claim is never held back.
 * @param {TurnView} view
 * @param {readonly string[]} own The lanes of this process.
 * @returns {{ key: string, lane: string, isSilent: boolean }[]} The lanes before the own ones. `isSilent`: one that
 *     stands in the line of the key and says nothing. Its process may not know that the key is never free when it
 *     looks: it is left a slot too. If nobody takes that, it costs a tenth of the time at most. Not at a home: there
 *     are few, so each process looks at them itself.
 */
export declare function lanesBefore({ lanes: rows, others, places }: TurnView, own: readonly string[]): {
    key: string;
    lane: string;
    isSilent: boolean;
}[];
/**
 * What a turn writes about the lanes of a key: that its own ones use the key, once; and, when lanes of other processes
 * use it, the claims. Only a lane whose process has a free slot has one: nobody leaves a slot of the key to one that
 * cannot come.
 * @param {TurnView} view
 * @param {readonly string[]} own
 * @param {{ choice: TurnChoice, before: ReturnType<typeof lanesBefore>, isHere: (lane: string) => boolean,
 *     isMine: (key: string, lane: string) => boolean, lookMs: number }} turn `isHere`: the lane has a free
 *     slot of its process after the turn. `isMine`: this process made the claim. Without a free slot, it takes back no
 *     claim of another one. `lookMs`: between two looks of this process.
 * @returns {LaneWait[]}
 */
export declare function waitsOf({ lanes: rows }: TurnView, own: readonly string[], { choice: { waiting, unused, chosen }, before, isHere, isMine, lookMs }: {
    choice: TurnChoice;
    before: ReturnType<typeof lanesBefore>;
    isHere: (lane: string) => boolean;
    isMine: (key: string, lane: string) => boolean;
    lookMs: number;
}): LaneWait[];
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
 * @param {ReadonlyMap<string, KeyRow>} [params.keyRows] Of the held keys.
 * @param {(place: Place, group: string) => boolean} [params.isDeep] The jobs of the group that others stand behind may
 *     go to their key too.
 * @param {(key: string) => number} [params.since] Since when the place of a key waits for its turn ('': the ready
 *     jobs). The round starts with the longest.
 * @returns {TurnChoice}
 */
export declare function chooseTurn(view: TurnView, { want, freeOf, rows, kept, keyRows, isDeep, since, }: {
    want: number;
    freeOf: (lane: string) => number;
    rows: ReadonlySet<string>;
    kept?: readonly {
        key: string;
    }[];
    keyRows?: ReadonlyMap<string, KeyRow>;
    isDeep?: (place: Place, group: string) => boolean;
    since?: (key: string) => number;
}): TurnChoice;
