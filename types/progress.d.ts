export type RunningJob = import('./job_runs.js').RunningJob;
export type ProgressWriter = {
    /**
     * The run has a new value (`progressJson`): written at the next tick.
     */
    set: (job: RunningJob) => void;
    /**
     * The run ended: its value is no longer written.
     */
    drop: (job: RunningJob) => void;
    /**
     * No more writes; the timer is cleared. A write in flight finishes.
     */
    stop: () => void;
};
/** @typedef {import('./job_runs.js').RunningJob} RunningJob */
/**
 * @typedef {object} ProgressWriter
 * @property {(job: RunningJob) => void} set The run has a new value (`progressJson`): written at the next tick.
 * @property {(job: RunningJob) => void} drop The run ended: its value is no longer written.
 * @property {() => void} stop No more writes; the timer is cleared. A write in flight finishes.
 */
/**
 * @param {object} params
 * @param {Pick<import('./store/store.js').Store, 'writeProgress'>} params.store
 * @param {number} params.intervalMs
 * @param {(operation: import('./types.js').ErrorOperation, error: unknown) => void} params.reportError
 * @param {(func: () => void, delayMs: number) => NodeJS.Timeout} params.setTimer An unref'd timer.
 * @param {(timer: NodeJS.Timeout) => void} params.clearTimer
 * @returns {ProgressWriter}
 */
export declare function createProgressWriter({ store, intervalMs, reportError, setTimer, clearTimer }: {
    store: Pick<import('./store/store.js').Store, 'writeProgress'>;
    intervalMs: number;
    reportError: (operation: import('./types.js').ErrorOperation, error: unknown) => void;
    setTimer: (func: () => void, delayMs: number) => NodeJS.Timeout;
    clearTimer: (timer: NodeJS.Timeout) => void;
}): ProgressWriter;
