// The worker side of the store on MySQL: probe, candidates, claim. Times are computed in SQL, in UTC.
import { roomKeysOf } from '../concurrency_keys.js';
import { incrementsOf, splitByRate } from '../gcra.js';
import { notPaused, pausedFilter } from './pauses.js';

/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {import('./store.js').ProbeRow} ProbeRow */
/** @typedef {import('./store.js').Candidate} Candidate */
/** @typedef {import('./store.js').ClaimParams} ClaimParams */
/** @typedef {import('./store.js').ClaimedJob} ClaimedJob */
/** @typedef {{ key: string, slot: number, id: string }} SlotHold A slot of a key, taken for a job */

/** The due jobs of each lane with global limits that a search of candidates reads */
export const LIMIT_WINDOW_SIZE = 500;

const NOW = 'UTC_TIMESTAMP(3)';
/** The clock of the rate keys: µs */
const NOW_US = 'UTC_TIMESTAMP(6)';
/**
 * @param {string} column
 * @returns {string} The epoch milliseconds of a time column.
 */
const epochMs = column => `TIMESTAMPDIFF(MICROSECOND, '1970-01-01', ${column}) DIV 1000`;
const HELD = `(s.held_until IS NULL OR s.held_until >= ${NOW})`;
/**
 * A column of the limits of a job, null for a job past its maxStalls: its claim fails it, so it takes no slot and no
 * quota, and is never blocked (docs/design.md › Leases and stalls).
 * @param {string} column
 * @returns {string}
 */
const unlessStalledOut = column => `IF(stalls > max_stalls, NULL, ${column})`;
/** The job has global limits, of concurrency or of rate: the claim of lanes with limits takes it */
const LIMITED = '(j.limit_keys IS NOT NULL OR j.rate_limits IS NOT NULL) AND j.stalls <= j.max_stalls';
/**
 * The settings of the rate keys of a JSON array (`rate_limits`), as JSON_TABLE columns.
 * @param {string} json
 * @returns {string} `e`, with `limit_key`, `max_starts`, `per_us`, `burst` and `cost`.
 */
export const rateLimitsTable = json => `JSON_TABLE(${json}, '$[*]' COLUMNS (
    limit_key VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin PATH '$.key',
    max_starts BIGINT PATH '$.max',
    per_us BIGINT PATH '$.per_us',
    burst BIGINT PATH '$.burst',
    cost BIGINT PATH '$.cost'
)) AS e`;

/**
 * @param {number} count
 * @returns {string}
 */
function placeholders(count) {
    return Array.from({ length: count }, () => '?').join(', ');
}

/**
 * @param {Record<string, unknown>} row With `limit_keys` and `limit_maxes` as JSON texts.
 * @returns {import('../concurrency_keys.js').GlobalLimit[]}
 */
function limitsOf(row) {
    if (row.limit_keys === null || row.limit_keys === undefined) {
        return [];
    }

    /** @type {string[]} */
    const keys = JSON.parse(String(row.limit_keys));
    /** @type {number[]} */
    const maxes = JSON.parse(String(row.limit_maxes));

    return keys.map((key, at) => ({ key, max: maxes[at] }));
}

/**
 * The SQL of the probe. `GROUP BY status, lane`: the whole index prefix, else MySQL does not use a loose index
 * scan. Then the paused lanes, with a null delay: the probe drops them (a filter in the scan would end the loose
 * index scan).
 * @param {string} p
 * @param {number} [laneCount] The lanes of the probe, as parameters; none: all lanes.
 * @returns {string}
 */
export function probeSql(p, laneCount = 0) {
    const lanes = laneCount ? ` AND lane IN (${Array.from({ length: laneCount }, () => '?').join(', ')})` : '';

    return `
        (
            SELECT lane, TIMESTAMPDIFF(MICROSECOND, ${NOW}, MIN(run_at)) DIV 1000 AS delay_ms
              FROM ${p}jobs FORCE INDEX (${p}jobs_status_lane_run_at)
             WHERE status = 'pending'${lanes}
             GROUP BY status, lane
        )
        UNION ALL
        (SELECT lane, NULL FROM ${p}paused_lanes)
    `;
}

/** A lane with fair groups and fewer due jobs than this: its oldest jobs show all its due groups */
const FEW_DUE_JOBS = 50;
/** The groups per lane that the first read of several lanes reads at most */
const GROUPS_PER_LANE = 64;
/** `GroupProbe.most` of all the due groups: a LIMIT that no lane reaches */
const ALL_GROUPS = 1_000_000_000;

/**
 * The next groups of a lane in the rotation: after the pointer, the null group, then up to the pointer. Loose index
 * scans of `<p>jobs_status_lane_group`, one index dive per group, that end at the limit; as in the probe, `GROUP BY`
 * names the whole index prefix.
 * @param {string} p
 * @param {import('./store.js').GroupProbe} lane
 * @param {{ limit: number, dueOnly?: boolean }} options
 * @returns {{ sql: string, params: unknown[] }}
 */
function nextGroups(p, { name, after }, { limit, dueOnly = false }) {
    const branch = (/** @type {string} */ range) => `(
            SELECT lane, fair_group, TIMESTAMPDIFF(MICROSECOND, ${NOW}, MIN(run_at)) DIV 1000 AS delay_ms
              FROM ${p}jobs FORCE INDEX (${p}jobs_status_lane_group)
             WHERE status = 'pending' AND lane = ? AND fair_group ${range}
             GROUP BY status, lane, fair_group${dueOnly ? ` HAVING MIN(run_at) <= ${NOW}` : ''} LIMIT ?
        )`;

    return {
        sql: `(${branch('> ?')} UNION ALL ${branch('IS NULL')} UNION ALL ${branch('<= ?')} LIMIT ?)`,
        params: [name, after ?? '', limit, name, limit, name, after ?? '', limit, limit],
    };
}

