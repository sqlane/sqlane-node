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
 * @property {string} now The database time of the statement: stable, so an index bound on PostgreSQL.
 * @property {(ms: string) => string} before The database time minus `ms` milliseconds (SQL).
 * @property {(ms: number) => string} time A time parameter.
 */

/** @type {Record<Family, FamilySql>} */
const SQL = {
    mysql: {
        epochMs: column => `TIMESTAMPDIFF(MICROSECOND, '1970-01-01', ${column}) DIV 1000`,
        json: column => `CAST(${column} AS CHAR)`,
        key: '`key`',
        placeholder: () => '?',
        now: 'UTC_TIMESTAMP(3)',
        before: ms => `TIMESTAMPADD(MICROSECOND, -1000 * ${ms}, UTC_TIMESTAMP(3))`,
        time: ms => new Date(ms).toISOString().replace('T', ' ').replace('Z', ''),
    },
    postgres: {
        epochMs: column => `floor(EXTRACT(EPOCH FROM ${column}) * 1000)::bigint`,
        json: column => `${column}::text`,
        key: 'key',
        placeholder: index => `$${index}`,
        now: 'statement_timestamp()',
        before: ms => `statement_timestamp() - ${ms} * interval '1 millisecond'`,
        time: ms => new Date(ms).toISOString(),
    },
};

/** A schedule shows `no_runner` when no runner that fires it stamped its coverage for this long */
const NO_RUNNER_MS = 120_000;

/**
 * @param {Family} family
 * @param {string} p
 * @returns {string} The join of the coverage that runners stamp for a schedule (`s`): the scope `''` of its lane for
 *     a database-defined one, its key for a code-defined one. By primary key.
 */
function coverageJoin(family, p) {
    return `LEFT JOIN ${p}schedule_coverage c
        ON c.lane = s.lane AND c.scope = CASE WHEN s.defined_in = 'database' THEN '' ELSE s.${SQL[family].key} END`;
}

/**
 * @param {Family} family
 * @returns {string} True when no runner fired the schedule (`s`, its coverage `c`) for 2 minutes: the last stamp of
 *     its coverage, its creation and its last resume are all older. Never while paused.
 */
function noRunnerOf(family) {
    return `(s.paused_at IS NULL AND GREATEST(s.created_at, COALESCE(s.resumed_at, s.created_at),
        COALESCE(c.last_fired_at, s.created_at)) < ${SQL[family].before(String(NO_RUNNER_MS))})`;
}

/**
 * @param {Family} family
 * @param {boolean} withPayload
 * @returns {string} The columns of a schedule (`s`), of its coverage (`c`) and of its last job (`j`).
 */
