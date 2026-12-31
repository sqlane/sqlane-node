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
     * Of the held rate keys, in µs.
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
     * Of the held keys: the lanes with jobs that wait for it still.
     */
    waiting: Map<string, Set<string>>;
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
     * A place with room has jobs that were not read.
     */
    more: boolean;
};
/**
 * A place to read. `ready`: pending, key ''. The home of a key: pending. The line of a key: blocked.
 * @typedef {{ status: 'pending' | 'blocked', lane: string, key: string, after: string | null }} PlaceRequest
 * @typedef {{ id: string, lane: string, group: string, runAtMs: number,
 *     behind: string[],
 *     limits: import('./concurrency_keys.js').GlobalLimit[],
 *     rateLimits: import('./rate_keys.js').GlobalRateLimit[] }} TurnJob `group`: chr(127) for none, after the others.
 *     `behind`: the
 *     keys for which an older job of the group waits in another place.
 * @typedef {PlaceRequest & { exists: boolean, room: number, cut: boolean, depth: number,
 *     jobs: TurnJob[] }} Place `exists`: it has jobs. `cut`: it has more groups than the read ones. `depth`: the most
 *     jobs read of a group.
 * @typedef {{ lastGroup: string | null, keptMs: number | null }} KeyRow The held row of a key. `keptMs`: a slot stays
 *     free for a job with two homes, for so long still. Negative: since when no more.
 * @typedef {{ key: string, lane: string, since: number | null, seenMs: number }} LaneRow `since`: the lane waits
 *     for the key since then. `seenMs`: ago, its last sign of life.
 * @typedef {{ key: string, lane: string, wait: 'none' | 'keep' | 'back' }} LaneWait `keep`: it waits on, in its place.
 *     `back`: it took a slot and waits for more, behind the other lanes.
 */
/**
 * @typedef {object} TurnView What a turn read.
 * @property {Place[]} places
 * @property {Map<string, Set<number>>} held The held slots of the keys.
 * @property {Map<string, number>} debts Of the held rate keys, in µs.
 * @property {Set<string>} lines The keys of the jobs with a line of these lanes.
 * @property {string[]} openHomes The other homes of these lanes with room.
 * @property {boolean} fullHomes There are homes without room.
 * @property {string | null} [lastHome] There are more homes after this one that were not read.
 * @property {number | null} waitMs Until a rate key without quota has some.
 * @property {{ key: string, lane: string }[]} others The lanes of other processes with a line of a key that was read.
 * @property {LaneRow[]} lanes The lanes that take turns on the held keys.
 * @property {boolean} blocked There are blocked jobs, of any lane.
 * @property {number | null} nextDelayMs Until the next future job of the lanes.
 */
/**
 * @typedef {object} TurnChoice
 * @property {TurnJob[]} chosen
 * @property {{ key: string, slot: number, id: string }[]} holds Their slots, in the order of (key, slot).
 * @property {Map<string, string>} homes Of the chosen jobs with a home: its key.
 * @property {Map<string, string>} lastGroups Of the held keys that the chosen jobs carry: the last group.
 * @property {string | null} lastReady The last group that started from the ready jobs.
 * @property {{ status: 'pending' | 'blocked', lane: string, place: string, group: string, key: string,
 *     home: boolean, most: number }[]} moves The groups whose oldest jobs go to the key that they wait for, at most
 *     `most` of each.
 * @property {Set<string>} rows The keys whose rows are missing for a job that could start.
 * @property {Set<string>} reads The places of these jobs.
 * @property {Set<string>} idle The keys whose places have room and jobs, though none could start or has to move.
 * @property {Map<string, Set<string>>} waiting Of the held keys: the lanes with jobs that wait for it still.
 * @property {number | null} rateWaitMs Until the first group in turn has its quota.
 * @property {Set<string>} keeps The keys that keep a slot from now on, for a job with two homes.
 * @property {number | null} keptForMs Until a kept slot is free for all.
 * @property {Set<string>} left The keys whose places have room and jobs still, for want of a slot or of a read: the
 *     next turn reads them again.
 * @property {Set<string>} usedKeeps The keys whose kept slot a job with two homes took.
 * @property {boolean} more A place with room has jobs that were not read.
 */
/** A slot of a key stays free for so long for a job that needs a slot of another home too */
export declare const KEEP_MS = 100;
/**
 * Also after a job took it: once per 1.1 s at most, as agreed. False: only after nobody took it. Then such jobs start
 * more often (47 instead of 7 per second), and a stream of them keeps a slot of the key nearly always.
 */
export declare const KEEP_PAUSES_AFTER_USE = true;
/** A lane that was not seen for so long does not use the key any more. One that does says so more often */
export declare const LANE_USED_MS = 3600000;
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
 * longer.
 * The order is total and decided with the row of the key held: the lane that waits longest is never held back.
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
 * @returns {LaneWait[]}
 */
export declare function waitsOf(rows: readonly LaneRow[], own: readonly string[], { waiting, chosen }: TurnChoice): LaneWait[];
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
    more: boolean;
    pending: boolean;
};
/**
 * @param {TurnView} view
 * @param {object} params
 * @param {number} params.want The most jobs to start.
 * @param {(lane: string) => number} params.freeOf The jobs of the lane that may start.
 * @param {ReadonlySet<string>} params.rows The keys whose rows are held.
 * @param {readonly { key: string }[]} [params.kept] A slot of the key to leave free, each.
 * @param {ReadonlyMap<string, number | null>} [params.keptMs] Of the held keys (`KeyRow`).
 * @param {number} [params.first] The place where the round starts.
 * @returns {TurnChoice}
 */
export declare function chooseTurn(view: TurnView, { want, freeOf, rows, kept, keptMs, first }: {
    want: number;
    freeOf: (lane: string) => number;
    rows: ReadonlySet<string>;
    kept?: readonly {
        key: string;
    }[];
    keptMs?: ReadonlyMap<string, number | null>;
    first?: number;
}): TurnChoice;