/**
 * @param {string} p
 * @param {import('./store.js').GroupProbe} lane
 * @returns {{ sql: string, params: unknown[] }} The oldest pending jobs of the lane.
 */
function oldestJobs(p, { name }) {
    return {
        sql: `(
            SELECT lane, fair_group, TIMESTAMPDIFF(MICROSECOND, ${NOW}, run_at) DIV 1000 AS delay_ms
              FROM ${p}jobs FORCE INDEX (${p}jobs_status_lane_run_at)
             WHERE status = 'pending' AND lane = ? ORDER BY run_at, id LIMIT ${FEW_DUE_JOBS}
        )`,
        params: [name],
    };
}

/**
 * @param {import('./store.js').GroupProbeRow} row
 * @returns {boolean}
 */
const isDue = row => row.delayMs <= 0;

/**
 * @param {Executor} executor
 * @param {{ sql: string, params: unknown[] }[]} branches Reads of groups, one per lane.
 * @returns {Promise<Map<string, import('./store.js').GroupProbeRow[]>>} Their rows, by lane.
 */
async function readGroups(executor, branches) {
    /** @type {Map<string, import('./store.js').GroupProbeRow[]>} */
    const byLane = new Map();

    if (!branches.length) {
        return byLane;
    }

    for (const row of await executor.query(branches.map(branch => branch.sql).join(' UNION ALL '),
        branches.flatMap(branch => branch.params))) {
        const lane = String(row.lane);
        const rows = byLane.get(lane) ?? [];

        rows.push({
            lane,
            group: (row.fair_group ?? null) === null ? null : String(row.fair_group),
            delayMs: Number(row.delay_ms),
        });
        byLane.set(lane, rows);
    }

    return byLane;
}

/**
 * The next due groups of each given lane (store.js, `probeGroups`). Several lanes with few groups: all their groups, in
 * one statement. Else, of each lane, its next groups: one statement if enough of them are due, or it has few. Else many
 * groups have delayed jobs only: the oldest jobs of the lane, then, if they are all due, as many groups as it takes.
 * The paused lanes are not filtered: the claim skips them. MariaDB too.
 * @param {Executor} executor
 * @param {string} p
 * @param {import('./store.js').GroupProbe[]} lanes
 * @returns {Promise<import('./store.js').GroupProbeRow[]>}
 */
export async function probeGroups(executor, p, lanes) {
    if (lanes.length > 1) {
        // One scan of all their groups: for lanes with few groups, it costs much less than three branches each
        const limit = GROUPS_PER_LANE * lanes.length;
        const all = await readGroups(executor, [{
            sql: `(
                SELECT lane, fair_group, TIMESTAMPDIFF(MICROSECOND, ${NOW}, MIN(run_at)) DIV 1000 AS delay_ms
                  FROM ${p}jobs FORCE INDEX (${p}jobs_status_lane_group)
                 WHERE status = 'pending' AND lane IN (${placeholders(lanes.length)})
                 GROUP BY status, lane, fair_group LIMIT ?
            )`,
            params: [...lanes.map(lane => lane.name), limit],
        }]);
        const rows = [...all.values()].flat();

        if (rows.length < limit) {
            return rows;
        }
    }

    // Twice as many: enough when half of the groups have delayed jobs only
    const next = await readGroups(executor, lanes.map(lane => nextGroups(p, lane, {
        limit: 2 * (lane.most ?? ALL_GROUPS),
    })));
    const sparse = lanes.filter(({ name, most }) => {
        const rows = next.get(name) ?? [];

        return most !== null && rows.length >= 2 * most && rows.filter(isDue).length < most;
    });
    const oldest = await readGroups(executor, sparse.map(lane => oldestJobs(p, lane)));
    const deep = sparse.filter(({ name }) => (oldest.get(name) ?? []).filter(isDue).length >= FEW_DUE_JOBS);
    const more = await readGroups(executor, deep.map(lane => nextGroups(p, lane, {
        limit: lane.most ?? ALL_GROUPS,
        dueOnly: true,
    })));
    /** @type {Map<string, import('./store.js').GroupProbeRow>} By lane and group, the lowest delay */
    const found = new Map();

    for (const row of [next, oldest, more].flatMap(byLane => [...byLane.values()].flat())) {
        const key = JSON.stringify([row.lane, row.group]);

        if (row.delayMs < (found.get(key)?.delayMs ?? Infinity)) {
            found.set(key, row);
        }
    }

    return [...found.values()];
}

/** Above it, the probe reads all lanes: a long list of lanes makes a slow range plan */
const MAX_PROBE_LANES = 100;

/**
 * The next due time of each given lane with pending jobs, not paused; null, or many lanes: of each lane. One index dive
 * per lane (loose index scan).
 * @param {Executor} executor
 * @param {string} p
 * @param {string[] | null} lanes
 * @returns {Promise<ProbeRow[]>}
 */
export async function probe(executor, p, lanes) {
    return (await probePaused(executor, p, lanes)).rows;
}

/**
 * The probe, with the paused lanes that it read.
 * @param {Executor} executor
 * @param {string} p
 * @param {string[] | null} lanes
 * @returns {Promise<{ rows: ProbeRow[], paused: string[] | null }>} `paused`: null when no statement ran.
 */
