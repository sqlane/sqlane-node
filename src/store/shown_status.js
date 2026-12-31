// The status that a user sees of a waiting job of a lane with fair groups and global limits: `blocked` while one of its
// limits is full, else `pending`, as it waits for a worker. Its stored status only names its place (limit_turns.js):
// on MySQL and MariaDB it is `blocked` from its enqueue, also while its limit has room; on PostgreSQL `pending`, also
// while it is full. So the reads compute it, the same on each database. The other jobs show their stored status.
import { rateLimitsTable } from './mysql_worker.js';
import { HELD, rateLimitsOf } from './postgres_worker.js';

/** @typedef {'mysql' | 'postgres'} Family */
/** @typedef {import('../types.js').JobStatus} JobStatus */

/** The stored statuses of a waiting job */
export const WAITING = /** @type {readonly JobStatus[]} */ (['pending', 'blocked']);

/**
 * What differs between the families, of the job `j`. `k`: a key, `max`: its max in the job, `n`: its place among them.
 * @typedef {object} FamilySql
 * @property {string} now
 * @property {string} atHome The job waits since its enqueue at a shared limit, where a lane with limits only never puts
 *     one: a claim blocks a job later, which changes its `updated_at`.
 * @property {string} limits The concurrency limits of the job, a FROM item: `l`.
 * @property {string} max Of `l`.
 * @property {(p: string) => string} held The held slots of the key of `l`.
 * @property {(p: string) => string} heldInScan The same, for a statement that reads many jobs.
 * @property {(p: string) => string} rates The rate limits of the job with their rows, FROM items: `e` and `r`.
 * @property {string} rateKey
 * @property {string} isRateFull There is no quota for the job now.
 */

/** @type {Record<Family, FamilySql>} */
const SQL = {
    postgres: {
        now: 'clock_timestamp()',
        atHome: 'j.status = \'pending\' AND j.blocked_on IS NOT NULL',
        limits: 'unnest(j.limit_keys, j.limit_maxes) WITH ORDINALITY AS l(k, max, n)',
        max: 'l.max',
        held: p => `(SELECT count(*) FROM ${p}concurrency_slots s WHERE s.limit_key = l.k AND ${HELD})`,
        // All keys once, as a map: a third of the time of a count for each job
        heldInScan: p => `COALESCE((
            (SELECT jsonb_object_agg(h.k, h.n) FROM (
                SELECT s.limit_key AS k, count(*) AS n FROM ${p}concurrency_slots s WHERE ${HELD} GROUP BY s.limit_key
            ) AS h) ->> l.k)::bigint, 0)`,
        rates: p => `${rateLimitsOf('j.rate_limits')} JOIN ${p}rate_limits r ON r.limit_key = e.key`,
        rateKey: 'e.key',
        isRateFull: '(EXTRACT(EPOCH FROM r.tat - clock_timestamp()) * 1000000)::bigint + e.inc > e.allow',
    },
    mysql: {
        now: 'UTC_TIMESTAMP(3)',
        atHome: 'j.status = \'blocked\' AND j.updated_at = j.created_at',
        limits: `JSON_TABLE(j.limit_keys, '$[*]' COLUMNS (
            n FOR ORDINALITY, k VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin PATH '$')) AS l`,
        max: 'JSON_EXTRACT(j.limit_maxes, CONCAT(\'$[\', l.n - 1, \']\'))',
        held: heldOnMysql,
        heldInScan: heldOnMysql,
        rates: p => `${rateLimitsTable('j.rate_limits')}
            STRAIGHT_JOIN ${p}rate_limits r FORCE INDEX (PRIMARY) ON r.limit_key = e.limit_key`,
        rateKey: 'e.limit_key',
        // The start of the job itself adds the same to both sides
        isRateFull: `TIMESTAMPDIFF(MICROSECOND, UTC_TIMESTAMP(6), r.tat)
            > (e.burst - e.cost) * e.per_us DIV e.max_starts`,
    },
};

/**
 * By primary key: the statistics of the slots are those of an empty table, and MySQL would read them all.
 * @param {string} p
 * @returns {string}
 */
function heldOnMysql(p) {
    return `(SELECT COUNT(*) FROM ${p}concurrency_slots s FORCE INDEX (PRIMARY)
              WHERE s.limit_key = l.k AND (s.held_until IS NULL OR s.held_until >= UTC_TIMESTAMP(3)))`;
}

/**
 * @param {Family} family
 * @returns {string} The condition of the due waiting jobs `j` whose status is computed. A job with a group and limits
 *     is of a lane with both; one without a group shows it by its place.
 */
export function isComputed(family) {
    const { now, atHome } = SQL[family];

    return `(j.status IN ('pending', 'blocked') AND (j.limit_keys IS NOT NULL OR j.rate_limits IS NOT NULL)
        AND (j.fair_group IS NOT NULL OR (${atHome})) AND j.run_at <= ${now})`;
}

/**
 * EXISTS, not the first full key: MariaDB gives a subquery with a LIMIT over JSON_TABLE the value of another row.
 * @param {Family} family
 * @param {string} p
 * @returns {string} The condition that a limit of the job `j` is full now, for a statement that reads many jobs.
 */
