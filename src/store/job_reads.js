// The reads of sqlane.jobs: one job by its id, and a page of the jobs of a lane, of a reply lane, or of both. Plain
// reads on the queue's pool, without a lock. MySQL and MariaDB share their SQL: JSON as text, times as epoch ms that
// SQL computes. The reply address of a job is its row of `replies` with the same id and the same `created_at`: an
// orphan row of an earlier job of that id (a job deleted by hand) matches no job. The progress of a job is its row of
// `progress` written by its current run: while it runs, with its lock token; a row of an earlier run is not seen.
import { splitConcurrencyKey } from '../concurrency_keys.js';
import { parseRateKey } from '../rate_limit_shape.js';
import { isRateKey } from '../rate_keys.js';
import { jobScheduleOf } from '../schedule_ids.js';
import { hasShownStatus, lanesInTurns, shownStatusOf, splitsWaiting, statusColumns } from './shown_status.js';

/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {import('../types.js').JobRecord} JobRecord */
/** @typedef {'mysql' | 'postgres'} Family */

/**
 * The SQL of one family.
 * @typedef {object} FamilySql
 * @property {(column: string) => string} epochMs A time as epoch ms, whatever the time zone of the session.
 * @property {(column: string) => string} json A JSON column as text.
 * @property {(column: string) => string} array An array of keys or maxes as JSON text.
 * @property {(ms: number, param: (value: unknown) => string) => string} time A time parameter, typed as the column.
 * @property {(index: number) => string} placeholder
 */

/** @type {Record<Family, FamilySql>} */
const SQL = {
    mysql: {
        epochMs: column => `TIMESTAMPDIFF(MICROSECOND, '1970-01-01', ${column}) DIV 1000`,
        json: column => `CAST(${column} AS CHAR)`,
        array: column => `CAST(${column} AS CHAR)`,
        // A UTC DATETIME, as enqueue sends runAt: no conversion by the time zone of the session
        time: (ms, param) => param(new Date(ms).toISOString().replace('T', ' ').replace('Z', '')),
        placeholder: () => '?',
    },
    postgres: {
        epochMs: column => `(EXTRACT(EPOCH FROM ${column}) * 1000)::bigint`,
        json: column => `${column}::text`,
        array: column => `array_to_json(${column})::text`,
        time: (ms, param) => `${param(new Date(ms).toISOString())}::timestamptz`,
        placeholder: index => `$${index}`,
    },
};

/**
 * The columns of a job, its reply address (`r`), its progress (`g`), and its payload.
 * @param {Family} family
 * @param {string} p
 * @param {boolean} withPayload
 * @returns {string}
 */
function columnsOf(family, p, withPayload) {
    const { epochMs, json, array } = SQL[family];
    const payload = withPayload ? `, ${json('pl.payload')} AS payload, pl.id IS NOT NULL AS payload_found` : '';
    const reply = `r.reply_lane AS reply_to_lane, ${json('r.correlation')} AS correlation,
            r.request_job_id AS request_job_id, r.request_lane AS request_lane,
            r.forwarded_to_job_id AS forwarded_to_job_id, r.last_reply_job_id AS last_reply_job_id`;
    const progress = `${json('g.value')} AS progress_value, ${epochMs('g.updated_at')} AS progress_at_ms`;

    return `j.id, j.lane, ${statusColumns(family, p)}, j.attempts, j.max_attempts, j.stalls, j.max_stalls,
            ${array('j.limit_keys')} AS limit_keys, ${array('j.limit_maxes')} AS limit_maxes,
            ${json('j.rate_limits')} AS rate_limits, j.blocked_on, ${json('j.last_error')} AS last_error,
            j.timed_out_at IS NOT NULL AS timed_out,
            ${epochMs('j.run_at')} AS run_at_ms, ${epochMs('j.created_at')} AS created_at_ms,
            ${epochMs('j.started_at')} AS started_at_ms, ${epochMs('j.finished_at')} AS finished_at_ms,
            ${epochMs('j.expires_at')} AS expires_at_ms, ${reply}, ${progress}${payload}`;
}

/**
 * @param {Family} family
 * @param {string} p
 * @returns {string} The join of the reply address of the job `j`, when it has one: by primary key. MySQL 8.4 would
 *     scan a small table of addresses for each job without the hint.
 */
function replyJoin(family, p) {
    const hint = family === 'postgres' ? '' : ' FORCE INDEX (PRIMARY)';

    return `LEFT JOIN ${p}replies r${hint} ON r.id = j.id AND r.created_at = j.created_at`;
}

/**
 * @param {Family} family
 * @param {string} p
 * @returns {string} The join of the progress of the job `j`: of its current run only, by primary key.
 */