export async function probePaused(executor, p, lanes) {
    if (lanes && !lanes.length) {
        return { rows: [], paused: null };
    }

    const some = lanes && lanes.length <= MAX_PROBE_LANES ? lanes : [];
    const rows = await executor.query(probeSql(p, some.length), some);
    const paused = new Set(rows.filter(row => row.delay_ms === null).map(row => String(row.lane)));

    return {
        rows: rows.filter(row => row.delay_ms !== null && !paused.has(String(row.lane)))
            .map(row => ({ name: String(row.lane), delayMs: Number(row.delay_ms) })),
        paused: [...paused],
    };
}

/**
 * @param {string} p
 * @param {string[]} lanes
 * @param {(index: number) => string} limitSql
 * @param {{ withRates: boolean, guarded: boolean }} options `withRates`: with the rate keys of the jobs; without, a
 *     column `rated`: the job has rate keys. `guarded`: the lanes did not come from a probe, each is checked against
 *     the pauses.
 * @returns {string} The oldest due jobs of each lane, one index range per lane: none of a paused lane. Each lane is
 *     one parameter, two when guarded: of the jobs, of the pause.
 */
function dueJobsSql(p, lanes, limitSql, { withRates, guarded }) {
    const rates = `${unlessStalledOut('rate_limits')}${withRates ? ' AS rate_limits' : ' IS NOT NULL AS rated'}`;

    return lanes.map((_, index) => `(
        SELECT id, lane, run_at, ${unlessStalledOut('limit_keys')} AS limit_keys,
               ${unlessStalledOut('limit_maxes')} AS limit_maxes, ${rates} FROM ${p}jobs
          FORCE INDEX (${p}jobs_status_lane_run_at)
         WHERE status = 'pending' AND lane = ? AND run_at <= ${NOW}${guarded ? ` AND ${notPaused(p, '?')}` : ''}
         ORDER BY run_at, id LIMIT ${limitSql(index)}
    )`).join(' UNION ALL ');
}

/**
 * The due jobs of lanes with global limits, oldest first: at most `limit` of each lane whose keys have room, and those
 * with a full key, which the claim blocks. A key is full when its held slots reach the max of the job, or a rate key
 * has no quota left for it after the older jobs of the search. Without `withRates`, the search leaves out the rate
 * keys, and returns its jobs that have some too, past the max of their lane: they tell their lanes (store.js).
 * @param {Executor} executor
 * @param {string} p
 * @param {Map<string, number>} limitsByLane
 * @param {{ withRates: boolean, paused?: readonly string[] | null }} options `paused`: the paused lanes of the last
 *     probe (`pausedFilter`): their lanes are left out, without a check in SQL. Null: no probe yet, each lane is
 *     checked.
 * @returns {Promise<import('./store.js').FoundCandidatesOf>}
 */
export async function findCandidates(executor, p, limitsByLane, { withRates, paused = null }) {
    const lanes = [...limitsByLane.keys()].filter(lane => !paused?.includes(lane));
    const headFilter = pausedFilter(p, 'b.lane', paused);

    if (!lanes.length) {
        return { startable: [], full: [], ratedLanes: [] };
    }

    const conditions = lanes.map(() => '(lane = ? AND lane_rank <= ?)').join(' OR ');
    /**
     * @param {string} column
     * @returns {string} Of the oldest job blocked on the key. Ordered by the whole prefix of `jobs_blocked`: else
     *     MySQL 8.4 sorts every blocked job of the key.
     */
    const ofHead = column => `(
        SELECT ${column} FROM ${p}jobs b FORCE INDEX (${p}jobs_blocked)
         WHERE b.status = 'blocked' AND b.blocked_on = f.limit_key${headFilter.sql}
         ORDER BY b.status, b.blocked_on, b.run_at, b.id LIMIT 1
    )`;
    const rates = `
        wr AS (
            SELECT w.id, w.run_at, e.limit_key, (e.cost * e.per_us + e.max_starts - 1) DIV e.max_starts AS inc_us,
                   (e.cost * e.per_us + e.max_starts - 1) DIV e.max_starts
                       + (e.burst - e.cost) * e.per_us DIV e.max_starts AS allow_us
              FROM w, ${rateLimitsTable('w.rate_limits')}
        ),
        -- The debt of each rate key, and its oldest blocked job: the jobs after it wait behind it
        rate AS (
            SELECT f.limit_key,
                   COALESCE((
                       SELECT GREATEST(TIMESTAMPDIFF(MICROSECOND, ${NOW_US}, r.tat), 0) FROM ${p}rate_limits r
                        WHERE r.limit_key = f.limit_key
                   ), 0) AS debt_us,
                   ${ofHead('b.run_at')} AS head_run_at, ${ofHead('b.id')} AS head_id
              FROM (SELECT DISTINCT limit_key FROM wr) AS f
        ),
        -- The jobs over the quota of a rate key, after the older jobs of the search
        rate_full AS (
            SELECT DISTINCT x.id FROM (
                SELECT wr.*, SUM(wr.inc_us) OVER (PARTITION BY wr.limit_key ORDER BY wr.run_at, wr.id) AS used_us
                  FROM wr
            ) AS x
              JOIN rate ON rate.limit_key = x.limit_key
             WHERE rate.debt_us + x.used_us > x.allow_us OR rate.head_run_at < x.run_at
                OR (rate.head_run_at = x.run_at AND rate.head_id < x.id)
        ),`;
    const rows = await executor.query(`
        WITH w AS (${dueJobsSql(p, lanes, () => String(LIMIT_WINDOW_SIZE), {
            withRates,
            guarded: paused === null,
        })}),
        wk AS (
            SELECT w.id, k.limit_key,
                   CAST(JSON_EXTRACT(w.limit_maxes, CONCAT('$[', k.position - 1, ']')) AS UNSIGNED) AS max_slots
              FROM w, JSON_TABLE(w.limit_keys, '$[*]' COLUMNS (
                  position FOR ORDINALITY,
                  limit_key VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin PATH '$'
              )) AS k
        ),
        held AS (
            SELECT f.limit_key, (SELECT COUNT(*) FROM ${p}concurrency_slots s WHERE s.limit_key = f.limit_key AND ${HELD})
                       AS held
              FROM (SELECT DISTINCT limit_key FROM wk) AS f
        ),${withRates ? rates : ''}
        marked AS (
            SELECT w.id, w.lane, w.run_at, ${withRates ? '' : 'w.rated,'}
                   EXISTS (
                       SELECT 1 FROM wk JOIN held h ON h.limit_key = wk.limit_key
                        WHERE wk.id = w.id AND h.held >= wk.max_slots
                   ) ${withRates ? 'OR w.id IN (SELECT id FROM rate_full)' : ''} AS is_full
              FROM w
        ),
        ranked AS (
            SELECT marked.*, ROW_NUMBER() OVER (PARTITION BY lane, is_full ORDER BY run_at, id) AS lane_rank
              FROM marked
        )
        SELECT id, lane, ${epochMs('run_at')} AS run_at_ms, is_full${withRates ? '' : ', rated'}
          FROM ranked WHERE is_full OR ${conditions}${withRates ? '' : ' OR rated'}
         ORDER BY run_at, id
    `, [
        ...lanes.flatMap(lane => (paused === null ? [lane, lane] : [lane])),
        // The two heads of the rate CTE
        ...withRates ? [...headFilter.params, ...headFilter.params] : [],
        ...lanes.flatMap(lane => [lane, limitsByLane.get(lane)]),
    ]);
    const candidates = rows.map(row => ({
        id: String(row.id),
        lane: String(row.lane),
        runAtMs: Number(row.run_at_ms),
        full: Boolean(Number(row.is_full)),
    }));

    return {
        startable: candidates.filter(row => !row.full).map(({ id, lane, runAtMs }) => ({ id, lane, runAtMs })),
        full: candidates.filter(row => row.full).map(({ id, lane, runAtMs }) => ({ id, lane, runAtMs })),
        ratedLanes: [...new Set(rows.filter(row => Number(row.rated)).map(row => String(row.lane)))],
    };
}

