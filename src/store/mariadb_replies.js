// The reply addresses on MariaDB: the lock of the addresses of jobs that end, and the insert of their reply jobs.
// Every write that adds a reply runs in a transaction: lockAddresses, the end's own write, then insertReplyJobs. A copy
// of the MySQL version, changed where MariaDB differs: keep the two in step. The writes by a list of keys force the
// index: on a small table, MariaDB scans the whole table instead, and waits for the rows that other processes hold. The
// DELETE of several rows uses the multi-table form, which takes hints.
import { isTransientDbError } from '../transient_error.js';
import { addressOf } from '../reply_payload.js';

/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {import('../reply_payload.js').ReplyJob} ReplyJob */
/** @typedef {import('../reply_payload.js').ReplyJobsResult} ReplyJobsResult */

const NOW = 'UTC_TIMESTAMP(3)';
/** Rows per statement: at most 11 placeholders a row stay far below the 65,535 of MariaDB. */
const CHUNK_SIZE = 500;
/**
 * The payload bytes of the replies of one chunk: a statement stays below `max_allowed_packet` (MariaDB 16 MiB, MySQL
 * 64 MiB by default). A reply of more goes alone.
 */
const CHUNK_PAYLOAD_BYTES = 4 * 1024 * 1024;
/**
 * The columns of an address, one lowercase word each: no driver transform renames them. Null without an address row.
 * @type {string}
 */
const ADDRESS_COLUMNS = `j.id AS id, r.reply_lane AS replylane, CAST(r.correlation AS CHAR) AS correlation,
    r.request_job_id AS requestid, r.request_lane AS requestlane, r.reply_count AS replies, r.max_attempts AS attempts,
    r.max_stalls AS stalls, r.completed_retention_ms AS keepcompleted, r.failed_retention_ms AS keepfailed`;

/**
 * @param {number} count
 * @returns {string}
 */
function placeholders(count) {
    return Array.from({ length: count }, () => '?').join(', ');
}

/**
 * @template T
 * @param {readonly T[]} items
 * @returns {T[][]} Of CHUNK_SIZE.
 */
function chunksOf(items) {
    /** @type {T[][]} */
    const chunks = [];

    for (let start = 0; start < items.length; start += CHUNK_SIZE) {
        chunks.push(items.slice(start, start + CHUNK_SIZE));
    }

    return chunks;
}

/**
 * @param {readonly ReplyJob[]} replies
 * @returns {ReplyJob[][]} Of at most CHUNK_SIZE replies, and of at most CHUNK_PAYLOAD_BYTES of payloads, but one.
 */
function replyChunksOf(replies) {
    /** @type {ReplyJob[][]} */
    const chunks = [];
    /** @type {ReplyJob[]} */
    let chunk = [];
    let bytes = 0;

    for (const reply of replies) {
        const size = Buffer.byteLength(reply.payloadJson);

        if (chunk.length && (chunk.length === CHUNK_SIZE || bytes + size > CHUNK_PAYLOAD_BYTES)) {
            chunks.push(chunk);
            chunk = [];
            bytes = 0;
        }

        chunk.push(reply);
        bytes += size;
    }

    if (chunk.length) {
        chunks.push(chunk);
    }

    return chunks;
}

/**
 * Locks the jobs that hold an address, among the given ones, and reads their addresses: the only read of the address
 * rows. A job that does not hold one (`reply_lane` NULL), or fails a filter, is left out: the database decides which
 * jobs reply. A job whose address row is missing (a hand edit) comes with `found: false`. A locking read: current in
 * a caller's REPEATABLE READ transaction too (with `innodb_snapshot_isolation`, a job row changed after the snapshot
 * fails with 1020: nothing written). MariaDB has no FOR UPDATE OF: the address rows are locked too.
 *
 * Invariant: every write of an address row changes its job row in the same transaction, so that the job no longer
 * passes the filters of a later call (an end clears the lock token and leaves running, pending or blocked; a forward
 * clears `reply_lane`). A new writer of address rows that leaves its job passing the filters must lock the job row
 * first.
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {import('../reply_payload.js').AddressFilter} filter
 * @returns {Promise<import('../reply_payload.js').JobAddress[]>} In the order of the job ids.
 */
export async function lockAddresses(executor, p, { ids, lockTokens, statuses }) {
    // In the order of the ids: concurrent writes lock the rows in one order, without deadlocks
    const pairs = ids.map((id, index) => ({ id, lockToken: lockTokens?.[index] }))
        .toSorted((a, b) => (a.id < b.id ? -1 : 1));
    const rows = [];

    for (const chunk of chunksOf(pairs)) {
        // `id IN`: the range on the primary key; the pairs only check the lock tokens
        const owned = lockTokens ? ` AND (j.id, j.lock_token) IN (${chunk.map(() => '(?, ?)').join(', ')})` : '';
        const status = statuses ? ` AND j.status IN (${placeholders(statuses.length)})` : '';
        // oxlint-disable-next-line no-await-in-loop -- one connection: the chunks run one after the other
        rows.push(...await executor.query(`
            SELECT ${ADDRESS_COLUMNS}
              FROM ${p}jobs j FORCE INDEX (PRIMARY)
              LEFT JOIN ${p}replies r FORCE INDEX (PRIMARY) ON r.id = j.id AND r.created_at = j.created_at
             WHERE j.id IN (${placeholders(chunk.length)})${owned}${status} AND j.reply_lane IS NOT NULL
             ORDER BY j.id
               FOR UPDATE
        `, [
            ...chunk.map(pair => pair.id),
            ...lockTokens ? chunk.flatMap(pair => [pair.id, pair.lockToken]) : [],
            ...statuses ?? [],
        ]));
    }

    return rows.map(addressOf);
}