function columnsOf(family, withPayload) {
    const { epochMs, json, key, now } = SQL[family];

    return `s.lane, s.${key} AS schedule_key, s.defined_in, s.timing_cron, s.timing_time_zone, s.timing_every_ms,
            ${epochMs('s.every_from')} AS every_from_ms, s.catch_up, s.overlap, s.jitter_ms,
            ${epochMs('s.paused_at')} AS paused_at_ms, ${epochMs('s.next_scheduled_at')} AS next_ms,
            ${epochMs('s.fire_at')} AS fire_at_ms, ${epochMs('s.last_slot_at')} AS last_slot_ms, s.last_job_id,
            ${epochMs('s.last_job_scheduled_at')} AS last_job_scheduled_ms, s.last_job_late,
            s.last_job_status, ${epochMs('s.last_job_finished_at')} AS last_job_finished_ms,
            ${json('s.last_job_error')} AS last_job_error, s.failed_jobs_in_a_row,
            s.firing_problem_reason, ${epochMs('s.firing_problem_since')} AS problem_since_ms,
            ${epochMs('s.firing_problem_scheduled_at')} AS problem_scheduled_ms, s.firing_problem_tries,
            ${json('s.firing_problem_error')} AS problem_error,
            ${epochMs('s.created_at')} AS created_at_ms, ${json('s.labels')} AS labels_json,
            ${json('s.pauses')} AS pauses_json, ${epochMs('c.last_fired_at')} AS runner_seen_ms,
            CASE WHEN ${noRunnerOf(family)} THEN 1 ELSE 0 END AS no_runner, ${epochMs(now)} AS db_now_ms,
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
 * @param {unknown} json
 * @returns {any}
 */
function parsedOrNull(json) {
    return json === null || json === undefined ? null : JSON.parse(String(json));
}

/**
 * @param {Record<string, unknown>} row
 * @returns {import('../types.js').ScheduleLastJob | null} Live while the job exists; after, as its end stored it.
 */
function lastJobOf(row) {
    if (row.last_job_id === null) {
        return null;
    }

    const id = String(row.last_job_id);
    const scheduledAt = dateOf(row.last_job_scheduled_ms) ?? jobScheduleOf(id)?.scheduledAt ?? null;
    const live = row.job_status !== null;

    return {
        id,
        scheduledAt: /** @type {Date} */ (scheduledAt),
        late: row.last_job_late !== null && Boolean(Number(row.last_job_late)),
        status: /** @type {import('../types.js').JobStatus | 'removed'} */ (live
            ? row.job_status
            : row.last_job_status ?? 'removed'),
        finishedAt: dateOf(live ? row.job_finished_ms : row.last_job_finished_ms),
        error: parsedOrNull(live ? row.job_error : row.last_job_error),
    };
}

/**
 * @param {Record<string, unknown>} row
 * @param {boolean} paused
 * @returns {import('../types.js').FiringProblem | null} No runner first: a stored `job_not_added` is then from a
 *     runner that is gone.
 */
function firingProblemOf(row, paused) {
    if (paused) {
        return null;
    }

    if (Number(row.no_runner)) {
        const seenMs = numberOf(row.runner_seen_ms);

        return {
            reason: 'no_runner',
            lastRunnerSeenAt: seenMs !== null && seenMs >= Number(row.created_at_ms) ? new Date(seenMs) : null,
        };
    }

    // A problem of a time before the next one is over: a resume or a write moved the times past it
    if (row.firing_problem_reason === 'job_not_added' && row.next_ms !== null
        && Number(row.problem_scheduled_ms) >= Number(row.next_ms)) {
        return {
            reason: 'job_not_added',
            since: /** @type {Date} */ (dateOf(row.problem_since_ms)),
            scheduledAt: /** @type {Date} */ (dateOf(row.problem_scheduled_ms)),
            failedTriesInARow: Number(row.firing_problem_tries ?? 1),
            error: parsedOrNull(row.problem_error),
        };
    }

    return null;
}

/**
 * @param {Record<string, unknown>} row
 * @param {boolean} paused
 * @returns {number | null} The database time minus the due time, once positive; null while paused.
 */
function overdueOf(row, paused) {
    const fireAtMs = numberOf(row.fire_at_ms);
    const overdueMs = fireAtMs === null ? 0 : Number(row.db_now_ms) - fireAtMs;

    return paused || overdueMs <= 0 ? null : overdueMs;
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
        overdueMs: overdueOf(row, pauses.length > 0),
        lastScheduledAt: dateOf(row.last_slot_ms),
        lastJob: lastJobOf(row),
        failedJobsInARow: Number(row.failed_jobs_in_a_row ?? 0),
        firingProblem: firingProblemOf(row, pauses.length > 0),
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
          FROM ${p}schedules s ${coverageJoin(family, p)}
          LEFT JOIN ${p}jobs j ON j.id = s.last_job_id
         WHERE s.id = ${sql.placeholder(1)}
    `, [`${lane}:${key}`]);

    return row ? recordOf(row, true) : null;
}

/**
 * A position in a list: the last schedule of a page. With `phase`, in the order `'nextScheduledAt'`: phase 1, the
 * rows with a next time, by it; phase 2, the rows without (paused), by lane and key.
 * @typedef {{ lane: string, key: string } | { phase: 1, nextMs: number, lane: string, key: string }
 *     | { phase: 2, nextMs: null, lane: string, key: string }} ListPosition
 */