/**
 * Takes a slot of each key of the picked jobs, all or none per job: the lowest free slots. A held slot stays with its
 * holder; an ended linger is taken over. Slots are inserted in the order of (key, slot): claims rarely deadlock (gap
 * locks).
 * @param {Executor} executor
 * @param {string} p
 * @param {ClaimedJob[]} jobs The picked jobs with global limits.
 * @param {{ heldSlots: Map<string, Set<number>>, lockToken: string }} params The held slots of their keys.
 * @returns {Promise<{ withAll: Set<string>, holds: SlotHold[], nowMs: number }>} The ids of the jobs that got a slot
 *     of each key; their slots; the database time of the read of the slots, after the waits of the insert.
 */
async function takeSlots(executor, p, jobs, { heldSlots, lockToken }) {
    /** @type {Map<string, number>} The next slot to try of each key */
    const nextSlot = new Map();
    const holds = jobs.flatMap(job => job.limits.map(({ key }) => {
        const taken = heldSlots.get(key) ?? new Set();
        let slot = nextSlot.get(key) ?? 0;

        while (taken.has(slot)) {
            slot++;
        }

        nextSlot.set(key, slot + 1);

        return { key, slot, id: job.id };
    })).toSorted((a, b) => (a.key === b.key ? a.slot - b.slot : Number(a.key > b.key) - Number(a.key < b.key)));
    // held_until last: MySQL sets the columns from left to right, and the others read its old value
    /**
     * @param {string} column
     * @returns {string} Takes the new value over an ended linger.
     */
    const takeOver = column => `${column} = IF(${p}concurrency_slots.held_until < ${NOW}, new.${column}, `
        + `${p}concurrency_slots.${column})`;

    await executor.query(`
        INSERT INTO ${p}concurrency_slots (limit_key, slot, job_id, lock_token, held_until, created_at)
        VALUES ${holds.map(() => `(?, ?, ?, ?, NULL, ${NOW})`).join(', ')} AS new
        ON DUPLICATE KEY UPDATE ${takeOver('job_id')}, ${takeOver('lock_token')}, ${takeOver('created_at')},
            held_until = IF(${p}concurrency_slots.held_until < ${NOW}, NULL, ${p}concurrency_slots.held_until)
    `, holds.flatMap(hold => [hold.key, hold.slot, hold.id, lockToken]));

    // One more row, without a slot: the read gives its time also when it acquired nothing, after the waits of the
    // insert
    const acquiredRows = await executor.query(`
        SELECT limit_key, job_id, ${epochMs(NOW)} AS nowms FROM ${p}concurrency_slots
         WHERE (limit_key, slot) IN (${holds.map(() => '(?, ?)').join(', ')}) AND lock_token = ?
        UNION ALL
        SELECT NULL, NULL, ${epochMs(NOW)}
    `, [...holds.flatMap(hold => [hold.key, hold.slot]), lockToken]);
    const acquired = new Set(acquiredRows.filter(row => row.job_id !== null)
        .map(row => `${row.job_id}\n${row.limit_key}`));
    const withAll = new Set(jobs
        .filter(job => job.limits.every(({ key }) => acquired.has(`${job.id}\n${key}`)))
        .map(job => job.id));
    const partial = holds.filter(hold => !withAll.has(hold.id) && acquired.has(`${hold.id}\n${hold.key}`));

    if (partial.length) {
        // By primary key: when it deletes most of a small table, MySQL scans it, and waits for the slots of others
        await executor.query(`
            DELETE s FROM ${p}concurrency_slots s FORCE INDEX (PRIMARY)
             WHERE (s.limit_key, s.slot) IN (${partial.map(() => '(?, ?)').join(', ')}) AND s.lock_token = ?
        `, [...partial.flatMap(hold => [hold.key, hold.slot]), lockToken]);
    }

    return {
        withAll,
        holds: holds.filter(hold => withAll.has(hold.id)),
        nowMs: Number(acquiredRows[0].nowms),
    };
}

