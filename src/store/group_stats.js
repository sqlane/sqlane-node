// sqlane.lanes.fairGroupStats(): the fair groups of a lane with unfinished jobs, worst first. One statement on the
// queue's pool, with one database time; `top + 1` rows tell a truncated result.

import { lanesInTurns, shownJobs } from './shown_status.js';

/** @typedef {import('../types.js').Executor} Executor */

const UNFINISHED = '\'pending\', \'blocked\', \'running\'';

/**
 * @typedef {object} FairGroupStatsParams
 * @property {string} lane
 * @property {number} top
 * @property {'oldestDue' | 'pending'} orderBy
 */

/**
 * @param {Executor} executor
 * @param {'mysql' | 'postgres'} family
 * @param {string} p
 * @param {FairGroupStatsParams} params
 * @returns {Promise<import('../types.js').LaneFairGroupStatsResult>}
 */
export async function readFairGroupStats(executor, family, p, { lane, top, orderBy }) {
    const takesTurns = (await lanesInTurns(executor, family, p, [lane])).length > 0;
    const source = takesTurns
        ? shownJobs(family, p, `j.lane = ${family === 'postgres' ? '$1' : '?'} AND j.status IN (${UNFINISHED})`)
        : `${p}jobs`;
    const sql = family === 'postgres' ? postgresSql(source, orderBy) : mysqlSql(source, orderBy);
    // MySQL and MariaDB: the lane of the source too
    const params = takesTurns && family !== 'postgres' ? [lane, lane, top + 1] : [lane, top + 1];
    const rows = await executor.query(sql, params);

    return {
        fairGroups: rows.slice(0, top).map(row => ({
            fairGroup: (row.fair_group ?? null) === null ? null : String(row.fair_group),
            pending: Number(row.pending),
            due: Number(row.due),
            blocked: Number(row.blocked),
            running: Number(row.running),
            oldestDueAgeMs: (row.oldest_due_age_ms ?? null) === null ? null : Number(row.oldest_due_age_ms),
        })),
        truncated: rows.length > top,
    };
}

/**
 * @param {string} source `<p>jobs`, or its jobs with the status that they show (`shownJobs`).
 * @param {'oldestDue' | 'pending'} orderBy
 * @returns {string} Ties by the group in byte order ("C"), the null group last.
 */
function postgresSql(source, orderBy) {
    const now = 'statement_timestamp()';
    const order = orderBy === 'pending' ? 'pending DESC' : 'oldest_due_age_ms DESC NULLS LAST';

    return `
        SELECT fair_group,
               count(*) FILTER (WHERE status = 'pending') AS pending,
               count(*) FILTER (WHERE status = 'pending' AND run_at <= ${now}) AS due,
               count(*) FILTER (WHERE status = 'blocked') AS blocked,
               count(*) FILTER (WHERE status = 'running') AS running,
               (EXTRACT(EPOCH FROM ${now} - min(run_at) FILTER (WHERE status = 'pending' AND run_at <= ${now}))
                   * 1000)::bigint AS oldest_due_age_ms
          FROM ${source}
         WHERE lane = $1 AND status IN (${UNFINISHED})
         GROUP BY fair_group
         ORDER BY ${order}, fair_group COLLATE "C" ASC NULLS LAST
         LIMIT $2
    `;
}

/**
 * @param {string} source `<p>jobs`, or its jobs with the status that they show (`shownJobs`).
 * @param {'oldestDue' | 'pending'} orderBy
 * @returns {string} MySQL and MariaDB. Ties by the group in byte order (`ascii_bin`), the null group last.
 */
function mysqlSql(source, orderBy) {
    const now = 'UTC_TIMESTAMP(3)';
    const order = orderBy === 'pending'
        ? 'pending DESC'
        : 'oldest_due_age_ms IS NULL, oldest_due_age_ms DESC';

    // A derived table: MariaDB orders by an expression of an alias of an aggregate only outside its query
    return `
        SELECT * FROM (
        SELECT fair_group,
               SUM(status = 'pending') AS pending,
               SUM(status = 'pending' AND run_at <= ${now}) AS due,
               SUM(status = 'blocked') AS blocked,
               SUM(status = 'running') AS running,
               TIMESTAMPDIFF(MICROSECOND, MIN(IF(status = 'pending' AND run_at <= ${now}, run_at, NULL)), ${now})
                   DIV 1000 AS oldest_due_age_ms
          FROM ${source}
         WHERE lane = ? AND status IN (${UNFINISHED})
         GROUP BY fair_group
        ) AS g
         ORDER BY ${order}, fair_group IS NULL, fair_group
         LIMIT ?
    `;
}
