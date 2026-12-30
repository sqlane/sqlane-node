export type LaneTurns = {
    /**
     * The shared keys seen so far.
     */
    shared: Set<string>;
    /**
     * The shared key that was full last: the turn follows its last group.
     */
    leading: string | null;
    /**
     * The group of the last start here: the turn of a lane without shared keys.
     */
    last: string | null;
    /**
     * The walk over all the groups,
     * after a read that started nothing: after `from`, it ends at `start`.
     */
    circle: {
        from: string | null;
        start: string | null;
        since: number;
    } | null;
    /**
     * The next turn locks the rows, and starts after `circle.from`.
     */
    lockNext: boolean;
    /**
     * The rate keys of the last read: the next turn holds their rows.
     */
    rates: string[];
    /**
     * No walk before, while each job read waits for a full shared key.
     */
    circleAt: number;
};
/**
 * @typedef {object} LaneTurns
 * @property {Set<string>} shared The shared keys seen so far.
 * @property {string | null} leading The shared key that was full last: the turn follows its last group.
 * @property {string | null} last The group of the last start here: the turn of a lane without shared keys.
 * @property {{ from: string | null, start: string | null, since: number } | null} circle The walk over all the groups,
 *     after a read that started nothing: after `from`, it ends at `start`.
 * @property {boolean} lockNext The next turn locks the rows, and starts after `circle.from`.
 * @property {string[]} rates The rate keys of the last read: the next turn holds their rows.
 * @property {number} circleAt No walk before, while each job read waits for a full shared key.
 */
/**
 * @param {object} params
 * @param {import('./store/store.js').Store} params.store
 * @param {(lanes: string[]) => void} params.tellLanes Wakes the lanes, here and in the other processes.
 * @param {(keys: string[]) => Promise<void>} params.unblockBlocked After jobs were blocked on the keys, or when blocked
 *     jobs of keys with room are found.
 * @returns {{ take: typeof take, lanesOf: (keys: readonly string[]) => string[], forget: (lane: string) => void }}
 */
export declare function createTurns({ store, tellLanes, unblockBlocked }: {
    store: import('./store/store.js').Store;
    tellLanes: (lanes: string[]) => void;
    unblockBlocked: (keys: string[]) => Promise<void>;
}): {
    take: (lane: string, free: () => number, owner: {
        lockToken: string;
        lockedBy: string;
        leaseMs: number;
    }) => Promise<{
        jobs: import('./store/store.js').StartableJob[];
        again: boolean;
        lost: boolean;
        delayMs: number | null;
    }>;
    lanesOf: (keys: readonly string[]) => string[];
    forget: (lane: string) => void;
};
