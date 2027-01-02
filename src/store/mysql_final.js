// The final writes on MySQL: lease renewal, complete, retry, fail, release, stall recovery, sweeps. Each write of a
// job checks its lock token: a process that lost the lease changes nothing. Each runs in a queue transaction.
import {
    admitQueue, allowanceUs, incrementUs, nextUnblockMs, RATE_UNBLOCK_BATCH, toleranceUs, waitMsOf, waitUs as keyWaitUs,
} from '../gcra.js';
import { isRateKey } from '../rate_keys.js';
import { isTransientDbError } from '../transient_error.js';
import { STALLED_ERROR } from '../error_json.js';
import { stallDelay } from '../lease_timings.js';
import { notPaused, pausedFilter } from './pauses.js';
import { createMonotonicUlid } from '../ulid.js';
import { insertJobsMysql } from './mysql_enqueue.js';
import { insertReplyJobs, lockAddresses, moveAddress } from './mysql_replies.js';
import { addReplies, completeWithReplies, forwardWithAddress, jobEndsOf } from '../reply_payload.js';
import { deleteIdleRows, rateLimitsTable } from './mysql_worker.js';
import { deleteEndedUnfinished } from './schedule_unfinished.js';
import { endFailed, scheduledJobsOf, writeEnds } from './schedule_ends.js';

/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {import('./store.js').OwnedJob} OwnedJob */
/** @typedef {import('./store.js').FailureJobResult} FailureJobResult */
/** @typedef {import('./store.js').FailResult} FailResult */

const NOW = 'UTC_TIMESTAMP(3)';
/** The clock of the rate keys: µs */
const NOW_US = 'UTC_TIMESTAMP(6)';
const HELD = `(s.held_until IS NULL OR s.held_until >= ${NOW})`;
const CLEAR_LOCK = 'lock_token = NULL, locked_by = NULL, locked_until = NULL, timed_out_at = NULL';
const enqueueToken = createMonotonicUlid();
const replyJobId = createMonotonicUlid();

/**
 * @param {number} count
 * @returns {string}
 */
function placeholders(count) {
    return Array.from({ length: count }, () => '?').join(', ');
}

/**
 * Renews the leases of the jobs that the process runs. A row locked by another transaction is skipped: it does not
 * block the others.
 * @param {Executor} executor
 * @param {string} p
 * @param {OwnedJob[]} jobs
 * @param {number} leaseMs
 * @returns {Promise<Set<string>>} The ids whose lease was renewed.
 */
export async function renewLeases(executor, p, jobs, leaseMs) {
    if (!jobs.length) {
        return new Set();
    }

    const rows = await executor.query(`
        SELECT id FROM ${p}jobs FORCE INDEX (PRIMARY)
         WHERE id IN (${placeholders(jobs.length)}) AND (id, lock_token) IN (${jobs.map(() => '(?, ?)').join(', ')})
           AND status = 'running'
           FOR UPDATE SKIP LOCKED
    `, [...jobs.map(job => job.id), ...jobs.flatMap(job => [job.id, job.lockToken])]);
    const ids = rows.map(row => String(row.id));

    if (ids.length) {
        await executor.run(`
            UPDATE ${p}jobs SET locked_until = ${NOW} + INTERVAL ? MICROSECOND WHERE id IN (${placeholders(ids.length)})
        `, [leaseMs * 1000, ...ids]);
    }

    return new Set(ids);
}

/**
 * Marks a timeout: the job stays running until its handler settles (`stuck` in the stats).
 * @param {Executor} executor
 * @param {string} p
 * @param {OwnedJob} job
 * @returns {Promise<boolean>} False: the lease was lost.
 */
export async function markTimedOut(executor, p, job) {
    return await executor.run(`
        UPDATE ${p}jobs SET timed_out_at = ${NOW}, updated_at = ${NOW} WHERE id = ? AND lock_token = ?
    `, [job.id, job.lockToken]) > 0;
}

/**
 * @param {Executor} executor
 * @param {string} p
 * @param {OwnedJob} job
 * @returns {Promise<void>}
 */
async function deleteHolds(executor, p, job) {
    await executor.run(`DELETE FROM ${p}concurrency_slots WHERE job_id = ? AND lock_token = ?`, [job.id, job.lockToken]);
}

/**
 * @param {Executor} executor
 * @param {string} p
 * @param {OwnedJob} job
 * @param {number} lingerMs The slots stay held this long. 0: deleted.
 * @returns {Promise<void>}
 */
async function lingerHolds(executor, p, job, lingerMs) {
    if (lingerMs <= 0) {
        await deleteHolds(executor, p, job);

        return;
    }

    await executor.run(`
        UPDATE ${p}concurrency_slots SET held_until = ${NOW} + INTERVAL ? MICROSECOND
         WHERE job_id = ? AND lock_token = ? AND held_until IS NULL
    `, [lingerMs * 1000, job.id, job.lockToken]);
}

