// A turn of a lane with fair groups and global concurrency limits, on PostgreSQL. The rows of the keys that several
// groups share (`<p>limit_turns`) are the place of decision: a claim holds them from its read of the slots until its
// commit, so one claim at a time gives the slots of such a key to the next groups. The jobs stay pending meanwhile.
import {
    HELD, arrayParam, claimedJobsJson, debtUs, dueGroupsOf, epochMs, lockRateKeysSql, oldestFirst, parseClaimedJobs,
    unlessStalledOut,
} from './postgres_worker.js';
import { incrementsOf } from '../gcra.js';
import { isRateKey } from '../rate_keys.js';
import { LINE, LINE_GROUP } from '../schema/postgres.js';
import { notPaused } from './pauses.js';

/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {import('../limit_turns.js').TurnView} TurnView */
/** @typedef {import('../limit_turns.js').TurnChoice} TurnChoice */

/** The most jobs that a turn reads of one line: the jobs of a group with the same keys */
const JOBS_PER_LINE = 100;
/** The most lines that a turn reads of one group. If they all wait, their jobs are blocked, and the next ones come */
const LINES_PER_GROUP = 32;
const PENDING_LINE = '(j.status || \'\') = \'pending\'';
/** Keys with blocked jobs that one look checks */
const LOOK_KEYS = 500;
/** The most jobs that a crowd blocks in one statement (`blockGroups`) */
const BLOCK_BATCH = 2000;

/**
 * Locks the rows of the keys in their order, and creates the missing ones. A statement of its own: the read after it
 * has a new snapshot, and sees the slots of the claim that it waited for.
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {readonly string[]} keys
 * @returns {Promise<Map<string, string | null>>} The last group of each key.
 */
export async function lockTurns(executor, p, keys) {
    const lock = () => executor.query(`
        SELECT limit_key, last_group FROM ${p}limit_turns WHERE limit_key = ANY(${arrayParam(1, 'text')})
         ORDER BY limit_key FOR UPDATE
    `, [keys]);
    let rows = await lock();

    if (rows.length < keys.length) {
        await executor.run(`
            INSERT INTO ${p}limit_turns (limit_key)
            SELECT k.key FROM unnest(${arrayParam(1, 'text')}) AS k(key) ORDER BY k.key COLLATE "C"
            ON CONFLICT (limit_key) DO NOTHING
        `, [keys]);
        rows = await lock();
    }

    const rateKeys = keys.filter(isRateKey);

    if (rateKeys.length) {
        // The rows that the claims of other lanes hold too
        await executor.run(lockRateKeysSql(p, `unnest(${arrayParam(1, 'text')}) WITH ORDINALITY AS k(limit_key, position)
            ORDER BY k.position`), [rateKeys]);
    }

    return new Map(rows.map(row => [
        String(row.limit_key),
        (row.last_group ?? null) === null ? null : String(row.last_group),
    ]));
}

/**
 * The next due groups of the lane after a group, the oldest due jobs of each, and the held slots of their keys. No
 * lock: the start of the jobs checks them again.
 * @param {Executor} executor
 * @param {string} p
 * @param {{ lane: string, after: string | null, most: number, want: number, keys: readonly string[],
 *     deep: boolean }} params `deep`: the lines of all the groups, not only of those whose oldest jobs wait. `most`:
 *     the groups to read; `want`: the jobs to find; `keys`: read their slots too.
 * @returns {Promise<TurnView>}
 */