function isFull(family, p) {
    const { limits, heldInScan, max, rates, isRateFull } = SQL[family];

    return `(EXISTS (SELECT 1 FROM ${limits} WHERE ${heldInScan(p)} >= ${max})
        OR EXISTS (SELECT 1 FROM ${rates(p)} WHERE ${isRateFull}))`;
}

/**
 * The columns that `shownStatusOf` reads, of the job `j`. One word each: no driver renames them.
 * @param {Family} family
 * @param {string} p
 * @returns {string} `status`; `computed`; the first full limit of a computed job: `fullat`, its place among the
 *     concurrency limits, from 1, or `fullrate`, its key.
 */
export function statusColumns(family, p) {
    const { limits, held, max, rates, rateKey, isRateFull } = SQL[family];
    const computed = isComputed(family);

    return `j.status AS status, ${computed} AS computed,
            CASE WHEN ${computed} THEN (SELECT MIN(l.n) FROM ${limits} WHERE ${held(p)} >= ${max}) END AS fullat,
            CASE WHEN ${computed} THEN (SELECT MIN(${rateKey}) FROM ${rates(p)} WHERE ${isRateFull}) END AS fullrate`;
}

/**
 * @param {Record<string, unknown>} row With `statusColumns`.
 * @param {readonly string[]} [keys] The concurrency keys of the job, as stored: for `blockedOn`.
 * @returns {{ status: JobStatus, blockedOn: string | null }} `blockedOn`: the full limit of a computed job, as stored.
 *     Null: none, or the status is the stored one.
 */
export function shownStatusOf(row, keys = []) {
    if (!Number(row.computed)) {
        return { status: /** @type {JobStatus} */ (String(row.status)), blockedOn: null };
    }

    const at = row.fullat ?? null;
    const rate = row.fullrate ?? null;

    return at === null && rate === null
        ? { status: 'pending', blockedOn: null }
        : { status: 'blocked', blockedOn: at === null ? String(rate) : keys[Number(at) - 1] ?? null };
}

/**
 * @param {string} condition
 * @returns {string} The number of the rows for which it holds.
 */
const count = condition => `COUNT(CASE WHEN ${condition} THEN 1 END)`;

/**
 * The counts of the jobs by their shown status. Two scans: one costs as much as counting the stored status, and only
 * the other one computes. In one scan, PostgreSQL expects the computing for each row, and compiles the statement (JIT)
 * from some thousand jobs on, also without such a job.
 * @param {Family} family
 * @param {string} p
 * @param {'lane' | 'fair_group'} by
 * @param {string} [filter] A condition on `j`.
 * @returns {string} A query with two rows at most for each value of `by`, to be added up: `pending`, `due`, `blocked`,
 *     `running`, `stuck`, `failed`, `completed`, and `oldest_due`, the first `run_at` of a due pending job.
 */
export function shownCounts(family, p, by, filter = 'TRUE') {
    const { now } = SQL[family];
    const computed = isComputed(family);
    const isPending = `j.status = 'pending' AND NOT ${computed}`;

    return `
        SELECT j.${by}, ${count(isPending)} AS pending, ${count(`${isPending} AND j.run_at <= ${now}`)} AS due,
               ${count(`j.status = 'blocked' AND NOT ${computed}`)} AS blocked,
               ${count('j.status = \'running\'')} AS running,
               ${count('j.status = \'running\' AND j.timed_out_at IS NOT NULL')} AS stuck,
               ${count('j.status = \'failed\'')} AS failed, ${count('j.status = \'completed\'')} AS completed,
               MIN(CASE WHEN ${isPending} AND j.run_at <= ${now} THEN j.run_at END) AS oldest_due
          FROM ${p}jobs j WHERE ${filter} GROUP BY j.${by}
        UNION ALL
        SELECT ${by}, ${count('is_full = 0')}, ${count('is_full = 0')}, ${count('is_full = 1')}, 0, 0, 0, 0,
               MIN(CASE WHEN is_full = 0 THEN run_at END)
          FROM (
              SELECT j.${by}, j.run_at, CASE WHEN ${isFull(family, p)} THEN 1 ELSE 0 END AS is_full
                FROM ${p}jobs j WHERE ${filter} AND ${computed}
               -- Cuts nothing: without it, each count above would compute the status again
               LIMIT 1000000000
          ) AS computed GROUP BY ${by}`;
}

/**
 * @param {readonly JobStatus[]} statuses
 * @returns {boolean} It has one of the two statuses of a waiting job: their stored status does not tell which.
 */
export const splitsWaiting = statuses => statuses.includes('pending') !== statuses.includes('blocked');

/**
 * The condition of a filter by status, on the shown one.
 * @param {Family} family
 * @param {string} p
 * @param {readonly JobStatus[]} statuses
 * @param {string} stored The condition on the stored status `j.status`.
 * @returns {string}
 */
export function hasShownStatus(family, p, statuses, stored) {
    return splitsWaiting(statuses)
        ? `CASE WHEN ${isComputed(family)} THEN ${statuses.includes('blocked') ? '' : 'NOT '}${isFull(family, p)}
                ELSE ${stored} END`
        : stored;
}