/**
 * The ends of the jobs of scheduled times among the completed ones (schedule_ends.js): their schedules' rows locked
 * `SKIP LOCKED` and written, the others stored for the sweep. Jobs without a scheduled time: no statement.
 * @param {Executor} executor In the transaction of the completion.
 * @param {string} p
 * @param {string[]} ids The ids of the completion.
 * @param {number} changed The jobs that it completed: all of them, or a lease was lost (then only the jobs completed
 *     now have an end: a completion again is the same end).
 * @returns {Promise<number>} The ends stored for the sweep.
 */
async function endCompleted(executor, p, ids, changed) {
    let scheduled = scheduledJobsOf(ids);

    if (!scheduled.length) {
        return 0;
    }

    if (changed < ids.length) {
        const rows = await executor.query(`
            SELECT id FROM ${p}jobs WHERE id IN (${placeholders(scheduled.length)}) AND status = 'completed'
        `, scheduled.map(job => job.jobId));
        const completed = new Set(rows.map(row => String(row.id)));

        scheduled = scheduled.filter(job => completed.has(job.jobId));
    }

    const { deferred } = await writeEnds({ executor, family: 'mysql', p }, scheduled.map(job => Object.assign(job, {
        outcome: /** @type {const} */ ('completed'), errorJson: null, errorFromJob: true,
    })), { exact: false });

    return deferred;
}

/**
 * @param {import('./store.js').FinishedJob} job
 * @returns {boolean} All its slots are known.
 */
const hasKnownSlots = job => Boolean(job.limits?.every(({ slot }) => slot !== undefined));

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
export async function deleteSlots(executor, p, jobs) {
    const withKeys = jobs.filter(job => job.limits?.length);
    const known = withKeys.filter(hasKnownSlots);
    const others = withKeys.filter(job => !hasKnownSlots(job));

    if (known.length) {
        const slots = known.flatMap(({ lockToken, limits }) => (limits ?? []).map(
            ({ key, slot }) => ({ key, slot: Number(slot), lockToken })))
            .toSorted((a, b) => (a.key === b.key ? a.slot - b.slot : Number(a.key > b.key) - Number(a.key < b.key)));

        // The range on the primary key; then each slot with its own token: that of a lost lease may have another
        // holder, also one of this call
        await executor.run(`
            DELETE s FROM ${p}concurrency_slots s FORCE INDEX (PRIMARY)
             WHERE (s.limit_key, s.slot) IN (${slots.map(() => '(?, ?)').join(', ')})
               AND (s.limit_key, s.slot, s.lock_token) IN (${slots.map(() => '(?, ?, ?)').join(', ')})
        `, [
            ...slots.flatMap(({ key, slot }) => [key, slot]),
            ...slots.flatMap(({ key, slot, lockToken }) => [key, slot, lockToken]),
        ]);
    }

    if (others.length) {
        await executor.run(`
            DELETE s FROM ${p}concurrency_slots s FORCE INDEX (${p}concurrency_slots_job_id)
             WHERE s.job_id IN (${placeholders(others.length)})
               AND (s.job_id, s.lock_token) IN (${others.map(() => '(?, ?)').join(', ')})
        `, [...others.map(job => job.id), ...others.flatMap(job => [job.id, job.lockToken])]);
    }
}

/**
 * The jobs are done: completed until their retention ends, with their payloads; their keys are freed.
 * @param {Executor} executor
 * @param {string} p
 * @param {import('./store.js').FinishedJob[]} jobs
 * @param {{ deferred: number }} ends Counts the ends of jobs of scheduled times stored for the sweep.
 * @returns {Promise<number>} The jobs that this call completed: the others lost their lease, or an earlier try
 *     committed.
 */
async function completeOwned(executor, p, jobs, ends) {
    const ids = jobs.map(job => job.id);
    // `id IN`: the range on the primary key; the pairs check the lock tokens
    const changed = await executor.run(`
        UPDATE ${p}jobs
           SET status = 'completed', attempts = attempts + 1, finished_at = ${NOW},
               expires_at = ${NOW} + INTERVAL completed_retention_ms * 1000 MICROSECOND, ${CLEAR_LOCK},
               updated_at = ${NOW}
         WHERE id IN (${placeholders(ids.length)}) AND (id, lock_token) IN (${jobs.map(() => '(?, ?)').join(', ')})
    `, [...ids, ...jobs.flatMap(job => [job.id, job.lockToken])]);

    // A job of a schedule: its row of an unfinished job goes
    await deleteEndedUnfinished(executor, 'mysql', p, ids);
    // A job of a scheduled time: its end, to its schedule's row unless another transaction holds it
    ends.deferred += await endCompleted(executor, p, ids, changed);

    await deleteSlots(executor, p, jobs);

    return changed;
}

/**
 * The jobs are done: completed until their retention ends, with their payloads; their keys are freed. One
 * transaction for many jobs: one commit. With replies: their addresses locked by their lock tokens, the completion,
 * the `last_error` of the invalid results, then the reply jobs (reply_payload.js `completeWithReplies`).
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {import('./store.js').FinishedJob[]} jobs In the order of their ids.
 * @returns {Promise<import('../reply_payload.js').CompleteResult>}
 */