/**
 * @typedef {object} ListSchedulesParams
 * @property {readonly string[] | null} lanes Null: every lane.
 * @property {'code' | 'database' | null} definedIn Null: both.
 * @property {Readonly<Record<string, string>> | null} labels Non-empty: the schedules with all of them. Null: any.
 * @property {boolean | null} paused Null: both.
 * @property {number | null} minFailedJobsInARow
 * @property {number | null} minOverdueMs
 * @property {'no_runner' | 'job_not_added' | null} firingProblem
 * @property {'laneAndKey' | 'nextScheduledAt'} orderBy
 * @property {number} limit
 * @property {ListPosition | null} after The last schedule of the previous page.
 * @property {boolean} includePayload
 */

/**
 * @typedef {object} SchedulesPage
 * @property {import('../types.js').ScheduleRecord[]} schedules
 * @property {ListPosition | null} last The last schedule of the page, when a next page may exist.
 */

/**
 * A page of schedules. By lane, then key: the unique index `(lane, key)`. By the next time: phase 1 on
 * `(next_scheduled_at, lane, key)` (`(lane, next_scheduled_at, key)` for one lane), then phase 2, the rows without
 * one, on the same index by lane and key; a page that phase 1 does not fill goes on with phase 2. MySQL and MariaDB
 * sort NULL first, so the phases are two statements. A filter served by an index of its own drives the read instead,
 * its rows sorted: labels (the label index `(name, value, lane, key)` of one of them, the others joined by primary
 * key), `firingProblem: 'job_not_added'` (`(firing_problem_reason)`), `minFailedJobsInARow`
 * (`(failed_jobs_in_a_row)`), `minOverdue` (`(next_scheduled_at, lane, key)`: a due time is never before its next
 * time; `(defined_in, lane, fire_at)` with lanes). The others
 * filter the rows of the order index, `'no_runner'` by the coverage of each row. One row more than the limit tells
 * whether a next page exists. The keyset after the previous page: a row comparison on PostgreSQL (an index bound; an
 * OR there is a filter, then a sequential scan and a sort on every page), with `>=` on its first column for the
 * estimate of the rows (the planner reads the row comparison by its first column alone); an OR on MySQL and MariaDB
 * (a range there; a row comparison is not one).
 * @param {Executor} executor
 * @param {Family} family
 * @param {string} p
 * @param {ListSchedulesParams} params
 * @returns {Promise<SchedulesPage>}
 */
export async function listSchedules(executor, family, p, params) {
    const { orderBy, limit, after, includePayload } = params;
    const db = { executor, family, p };
    /** @type {{ row: Record<string, unknown>, phase: 0 | 1 | 2 }[]} */
    const rows = [];
    // `no_runner` alone (no filter of an index of its own): driven by the coverage, its stale or missing scopes first
    const byCoverage = params.firingProblem === 'no_runner' && !params.labels && params.minFailedJobsInARow === null
        && params.minOverdueMs === null;

    if (byCoverage && params.paused === true) {
        return { schedules: [], last: null };
    }

    const scopes = byCoverage ? await noRunnerScopes(db, params) : null;
    const read = (/** @type {{ phase: 0 | 1 | 2, after: ListPosition | null, limit: number }} */ page) => (scopes
        ? readNoRunnerPage(db, params, scopes, page)
        : readPage(db, params, page));

    if (orderBy === 'laneAndKey') {
        for (const row of await read({ phase: 0, after, limit: limit + 1 })) {
            rows.push({ row, phase: 0 });
        }
    } else {
        // A paused schedule has no next time: phase 2 only
        if (params.paused !== true && (!after || !('phase' in after) || after.phase === 1)) {
            for (const row of await read({ phase: 1, after, limit: limit + 1 })) {
                rows.push({ row, phase: 1 });
            }
        }

        if (rows.length <= limit) {
            const from = after && 'phase' in after && after.phase === 2 ? after : null;

            for (const row of await read({ phase: 2, after: from, limit: limit + 1 - rows.length })) {
                rows.push({ row, phase: 2 });
            }
        }
    }

    const page = rows.slice(0, limit);
    const last = rows.length > limit ? page.at(-1) : undefined;

    return {
        schedules: page.map(({ row }) => recordOf(row, includePayload)),
        last: last ? positionOf(last.row, last.phase) : null,
    };
}

