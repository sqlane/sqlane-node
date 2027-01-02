export type Executor = import('../types.js').Executor;
export type OwnedJob = import('./store.js').OwnedJob;
export type FailureJobResult = import('./store.js').FailureJobResult;
export type FailResult = import('./store.js').FailResult;
/**
 * Renews the leases of the jobs that the process runs. A row locked by another transaction is skipped: it does not
 * block the others.
 * @param {Executor} executor
 * @param {string} p
 * @param {OwnedJob[]} jobs
 * @param {number} leaseMs
 * @returns {Promise<Set<string>>} The ids whose lease was renewed.
 */
export declare function renewLeases(executor: Executor, p: string, jobs: OwnedJob[], leaseMs: number): Promise<Set<string>>;
/**
 * Marks a timeout: the job stays running until its handler settles (`stuck` in the stats).
 * @param {Executor} executor
 * @param {string} p
 * @param {OwnedJob} job
 * @returns {Promise<boolean>} False: the lease was lost.
 */
export declare function markTimedOut(executor: Executor, p: string, job: OwnedJob): Promise<boolean>;
/**
 * The reply of a completion was refused in mode `'none'`: the transaction rolls back, and the completion runs again
 * with a savepoint per reply.
 */
export declare class RepliesRefusedError extends Error {
    /** @param {unknown} cause */
    constructor(cause: unknown);
}
/**
 * The jobs are done: completed until their retention ends, with their payloads; their slots are freed. Jobs without
 * a `reply`: one statement, on the pool. With replies (in a transaction): their addresses locked by their lock
 * tokens, the completion, the `last_error` of the invalid results, then the reply jobs (reply_payload.js
 * `completeWithReplies`).
 * @param {Executor} executor
 * @param {string} p
 * @param {import('./store.js').FinishedJob[]} jobs In the order of their ids.
 * @param {{ savepoints?: 'none' | 'each' }} [options] Of the replies: `'none'` (default): no savepoint; a refused
 *     reply throws RepliesRefusedError, and the transaction can only roll back. `'each'`: a savepoint per reply,
 *     after a refusal in mode `'none'`.
 * @returns {Promise<import('../reply_payload.js').CompleteResult>}
 */
export declare function completeJobs(executor: Executor, p: string, jobs: import('./store.js').FinishedJob[], { savepoints }?: {
    savepoints?: 'none' | 'each';
}): Promise<import('../reply_payload.js').CompleteResult>;
/**
 * The attempt failed: pending again after the delay, one more attempt used; its slots are freed.
 * @param {Executor} executor
 * @param {string} p
 * @param {OwnedJob} job
 * @param {{ delayMs: number, error: import('../error_json.js').ErrorJson }} params
 * @returns {Promise<boolean>} False: no change.
 */
export declare function retryJob(executor: Executor, p: string, job: OwnedJob, { delayMs, error }: {
    delayMs: number;
    error: import('../error_json.js').ErrorJson;
}): Promise<boolean>;
/**
 * The job fails for good: failed until its retention ends, with its payload; its slots are freed; its failure job,
 * then its reply (with `params.reply`, when it holds an address) are added in the same transaction.
 * @param {Executor} executor
 * @param {string} p
 * @param {OwnedJob} job
 * @param {import('./store.js').FailParams} params
 * @returns {Promise<FailResult>}
 */
export declare function failJob(executor: Executor, p: string, job: OwnedJob, params: import('./store.js').FailParams): Promise<FailResult>;
/**
 * Locks the job by its lock token, without its payload: the start of a forward.
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {OwnedJob} job
 * @returns {Promise<string | null | undefined>} Its `reply_lane`; undefined: the run no longer owns it.
 */
export declare function lockOwned(executor: Executor, p: string, job: OwnedJob): Promise<string | null | undefined>;
/**
 * The forward of a run's job: the next job, and the job's address moved to it (reply_payload.js
 * `forwardWithAddress`). Call it in a transaction of its own.
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {OwnedJob} job
 * @param {{ nextJob: import('../new_job.js').NewJob, beforeCommit: () => void }} params
 * @returns {Promise<import('../reply_payload.js').ForwardResult>}
 */
