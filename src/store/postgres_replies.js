// The reply addresses on PostgreSQL: the lock of the addresses of jobs that end, and the insert of their reply jobs.
// Every write that adds a reply runs in a transaction: lockAddresses, the end's own write, then insertReplyJobs.
import { isTransientDbError } from '../transient_error.js';
import { addressOf } from '../reply_payload.js';
import { arrayParam } from './postgres_worker.js';
import { underSavepoint } from './savepoint.js';

/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {import('../reply_payload.js').ReplyJob} ReplyJob */
/** @typedef {import('../reply_payload.js').ReplyJobsResult} ReplyJobsResult */

/**
 * The columns of an address, one lowercase word each: no driver transform renames them. Null without an address row.
 * @type {string}
 */
const ADDRESS_COLUMNS = `j.id AS id, r.reply_lane AS replylane, r.correlation::text AS correlation,
    r.request_job_id AS requestid, r.request_lane AS requestlane, r.reply_count AS replies, r.max_attempts AS attempts,
    r.max_stalls AS stalls, r.completed_retention_ms AS keepcompleted, r.failed_retention_ms AS keepfailed`;

/**
 * Locks the jobs that hold an address, among the given ones, and reads their addresses: the only read of the address
 * rows. A job that does not hold one (`reply_lane` NULL), or fails a filter, is left out: the database decides which
 * jobs reply. A job whose address row is missing (a hand edit) comes with `found: false`.
 *
 * Invariant: every write of an address row changes its job row in the same transaction, so that the job no longer
 * passes the filters of a later call (an end clears the lock token and leaves running, pending or blocked; a forward
 * clears `reply_lane`). So an address returned here was not changed by a committed writer after it, although
 * `FOR UPDATE OF j` re-checks only the job row after a wait. A new writer of address rows that leaves its job passing
 * the filters must lock the job row first.
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {import('../reply_payload.js').AddressFilter} filter
 * @returns {Promise<import('../reply_payload.js').JobAddress[]>} In the order of the job ids.
 */
export async function lockAddresses(executor, p, { ids, lockTokens, statuses }) {
    if (!ids.length) {
        return [];
    }

    /** @type {unknown[]} */
    const params = [ids];
    // The tokens by a join on the pairs; else the ids as an array
    const owned = lockTokens
        ? `JOIN unnest(${arrayParam(1, 'text')}, ${arrayParam(params.push(lockTokens), 'text')}) AS o(id, lock_token)
               ON o.id = j.id AND o.lock_token = j.lock_token`
        : '';
    const filters = [
        ...lockTokens ? [] : [`j.id = ANY(${arrayParam(1, 'text')})`],
        'j.reply_lane IS NOT NULL',
        ...statuses ? [`j.status = ANY(${arrayParam(params.push(statuses), 'text')})`] : [],
    ];
    // OF j: PostgreSQL refuses a lock of the nullable side of an outer join; the lock of the job is enough (above)
    const rows = await executor.query(`
        SELECT ${ADDRESS_COLUMNS}
          FROM ${p}jobs j ${owned}
          LEFT JOIN ${p}replies r ON r.id = j.id AND r.created_at = j.created_at
         WHERE ${filters.join(' AND ')}
         ORDER BY j.id
           FOR UPDATE OF j
    `, params);

    return rows.map(addressOf);
}

/**
 * @param {string} p
 * @returns {string} The insert of the reply jobs, their payloads, and the count of their addresses ($3: whether to
 *     count). Reply jobs are plain: no limits, no fair group, no address of their own.
 */
const insertSql = p => `
    WITH input AS (
        SELECT * FROM jsonb_to_recordset($1::text::jsonb) AS i(
              job_id text, reply_job_id text, lane text, payload text, max_attempts integer, max_stalls integer,
              completed_retention_ms bigint, failed_retention_ms bigint
        )
    ),
    jobs AS (
        INSERT INTO ${p}jobs (id, lane, status, run_at, max_attempts, max_stalls, enqueue_token,
            completed_retention_ms, failed_retention_ms, created_at, updated_at)
        -- Truncated, as an enqueue: a rounded-up time is not due for the claim after the commit
        SELECT reply_job_id, lane, 'pending', date_trunc('milliseconds', clock_timestamp()), max_attempts, max_stalls,
               $2, completed_retention_ms, failed_retention_ms, clock_timestamp(), clock_timestamp()
          FROM input ORDER BY reply_job_id
    ),
    payloads AS (
        INSERT INTO ${p}payloads (id, payload) SELECT reply_job_id, payload::jsonb FROM input
    ),
    addresses AS (
        UPDATE ${p}replies r SET reply_count = r.reply_count + 1, last_reply_job_id = i.reply_job_id
          FROM input i
         WHERE r.id = i.job_id AND $3::boolean
    )
    SELECT 1 AS added
`;