/**
 * Inserts the reply jobs, their payloads, and counts them on their addresses: the count last, so that a refusal never
 * needs to undo it.
 * @param {Executor} executor
 * @param {string} p
 * @param {ReplyJob[]} replies A chunk of replyChunksOf.
 * @param {{ enqueueToken: string, updateAddress: boolean }} options
 */
async function insert(executor, p, replies, { enqueueToken, updateAddress }) {
    // Reply jobs are plain: no limits, no fair group, no address of their own
    await executor.run(`
        INSERT INTO ${p}jobs (id, lane, status, run_at, max_attempts, max_stalls, enqueue_token,
            completed_retention_ms, failed_retention_ms, created_at, updated_at)
        VALUES ${replies.map(() => `(?, ?, 'pending', ${NOW}, ?, ?, ?, ?, ?, ${NOW}, ${NOW})`).join(', ')}
    `, replies.flatMap(reply => [
        reply.replyJobId,
        reply.address.replyLane,
        reply.address.maxAttempts,
        reply.address.maxStalls,
        enqueueToken,
        reply.address.completedRetentionMs,
        reply.address.failedRetentionMs,
    ]));
    await executor.run(`
        INSERT INTO ${p}payloads (id, payload) VALUES ${replies.map(() => '(?, ?)').join(', ')}
    `, replies.flatMap(reply => [reply.replyJobId, reply.payloadJson]));

    if (updateAddress) {
        await executor.run(`
            UPDATE ${p}replies FORCE INDEX (PRIMARY)
               SET reply_count = reply_count + 1,
                   last_reply_job_id = CASE id ${replies.map(() => 'WHEN ? THEN ?').join(' ')} END
             WHERE id IN (${placeholders(replies.length)})
        `, [...replies.flatMap(reply => [reply.jobId, reply.replyJobId]), ...replies.map(reply => reply.jobId)]);
    }
}

/**
 * Inserts the replies; on a refusal, removes what of them was written. No savepoint: some drivers send every
 * statement as a prepared statement (Prisma). MariaDB rolls back only the failed statement: the rows of the earlier
 * statements are deleted. The reply job ids are new: no other writer owns them.
 * @param {Executor} executor
 * @param {string} p
 * @param {ReplyJob[]} replies A chunk of replyChunksOf.
 * @param {{ enqueueToken: string, updateAddress: boolean }} options
 * @returns {Promise<unknown>} The error that refused them; null: added.
 */
async function insertOrUndo(executor, p, replies, options) {
    try {
        await insert(executor, p, replies, options);

        return null;
    } catch (error) {
        // A deadlock rolls back the whole transaction: the write runs again
        if (isTransientDbError(error)) {
            throw error;
        }

        const ids = replies.map(reply => reply.replyJobId);

        await executor.run(`
            DELETE j FROM ${p}jobs j FORCE INDEX (PRIMARY)
             WHERE j.id IN (${placeholders(ids.length)}) AND j.enqueue_token = ?
        `, [...ids, options.enqueueToken]);
        await executor.run(
            `DELETE pl FROM ${p}payloads pl FORCE INDEX (PRIMARY) WHERE pl.id IN (${placeholders(ids.length)})`,
            ids,
        );

        return error;
    }
}

/**
 * Adds the reply jobs, with their payloads, and counts them on their addresses (`reply_count`, `last_reply_job_id`).
 * Call it in the transaction of `lockAddresses`, after the end's own write, for the jobs that this write changed: one
 * reply per job. Their reply jobs are due at once.
 *
 * A refused reply (a database error that is not transient) leaves nothing of it: the replies of a chunk (by count
 * and payload bytes) are written together; on a refusal, what was written is deleted, then each runs alone. A
 * transient error (a deadlock) is thrown: the whole write runs again.
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {ReplyJob[]} replies
 * @param {{ enqueueToken: string, updateAddress: boolean }} options updateAddress: false: the address rows are deleted
 *     by the same write (`jobs.remove`), not counted.
 * @returns {Promise<import('../reply_payload.js').ReplyJobsResult>}
 */
export async function insertReplyJobs(executor, p, replies, options) {
    /** @type {ReplyJobsResult} */
    const result = { added: [], notAdded: [] };
    // In the order of the reply job ids: concurrent writes insert in one order
    const sorted = replies.toSorted((a, b) => (a.replyJobId < b.replyJobId ? -1 : 1));

    for (const chunk of replyChunksOf(sorted)) {
        // oxlint-disable-next-line no-await-in-loop -- one connection: the chunks run one after the other
        if (await insertOrUndo(executor, p, chunk, options) === null) {
            result.added.push(...chunk);
            continue;
        }

        for (const reply of chunk) {
            // oxlint-disable-next-line no-await-in-loop -- one connection
            const error = await insertOrUndo(executor, p, [reply], options);

            if (error === null) {
                result.added.push(reply);
            } else {
                result.notAdded.push({ reply, error });
            }
        }
    }

    return result;
}

/**
 * Moves the address off a job that forwarded it: its `reply_lane` cleared, and its address row's
 * `forwarded_to_job_id` set. Call it in the transaction that locked the job and its address.
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {{ jobId: string, nextJobId: string | null }} params nextJobId null: the job has no address row (a hand
 *     edit): only its `reply_lane` is cleared.
 */
export async function moveAddress(executor, p, { jobId, nextJobId }) {
    await executor.run(`UPDATE ${p}jobs SET reply_lane = NULL WHERE id = ?`, [jobId]);

    if (nextJobId !== null) {
        await executor.run(`UPDATE ${p}replies SET forwarded_to_job_id = ? WHERE id = ?`, [nextJobId, jobId]);
    }
}