export declare function forwardJob(executor: Executor, p: string, job: OwnedJob, { nextJob, beforeCommit }: {
    nextJob: import('../new_job.js').NewJob;
    beforeCommit: () => void;
}): Promise<import('../reply_payload.js').ForwardResult>;
/**
 * The job is released, without an attempt used: pending again after the delay.
 * @param {Executor} executor
 * @param {string} p
 * @param {OwnedJob} job
 * @param {{ delayMs: number, lingerMs: number }} params lingerMs: its slots stay held this long (its handler still
 *     runs); 0: they are freed.
 * @returns {Promise<boolean>} False: no change.
 */
export declare function releaseJob(executor: Executor, p: string, job: OwnedJob, { delayMs, lingerMs }: {
    delayMs: number;
    lingerMs: number;
}): Promise<boolean>;
/**
 * The handler threw a RateLimitedError on rate keys of the job: the tat of each moves to `now + retryAfter + τ` at the
 * least (its next start at `now + retryAfter`, then one per per / max), by the settings of the job; a missing row is
 * created. The job is blocked on the first key, without an attempt used, and its slots are freed. The order of the
 * locks of a claim: the job, the rows of the keys in their order, then the slots.
 * @param {Executor} executor
 * @param {string} p
 * @param {OwnedJob} job
 * @param {import('./store.js').RateLimitedParams} params
 * @returns {Promise<import('./store.js').RateLimitedResult>}
 */
export declare function rateLimited(executor: Executor, p: string, job: OwnedJob, { limits, retryAfterMs, error }: import('./store.js').RateLimitedParams): Promise<import('./store.js').RateLimitedResult>;
/**
 * The work of the stall recovery, in one read with no lock: the running jobs whose lease ended, the oldest first (a
 * row each, none: one row with null ids), and on each row whether there are ended lingers, orphan slots, blocked jobs
 * and rows of rate keys whose tat passed. So an idle recovery costs one statement: the parts with nothing to do do not
 * run. A part that the read misses (a row of a transaction that commits after it) runs at the next recovery. The
 * times compare with the start of the statement, not with clock_timestamp(): a stable value is an index condition, so
 * the read finds the stale jobs and the rate rows in their index instead of reading all running jobs and all rate
 * rows (the lingers have no index on their time: the same, for one clock). The recovery of a job checks its lease
 * again, with the clock.
 * @param {Executor} executor
 * @param {string} p
 * @param {number} limit Of the stale jobs.
 * @returns {Promise<readonly Record<string, unknown>[]>} id, lane, fair_group, and the parts:
 *     lingers, orphans, blocked, idle_rate_keys, job_ends (0 or 1).
 */
export declare function readRecoveryWork(executor: Executor, p: string, limit: number): Promise<readonly Record<string, unknown>[]>;
/**
 * A running job whose lease ended: one more stall, pending again after C × 2^stalls (at most 1 h). Its slots linger
 * for one lease: its old handler may still run. Past its maxStalls, it keeps its due time (due at once), and its next
 * claim fails it, without its limits: in a process that adds its lane, by the definition there (docs/design.md › Leases
 * and stalls).
 * @param {Executor} executor
 * @param {string} p
 * @param {string} id
 * @param {{ leaseMs: number, stallDelayMs: number }} params `stallDelayMs`: the delay of a first stall.
 * @returns {Promise<import('./store.js').StaleJobResult>} `result` null: not stale (any more).
 */
export declare function recoverStaleJob(executor: Executor, p: string, id: string, { leaseMs, stallDelayMs }: {
    leaseMs: number;
    stallDelayMs: number;
}): Promise<import('./store.js').StaleJobResult>;
/**
 * Makes the jobs blocked on the keys pending again, the oldest first: on each key, as many as it has room for, by the
 * max of its oldest blocked job. The jobs of paused lanes stay blocked, and take no room: they are not read. One
 * statement.
 * @param {Executor} executor
 * @param {string} p
 * @param {string[]} keys
 * @param {readonly string[]} [turnLanes] Their jobs stay: their turns take them.
 * @returns {Promise<string[]>} The lanes of the jobs that it made pending.
 */
export declare function unblock(executor: Executor, p: string, keys: string[], turnLanes?: readonly string[]): Promise<string[]>;
export type RateUnblock = import('../gcra.js').RateWait & {
    unblocked: number;
    debtUs: number | null;
    left: boolean;
};
export type RateUnblockOptions = {
    /**
     * MySQL and MariaDB: runs the
     * writes, after the read.
     */
    inTransaction?: <T>(func: (executor: Executor) => Promise<T>) => Promise<T>;
    /**
     * The least debt of some keys (µs): the jobs that an earlier unblock made
     * pending, not claimed yet.
     */
    floors?: Map<string, number>;
    /**
     * MySQL and MariaDB: the paused lanes of the last probe
     * (`pausedFilter`); null: none seen. PostgreSQL filters in SQL.
     */
    paused?: readonly string[] | null;
};
/**
 * A rate key after an unblock that found blocked jobs on it: when the next unblock is due (`nextUnblockMs`), the jobs
 * that the unblock made pending, the debt of the key after them (null: none), and whether blocked jobs are left (else
 * the next unblock is a check).
 * @typedef {import('../gcra.js').RateWait & { unblocked: number, debtUs: number | null, left: boolean }} RateUnblock
 */