export async function completeJobs(executor, p, jobs) {
    const ends = { deferred: 0 };

    if (!jobs.some(job => job.reply)) {
        const changed = await completeOwned(executor, p, jobs, ends);

        return { changed, replies: new Map(), ...ends.deferred && { deferredEnds: ends.deferred } };
    }

    const result = await completeWithReplies(jobs, {
        lockAddresses: filter => lockAddresses(executor, p, filter),
        complete: owned => completeOwned(executor, p, owned, ends),
        setLastErrors: async (errors) => {
            await executor.run(`
                UPDATE ${p}jobs
                   SET last_error = CASE id ${errors.map(() => 'WHEN ? THEN ?').join(' ')} END
                 WHERE id IN (${placeholders(errors.length)})
            `, [...errors.flatMap(error => [error.id, error.errorJson]), ...errors.map(error => error.id)]);
        },
        insert: replies => insertReplyJobs(executor, p, replies, { enqueueToken: enqueueToken(), updateAddress: true }),
        newId: replyJobId,
    });

    return { ...result, ...ends.deferred && { deferredEnds: ends.deferred } };
}

/**
 * The attempt failed: pending again after the delay, one more attempt used; its slots are freed.
 * @param {Executor} executor
 * @param {string} p
 * @param {OwnedJob} job
 * @param {{ delayMs: number, error: import('../error_json.js').ErrorJson }} params
 * @returns {Promise<boolean>} False: no change.
 */
export async function retryJob(executor, p, job, { delayMs, error }) {
    const changed = await executor.run(`
        UPDATE ${p}jobs
           SET status = 'pending', run_at = ${NOW} + INTERVAL ? MICROSECOND, attempts = attempts + 1, ${CLEAR_LOCK},
               last_error = ?, updated_at = ${NOW}
         WHERE id = ? AND lock_token = ?
    `, [delayMs * 1000, JSON.stringify(error), job.id, job.lockToken]);

    await deleteHolds(executor, p, job);

    return changed > 0;
}

/**
 * Adds the failure job of a job that this transaction failed, under a savepoint: if the database refuses it, the job
 * still fails, without it.
 * @param {Executor} executor
 * @param {string} p
 * @param {Record<string, unknown>} row The failed job, read in this transaction.
 * @param {import('./store.js').FailParams} params
 * @returns {Promise<FailureJobResult | null>} Null: no failure lane.
 */
async function addFailureJob(executor, p, row, { error, failureJob }) {
    const failureLane = failureJob.lane;

    if (failureLane === null) {
        return null;
    }

    let newJob;

    try {
        newJob = failureJob.build({
            id: String(row.id),
            lane: String(row.lane),
            payload: row.payload === null ? null : JSON.parse(String(row.payload)),
            attempt: Number(row.attempts) + 1,
            maxAttempts: Number(row.max_attempts),
            error,
        });
    } catch (buildError) {
        return { notAdded: buildError, failureLane };
    }

    const token = enqueueToken();

    try {
        await insertJobsMysql(executor, p, [newJob], token);

        return { added: newJob };
    } catch (insertError) {
        // A deadlock rolls back the whole transaction: the write runs again
        if (isTransientDbError(insertError)) {
            throw insertError;
        }

        // MySQL rolls back only the failed statement: the job row can be there without its payload. No savepoint: some
        // drivers send every statement as a prepared statement (Prisma), and MySQL cannot prepare SAVEPOINT.
        await executor.run(`DELETE FROM ${p}jobs WHERE id = ? AND enqueue_token = ?`, [newJob.id, token]);

        return { notAdded: insertError, failureLane };
    }
}

/**
 * @param {Executor} executor
 * @param {string} p
 * @param {string} where The condition of the row, on `j`.
 * @param {unknown[]} params
 * @returns {Promise<Record<string, unknown> | undefined>} The job and its payload, locked; `reply_lane`: the lane of
 *     the address that it holds.
 */
async function lockJob(executor, p, where, params) {
    const [row] = await executor.query(`
        SELECT j.id, j.lane, j.attempts, j.max_attempts, j.reply_lane,
               CAST(pl.payload AS CHAR) AS payload
          FROM ${p}jobs j LEFT JOIN ${p}payloads pl ON pl.id = j.id
         WHERE ${where}
           FOR UPDATE OF j
    `, params);

    return row;
}

/**
 * The job fails for good: failed until its retention ends, with its payload; its slots are freed; its failure job,
 * then its reply (with `params.reply`, when it holds an address) are added in the same transaction.
 * @param {Executor} executor
 * @param {string} p
 * @param {OwnedJob} job
 * @param {import('./store.js').FailParams} params
 * @returns {Promise<FailResult>}
 */