function progressJoin(family, p) {
    const hint = family === 'postgres' ? '' : ' FORCE INDEX (PRIMARY)';

    return `LEFT JOIN ${p}progress g${hint} ON g.id = j.id AND g.lock_token = j.lock_token AND j.status = 'running'`;
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function stringOrNull(value) {
    return value === null || value === undefined ? null : String(value);
}

/**
 * @param {Record<string, unknown>} row
 * @returns {JobRecord['replyTo']}
 */
function replyToOf(row) {
    if (row.reply_to_lane === null || row.reply_to_lane === undefined) {
        return null;
    }

    return {
        type: 'lane',
        lane: String(row.reply_to_lane),
        correlation: parsed(row.correlation),
        requestJob: { id: String(row.request_job_id), lane: String(row.request_lane) },
        forwardedToJobId: stringOrNull(row.forwarded_to_job_id),
        lastReplyJobId: stringOrNull(row.last_reply_job_id),
    };
}

/**
 * @param {unknown} ms
 * @returns {Date | null}
 */
function dateOf(ms) {
    return ms === null || ms === undefined ? null : new Date(Number(ms));
}

/**
 * @param {unknown} value A JSON column as text, or null.
 * @returns {any}
 */
function parsed(value) {
    return value === null || value === undefined ? null : JSON.parse(String(value));
}

/**
 * @param {string} stored A key that a job is blocked on.
 * @returns {JobRecord['blockedOn']}
 */
function blockedOnOf(stored) {
    return isRateKey(stored)
        ? { type: 'rate', ...parseRateKey(stored) }
        : { type: 'concurrency', ...splitConcurrencyKey(stored) };
}

/**
 * @param {Record<string, unknown>} row
 * @returns {JobRecord}
 */
function recordOf(row) {
    const id = String(row.id);
    /** @type {string[]} */
    const keys = parsed(row.limit_keys) ?? [];
    const { status, blockedOn } = shownStatusOf(row, keys);
    const waitsFor = blockedOn ?? row.blocked_on ?? null;
    /** @type {number[]} */
    const maxes = parsed(row.limit_maxes) ?? [];
    /** @type {import('../rate_keys.js').GlobalRateLimit[]} */
    const rates = parsed(row.rate_limits) ?? [];
    const found = row.payload_found !== undefined && Boolean(Number(row.payload_found));

    return {
        id,
        lane: String(row.lane),
        status,
        attemptsMade: Number(row.attempts),
        maxAttempts: Number(row.max_attempts),
        stalls: Number(row.stalls),
        maxStalls: Number(row.max_stalls),
        runAt: /** @type {Date} */ (dateOf(row.run_at_ms)),
        enqueuedAt: /** @type {Date} */ (dateOf(row.created_at_ms)),
        startedAt: dateOf(row.started_at_ms),
        finishedAt: dateOf(row.finished_at_ms),
        expiresAt: dateOf(row.expires_at_ms),
        schedule: jobScheduleOf(id),
        stuck: status === 'running' && Boolean(Number(row.timed_out)),
        lastError: parsed(row.last_error),
        globalConcurrencyLimits: keys.map((stored, at) => {
            const { limit, key } = splitConcurrencyKey(stored);

            return { limit, key, max: Number(maxes[at]) };
        }),
        globalRateLimits: rates.map((rate) => {
            const { limit, key } = parseRateKey(rate.key);

            return { limit, key, max: rate.max, per: rate.per_us / 1000, burst: rate.burst, cost: rate.cost };
        }),
        blockedOn: status === 'blocked' && waitsFor !== null ? blockedOnOf(String(waitsFor)) : null,
        replyTo: replyToOf(row),
        progress: row.progress_value === null || row.progress_value === undefined
            ? null
            : { value: parsed(row.progress_value), updatedAt: /** @type {Date} */ (dateOf(row.progress_at_ms)) },
        ...(found && { payload: parsed(row.payload) }),
    };
}

/**
 * One job by its full id, with its payload. Null: no such job.
 * @param {Executor} executor
 * @param {Family} family
 * @param {string} p
 * @param {string} id
 * @returns {Promise<JobRecord | null>}
 */
export async function getJob(executor, family, p, id) {
    const [row] = await executor.query(`
        SELECT ${columnsOf(family, p, true)}
          FROM ${p}jobs j ${replyJoin(family, p)} ${progressJoin(family, p)}
          LEFT JOIN ${p}payloads pl ON pl.id = j.id
         WHERE j.id = ${SQL[family].placeholder(1)}
    `, [id]);

    return row ? recordOf(row) : null;
}

/**
 * @typedef {object} ListParams
 * @property {string | null} lane Null: every lane; then `replyLane` is set.
 * @property {string | null} replyLane The jobs whose reply address has this lane. Null: with an address or without.
 * @property {string | null} [scheduleKey] With `lane`: the jobs of this schedule of the lane. Null or absent: any job.
 * @property {readonly import('../types.js').JobStatus[] | null} statuses Null: every status.
 * @property {number} limit
 * @property {{ enqueuedAtMs: number, id: string } | null} after The last job of the previous page.
 * @property {boolean} includePayload
 */

/**
 * A page of the jobs of a lane, newest first: by enqueue time, then by id. One row more than the limit tells whether
 * a next page exists. Both families seek in the index `(lane, created_at, id)` of 0008_job_list: PostgreSQL with
 * a row comparison, which it does not do with an OR; MySQL and MariaDB with the OR, which they turn into ranges, and an
 * index hint, without which MariaDB 10.11 filters the rows of the lane, and MySQL 8.4 and MariaDB 11.8 sort the rows of
 * a status.
 *
 * With `replyLane`: with a lane, the same walk, each job joined to its address by primary key (MySQL and MariaDB: in
 * that order, `STRAIGHT_JOIN`). Without a lane, the walk is on the index `(reply_lane, created_at, id)` of
 * `replies`, each address joined to its job by primary key: the same order, since an address has the `created_at` of
 * its job. It reads every address of the reply lane until the page fills: a status filter reads past the jobs of other
 * statuses.
 * @param {Executor} executor
 * @param {Family} family
 * @param {string} p
 * @param {ListParams} params
 * @returns {Promise<{ jobs: JobRecord[], last: { enqueuedAtMs: number, id: string } | null }>} `last`: the last job of
 *     the page, when a next page may exist.
 */
export async function listJobs(executor, family, p, {
    lane,
    replyLane,
    scheduleKey = null,
    statuses,
    limit,
    after,
    includePayload,
}) {
    const sql = SQL[family];
    const mysql = family !== 'postgres';
    /** @type {unknown[]} */
    const params = [];
    const param = (/** @type {unknown} */ value) => {
        params.push(value);

        return sql.placeholder(params.length);
    };
    // The table whose index the walk seeks in: the order and the keyset are on its columns
    const walk = lane === null ? 'r' : 'j';
    const on = 'ON r.id = j.id AND r.created_at = j.created_at';
    // The jobs of a schedule: a range of the primary key, `<lane>:schedule:<key>:` (`;` follows `:`), then sorted
    const jobsIndex = scheduleKey === null ? `${p}jobs_list` : 'PRIMARY';
    let from;

    if (lane === null) {
        from = mysql
            ? `${p}replies r FORCE INDEX (${p}replies_lane) STRAIGHT_JOIN ${p}jobs j FORCE INDEX (PRIMARY) ${on}`
            : `${p}replies r JOIN ${p}jobs j ${on}`;
    } else if (replyLane === null) {
        from = `${p}jobs j${mysql ? ` FORCE INDEX (${jobsIndex})` : ''} ${replyJoin(family, p)}`;
    } else {
        const replies = `${p}replies r${mysql ? ' FORCE INDEX (PRIMARY)' : ''} ${on} AND r.reply_lane = ${
            param(replyLane)}`;

        from = mysql
            ? `${p}jobs j FORCE INDEX (${jobsIndex}) STRAIGHT_JOIN ${replies}`
            : `${p}jobs j JOIN ${replies}`;
    }

    const conditions = [lane === null ? `r.reply_lane = ${param(replyLane)}` : `j.lane = ${param(lane)}`];

    if (statuses) {
        const stored = `j.status IN (${statuses.map(status => param(status)).join(', ')})`;
        // The stored status has an index, the shown one has none: only for a lane that needs it
        const isComputed = splitsWaiting(statuses)
            && (lane === null || (await lanesInTurns(executor, family, p, [lane])).length > 0);

        conditions.push(isComputed ? hasShownStatus(family, p, statuses, stored) : stored);
    }

    if (scheduleKey !== null) {
        const prefix = `${lane}:schedule:${scheduleKey}:`;
        const length = mysql ? 'CHAR_LENGTH' : 'length';

        // The id of a scheduled time (an ISO time) or of a run-now job: not that of a longer key with this prefix
        conditions.push(`j.id >= ${param(prefix)} AND j.id < ${param(`${prefix.slice(0, -1)};`)}
            AND (${length}(j.id) = ${param(prefix.length + 24)}
                OR (${length}(j.id) = ${param(prefix.length + 34)}
                    AND SUBSTRING(j.id, ${param(prefix.length + 1)}, 8) = ${param('run_now:')}))`);
    }

    if (after) {
        conditions.push(mysql
            ? `(${walk}.created_at < ${sql.time(after.enqueuedAtMs, param)}
               OR (${walk}.created_at = ${sql.time(after.enqueuedAtMs, param)} AND ${walk}.id < ${param(after.id)}))`
            : `(${walk}.created_at, ${walk}.id) < (${sql.time(after.enqueuedAtMs, param)}, ${param(after.id)})`);
    }

    const join = ` ${progressJoin(family, p)}${includePayload ? ` LEFT JOIN ${p}payloads pl ON pl.id = j.id` : ''}`;
    const rows = await executor.query(`
        SELECT ${columnsOf(family, p, includePayload)}
          FROM ${from}${join}
         WHERE ${conditions.join(' AND ')}
         ORDER BY ${walk}.created_at DESC, ${walk}.id DESC
         LIMIT ${param(limit + 1)}
    `, params);
    const page = rows.slice(0, limit);
    const last = rows.length > limit ? page.at(-1) : undefined;

    const jobs = page.map(recordOf);

    return {
        // The rare id of a longer key that passes the filter of the length (its suffix does not parse) is left out
        jobs: scheduleKey === null ? jobs : jobs.filter(job => job.schedule?.key === scheduleKey),
        last: last ? { enqueuedAtMs: Number(last.created_at_ms), id: String(last.id) } : null,
    };
}
