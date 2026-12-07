export type ClaimedJob = import('./store/store.js').ClaimedJob;
export type HandlerEntry = import('./registry.js').HandlerEntry;
export type RunningJob = {
    key: string;
    claimed: ClaimedJob;
    entry: HandlerEntry;
    controller: AbortController;
    /**
     * Resolves when the result is written (or given up).
     */
    done: Promise<void>;
    /**
     * The handler settled.
     */
    settled: boolean;
    /**
     * Released or abandoned on close: the result is not written.
     */
    released: boolean;
    timedOut: boolean;
    leaseLost: boolean;
    /**
     * The completion batch changed every owned row.
     */
    completionConfirmed: boolean;
    leaseEndsAt: number;
    startedAt: number;
    /**
     * The latest progress that the handler set, as JSON. Null: none.
     */
    progressJson: string | null;
    /**
     * The lane of the address that the run holds; null: none (or it forwarded it).
     */
    replyLane: string | null;
    /**
     * The latest forwardReply() call; null: none.
     */
    forward: import('./forward_reply.js').ForwardCall | null;
};
export type HandlerOutcome = {
    /**
     * Null: it succeeded.
     */
    error: unknown;
    /**
     * What it returned: undefined after an error.
     */
    value: unknown;
};
export type Completion = {
    /**
     * The batch changed every owned row.
     */
    confirmed: boolean;
    /**
     * Null: no reply.
     */
    replyResult: import('./reply_payload.js').ReplyWriteResult | null;
};
export type JobRuns = {
    /**
     * Runs the
     * handler, then writes the result, retried while the lease is renewed. Nothing for a job released or with its lease
     * lost. Counts the result in `counts`, and emits its event.
     */
    runJob: (job: RunningJob, payload: {
        found: boolean;
        payload: unknown;
    }) => Promise<void>;
};
/**
 * @typedef {object} RunningJob
 * @property {string} key
 * @property {ClaimedJob} claimed
 * @property {HandlerEntry} entry
 * @property {AbortController} controller
 * @property {Promise<void>} done Resolves when the result is written (or given up).
 * @property {boolean} settled The handler settled.
 * @property {boolean} released Released or abandoned on close: the result is not written.
 * @property {boolean} timedOut
 * @property {boolean} leaseLost
 * @property {boolean} completionConfirmed The completion batch changed every owned row.
 * @property {number} leaseEndsAt
 * @property {number} startedAt
 * @property {string | null} progressJson The latest progress that the handler set, as JSON. Null: none.
 * @property {string | null} replyLane The lane of the address that the run holds; null: none (or it forwarded it).
 * @property {import('./forward_reply.js').ForwardCall | null} forward The latest forwardReply() call; null: none.
 */
/**
 * How the handler ended.
 * @typedef {object} HandlerOutcome
 * @property {unknown} error Null: it succeeded.
 * @property {unknown} value What it returned: undefined after an error.
 */
/**
 * The write of a completion, for its job.
 * @typedef {object} Completion
 * @property {boolean} confirmed The batch changed every owned row.
 * @property {import('./reply_payload.js').ReplyWriteResult | null} replyResult Null: no reply.
 */
/**
 * @typedef {object} JobRuns
 * @property {(job: RunningJob, payload: { found: boolean, payload: unknown }) => Promise<void>} runJob Runs the
 *     handler, then writes the result, retried while the lease is renewed. Nothing for a job released or with its lease
 *     lost. Counts the result in `counts`, and emits its event.
 */
/**
 * Waits for the promise, at most `ms`. The timer ends with the wait: it keeps no process alive after it.
 * @param {Promise<unknown>} promise
 * @param {number} ms
 * @param {{ ref?: boolean }} [options] `ref: false`: the timer alone does not keep the process alive.
 * @returns {Promise<void>}
 */
