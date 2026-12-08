export type FiringTimings = {
    /**
     * The most rows of a lane per transaction.
     */
    batch: number;
    /**
     * The first wait of a row whose job cannot be built here, and of a failed pass; doubles.
     */
    retryMs: number;
    maxRetryMs: number;
    /**
     * The wait after a pass that locked nothing: another runner holds the due rows.
     */
    recheckMs: number;
    /**
     * After a wake whose write may not have committed yet (a hint sent before the
     * commit): the reads again, this long after it. A commit within the last one is seen.
     */
    wakeAgainMs: number[];
    /**
     * The coverage of the lanes with rows: stamped at least this often.
     */
    stampEveryMs: number;
    /**
     * The lanes are read at least this often, whatever the poll interval: their coverage
     * stays younger than the 2 minutes after which a schedule shows `no_runner`.
     */
    readEveryMs: number;
    /**
     * Not more often than this; and before a fire, when older.
     */
    stampMinAgeMs: number;
    gapMs: number;
    lateMs: number;
    futureMs: number;
    catchUpMs: number;
    now: () => number;
    /**
     * For tests.
     */
    hooks: {
        afterLock?: () => Promise<void>;
        afterInsert?: () => Promise<void>;
    } | undefined;
    /**
     * For the benchmarks: called at each read.
     */
    onWake: (() => void) | null;
};
/**
 * @typedef {object} FiringTimings
 * @property {number} batch The most rows of a lane per transaction.
 * @property {number} retryMs The first wait of a row whose job cannot be built here, and of a failed pass; doubles.
 * @property {number} maxRetryMs
 * @property {number} recheckMs The wait after a pass that locked nothing: another runner holds the due rows.
 * @property {number[]} wakeAgainMs After a wake whose write may not have committed yet (a hint sent before the
 *     commit): the reads again, this long after it. A commit within the last one is seen.
 * @property {number} stampEveryMs The coverage of the lanes with rows: stamped at least this often.
 * @property {number} readEveryMs The lanes are read at least this often, whatever the poll interval: their coverage
 *     stays younger than the 2 minutes after which a schedule shows `no_runner`.
 * @property {number} stampMinAgeMs Not more often than this; and before a fire, when older.
 * @property {number} gapMs
 * @property {number} lateMs
 * @property {number} futureMs
 * @property {number} catchUpMs
 * @property {() => number} now
 * @property {{ afterLock?: () => Promise<void>, afterInsert?: () => Promise<void> } | undefined} hooks For tests.
 * @property {(() => void) | null} onWake For the benchmarks: called at each read.
 */
/** @type {FiringTimings} */
export declare const DEFAULT_FIRING_TIMINGS: FiringTimings;
export type ScheduleFiringParams = {
    store: import('./store/store.js').Store;
    defaults: import('./defaults.js').ResolvedDefaults;
    maxPayloadBytes: number;
    notifyChannel: string | null;
    pollIntervalMs: number;
    /**
     * Jobs of the lane were added: wakes the runners.
     */
    onCreated: (lane: string) => void;
    emit: (event: import('./internal_types.js').EmittedEvent) => void;
    logger: import('./types.js').Logger | undefined;
    /**
     * For tests.
     */
    timings?: Partial<FiringTimings>;
};
export type DatabaseFirings = {
    /**
     * A mount fires the lane from now on.
     */
    add: (definition: import('./types.js').LaneDefinition) => void;
    /**
     * Its unmount.
     */
    remove: (definition: import('./types.js').LaneDefinition) => void;
    firesLane: (lane: string) => boolean;
    /**
     * A write of the lane's schedules: committed, or its commit
     * is to come.
     */
    wake: (lane: string, committed: boolean) => void;
    start: () => void;
    stop: () => Promise<void>;
};
/**
 * @typedef {object} ScheduleFiringParams
 * @property {import('./store/store.js').Store} store
 * @property {import('./defaults.js').ResolvedDefaults} defaults
 * @property {number} maxPayloadBytes
 * @property {string | null} notifyChannel
 * @property {number} pollIntervalMs
 * @property {(lane: string) => void} onCreated Jobs of the lane were added: wakes the runners.
 * @property {(event: import('./internal_types.js').EmittedEvent) => void} emit
 * @property {import('./types.js').Logger | undefined} logger
 * @property {Partial<FiringTimings>} [timings] For tests.
 */
/**
 * @typedef {object} DatabaseFirings
 * @property {(definition: import('./types.js').LaneDefinition) => void} add A mount fires the lane from now on.
 * @property {(definition: import('./types.js').LaneDefinition) => void} remove Its unmount.
 * @property {(lane: string) => boolean} firesLane
 * @property {(lane: string, committed: boolean) => void} wake A write of the lane's schedules: committed, or its commit
 *     is to come.
 * @property {() => void} start
 * @property {() => Promise<void>} stop
 */
/**
 * @param {ScheduleFiringParams} params
 * @returns {DatabaseFirings}
 */
export declare function createScheduleFiring({ store, defaults, maxPayloadBytes, notifyChannel, pollIntervalMs, onCreated, emit, logger, timings, }: ScheduleFiringParams): DatabaseFirings;
