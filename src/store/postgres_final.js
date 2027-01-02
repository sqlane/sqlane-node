// The final writes on PostgreSQL: lease renewal, complete, retry, fail, release, stall recovery, sweeps. Each write of
// a job checks its lock token: a process that lost the lease changes nothing. Completion is one atomic statement;
// multi-statement writes run in a queue transaction.
import { MAX_LIMIT } from '../define_concurrency_limit.js';
import { nextUnblockMs, RATE_UNBLOCK_BATCH, toleranceUs, waitMsOf, waitUs as keyWaitUs } from '../gcra.js';
import { isRateKey } from '../rate_keys.js';
import { STALLED_ERROR } from '../error_json.js';
import { stallDelay } from '../lease_timings.js';
import { createMonotonicUlid } from '../ulid.js';
import { notPaused, rowNotPaused } from './pauses.js';
import { insertJobsPostgres } from './postgres_enqueue.js';
import { insertReplyJobs, lockAddresses, moveAddress } from './postgres_replies.js';
import { addReplies, completeWithReplies, forwardWithAddress, jobEndsOf } from '../reply_payload.js';
import { isTransientDbError } from '../transient_error.js';
import { arrayParam, oldestFirst, rateLimitsOf } from './postgres_worker.js';
import { underSavepoint } from './savepoint.js';
import { deleteEndedUnfinished } from './schedule_unfinished.js';
import { scheduleJobsOf } from '../schedule_ids.js';
import { endFailed, scheduledJobsOf } from './schedule_ends.js';

/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {import('./store.js').OwnedJob} OwnedJob */
/** @typedef {import('./store.js').FailureJobResult} FailureJobResult */
/** @typedef {import('./store.js').FailResult} FailResult */

const NOW = 'clock_timestamp()';
/**
 * A due time from now, truncated to the ms of the column: timestamptz(3) rounds, and a rounded-up time is not due.
 * @param {string} offset An interval.
 * @returns {string}
 */
const runAt = offset => `date_trunc('milliseconds', ${NOW} + ${offset})`;
const MS = 'interval \'1 millisecond\'';
const CLEAR_LOCK = 'lock_token = NULL, locked_by = NULL, locked_until = NULL, timed_out_at = NULL';
const HELD = `(s.held_until IS NULL OR s.held_until >= ${NOW})`;
/**
 * @param {string} tat
 * @returns {string} The debt of a rate key in µs (gcra.js).
 */
const debtUs = tat => `GREATEST((EXTRACT(EPOCH FROM ${tat} - ${NOW}) * 1000000)::bigint, 0)`;
const enqueueToken = createMonotonicUlid();
const replyJobId = createMonotonicUlid();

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
        WITH locked AS (
            SELECT j.id FROM ${p}jobs j
              JOIN unnest(${arrayParam(1, 'text')}, ${arrayParam(2, 'text')}) AS own(id, lock_token)
                ON own.id = j.id AND own.lock_token = j.lock_token
             WHERE j.status = 'running'
               FOR UPDATE OF j SKIP LOCKED
        )
        UPDATE ${p}jobs j SET locked_until = ${NOW} + $3 * ${MS} FROM locked WHERE j.id = locked.id
        RETURNING j.id
    `, [jobs.map(job => job.id), jobs.map(job => job.lockToken), leaseMs]);

    return new Set(rows.map(row => String(row.id)));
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
        UPDATE ${p}jobs SET timed_out_at = ${NOW}, updated_at = ${NOW} WHERE id = $1 AND lock_token = $2
    `, [job.id, job.lockToken]) > 0;
}

/**
 * @param {Executor} executor
 * @param {string} p
 * @param {OwnedJob} job
 * @returns {Promise<void>}
 */
