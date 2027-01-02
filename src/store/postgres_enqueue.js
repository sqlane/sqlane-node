// Enqueue on PostgreSQL: one statement, atomic even outside a transaction.

import { homeOf } from '../limit_turns.js';

/**
 * A job as the input of the insert: a row of `jsonb_to_recordset`. Shared with the insert of the schedules.
 * @param {import('../new_job.js').NewJob} job
 * @returns {Record<string, unknown>}
 */
export function toJobInput(job) {
    /** @type {Record<string, unknown>} */
    const input = {
        id: job.id,
        lane: job.lane,
        // As text: a JSON null in a jsonb column of the recordset would be SQL NULL
        payload: job.payloadJson,
        limit_keys: job.limits.length ? job.limits.map(limit => limit.key) : null,
        limit_maxes: job.limits.length ? job.limits.map(limit => limit.max) : null,
        rate_limits: job.rateLimits.length ? job.rateLimits : null,
        max_attempts: job.maxAttempts,
        max_stalls: job.maxStalls,
        completed_retention_ms: job.completedRetentionMs,
        failed_retention_ms: job.failedRetentionMs,
        delay_ms: job.delayMs,
        run_at: job.runAt?.toISOString() ?? null,
    };

    // Only a job with a group: a missing key of the recordset is null, and the rows of the lanes without groups stay
    // as small as without the column
    if (job.fairGroup !== null) {
        input.fair_group = job.fairGroup;
    }

    // The key where a job of a lane with fair groups and global limits waits (limit_turns.js)
    const home = job.takesTurns ? homeOf(job) : null;

    if (home !== null) {
        input.blocked_on = home;
    }

    // Only a job with a reply address, as the group
    if (job.reply) {
        Object.assign(input, {
            reply_lane: job.reply.lane,
            // As text, as the payload
            correlation: job.reply.correlationJson,
            request_job_id: job.reply.requestJobId,
            request_lane: job.reply.requestLane,
            reply_count: job.reply.replyCount,
            reply_max_attempts: job.reply.maxAttempts,
            reply_max_stalls: job.reply.maxStalls,
            reply_completed_retention_ms: job.reply.completedRetentionMs,
            reply_failed_retention_ms: job.reply.failedRetentionMs,
        });
    }

    return input;
}

/**
 * The column of the fair group in the insert, only when a job has a group: an insert without groups runs on a schema
 * without `0011_fair_groups`.
 * @param {import('../new_job.js').NewJob[]} jobs
 * @returns {string} `, fair_group`, for the column list of the INSERT and of its SELECT; or '': the statement without
 *     groups, unchanged (its prepared statement too).
 */
export function fairGroupColumn(jobs) {
    return jobs.some(job => job.fairGroup !== null) ? ', fair_group' : '';
}

/**
 * The SQL of the reply addresses in the insert, only when a job has one: an insert without addresses is the statement
 * without addresses/groups, unchanged (its prepared statement too).
 * @param {string} p The table prefix.
 * @param {import('../new_job.js').NewJob[]} jobs
 * @returns {{ columns: string, jobColumn: string, returning: string, cte: string }} `columns`: of the recordset;
 *     `jobColumn`: for the column list of the INSERT of the jobs and of its SELECT; `returning`: more columns of
 *     `inserted`; `cte`: the insert of the addresses. All '' without addresses.
 */
function replySql(p, jobs) {
    if (!jobs.some(job => job.reply)) {
        return { columns: '', jobColumn: '', returning: '', cte: '' };
    }

    return {
        columns: ', reply_lane text, correlation text, request_job_id text, request_lane text, reply_count integer, '
            + 'reply_max_attempts integer, reply_max_stalls integer, reply_completed_retention_ms bigint, '
            + 'reply_failed_retention_ms bigint',
        jobColumn: ', reply_lane',
        returning: ', created_at',
        // The created_at of the job: the order of the addresses. A row left by a job deleted by hand belongs to the new
        // job: every column is the input's
        cte: `
        replies AS (
            INSERT INTO ${p}replies (id, reply_lane, correlation, request_job_id, request_lane, reply_count,
                max_attempts, max_stalls, completed_retention_ms, failed_retention_ms, forwarded_to_job_id,
                last_reply_job_id, created_at)
            SELECT i.id, i.reply_lane, i.correlation::jsonb, i.request_job_id, i.request_lane, i.reply_count,
                   i.reply_max_attempts, i.reply_max_stalls, i.reply_completed_retention_ms, i.reply_failed_retention_ms,
                   NULL, NULL, j.created_at
              FROM input i JOIN inserted j ON j.id = i.id
             WHERE i.reply_lane IS NOT NULL
            ON CONFLICT (id) DO UPDATE SET reply_lane = EXCLUDED.reply_lane, correlation = EXCLUDED.correlation,
                request_job_id = EXCLUDED.request_job_id, request_lane = EXCLUDED.request_lane,
                reply_count = EXCLUDED.reply_count, max_attempts = EXCLUDED.max_attempts,
                max_stalls = EXCLUDED.max_stalls, completed_retention_ms = EXCLUDED.completed_retention_ms,
                failed_retention_ms = EXCLUDED.failed_retention_ms, forwarded_to_job_id = NULL,
                last_reply_job_id = NULL, created_at = EXCLUDED.created_at
        ),`,
    };
}