/**
 * @param {Record<string, unknown>} row
 * @param {0 | 1 | 2} phase
 * @returns {ListPosition}
 */
function positionOf(row, phase) {
    const lane = String(row.lane);
    const key = String(row.schedule_key);

    if (phase === 1) {
        return { phase, nextMs: Number(row.next_ms), lane, key };
    }

    return phase === 2 ? { phase, nextMs: null, lane, key } : { lane, key };
}

/**
 * The rows of one statement of a page.
 * @param {{ executor: Executor, family: Family, p: string }} db
 * @param {ListSchedulesParams} params
 * @param {{ phase: 0 | 1 | 2, after: ListPosition | null, limit: number }} page `phase` 0: by lane and key; 1: the
 *     rows with a next time, by it; 2: the others, by lane and key.
 * @returns {Promise<readonly Record<string, unknown>[]>}
 */
async function readPage({ executor, family, p }, params, { phase, after, limit }) {
    const { lanes, definedIn, labels, paused, minFailedJobsInARow, minOverdueMs, firingProblem } = params;
    const sql = SQL[family];
    /** @type {unknown[]} */
    const values = [];
    const param = (/** @type {unknown} */ value) => {
        values.push(value);

        return sql.placeholder(values.length);
    };
    const conditions = ['TRUE'];
    const mysql = family === 'mysql';
    const oneLane = lanes?.length === 1;
    // The index that drives the read on MySQL and MariaDB (the planner picks it on PostgreSQL)
    let index = 'schedules_lane_key';

    if (firingProblem === 'job_not_added') {
        index = 'schedules_problem';
    } else if (minFailedJobsInARow !== null) {
        index = 'schedules_failed';
    } else if (minOverdueMs !== null) {
        index = lanes ? 'schedules_firing' : 'schedules_next';
    } else if (phase || paused === true) {
        // A paused schedule has no next time: its rows are the null entries of the order by next time
        index = oneLane ? 'schedules_lane_next' : 'schedules_next';
    } else if (definedIn === 'code') {
        // The few code-defined rows, by `(defined_in, lane, fire_at)`, sorted: not a scan of every row's `(lane, key)`
        index = 'schedules_firing';
    }

    const forced = (/** @type {string} */ name) => (mysql ? ` FORCE INDEX (${p}${name})` : '');
    let from = `${p}schedules s${forced(index)}`;
    let lane = 's.lane';
    let key = `s.${sql.key}`;

    if (labels) {
        const [first, ...rest] = Object.keys(labels).toSorted();

        lane = 'l0.lane';
        key = 'l0.schedule_key';
        from = `${p}schedule_labels l0${forced('schedule_labels_value')}`;
        conditions.push(`l0.name = ${param(first)}`, `l0.value = ${param(labels[first])}`);

        for (const [position, name] of rest.entries()) {
            const alias = `l${position + 1}`;

            from += ` JOIN ${p}schedule_labels ${alias}${mysql ? ' FORCE INDEX (PRIMARY)' : ''}
                ON ${alias}.lane = l0.lane AND ${alias}.schedule_key = l0.schedule_key
               AND ${alias}.name = ${param(name)} AND ${alias}.value = ${param(labels[name])}`;
        }

        from += ` JOIN ${p}schedules s${forced('schedules_lane_key')}
            ON s.lane = l0.lane AND s.${sql.key} = l0.schedule_key`;
    }

    if (firingProblem) {
        from += ` ${coverageJoin(family, p)}`;
        conditions.push(firingProblem === 'no_runner'
            ? noRunnerOf(family)
            : `s.firing_problem_reason = 'job_not_added' AND s.paused_at IS NULL
                AND s.firing_problem_scheduled_at >= s.next_scheduled_at AND NOT ${noRunnerOf(family)}`);
    }

    if (lanes) {
        conditions.push(`${lane} IN (${lanes.map(name => param(name)).join(', ')})`);
    }

    if (definedIn) {
        conditions.push(`s.defined_in = ${param(definedIn)}`);
    } else if (index === 'schedules_firing') {
        // The first column of the index
        conditions.push(`s.defined_in IN ('code', 'database')`);
    }

    if (paused !== null) {
        conditions.push(`s.paused_at IS ${paused ? 'NOT ' : ''}NULL`);
    }

    if (paused === true && phase !== 2) {
        // Paused: no next time (the index bound of the read; phase 2 has it below)
        conditions.push('s.next_scheduled_at IS NULL');
    }

    if (minFailedJobsInARow !== null) {
        // `> 0`: the partial index of PostgreSQL
        conditions.push(`s.failed_jobs_in_a_row >= ${param(minFailedJobsInARow)} AND s.failed_jobs_in_a_row > 0`);
    }

    if (minOverdueMs !== null) {
        // The bound of `(next_scheduled_at, lane, key)` without lanes: a due time is never before its next time
        conditions.push(`s.fire_at <= ${sql.before(param(minOverdueMs))} AND s.paused_at IS NULL`,
            `s.next_scheduled_at <= ${sql.before(param(minOverdueMs))}`);
    }

    if (phase) {
        conditions.push(`s.next_scheduled_at IS ${phase === 1 ? 'NOT ' : ''}NULL`);
    }

    if (after) {
        conditions.push(keysetOf(family, { phase, after, lane, key }, param));
    }

    const order = (/** @type {string} */ laneColumn, /** @type {string} */ keyColumn) => (phase === 1
        ? `s.next_scheduled_at, ${laneColumn}, ${keyColumn}`
        : `${laneColumn}, ${keyColumn}`);

    // The page first, then its coverage and its last jobs: a join of the jobs around the keyset can make a plan that
    // reads every row after the cursor (a hash join, then a sort)
    return executor.query(`
        SELECT ${columnsOf(family, params.includePayload)}
          FROM (SELECT s.*
                  FROM ${from}
                 WHERE ${conditions.join(' AND ')}
                 ORDER BY ${order(lane, key)}
                 LIMIT ${param(limit)}) s
          ${coverageJoin(family, p)}
          LEFT JOIN ${p}jobs j ON j.id = s.last_job_id
         ORDER BY ${order('s.lane', `s.${sql.key}`)}
    `, values);
}

