// The reads of sqlane.schedules: one schedule by its lane and key, and a page of schedules by lane and key. Plain
// reads on the queue's pool, without a lock, each with its last job joined by primary key. See docs/design.md ›
// Schedules.
import { jobScheduleOf } from '../schedule_ids.js';
import { labelsOfJson, pausesOfJson } from './schedule_labels.js';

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
            ${epochMs('s.created_at')} AS created_at_ms, ${json('s.labels')} AS labels_json,
            ${json('s.pauses')} AS pauses_json,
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
    const stored = pausesOfJson(row.pauses_json);
    // A row paused before its reasons were stored: one reason
    const pauses = pausedAt !== null && !stored.length
        ? [{ reason: 'paused_globally', pausedAt }]
        : stored.map(pause => ({ reason: pause.reason, pausedAt: new Date(pause.pausedAt) }));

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
        labels: labelsOfJson(row.labels_json),
        catchUp: row.catch_up === 'none' ? 'none' : 'latest',
        overlap: row.overlap === 'prevent' ? 'prevent' : 'allow',
        jitter: numberOf(row.jitter_ms),
        paused: pauses.length > 0,
        pauses,
        nextScheduledAt: pauses.length ? null : dateOf(row.next_ms),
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
 * @property {Readonly<Record<string, string>> | null} labels Non-empty: the schedules with all of them. Null: any.
 * @property {boolean | null} paused Null: both.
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
 * A page of schedules by lane, then key: the unique index `(lane, key)`, or with labels the label index `(name, value,
 * lane, key)` of one of them (the others joined by primary key), in the same order. One row more than the limit tells
 * whether a next page exists. The keyset after the previous page: a row comparison on PostgreSQL (an index bound; an
OR there is a filter, then a sequential scan and a sort on every page), with `lane >=` for the estimate of the rows
(the planner reads the row comparison by its first column alone); an OR on MySQL and MariaDB (a range there; a row
comparison is not one).
 * @param {Executor} executor
 * @param {Family} family
 * @param {string} p
 * @param {ListSchedulesParams} params
 * @returns {Promise<SchedulesPage>}
 */
export async function listSchedules(executor, family, p, {
    lanes,
    definedIn,
    labels,
    paused,
    limit,
    after,
    includePayload,
}) {
    const sql = SQL[family];
    /** @type {unknown[]} */
    const params = [];
    const param = (/** @type {unknown} */ value) => {
        params.push(value);

        return sql.placeholder(params.length);
    };
    const conditions = ['TRUE'];
    const mysql = family === 'mysql';
    let from = `${p}schedules s${mysql ? ` FORCE INDEX (${p}schedules_lane_key)` : ''}`;
    let lane = 's.lane';
    let key = `s.${sql.key}`;

    if (labels) {
        const [first, ...rest] = Object.keys(labels).toSorted();

        lane = 'l0.lane';
        key = 'l0.schedule_key';
        from = `${p}schedule_labels l0${mysql ? ` FORCE INDEX (${p}schedule_labels_value)` : ''}`;
        conditions.push(`l0.name = ${param(first)}`, `l0.value = ${param(labels[first])}`);

        for (const [index, name] of rest.entries()) {
            const alias = `l${index + 1}`;

            from += ` JOIN ${p}schedule_labels ${alias}${mysql ? ' FORCE INDEX (PRIMARY)' : ''}
                ON ${alias}.lane = l0.lane AND ${alias}.schedule_key = l0.schedule_key
               AND ${alias}.name = ${param(name)} AND ${alias}.value = ${param(labels[name])}`;
        }

        from += ` JOIN ${p}schedules s${mysql ? ` FORCE INDEX (${p}schedules_lane_key)` : ''}
            ON s.lane = l0.lane AND s.${sql.key} = l0.schedule_key`;
    }

    if (lanes) {
        conditions.push(`${lane} IN (${lanes.map(name => param(name)).join(', ')})`);
    }

    if (definedIn) {
        conditions.push(`s.defined_in = ${param(definedIn)}`);
    }

    if (paused !== null) {
        conditions.push(`s.paused_at IS ${paused ? 'NOT ' : ''}NULL`);
    }

    if (after) {
        conditions.push(family === 'postgres'
            ? `${lane} >= ${param(after.lane)} AND (${lane}, ${key}) > (${param(after.lane)}, ${param(after.key)})`
            : `(${lane} > ${param(after.lane)} OR (${lane} = ${param(after.lane)} AND ${key} > ${param(after.key)}))`);
    }

    // The page first, then its last jobs: a join of the jobs around the keyset can make a plan that reads every row
    // after the cursor (a hash join, then a sort)
    const rows = await executor.query(`
        SELECT ${columnsOf(family, includePayload)}
          FROM (SELECT s.*
                  FROM ${from}
                 WHERE ${conditions.join(' AND ')}
                 ORDER BY ${lane}, ${key}
                 LIMIT ${param(limit + 1)}) s
          LEFT JOIN ${p}jobs j ON j.id = s.last_job_id
         ORDER BY s.lane, s.${sql.key}
    `, params);
    const page = rows.slice(0, limit).map(row => recordOf(row, includePayload));
    const last = rows.length > limit ? page.at(-1) : undefined;

    return { schedules: page, last: last ? { lane: last.lane, key: last.key } : null };
}
