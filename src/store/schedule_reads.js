// The reads of sqlane.schedules: one schedule by its lane and key, and a page of schedules by lane and key. Plain
// reads on the queue's pool, without a lock, each with its last job joined by primary key. See docs/design.md ›
// Schedules.
import { jobScheduleOf } from '../schedule_ids.js';

/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {'mysql' | 'postgres'} Family */

/**
 * The SQL of one family.
 * @typedef {object} FamilySql
 * @property {(column: string) => string} epochMs
 * @property {(column: string) => string} json A JSON column as text.
 * @property {string} key The key column, quoted when it must be.
 * @property {(index: number) => string} placeholder
 */

/** @type {Record<Family, FamilySql>} */
const SQL = {
    mysql: {
        epochMs: column => `TIMESTAMPDIFF(MICROSECOND, '1970-01-01', ${column}) DIV 1000`,
        json: column => `CAST(${column} AS CHAR)`,
        key: '`key`',
        placeholder: () => '?',
    },
    postgres: {
        epochMs: column => `floor(EXTRACT(EPOCH FROM ${column}) * 1000)::bigint`,
        json: column => `${column}::text`,
        key: 'key',
        placeholder: index => `$${index}`,
    },
};

/**
 * @param {Family} family
 * @param {boolean} withPayload
 * @returns {string} The columns of a schedule (`s`) and of its last job (`j`).
 */
function columnsOf(family, withPayload) {
    const { epochMs, json, key } = SQL[family];

    return `s.lane, s.${key} AS schedule_key, s.defined_in, s.timing_cron, s.timing_time_zone, s.timing_every_ms,
            ${epochMs('s.every_from')} AS every_from_ms, s.catch_up, s.overlap, s.jitter_ms,
            ${epochMs('s.paused_at')} AS paused_at_ms, ${epochMs('s.next_scheduled_at')} AS next_ms,
            ${epochMs('s.last_slot_at')} AS last_slot_ms, s.last_job_id,
            ${epochMs('s.last_job_scheduled_at')} AS last_job_scheduled_ms, s.last_job_late,
            ${epochMs('s.created_at')} AS created_at_ms,
            j.status AS job_status, ${epochMs('j.finished_at')} AS job_finished_ms,
            ${json('j.last_error')} AS job_error${withPayload ? `, ${json('s.payload')} AS payload` : ''}`;
}

/**
 * @param {unknown} ms
 * @returns {Date | null}
 */