/**
 * The SQL of the NOTIFY in the insert. Jobs of one lane: a NOTIFY of the lane ($4) when the insert created a job, the
 * statement of one lane unchanged (its prepared statement too). Jobs of several lanes: a NOTIFY of each lane that got a
 * job, and `inserted` returns the lanes.
 * @param {import('../new_job.js').NewJob[]} jobs
 * @returns {{ returning: string, notified: string, params: unknown[] }} `returning`: more columns of `inserted`;
 *     `notified`: the CTE; `params`: from $4 on.
 */
function notifySql(jobs) {
    const lane = jobs[0]?.lane;

    if (jobs.every(job => job.lane === lane)) {
        return {
            returning: '',
            notified: 'SELECT pg_notify($3, $4) FROM (SELECT FROM inserted LIMIT 1) AS created WHERE $3::text IS NOT NULL',
            params: [lane ?? null],
        };
    }

    return {
        returning: ', lane',
        notified: 'SELECT pg_notify($3, lane) FROM (SELECT DISTINCT lane FROM inserted) AS created '
            + 'WHERE $3::text IS NOT NULL',
        params: [],
    };
}

/**
 * What an insert adds for jobs of lanes with fair groups and global limits: the key of their home. The join gives no
 * row and names a table of `0015_limit_turns`: without it nothing would start these jobs, so the insert fails.
 * @param {string} p
 * @param {readonly import('../new_job.js').NewJob[]} jobs
 * @returns {{ home: string, turns: string }} `home`: a column. `turns`: a join for the input. Empty without
 *     such a job.
 */
export const turnsSql = (p, jobs) => (jobs.some(job => job.takesTurns)
    ? { home: ', blocked_on', turns: ` LEFT JOIN (SELECT 1 FROM ${p}limit_turns LIMIT 0) AS turns ON true` }
    : { home: '', turns: '' });

/**
 * Inserts the jobs, their payloads and their reply addresses. With a notify channel, a NOTIFY of each lane that got a
 * job, in the same statement.
 * @param {import('../types.js').Executor} executor
 * @param {string} p The table prefix.
 * @param {import('../new_job.js').NewJob[]} jobs Their ids are distinct; of one lane or more.
 * @param {{ enqueueToken: string, notifyChannel?: string | null }} options
 * @returns {Promise<Set<string>>} The ids that this call created.
 */
export async function insertJobsPostgres(executor, p, jobs, { enqueueToken, notifyChannel = null }) {
    const input = jobs.map(toJobInput);
    const group = fairGroupColumn(jobs);
    const { home, turns } = turnsSql(p, jobs);
    const reply = replySql(p, jobs);
    const notify = notifySql(jobs);
    const rows = await executor.query(`
        WITH input AS (
            SELECT * FROM jsonb_to_recordset($1::text::jsonb) AS r(
                  id text, lane text, payload text, limit_keys text[], limit_maxes integer[], rate_limits jsonb,
                  max_attempts integer, max_stalls integer, completed_retention_ms bigint, failed_retention_ms bigint,
                  delay_ms bigint, run_at timestamptz${group && ', fair_group text'}${home && ', blocked_on text'}${reply.columns}
            )
        ),
        inserted AS (
            INSERT INTO ${p}jobs (id, lane, status, run_at, max_attempts, max_stalls, limit_keys, limit_maxes,
                rate_limits, enqueue_token, completed_retention_ms, failed_retention_ms, created_at, updated_at${group}${home}${reply.jobColumn})
            SELECT id, lane, 'pending',
                   -- Truncated: timestamptz(3) rounds, and a rounded-up time is not due for the claim
                   COALESCE(run_at, date_trunc('milliseconds', clock_timestamp() + delay_ms * interval '1 millisecond')),
                   max_attempts, max_stalls, limit_keys, limit_maxes, rate_limits, $2, completed_retention_ms,
                   failed_retention_ms, clock_timestamp(), clock_timestamp()${group}${home}${reply.jobColumn}
              FROM input${turns} ORDER BY id
            ON CONFLICT (id) DO NOTHING
            RETURNING id${reply.returning}${notify.returning}
        ),${reply.cte}
        payloads AS (
            INSERT INTO ${p}payloads (id, payload)
            SELECT input.id, input.payload::jsonb FROM input JOIN inserted ON inserted.id = input.id
            ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload
        ),
        -- One NOTIFY per transaction and name: PostgreSQL drops the repeated ones
        notified AS (
            ${notify.notified}
        )
        -- The NOTIFY runs once, at the first created row
        SELECT id FROM inserted WHERE (SELECT count(*) FROM notified) >= 0
    `, [JSON.stringify(input), enqueueToken, notifyChannel, ...notify.params]);

    return new Set(rows.map(row => String(row.id)));
}
