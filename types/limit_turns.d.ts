export type TurnJob = {
    id: string;
    group: string | null;
    line: string | null;
    limits: import('./concurrency_keys.js').GlobalLimit[];
    rateLimits: import('./rate_keys.js').GlobalRateLimit[];
};
export type TurnView = {
    /**
     * The oldest due jobs of each line of the next groups, oldest first. A line: the jobs of a
     * group with the same keys. `line` null: the oldest jobs of the group, of any line.
     */
    jobs: TurnJob[];
    /**
     * The most jobs of a line that it read.
     */
    perLine: number;
    /**
     * The groups with more lines than it read.
     */
    cutGroups: Set<string | null>;
    /**
     * There are blocked jobs, of any lane.
     */
    blocked: boolean;
    /**
     * The held slots of their keys.
     */
    held: Map<string, Set<number>>;
    /**
     * The groups that it read.
     */
    groups: (string | null)[];
    /**
     * Of the held rate keys, in µs.
     */
    debts: Map<string, number>;
    /**
     * There may be more groups.
     */
    cut: boolean;
    /**
     * Until the next future job of the lane.
     */
    nextDelayMs: number | null;
    /**
     * The lanes that take turns on the held keys.
     */
    lanes: LaneRow[];
};
export type LaneRow = {
    key: string;
    lane: string;
    since: number | null;
    seenMs: number;
};
export type LaneWait = {
    key: string;
    wait: 'none' | 'keep' | 'back';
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
     * Of each shared key of the chosen jobs: the last group.
     */
    lastGroups: Map<string, string | null>;
    /**
     * The groups whose lines all wait: their full keys. A shared
     * key only for a group with more lines than the turn read.
     */
    full: {
        group: string | null;
        key: string;
    }[];
    /**
     * The shared keys that stopped a group.
     */
    waitsFor: Set<string>;
    /**
     * A full shared key for which a group waits.
     */
    fullShared: string | null;
    /**
     * A shared key of a read job has room after the choice.
     */
    sharedRoom: boolean;
    /**
     * Without the rows: a job with shared keys could start.
     */
    sharedFits: boolean;
    /**
     * A job without a shared key was read.
     */
    others: boolean;
    /**
     * Until the first group in turn has its quota.
     */
    rateWaitMs: number | null;
    /**
     * A job has a rate key whose row is not held: learn it, and take the turn again.
     */
    unheld: boolean;
    /**
     * A group waits by its oldest jobs, and its other lines are not read: they may start.
     */
    unread: boolean;
    /**
     * A group had no read job left, and the turn still wanted some.
     */
    ranOut: boolean;
};
/**
 * @param {readonly (string | null)[]} groups Distinct.
 * @param {string | null} after
 * @returns {(string | null)[]} In turn, from the first group after `after`. Null: from the first group of all.
 */
export declare function inTurn(groups: readonly (string | null)[], after: string | null): (string | null)[];
/**
 * @param {readonly TurnJob[]} jobs
 * @returns {string[]} The keys that jobs of two groups or more carry.
 */
export declare function sharedKeysOf(jobs: readonly TurnJob[]): string[];
/**
 * The lanes that wait for a key take turns too: a turn leaves a free slot for each lane that waits longer. The order is
 * total and decided with the row of the key held, so the lane that waits longest is never held back.
 * @param {readonly LaneRow[]} rows
 * @param {string} lane
 * @returns {{ key: string, lane: string }[]} The lanes before this one.
 */
export declare function lanesBefore(rows: readonly LaneRow[], lane: string): {
    key: string;
    lane: string;
}[];
/**
 * What a turn writes about its lane: that it uses the key, once; and, when other lanes use the key too, how it waits.
 * @param {readonly LaneRow[]} rows
 * @param {string} lane
 * @param {readonly string[]} keys The held keys.
 * @param {TurnChoice} choice
 * @returns {LaneWait[]}
 */
export declare function waitsOf(rows: readonly LaneRow[], lane: string, keys: readonly string[], { waitsFor, lastGroups }: TurnChoice): LaneWait[];
/**
 * @param {TurnView} view
 * @param {object} params
 * @param {string | null} params.after The group after which the turn starts.
 * @param {number} params.want The most jobs to start.
 * @param {ReadonlySet<string>} params.shared
 * @param {readonly { key: string }[]} [params.kept] A slot of the key to leave free, each.
 * @param {ReadonlySet<string>} [params.busy] Keys left to the turns that hold their rows: as full.
 * @param {boolean} params.withShared False: a look without the rows of the shared keys. Their jobs are left alone.
 * @returns {TurnChoice}
 */
export declare function chooseTurn({ jobs, held, debts, perLine, cutGroups }: TurnView, { after, want, shared, withShared, kept, busy, }: {
    after: string | null;
    want: number;
    shared: ReadonlySet<string>;
    kept?: readonly {
        key: string;
    }[];
    busy?: ReadonlySet<string>;
    withShared: boolean;
}): TurnChoice;