export async function failJob(executor, p, job, params) {
    const row = await lockJob(executor, p, 'j.id = ? AND j.lock_token = ?', [job.id, job.lockToken]);

    if (!row) {
        return { changed: false, failureResult: null, replyResult: null };
    }

    const ends = await jobEndsOf(row, params.reply, ids => lockAddresses(executor, p, { ids }));

    await executor.run(`
        UPDATE ${p}jobs
           SET status = 'failed', ${params.attemptUsed ? 'attempts = attempts + 1, ' : ''}finished_at = ${NOW},
               expires_at = ${NOW} + INTERVAL failed_retention_ms * 1000 MICROSECOND, ${CLEAR_LOCK},
               last_error = ?, updated_at = ${NOW}
         WHERE id = ?
    `, [JSON.stringify(params.error), job.id]);
    await deleteHolds(executor, p, job);
    await deleteEndedUnfinished(executor, 'mysql', p, [job.id]);

    const { failedJobsInARow, deferred: endDeferred } = await endFailed(
        { executor, family: 'mysql', p }, job.id, params.error);
    const failureResult = await addFailureJob(executor, p, row, params);
    const replies = await addReplies(
        ends,
        added => insertReplyJobs(executor, p, added, { enqueueToken: enqueueToken(), updateAddress: true }),
        replyJobId,
    );

    return { changed: true, failureResult, replyResult: replies.get(job.id) ?? null,
        ...failedJobsInARow !== null && { failedJobsInARow }, ...endDeferred && { endDeferred } };
}

/**
 * Locks the job by its lock token, without its payload: the start of a forward.
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {OwnedJob} job
 * @returns {Promise<string | null | undefined>} Its `reply_lane`; undefined: the run no longer owns it.
 */
export async function lockOwned(executor, p, job) {
    const [row] = await executor.query(`
        SELECT id, reply_lane FROM ${p}jobs WHERE id = ? AND lock_token = ? FOR UPDATE
    `, [job.id, job.lockToken]);

    return row && (row.reply_lane === null || row.reply_lane === undefined ? null : String(row.reply_lane));
}

/**
 * The forward of a run's job: the next job, and the job's address moved to it (reply_payload.js
 * `forwardWithAddress`). Call it in a transaction of its own.
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {OwnedJob} job
 * @param {{ nextJob: import('../new_job.js').NewJob, beforeCommit: () => void }} params
 * @returns {Promise<import('../reply_payload.js').ForwardResult>}
 */
export function forwardJob(executor, p, job, { nextJob, beforeCommit }) {
    return forwardWithAddress(job, nextJob, {
        lockOwned: () => lockOwned(executor, p, job),
        lockAddresses: filter => lockAddresses(executor, p, filter),
        insert: async next => (await insertJobsMysql(executor, p, [next], enqueueToken())).has(next.id),
        moveAddress: nextJobId => moveAddress(executor, p, { jobId: job.id, nextJobId }),
        beforeCommit,
    });
}

/**
 * The job is released, without an attempt used: pending again after the delay.
 * @param {Executor} executor
 * @param {string} p
 * @param {OwnedJob} job
 * @param {{ delayMs: number, lingerMs: number }} params lingerMs: its slots stay held this long (its handler still
 *     runs); 0: they are freed.
 * @returns {Promise<boolean>} False: no change.
 */