/**
 * @param {Executor} executor
 * @param {string} p
 * @param {ReplyJob[]} replies
 * @param {{ enqueueToken: string, updateAddress: boolean }} options
 */
async function insert(executor, p, replies, { enqueueToken, updateAddress }) {
    const input = replies.map(reply => ({
        job_id: reply.jobId,
        reply_job_id: reply.replyJobId,
        lane: reply.address.replyLane,
        // As text: a JSON null in a jsonb column of the recordset would be SQL NULL
        payload: reply.payloadJson,
        max_attempts: reply.address.maxAttempts,
        max_stalls: reply.address.maxStalls,
        completed_retention_ms: reply.address.completedRetentionMs,
        failed_retention_ms: reply.address.failedRetentionMs,
    }));

    await executor.query(insertSql(p), [JSON.stringify(input), enqueueToken, updateAddress]);
}

/**
 * Inserts each reply under a savepoint of its own: a refused one is left out, the others are added.
 * @param {Executor} executor
 * @param {string} p
 * @param {ReplyJob[]} replies
 * @param {{ enqueueToken: string, updateAddress: boolean }} options
 * @returns {Promise<ReplyJobsResult>}
 */
async function insertEach(executor, p, replies, options) {
    /** @type {ReplyJobsResult} */
    const result = { added: [], notAdded: [] };

    for (const reply of replies) {
        // oxlint-disable-next-line no-await-in-loop -- one transaction: the replies run one after the other
        const error = await underSavepoint(executor, 'sqlane_reply', inner => insert(inner, p, [reply], options), {
            rethrow: isTransientDbError,
        });

        if (error === null) {
            result.added.push(reply);
        } else {
            result.notAdded.push({ reply, error });
        }
    }

    return result;
}

/**
 * Adds the reply jobs, with their payloads, and counts them on their addresses (`reply_count`, `last_reply_job_id`).
 * Call it in the transaction of `lockAddresses`, after the end's own write, for the jobs that this write changed: one
 * reply per job. Their reply jobs are due at once.
 *
 * A refused reply (a database error that is not transient) leaves nothing of it. By `savepoints`:
 * - `'batch'` (default): the replies under one savepoint; on a refusal, rolled back to it, then each under its own.
 * - `'each'`: each under a savepoint of its own: after a refusal in mode `'none'`, in a new transaction.
 * - `'none'`: one statement, no savepoint: an error is thrown, and the transaction can only roll back. For the hot
 *   completion of a runner, which runs again in mode `'each'` after a refusal.
 * A transient error (a deadlock, a serialization failure) is thrown in every mode: the whole write runs again.
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {ReplyJob[]} replies
 * @param {{ enqueueToken: string, updateAddress: boolean, savepoints?: 'batch' | 'each' | 'none' }} options
 *     updateAddress: false: the address rows are deleted by the same write (`jobs.remove`), not counted.
 * @returns {Promise<ReplyJobsResult>}
 */
export async function insertReplyJobs(executor, p, replies, { enqueueToken, updateAddress, savepoints = 'batch' }) {
    if (!replies.length) {
        return { added: [], notAdded: [] };
    }

    // In the order of the reply job ids: concurrent writes insert in one order
    const sorted = replies.toSorted((a, b) => (a.replyJobId < b.replyJobId ? -1 : 1));
    const options = { enqueueToken, updateAddress };

    if (savepoints === 'none') {
        await insert(executor, p, sorted, options);

        return { added: sorted, notAdded: [] };
    }

    if (savepoints === 'batch') {
        const error = await underSavepoint(executor, 'sqlane_reply', inner => insert(inner, p, sorted, options), {
            rethrow: isTransientDbError,
        });

        if (error === null) {
            return { added: sorted, notAdded: [] };
        }
    }

    return insertEach(executor, p, sorted, options);
}

/**
 * Moves the address off a job that forwarded it: its `reply_lane` cleared, and its address row's
 * `forwarded_to_job_id` set. One statement. Call it in the transaction that locked the job and its address.
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {{ jobId: string, nextJobId: string | null }} params nextJobId null: the job has no address row (a hand
 *     edit): only its `reply_lane` is cleared.
 */
export async function moveAddress(executor, p, { jobId, nextJobId }) {
    if (nextJobId === null) {
        await executor.run(`UPDATE ${p}jobs SET reply_lane = NULL WHERE id = $1`, [jobId]);

        return;
    }

    await executor.run(`
        WITH cleared AS (
            UPDATE ${p}jobs SET reply_lane = NULL WHERE id = $1
        )
        UPDATE ${p}replies SET forwarded_to_job_id = $2 WHERE id = $1
    `, [jobId, nextJobId]);
}
