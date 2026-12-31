export type Maintenance = {
    /**
     * Arms the timers of the stall recovery and of the cleanup (with `cleanup`). Each runs
     * again after it settles, while the runner is started: the recovery at once, the cleanup at a random time of its
     * first interval.
     */
    start: () => void;
    /**
     * Settles once the periodic work that runs now has settled: close() waits
     * for it, so that no statement of it comes after the close.
     */
    settled: () => Promise<void>;
    /**
     * This process stored ends of jobs of scheduled times: their fold runs after
     * `foldEndsMs`, once for all that come meanwhile.
     */
    foldEndsSoon: () => void;
};
export type MaintenanceTimings = {
    leaseMs: number;
    recoveryIntervalMs: number;
    stallDelayMs: number;
    cleanupIntervalMs: number;
    foldEndsMs: number;
};
/**
 * @typedef {object} Maintenance
 * @property {() => void} start Arms the timers of the stall recovery and of the cleanup (with `cleanup`). Each runs
 *     again after it settles, while the runner is started: the recovery at once, the cleanup at a random time of its
 *     first interval.
 * @property {() => Promise<void>} settled Settles once the periodic work that runs now has settled: close() waits
 *     for it, so that no statement of it comes after the close.
 * @property {() => void} foldEndsSoon This process stored ends of jobs of scheduled times: their fold runs after
 *     `foldEndsMs`, once for all that come meanwhile.
 */
/**
 * @typedef {{ leaseMs: number, recoveryIntervalMs: number, stallDelayMs: number, cleanupIntervalMs: number,
 *     foldEndsMs: number }} MaintenanceTimings `stallDelayMs`: the delay of a first stall.
 */
/**
 * @param {object} params
 * @param {import('./store/store.js').Store} params.store
 * @param {ReadonlyMap<string, import('./job_runs.js').RunningJob>} params.running The jobs that run in this process:
 *     never recovered here.
 * @param {MaintenanceTimings} params.timings
 * @param {boolean} params.cleanup
 * @param {() => boolean} [params.hasLimitTurns] The migration `0015_limit_turns` is applied.
 * @param {() => import('./runner.js').RunnerState} params.state
 * @param {(func: () => void, delayMs: number) => NodeJS.Timeout} params.setTimer An unref'd timer.
 * @param {(event: import('./internal_types.js').EmittedEvent) => void} params.emit
 * @param {(operation: import('./types.js').ErrorOperation, error: unknown) => void} params.reportError
 * @param {(key: string, delayMs: number) => void} params.armRateWake The timer of a rate key with blocked jobs.
 * @param {() => void} params.wake A wake of all lanes of this process.
 * @param {import('./hint_channel.js').HintChannel} params.hintChannel
 * @returns {Maintenance}
 */
export declare function createMaintenance({ store, running, timings: t, cleanup, hasLimitTurns, state, setTimer, emit, reportError, armRateWake, wake, hintChannel, }: {
    store: import('./store/store.js').Store;
    running: ReadonlyMap<string, import('./job_runs.js').RunningJob>;
    timings: MaintenanceTimings;
    cleanup: boolean;
    hasLimitTurns?: () => boolean;
    state: () => import('./runner.js').RunnerState;
    setTimer: (func: () => void, delayMs: number) => NodeJS.Timeout;
    emit: (event: import('./internal_types.js').EmittedEvent) => void;
    reportError: (operation: import('./types.js').ErrorOperation, error: unknown) => void;
    armRateWake: (key: string, delayMs: number) => void;
    wake: () => void;
    hintChannel: import('./hint_channel.js').HintChannel;
}): Maintenance;