async function deleteHolds(executor, p, job) {
    await executor.run(`DELETE FROM ${p}concurrency_slots WHERE job_id = $1 AND lock_token = $2`, [
        job.id,
        job.lockToken,
    ]);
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
        UPDATE ${p}concurrency_slots SET held_until = ${NOW} + $3 * ${MS}
         WHERE job_id = $1 AND lock_token = $2 AND held_until IS NULL
    `, [job.id, job.lockToken, lingerMs]);
}

/**
 * One job is done, as `completeJobs`. Scalar parameters: PostgreSQL caches a generic plan of the prepared statement,
 * and plans it no more.
 * @param {Executor} executor
 * @param {string} p
 * @param {import('./store.js').FinishedJob} job
 * @returns {Promise<number>}
 */
async function completeJob(executor, p, job) {
    const [schedule] = scheduleJobsOf([job.id]);
    // A job of a schedule: its row of an unfinished job goes, if this statement completes it. Another statement: the
    // others keep theirs
    const unfinished = schedule
        ? `,
        unfinished AS (
            DELETE FROM ${p}schedule_unfinished_jobs
             WHERE lane = $3 AND schedule_key = $4 AND job_id IN (SELECT id FROM done)
        )`
        : '';
    const [row] = await executor.query(`
        WITH done AS (
            UPDATE ${p}jobs
               SET status = 'completed', attempts = attempts + 1, finished_at = ${NOW},
                   expires_at = ${NOW} + completed_retention_ms * ${MS}, ${CLEAR_LOCK}, updated_at = ${NOW}
             WHERE id = $1 AND lock_token = $2
            RETURNING id
        ),
        holds AS (
            DELETE FROM ${p}concurrency_slots WHERE job_id = $1 AND lock_token = $2
        )${unfinished}
        SELECT count(*)::integer AS changed FROM done
    `, schedule ? [job.id, job.lockToken, schedule.lane, schedule.key] : [job.id, job.lockToken]);

    return Number(row?.changed ?? 0);
}

/**
 * The jobs are done: completed until their retention ends, with their payloads; their slots are freed. One
 * statement for many jobs.
 * @param {Executor} executor
 * @param {string} p
 * @param {import('./store.js').FinishedJob[]} jobs
 * @param {{ deferred: number }} ends Counts the ends of jobs of scheduled times stored for the sweep.
 * @returns {Promise<number>} The jobs that this call completed: the others lost their lease, or an earlier try
 *     committed.
 */
async function completeOwned(executor, p, jobs, ends) {
    const scheduled = scheduledJobsOf(jobs.map(job => job.id));

    if (jobs.length === 1 && !scheduled.length) {
        return completeJob(executor, p, jobs[0]);
    }

    const schedules = scheduleJobsOf(jobs.map(job => job.id));
    // The jobs of schedules: their rows of unfinished jobs go, for those that this statement completes
    const unfinished = schedules.length
        ? `,
        unfinished AS (
            DELETE FROM ${p}schedule_unfinished_jobs u
             USING unnest(${arrayParam(3, 'text')}, ${arrayParam(4, 'text')}, ${arrayParam(5, 'text')})
                   AS d(lane, schedule_key, job_id)
             WHERE u.lane = d.lane AND u.schedule_key = d.schedule_key AND u.job_id = d.job_id
               AND d.job_id IN (SELECT id FROM done)
        )`
        : '';
    const [row] = await executor.query(`
        WITH owned AS (
            SELECT * FROM unnest(${arrayParam(1, 'text')}, ${arrayParam(2, 'text')}) AS o(id, lock_token)
        ),
        done AS (
            UPDATE ${p}jobs j
               SET status = 'completed', attempts = attempts + 1, finished_at = ${NOW},
                   expires_at = ${NOW} + completed_retention_ms * ${MS}, ${CLEAR_LOCK}, updated_at = ${NOW}
              FROM owned
             WHERE j.id = owned.id AND j.lock_token = owned.lock_token
            RETURNING j.id${scheduled.length ? ', j.finished_at, j.last_error' : ''}
        ),
        holds AS (
            DELETE FROM ${p}concurrency_slots s USING owned WHERE s.job_id = owned.id AND s.lock_token = owned.lock_token
        )${unfinished}${scheduled.length ? endsOf(p, schedules.length ? 6 : 3) : ''}
        SELECT count(*)::integer AS changed${scheduled.length ? ', (SELECT count(*)::integer FROM deferred) AS deferred' : ''}
          FROM done
    `, [jobs.map(job => job.id), jobs.map(job => job.lockToken), ...(schedules.length
        ? [schedules.map(found => found.lane), schedules.map(found => found.key), schedules.map(found => found.jobId)]
        : []), ...(scheduled.length
        ? [
                scheduled.map(found => found.scheduleId),
                scheduled.map(found => found.lane),
                scheduled.map(found => found.key),
                scheduled.map(found => found.jobId),
                scheduled.map(found => new Date(found.scheduledAtMs).toISOString()),
            ]
        : [])]);

    ends.deferred += Number(row?.deferred ?? 0);

    return Number(row?.changed ?? 0);
}

/**
 * The ends of the jobs of scheduled times that the completion completes (schedule_ends.js), in its statement: the
 * schedules' rows that no other transaction holds are locked `SKIP LOCKED` and written (the streak resets, the last
 * job's end is kept); the ends of the others that have a row go to `<p>schedule_job_ends`, for the sweep. Never a wait
 * on a row.
 * @param {string} p
 * @param {number} first The index of the first of its five array parameters: schedule ids, lanes, keys, job ids,
 *     scheduled times.
 * @returns {string} CTEs after `done` (with `finished_at` and `last_error`); `deferred`: the ends stored.
 */
function endsOf(p, first) {
    return `,
        ended AS (
            SELECT e.schedule_id, e.lane, e.schedule_key, e.job_id, e.scheduled_at, d.finished_at, d.last_error
              FROM unnest(${arrayParam(first, 'text')}, ${arrayParam(first + 1, 'text')}, ${arrayParam(first + 2, 'text')},
                   ${arrayParam(first + 3, 'text')}, ${arrayParam(first + 4, 'timestamptz')})
                   AS e(schedule_id, lane, schedule_key, job_id, scheduled_at)
              JOIN done d ON d.id = e.job_id
        ),
        locked AS (
            SELECT s.id, s.last_job_id, s.created_at FROM ${p}schedules s
             WHERE s.id IN (SELECT schedule_id FROM ended) ORDER BY s.id FOR UPDATE SKIP LOCKED
        ),
        applied AS (
            UPDATE ${p}schedules s
               SET failed_jobs_in_a_row = CASE
                       WHEN s.last_end_at IS NULL OR s.last_end_at <= a.ended_at THEN 0 ELSE s.failed_jobs_in_a_row
                   END,
                   last_end_at = GREATEST(s.last_end_at, a.ended_at),
                   last_job_status = CASE WHEN a.last_finished_at IS NULL THEN s.last_job_status ELSE 'completed' END,
                   last_job_finished_at = COALESCE(a.last_finished_at, s.last_job_finished_at),
                   last_job_error = CASE WHEN a.last_finished_at IS NULL THEN s.last_job_error ELSE a.last_error END
              FROM (SELECT l.id, max(e.finished_at) AS ended_at,
                           max(e.finished_at) FILTER (WHERE e.job_id = l.last_job_id) AS last_finished_at,
                           (array_agg(e.last_error) FILTER (WHERE e.job_id = l.last_job_id))[1] AS last_error
                      FROM locked l JOIN ended e ON e.schedule_id = l.id
                       AND (e.scheduled_at >= l.created_at OR e.job_id = l.last_job_id)
                     GROUP BY l.id) AS a
             WHERE s.id = a.id
        ),
        deferred AS (
            INSERT INTO ${p}schedule_job_ends (lane, schedule_key, job_id, scheduled_at, outcome, ended_at, error)
            SELECT e.lane, e.schedule_key, e.job_id, e.scheduled_at, 'completed', e.finished_at, e.last_error
              FROM ended e WHERE NOT EXISTS (SELECT 1 FROM locked l WHERE l.id = e.schedule_id)
               AND EXISTS (SELECT 1 FROM ${p}schedules s WHERE s.id = e.schedule_id)
            RETURNING 1
        )`;
}

/**
 * The reply of a completion was refused in mode `'none'`: the transaction rolls back, and the completion runs again
 * with a savepoint per reply.
 */
export class RepliesRefusedError extends Error {
    /** @param {unknown} cause */
    constructor(cause) {
        super('sqlane: a reply of the completion was refused', { cause });
        this.name = 'RepliesRefusedError';
    }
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
export async function completeJobs(executor, p, jobs, { savepoints = 'none' } = {}) {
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
                UPDATE ${p}jobs j SET last_error = e.error::jsonb
                  FROM unnest(${arrayParam(1, 'text')}, ${arrayParam(2, 'text')}) AS e(id, error)
                 WHERE j.id = e.id
            `, [errors.map(error => error.id), errors.map(error => error.errorJson)]);
        },
        insert: async (replies) => {
            try {
                return await insertReplyJobs(executor, p, replies, {
                    enqueueToken: enqueueToken(), updateAddress: true, savepoints,
                });
            } catch (error) {
                throw savepoints === 'none' && !isTransientDbError(error) ? new RepliesRefusedError(error) : error;
            }
        },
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
           SET status = 'pending', run_at = ${runAt(`$3 * ${MS}`)}, attempts = attempts + 1, ${CLEAR_LOCK},
               last_error = $4::text::jsonb, updated_at = ${NOW}
         WHERE id = $1 AND lock_token = $2
    `, [job.id, job.lockToken, delayMs, JSON.stringify(error)]);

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

    const insertError = await underSavepoint(executor, 'sqlane_failure_job', async (inner) => {
        await insertJobsPostgres(inner, p, [newJob], { enqueueToken: enqueueToken() });
    });

    return insertError === null ? { added: newJob } : { notAdded: insertError, failureLane };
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
        SELECT j.id, j.lane, j.attempts, j.max_attempts, j.reply_lane, pl.payload::text AS payload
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
    const row = await lockJob(executor, p, 'j.id = $1 AND j.lock_token = $2', [job.id, job.lockToken]);

    if (!row) {
        return { changed: false, failureResult: null, replyResult: null };
    }

    const ends = await jobEndsOf(row, params.reply, ids => lockAddresses(executor, p, { ids }));

    await executor.run(`
        UPDATE ${p}jobs
           SET status = 'failed', ${params.attemptUsed ? 'attempts = attempts + 1, ' : ''}finished_at = ${NOW},
               expires_at = ${NOW} + failed_retention_ms * ${MS}, ${CLEAR_LOCK}, last_error = $2::text::jsonb,
               updated_at = ${NOW}
         WHERE id = $1
    `, [job.id, JSON.stringify(params.error)]);
    await deleteHolds(executor, p, job);
    await deleteEndedUnfinished(executor, 'postgres', p, [job.id]);

    const { failedJobsInARow, deferred: endDeferred } = await endFailed(
        { executor, family: 'postgres', p }, job.id, params.error);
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
        SELECT id, reply_lane FROM ${p}jobs WHERE id = $1 AND lock_token = $2 FOR UPDATE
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
        insert: async (next) => {
            const created = await insertJobsPostgres(executor, p, [next], { enqueueToken: enqueueToken() });

            return created.has(next.id);
        },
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
        UPDATE ${p}jobs SET status = 'pending', run_at = ${runAt(`$3 * ${MS}`)}, ${CLEAR_LOCK}, updated_at = ${NOW}
         WHERE id = $1 AND lock_token = $2
    `, [job.id, job.lockToken, delayMs]);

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
    const [owned] = await executor.query(`SELECT id FROM ${p}jobs WHERE id = $1 AND lock_token = $2 FOR UPDATE`, [
        job.id,
        job.lockToken,
    ]);

    if (!owned) {
        return { changed: false, delayMs: 0 };
    }

    const [first] = limits;
    const [row] = await executor.query(`
        WITH pushed AS (
            INSERT INTO ${p}rate_limits AS r (limit_key, tat)
            SELECT k.limit_key, ${NOW} + k.ahead_us * interval '1 microsecond'
              FROM unnest(${arrayParam(1, 'text')}, ${arrayParam(2, 'bigint')})
                   WITH ORDINALITY AS k(limit_key, ahead_us, position)
             ORDER BY k.position
            ON CONFLICT (limit_key) DO UPDATE SET tat = GREATEST(r.tat, EXCLUDED.tat)
            RETURNING r.limit_key, r.tat
        )
        SELECT ${debtUs('tat')} AS debt_us FROM pushed WHERE limit_key = $3
    `, [limits.map(limit => limit.key), limits.map(limit => (retryAfterMs * 1000) + toleranceUs(limit)), first.key]);

    await executor.run(`
        UPDATE ${p}jobs
           SET status = 'blocked', blocked_on = $2, ${CLEAR_LOCK}, last_error = $3::text::jsonb, updated_at = ${NOW}
         WHERE id = $1
    `, [job.id, first.key, JSON.stringify(error)]);
    await deleteHolds(executor, p, job);

    return { changed: true, delayMs: waitMsOf(keyWaitUs(Number(row.debt_us), first)) };
}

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
export async function readRecoveryWork(executor, p, limit) {
    return executor.query(`
        SELECT stale.id, stale.lane, stale.fair_group, parts.*
          FROM (
              SELECT EXISTS (
                         SELECT 1 FROM ${p}concurrency_slots WHERE held_until < statement_timestamp()
                     )::int AS lingers,
                     EXISTS (
                         SELECT 1 FROM ${p}concurrency_slots s
                          WHERE s.held_until IS NULL AND NOT EXISTS (
                              SELECT 1 FROM ${p}jobs j
                               WHERE j.id = s.job_id AND j.status = 'running' AND j.lock_token = s.lock_token
                          )
                     )::int AS orphans,
                     EXISTS (SELECT 1 FROM ${p}jobs WHERE status = 'blocked')::int AS blocked,
                     EXISTS (SELECT 1 FROM ${p}rate_limits WHERE tat < statement_timestamp())::int AS idle_rate_keys,
                     EXISTS (
                         -- Ends to fold, or orphans a day old to delete: young orphans (a schedule removed while its
                         -- job ended) wait without a sweep
                         SELECT 1 FROM ${p}schedule_job_ends e
                          WHERE e.ended_at < statement_timestamp() - interval '1 day'
                             OR EXISTS (SELECT 1 FROM ${p}schedules s WHERE s.lane = e.lane AND s."key" = e.schedule_key)
                     )::int AS job_ends
          ) AS parts
          LEFT JOIN (
              SELECT id, lane, locked_until, fair_group FROM ${p}jobs
               WHERE status = 'running' AND locked_until < statement_timestamp()
               ORDER BY locked_until LIMIT $1
          ) AS stale ON true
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
         WHERE id = $1 AND status = 'running' AND locked_until < ${NOW}
           FOR UPDATE
    `, [id]);

    if (!row) {
        return { result: null };
    }

    // Past its max: its due time stays, already passed, so its next claim comes in its place in line
    const delayMs = stallDelay(row, stallDelayMs);
    const nextRunAt = delayMs === null ? 'run_at' : runAt(`$3 * ${MS}`);

    await lingerHolds(executor, p, { id, lockToken: String(row.lock_token) }, leaseMs);
    await executor.run(`
        UPDATE ${p}jobs
           SET status = 'pending', run_at = ${nextRunAt}, stalls = stalls + 1, ${CLEAR_LOCK},
               last_error = $2::text::jsonb, updated_at = ${NOW}
         WHERE id = $1
    `, delayMs === null ? [id, JSON.stringify(STALLED_ERROR)] : [id, JSON.stringify(STALLED_ERROR), delayMs]);

    return { result: 'released', attempt: Number(row.attempts) + 1, delayMs: delayMs ?? 0 };
}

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
export async function unblock(executor, p, keys, turnLanes = []) {
    if (!keys.length) {
        return [];
    }

    const others = turnLanes.length ? ` AND j.lane <> ALL(${arrayParam(2, 'text')})` : '';
    const rows = await executor.query(`
        WITH k AS (
            SELECT DISTINCT unnest(${arrayParam(1, 'text')}) AS limit_key
        ),
        room AS (
            SELECT k.limit_key,
                   head.max - (SELECT count(*) FROM ${p}concurrency_slots s WHERE s.limit_key = k.limit_key AND ${HELD})
                       AS room
              FROM k
             CROSS JOIN LATERAL (
                 SELECT j.limit_maxes[array_position(j.limit_keys, k.limit_key)] AS max FROM ${p}jobs j
                  WHERE j.status = 'blocked' AND j.blocked_on = k.limit_key AND ${rowNotPaused(p, 'j.lane')}${others}
                  ORDER BY j.run_at, j.id LIMIT 1
             ) AS head
        ),
        picked AS (
            SELECT b.id FROM room
             CROSS JOIN LATERAL ${oldestFirst(`
                 SELECT j.id FROM ${p}jobs j
                  WHERE j.status = 'blocked' AND j.blocked_on = room.limit_key AND ${rowNotPaused(p, 'j.lane')}${others}
                  ORDER BY j.run_at, j.id LIMIT ${MAX_LIMIT}
                    FOR UPDATE SKIP LOCKED
             `, 'GREATEST(room.room, 0)')} AS b
        ),
        unblocked AS (
            UPDATE ${p}jobs j SET status = 'pending', blocked_on = NULL, updated_at = ${NOW}
             WHERE j.id = ANY(ARRAY(SELECT id FROM picked))
            RETURNING j.lane
        )
        SELECT DISTINCT lane FROM unblocked
    `, turnLanes.length ? [keys, turnLanes] : [keys]);

    return rows.map(row => String(row.lane));
}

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
export async function unblockRates(executor, p, keys, { floors = new Map() } = {}) {
    const [row] = await executor.query(`
        WITH k AS (
            SELECT DISTINCT unnest(${arrayParam(1, 'text')}) AS limit_key
        ),
        debt AS (
            SELECT k.limit_key,
                   GREATEST(
                       COALESCE((SELECT ${debtUs('r.tat')} FROM ${p}rate_limits r WHERE r.limit_key = k.limit_key), 0),
                       COALESCE(f.debt, 0)
                   ) AS debt
              FROM k
              LEFT JOIN unnest(${arrayParam(2, 'text')}, ${arrayParam(3, 'bigint')}) AS f(limit_key, debt)
                ON f.limit_key = k.limit_key
        ),
        -- Of each key with blocked jobs, the oldest one, not locked: how many fit by its settings (lim)
        heads AS (
            SELECT debt.limit_key, debt.debt, head.inc, head.allow,
                   LEAST(GREATEST((head.allow - debt.debt) / head.inc, 0), ${RATE_UNBLOCK_BATCH}) AS lim
              FROM debt
             CROSS JOIN LATERAL (
                 SELECT e.inc, e.allow FROM ${p}jobs j
                  CROSS JOIN LATERAL ${rateLimitsOf('j.rate_limits')}
                  WHERE j.status = 'blocked' AND j.blocked_on = debt.limit_key AND e.key = debt.limit_key
                    AND ${rowNotPaused(p, 'j.lane')}
                  ORDER BY j.run_at, j.id LIMIT 1
             ) AS head
        ),
        -- Of each key whose oldest job fits, the oldest blocked jobs: lim, and one more. So the read is as long as the
        -- prefix, not as the queue: a key that admits one job reads two, not a batch; one that admits none, none
        queue AS (
            SELECT heads.limit_key, heads.debt, heads.lim, b.id, b.run_at, b.rate_limits FROM heads
             CROSS JOIN LATERAL ${oldestFirst(`
                 SELECT j.id, j.run_at, j.rate_limits FROM ${p}jobs j
                  WHERE heads.lim > 0 AND j.status = 'blocked' AND j.blocked_on = heads.limit_key
                    AND ${rowNotPaused(p, 'j.lane')}
                  ORDER BY j.run_at, j.id LIMIT ${RATE_UNBLOCK_BATCH + 1}
                    FOR UPDATE SKIP LOCKED
             `, 'heads.lim + 1')} AS b
        ),
        need AS (
            SELECT queue.limit_key, queue.id, queue.run_at, queue.lim, e.inc, e.allow,
                   queue.debt + SUM(e.inc) OVER (PARTITION BY queue.limit_key ORDER BY queue.run_at, queue.id) AS need,
                   ROW_NUMBER() OVER (PARTITION BY queue.limit_key ORDER BY queue.run_at, queue.id) AS n
              FROM queue
             CROSS JOIN LATERAL ${rateLimitsOf('queue.rate_limits')}
             WHERE e.key = queue.limit_key
        ),
        -- A prefix of each queue: up to the first job that does not fit, or the one after the read's bound (a job of
        -- other settings may fit there: it waits for the next unblock, at once, like the one after a full batch)
        marked AS (
            SELECT need.*,
                   bool_or(need.need > need.allow OR need.n > need.lim)
                       OVER (PARTITION BY need.limit_key ORDER BY need.run_at, need.id) AS held_back
              FROM need
        ),
        unblocked AS (
            UPDATE ${p}jobs j SET status = 'pending', blocked_on = NULL, updated_at = ${NOW}
             WHERE j.id = ANY(ARRAY(SELECT id FROM marked WHERE NOT held_back))
            RETURNING j.lane
        ),
        -- Of each key, the first job held back: its wait after the prefix; else the last one of the prefix: the wait of a
        -- job like it after the prefix (admitQueue). The debt after the prefix: the need of its last job (null: none).
        -- The jobs of the prefix: those before that first job, or all of them
        waits AS (
            (
                SELECT DISTINCT ON (limit_key) limit_key, held_back AS left_over,
                       GREATEST(CASE WHEN held_back THEN need - allow ELSE need + inc - allow END, 0) AS wait_us,
                       CASE WHEN NOT held_back THEN need WHEN n > 1 THEN need - inc END AS debt_us,
                       CASE WHEN held_back THEN n - 1 ELSE n END AS unblocked
                  FROM marked
                 ORDER BY limit_key, held_back DESC, CASE WHEN held_back THEN n ELSE -n END
            )
            UNION ALL
            -- A key whose oldest job does not fit: its wait, though a job after it, past a lock, would fit (a key that
            -- admits none reads none). Else every blocked job locked by another unblock, or no longer blocked: a check
            -- in a second (left: false)
            SELECT heads.limit_key, heads.lim = 0, GREATEST(heads.debt + heads.inc - heads.allow, 0), NULL::bigint, 0
              FROM heads
             WHERE NOT EXISTS (SELECT FROM queue WHERE queue.limit_key = heads.limit_key)
        )
        SELECT (SELECT json_agg(DISTINCT lane) FROM unblocked)::text AS lanes,
               (
                   SELECT json_agg(json_build_object(
                       'key', w.limit_key, 'waitUs', w.wait_us, 'left', w.left_over,
                       'unblocked', w.unblocked, 'debtUs', w.debt_us
                   ))
                     FROM waits w
               )::text AS waits
    `, [keys, [...floors.keys()], [...floors.values()].map(Math.round)]);
    /** @type {{ key: string, waitUs: number, left: boolean, unblocked: number, debtUs: number | null }[]} */
    const waits = (row?.waits ?? null) === null ? [] : JSON.parse(String(row?.waits));

    return {
        lanes: (row?.lanes ?? null) === null ? [] : JSON.parse(String(row?.lanes)),
        waits: waits.map(wait => ({
            key: wait.key,
            delayMs: nextUnblockMs(Number(wait.waitUs), wait.left),
            unblocked: Number(wait.unblocked),
            debtUs: wait.debtUs === null ? null : Number(wait.debtUs),
            left: wait.left,
        })),
    };
}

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
export async function sweepSlots(executor, p, limit, parts) {
    const lingers = parts.lingers
        ? await executor.run(`
            DELETE FROM ${p}concurrency_slots WHERE (limit_key, slot) IN (
                SELECT limit_key, slot FROM ${p}concurrency_slots WHERE held_until < ${NOW}
                 LIMIT $1 FOR UPDATE SKIP LOCKED
            )
        `, [limit])
        : 0;
    const orphans = parts.orphans
        ? await executor.run(`
            DELETE FROM ${p}concurrency_slots WHERE (limit_key, slot) IN (
                SELECT s.limit_key, s.slot FROM ${p}concurrency_slots s
                 WHERE s.held_until IS NULL AND NOT EXISTS (
                     SELECT 1 FROM ${p}jobs j
                      WHERE j.id = s.job_id AND j.status = 'running' AND j.lock_token = s.lock_token
                 )
                 LIMIT $1 FOR UPDATE SKIP LOCKED
            )
        `, [limit])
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
            WITH RECURSIVE keys AS (
                (SELECT blocked_on FROM ${p}jobs WHERE status = 'blocked' AND blocked_on > $1 ORDER BY blocked_on LIMIT 1)
                UNION ALL
                SELECT (
                    SELECT j.blocked_on FROM ${p}jobs j
                     WHERE j.status = 'blocked' AND j.blocked_on > keys.blocked_on ORDER BY j.blocked_on LIMIT 1
                ) FROM keys WHERE keys.blocked_on IS NOT NULL
            )
            SELECT blocked_on FROM keys WHERE blocked_on IS NOT NULL LIMIT $2
        `, [after, limit])).map(row => String(row.blocked_on));

        if (!keys.length) {
            break;
        }

        const rateKeys = keys.filter(isRateKey);
        const slotKeys = keys.filter(key => !isRateKey(key));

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
 * Deletes a batch of rows of rate keys whose tat passed: such a key has its full quota, as without a row. SKIP LOCKED:
 * a claim holds the rows of its keys.
 * @param {Executor} executor
 * @param {string} p
 * @param {number} limit
 * @returns {Promise<number>} The deleted rows.
 */
export async function deleteIdleRateKeys(executor, p, limit) {
    return executor.run(`
        DELETE FROM ${p}rate_limits WHERE limit_key IN (
            SELECT limit_key FROM ${p}rate_limits WHERE tat < ${NOW} LIMIT $1 FOR UPDATE SKIP LOCKED
        )
    `, [limit]);
}

/**
 * Deletes a batch of completed and failed jobs whose retention ended, with their payloads, reply addresses and
 * progress: no reply. SKIP LOCKED: processes share the work.
 * @param {Executor} executor
 * @param {string} p
 * @param {number} limit
 * @returns {Promise<number>} The deleted jobs.
 */
export async function deleteExpiredJobs(executor, p, limit) {
    const rows = await executor.query(`
        WITH expired AS (
            SELECT id FROM ${p}jobs WHERE expires_at < ${NOW} ORDER BY expires_at LIMIT $1 FOR UPDATE SKIP LOCKED
        ),
        deleted AS (
            DELETE FROM ${p}jobs j USING expired WHERE j.id = expired.id RETURNING j.id
        ),
        payloads AS (
            DELETE FROM ${p}payloads pl USING deleted WHERE pl.id = deleted.id
        ),
        replies AS (
            DELETE FROM ${p}replies r USING deleted WHERE r.id = deleted.id
        ),
        progress AS (
            DELETE FROM ${p}progress g USING deleted WHERE g.id = deleted.id
        )
        SELECT count(*) AS count FROM deleted
    `, [limit]);

    return Number(rows[0].count);
}

/**
 * For drain({ includeDelayed }): the pending jobs of the lanes are due now, but those of the paused lanes.
 * @param {Executor} executor
 * @param {string} p
 * @param {string[]} lanes
 * @returns {Promise<void>}
 */
export async function makeDue(executor, p, lanes) {
    await executor.run(`
        UPDATE ${p}jobs j SET run_at = ${runAt('interval \'0\'')}
         WHERE j.status = 'pending' AND j.lane = ANY(${arrayParam(1, 'text')}) AND j.run_at > ${NOW}
           AND ${notPaused(p, 'j.lane')}
    `, [lanes]);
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
               count(*) FILTER (WHERE status = 'pending') AS pending,
               count(*) FILTER (WHERE status = 'blocked') AS blocked,
               count(*) FILTER (WHERE status = 'pending' AND run_at <= ${NOW}) AS due,
               count(*) FILTER (WHERE status = 'running') AS running,
               count(*) FILTER (WHERE status = 'running' AND timed_out_at IS NOT NULL) AS stuck,
               count(*) FILTER (WHERE status = 'failed') AS failed,
               count(*) FILTER (WHERE status = 'completed') AS completed,
               (EXTRACT(EPOCH FROM ${NOW} - min(run_at) FILTER (WHERE status = 'pending' AND run_at <= ${NOW}))
                   * 1000)::bigint AS oldest_due_age_ms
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