export async function releaseJob(executor, p, job, { delayMs, lingerMs }) {
    const changed = await executor.run(`
        UPDATE ${p}jobs
           SET status = 'pending', run_at = ${NOW} + INTERVAL ? MICROSECOND, ${CLEAR_LOCK}, updated_at = ${NOW}
         WHERE id = ? AND lock_token = ?
    `, [delayMs * 1000, job.id, job.lockToken]);

    await lingerHolds(executor, p, job, lingerMs);

    return changed > 0;
}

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
export async function rateLimited(executor, p, job, { limits, retryAfterMs, error }) {
    const [owned] = await executor.query(`SELECT id FROM ${p}jobs WHERE id = ? AND lock_token = ? FOR UPDATE`, [
        job.id,
        job.lockToken,
    ]);

    if (!owned) {
        return { changed: false, delayMs: 0 };
    }

    const [first] = limits;

    // One row after the other, in the order of the keys
    await executor.run(`
        INSERT INTO ${p}rate_limits (limit_key, tat)
        VALUES ${limits.map(() => `(?, ${NOW_US} + INTERVAL ? MICROSECOND)`).join(', ')} AS new
        ON DUPLICATE KEY UPDATE tat = GREATEST(${p}rate_limits.tat, new.tat)
    `, limits.flatMap(limit => [limit.key, (retryAfterMs * 1000) + toleranceUs(limit)]));

    const [row] = await executor.query(`
        SELECT GREATEST(TIMESTAMPDIFF(MICROSECOND, ${NOW_US}, tat), 0) AS debt_us FROM ${p}rate_limits WHERE limit_key = ?
    `, [first.key]);

    await executor.run(`
        UPDATE ${p}jobs
           SET status = 'blocked', blocked_on = ?, ${CLEAR_LOCK}, last_error = ?, updated_at = ${NOW}
         WHERE id = ?
    `, [first.key, JSON.stringify(error), job.id]);
    await deleteHolds(executor, p, job);

    return { changed: true, delayMs: waitMsOf(keyWaitUs(Number(row.debt_us), first)) };
}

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
export async function readRecoveryWork(executor, p, limit) {
    return executor.query(`
        SELECT stale.id, stale.lane, stale.fair_group, parts.*
          FROM (
              SELECT EXISTS (SELECT 1 FROM ${p}concurrency_slots WHERE held_until < ${NOW}) AS lingers,
                     EXISTS (
                         SELECT 1 FROM ${p}concurrency_slots s
                          WHERE s.held_until IS NULL AND NOT EXISTS (
                              SELECT 1 FROM ${p}jobs j
                               WHERE j.id = s.job_id AND j.status = 'running' AND j.lock_token = s.lock_token
                          )
                     ) AS orphans,
                     EXISTS (SELECT 1 FROM ${p}jobs FORCE INDEX (${p}jobs_blocked) WHERE status = 'blocked') AS blocked,
                     EXISTS (SELECT 1 FROM ${p}rate_limits WHERE tat < ${NOW_US}) AS idle_rate_keys,
                     EXISTS (
                         -- Ends to fold, or orphans a day old to delete: young orphans (a schedule removed while its
                         -- job ended) wait without a sweep
                         SELECT 1 FROM ${p}schedule_job_ends e
                          WHERE e.ended_at < UTC_TIMESTAMP(3) - INTERVAL 1 DAY
                             OR EXISTS (SELECT 1 FROM ${p}schedules s WHERE s.lane = e.lane AND s.\`key\` = e.schedule_key)
                     ) AS job_ends
          ) AS parts
          LEFT JOIN (
              SELECT id, lane, locked_until, fair_group FROM ${p}jobs FORCE INDEX (${p}jobs_status_lane_run_at)
               WHERE status = 'running' AND locked_until < ${NOW}
               ORDER BY locked_until LIMIT ?
          ) AS stale ON TRUE
         ORDER BY stale.locked_until
    `, [limit]);
}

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
export async function recoverStaleJob(executor, p, id, { leaseMs, stallDelayMs }) {
    // The job row only: a stall adds no failure job, so it reads neither the payload nor the failure lane
    const [row] = await executor.query(`
        SELECT lock_token, attempts, stalls, max_stalls FROM ${p}jobs
         WHERE id = ? AND status = 'running' AND locked_until < ${NOW}
           FOR UPDATE
    `, [id]);

    if (!row) {
        return { result: null };
    }

    // Past its max: its due time stays, already passed, so its next claim comes in its place in line
    const delayMs = stallDelay(row, stallDelayMs);
    const nextRunAt = delayMs === null ? 'run_at' : `${NOW} + INTERVAL ? MICROSECOND`;

    await lingerHolds(executor, p, { id, lockToken: String(row.lock_token) }, leaseMs);
    await executor.run(`
        UPDATE ${p}jobs
           SET status = 'pending', run_at = ${nextRunAt}, stalls = stalls + 1, ${CLEAR_LOCK}, last_error = ?,
               updated_at = ${NOW}
         WHERE id = ?
    `, [...delayMs === null ? [] : [delayMs * 1000], JSON.stringify(STALLED_ERROR), id]);

    return { result: 'released', attempt: Number(row.attempts) + 1, delayMs: delayMs ?? 0 };
}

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
export async function unblock(executor, p, keys, { inTransaction = func => func(executor), paused = null } = {}) {
    const filter = pausedFilter(p, 'j.lane', paused);
    // The oldest blocked job of each key: its keys and maxes; and the held slots of the key
    /**
     * @param {string} column
     * @returns {string} Ordered by the whole prefix of `jobs_blocked`: else MySQL 8.4 sorts every blocked job of the
     *     key.
     */
    const ofOldest = column => `(
        SELECT CAST(j.${column} AS CHAR) FROM ${p}jobs j FORCE INDEX (${p}jobs_blocked)
         WHERE j.status = 'blocked' AND j.blocked_on = f.limit_key${filter.sql}
         ORDER BY j.status, j.blocked_on, j.run_at, j.id LIMIT 1
    )`;
    const heads = await executor.query(`
        SELECT h.limit_key, h.limit_keys, h.limit_maxes,
               (SELECT COUNT(*) FROM ${p}concurrency_slots s WHERE s.limit_key = h.limit_key AND ${HELD}) AS held
          FROM (
              SELECT f.limit_key, ${ofOldest('limit_keys')} AS limit_keys, ${ofOldest('limit_maxes')} AS limit_maxes
                FROM JSON_TABLE(?, '$[*]' COLUMNS (
                    limit_key VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin PATH '$'
                )) AS f
          ) AS h
         WHERE h.limit_keys IS NOT NULL
    `, [...filter.params, ...filter.params, JSON.stringify([...new Set(keys)])]);
    const rooms = heads.map((row) => {
        /** @type {string[]} */
        const limitKeys = JSON.parse(String(row.limit_keys));
        /** @type {number[]} */
        const maxes = JSON.parse(String(row.limit_maxes));
        const key = String(row.limit_key);

        return { key, room: maxes[limitKeys.indexOf(key)] - Number(row.held) };
    }).filter(({ room }) => room > 0);

    if (!rooms.length) {
        return [];
    }

    return inTransaction(transaction => unblockRooms(transaction, p, rooms, filter));
}

