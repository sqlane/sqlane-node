// Enqueue on MySQL: in the caller's transaction. MySQL has no RETURNING: the rows of this call are the rows with its
// enqueue token.

import { homeOf } from '../limit_turns.js';

/** Rows per INSERT: 13 placeholders a row stay far below the 65,535 of MySQL. */
const CHUNK_SIZE = 500;

/**
 * @param {Date} date
 * @returns {string} The UTC time, as DATETIME(3) reads it.
 */
function toUtcDatetime(date) {
    return date.toISOString().replace('T', ' ').replace('Z', '');
}

/**
 * @param {import('../new_job.js').NewJob} job
 * @returns {{ sql: string, params: unknown[] }} The run_at expression of the job.
 */
function runAtSql(job) {
    return job.runAt
        ? { sql: '?', params: [toUtcDatetime(job.runAt)] }
        : { sql: 'UTC_TIMESTAMP(3) + INTERVAL ? MICROSECOND', params: [job.delayMs * 1000] };
}

/**
 * @param {import('../new_job.js').NewJob} job
 * @returns {string | null} The key where a job of a lane with fair groups and global limits waits from its enqueue
 *     (mysql_turns.js): it is `blocked` there. Not a delayed one: a turn brings it home once it is due.
 */
export const homeAtEnqueue = job => (job.takesTurns && !job.runAt && job.delayMs <= 0 ? homeOf(job) : null);

/**
 * The subquery gives nothing and names a table of `0015_limit_turns`: without it nothing would start the jobs of lanes
 * with fair groups and global limits, so the insert fails.
 * @param {string} p
 * @returns {string} The value of the home of the first job of such an insert, a parameter.
 */
export const homeSql = p => `COALESCE(?, (SELECT limit_key FROM ${p}limit_turns LIMIT 0))`;

/**
 * @param {import('../types.js').Executor} executor
 * @param {string} p
 * @param {import('../new_job.js').NewJob[]} jobs
 * @param {string} enqueueToken
 * @returns {Promise<Set<string>>} The ids that this call created.
 */