/**
 * Locks the rows of the rate keys, in the order of the keys (no deadlocks between claims), and creates the missing
 * ones: a new key has its full quota. Then reads them, with the oldest job blocked on each key: a plain read sees the
 * locked rows as they are.
 * @param {Executor} executor In the transaction of the claim.
 * @param {string} p
 * @param {string[]} keys Sorted.
 * @param {readonly string[] | null} paused The paused lanes of the last probe (`pausedFilter`).
 * @returns {Promise<{ states: Map<string, import('../gcra.js').RateKeyState>, nowMs: number | null }>} The states of
 *     the keys, and the database time of their read.
 */
async function lockRateKeys(executor, p, keys, paused) {
    const headFilter = pausedFilter(p, 'b.lane', paused);

    await executor.query(`
        INSERT INTO ${p}rate_limits (limit_key, tat) VALUES ${keys.map(() => `(?, ${NOW_US})`).join(', ')}
        ON DUPLICATE KEY UPDATE tat = tat
    `, keys);

    /**
     * @param {string} column
     * @returns {string} Of the oldest job blocked on the key. Ordered by the whole prefix of `jobs_blocked`: else
     *     MySQL 8.4 sorts every blocked job of the key.
     */
    const ofHead = column => `(
        SELECT ${column} FROM ${p}jobs b FORCE INDEX (${p}jobs_blocked)
         WHERE b.status = 'blocked' AND b.blocked_on = r.limit_key${headFilter.sql}
         ORDER BY b.status, b.blocked_on, b.run_at, b.id LIMIT 1
    )`;
    const rows = await executor.query(`
        SELECT r.limit_key, GREATEST(TIMESTAMPDIFF(MICROSECOND, ${NOW_US}, r.tat), 0) AS debt_us, ${epochMs(NOW)} AS nowms,
               ${ofHead('b.id')} AS head_id, ${ofHead(epochMs('b.run_at'))} AS head_run_at_ms
          FROM ${p}rate_limits r WHERE r.limit_key IN (${placeholders(keys.length)})
    `, [...headFilter.params, ...headFilter.params, ...keys]);

    return {
        states: new Map(rows.map(row => [String(row.limit_key), {
            debtUs: Number(row.debt_us),
            head: row.head_id === null ? null : { runAtMs: Number(row.head_run_at_ms), id: String(row.head_id) },
        }])),
        nowMs: rows.length ? Number(rows[0].nowms) : null,
    };
}

/**
 * @param {string} j The alias of the jobs, with its dot, or nothing.
 * @returns {string} The columns of a started job: 4 parameters, the lock token, the process, the lease in µs and the
 *     start in epoch µs.
 */
const startedColumns = j => `${j}status = 'running', ${j}lock_token = ?, ${j}locked_by = ?,
               ${j}locked_until = ${NOW} + INTERVAL ? MICROSECOND, ${j}started_at = '1970-01-01' + INTERVAL ? MICROSECOND,
               ${j}timed_out_at = NULL, ${j}updated_at = ${NOW}`;

/**
 * Starts the claimed jobs: running, with their lease, and `started_at` at `nowMs`, the database time of the claim's
 * latest read. Their new slots get the same time, in the same statement: the slots of `holds` are read by their
 * primary key, through a derived table of the holds, one row each. Its columns are ascii, as the columns that it joins:
 * with the utf8mb4 of a bare parameter, the join cannot use a key on the derived table, and reads it once per job; a
 * collation mix fails on MariaDB 11.8. The CASTs are in each branch of the UNION: MySQL 8.4 fails a prepared statement
 * whose branches differ. No `UPDATE … RETURNING` on MySQL and MariaDB: the time is written, not read back. As epoch µs,
 * never as a Date, which the time zone settings of a driver would shift.
 * @param {Executor} executor In the transaction of the claim: the jobs and the slots are locked by it.
 * @param {string} p
 * @param {{ ids: string[], holds: SlotHold[], nowMs: number, lockToken: string,
 *     lockedBy: string, leaseMs: number }} params
 * @returns {Promise<void>}
 */
