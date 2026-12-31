export type ClaimedJob = import('./store/store.js').ClaimedJob;
export type HandlerEntry = import('./registry.js').HandlerEntry;
export type RunningJob = import('./job_runs.js').RunningJob;
export type Timings = {
    leaseMs: number;
    renewIntervalMs: number;
    recoveryIntervalMs: number;
    /**
     * The delay of a first stall: doubled at each next one, at most 1 hour.
     */
    stallDelayMs: number;
    /**
     * How long a timed-out handler may take to settle. Default: `leaseMs`.
     */
    timeoutGraceMs?: number;
    cleanupIntervalMs: number;
    pollIntervalMs: number;
    /**
     * How long a failed write of a result is retried.
     */
    maxFinalizingMs: number;
    /**
     * How often the progress of the runs is written.
     */
    progressIntervalMs: number;
    /**
     * After ends of jobs of scheduled times were stored for the sweep: the sweep runs this
     * long after (store/schedule_ends.js), and again while it finds rows held.
     */
    foldEndsMs: number;
};
/** @typedef {import('./store/store.js').ClaimedJob} ClaimedJob */
/** @typedef {import('./registry.js').HandlerEntry} HandlerEntry */
/** @typedef {import('./job_runs.js').RunningJob} RunningJob */
/**
 * @typedef {object} Timings
 * @property {number} leaseMs
 * @property {number} renewIntervalMs
 * @property {number} recoveryIntervalMs
 * @property {number} stallDelayMs The delay of a first stall: doubled at each next one, at most 1 hour.
 * @property {number} [timeoutGraceMs] How long a timed-out handler may take to settle. Default: `leaseMs`.
 * @property {number} cleanupIntervalMs
 * @property {number} pollIntervalMs
 * @property {number} maxFinalizingMs How long a failed write of a result is retried.
 * @property {number} progressIntervalMs How often the progress of the runs is written.
 * @property {number} foldEndsMs After ends of jobs of scheduled times were stored for the sweep: the sweep runs this
 *     long after (store/schedule_ends.js), and again while it finds rows held.
 */
/** @type {Timings} */
export declare const DEFAULT_TIMINGS: Timings;
export type RunnerState = 'idle' | 'started' | 'draining' | 'closing' | 'closed';
export type RunnerParams = {
    store: import('./store/store.js').Store;
    registry: import('./registry.js').Registry;
    /**
     * The runner's cap.
     */
    localMaxConcurrency: number;
    defaults: import('./defaults.js').ResolvedDefaults;
    /**
     * Of the instance: the largest result of a run that holds a reply address.
     * Default: 256 KiB.
     */
    maxPayloadBytes?: number;
    /**
     * Of the instance: the largest progress value. Default: 4 KiB, or
     * `maxPayloadBytes` when smaller.
     */
    maxProgressBytes?: number;
    cleanup: boolean;
    /**
     * The migration `0015_limit_turns` is applied. Default: no.
     */
    hasLimitTurns?: () => boolean;
    logger: import('./types.js').Logger | undefined;
    onEvent: ((event: import('./types.js').SqlaneEvent) => void) | undefined;
    hintChannel: import('./hint_channel.js').HintChannel;
    /**
     * The hints come after the commit of their enqueue (PostgreSQL NOTIFY): they wake
     * at once, with no re-probes.
     */
    hintsAfterCommit: boolean;
    /**
     * A hint `s:<lane>`: a write of the database-defined schedules of
     * the lane (schedule_firing.js).
     */
    onScheduleHint?: (lane: string) => void;
    /**
     * For tests.
     */
    timings?: Partial<Timings>;
    /**
     * For tests: the random start of the tie pointer.
     */
    random?: () => number;
};
export type Runner = {
    /**
     * `serverCheck`: the
     * check of the server that did not run (the database was down): the dispatcher runs it before its first turn,
     * and the recovery and the cleanup start once it passes.
     */
    start: (options?: {
        serverCheck?: (() => Promise<void>) | null;
    }) => Promise<void>;
    drain: (options?: import('./types.js').RunnerDrainParams) => Promise<import('./types.js').DrainResult>;
    close: (options?: import('./types.js').CloseParams) => Promise<void>;
    /**
     * Jobs of the lanes are due: an unblock.
     */
    wakeLanes: (lanes: string[]) => void;
    /**
     * An enqueue: its commit is to come.
     */
    onEnqueued: (lanes: string[]) => void;
    /**
     * An enqueue committed: wakes at once, then re-probes.
     */
    onCommitted: (lanes: string[]) => void;
    isClosed: () => boolean;
    isStarted: () => boolean;
    /**
     * Neither started, draining nor closed.
     */
    isIdle: () => boolean;
    isDraining: () => boolean;
    /**
     * Started, draining or closing: its queries run.
     */
    isBusy: () => boolean;
    /**
     * Calls `onEvent`; logs what it throws.
     */
    emit: (event: import('./internal_types.js').EmittedEvent) => void;
    /**
     * Makes due the jobs blocked on keys with room, wakes and
     * hints them. Never rejects: a failure is an `error` event (operation `unblock`).
     */
    unblockKeys: (keys: string[]) => Promise<void>;
    /**
     * The timer of a rate key: an unblock of its jobs in
     * `delayMs`, then the next ones while blocked jobs are left. Idle: at the next start() or drain().
     */
    armRateWake: (key: string, delayMs: number) => void;
    /**
     * The lane is handled in this process, not paused, and has a free
     * slot.
     */
    canStartNow: (lane: string) => boolean;
    /**
     * Lanes handled from now on (a mount): claimed at once
     * when started.
     */
    added: (entries: readonly HandlerEntry[]) => void;
    /**
     * Lanes no longer handled (an unmount). A claim in
     * flight and the jobs that run keep their handler.
     */
    removed: (entries: readonly HandlerEntry[]) => void;
    /**
     * This process claims no job of the lane, until resumeLocally().
     */
    pauseLocally: (lane: string) => void;
    /**
     * Claims the lane again, at once.
     */
    resumeLocally: (lane: string) => void;
    isPausedLocally: (lane: string) => boolean;
    /**
     * The lane is claimed by fair group now
     * (`RunnerLaneStatus.claimsByFairGroup`).
     */
    claimsByGroup: (lane: string) => boolean;
};
/** @typedef {'idle' | 'started' | 'draining' | 'closing' | 'closed'} RunnerState */
/**
 * @typedef {object} RunnerParams
 * @property {import('./store/store.js').Store} store
 * @property {import('./registry.js').Registry} registry
 * @property {number} localMaxConcurrency The runner's cap.
 * @property {import('./defaults.js').ResolvedDefaults} defaults
 * @property {number} [maxPayloadBytes] Of the instance: the largest result of a run that holds a reply address.
 *     Default: 256 KiB.
 * @property {number} [maxProgressBytes] Of the instance: the largest progress value. Default: 4 KiB, or
 *     `maxPayloadBytes` when smaller.
 * @property {boolean} cleanup
 * @property {() => boolean} [hasLimitTurns] The migration `0015_limit_turns` is applied. Default: no.
 * @property {import('./types.js').Logger | undefined} logger
 * @property {((event: import('./types.js').SqlaneEvent) => void) | undefined} onEvent
 * @property {import('./hint_channel.js').HintChannel} hintChannel
 * @property {boolean} hintsAfterCommit The hints come after the commit of their enqueue (PostgreSQL NOTIFY): they wake
 *     at once, with no re-probes.
 * @property {(lane: string) => void} [onScheduleHint] A hint `s:<lane>`: a write of the database-defined schedules of
 *     the lane (schedule_firing.js).
 * @property {Partial<Timings>} [timings] For tests.
 * @property {() => number} [random] For tests: the random start of the tie pointer.
 */
