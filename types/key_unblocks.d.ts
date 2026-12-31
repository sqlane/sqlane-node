export type KeyUnblocks = {
    /**
     * Makes the jobs blocked on the concurrency keys
     * pending again, as far as the keys have room, and wakes their lanes here and in the other processes. It runs after
     * the commit of a release, and after the commit of a claim that blocked jobs: the later of the two sees both, so a
     * job is not left blocked on a key with room. Never rejects: an error is reported.
     */
    unblockKeys: (keys: readonly string[]) => Promise<void>;
    /**
     * An unblock here made a job pending in the last 10 s,
     * of a lane that takes no turns.
     */
    seesBlocked: () => boolean;
    /**
     * The same for the keys that still have room after a claim
     * blocked jobs of them on another key: at once, then every 100 ms at most, with the keys that came meanwhile. So
     * a long line of jobs that all wait for another key costs little: it moves on by a job per free slot each time.
     * While draining, without the pause, but 50 times at most until `resume()`: such a line may never let a job start.
     */
    unblockPassed: (keys: readonly string[]) => void;
    /**
     * Arms the timer of a rate key on which this process
     * blocked jobs: an unblock when their next start is due. Not while the process closes: its timers are cleared, and
     * fire no unblock.
     */
    armRateWake: (key: string, delayMs: number) => void;
    /**
     * The keys that wait since the runner was idle, or since the drain gave them up: at once.
     * For start() and drain(), and when a drain started jobs.
     */
    resume: () => void;
    /**
     * An unblock of rate keys or of passed keys runs, or one of passed keys is to come:
     * its jobs are not pending yet.
     */
    busy: () => boolean;
    /**
     * The timer of a rate key is due before the time. Not the checks after
     * the last unblock of a key: drain() does not wait for them.
     */
    dueBefore: (at: number) => boolean;
    /**
     * Settles when the unblocks of rate keys and of passed keys that run now
     * have settled.
     */
    settled: () => Promise<unknown>;
    /**
     * Forgets the keys, and stops the timers. For close(), after `settled()`.
     */
    clear: () => void;
};
/**
 * @typedef {object} KeyUnblocks
 * @property {(keys: readonly string[]) => Promise<void>} unblockKeys Makes the jobs blocked on the concurrency keys
 *     pending again, as far as the keys have room, and wakes their lanes here and in the other processes. It runs after
 *     the commit of a release, and after the commit of a claim that blocked jobs: the later of the two sees both, so a
 *     job is not left blocked on a key with room. Never rejects: an error is reported.
 * @property {() => boolean} seesBlocked An unblock here made a job pending in the last 10 s,
 *     of a lane that takes no turns.
 * @property {(keys: readonly string[]) => void} unblockPassed The same for the keys that still have room after a claim
 *     blocked jobs of them on another key: at once, then every 100 ms at most, with the keys that came meanwhile. So
 *     a long line of jobs that all wait for another key costs little: it moves on by a job per free slot each time.
 *     While draining, without the pause, but 50 times at most until `resume()`: such a line may never let a job start.
 * @property {(key: string, delayMs: number) => void} armRateWake Arms the timer of a rate key on which this process
 *     blocked jobs: an unblock when their next start is due. Not while the process closes: its timers are cleared, and
 *     fire no unblock.
 * @property {() => void} resume The keys that wait since the runner was idle, or since the drain gave them up: at once.
 *     For start() and drain(), and when a drain started jobs.
 * @property {() => boolean} busy An unblock of rate keys or of passed keys runs, or one of passed keys is to come:
 *     its jobs are not pending yet.
 * @property {(at: number) => boolean} dueBefore The timer of a rate key is due before the time. Not the checks after
 *     the last unblock of a key: drain() does not wait for them.
 * @property {() => Promise<unknown>} settled Settles when the unblocks of rate keys and of passed keys that run now
 *     have settled.
 * @property {() => void} clear Forgets the keys, and stops the timers. For close(), after `settled()`.
 */
/**
 * @param {object} params
 * @param {import('./store/store.js').Store} params.store
 * @param {() => string[]} [params.turnLanes] The lanes whose turns read their blocked jobs themselves.
 * @param {() => string[]} [params.limitLanes] The other lanes here with limits: a look finds those
 *     of their blocked jobs that an unblock skipped.
 * @param {() => import('./runner.js').RunnerState} params.state
 * @param {(func: () => void, delayMs: number) => NodeJS.Timeout} params.setTimer An unref'd timer.
 * @param {(timer: NodeJS.Timeout) => void} params.clearTimer
 * @param {(lanes: string[]) => void} params.wake A wake of the lanes of this process: their jobs are due.
 * @param {import('./hint_channel.js').HintChannel} params.hintChannel
 * @param {(operation: import('./types.js').ErrorOperation, error: unknown) => void} params.reportError
 * @returns {KeyUnblocks}
 */
export declare function createKeyUnblocks({ store, turnLanes, limitLanes, state, setTimer, clearTimer, wake, hintChannel, reportError, }: {
    store: import('./store/store.js').Store;
    turnLanes?: () => string[];
    limitLanes?: () => string[];
    state: () => import('./runner.js').RunnerState;
    setTimer: (func: () => void, delayMs: number) => NodeJS.Timeout;
    clearTimer: (timer: NodeJS.Timeout) => void;
    wake: (lanes: string[]) => void;
    hintChannel: import('./hint_channel.js').HintChannel;
    reportError: (operation: import('./types.js').ErrorOperation, error: unknown) => void;
}): KeyUnblocks;
