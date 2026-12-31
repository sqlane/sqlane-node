// sqlane.lanes.fairGroupStats(): the fair groups of a lane with unfinished jobs, worst first. One statement on the
// queue's pool, with one database time; `top + 1` rows tell a truncated result.

import { shownCounts } from './shown_status.js';

/** @typedef {import('../types.js').Executor} Executor */
/** The unfinished jobs of the lane */
const UNFINISHED = 'j.status IN (\'pending\', \'blocked\', \'running\')';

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
    const sql = family === 'postgres' ? postgresSql(p, orderBy) : mysqlSql(p, orderBy);
    // MySQL and MariaDB: the lane at each place of the filter
    const rows = await executor.query(sql, family === 'postgres' ? [lane, top + 1] : [lane, lane, top + 1]);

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
 * @param {string} p
 * @param {'oldestDue' | 'pending'} orderBy
 * @returns {string} Ties by the group in byte order ("C"), the null group last.
 */
function postgresSql(p, orderBy) {
    const order = orderBy === 'pending' ? 'pending DESC' : 'oldest_due_age_ms DESC NULLS LAST';

    return `
        SELECT fair_group, SUM(pending) AS pending, SUM(due) AS due, SUM(blocked) AS blocked,
               SUM(running) AS running, (EXTRACT(EPOCH FROM clock_timestamp() - MIN(oldest_due)) * 1000)::bigint AS oldest_due_age_ms
          FROM (${shownCounts('postgres', p, 'fair_group', `j.lane = $1 AND ${UNFINISHED}`)}) AS counts
         GROUP BY fair_group
         ORDER BY ${order}, fair_group COLLATE "C" ASC NULLS LAST
         LIMIT $2
    `;
}

/**
 * @param {string} p
 * @param {'oldestDue' | 'pending'} orderBy
 * @returns {string} MySQL and MariaDB. Ties by the group in byte order (`ascii_bin`), the null group last.
 */
function mysqlSql(p, orderBy) {
    const order = orderBy === 'pending'
        ? 'pending DESC'
        : 'oldest_due_age_ms IS NULL, oldest_due_age_ms DESC';

    // A derived table: MariaDB orders by an expression of an alias of an aggregate only outside its query
    return `
        SELECT * FROM (
        SELECT fair_group, SUM(pending) AS pending, SUM(due) AS due, SUM(blocked) AS blocked,
               SUM(running) AS running, TIMESTAMPDIFF(MICROSECOND, MIN(oldest_due), UTC_TIMESTAMP(3)) DIV 1000 AS oldest_due_age_ms
          FROM (${shownCounts('mysql', p, 'fair_group', `j.lane = ? AND ${UNFINISHED}`)}) AS counts
         GROUP BY fair_group
        ) AS g
         ORDER BY ${order}, fair_group IS NULL, fair_group
         LIMIT ?
    `;
}