export async function readTurn(executor, p, { lane, after, most, want, keys, deep }) {
    const columns = `j.id, j.fair_group, j.run_at, ${unlessStalledOut('j.limit_keys')} AS limit_keys,
                        ${unlessStalledOut('j.limit_maxes')} AS limit_maxes, ${unlessStalledOut('j.rate_limits')} AS rates`;
    const oldestOf = (/** @type {string} */ group) => oldestFirst(`
                 SELECT ${columns} FROM ${p}jobs j
                  WHERE j.status = 'pending' AND j.lane = $1 AND j.fair_group ${group}
                    AND j.run_at <= clock_timestamp()
                  ORDER BY j.fair_group, j.run_at, j.id LIMIT ${JOBS_PER_LINE}
             `, 'per_line.jobs');
    const [row] = await executor.query(`
        WITH lane AS (
            SELECT $1::text AS name, $2::text AS after, $3::bigint AS most WHERE ${notPaused(p, '$1')}
        ),
        heads AS MATERIALIZED (
            SELECT head.fair_group FROM lane CROSS JOIN LATERAL (${dueGroupsOf(p)}) AS head
        ),
        per_line AS MATERIALIZED (
            SELECT CASE WHEN count(*) >= $4::bigint THEN 1
                        ELSE LEAST($4::bigint / GREATEST(count(*), 1) + 1, ${JOBS_PER_LINE}) END AS jobs FROM heads
        ),
        -- The oldest jobs of each group
        oldest AS MATERIALIZED (
            SELECT d.* FROM heads CROSS JOIN per_line CROSS JOIN LATERAL ${oldestOf('= heads.fair_group')} AS d
             WHERE heads.fair_group IS NOT NULL
            UNION ALL
            SELECT d.* FROM heads CROSS JOIN per_line CROSS JOIN LATERAL ${oldestOf('IS NULL')} AS d
             WHERE heads.fair_group IS NULL
        ),
        full_keys AS MATERIALIZED (
            SELECT DISTINCT k.key, k.max FROM oldest CROSS JOIN LATERAL unnest(limit_keys, limit_maxes) AS k(key, max)
             WHERE k.max <= (SELECT count(*) FROM ${p}concurrency_slots s WHERE s.limit_key = k.key AND ${HELD})
        ),
        -- The groups whose oldest jobs all wait: a younger one may pass, with other keys
        waiting AS MATERIALIZED (
            SELECT fair_group FROM oldest GROUP BY fair_group
            HAVING $6::boolean OR bool_and(rates IS NOT NULL OR EXISTS (
                SELECT 1 FROM unnest(limit_keys, limit_maxes) AS k(key, max)
                 WHERE (k.key, k.max) IN (SELECT key, max FROM full_keys)
            ))
        ),
        -- The lines of these groups: from one set of keys to the next
        lines AS MATERIALIZED (
            SELECT g.grp, line.line
              FROM (SELECT COALESCE(fair_group, chr(127) COLLATE "C") AS grp FROM waiting) AS g
             CROSS JOIN LATERAL (
                 WITH RECURSIVE walk AS (
                     SELECT '-9223372036854775808'::bigint AS line, 0 AS n
                     UNION ALL
                     SELECT next.line, walk.n + 1 FROM walk
                      CROSS JOIN LATERAL (
                          SELECT ${LINE} AS line FROM ${p}jobs j
                           WHERE ${PENDING_LINE} AND j.lane = $1 AND ${LINE_GROUP} = g.grp AND ${LINE} > walk.line
                           ORDER BY ${LINE_GROUP}, ${LINE} LIMIT 1
                      ) AS next
                      WHERE walk.n < ${LINES_PER_GROUP}
                 )
                 SELECT walk.line FROM walk WHERE walk.n > 0
             ) AS line
        ),
        due AS MATERIALIZED (
            SELECT d.*, lines.line FROM lines CROSS JOIN per_line CROSS JOIN LATERAL ${oldestFirst(`
                 SELECT ${columns} FROM ${p}jobs j
                  WHERE ${PENDING_LINE} AND j.lane = $1 AND ${LINE_GROUP} = lines.grp AND ${LINE} = lines.line
                    AND j.run_at <= clock_timestamp()
                  ORDER BY ${LINE_GROUP}, ${LINE}, j.run_at, j.id LIMIT ${JOBS_PER_LINE}
             `, 'per_line.jobs')} AS d
            UNION ALL
            SELECT oldest.*, NULL::bigint FROM oldest
             WHERE NOT EXISTS (SELECT 1 FROM waiting WHERE waiting.fair_group IS NOT DISTINCT FROM oldest.fair_group)
        ),
        held AS (
            SELECT s.limit_key, json_agg(s.slot) AS slots
              FROM (SELECT unnest(limit_keys) AS key FROM due UNION SELECT unnest(${arrayParam(5, 'text')})) AS k
              JOIN ${p}concurrency_slots s ON s.limit_key = k.key AND ${HELD}
             GROUP BY s.limit_key
        )
        SELECT (SELECT json_agg(fair_group) FROM heads)::text AS groups,
               (SELECT jobs FROM per_line)::integer AS per_line,
               (
                   SELECT json_agg(NULLIF(grp, chr(127))) FROM (
                       SELECT grp FROM lines GROUP BY grp HAVING count(*) >= ${LINES_PER_GROUP}
                   ) AS many
               )::text AS cut_groups,
               (
                   SELECT count(*) FROM (
                       SELECT 1 FROM ${p}jobs j WHERE j.status = 'blocked' ORDER BY j.blocked_on LIMIT 1
                   ) AS one
               )::integer AS blocked,
               (
                   SELECT json_agg(json_build_object(
                              'id', id, 'group', fair_group, 'line', line::text, 'keys', limit_keys,
                              'maxes', limit_maxes, 'rates', rates
                          ) ORDER BY run_at, id)
                     FROM due
               )::text AS jobs,
               (SELECT json_object_agg(limit_key, slots) FROM held)::text AS held,
               (
                   SELECT json_agg(json_build_object(
                              'key', l.limit_key, 'lane', l.lane, 'since', EXTRACT(EPOCH FROM l.waits_since),
                              'seenMs', EXTRACT(EPOCH FROM clock_timestamp() - l.seen_at) * 1000
                          ))
                     FROM ${p}limit_lanes l WHERE l.limit_key = ANY(${arrayParam(5, 'text')})
               )::text AS lanes,
               (
                   SELECT json_object_agg(r.limit_key, ${debtUs('r.tat')}) FROM ${p}rate_limits r
                    WHERE r.limit_key = ANY(${arrayParam(5, 'text')})
               )::text AS debts,
               -- A stable time: the index finds the first future job without a walk over the due ones
               (
                   SELECT (EXTRACT(EPOCH FROM j.run_at - clock_timestamp()) * 1000)::bigint FROM ${p}jobs j
                    WHERE j.status = 'pending' AND j.lane = $1 AND j.run_at > statement_timestamp()
                    ORDER BY j.run_at LIMIT 1
               ) AS next_delay_ms
    `, [lane, after ?? '', most, want, keys, deep]);
    /** @type {{ id: string, group: string | null, line: string | null, keys: string[] | null, maxes: number[] | null,
     *     rates: import('../rate_keys.js').GlobalRateLimit[] | null }[]} */
    const jobs = JSON.parse(String(row?.jobs ?? '[]'));
    /** @type {(string | null)[]} */
    const groups = JSON.parse(String(row?.groups ?? '[]'));
    /** @type {Record<string, number[]>} */
    const held = JSON.parse(String(row?.held ?? '{}'));

    return {
        jobs: jobs.map(({ id, group, line, keys: jobKeys, maxes, rates }) => ({
            id,
            group,
            line,
            rateLimits: rates ?? [],
            limits: (jobKeys ?? []).map((key, at) => ({ key, max: /** @type {number[]} */ (maxes)[at] })),
        })),
        held: new Map(Object.entries(held).map(([key, slots]) => [key, new Set(slots)])),
        debts: new Map(Object.entries(JSON.parse(String(row?.debts ?? '{}')))),
        cut: groups.filter(group => group !== null).length >= most,
        groups,
        perLine: Number(row?.per_line ?? 1),
        cutGroups: new Set(JSON.parse(String(row?.cut_groups ?? '[]'))),
        blocked: Number(row?.blocked ?? 0) > 0,
        lanes: JSON.parse(String(row?.lanes ?? '[]')),
        nextDelayMs: (row?.next_delay_ms ?? null) === null ? null : Math.max(0, Number(row?.next_delay_ms)),
    };
}

