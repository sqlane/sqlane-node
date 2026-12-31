export type ClaimedJob = import('./store/store.js').ClaimedJob;
export type HandlerEntry = import('./registry.js').HandlerEntry;
export type LocalLimit = import('./local_limits.js').LocalLimit;
export type StartJob = (claimed: ClaimedJob, payload: {
    found: boolean;
    payload: unknown;
}, entry: HandlerEntry) => void;
export type ClaimCounts = {
    candidates: number;
    claimed: number;
    blocked: boolean;
};
export type TurnCounts = Omit<import('./turns.js').TurnResult, 'jobs' | 'hungry'> & {
    claimed: number;
};
export type Dispatcher = {
    /**
     * Ends the sleep of the
     * loop. The next turn looks at the given lanes, or at all lanes.
     */
    wake: (lanes?: readonly string[], options?: {
        speculative?: boolean;
    }) => void;
    /**
     * For start() and drain(), after the check of the registry: reads the handled
     * lanes, and starts the tie pointer at a random lane.
     */
    prepare: () => void;
    /**
     * Lanes handled from now on: mounted after prepare().
     */
    added: (entries: readonly HandlerEntry[]) => void;
    /**
     * Lanes no longer handled: unmounted.
     */
    removed: (entries: readonly HandlerEntry[]) => void;
    /**
     * A lane paused or resumed in this process: no claim of
     * it while paused. For the life of the dispatcher, whether the lane is handled or not.
     */
    setPaused: (lane: string, paused: boolean) => void;
    isPaused: (lane: string) => boolean;
    /**
     * The loop: one turn after the other,
     * while the runner is started. An error of a turn is retried, or reported and backed off. `serverCheck`: the check
     * of the server that start() could not run (the database was down): no turn before it passes; a `ConfigError` or a
     * `SchemaNotReadyError` of it ends the loop.
     */
    run: (serverCheck?: (() => Promise<void>) | null) => Promise<void>;
    /**
     * Claims the
     * due jobs of the lanes, by share within the free slots, and starts them, after a turn (`turned`). For drain(). The
     * lanes not handled here, or paused, are left out.
     */
    claimAndStart: (dueLanes: string[]) => Promise<ClaimCounts & {
        turned: TurnCounts;
    }>;
    /**
     * The jobs of the lane that can start now (or at
     * `now`, in µs, for its local rate limits): under its local limits and the runner's cap.
     */
    freeSlots: (entry: HandlerEntry, now?: number) => number;
    /**
     * A claim runs: it may have counted the free slots before a job ended.
     */
    claiming: () => boolean;
    /**
     * The lane has fair groups and global concurrency limits (turns.js).
     */
    takesTurns: (lane: string) => boolean;
    /**
     * The other handled lanes with global limits.
     */
    limitLanes: () => string[];
    /**
     * The handled ones.
     */
    turnLanes: () => string[];
    /**
     * A job with these keys ended here: a turn.
     */
    ended: (keys: readonly string[], group: string | null) => void;
    /**
     * The lane is claimed by fair group now: its handler's definition
     * has `fairGroup` and no job of it brought global limits.
     */
    claimsByGroup: (lane: string) => boolean;
};
/**
 * @param {object} params
 * @param {import('./store/store.js').Store} params.store
 * @param {import('./registry.js').Registry} params.registry
 * @param {number} params.localMaxConcurrency The runner's cap.
 * @param {ReadonlyMap<string, unknown>} params.running The jobs that run in this process: each takes a slot.
 * @param {{ leaseMs: number, pollIntervalMs: number }} params.timings
 * @param {() => number} params.random The random start of the tie pointer.
 * @param {() => import('./runner.js').RunnerState} params.state
 * @param {import('./types.js').Logger | undefined} params.logger
 * @param {(operation: import('./types.js').ErrorOperation, error: unknown) => void} params.reportError
 * @param {StartJob} params.startJob Takes a slot of the instance and of the local limits of its lane, and runs the job
 *     with the handler of the claim: an unmount during the claim does not change it.
 * @param {(keys: readonly string[]) => Promise<void>} params.unblockKeys The unblock of the concurrency keys: never
 *     rejects.
 * @param {(lane: string) => void} params.publishHint
 * @param {boolean} [params.notified] The database tells each process of new jobs (PostgreSQL, NOTIFY).
 * @param {(keys: readonly string[]) => void} params.unblockPassed The unblock of the keys with room of the jobs that a
 *     claim blocked on another key.
 * @param {(key: string, delayMs: number) => void} params.armRateWake The timer of a rate key with blocked jobs.
 * @param {(entry: HandlerEntry, now?: number) => void} params.wakeAfterRates Its local rate limits that admit no start
 *     at `now` (µs): a wake of their lanes when one may start.
 * @param {(lane: string) => ReadonlyMap<import('./fair_groups.js').FairGroup, number>} params.runningGroupsOf The
 *     groups of the lane with jobs that run in this process, and how many.
 * @returns {Dispatcher}
 */
export declare function createDispatcher({ store, registry, localMaxConcurrency, running, timings: t, random, state, logger, reportError, startJob, unblockKeys, unblockPassed, publishHint, notified, armRateWake, wakeAfterRates, runningGroupsOf, }: {
    store: import('./store/store.js').Store;
    registry: import('./registry.js').Registry;
    localMaxConcurrency: number;
    running: ReadonlyMap<string, unknown>;
    timings: {
        leaseMs: number;
        pollIntervalMs: number;
    };
    random: () => number;
    state: () => import('./runner.js').RunnerState;
    logger: import('./types.js').Logger | undefined;
    reportError: (operation: import('./types.js').ErrorOperation, error: unknown) => void;
    startJob: StartJob;
    unblockKeys: (keys: readonly string[]) => Promise<void>;
    publishHint: (lane: string) => void;
    notified?: boolean;
    unblockPassed: (keys: readonly string[]) => void;
    armRateWake: (key: string, delayMs: number) => void;
    wakeAfterRates: (entry: HandlerEntry, now?: number) => void;
    runningGroupsOf: (lane: string) => ReadonlyMap<import('./fair_groups.js').FairGroup, number>;
}): Dispatcher;