/**
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {{ key: string, room: number }[]} rooms
 * @param {{ sql: string, params: string[] }} filter Of the paused lanes (`pausedFilter`).
 * @returns {Promise<string[]>} The lanes of the jobs that it made pending.
 */
async function unblockRooms(executor, p, rooms, filter) {
    const picked = await executor.query(rooms.map(() => `(
        SELECT j.id, j.lane FROM ${p}jobs j FORCE INDEX (${p}jobs_blocked)
         WHERE j.status = 'blocked' AND j.blocked_on = ?${filter.sql} ORDER BY j.run_at, j.id LIMIT ?
           FOR UPDATE SKIP LOCKED
    )`).join(' UNION ALL '), rooms.flatMap(({ key, room }) => [key, ...filter.params, room]));

    if (!picked.length) {
        return [];
    }

    await executor.run(`
        UPDATE ${p}jobs SET status = 'pending', blocked_on = NULL, updated_at = ${NOW}
         WHERE id IN (${placeholders(picked.length)}) AND status = 'blocked'
    `, picked.map(row => String(row.id)));

    return [...new Set(picked.map(row => String(row.lane)))];
}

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
export const rateLine = (p, { key, lane }) => (lane === null
    ? { index: `${p}jobs_blocked`, where: 'j.status = \'blocked\' AND j.blocked_on = ?', params: [key] }
    : {
            index: `${p}jobs_places`,
            where: 'j.blocked_on = ? AND j.lane = ? AND j.fair_group IS NULL AND j.status = \'blocked\'',
            params: [key, lane],
        });

/**
 * The settings of a rate key in a row of a blocked job.
 * @param {string} key
 * @param {Record<string, unknown>} row
 * @returns {import('../rate_keys.js').GlobalRateLimit}
 */
function rateLimitOf(key, row) {
    return {
        key,
        max: Number(row.max_starts),
        per_us: Number(row.per_us),
        burst: Number(row.burst),
        cost: Number(row.cost),
    };
}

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
export async function unblockRates(executor, p, keys, options = {}) {
    const { inTransaction = func => func(executor), floors = new Map(), paused = null, lines = null } = options;
    const filter = pausedFilter(p, 'j.lane', paused);
    const read = (lines ?? [...new Set(keys)].map(key => ({ key, lane: null }))).map(line => rateLine(p, line));
    const heads = (await executor.query(read.map(({ index, where }, n) => `(
        SELECT ${n} AS n, j.blocked_on AS limit_key, e.max_starts, e.per_us, e.burst, e.cost,
               COALESCE((
                   SELECT GREATEST(TIMESTAMPDIFF(MICROSECOND, ${NOW_US}, r.tat), 0) FROM ${p}rate_limits r
                    WHERE r.limit_key = j.blocked_on
               ), 0) AS debt_us
          FROM ${p}jobs j FORCE INDEX (${index}), ${rateLimitsTable('j.rate_limits')}
         WHERE ${where} AND e.limit_key = j.blocked_on${filter.sql}
         ORDER BY j.run_at, j.id LIMIT 1
    )`).join(' UNION ALL '), read.flatMap(({ params }) => params.concat(filter.params)))).map((row) => {
        const key = String(row.limit_key);
        const head = rateLimitOf(key, row);
        const debtUs = Math.max(Number(row.debt_us), floors.get(key) ?? 0);
        const fit = Math.floor((allowanceUs(head) - debtUs) / incrementUs(head));

        return { n: Number(row.n), key, head, debtUs, most: Math.min(Math.max(fit, 0), RATE_UNBLOCK_BATCH) };
    });
    const open = heads.filter(({ most }) => most > 0).map(head => Object.assign(head, { line: read[head.n] }));
    const { lanes, admissions } = open.length
        ? await inTransaction(transaction => admitLocked(transaction, p, open, filter))
        : { lanes: [], admissions: new Map() };
    /** @type {import('./postgres_final.js').RateUnblock[]} */
    const waits = [];

    for (const { n, key, head, debtUs, most } of heads) {
        const admitted = most ? admissions.get(n) : admitQueue(debtUs, [head], 0);

        if (!admitted) {
            // Its jobs locked by another unblock, or no longer blocked: a check in a second
            waits.push({ key, delayMs: nextUnblockMs(0, false), unblocked: 0, debtUs: null, left: false });
            continue;
        }

        const { count, waitUs, left } = admitted;

        waits.push({
            key,
            delayMs: nextUnblockMs(waitUs ?? 0, left),
            unblocked: count,
            debtUs: count ? admitted.debtUs : null,
            left,
        });
    }

    return { lanes, waits };
}

/**
 * Locks the oldest blocked jobs of the keys, `most + 1` of each, and makes the prefix that fits pending.
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {{ n: number, line: ReturnType<typeof rateLine>, key: string, debtUs: number, most: number }[]} keys
 * @param {{ sql: string, params: string[] }} filter Of the paused lanes (`pausedFilter`).
 * @returns {Promise<{ lanes: string[], admissions: Map<number, import('../gcra.js').RateAdmission> }>} The lanes of the
 *     jobs that it made pending; the admission of each line with jobs locked, by its number.
 */