async function startJobs(executor, p, { ids, holds, nowMs, lockToken, lockedBy, leaseMs }) {
    const setParams = [lockToken, lockedBy, leaseMs * 1000, nowMs * 1000];

    if (!holds.length) {
        await executor.query(`
            UPDATE ${p}jobs
               SET ${startedColumns('')}
             WHERE id IN (${placeholders(ids.length)})
        `, [...setParams, ...ids]);

        return;
    }

    const ascii = 'CAST(? AS CHAR(255) CHARACTER SET ascii) COLLATE ascii_bin';
    const rows = holds.map(() => `SELECT ${ascii} AS k, CAST(? AS SIGNED) AS sl, ${ascii} AS jid`).join(' UNION ALL ');

    await executor.query(`
        UPDATE ${p}jobs j FORCE INDEX (PRIMARY)
          LEFT JOIN (${rows}) h ON h.jid = j.id
          LEFT JOIN ${p}concurrency_slots s FORCE INDEX (PRIMARY)
            ON s.limit_key = h.k AND s.slot = h.sl AND s.job_id = j.id AND s.lock_token = ?
           SET ${startedColumns('j.')}, s.created_at = '1970-01-01' + INTERVAL ? MICROSECOND
         WHERE j.id IN (${placeholders(ids.length)})
    `, [
        ...holds.flatMap(hold => [hold.key, hold.slot, hold.id]),
        lockToken,
        ...setParams,
        nowMs * 1000,
        ...ids,
    ]);
}

/**
 * Claims due jobs among the candidates, and blocks those with a full key. Call it in a queue transaction. The order of
 * the locks: the jobs, the rows of their rate keys, then their slots; the tat of a rate key moves only for the jobs
 * that got all their slots, so nothing is given back.
 * @param {Executor} executor
 * @param {string} p
 * @param {ClaimParams} params
 * @returns {Promise<import('./store.js').ClaimResult>}
 */
export async function claim(executor, p, {
    candidateIds, fullIds, lockToken, lockedBy, leaseMs, pick, pausedLanes = null,
}) {
    const ids = [...candidateIds, ...fullIds];

    if (!ids.length) {
        return { jobs: [], blockedKeys: [], roomKeys: [], blockedLanes: [], rateWaits: [] };
    }

    // By primary key: through an index of the lane, SKIP LOCKED keeps its locks on the index entries of the rows that
    // it skips. Their owner needs them to write its jobs, and this claim then waits for a slot of the owner: a deadlock
    const lockedRows = await executor.query(`
        SELECT id, lane, CAST(${unlessStalledOut('limit_keys')} AS CHAR) AS limit_keys,
               CAST(${unlessStalledOut('limit_maxes')} AS CHAR) AS limit_maxes,
               CAST(${unlessStalledOut('rate_limits')} AS CHAR) AS rate_limits, attempts, max_attempts, stalls, max_stalls,
               ${epochMs('created_at')} AS created_at_ms, ${epochMs('run_at')} AS run_at_ms,
               TIMESTAMPDIFF(MICROSECOND, run_at, ${NOW}) DIV 1000 AS waited_ms, ${epochMs(NOW)} AS nowms, reply_lane, fair_group
          FROM ${p}jobs j FORCE INDEX (PRIMARY)
         WHERE j.id IN (${placeholders(ids.length)}) AND j.status = 'pending' AND j.run_at <= ${NOW}
           AND ${notPaused(p, 'j.lane')}
         ORDER BY j.run_at, j.id
           FOR UPDATE SKIP LOCKED
    `, ids);
    // The database time of the claim's latest read before it writes the jobs: their start, and the time of their slots
    let nowMs = lockedRows.length ? Number(lockedRows[0].nowms) : null;
    const locked = lockedRows.map(row => ({
        runAtMs: Number(row.run_at_ms),
        /** @type {ClaimedJob} */
        job: {
            id: String(row.id),
            lane: String(row.lane),
            limits: limitsOf(row),
            rateLimits: (row.rate_limits ?? null) === null ? [] : JSON.parse(String(row.rate_limits)),
            attempts: Number(row.attempts),
            maxAttempts: Number(row.max_attempts),
            stalls: Number(row.stalls),
            maxStalls: Number(row.max_stalls),
            enqueuedAt: new Date(Number(row.created_at_ms)),
            runAt: new Date(Number(row.run_at_ms)),
            // Set by the write of the claim
            startedAt: new Date(Number.NaN),
            waitedMs: Number(row.waited_ms),
            lockToken,
            fairGroup: (row.fair_group ?? null) === null ? null : String(row.fair_group),
            replyLane: (row.reply_lane ?? null) === null ? null : String(row.reply_lane),
        },
    }));
    const keys = [...new Set(locked.flatMap(({ job }) => job.limits.map(limit => limit.key)))];
    /** @type {Map<string, Set<number>>} */
    const heldSlots = new Map();

    if (keys.length) {
        const slotRows = await executor.query(`
            SELECT s.limit_key, s.slot, ${epochMs(NOW)} AS nowms FROM ${p}concurrency_slots s
             WHERE s.limit_key IN (${placeholders(keys.length)}) AND ${HELD}
        `, keys);

        nowMs = slotRows.length ? Number(slotRows[0].nowms) : nowMs;

        for (const row of slotRows) {
            const key = String(row.limit_key);

            heldSlots.set(key, (heldSlots.get(key) ?? new Set()).add(Number(row.slot)));
        }
    }

    const held = new Map([...heldSlots].map(([key, slots]) => [key, slots.size]));
    /** @type {{ id: string, lane: string, key: string }[]} */
    const blocked = [];
    /** @type {{ job: ClaimedJob, runAtMs: number }[]} */
    const withRoom = [];

    for (const row of locked) {
        // A full concurrency key first: its release unblocks the job, without a timer
        const fullLimit = row.job.limits.find(({ key, max }) => (held.get(key) ?? 0) >= max);

        if (fullLimit) {
            blocked.push({ id: row.job.id, lane: row.job.lane, key: fullLimit.key });
        } else {
            withRoom.push(row);
        }
    }

    const rateKeys = [...new Set(withRoom.flatMap(({ job }) => job.rateLimits.map(limit => limit.key)))].toSorted();
    const rateRead = rateKeys.length
        ? await lockRateKeys(executor, p, rateKeys, pausedLanes)
        : { states: new Map(), nowMs: null };
    const rateStates = rateRead.states;

    nowMs = rateRead.nowMs ?? nowMs;
    const { open, blocked: overRate, waits } = splitByRate(withRoom, rateStates);

    blocked.push(...overRate);

    if (blocked.length) {
        await executor.query(`
            UPDATE ${p}jobs
               SET status = 'blocked', blocked_on = CASE id ${blocked.map(() => 'WHEN ? THEN ?').join(' ')} END,
                   updated_at = ${NOW}
             WHERE id IN (${placeholders(blocked.length)})
        `, [...blocked.flatMap(job => [job.id, job.key]), ...blocked.map(job => job.id)]);
    }

    const picked = pick(open, held, new Map([...rateStates].map(([key, state]) => [key, state.debtUs])));
    const pickedWithLimits = picked.filter(row => row.limits.length);
    const slotsTaken = pickedWithLimits.length
        ? await takeSlots(executor, p, pickedWithLimits, { heldSlots, lockToken })
        : { withAll: new Set(), holds: [], nowMs: /** @type {number | null} */ (null) };
    const claimed = picked.filter(row => !row.limits.length || slotsTaken.withAll.has(row.id));

    nowMs = slotsTaken.nowMs ?? nowMs;
    // Only the jobs that start take their quota
    const increments = [...incrementsOf(claimed)];

    if (increments.length) {
        await executor.query(`
            UPDATE ${p}rate_limits
               SET tat = GREATEST(tat, ${NOW_US})
                   + INTERVAL (CASE limit_key ${increments.map(() => 'WHEN ? THEN ?').join(' ')} END) MICROSECOND
             WHERE limit_key IN (${placeholders(increments.length)})
        `, [...increments.flat(), ...increments.map(([key]) => key)]);
    }

    if (claimed.length) {
        await startJobs(executor, p, {
            ids: claimed.map(row => row.id),
            holds: slotsTaken.holds,
            nowMs: /** @type {number} */ (nowMs),
            lockToken,
            lockedBy,
            leaseMs,
        });

        for (const job of claimed) {
            job.startedAt = new Date(/** @type {number} */ (nowMs));
        }
    }

    return {
        jobs: claimed,
        blockedKeys: [...new Set(blocked.map(job => job.key))],
        roomKeys: roomKeysOf(locked.map(({ job }) => job), blocked, held),
        blockedLanes: [...new Set(blocked.map(job => job.lane))],
        rateWaits: waits,
    };
}

