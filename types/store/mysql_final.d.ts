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
 * Deletes the slots of completed jobs. Those that a turn took are known (mysql_turns.js): by primary key, in the order
 * in which the claims and the turns insert slots, so that neither waits for the other in a circle. The others by the
 * index of the job: to delete many of the slots, a scan of the table would wait for the slots that others hold.
 * MariaDB too.
 * @param {Executor} executor
 * @param {string} p
 * @param {readonly import('./store.js').FinishedJob[]} jobs
 * @returns {Promise<void>}
 */
export declare function deleteSlots(executor: Executor, p: string, jobs: readonly import('./store.js').FinishedJob[]): Promise<void>;
/**
 * The jobs are done: completed until their retention ends, with their payloads; their keys are freed. One
 * transaction for many jobs: one commit. With replies: their addresses locked by their lock tokens, the completion,
 * the `last_error` of the invalid results, then the reply jobs (reply_payload.js `completeWithReplies`).
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {import('./store.js').FinishedJob[]} jobs In the order of their ids.
 * @returns {Promise<import('../reply_payload.js').CompleteResult>}
 */
export declare function completeJobs(executor: Executor, p: string, jobs: import('./store.js').FinishedJob[]): Promise<import('../reply_payload.js').CompleteResult>;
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
 * run. A part that the read misses (a row of a transaction that commits after it) runs at the next recovery.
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
 * max of its oldest blocked job. The jobs of paused lanes stay blocked, and take no room: they are not read. A read
 * first; the writes in a transaction, only when a key has room.
 * @param {Executor} executor
 * @param {string} p
 * @param {string[]} keys
 * @param {{ inTransaction?: <T>(func: (executor: Executor) => Promise<T>) => Promise<T>,
 *     paused?: readonly string[] | null }} [options] `inTransaction` runs the writes; default: on `executor`, which is
 *     in a transaction already. `paused`: the paused lanes of the last probe (`pausedFilter`); null: none seen.
 * @returns {Promise<string[]>} The lanes of the jobs that it made pending.
 */
export declare function unblock(executor: Executor, p: string, keys: string[], { inTransaction, paused }?: {
    inTransaction?: <T>(func: (executor: Executor) => Promise<T>) => Promise<T>;
    paused?: readonly string[] | null;
}): Promise<string[]>;
export type UnblockBeside = (keys: string[]) => Promise<{
    lanes: string[];
    waits: import('./postgres_final.js').RateUnblock[];
}>;
export type RateLine = {
    key: string;
    lane: string | null;
};
/**
 * @typedef {(keys: string[]) => Promise<{ lanes: string[], waits: import('./postgres_final.js').RateUnblock[] }>
 *     } UnblockBeside
 */
/**
 * The jobs blocked on a rate key, as a read of an unblock takes them: all, or those of one lane without turns. A job of
 * a lane with turns is blocked from its enqueue, and is often the oldest: its turns start it. MariaDB too.
 * @typedef {{ key: string, lane: string | null }} RateLine
 * @param {string} p
 * @param {RateLine} line
 * @returns {{ index: string, where: string, params: string[] }} On `j`; its order: `run_at, id`.
 */
export declare const rateLine: (p: string, { key, lane }: RateLine) => {
    index: string;
    where: string;
    params: string[];
};
/**
 * Makes the jobs blocked on the rate keys pending again, the oldest first: on each key, as many as its quota allows
 * now, each job by its own settings (gcra.js, `admitQueue`), at most RATE_UNBLOCK_BATCH. It does not take the quota:
 * the claim does, and blocks again a job that another one got ahead of. The jobs of paused lanes stay blocked: they
 * are not read. A read of the oldest blocked job of each key,
 * with the debt of the key: by its settings, `most` jobs fit. Then, only when a job may start, a transaction: the
 * `most + 1` oldest jobs of the key, locked, and the update of the prefix that fits. So the reads are as long as the
 * prefix, not as the queue. A job of other settings after the first `most` waits for the next unblock, at once, like
 * the one after a full batch.
 * @param {Executor} executor
 * @param {string} p
 * @param {string[]} keys
 * @param {import('./postgres_final.js').RateUnblockOptions & { lines?: RateLine[] | null }} [options]
 *     `lines`: instead of the keys, those of the lanes beside turns.
 * @returns {Promise<{ lanes: string[], waits: import('./postgres_final.js').RateUnblock[] }>} The lanes of the jobs
 *     that it made pending; the keys on which it found blocked jobs.
 */
export declare function unblockRates(executor: Executor, p: string, keys: string[], options?: import('./postgres_final.js').RateUnblockOptions & {
    lines?: RateLine[] | null;
}): Promise<{
    lanes: string[];
    waits: import('./postgres_final.js').RateUnblock[];
}>;
/**
 * Deletes the ended lingers, and the slots without their running job (from a manual change, or old code). Then
 * unblocks the jobs blocked on keys with room: a release that ended in a linger, or a process that stopped before its
 * unblock; and the jobs blocked on rate keys whose next start is due: a process that stopped with its timer.
 * @param {Executor} executor
 * @param {string} p
 * @param {number} limit
 * @param {import('./store.js').SweepParts & { unblockBeside?: UnblockBeside }} parts The parts to run:
 *     those that the read of the recovery found work for (readRecoveryWork). A part left out counts 0.
 *     `unblockBeside`: in a process with turns, unblocks only the lanes without them (mysql_turns.js).
 * @returns {Promise<import('./store.js').SweepResult>}
 */
export declare function sweepSlots(executor: Executor, p: string, limit: number, parts: import('./store.js').SweepParts & {
    unblockBeside?: UnblockBeside;
}): Promise<import('./store.js').SweepResult>;
/**
 * Deletes a batch of rows of rate keys whose tat passed: such a key has its full quota, as without a row. Not those
 * that a claim or a turn holds.
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {number} limit
 * @returns {Promise<number>} The deleted rows.
 */
export declare const deleteIdleRateKeys: (executor: Executor, p: string, limit: number) => Promise<number>;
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