/**
 * Writes how the lane waits for the keys, with their rows held.
 * @param {Executor} executor
 * @param {string} p
 * @param {string} lane
 * @param {readonly import('../limit_turns.js').LaneWait[]} waits
 * @returns {Promise<void>}
 */
export async function writeWaits(executor, p, lane, waits) {
    await executor.run(`
        INSERT INTO ${p}limit_lanes AS l (limit_key, lane, waits_since, seen_at)
        SELECT w.key, $1, CASE WHEN w.wait <> 'none' THEN clock_timestamp() END, clock_timestamp()
          FROM unnest(${arrayParam(2, 'text')}, ${arrayParam(3, 'text')}) AS w(key, wait)
        ON CONFLICT (limit_key, lane) DO UPDATE
           SET waits_since = CASE WHEN EXCLUDED.waits_since IS NULL THEN NULL
                                  WHEN (SELECT w.wait FROM unnest(${arrayParam(2, 'text')}, ${arrayParam(3, 'text')})
                                            AS w(key, wait) WHERE w.key = l.limit_key) = 'keep'
                                  THEN COALESCE(l.waits_since, EXCLUDED.waits_since)
                                  ELSE EXCLUDED.waits_since END,
               seen_at = EXCLUDED.seen_at
    `, [lane, waits.map(({ key }) => key), waits.map(({ wait }) => wait)]);
}