async function admitLocked(executor, p, keys, filter) {
    // OF j: MySQL does not lock the rows of a JSON_TABLE (ER_DUPLICATE_TABLE_LOCK)
    const rows = await executor.query(keys.map(({ n, line }) => `(
        SELECT ${n} AS n, j.blocked_on AS limit_key, j.id, j.lane,
               TIMESTAMPDIFF(MICROSECOND, '1970-01-01', j.run_at) AS run_at_us,
               e.max_starts, e.per_us, e.burst, e.cost
          FROM ${p}jobs j FORCE INDEX (${line.index}), ${rateLimitsTable('j.rate_limits')}
         WHERE ${line.where} AND e.limit_key = j.blocked_on${filter.sql}
         ORDER BY j.run_at, j.id LIMIT ?
           FOR UPDATE OF j SKIP LOCKED
    )`).join(' UNION ALL '), keys.flatMap(({ line, most }) => [...line.params, ...filter.params, most + 1]));
    /** @type {Map<number, Record<string, unknown>[]>} */
    const queues = new Map();

    for (const row of rows.toSorted((a, b) => Number(a.run_at_us) - Number(b.run_at_us)
        || (String(a.id) < String(b.id) ? -1 : 1))) {
        const n = Number(row.n);
        const queue = queues.get(n) ?? [];

        queue.push(row);
        queues.set(n, queue);
    }

    /** @type {Map<number, import('../gcra.js').RateAdmission>} */
    const admissions = new Map();
    /** @type {Record<string, unknown>[]} */
    const picked = [];

    for (const { n, key, debtUs, most } of keys) {
        const queue = queues.get(n) ?? [];

        if (queue.length) {
            const admitted = admitQueue(debtUs, queue.map(row => rateLimitOf(key, row)), most);

            admissions.set(n, admitted);
            picked.push(...queue.slice(0, admitted.count));
        }
    }

    if (picked.length) {
        await executor.run(`
            UPDATE ${p}jobs SET status = 'pending', blocked_on = NULL, updated_at = ${NOW}
             WHERE id IN (${placeholders(picked.length)}) AND status = 'blocked'
        `, picked.map(row => String(row.id)));
    }

    return { lanes: [...new Set(picked.map(row => String(row.lane)))], admissions };
}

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
export async function sweepSlots(executor, p, limit, parts) {
    // SKIP LOCKED, then by primary key: a DELETE that scans waits for the slots that claims and releases hold, while it
    // holds the lingers that it deleted, which they may wait for: a deadlock. A locked linger goes at the next sweep
    const ended = parts.lingers
        ? await executor.query(`
            SELECT limit_key, slot FROM ${p}concurrency_slots WHERE held_until < ${NOW}
             ORDER BY limit_key, slot LIMIT ? FOR UPDATE SKIP LOCKED
        `, [limit])
        : [];
    const lingers = ended.length
        ? await executor.run(`
            DELETE FROM ${p}concurrency_slots WHERE (limit_key, slot) IN (${ended.map(() => '(?, ?)').join(', ')})
        `, ended.flatMap(row => [String(row.limit_key), Number(row.slot)]))
        : 0;
    const orphanSlots = parts.orphans
        ? await executor.query(`
            SELECT s.limit_key, s.slot FROM ${p}concurrency_slots s
             WHERE s.held_until IS NULL AND NOT EXISTS (
                 SELECT 1 FROM ${p}jobs j
                  WHERE j.id = s.job_id AND j.status = 'running' AND j.lock_token = s.lock_token
             )
             LIMIT ?
        `, [limit])
        : [];
    const orphans = orphanSlots.length
        ? await executor.run(`
            DELETE s FROM ${p}concurrency_slots s LEFT JOIN ${p}jobs j
                ON j.id = s.job_id AND j.status = 'running' AND j.lock_token = s.lock_token
             WHERE (s.limit_key, s.slot) IN (${orphanSlots.map(() => '(?, ?)').join(', ')})
               AND s.held_until IS NULL AND j.id IS NULL
        `, orphanSlots.flatMap(row => [String(row.limit_key), Number(row.slot)]))
        : 0;
    let unblocked = 0;
    /** @type {import('../gcra.js').RateWait[]} */
    const rateWaits = [];

    if (!parts.blocked) {
        return { lingers, orphans, unblocked, rateWaits };
    }

    // The keys with blocked jobs, a batch at a time: a loose index scan of the blocked jobs
    for (let after = ''; ;) {
        // oxlint-disable-next-line no-await-in-loop -- batches one after the other
        const keys = (await executor.query(`
            SELECT blocked_on FROM ${p}jobs FORCE INDEX (${p}jobs_blocked)
             WHERE status = 'blocked' AND blocked_on > ?
             GROUP BY status, blocked_on ORDER BY status, blocked_on LIMIT ?
        `, [after, limit])).map(row => String(row.blocked_on));

        if (!keys.length) {
            break;
        }

        // oxlint-disable-next-line no-await-in-loop -- batches one after the other
        const beside = await parts.unblockBeside?.(keys);
        const rateKeys = beside ? [] : keys.filter(isRateKey);
        const slotKeys = beside ? [] : keys.filter(key => !isRateKey(key));

        unblocked += beside?.lanes.length ?? 0;
        rateWaits.push(...beside?.waits.filter(wait => wait.unblocked > 0) ?? []);

        // oxlint-disable-next-line no-await-in-loop -- batches one after the other
        unblocked += slotKeys.length ? (await unblock(executor, p, slotKeys)).length : 0;

        if (rateKeys.length) {
            // oxlint-disable-next-line no-await-in-loop -- batches one after the other
            const rates = await unblockRates(executor, p, rateKeys);

            unblocked += rates.lanes.length;
            // A key whose due jobs were still blocked lost its timer: its next unblock is here (`nextUnblockMs`)
            rateWaits.push(...rates.waits.filter(wait => wait.unblocked > 0)
                .map(({ key, delayMs }) => ({ key, delayMs })));
        }

        after = /** @type {string} */ (keys.at(-1));

        if (keys.length < limit) {
            break;
        }
    }

    return { lingers, orphans, unblocked, rateWaits };
}