/**
 * The keyset after the previous page: a row comparison on PostgreSQL (an index bound; an OR there is a filter, then a
 * sequential scan and a sort on every page), with `>=` on its first column for the estimate of the rows; an OR on
 * MySQL and MariaDB (a range there; a row comparison is not one).
 * @param {Family} family
 * @param {{ phase: 0 | 1 | 2, after: ListPosition, lane: string, key: string }} keyset `lane`, `key`: the columns.
 * @param {(value: unknown) => string} param
 * @returns {string}
 */
function keysetOf(family, { phase, after, lane, key }, param) {
    if (phase === 1) {
        const at = SQL[family].time(/** @type {{ nextMs: number }} */ (after).nextMs);

        return family === 'postgres'
            ? `s.next_scheduled_at >= ${param(at)}::timestamptz AND (s.next_scheduled_at, ${lane}, ${key})
                > (${param(at)}::timestamptz, ${param(after.lane)}, ${param(after.key)})`
            : `(s.next_scheduled_at > ${param(at)} OR (s.next_scheduled_at = ${param(at)} AND (${lane} > ${
                param(after.lane)} OR (${lane} = ${param(after.lane)} AND ${key} > ${param(after.key)}))))`;
    }

    return family === 'postgres'
        ? `${lane} >= ${param(after.lane)} AND (${lane}, ${key}) > (${param(after.lane)}, ${param(after.key)})`
        : `(${lane} > ${param(after.lane)} OR (${lane} = ${param(after.lane)} AND ${key} > ${param(after.key)}))`;
}

/**
 * The scopes of coverage that no runner stamped for 2 minutes: database-defined lanes and code-defined schedules.
 * @typedef {object} NoRunnerScopes
 * @property {string[]} databaseLanes Sorted. Their database-defined schedules may show `no_runner`.
 * @property {string[]} codeIds Code-defined schedules (`<lane>:<key>`) that may show it.
 */