/**
 * @typedef {object} RateUnblockOptions
 * @property {<T>(func: (executor: Executor) => Promise<T>) => Promise<T>} [inTransaction] MySQL and MariaDB: runs the
 *     writes, after the read.
 * @property {Map<string, number>} [floors] The least debt of some keys (µs): the jobs that an earlier unblock made
 *     pending, not claimed yet.
 * @property {readonly string[] | null} [paused] MySQL and MariaDB: the paused lanes of the last probe
 *     (`pausedFilter`); null: none seen. PostgreSQL filters in SQL.
 */
/**
 * Makes the jobs blocked on the rate keys pending again, the oldest first: on each key, as many as its quota allows
 * now, each job by its own settings (gcra.js, `admitQueue`), at most RATE_UNBLOCK_BATCH. It does not take the quota:
 * the claim does, and blocks again a job that another one got ahead of. The jobs of paused lanes stay blocked: they
 * are not read. One statement.
 * @param {Executor} executor
 * @param {string} p
 * @param {string[]} keys
 * @param {RateUnblockOptions} [options]
 * @returns {Promise<{ lanes: string[], waits: RateUnblock[] }>} The lanes of the jobs that it made pending; the keys
 *     on which it found blocked jobs.
 */
export declare function unblockRates(executor: Executor, p: string, keys: string[], { floors }?: RateUnblockOptions): Promise<{
    lanes: string[];
    waits: RateUnblock[];
}>;
/**
 * Deletes the ended lingers, and the slots without their running job (from a manual change, or old code). Then
 * unblocks the jobs blocked on keys with room: a release that ended in a linger, or a process that stopped before its
 * unblock; and the jobs blocked on rate keys whose next start is due: a process that stopped with its timer.
 * @param {Executor} executor
 * @param {string} p
 * @param {number} limit
 * @param {import('./store.js').SweepParts} parts The parts to run: those that the read of the recovery
 *     found work for (readRecoveryWork). A part left out counts 0.
 * @returns {Promise<import('./store.js').SweepResult>}
 */
export declare function sweepSlots(executor: Executor, p: string, limit: number, parts: import('./store.js').SweepParts): Promise<import('./store.js').SweepResult>;
/**
 * Deletes a batch of rows of rate keys whose tat passed: such a key has its full quota, as without a row. SKIP LOCKED:
 * a claim holds the rows of its keys.
 * @param {Executor} executor
 * @param {string} p
 * @param {number} limit
 * @returns {Promise<number>} The deleted rows.
 */
export declare function deleteIdleRateKeys(executor: Executor, p: string, limit: number): Promise<number>;
/**
 * Deletes a batch of completed and failed jobs whose retention ended, with their payloads, reply addresses and
 * progress: no reply. SKIP LOCKED: processes share the work.
 * @param {Executor} executor
 * @param {string} p
 * @param {number} limit
 * @returns {Promise<number>} The deleted jobs.
 */
export declare function deleteExpiredJobs(executor: Executor, p: string, limit: number): Promise<number>;
/**
 * For drain({ includeDelayed }): the pending jobs of the lanes are due now, but those of the paused lanes.
 * @param {Executor} executor
 * @param {string} p
 * @param {string[]} lanes
 * @returns {Promise<void>}
 */
export declare function makeDue(executor: Executor, p: string, lanes: string[]): Promise<void>;
/**
 * The counts per lane, for alerts such as "queue stuck". It reads every row kept, of every status.
 * @param {Executor} executor
 * @param {string} p
 * @param {string} [source] A FROM item with the columns of the jobs (`shownJobs`).
 * @param {unknown[]} [params] Of the source.
 * @returns {Promise<import('./store.js').LaneCounts[]>}
 */
export declare function getStats(executor: Executor, p: string, source?: string, params?: unknown[]): Promise<import('./store.js').LaneCounts[]>;