/**
 * Deletes a batch of rows of rate keys whose tat passed: such a key has its full quota, as without a row. Not those
 * that a claim or a turn holds.
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {number} limit
 * @returns {Promise<number>} The deleted rows.
 */
export const deleteIdleRateKeys = (executor, p, limit) => deleteIdleRows(executor, {
    table: `${p}rate_limits`, columns: ['limit_key'], idle: `tat < ${NOW_US}`, limit,
});

/**
 * Deletes a batch of completed and failed jobs whose retention ended, with their payloads, reply addresses and
 * progress: no reply. SKIP LOCKED: processes share the work.
 * @param {Executor} executor
 * @param {string} p
 * @param {number} limit
 * @returns {Promise<number>} The deleted jobs.
 */
export async function deleteExpiredJobs(executor, p, limit) {
    const ids = (await executor.query(`
        SELECT id FROM ${p}jobs FORCE INDEX (${p}jobs_expires_at)
         WHERE expires_at < ${NOW} ORDER BY expires_at LIMIT ?
           FOR UPDATE SKIP LOCKED
    `, [limit])).map(row => String(row.id));

    if (!ids.length) {
        return 0;
    }

    const deleted = await executor.run(`DELETE FROM ${p}jobs WHERE id IN (${placeholders(ids.length)})`, ids);

    await executor.run(`DELETE FROM ${p}payloads WHERE id IN (${placeholders(ids.length)})`, ids);
    await executor.run(`DELETE FROM ${p}replies WHERE id IN (${placeholders(ids.length)})`, ids);
    await executor.run(`DELETE FROM ${p}progress WHERE id IN (${placeholders(ids.length)})`, ids);

    return deleted;
}

/**
 * For drain({ includeDelayed }): the pending jobs of the lanes are due now, but those of the paused lanes.
 * @param {Executor} executor
 * @param {string} p
 * @param {string[]} lanes
 * @returns {Promise<void>}
 */
export async function makeDue(executor, p, lanes) {
    if (!lanes.length) {
        return;
    }

    await executor.run(`
        UPDATE ${p}jobs j SET j.run_at = ${NOW}
         WHERE j.status = 'pending' AND j.lane IN (${placeholders(lanes.length)}) AND j.run_at > ${NOW}
           AND ${notPaused(p, 'j.lane')}
    `, lanes);
}

/**
 * The counts per lane, for alerts such as "queue stuck". It reads every row kept, of every status.
 * @param {Executor} executor
 * @param {string} p
 * @param {string} [source] A FROM item with the columns of the jobs (`shownJobs`).
 * @param {unknown[]} [params] Of the source.
 * @returns {Promise<import('./store.js').LaneCounts[]>}
 */
export async function getStats(executor, p, source = `${p}jobs`, params = []) {
    const rows = await executor.query(`
        SELECT lane,
               SUM(status = 'pending') AS pending,
               SUM(status = 'blocked') AS blocked,
               SUM(status = 'pending' AND run_at <= ${NOW}) AS due,
               SUM(status = 'running') AS running,
               SUM(status = 'running' AND timed_out_at IS NOT NULL) AS stuck,
               SUM(status = 'failed') AS failed,
               SUM(status = 'completed') AS completed,
               TIMESTAMPDIFF(MICROSECOND, MIN(IF(status = 'pending' AND run_at <= ${NOW}, run_at, NULL)), ${NOW})
                   DIV 1000 AS oldest_due_age_ms
          FROM ${source}
         GROUP BY lane
         ORDER BY lane
    `, params);

    return rows.map(row => ({
        lane: String(row.lane),
        pending: Number(row.pending),
        blocked: Number(row.blocked),
        due: Number(row.due),
        running: Number(row.running),
        stuck: Number(row.stuck),
        failed: Number(row.failed),
        completed: Number(row.completed),
        oldestDueAgeMs: row.oldest_due_age_ms === null ? null : Number(row.oldest_due_age_ms),
    }));
}
