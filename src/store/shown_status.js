// The status that a user sees of a waiting job of a lane with fair groups and global limits: `blocked` while one of its
// limits is full, else `pending`, as it waits for a worker. Its stored status only names its place (limit_turns.js):
// on MySQL and MariaDB it is `blocked` from its enqueue, also while its limit has room; on PostgreSQL `pending`, also
// while it is full. So the reads compute it, the same on each database. The other jobs show their stored status.
import { isMissingColumnError, isMissingIndexError } from '../transient_error.js';
import { rateLimitsTable } from './mysql_worker.js';
import { arrayParam, HELD, rateLimitsOf } from './postgres_worker.js';

/** @typedef {'mysql' | 'postgres'} Family */
/** @typedef {import('../types.js').JobStatus} JobStatus */
/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {import('./store.js').LaneCounts} LaneCounts */

/** The stored statuses of a waiting job */
export const WAITING = /** @type {readonly JobStatus[]} */ (['pending', 'blocked']);

/** The jobs of each sample of `lanesInTurns`: of one lane, of one of very many, and of all lanes together */
const MAX_SAMPLE = 100;
const MIN_SAMPLE = 5;
const ALL_SAMPLES = 1000;
/** The lanes of one statement of it */
const LANES_PER_READ = 100;

/**
 * What differs between the families, of the job `j`. `k`: a key, `max`: its max in the job, `n`: its place among them.
 * @typedef {object} FamilySql
 * @property {string} now
 * @property {string} atHome The job waits since its enqueue at a shared limit, where a lane with limits only never puts
 *     one: a claim blocks a job later, which changes its `updated_at`.
 * @property {JobStatus} homeStatus The stored status of such a job.
 * @property {(index: string) => string} useIndex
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
        homeStatus: 'pending',
        useIndex: () => '',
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
        homeStatus: 'blocked',
        useIndex: index => ` FORCE INDEX (${index})`,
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
 * @returns {string} The condition of the jobs `j` that only a lane with fair groups and global limits has. One of them
 *     without a group shows it by its place, as long as it is there since its enqueue: once it was delayed, or a turn
 *     moved it, it looks like a job of a lane with limits only, and shows its stored status.
 */
const isOfTurns = family => `(j.limit_keys IS NOT NULL OR j.rate_limits IS NOT NULL)
        AND (j.fair_group IS NOT NULL OR (${SQL[family].atHome}))`;

/**
 * @param {Family} family
 * @returns {string} The condition of the due waiting jobs `j` whose status is computed.
 */
export const isComputed = family => (
    `(j.status IN ('pending', 'blocked') AND ${isOfTurns(family)} AND j.run_at <= ${SQL[family].now})`);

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
 * @param {Family} family
 * @param {string} p
 * @param {string} key SQL.
 * @returns {string} The condition that the job `j` waits at the key by its turns, and that the key has room now.
 */