/**
 * Starts the chosen jobs that are still pending and get all their slots, moves the last group of the keys, and reads
 * the payloads: one statement. The order of the locks: the jobs (a locked one is skipped), then the slots by key.
 * @param {Executor} executor
 * @param {string} p
 * @param {{ choice: TurnChoice, lockToken: string, lockedBy: string, leaseMs: number }} params
 * @returns {Promise<import('./store.js').StartableJob[]>}
 */
export async function startTurn(executor, p, { choice, lockToken, lockedBy, leaseMs }) {
    const { chosen, holds, lastGroups } = choice;
    const increments = incrementsOf(chosen);
    const [row] = await executor.query(`
        WITH t AS MATERIALIZED (
            SELECT clock_timestamp() AS now
        ),
        locked AS (
            SELECT id FROM ${p}jobs WHERE id = ANY(${arrayParam(1, 'text')}) AND status = 'pending'
               FOR UPDATE SKIP LOCKED
        ),
        hold AS MATERIALIZED (
            SELECT h.* FROM unnest(${arrayParam(2, 'text')}, ${arrayParam(3, 'integer')}, ${arrayParam(4, 'text')})
                   WITH ORDINALITY AS h(limit_key, slot, job_id, position)
             WHERE h.job_id IN (SELECT id FROM locked)
        ),
        taken AS (
            INSERT INTO ${p}concurrency_slots AS s (limit_key, slot, job_id, lock_token, held_until, created_at)
            SELECT hold.limit_key, hold.slot, hold.job_id, $5, NULL, t.now FROM hold CROSS JOIN t ORDER BY hold.position
            ON CONFLICT (limit_key, slot) DO UPDATE
               SET job_id = EXCLUDED.job_id, lock_token = EXCLUDED.lock_token, held_until = NULL,
                   created_at = EXCLUDED.created_at
             WHERE s.held_until < clock_timestamp()
            RETURNING s.limit_key, s.slot, s.job_id
        ),
        lost AS (
            SELECT DISTINCT hold.job_id FROM hold
             WHERE (hold.limit_key, hold.slot) NOT IN (SELECT limit_key, slot FROM taken)
        ),
        claimed AS (
            UPDATE ${p}jobs AS j
               SET status = 'running', lock_token = $5, locked_by = $6,
                   locked_until = t.now + $7 * interval '1 millisecond', started_at = t.now,
                   timed_out_at = NULL, updated_at = t.now
              FROM t
             WHERE j.id = ANY(ARRAY(SELECT id FROM locked WHERE id NOT IN (SELECT job_id FROM lost)))
            RETURNING j.id, j.lane, j.run_at, j.started_at, j.attempts, j.max_attempts, j.stalls, j.max_stalls,
                      ${epochMs('j.created_at')} AS created_at_ms,
                      (EXTRACT(EPOCH FROM clock_timestamp() - j.run_at) * 1000)::bigint AS waited_ms, j.reply_lane, j.fair_group
        ),
        turn AS (
            UPDATE ${p}limit_turns r SET last_group = u.last_group
              FROM unnest(${arrayParam(8, 'text')}, ${arrayParam(9, 'text')}) AS u(limit_key, last_group)
             WHERE r.limit_key = u.limit_key
        ),
        tat AS (
            UPDATE ${p}rate_limits r SET tat = GREATEST(r.tat, clock_timestamp()) + u.inc * interval '1 microsecond'
              FROM unnest(${arrayParam(10, 'text')}, ${arrayParam(11, 'bigint')}) AS u(limit_key, inc)
             WHERE r.limit_key = u.limit_key
        )
        SELECT ${claimedJobsJson(p)} AS jobs, (SELECT count(*) FROM lost)::integer AS lost
    `, [
        chosen.map(job => job.id),
        holds.map(hold => hold.key),
        holds.map(hold => hold.slot),
        holds.map(hold => hold.id),
        lockToken,
        lockedBy,
        leaseMs,
        [...lastGroups.keys()],
        [...lastGroups.values()],
        // Of the chosen jobs: one that another process took in between costs its quota too
        [...increments.keys()],
        [...increments.values()],
    ]);
    const jobs = parseClaimedJobs(row?.jobs, lockToken);
    const chosenById = new Map(chosen.map(job => [job.id, job]));

    for (const job of jobs) {
        job.limits = chosenById.get(job.id)?.limits ?? [];
        job.rateLimits = chosenById.get(job.id)?.rateLimits ?? [];
    }

    if (Number(row?.lost ?? 0)) {
        // Another claim, without the row of the key, took a slot first: the job started nothing, its other slots go
        await executor.run(`
            DELETE FROM ${p}concurrency_slots s WHERE s.lock_token = $1 AND s.job_id = ANY(${arrayParam(2, 'text')})
        `, [lockToken, chosen.map(job => job.id).filter(id => !jobs.some(job => job.id === id))]);
    }

    return jobs;
}

