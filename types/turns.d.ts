export type Entry = {
    at: number;
    after: string | null;
    tries: number;
    create: boolean;
};
export type TurnResult = {
    jobs: import('./store/store.js').StartableJob[];
    again: boolean;
    lost: boolean;
    waits: boolean;
    rateMs: number | null;
    delayMs: number | null;
    hungry: string[];
    inHand: number;
};
/**
 * @param {object} params
 * @param {import('./store/store.js').Store} params.store
 * @param {(lanes: string[]) => void} params.tellLanes Wakes lanes of other processes.
 * @param {(error: unknown) => void} params.reportError An error after the commit of a turn: its jobs run.
 * @param {() => number} params.random
 * @returns {{ take: typeof take, ended: (keys: readonly string[], group: string | null) => void,
 *     woken: (lanes: readonly string[] | null) => void, told: () => void }} `woken`: of these lanes, null for all.
 */
export declare function createTurns({ store, tellLanes, reportError, random }: {
    store: import('./store/store.js').Store;
    tellLanes: (lanes: string[]) => void;
    reportError: (error: unknown) => void;
    random: () => number;
}): {
    take: ({ lanes, fullLanes, want, freeOf, hasHand }: {
        lanes: readonly string[];
        fullLanes: boolean;
        want: number;
        freeOf: (lane: string) => number;
        hasHand?: boolean;
    }, { start, ...owner }: {
        lockToken: string;
        lockedBy: string;
        leaseMs: number;
        start: (jobs: readonly import('./store/store.js').StartableJob[]) => void;
    }) => Promise<TurnResult>;
    ended: (keys: readonly string[], group: string | null) => void;
    woken: (lanes: readonly string[] | null) => void;
    told: () => void;
};