export function waitsWithRoom(family, p, key) {
    const { limits, held, max, rates, rateKey, isRateFull } = SQL[family];

    return `(${isOfTurns(family)}
        AND NOT EXISTS (SELECT 1 FROM ${limits} WHERE l.k = ${key} AND ${held(p)} >= ${max})
        AND NOT EXISTS (SELECT 1 FROM ${rates(p)} WHERE ${rateKey} = ${key} AND ${isRateFull}))`;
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
 * The lanes whose jobs may show a computed status. Nothing tells it by the name, and a look at each waiting job costs
 * other lanes more than their read. So a few jobs of the lane tell it: the oldest, the newest, and those that wait
 * where the jobs of a shared limit do. If none of them has a group and a limit, though others do, the lane shows its
 * stored statuses.
 * @param {Executor} executor
 * @param {Family} family
 * @param {string} p
 * @param {readonly string[]} lanes
 * @returns {Promise<string[]>}
 */
export async function lanesInTurns(executor, family, p, lanes) {
    const isPostgres = family === 'postgres';
    /** @type {string[]} */
    const found = [];
    // PostgreSQL: one plan for all lanes. The others: a SELECT for each lane, as MariaDB has no LATERAL
    const most = isPostgres ? Infinity : LANES_PER_READ;

    for (let start = 0; start < lanes.length; start += most) {
        const some = lanes.slice(start, start + most);
        const from = isPostgres
            ? `unnest(${arrayParam(1, 'text')}) AS l(lane) CROSS JOIN LATERAL (${samplesOf(family, p, 'l.lane', lanes.length)}) AS jobs`
            : `(${some.map(() => samplesOf(family, p, '?', lanes.length)).join(' UNION ALL ')}) AS jobs`;

        try {
            // oxlint-disable-next-line no-await-in-loop -- some lanes after the others
            const rows = await executor.query(`SELECT DISTINCT jobs.lane FROM ${from} WHERE jobs.of_turns = 1`,
                isPostgres ? [some] : some.flatMap(lane => [lane, lane, lane]));

            found.push(...rows.map(row => String(row.lane)));
        } catch (error) {
            // Before the migration of the fair groups: no such lane
            if (isMissingColumnError(error) || isMissingIndexError(error)) {
                return [];
            }

            throw error;
        }
    }

    return found;
}

/**
 * @param {Family} family
 * @param {string} p
 * @param {string} lane SQL.
 * @param {number} count The lanes that are asked for: of many, fewer jobs each.
 * @returns {string} A few jobs of the lane: `lane`, and `of_turns`. Its SQL has the lane three times.
 */
function samplesOf(family, p, lane, count) {
    const { useIndex, homeStatus } = SQL[family];
    const most = Math.max(MIN_SAMPLE, Math.min(MAX_SAMPLE, Math.floor(ALL_SAMPLES / count)));
    const sample = (/** @type {string} */ index, /** @type {string} */ filter, /** @type {string} */ order) => `(
        SELECT j.lane, CASE WHEN ${isOfTurns(family)} THEN 1 ELSE 0 END AS of_turns FROM ${p}jobs j${useIndex(`${p}${index}`)}
         WHERE j.lane = ${lane}${filter} ORDER BY ${order} LIMIT ${most})`;

    return [
        sample('jobs_list', '', 'j.created_at, j.id'),
        sample('jobs_list', '', 'j.created_at DESC, j.id DESC'),
        sample('jobs_status_lane_run_at', ` AND j.status = '${homeStatus}'`, 'j.run_at'),
    ].join(' UNION ALL ');
}

/**
 * The jobs with the status that they show, for a statement that reads `<p>jobs` else.
 * @param {Family} family
 * @param {string} p
 * @param {string} filter A condition on `j`.
 * @returns {string} A FROM item. PostgreSQL: the computed jobs apart. In one read, it expects the computing for each
 *     row, and compiles the statement (JIT) from some thousand jobs on.
 */
export function shownJobs(family, p, filter) {
    const columns = 'j.lane, j.fair_group, j.run_at, j.timed_out_at';
    const shown = `CASE WHEN ${isFull(family, p)} THEN 'blocked' ELSE 'pending' END`;
    const computed = isComputed(family);
    // The limit cuts nothing: without it, each count of the statement would compute the status again
    const read = (/** @type {string} */ status, /** @type {string} */ more) => `
        SELECT ${columns}, ${status} AS status FROM ${p}jobs j WHERE ${filter}${more} LIMIT 1000000000`;

    return family === 'postgres'
        ? `((${read('j.status', ` AND NOT ${computed}`)}) UNION ALL (${read(shown, ` AND ${computed}`)})) AS jobs`
        : `(${read(`CASE WHEN ${computed} THEN ${shown} ELSE j.status END`, '')}) AS jobs`;
}

/**
 * The counts of the lanes by the status that their jobs show.
 * @param {Executor} executor
 * @param {Family} family
 * @param {string} p
 * @param {(source?: string, params?: unknown[]) => Promise<LaneCounts[]>} read The counts by the status of a source.
 * @returns {Promise<LaneCounts[]>}
 */
export async function shownLaneCounts(executor, family, p, read) {
    const stats = await read();
    const lanes = await lanesInTurns(executor, family, p,
        stats.filter(({ due, blocked }) => due + blocked > 0).map(({ lane }) => lane));

    if (!lanes.length) {
        return stats;
    }

    const isPostgres = family === 'postgres';
    const inLanes = isPostgres
        ? `j.lane = ANY(${arrayParam(1, 'text')})`
        : `j.lane IN (${lanes.map(() => '?').join(', ')})`;
    const source = shownJobs(family, p, `${inLanes} AND j.status IN ('pending', 'blocked')`);
    const shown = await read(source, isPostgres ? [lanes] : lanes);
    const shownOf = new Map(shown.map(row => [row.lane, row]));

    return stats.map(row => withShown(row, shownOf.get(row.lane)));
}

/**
 * Some jobs may have started between the two reads: the number of the waiting jobs is that of the first, so that each
 * job is counted once. The second splits them.
 * @param {LaneCounts} row The stored counts of the lane.
 * @param {LaneCounts} [shown] Of its waiting jobs.
 * @returns {LaneCounts}
 */
export function withShown(row, shown) {
    if (!shown || shown.due + shown.blocked === 0) {
        return row;
    }

    const waiting = row.due + row.blocked;
    const due = shown.due ? Math.max(0, waiting - shown.blocked) : 0;

    return {
        ...row,
        pending: row.pending - row.due + due,
        due,
        blocked: waiting - due,
        oldestDueAgeMs: due ? shown.oldestDueAgeMs : null,
    };
}

/**
 * @param {readonly JobStatus[]} statuses
 * @returns {boolean} It has one of the two statuses of a waiting job: their stored status does not tell which.
 */
export const splitsWaiting = statuses => statuses.includes('pending') !== statuses.includes('blocked');

/**
 * The condition of a filter by status, on the shown one. Each stored status by its name: so each has its index, and the
 * finished jobs are not read. Only the waiting jobs of a lane with fair groups and limits are computed.
 * @param {Executor} executor
 * @param {Family} family
 * @param {string} p
 * @param {{ lane: string | null, statuses: readonly JobStatus[],
 *     isStored: (statuses: readonly JobStatus[]) => string }} filter `lane`: null for none. `isStored`: the condition
 *     that `j.status` is one of them.
 * @returns {Promise<string>}
 */
export async function shownFilter(executor, family, p, { lane, statuses, isStored }) {
    if (!splitsWaiting(statuses)) {
        return isStored(statuses);
    }

    const computed = isComputed(family);
    const [shown, other, isShown] = statuses.includes('blocked')
        ? /** @type {const} */ (['blocked', 'pending', isFull(family, p)])
        : /** @type {const} */ (['pending', 'blocked', `NOT ${isFull(family, p)}`]);
    const rest = statuses.filter(status => !WAITING.includes(status));
    // CASE, not AND: PostgreSQL then expects many such jobs. Else it expects to read all for a page, and compiles (JIT)
    const ifComputed = (/** @type {string} */ otherwise) => `CASE WHEN ${computed} THEN ${isShown} ELSE ${otherwise} END`;
    const conditions = [`(j.status = '${shown}' AND ${ifComputed('TRUE')})`];

    if (family !== 'postgres' || lane === null || await hasComputed(executor, p, lane, other)) {
        conditions.push(`(j.status = '${other}' AND ${ifComputed('FALSE')})`);
    }

    if (rest.length) {
        conditions.push(isStored(rest));
    }

    return `(${conditions.join(' OR ')})`;
}

/**
 * For a filter by `pending` or `blocked` on PostgreSQL: whether the jobs of the lane that are stored with the other
 * status can show the wanted one. To look for them, the planner would walk over all jobs of the lane, the finished ones
 * too, also of a lane that never has one. This reads those with this stored status at most, by their index; of a lane
 * with fair groups and limits mostly one.
 * @param {Executor} executor
 * @param {string} p
 * @param {string} lane
 * @param {'pending' | 'blocked'} stored
 * @returns {Promise<boolean>}
 */
async function hasComputed(executor, p, lane, stored) {
    return (await executor.query(`
        SELECT 1 FROM ${p}jobs j WHERE j.lane = $1 AND j.status = '${stored}' AND ${isOfTurns('postgres')}
         ORDER BY ${stored === 'pending' ? 'j.run_at' : 'j.blocked_on'} LIMIT 1
    `, [lane])).length > 0;
}