/**
 * The scopes whose coverage is stale or missing, in one statement: the coverage rows of the database-defined lanes
 * older than 2 minutes; the database-defined lanes without one (the distinct lanes of `(defined_in, lane, fire_at)`:
 * one index descent per lane, a loose index scan on MySQL and MariaDB, a recursive descent on PostgreSQL); and the
 * code-defined schedules (one per definition in the code: few) whose coverage row is stale or missing.
 * @param {{ executor: Executor, family: Family, p: string }} db
 * @param {ListSchedulesParams} params
 * @returns {Promise<NoRunnerScopes>}
 */
async function noRunnerScopes({ executor, family, p }, { lanes, definedIn }) {
    const sql = SQL[family];
    /** @type {unknown[]} */
    const values = [];
    const param = (/** @type {unknown} */ value) => {
        values.push(value);

        return sql.placeholder(values.length);
    };
    const mysql = family === 'mysql';
    const forced = (/** @type {string} */ name) => (mysql ? ` FORCE INDEX (${p}${name})` : '');
    const stale = sql.before(String(NO_RUNNER_MS));
    // The collation of the name columns: a UNION of a column and a literal needs it on MySQL and MariaDB
    const ascii = (/** @type {string} */ value) => (mysql ? `CONVERT(${value} USING ascii) COLLATE ascii_bin` : value);
    const inLanes = (/** @type {string} */ column) => (lanes
        ? ` AND ${column} IN (${lanes.map(name => param(name)).join(', ')})`
        : '');
    /** @type {string[]} */
    const parts = [];
    let recursive = '';

    if (definedIn !== 'database') {
        parts.push(`SELECT s.lane, s.${sql.key} AS scope
              FROM ${p}schedules s${forced('schedules_firing')}
              LEFT JOIN ${p}schedule_coverage c ON c.lane = s.lane AND c.scope = s.${sql.key}
             WHERE s.defined_in = 'code'${inLanes('s.lane')} AND (c.last_fired_at IS NULL OR c.last_fired_at < ${stale})`);
    }

    if (definedIn !== 'code') {
        parts.push(`SELECT c.lane, c.scope FROM ${p}schedule_coverage c
             WHERE c.scope = '' AND c.last_fired_at < ${stale}${inLanes('c.lane')}`);

        // The lanes with database-defined schedules
        let lanesWithRows;

        if (lanes) {
            lanesWithRows = `SELECT l.lane FROM (${lanes.map(lane => `SELECT ${ascii(`${param(lane)}${mysql ? '' : '::text'}`)} AS lane`)
                .join(' UNION ALL ')}) l
                 WHERE EXISTS (SELECT 1 FROM ${p}schedules s${forced('schedules_firing')}
                                WHERE s.defined_in = 'database' AND s.lane = l.lane)`;
        } else if (mysql) {
            // GROUP BY the prefix of the index: a loose index scan (a DISTINCT reads every entry on MySQL 8.4)
            lanesWithRows = `SELECT s.lane FROM ${p}schedules s${forced('schedules_firing')}
                 WHERE s.defined_in = 'database' GROUP BY s.defined_in, s.lane`;
        } else {
            recursive = `WITH RECURSIVE d(lane) AS (
                (SELECT s.lane FROM ${p}schedules s WHERE s.defined_in = 'database' ORDER BY s.lane LIMIT 1)
                UNION ALL
                SELECT (SELECT s.lane FROM ${p}schedules s WHERE s.defined_in = 'database' AND s.lane > d.lane
                         ORDER BY s.lane LIMIT 1)
                  FROM d WHERE d.lane IS NOT NULL
            ) `;
            lanesWithRows = 'SELECT d.lane FROM d WHERE d.lane IS NOT NULL';
        }

        parts.push(`SELECT w.lane, ${ascii('\'\'')} AS scope FROM (${lanesWithRows}) w
             WHERE NOT EXISTS (SELECT 1 FROM ${p}schedule_coverage c WHERE c.lane = w.lane AND c.scope = '')`);
    }

    const rows = await executor.query(`${recursive}${parts.join(' UNION ALL ')}`, values);
    /** @type {Set<string>} */
    const databaseLanes = new Set();
    /** @type {string[]} */
    const codeIds = [];

    for (const row of rows) {
        if (row.scope === '') {
            databaseLanes.add(String(row.lane));
        } else {
            codeIds.push(`${row.lane}:${row.scope}`);
        }
    }

    return { databaseLanes: [...databaseLanes].toSorted(), codeIds };
}

