export type TurnResult = {
    jobs: import('./store/store.js').StartableJob[];
    again: boolean;
    lost: boolean;
    rate: boolean;
    delayMs: number | null;
};
/**
 * @typedef {{ jobs: import('./store/store.js').StartableJob[], again: boolean, lost: boolean, rate: boolean,
 *     delayMs: number | null }}
 *     TurnResult `rate`: jobs wait for quota. `again`: the next turn at once. `lost`: others took chosen jobs.
 *     `delayMs`: else look again then.
 */
/**
 * @param {object} params
 * @param {import('./store/store.js').Store} params.store
 * @param {(lanes: string[]) => void} params.tellLanes Wakes lanes of other processes.
 * @param {() => number} params.random
 * @returns {{ take: typeof take, ended: (keys: readonly string[], group: string | null) => void,
 *     told: () => void, fresh: () => void }}
 */
export declare function createTurns({ store, tellLanes, random }: {
    store: import('./store/store.js').Store;
    tellLanes: (lanes: string[]) => void;
    random: () => number;
}): {
    take: (lanes: readonly string[], want: number, freeOf: (lane: string) => number, owner: {
        lockToken: string;
        lockedBy: string;
        leaseMs: number;
        start?: (jobs: readonly import('./store/store.js').StartableJob[]) => void;
    }) => Promise<TurnResult>;
    ended: (keys: readonly string[], group: string | null) => void;
    told: () => void;
    fresh: () => void;
};