export declare function waitAtMost(promise: Promise<unknown>, ms: number, { ref }?: {
    ref?: boolean;
}): Promise<void>;
export type ProgressSink = {
    /**
     * The largest value, in UTF-8 bytes of its JSON.
     */
    maxBytes: number;
    /**
     * The run has a new value: to write.
     */
    set: (job: RunningJob) => void;
    /**
     * A value that is not JSON, or too large: dropped.
     */
    dropped: (job: RunningJob, error: unknown) => void;
};
/**
 * What setProgress() of a run does with a value.
 * @typedef {object} ProgressSink
 * @property {number} maxBytes The largest value, in UTF-8 bytes of its JSON.
 * @property {(job: RunningJob) => void} set The run has a new value: to write.
 * @property {(job: RunningJob, error: unknown) => void} dropped A value that is not JSON, or too large: dropped.
 */
/**
 * The context of a run, but its payload.
 * @param {RunningJob} job
 * @param {ProgressSink} progress
 * @param {import('./types.js').HandlerContext['forwardReply']} forwardReply Of the run (forward_reply.js).
 * @returns {import('./types.js').HandlerContext}
 */
export declare function contextOf(job: RunningJob, progress: ProgressSink, forwardReply: import('./types.js').HandlerContext['forwardReply']): import('./types.js').HandlerContext;
/**
 * @param {object} params
 * @param {import('./store/store.js').Store} params.store
 * @param {import('./defaults.js').ResolvedDefaults} params.defaults
 * @param {import('./types.js').Logger | undefined} params.logger
 * @param {(event: import('./types.js').EmittedEvent) => void} params.emit
 * @param {(operation: string, error: unknown) => void} params.reportError
 * @param {(lane: string) => void} params.onReplyAdded A reply job of the lane was added: its commit is to come.
 * @param {(lane: string) => void} params.onForwarded The next job of a forward, of the lane, committed.
 * @param {number} params.maxPayloadBytes Of the instance: the largest result of a run that holds an address.
 * @param {number} params.maxProgressBytes Of the instance: the largest progress value.
 * @param {import('./progress.js').ProgressWriter} params.progressWriter
 * @param {{ completed: number, retried: number, failed: number }} params.counts The results, counted for drain().
 * @param {{ leaseMs: number, maxFinalizingMs: number }} params.timings
 * @param {() => import('./runner.js').RunnerState} params.state
 * @param {import('./failure_lanes.js').FailureLanes} params.failureLanes
 * @param {(key: string, delayMs: number) => void} params.armRateWake The timer of a rate key with a job blocked on it.
 * @param {(entry: HandlerEntry, now?: number) => void} params.wakeAfterRates Its local rate limits that admit no start
 *     at `now` (µs; default: now): a wake of their lanes when one may start.
 * @param {import('./hint_channel.js').HintChannel} params.hintChannel
 * @param {() => void} [params.onEndsDeferred] Ends of jobs of scheduled times were stored for the sweep: their
 *     schedule's row was held (store/schedule_ends.js).
 * @returns {JobRuns}
 */
export declare function createJobRuns({ store, defaults, logger, emit, reportError, onReplyAdded, onForwarded, maxPayloadBytes, maxProgressBytes, progressWriter, counts, timings: t, state, failureLanes, armRateWake, wakeAfterRates, hintChannel, onEndsDeferred, }: {
    store: import('./store/store.js').Store;
    defaults: import('./defaults.js').ResolvedDefaults;
    logger: import('./types.js').Logger | undefined;
    emit: (event: import('./types.js').EmittedEvent) => void;
    reportError: (operation: string, error: unknown) => void;
    onReplyAdded: (lane: string) => void;
    onForwarded: (lane: string) => void;
    maxPayloadBytes: number;
    maxProgressBytes: number;
    progressWriter: import('./progress.js').ProgressWriter;
    counts: {
        completed: number;
        retried: number;
        failed: number;
    };
    timings: {
        leaseMs: number;
        maxFinalizingMs: number;
    };
    state: () => import('./runner.js').RunnerState;
    failureLanes: import('./failure_lanes.js').FailureLanes;
    armRateWake: (key: string, delayMs: number) => void;
    wakeAfterRates: (entry: HandlerEntry, now?: number) => void;
    hintChannel: import('./hint_channel.js').HintChannel;
    onEndsDeferred?: () => void;
}): JobRuns;