/**
 * The branches of the locking read of `claimDue`: one per plain lane (its oldest due jobs), one per group of a lane
 * with fair groups (the oldest due jobs of the group, on the index of the groups). The order of a group: `fair_group,
 * run_at, id`; of the null group: `run_at, id`, the same order with the group fixed (MySQL 8.4 sorts the rows of
 * `fair_group IS NULL ORDER BY fair_group, …`, which would read the whole due backlog of the null group).
 * @param {string} p
 * @param {import('./store.js').DueRequest[]} requests
 * @returns {{ index: string, where: string, order: string, params: unknown[] }[]}
 */
function dueBranches(p, requests) {
    return requests.flatMap(request => (request.groups
        ? request.groups.map(({ group, maxJobs }) => ({
                index: `${p}jobs_status_lane_group`,
                where: group === null ? ' AND j.fair_group IS NULL' : ' AND j.fair_group = ?',
                order: group === null ? 'j.run_at, j.id' : 'j.fair_group, j.run_at, j.id',
                params: group === null
                    ? [request.name, request.name, maxJobs]
                    : [request.name, group, request.name, maxJobs],
            }))
        : [{
                index: `${p}jobs_status_lane_run_at`,
                where: '',
                order: 'j.run_at, j.id',
                params: [request.name, request.name, request.maxJobs],
            }]));
}

/**
 * Finds, claims and reads the due jobs of lanes without global limits. Call it in a queue transaction. One statement
 * locks the oldest due jobs of each lane that no other claim holds (SKIP LOCKED), with their payloads; the ones that
 * the choice by share takes (`choose`) are claimed. A second read gets the payloads that the statement did not see.
 * @param {Executor} executor
 * @param {string} p
 * @param {import('./store.js').ClaimDueParams} params
 * @returns {Promise<import('./store.js').ClaimDueResult>} The jobs in the order of run_at.
 */
