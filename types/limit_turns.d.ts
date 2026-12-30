export type TurnJob = {
    id: string;
    group: string | null;
    limits: import('./concurrency_keys.js').GlobalLimit[];
};
export type TurnView = {
    /**
     * The oldest due jobs of the next groups, oldest first.
     */
    jobs: TurnJob[];
    /**
     * The held slots of their keys.
     */
    held: Map<string, Set<number>>;
    /**
     * The groups that it read.
     */
    groups: (string | null)[];
    /**
     * There may be more groups.
     */
    cut: boolean;
    /**
     * Until the next future job of the lane.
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
     * Of each shared key of the chosen jobs: the last group.
     */
    lastGroups: Map<string, string | null>;
    /**
     * The groups that wait for a full key of their own.
     */
    full: {
        group: string;
        key: string;
    }[];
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
 * @param {TurnView} view
 * @param {object} params
 * @param {string | null} params.after The group after which the turn starts.
 * @param {number} params.want The most jobs to start.
 * @param {ReadonlySet<string>} params.shared
 * @param {boolean} params.withShared False: a look without the rows of the shared keys. Their jobs are left alone.
 * @returns {TurnChoice}
 */
export declare function chooseTurn({ jobs, held }: TurnView, { after, want, shared, withShared }: {
    after: string | null;
    want: number;
    shared: ReadonlySet<string>;
    withShared: boolean;
}): TurnChoice;