async function insertChunk(executor, p, jobs, enqueueToken) {
    // The column of the fair group only when a job has a group: an insert without groups runs on a schema without
    // 0011_fair_groups
    const withGroups = jobs.some(job => job.fairGroup !== null);
    // The column of the reply address only when a job has one: the statements without addresses stay unchanged
    const withReplies = jobs.some(job => job.reply);
    const withHomes = jobs.some(job => job.takesTurns);
    const values = jobs.map((job, at) => `(?, ?, '${homeAtEnqueue(job) === null ? 'pending' : 'blocked'}', ${runAtSql(job).sql}, ?, ?, ?, ?, ?, ?, ?, ?, `
        + `UTC_TIMESTAMP(3), UTC_TIMESTAMP(3)${withGroups ? ', ?' : ''}${withReplies ? ', ?' : ''}${withHomes ? `, ${at === 0 ? homeSql(p) : '?'}` : ''})`);
    const params = jobs.flatMap((job) => {
        const row = [
            job.id,
            job.lane,
            ...runAtSql(job).params,
            job.maxAttempts,
            job.maxStalls,
            job.limits.length ? JSON.stringify(job.limits.map(limit => limit.key)) : null,
            job.limits.length ? JSON.stringify(job.limits.map(limit => limit.max)) : null,
            job.rateLimits.length ? JSON.stringify(job.rateLimits) : null,
            enqueueToken,
            job.completedRetentionMs,
            job.failedRetentionMs,
        ];

        if (withGroups) {
            row.push(job.fairGroup);
        }

        if (withReplies) {
            row.push(job.reply?.lane ?? null);
        }

        if (withHomes) {
            row.push(homeAtEnqueue(job));
        }

        return row;
    });

    // A duplicate id keeps its row: its token is not this one.
    await executor.query(`
        INSERT INTO ${p}jobs (id, lane, status, run_at, max_attempts, max_stalls, limit_keys, limit_maxes,
            rate_limits, enqueue_token, completed_retention_ms, failed_retention_ms, created_at, updated_at${withGroups ? ', fair_group' : ''}${withReplies ? ', reply_lane' : ''}${withHomes ? ', blocked_on' : ''})
        VALUES ${values.join(', ')}
        ON DUPLICATE KEY UPDATE id = id
    `, params);

    const ids = jobs.map(job => job.id);
    // With addresses: the created_at of each job, as µs since the epoch, for its address
    const createdAt = withReplies ? ', TIMESTAMPDIFF(MICROSECOND, \'1970-01-01\', created_at) AS created_us' : '';
    const rows = await executor.query(`
        SELECT id${createdAt} FROM ${p}jobs WHERE id IN (${ids.map(() => '?').join(', ')}) AND enqueue_token = ?
    `, [...ids, enqueueToken]);
    const created = new Set(rows.map(row => String(row.id)));
    const createdJobs = jobs.filter(job => created.has(job.id));

    if (createdJobs.length) {
        // A payload row without its job (a manual change) belongs to the new job.
        await executor.query(`
            INSERT INTO ${p}payloads (id, payload) VALUES ${createdJobs.map(() => '(?, ?)').join(', ')} AS new
            ON DUPLICATE KEY UPDATE payload = new.payload
        `, createdJobs.flatMap(job => [job.id, job.payloadJson]));
    }

    const createdReplies = createdJobs.filter(job => job.reply);

    if (createdReplies.length) {
        /** @type {Map<string, unknown>} */
        const createdUs = new Map(rows.map(row => [String(row.id), row.created_us]));

        // The created_at of the job, copied: the order of the addresses. A row left by a job deleted by hand belongs
        // to the new job: every column is this one's
        await executor.query(`
            INSERT INTO ${p}replies (id, reply_lane, correlation, request_job_id, request_lane, reply_count,
                max_attempts, max_stalls, completed_retention_ms, failed_retention_ms, forwarded_to_job_id,
                last_reply_job_id, created_at)
            VALUES ${createdReplies.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, '
                + '\'1970-01-01\' + INTERVAL ? MICROSECOND)').join(', ')} AS new
            ON DUPLICATE KEY UPDATE
                reply_lane = new.reply_lane, correlation = new.correlation, request_job_id = new.request_job_id,
                request_lane = new.request_lane, reply_count = new.reply_count, max_attempts = new.max_attempts,
                max_stalls = new.max_stalls, completed_retention_ms = new.completed_retention_ms,
                failed_retention_ms = new.failed_retention_ms, forwarded_to_job_id = NULL,
                last_reply_job_id = NULL, created_at = new.created_at
        `, createdReplies.flatMap((job) => {
            const reply = /** @type {import('../new_job.js').ReplyAddress} */ (job.reply);

            return [
                job.id,
                reply.lane,
                reply.correlationJson,
                reply.requestJobId,
                reply.requestLane,
                reply.replyCount,
                reply.maxAttempts,
                reply.maxStalls,
                reply.completedRetentionMs,
                reply.failedRetentionMs,
                // As text: a BIGINT may come back as a string or a bigint, and an integer stays exact
                String(createdUs.get(job.id)),
            ];
        }));
    }

    return created;
}

/**
 * Inserts the jobs, their payloads and their reply addresses. Call it in a transaction.
 * @param {import('../types.js').Executor} executor
 * @param {string} p The table prefix.
 * @param {import('../new_job.js').NewJob[]} jobs Their ids are distinct.
 * @param {string} enqueueToken
 * @returns {Promise<Set<string>>} The ids that this call created.
 */
export async function insertJobsMysql(executor, p, jobs, enqueueToken) {
    const created = new Set();
    // In the order of the ids: concurrent enqueues lock the rows in one order, without deadlocks.
    const sortedJobs = jobs.toSorted((a, b) => (a.id < b.id ? -1 : 1));

    for (let start = 0; start < sortedJobs.length; start += CHUNK_SIZE) {
        const chunk = sortedJobs.slice(start, start + CHUNK_SIZE);
        // oxlint-disable-next-line no-await-in-loop -- one connection: the chunks run one after the other
        const chunkCreated = await insertChunk(executor, p, chunk, enqueueToken);

        for (const id of chunkCreated) {
            created.add(id);
        }
    }

    return created;
}