/**
 * Blocks the due jobs of groups on a full key, as a claim of a lane with limits only does: they leave the lines, until
 * the end of a job of the key unblocks them. For a crowd of groups at their own limit, and a group with too many lines.
 * @param {Executor} executor
 * @param {string} p
 * @param {string} lane
 * @param {readonly { group: string | null, key: string }[]} full
 * @returns {Promise<number>} The blocked jobs.
 */
export async function blockGroups(executor, p, lane, full) {
    return executor.run(`
        WITH picked AS (
            SELECT DISTINCT ON (due.id) due.id, f.key
              FROM unnest(${arrayParam(2, 'text')}, ${arrayParam(3, 'text')}) AS f(grp, key)
             CROSS JOIN LATERAL (
                 SELECT j.id FROM ${p}jobs j
                  WHERE ${PENDING_LINE} AND j.lane = $1
                    AND ${LINE_GROUP} = COALESCE(f.grp, chr(127)) COLLATE "C" AND j.run_at <= clock_timestamp()
                    AND (f.key = ANY(j.limit_keys) OR j.rate_limits @> jsonb_build_array(jsonb_build_object('key', f.key)))
                  LIMIT ${Math.ceil(BLOCK_BATCH / Math.max(full.length, 1))}
                    FOR UPDATE SKIP LOCKED
             ) AS due
        )
        UPDATE ${p}jobs j SET status = 'blocked', blocked_on = picked.key, updated_at = clock_timestamp()
          FROM picked WHERE j.id = picked.id
    `, [lane, full.map(each => each.group), full.map(each => each.key)]);
}

/**
 * The next keys with blocked jobs, and those of them with room: their unblock was missed (a process that stopped), or
 * their slots ended by time.
 * @param {Executor} executor
 * @param {string} p
 * @param {string} after
 * @returns {Promise<{ room: string[], last: string | null }>} `last`: null after the last key.
 */
export async function lookAtBlocked(executor, p, after) {
    const [row] = await executor.query(`
        WITH RECURSIVE keys AS (
            (SELECT blocked_on FROM ${p}jobs WHERE status = 'blocked' AND blocked_on > $1 ORDER BY blocked_on LIMIT 1)
            UNION ALL
            SELECT (
                SELECT j.blocked_on FROM ${p}jobs j
                 WHERE j.status = 'blocked' AND j.blocked_on > keys.blocked_on ORDER BY j.blocked_on LIMIT 1
            ) FROM keys WHERE keys.blocked_on IS NOT NULL
        ),
        look AS MATERIALIZED (
            SELECT blocked_on AS key FROM keys WHERE blocked_on IS NOT NULL LIMIT ${LOOK_KEYS}
        ),
        ended AS MATERIALIZED (
            SELECT DISTINCT limit_key AS key FROM ${p}concurrency_slots
             WHERE held_until < statement_timestamp() LIMIT ${LOOK_KEYS}
        )
        SELECT (
                   SELECT json_agg(k.key) FROM (SELECT key FROM look UNION SELECT key FROM ended) AS k
                    CROSS JOIN LATERAL (
                        SELECT j.limit_maxes[array_position(j.limit_keys, k.key)] AS max FROM ${p}jobs j
                         WHERE j.status = 'blocked' AND j.blocked_on = k.key ORDER BY j.run_at, j.id LIMIT 1
                    ) AS head
                    WHERE head.max IS NULL OR head.max > (
                        SELECT count(*) FROM ${p}concurrency_slots s WHERE s.limit_key = k.key AND ${HELD}
                    )
               )::text AS room,
               (SELECT CASE WHEN count(*) = ${LOOK_KEYS} THEN max(key) END FROM look) AS last
    `, [after]);

    return { room: JSON.parse(String(row?.room ?? '[]')), last: (row?.last ?? null) === null ? null : String(row?.last) };
}