export async function claimDue(executor, p, {
    requests, free, lockToken, lockedBy, leaseMs, choose,
}) {
    if (!requests.length || free <= 0) {
        return { jobs: [], next: [], limited: [] };
    }

    const branches = dueBranches(p, requests);
    const locked = (await executor.query(branches.map(branch => `(
        SELECT j.id, j.lane, ${epochMs('j.run_at')} AS run_at_ms, j.attempts, j.max_attempts, j.stalls,
               j.max_stalls, ${epochMs('j.created_at')} AS created_at_ms, ${LIMITED} AS has_limits,
               TIMESTAMPDIFF(MICROSECOND, j.run_at, ${NOW}) DIV 1000 AS waited_ms, ${epochMs(NOW)} AS nowms, j.reply_lane,
               CAST(pl.payload AS CHAR) AS payload, pl.id IS NOT NULL AS payload_found, j.fair_group
          FROM ${p}jobs j FORCE INDEX (${branch.index})
          LEFT JOIN ${p}payloads pl ON pl.id = j.id
         WHERE j.status = 'pending' AND j.lane = ?${branch.where} AND j.run_at <= ${NOW} AND ${notPaused(p, '?')}
         ORDER BY ${branch.order} LIMIT ?
           FOR UPDATE OF j SKIP LOCKED
    )`).join(' UNION ALL '), branches.flatMap(branch => branch.params)))
        .map(row => ({
            runAtMs: Number(row.run_at_ms),
            hasLimits: Boolean(Number(row.has_limits)),
            /** @type {import('./store.js').StartableJob} */
            job: {
                id: String(row.id),
                lane: String(row.lane),
                limits: [],
                rateLimits: [],
                attempts: Number(row.attempts),
                maxAttempts: Number(row.max_attempts),
                stalls: Number(row.stalls),
                maxStalls: Number(row.max_stalls),
                enqueuedAt: new Date(Number(row.created_at_ms)),
                runAt: new Date(Number(row.run_at_ms)),
                // The time of the lock read: nothing waits after it (SKIP LOCKED; then a plain read of payloads)
                startedAt: new Date(Number(row.nowms)),
                waitedMs: Number(row.waited_ms),
                lockToken,
                fairGroup: (row.fair_group ?? null) === null ? null : String(row.fair_group),
                replyLane: (row.reply_lane ?? null) === null ? null : String(row.reply_lane),
                payload: Number(row.payload_found)
                    ? { found: true, payload: JSON.parse(String(row.payload)) }
                    : { found: false, payload: undefined },
            },
        }))
        .toSorted((a, b) => a.runAtMs - b.runAtMs || (a.job.id < b.job.id ? -1 : 1));
    // The rows with global limits (from their enqueue options) are left to the claim of lanes with limits
    const limited = [...new Set(locked.filter(row => row.hasLimits).map(row => row.job.lane))];
    // The choice by share, among the locked rows
    const picked = choose(locked.filter(row => !row.hasLimits).map(({ job }) => job));
    // `OF j` leaves the payloads to a consistent read, from the read view of the statement's first one: a job whose
    // enqueue committed later in the statement is locked without its payload. A new statement (READ COMMITTED) sees it
    const unseen = picked.filter(job => !job.payload.found).map(job => job.id);

    if (unseen.length) {
        const payloads = await readPayloads(executor, p, unseen);

        for (const job of picked) {
            if (payloads.has(job.id)) {
                job.payload = { found: true, payload: payloads.get(job.id) };
            }
        }
    }

    if (picked.length) {
        await startJobs(executor, p, {
            ids: picked.map(job => job.id),
            holds: [],
            nowMs: Number(picked[0].startedAt),
            lockToken,
            lockedBy,
            leaseMs,
        });
    }

    // In the transaction: the claimed jobs are running
    // A full claim: the next turn claims again; the next due times only after a claim that took fewer
    return {
        jobs: picked,
        next: picked.length >= free ? null : await probe(executor, p, requests.map(request => request.name)),
        limited,
    };
}

/**
 * @param {Executor} executor
 * @param {string} p
 * @param {string[]} ids
 * @returns {Promise<Map<string, unknown>>} The payloads by job id, as JSON gives them back.
 */
export async function readPayloads(executor, p, ids) {
    if (!ids.length) {
        return new Map();
    }

    const rows = await executor.query(`
        SELECT id, CAST(payload AS CHAR) AS payload FROM ${p}payloads WHERE id IN (${placeholders(ids.length)})
    `, ids);

    return new Map(rows.map(row => [String(row.id), JSON.parse(String(row.payload))]));
}

/**
 * Deletes a batch of idle rows, on MySQL and MariaDB. The read takes no lock: one through another index than the
 * primary key waits for an update that holds the row, and that one for it. Then each row is locked and deleted by its
 * own lookup, past those that others hold: for a list of keys, both databases may read all rows of a small table, and
 * wait for those of keys in use.
 * @param {import('../types.js').Executor} executor In a transaction.
 * @param {{ table: string, columns: readonly string[], idle: string, limit: number }} params `columns`: the primary
 *     key, of ASCII texts. `idle`: a condition.
 * @returns {Promise<number>} The deleted rows.
 */
export async function deleteIdleRows(executor, { table, columns, idle, limit }) {
    const keysOf = (/** @type {readonly Record<string, unknown>[]} */ rows) => JSON.stringify(
        rows.map(row => columns.map(column => String(row[column]))));
    const names = columns.map((_, at) => `k${at}`);
    const paths = names.map((name, at) => (
        `${name} VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin PATH '$[${at}]'`));
    const isRow = columns.map((column, at) => `t.${column} = k.k${at}`).join(' AND ');
    // DISTINCT: a derived table of its own, as MySQL locks no JSON_TABLE
    const lookups = `(
            SELECT DISTINCT ${names.join(', ')} FROM JSON_TABLE(?, '$[*]' COLUMNS (${paths.join(', ')})) AS j
        ) AS k STRAIGHT_JOIN ${table} t FORCE INDEX (PRIMARY) ON ${isRow}`;
    const found = await executor.query(`SELECT ${columns.join(', ')} FROM ${table} WHERE ${idle} LIMIT ?`, [limit]);

    if (!found.length) {
        return 0;
    }

    const locked = await executor.query(`
        SELECT ${columns.map(column => `t.${column}`).join(', ')} FROM ${lookups} WHERE ${idle} FOR UPDATE SKIP LOCKED
    `, [keysOf(found)]);

    return locked.length ? executor.run(`DELETE t FROM ${lookups}`, [keysOf(locked)]) : 0;
}