function dateOf(ms) {
    return ms === null || ms === undefined ? null : new Date(Number(ms));
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function numberOf(value) {
    return value === null || value === undefined ? null : Number(value);
}

/**
 * @param {Record<string, unknown>} row
 * @returns {import('../types.js').ScheduleLastJob | null}
 */
function lastJobOf(row) {
    if (row.last_job_id === null) {
        return null;
    }

    const id = String(row.last_job_id);
    const scheduledAt = dateOf(row.last_job_scheduled_ms) ?? jobScheduleOf(id)?.scheduledAt ?? null;

    return {
        id,
        scheduledAt: /** @type {Date} */ (scheduledAt),
        late: row.last_job_late !== null && Boolean(Number(row.last_job_late)),
        status: row.job_status === null ? 'removed' : /** @type {import('../types.js').JobStatus} */ (row.job_status),
        finishedAt: dateOf(row.job_finished_ms),
        error: row.job_error === null ? null : JSON.parse(String(row.job_error)),
    };
}

/**
 * @param {Record<string, unknown>} row
 * @param {boolean} withPayload
 * @returns {import('../types.js').ScheduleRecord}
 */
function recordOf(row, withPayload) {
    const pausedAt = dateOf(row.paused_at_ms);

    return {
        lane: String(row.lane),
        key: String(row.schedule_key),
        definedIn: row.defined_in === 'database' ? 'database' : 'code',
        timing: {
            cron: row.timing_cron === null ? null : String(row.timing_cron),
            timeZone: row.timing_time_zone === null ? null : String(row.timing_time_zone),
            every: numberOf(row.timing_every_ms),
            everyFrom: dateOf(row.every_from_ms),
        },
        ...(withPayload && row.payload !== null && { payload: JSON.parse(String(row.payload)) }),
        // Labels: stored from 11.0's S4
        labels: {},
        catchUp: row.catch_up === 'none' ? 'none' : 'latest',
        overlap: row.overlap === 'prevent' ? 'prevent' : 'allow',
        jitter: numberOf(row.jitter_ms),
        paused: pausedAt !== null,
        pauses: pausedAt === null ? [] : [{ reason: 'paused_globally', pausedAt }],
        nextScheduledAt: pausedAt === null ? dateOf(row.next_ms) : null,
        overdueMs: null,
        lastScheduledAt: dateOf(row.last_slot_ms),
        lastJob: lastJobOf(row),
        failedJobsInARow: 0,
        firingProblem: null,
        createdAt: /** @type {Date} */ (dateOf(row.created_at_ms)),
    };
}

/**
 * One schedule, with its payload. Null: none.
 * @param {Executor} executor
 * @param {Family} family
 * @param {string} p
 * @param {{ lane: string, key: string }} schedule
 * @returns {Promise<import('../types.js').ScheduleRecord | null>}
 */
export async function getSchedule(executor, family, p, { lane, key }) {
    const sql = SQL[family];
    const [row] = await executor.query(`
        SELECT ${columnsOf(family, true)}
          FROM ${p}schedules s LEFT JOIN ${p}jobs j ON j.id = s.last_job_id
         WHERE s.id = ${sql.placeholder(1)}
    `, [`${lane}:${key}`]);

    return row ? recordOf(row, true) : null;
}

/**
 * @typedef {object} ListSchedulesParams
 * @property {readonly string[] | null} lanes Null: every lane.
 * @property {'code' | 'database' | null} definedIn Null: both.
 * @property {number} limit
 * @property {{ lane: string, key: string } | null} after The last schedule of the previous page.
 * @property {boolean} includePayload
 */

/**
 * @typedef {object} SchedulesPage
 * @property {import('../types.js').ScheduleRecord[]} schedules
 * @property {{ lane: string, key: string } | null} last The last schedule of the page, when a next page may exist.
 */

/**
 * A page of schedules by lane, then key: the unique index `(lane, key)`. One row more than the limit tells whether a
 * next page exists. The keyset is an OR, which every database turns into ranges of the index.
 * @param {Executor} executor
 * @param {Family} family
 * @param {string} p
 * @param {ListSchedulesParams} params
 * @returns {Promise<SchedulesPage>}
 */
export async function listSchedules(executor, family, p, { lanes, definedIn, limit, after, includePayload }) {
    const sql = SQL[family];
    /** @type {unknown[]} */
    const params = [];
    const param = (/** @type {unknown} */ value) => {
        params.push(value);

        return sql.placeholder(params.length);
    };
    const conditions = ['TRUE'];

    if (lanes) {
        conditions.push(`s.lane IN (${lanes.map(lane => param(lane)).join(', ')})`);
    }

    if (definedIn) {
        conditions.push(`s.defined_in = ${param(definedIn)}`);
    }

    if (after) {
        conditions.push(`(s.lane > ${param(after.lane)} OR (s.lane = ${param(after.lane)} AND s.${sql.key} > ${
            param(after.key)}))`);
    }

    const index = family === 'mysql' ? ` FORCE INDEX (${p}schedules_lane_key)` : '';
    const rows = await executor.query(`
        SELECT ${columnsOf(family, includePayload)}
          FROM ${p}schedules s${index} LEFT JOIN ${p}jobs j ON j.id = s.last_job_id
         WHERE ${conditions.join(' AND ')}
         ORDER BY s.lane, s.${sql.key}
         LIMIT ${param(limit + 1)}
    `, params);
    const page = rows.slice(0, limit).map(row => recordOf(row, includePayload));
    const last = rows.length > limit ? page.at(-1) : undefined;

    return { schedules: page, last: last ? { lane: last.lane, key: last.key } : null };
}