/**
 * The rows of one statement of a page of `firingProblem: 'no_runner'`, from its scopes: per database-defined lane, a
 * page on `(lane, key)` (`(lane, next_scheduled_at, key)` by the next time), and the code-defined ones by primary
 * key; then the page of them all. A lane before the keyset's is not read.
 * @param {{ executor: Executor, family: Family, p: string }} db
 * @param {ListSchedulesParams} params
 * @param {NoRunnerScopes} scopes
 * @param {{ phase: 0 | 1 | 2, after: ListPosition | null, limit: number }} page
 * @returns {Promise<readonly Record<string, unknown>[]>}
 */
async function readNoRunnerPage({ executor, family, p }, params, { databaseLanes, codeIds }, { phase, after, limit }) {
    const sql = SQL[family];
    /** @type {unknown[]} */
    const values = [];
    const param = (/** @type {unknown} */ value) => {
        values.push(value);

        return sql.placeholder(values.length);
    };
    const mysql = family === 'mysql';
    const forced = (/** @type {string} */ name) => (mysql ? ` FORCE INDEX (${name === 'PRIMARY' ? name : `${p}${name}`})` : '');
    const key = `s.${sql.key}`;
    const order = phase === 1 ? `s.next_scheduled_at, s.lane, ${key}` : `s.lane, ${key}`;
    // A database-defined lane's rows share their coverage, stale: only their own times count. `lane`: the lane of a
    // part; its keyset is on the key alone (PostgreSQL estimates a row comparison by its first column: a lane after
    // the cursor's lane, none, so a plan of one estimated row could read the whole lane), and none after its lane.
    const common = (/** @type {boolean} */ byLane, /** @type {string | null} */ lane = null) => {
        const conditions = [byLane
            ? `s.paused_at IS NULL AND GREATEST(s.created_at, COALESCE(s.resumed_at, s.created_at)) < ${
                sql.before(String(NO_RUNNER_MS))}`
            : noRunnerOf(family)];

        if (phase) {
            conditions.push(`s.next_scheduled_at IS ${phase === 1 ? 'NOT ' : ''}NULL`);
        }

        if (params.paused === false) {
            conditions.push('s.paused_at IS NULL');
        }

        if (after && lane !== null && phase !== 1) {
            if (lane === after.lane) {
                conditions.push(`${key} > ${param(after.key)}`);
            }
        } else if (after) {
            conditions.push(keysetOf(family, { phase, after, lane: 's.lane', key }, param));
        }

        return conditions.join(' AND ');
    };
    // By lane and key, a lane before the keyset's has no row after it
    const lanes = phase === 1 || !after ? databaseLanes : databaseLanes.filter(lane => lane >= after.lane);
    const laneIndex = phase === 1 ? 'schedules_lane_next' : 'schedules_lane_key';
    const parts = lanes.map(lane => `(SELECT s.* FROM ${p}schedules s${forced(laneIndex)}
         WHERE s.lane = ${param(lane)} AND s.defined_in = 'database' AND ${common(true, lane)}
         ORDER BY ${order} LIMIT ${Number(limit)})`);

    if (codeIds.length) {
        parts.push(`(SELECT s.* FROM ${p}schedules s${forced('PRIMARY')} ${coverageJoin(family, p)}
             WHERE s.id IN (${codeIds.map(id => param(id)).join(', ')}) AND s.defined_in = 'code' AND ${common(false)}
             ORDER BY ${order} LIMIT ${Number(limit)})`);
    }

    if (!parts.length) {
        return [];
    }

    return executor.query(`
        SELECT ${columnsOf(family, params.includePayload)}
          FROM (SELECT s.* FROM (${parts.join(' UNION ALL ')}) s ORDER BY ${order} LIMIT ${Number(limit)}) s
          ${coverageJoin(family, p)}
          LEFT JOIN ${p}jobs j ON j.id = s.last_job_id
         ORDER BY ${order}
    `, values);
}