/**
 * @typedef {object} Runner
 * @property {(options?: { serverCheck?: (() => Promise<void>) | null }) => Promise<void>} start `serverCheck`: the
 *     check of the server that did not run (the database was down): the dispatcher runs it before its first turn,
 *     and the recovery and the cleanup start once it passes.
 * @property {(options?: import('./types.js').RunnerDrainParams) => Promise<import('./types.js').DrainResult>} drain
 * @property {(options?: import('./types.js').CloseParams) => Promise<void>} close
 * @property {(lanes: string[]) => void} wakeLanes Jobs of the lanes are due: an unblock.
 * @property {(lanes: string[]) => void} onEnqueued An enqueue: its commit is to come.
 * @property {(lanes: string[]) => void} onCommitted An enqueue committed: wakes at once, then re-probes.
 * @property {() => boolean} isClosed
 * @property {() => boolean} isStarted
 * @property {() => boolean} isIdle Neither started, draining nor closed.
 * @property {() => boolean} isDraining
 * @property {() => boolean} isBusy Started, draining or closing: its queries run.
 * @property {(event: import('./internal_types.js').EmittedEvent) => void} emit Calls `onEvent`; logs what it throws.
 * @property {(keys: string[]) => Promise<void>} unblockKeys Makes due the jobs blocked on keys with room, wakes and
 *     hints them. Never rejects: a failure is an `error` event (operation `unblock`).
 * @property {(key: string, delayMs: number) => void} armRateWake The timer of a rate key: an unblock of its jobs in
 *     `delayMs`, then the next ones while blocked jobs are left. Idle: at the next start() or drain().
 * @property {(lane: string) => boolean} canStartNow The lane is handled in this process, not paused, and has a free
 *     slot.
 * @property {(entries: readonly HandlerEntry[]) => void} added Lanes handled from now on (a mount): claimed at once
 *     when started.
 * @property {(entries: readonly HandlerEntry[]) => void} removed Lanes no longer handled (an unmount). A claim in
 *     flight and the jobs that run keep their handler.
 * @property {(lane: string) => void} pauseLocally This process claims no job of the lane, until resumeLocally().
 * @property {(lane: string) => void} resumeLocally Claims the lane again, at once.
 * @property {(lane: string) => boolean} isPausedLocally
 * @property {(lane: string) => boolean} claimsByGroup The lane is claimed by fair group now
 *     (`RunnerLaneStatus.claimsByFairGroup`).
 */
/**
 * @param {RunnerParams} params
 * @returns {Runner}
 */
export declare function createRunner({ store, registry, localMaxConcurrency, defaults, maxPayloadBytes, maxProgressBytes, cleanup, hasLimitTurns, logger, onEvent, hintChannel, hintsAfterCommit, onScheduleHint, timings, random, }: RunnerParams): Runner;
