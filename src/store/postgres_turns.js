// A turn of a lane with fair groups and global concurrency limits, on PostgreSQL. The rows of the keys that several
// groups share (`<p>limit_turns`) are the place of decision: a claim holds them from its read of the slots until its
// commit, so one claim at a time gives the slots of such a key to the next groups. The jobs stay pending meanwhile.
import {
    HELD, arrayParam, claimedJobsJson, debtUs, dueGroupsOf, epochMs, lockRateKeysSql, oldestFirst, parseClaimedJobs,
    unlessStalledOut,
} from './postgres_worker.js';
import { incrementsOf } from '../gcra.js';
import { isRateKey } from '../rate_keys.js';
import { notPaused } from './pauses.js';

/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {import('../limit_turns.js').TurnView} TurnView */
/** @typedef {import('../limit_turns.js').TurnChoice} TurnChoice */

/** The most jobs that a turn reads of one group */
const JOBS_PER_GROUP = 100;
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
 * @param {{ lane: string, after: string | null, most: number, want: number, keys: readonly string[] }} params `most`:
 *     the groups to read; `want`: the jobs to find; `keys`: read their slots too.
 * @returns {Promise<TurnView>}
 */
export async function readTurn(executor, p, { lane, after, most, want, keys }) {
    const jobsOf = (/** @type {string} */ group) => oldestFirst(`
                 SELECT j.id, j.fair_group, j.run_at, ${unlessStalledOut('j.limit_keys')} AS limit_keys,
                        ${unlessStalledOut('j.limit_maxes')} AS limit_maxes, ${unlessStalledOut('j.rate_limits')} AS rates
                   FROM ${p}jobs j
                  WHERE j.status = 'pending' AND j.lane = $1 AND j.fair_group ${group}
                    AND j.run_at <= clock_timestamp()
                  ORDER BY j.fair_group, j.run_at, j.id LIMIT ${JOBS_PER_GROUP}
             `, 'per_group.jobs');
    const [row] = await executor.query(`
        WITH lane AS (
            SELECT $1::text AS name, $2::text AS after, $3::bigint AS most WHERE ${notPaused(p, '$1')}
        ),
        heads AS MATERIALIZED (
            SELECT head.fair_group FROM lane CROSS JOIN LATERAL (${dueGroupsOf(p)}) AS head
        ),
        per_group AS MATERIALIZED (
            SELECT CASE WHEN count(*) >= $4::bigint THEN 1 ELSE $4::bigint / GREATEST(count(*), 1) + 1 END AS jobs
              FROM heads
        ),
        due AS MATERIALIZED (
            SELECT d.* FROM heads CROSS JOIN per_group CROSS JOIN LATERAL ${jobsOf('= heads.fair_group')} AS d
             WHERE heads.fair_group IS NOT NULL
            UNION ALL
            SELECT d.* FROM heads CROSS JOIN per_group CROSS JOIN LATERAL ${jobsOf('IS NULL')} AS d
             WHERE heads.fair_group IS NULL
        ),
        held AS (
            SELECT s.limit_key, json_agg(s.slot) AS slots
              FROM (SELECT unnest(limit_keys) AS key FROM due UNION SELECT unnest(${arrayParam(5, 'text')})) AS k
              JOIN ${p}concurrency_slots s ON s.limit_key = k.key AND ${HELD}
             GROUP BY s.limit_key
        )
        SELECT (SELECT json_agg(fair_group) FROM heads)::text AS groups,
               (
                   SELECT json_agg(json_build_object('id', id, 'group', fair_group, 'keys', limit_keys, 'maxes', limit_maxes, 'rates', rates)
                                    ORDER BY run_at, id)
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
    `, [lane, after ?? '', most, want, keys]);
    /** @type {{ id: string, group: string | null, keys: string[] | null, maxes: number[] | null,
     *     rates: import('../rate_keys.js').GlobalRateLimit[] | null }[]} */
    const jobs = JSON.parse(String(row?.jobs ?? '[]'));
    /** @type {(string | null)[]} */
    const groups = JSON.parse(String(row?.groups ?? '[]'));
    /** @type {Record<string, number[]>} */
    const held = JSON.parse(String(row?.held ?? '{}'));

    return {
        jobs: jobs.map(({ id, group, keys: jobKeys, maxes, rates }) => ({
            id,
            group,
            rateLimits: rates ?? [],
            limits: (jobKeys ?? []).map((key, at) => ({ key, max: /** @type {number[]} */ (maxes)[at] })),
        })),
        held: new Map(Object.entries(held).map(([key, slots]) => [key, new Set(slots)])),
        debts: new Map(Object.entries(JSON.parse(String(row?.debts ?? '{}')))),
        cut: groups.filter(group => group !== null).length >= most,
        groups,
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
 * Blocks the due jobs of groups whose own key is full, as a claim of a lane with limits only does: they leave the walk
 * over the groups, until the end of a job of the key unblocks them. For a crowd of such groups only.
 * @param {Executor} executor
 * @param {string} p
 * @param {string} lane
 * @param {readonly { group: string, key: string }[]} full
 * @returns {Promise<number>} The blocked jobs.
 */
export async function blockGroups(executor, p, lane, full) {
    return executor.run(`
        WITH picked AS (
            SELECT due.id, f.key FROM unnest(${arrayParam(2, 'text')}, ${arrayParam(3, 'text')}) AS f(grp, key)
             CROSS JOIN LATERAL (
                 SELECT j.id FROM ${p}jobs j
                  WHERE j.status = 'pending' AND j.lane = $1 AND j.fair_group = f.grp AND j.run_at <= clock_timestamp()
                    AND f.key = ANY(j.limit_keys)
                  ORDER BY j.fair_group, j.run_at, j.id LIMIT ${Math.ceil(BLOCK_BATCH / Math.max(full.length, 1))}
                    FOR UPDATE SKIP LOCKED
             ) AS due
        )
        UPDATE ${p}jobs j SET status = 'blocked', blocked_on = picked.key, updated_at = clock_timestamp()
          FROM picked WHERE j.id = picked.id
    `, [lane, full.map(each => each.group), full.map(each => each.key)]);
}
