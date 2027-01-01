// The statements of a turn on PostgreSQL (turns.js). The places (limit_turns.js) by the columns of the job: ready is
// pending without `blocked_on`; at home is pending with `blocked_on` = the key, from its enqueue; in a line is blocked.
// Each place is read by group, after the last group that started.
// The rows of the keys (`<p>limit_turns`, `<p>rate_limits`) are held from the read of the slots until the commit.
import { incrementUs } from '../gcra.js';
import { isRateKey } from '../rate_keys.js';
import { LINE_GROUP } from '../schema/postgres.js';
import { notPaused } from './pauses.js';
import {
    HELD, arrayParam, claimedJobsJson, debtUs, epochMs, lockRateKeysSql, oldestFirst, parseClaimedJobs, rateLimitsOf,
    unlessStalledOut,
} from './postgres_worker.js';

/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {import('../limit_turns.js').TurnView} TurnView */
/** @typedef {import('../limit_turns.js').TurnChoice} TurnChoice */
/** @typedef {import('../limit_turns.js').PlaceRequest} PlaceRequest */

/** The most jobs that a turn reads of one group */
const JOBS_PER_GROUP = 100;
/** The entries that a step over the groups reads, once many of them have delayed jobs only */
const SPARSE_STEP = 32;
/** The groups that a turn reads over those that it wants: of the ready jobs, and of a key */
const EXTRA_READY = 16;
const EXTRA_OF_KEY = 8;
/** The groups that it reads of a place after a turn that only moved jobs: a crowd leaves in few turns */
const WIDE = 256;
/** And of each lane, when several share a key */
const EXTRA_BESIDE = 4;
/** The lanes of a key that a turn finds */
const MAX_LANES = 256;
/** The homes of a lane that a turn checks */
const MAX_HOMES = 64;
/** The keys with lines that one look checks */
const LOOK_KEYS = 2000;
/** The rows of the keys: how long a turn waits for them, and how long a silent process holds them at most */
const ROW_WAIT_MS = 1000;
const ROW_HOLD_MS = 2000;
/** Sorts after every group: the jobs without one */
const LAST_GROUP = 'chr(127) COLLATE "C"';

/**
 * The jobs of a place. The odd status: no other index fits, so the planner has no wrong choice.
 * @param {'pending' | 'blocked'} status Pending: ready and the homes. Blocked: the lines.
 * @param {string} lane SQL
 * @param {string} key SQL. '' for ready.
 * @returns {string} A condition on `j`.
 */
const inPlace = (status, lane, key) => (status === 'pending'
    ? `(j.status || '') = 'pending' AND j.lane = ${lane} AND COALESCE(j.blocked_on, '') = ${key}`
    : `(j.status || '') = 'blocked' AND j.blocked_on = ${key} AND j.lane = ${lane}`);

/**
 * Holds the rows of the keys, in their order. A statement of its own: the read after it has a new snapshot. Its limits
 * of time are for this transaction only: a process that stops in it loses the rows.
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {readonly string[]} keys Sorted.
 * @param {readonly string[]} create Of them: those that need a row. The others are held if they have one.
 * @returns {Promise<Map<string, import('../limit_turns.js').KeyRow> | null>} The row of each held key. Null: a row is
 *     missing. `createTurns` adds it once this transaction has ended: two processes that create rows while they hold
 *     others would wait for each other.
 */
export async function lockTurns(executor, p, keys, create) {
    const rows = await executor.query(`
        WITH s AS MATERIALIZED (
            SELECT set_config('lock_timeout', '${ROW_WAIT_MS}', true), set_config('jit', 'off', true),
                   set_config('idle_in_transaction_session_timeout', '${ROW_HOLD_MS}', true)
        )
        SELECT r.limit_key, r.last_group, (EXTRACT(EPOCH FROM clock_timestamp() - r.used_at) * 1000)::bigint AS used_ms,
               r.kept_for, (EXTRACT(EPOCH FROM r.kept_until - r.kept_from) * 1000)::bigint AS kept_ms,
               (EXTRACT(EPOCH FROM r.kept_until - clock_timestamp()) * 1000)::bigint AS kept_left_ms,
               (EXTRACT(EPOCH FROM clock_timestamp() - r.kept_seen_at) * 1000)::bigint AS kept_seen_ms
          FROM s CROSS JOIN ${p}limit_turns r
         WHERE r.limit_key = ANY(${arrayParam(1, 'text')}) ORDER BY r.limit_key FOR UPDATE OF r
    `, [keys]);
    const found = new Set(rows.map(row => String(row.limit_key)));

    if (create.some(key => !found.has(key))) {
        return null;
    }

    const rateKeys = keys.filter(isRateKey);

    if (rateKeys.length) {
        // The rows that the claims of other lanes hold too
        await executor.run(lockRateKeysSql(p, `unnest(${arrayParam(1, 'text')}) WITH ORDINALITY AS k(limit_key, position)
            ORDER BY k.position`), [rateKeys]);
    }

    return new Map(rows.map(row => [
        String(row.limit_key),
        {
            lastGroup: (row.last_group ?? null) === null ? null : String(row.last_group),
            usedMs: Number(row.used_ms),
            keep: (row.kept_ms ?? null) === null
                ? null
                : {
                        id: (row.kept_for ?? null) === null ? null : String(row.kept_for),
                        ms: Number(row.kept_ms),
                        leftMs: Number(row.kept_left_ms),
                        seenMs: Number(row.kept_seen_ms),
                    },
        },
    ]));
}

/**
 * Creates the missing rows of the keys. On its own, with no row held.
 * @param {Executor} executor
 * @param {string} p
 * @param {readonly string[]} keys
 * @returns {Promise<void>}
 */
export async function createTurns(executor, p, keys) {
    await executor.run(`
        INSERT INTO ${p}limit_turns (limit_key, used_at)
        SELECT k.key, clock_timestamp() FROM unnest(${arrayParam(1, 'text')}) AS k(key) ORDER BY k.key COLLATE "C"
        ON CONFLICT (limit_key) DO NOTHING
    `, [keys]);
}

/**
 * The next due groups of a place, one index lookup each, and their oldest due jobs.
 * @param {string} p
 * @param {'pending' | 'blocked'} status
 * @param {string | null} passed The SQL of the jobs to pass over.
 * @returns {string} The query of a LATERAL after a FROM item `open` (`lane`, `key`, `after`, `need`).
 */
function placeJobs(p, status, passed) {
    const place = inPlace(status, 'open.lane', 'open.key');
    const notPassed = passed ? ` AND j.id <> ALL(${passed})` : '';
    const walk = (/** @type {string} */ name, /** @type {string} */ after, /** @type {string} */ to) => `${name} AS (
                 SELECT ${after} COLLATE "C" AS grp, NULL::timestamptz AS run_at, true AS is_last, 0 AS step
                 UNION ALL
                 SELECT read.grp, read.run_at, read.is_last, ${name}.step + 1 FROM ${name}
                  CROSS JOIN LATERAL (
                      SELECT head.grp, head.run_at, lead(head.grp) OVER (ORDER BY head.grp) IS NULL AS is_last FROM (
                          SELECT DISTINCT ON (entry.grp) entry.grp, entry.run_at FROM ${oldestFirst(`
                              SELECT (${LINE_GROUP})::text COLLATE "C" AS grp, j.run_at FROM ${p}jobs j
                               WHERE ${place} AND ${LINE_GROUP} > ${name}.grp AND ${LINE_GROUP} <= ${to}${notPassed}
                               ORDER BY ${LINE_GROUP}, j.run_at, j.id LIMIT ${SPARSE_STEP}
                          `, `CASE WHEN ${name}.step < open.need THEN 1 ELSE ${SPARSE_STEP} END`)} AS entry
                           ORDER BY entry.grp, entry.run_at
                      ) AS head
                  ) AS read
                  WHERE ${name}.is_last
             )`;

    return `
             WITH RECURSIVE ${walk('later', 'open.after', LAST_GROUP)},
             ${walk('sooner', '\'\'', 'open.after')},
             grps AS MATERIALIZED (
                 SELECT grp FROM (
                     SELECT grp, run_at FROM later UNION ALL SELECT grp, run_at FROM sooner
                 ) AS w WHERE run_at <= clock_timestamp() LIMIT open.need
             ),
             size AS MATERIALIZED (
                 SELECT count(*) AS groups,
                        -- One job of each, if there are groups enough: the row of the key is held meanwhile
                        CASE WHEN count(*) >= open.need THEN 1
                             ELSE LEAST(open.need / GREATEST(count(*), 1) + 1, ${JOBS_PER_GROUP}) END AS depth
                   FROM grps
             )
             SELECT size.groups, size.depth, d.* FROM size CROSS JOIN grps CROSS JOIN LATERAL ${oldestFirst(`
                 SELECT j.id, ${LINE_GROUP} AS grp, j.run_at, ${unlessStalledOut('j.limit_keys')} AS limit_keys,
                        ${unlessStalledOut('j.limit_maxes')} AS limit_maxes, ${unlessStalledOut('j.rate_limits')} AS rates
                   FROM ${p}jobs j
                  WHERE ${place} AND ${LINE_GROUP} = grps.grp AND j.run_at <= clock_timestamp()${notPassed}
                  ORDER BY ${LINE_GROUP}, j.run_at, j.id LIMIT ${JOBS_PER_GROUP}
             `, 'size.depth')} AS d`;
}

/**
 * @param {string} p
 * @param {'pending' | 'blocked'} status
 * @returns {string} An older job of the group of `due` in the place of the key `k.key`. Not for an EXISTS: PostgreSQL
 *     may hash that, and then reads the places of all keys.
 */
const olderIn = (p, status) => `
    SELECT 1 FROM ${p}jobs j WHERE ${inPlace(status, 'place.lane', 'k.key')} AND ${LINE_GROUP} = due.grp
       AND (j.run_at, j.id) < (due.run_at, due.id) LIMIT 1`;

/**
 * @param {string} p
 * @param {string} key SQL
 * @returns {string} A query: the lanes (`lane`) with a line of the key, a step each.
 */
const lanesOf = (p, key) => `
                 WITH RECURSIVE walk AS (
                     SELECT '' COLLATE "C" AS lane, 0 AS n
                     UNION ALL
                     SELECT next.lane, walk.n + 1 FROM walk CROSS JOIN LATERAL (
                         SELECT j.lane::text COLLATE "C" AS lane FROM ${p}jobs j
                          WHERE (j.status || '') = 'blocked' AND j.blocked_on = ${key} AND j.lane > walk.lane
                          ORDER BY j.blocked_on, j.lane LIMIT 1
                     ) AS next WHERE walk.n < ${MAX_LANES}
                 )
                 SELECT walk.lane FROM walk WHERE walk.n > 0`;

/**
 * The room of a key by its first job in a place: null without a job, `max` − held of a slot key, 1 or 0 of a rate key.
 * @param {string} p
 * @param {'pending' | 'blocked'} status
 * @param {string} from The FROM item with `lane` and `key`.
 * @param {string | null} [maxes] The SQL of the greatest maxes that the process saw, by key: after a deploy raised one,
 *     the first job may be from before.
 * @returns {string} A FROM item with `room` and `wait_us` (of a rate key).
 */
const roomOf = (p, status, from, maxes = null) => `LATERAL (
            SELECT COALESCE(
                       ${maxes ? `GREATEST(head.max, (${maxes} ->> ${from}.key)::integer)` : 'head.max'} - (SELECT count(*) FROM ${p}concurrency_slots s WHERE s.limit_key = ${from}.key AND ${HELD}),
                       CASE WHEN head.wait_us > 0 THEN 0 ELSE 1000 END
                   ) AS room, head.wait_us
              FROM (
                  SELECT first.limit_maxes[array_position(first.limit_keys, ${from}.key)] AS max, (
                             SELECT COALESCE((SELECT ${debtUs('r.tat')} FROM ${p}rate_limits r WHERE r.limit_key = e.key), 0)
                                    + e.inc - e.allow
                               FROM ${rateLimitsOf('first.rate_limits')} WHERE e.key = ${from}.key LIMIT 1
                         ) AS wait_us
                    FROM (
                        SELECT j.limit_keys, j.limit_maxes, j.rate_limits FROM ${p}jobs j
                         WHERE ${inPlace(status, `${from}.lane`, `${from}.key`)} LIMIT 1
                    ) AS first
              ) AS head
        )`;

/**
 * @param {unknown} text
 * @param {any} none
 * @returns {any} The value of a JSON text; null: none.
 */
const json = (text, none) => JSON.parse(String(text ?? 'null')) ?? none;

/**
 * @param {string} p
 * @returns {string} The fields of a job of `due`, which waits in `place`, for a JSON object (`turnJob`).
 */
const jobFields = p => `'id', id, 'group', grp, 'at', ${epochMs('run_at')},
                              'keys', limit_keys, 'maxes', limit_maxes, 'rates', rates, 'behind', (
                                  -- The keys for which an older job of the group waits elsewhere
                                  SELECT json_agg(k.key) FROM (
                                      SELECT unnest(due.limit_keys)
                                      UNION SELECT e.key FROM jsonb_to_recordset(due.rates) AS e(key text)
                                  ) AS k(key)
                                   WHERE place.key NOT IN ('', k.key) AND (
                                       (${olderIn(p, 'blocked')}) IS NOT NULL OR (
                                           -- Only a key without a value is a home
                                           strpos(k.key, ':') = 0 AND (${olderIn(p, 'pending')}) IS NOT NULL
                                       ))
                              )`;

/**
 * @param {any} job
 * @param {string} lane
 * @returns {import('../limit_turns.js').TurnJob}
 */
const turnJob = (job, lane) => ({
    id: job.id,
    lane,
    group: job.group,
    behind: job.behind ?? [],
    runAtMs: Number(job.at),
    limits: (job.keys ?? []).map((/** @type {string} */ key, /** @type {number} */ n) => ({ key, max: job.maxes[n] })),
    rateLimits: job.rates ?? [],
});

/**
 * Reads the places with room: their next groups and the oldest jobs of each, with the held slots of all their keys. And
 * the homes with room that it was not asked for. No lock: the start of the jobs checks them again.
 * @param {Executor} executor
 * @param {string} p
 * @param {{ lanes: readonly string[], places: readonly PlaceRequest[], held: readonly string[], want: number,
 *     wide: boolean, passed?: readonly string[], owners?: readonly string[], homesAfter?: string,
 *     maxes?: Record<string, number> }} params
 *     `held`: the keys whose rows are held. `wide`: many groups, the last turn only moved jobs. `passed`: jobs to pass
 *     over. `owners`: the jobs for which the held keys keep a slot. `homesAfter`: where the walk over the homes begins.
 *     `maxes`: the greatest max seen of each key.
 * @returns {Promise<TurnView>}
 */
export async function readTurn(executor, p, {
    lanes, places, held, want, wide, passed = [], owners = [], homesAfter = '', maxes = {},
}) {
    // Both seldom: another plan then
    const more = [passed, owners].filter(ids => ids.length);
    const skip = passed.length ? arrayParam(11, 'text') : null;
    const owned = owners.length ? arrayParam(10 + more.length, 'text') : null;
    const maxesSql = '(SELECT $10::jsonb)';
    const [row] = await executor.query(`
        WITH lane AS MATERIALIZED (
            SELECT l.name FROM unnest(${arrayParam(1, 'text')}) AS l(name) WHERE ${notPaused(p, 'l.name')}
        ),
        -- The homes of the lanes: a step each
        homes AS MATERIALIZED (
            SELECT lane.name AS lane, h.key FROM lane CROSS JOIN LATERAL (
                WITH RECURSIVE walk AS (
                    SELECT $9::text COLLATE "C" AS key, 0 AS n
                    UNION ALL
                    SELECT next.key, walk.n + 1 FROM walk CROSS JOIN LATERAL (
                        SELECT COALESCE(j.blocked_on, '')::text COLLATE "C" AS key FROM ${p}jobs j
                         WHERE (j.status || '') = 'pending' AND j.lane = lane.name AND COALESCE(j.blocked_on, '') > walk.key
                         ORDER BY j.lane, COALESCE(j.blocked_on, '') LIMIT 1
                    ) AS next WHERE walk.n < ${MAX_HOMES}
                )
                SELECT walk.key FROM walk WHERE walk.n > 0
            ) AS h
        ),
        -- The lanes with a line of an asked key: a step each
        key_lanes AS MATERIALIZED (
            SELECT k.key, o.lane FROM unnest(${arrayParam(7, 'text')}) AS k(key) CROSS JOIN LATERAL (${lanesOf(p, 'k.key')}) AS o
        ),
        -- Only the places that there are: a key is asked for each lane
        place AS MATERIALIZED (
            SELECT r.*, count(*) OVER (PARTITION BY r.key) AS beside
              FROM unnest(
                       ${arrayParam(2, 'text')}, ${arrayParam(3, 'text')}, ${arrayParam(4, 'text')}, ${arrayParam(5, 'text')}
                   ) WITH ORDINALITY AS r(status, lane, key, after, n)
             WHERE r.lane IN (SELECT name FROM lane) AND CASE
                       WHEN r.key = '' THEN true
                       WHEN r.status = 'blocked' THEN (r.key, r.lane) IN (SELECT key, lane FROM key_lanes)
                       -- A walk that began later, or stopped, does not know all homes
                       ELSE $9 <> '' OR (r.key, r.lane) IN (SELECT key, lane FROM homes)
                         OR r.lane IN (SELECT lane FROM homes GROUP BY lane HAVING count(*) >= ${MAX_HOMES})
                   END
        ),
        rooms AS MATERIALIZED (
            SELECT place.*, $6::bigint AS room, NULL::bigint AS wait_us FROM place WHERE key = ''
            UNION ALL
            SELECT place.*, r.room, r.wait_us FROM place CROSS JOIN ${roomOf(p, 'pending', 'place', maxesSql)} AS r
             WHERE key <> '' AND status = 'pending'
            UNION ALL
            SELECT place.*, r.room, r.wait_us FROM place CROSS JOIN ${roomOf(p, 'blocked', 'place', maxesSql)} AS r
             WHERE status = 'blocked'
        ),
        open AS MATERIALIZED (
            -- Lanes with the same key share the groups that the turn wants: a few more of each, as one may have less
            SELECT *, ceil((LEAST(room, $6::bigint) + CASE WHEN key = '' THEN ${EXTRA_READY} ELSE ${EXTRA_OF_KEY} END
                      + CASE WHEN $8::boolean THEN ${WIDE} ELSE 0 END) / beside::numeric)::bigint
                      + CASE WHEN beside > 1 THEN ${EXTRA_BESIDE} ELSE 0 END AS need
              FROM rooms WHERE room > 0
        ),
        due AS MATERIALIZED (
            SELECT open.n, d.* FROM open CROSS JOIN LATERAL (${placeJobs(p, 'pending', skip)}) AS d WHERE open.status = 'pending'
            UNION ALL
            SELECT open.n, d.* FROM open CROSS JOIN LATERAL (${placeJobs(p, 'blocked', skip)}) AS d WHERE open.status = 'blocked'
        ),
        ${owned
            ? `owner AS MATERIALIZED (
            SELECT j.id, j.lane, COALESCE(j.blocked_on, '')::text COLLATE "C" AS key, j.status, ${LINE_GROUP} AS grp, j.run_at,
                   ${unlessStalledOut('j.limit_keys')} AS limit_keys, ${unlessStalledOut('j.limit_maxes')} AS limit_maxes,
                   ${unlessStalledOut('j.rate_limits')} AS rates
              FROM ${p}jobs j WHERE j.id = ANY(${owned}) AND j.status IN ('pending', 'blocked')
               AND j.run_at <= clock_timestamp() AND ${notPaused(p, 'j.lane')}
        ),`
            : ''}
        keys AS MATERIALIZED (
            SELECT unnest(limit_keys) AS key FROM due UNION SELECT unnest(${arrayParam(7, 'text')})
            ${owned ? 'UNION SELECT unnest(limit_keys) FROM owner' : ''}
        ),
        home_rooms AS MATERIALIZED (
            SELECT homes.key, r.room, r.wait_us FROM homes CROSS JOIN ${roomOf(p, 'pending', 'homes', maxesSql)} AS r
             WHERE homes.key <> ALL(${arrayParam(7, 'text')})
        )
        SELECT (
                   SELECT json_agg(json_build_object('n', n, 'room', room, 'waitUs', wait_us, 'need', need)) FROM (
                       SELECT rooms.n, rooms.room, rooms.wait_us, open.need FROM rooms LEFT JOIN open ON open.n = rooms.n
                   ) AS r
               )::text AS rooms,
               (
                   SELECT json_agg(json_build_object(
                              'n', n, 'groups', groups, 'depth', depth, ${jobFields(p)}
                          ) ORDER BY run_at, id) FROM due JOIN place USING (n)
               )::text AS jobs,
               ${owned
                    ? `(
                   SELECT json_agg(json_build_object('lane', due.lane, 'place', due.key, 'status', due.status, ${jobFields(p)}))
                     FROM owner AS due CROSS JOIN LATERAL (SELECT due.lane, due.key) AS place
               )::text AS owners,`
                    : ''}
               (
                   SELECT json_object_agg(keys.key, h.slots) FROM keys CROSS JOIN LATERAL (
                       SELECT json_agg(s.slot) AS slots FROM ${p}concurrency_slots s WHERE s.limit_key = keys.key AND ${HELD}
                   ) AS h WHERE h.slots IS NOT NULL
               )::text AS held,
               -- The keys of the ready jobs with a line of these lanes: a job that comes later goes behind it
               (
                   SELECT json_agg(k.key) FROM (
                       SELECT u.key FROM (
                           SELECT unnest(due.limit_keys) FROM due JOIN place USING (n) WHERE place.key = '' UNION
                           SELECT e.key FROM due JOIN place USING (n)
                            CROSS JOIN LATERAL jsonb_to_recordset(due.rates) AS e(key text) WHERE place.key = ''
                       -- Cuts nothing: the planner expects a tenth of the rows. Else its cost has the read compiled (JIT)
                       ) AS u(key) LIMIT (SELECT 100000)
                   ) AS k CROSS JOIN LATERAL (
                       SELECT 1 FROM (${lanesOf(p, 'k.key')}) AS o WHERE o.lane IN (SELECT name FROM lane) LIMIT 1
                   ) AS line
               )::text AS lines,
               (SELECT json_agg(DISTINCT key) FROM home_rooms WHERE room > 0)::text AS open_homes,
               (SELECT json_agg(DISTINCT key) FROM home_rooms WHERE room <= 0)::text AS full_homes,
               -- Where the walks over the homes stopped: the next turn goes on there
               (SELECT min(w.last) FROM (
                   SELECT max(key) AS last FROM homes GROUP BY lane HAVING count(*) >= ${MAX_HOMES}
               ) AS w) AS last_home,
               (SELECT min(wait_us) FROM (
                   SELECT wait_us FROM home_rooms UNION ALL SELECT wait_us FROM rooms
               ) AS w WHERE wait_us > 0)::bigint AS wait_us,
               -- The other lanes with a line of an asked key: their processes are told
               (
                   SELECT json_agg(json_build_array(key, lane)) FROM key_lanes WHERE lane NOT IN (SELECT name FROM lane)
               )::text AS others,
               (
                   SELECT json_agg(json_build_object(
                              'key', l.limit_key, 'lane', l.lane, 'since', EXTRACT(EPOCH FROM l.waits_since),
                              'waitedMs', EXTRACT(EPOCH FROM clock_timestamp() - l.waits_since) * 1000,
                              'seenMs', EXTRACT(EPOCH FROM clock_timestamp() - l.seen_at) * 1000
                          )) FROM ${p}limit_lanes l WHERE l.limit_key = ANY(${arrayParam(7, 'text')})
               )::text AS lanes,
               (
                   SELECT json_object_agg(r.limit_key, ${debtUs('r.tat')}) FROM ${p}rate_limits r
                    WHERE r.limit_key = ANY(${arrayParam(7, 'text')}) OR r.limit_key = ANY(ARRAY(
                        SELECT e.key FROM due CROSS JOIN LATERAL jsonb_to_recordset(due.rates) AS e(key text)
                        ${owned ? 'UNION SELECT e.key FROM owner CROSS JOIN LATERAL jsonb_to_recordset(owner.rates) AS e(key text)' : ''}))
               )::text AS debts,
               (
                   SELECT count(*) FROM (
                       SELECT 1 FROM ${p}jobs j WHERE (j.status || '') = 'blocked' ORDER BY j.blocked_on, j.lane LIMIT 1
                   ) AS one
               )::integer AS blocked,
               -- A stable time: the index finds the first future job without a walk over the due ones
               (
                   SELECT min((EXTRACT(EPOCH FROM next.run_at - clock_timestamp()) * 1000)::bigint) FROM lane
                    CROSS JOIN LATERAL (
                        SELECT j.run_at FROM ${p}jobs j
                         WHERE j.status = 'pending' AND j.lane = lane.name AND j.run_at > statement_timestamp()
                         ORDER BY j.run_at LIMIT 1
                    ) AS next
               ) AS next_delay_ms
    `, [
        lanes, places.map(place => place.status), places.map(place => place.lane), places.map(place => place.key),
        places.map(place => place.after ?? ''), want, held, wide, homesAfter,
        JSON.stringify(maxes),
        ...more,
    ]);
    /** @type {Map<number, { room: number, waitUs: number | null, need: number | null }>} */
    const rooms = new Map(json(row?.rooms, []).map((/** @type {any} */ each) => [each.n, each]));
    /** @type {Map<number, any[]>} */
    const jobsOf = new Map();

    for (const job of json(row?.jobs, [])) {
        jobsOf.set(job.n, [...jobsOf.get(job.n) ?? [], job]);
    }

    return {
        places: places.map((place, at) => {
            const room = rooms.get(at + 1);
            const jobs = jobsOf.get(at + 1) ?? [];

            return {
                ...place,
                // Without room, its jobs are not read. With room and none read, it has delayed ones only
                exists: room !== undefined && (jobs.length > 0 || (place.key !== '' && room.room <= 0)),
                room: room?.room ?? 0,
                cut: jobs.length > 0 && jobs[0].groups >= Number(room?.need),
                depth: jobs[0]?.depth ?? 1,
                jobs: jobs.map(job => turnJob(job, place.lane)),
            };
        }),
        owners: json(row?.owners, []).map((/** @type {any} */ job) => (
            Object.assign(turnJob(job, job.lane), { place: job.place }))),
        held: new Map(Object.entries(json(row?.held, {})).map(([key, slots]) => [key, new Set(slots)])),
        debts: new Map(Object.entries(json(row?.debts, {}))),
        lines: new Set(json(row?.lines, [])),
        openHomes: json(row?.open_homes, []),
        fullHomes: json(row?.full_homes, []),
        lastHome: (row?.last_home ?? null) === null ? null : String(row?.last_home),
        waitMs: (row?.wait_us ?? null) === null ? null : Math.ceil(Number(row?.wait_us) / 1000),
        others: json(row?.others, []).map((/** @type {[string, string]} */ [key, lane]) => ({ key, lane })),
        lanes: json(row?.lanes, []),
        blocked: Number(row?.blocked ?? 0) > 0,
        nextDelayMs: (row?.next_delay_ms ?? null) === null ? null : Math.max(0, Number(row?.next_delay_ms)),
    };
}

/**
 * Writes how the lanes of this process wait for the keys, with their rows held.
 * @param {Executor} executor
 * @param {string} p
 * @param {readonly import('../limit_turns.js').LaneWait[]} waits
 * @returns {Promise<void>}
 */
export async function writeWaits(executor, p, waits) {
    await executor.run(`
        INSERT INTO ${p}limit_lanes AS l (limit_key, lane, waits_since, seen_at)
        SELECT w.key, w.lane, clock_timestamp() + w.since_ms * interval '1 millisecond',
               clock_timestamp() + w.seen_ms * interval '1 millisecond'
          FROM unnest(
                   ${arrayParam(1, 'text')}, ${arrayParam(2, 'text')}, ${arrayParam(3, 'integer')}, ${arrayParam(4, 'integer')}
               ) AS w(key, lane, since_ms, seen_ms)
         ORDER BY w.key COLLATE "C", w.lane COLLATE "C"
        ON CONFLICT (limit_key, lane) DO UPDATE
           SET waits_since = CASE WHEN (l.limit_key || chr(10) || l.lane) = ANY($5::text[])
                                  THEN COALESCE(l.waits_since, EXCLUDED.waits_since) ELSE EXCLUDED.waits_since END,
               seen_at = EXCLUDED.seen_at
    `, [
        waits.map(({ key }) => key), waits.map(({ lane }) => lane), waits.map(({ sinceMs }) => sinceMs),
        waits.map(({ seenMs }) => seenMs),
        waits.filter(({ keep }) => keep).map(({ key, lane }) => `${key}\n${lane}`),
    ]);
}

/**
 * A slot of each key stays free for a job that needs several of them, from now on; or still, as this process could
 * start it. With their rows held, after the start of the jobs: that ends the kept slots that they took.
 * @param {Executor} executor
 * @param {string} p
 * @param {Pick<TurnChoice, 'keeps' | 'seenKeeps'>} choice
 * @returns {Promise<void>}
 */
export async function keepSlots(executor, p, { keeps, seenKeeps }) {
    const seen = [...seenKeeps].filter(key => !keeps.has(key));

    await executor.run(`
        UPDATE ${p}limit_turns r
           SET kept_seen_at = t.now, kept_for = COALESCE(u.job_id, r.kept_for),
               kept_from = CASE WHEN u.job_id IS NULL THEN r.kept_from ELSE t.now END,
               kept_until = CASE WHEN u.job_id IS NULL THEN r.kept_until ELSE t.now + u.ms * interval '1 millisecond' END
          FROM unnest(${arrayParam(1, 'text')}, ${arrayParam(2, 'text')}, ${arrayParam(3, 'integer')}) AS u(limit_key, job_id, ms)
               CROSS JOIN (SELECT clock_timestamp() AS now OFFSET 0) AS t
         WHERE r.limit_key = u.limit_key
    `, [
        [...keeps.keys(), ...seen],
        [...[...keeps.values()].map(({ id }) => id), ...seen.map(() => null)],
        [...[...keeps.values()].map(({ ms }) => Math.round(ms)), ...seen.map(() => 0)],
    ]);
}

/**
 * Starts the chosen jobs that nobody took and that get all their slots, straight from their places, moves the last
 * group of the held keys, and reads the payloads: one statement. The order of the locks: the jobs (a locked one is
 * skipped), then the slots by key. A started job names its home again: a retry goes back there.
 * @param {Executor} executor
 * @param {string} p
 * @param {{ choice: TurnChoice, lockToken: string, lockedBy: string, leaseMs: number }} params
 * @returns {Promise<{ jobs: import('./store.js').StartableJob[], lost: string[] }>} `lost`: the jobs that did
 *     not get all their slots. They may hold some (`freePartial`).
 */
export async function startTurn(executor, p, { choice, lockToken, lockedBy, leaseMs }) {
    const { chosen, holds, lastGroups, homes, usedKeeps } = choice;
    const quota = chosen.flatMap(({ id, rateLimits }) => rateLimits.map(limit => (
        { id, key: limit.key, inc: incrementUs(limit) })));
    // A job that was waited for started out of turn
    const pointers = [...new Set([...lastGroups.keys(), ...usedKeeps])];
    const [row] = await executor.query(`
        WITH t AS MATERIALIZED (
            SELECT clock_timestamp() AS now
        ),
        locked AS (
            -- It may have run since its read, failed, and wait for its retry
            SELECT id FROM ${p}jobs WHERE id = ANY(${arrayParam(1, 'text')}) AND status IN ('pending', 'blocked')
               AND run_at <= clock_timestamp() FOR UPDATE SKIP LOCKED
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
               SET status = 'running', lock_token = $5, locked_by = $6, blocked_on = $12::jsonb ->> j.id,
                   locked_until = t.now + $7 * interval '1 millisecond', started_at = t.now,
                   timed_out_at = NULL, updated_at = t.now
              FROM t
             WHERE j.id = ANY(ARRAY(SELECT id FROM locked WHERE id NOT IN (SELECT job_id FROM lost)))
            RETURNING j.id, j.lane, j.run_at, j.started_at, j.attempts, j.max_attempts, j.stalls, j.max_stalls,
                      ${epochMs('j.created_at')} AS created_at_ms,
                      (EXTRACT(EPOCH FROM clock_timestamp() - j.run_at) * 1000)::bigint AS waited_ms, j.reply_lane, j.fair_group
        ),
        turn AS (
            UPDATE ${p}limit_turns r
               SET last_group = COALESCE(u.last_group, r.last_group), used_at = clock_timestamp(),
                   -- The kept slot was taken: its pause begins now
                   kept_for = CASE WHEN r.limit_key = ANY($13::text[]) THEN NULL ELSE r.kept_for END,
                   kept_until = CASE WHEN r.limit_key = ANY($13::text[]) THEN LEAST(r.kept_until, clock_timestamp())
                                     ELSE r.kept_until END
              FROM unnest(${arrayParam(8, 'text')}, ${arrayParam(9, 'text')}) AS u(limit_key, last_group)
             WHERE r.limit_key = u.limit_key
        ),
        tat AS (
            UPDATE ${p}rate_limits r SET tat = GREATEST(r.tat, clock_timestamp()) + u.inc * interval '1 microsecond'
              FROM (
                  SELECT i.limit_key, sum(i.inc) AS inc
                    FROM unnest(${arrayParam(10, 'text')}, ${arrayParam(11, 'bigint')}, ${arrayParam(14, 'text')})
                         AS i(limit_key, inc, job_id)
                   WHERE i.job_id IN (SELECT id FROM claimed) GROUP BY i.limit_key
              ) AS u
             WHERE r.limit_key = u.limit_key
        )
        SELECT ${claimedJobsJson(p)} AS jobs, (SELECT json_agg(job_id) FROM lost)::text AS lost
    `, [
        chosen.map(job => job.id),
        holds.map(hold => hold.key),
        holds.map(hold => hold.slot),
        holds.map(hold => hold.id),
        lockToken,
        lockedBy,
        leaseMs,
        pointers,
        pointers.map(key => lastGroups.get(key) ?? null),
        // Of the jobs that start only
        quota.map(each => each.key),
        quota.map(each => each.inc),
        JSON.stringify(Object.fromEntries(homes)),
        [...usedKeeps],
        quota.map(each => each.id),
    ]);
    const jobs = parseClaimedJobs(row?.jobs, lockToken);
    const chosenById = new Map(chosen.map(job => [job.id, job]));

    for (const job of jobs) {
        job.limits = chosenById.get(job.id)?.limits ?? [];
        job.rateLimits = chosenById.get(job.id)?.rateLimits ?? [];
    }

    // Another claim, without the row of the key, took a slot first: the job started nothing, its other slots go
    return { jobs, lost: json(row?.lost, []) };
}

/**
 * @param {Executor} executor
 * @param {string} p
 * @param {readonly string[]} ids
 * @param {string} lockToken
 * @returns {Promise<void>}
 */
export async function freePartial(executor, p, ids, lockToken) {
    await executor.run(`
        DELETE FROM ${p}concurrency_slots s WHERE s.lock_token = $1 AND s.job_id = ANY(${arrayParam(2, 'text')})
    `, [lockToken, ids]);
}

/**
 * Moves the oldest due jobs of groups to the key that they wait for: to its home (pending), or its line (blocked). The
 * jobs of the group with other keys stay, and are its oldest ones now.
 * @param {Executor} executor
 * @param {string} p
 * @param {TurnChoice['moves']} moves
 * @returns {Promise<number>} The moved jobs.
 */
export async function moveJobs(executor, p, moves) {
    const oldest = (/** @type {'pending' | 'blocked'} */ status) => `
            SELECT m.home, m.key, d.id FROM m CROSS JOIN LATERAL (
                -- Hidden: only the jobs before one without the key
                SELECT w.id, w.has_key AND (NOT m.hidden OR bool_or(NOT w.has_key) OVER (ORDER BY w.run_at DESC, w.id DESC)) AS goes
                  FROM (
                      SELECT j.id, j.run_at, COALESCE(m.key = ANY(j.limit_keys), false)
                             OR COALESCE(j.rate_limits @> jsonb_build_array(jsonb_build_object('key', m.key)), false) AS has_key
                        FROM ${p}jobs j
                       WHERE ${inPlace(status, 'm.lane', 'm.place')} AND ${LINE_GROUP} = m.grp AND j.run_at <= clock_timestamp()
                       ORDER BY ${LINE_GROUP}, j.run_at, j.id LIMIT m.most
                  ) AS w
            ) AS d
             WHERE m.status = '${status}' AND d.goes`;

    return executor.run(`
        WITH m AS MATERIALIZED (
            SELECT * FROM unnest(
                       ${arrayParam(1, 'text')}, ${arrayParam(2, 'text')}, ${arrayParam(3, 'text')}, ${arrayParam(4, 'text')},
                       ${arrayParam(5, 'text')}, (SELECT $6::boolean[])::boolean[], ${arrayParam(7, 'integer')},
                       (SELECT $8::boolean[])::boolean[]
                   ) AS r(status, lane, place, grp, key, home, most, hidden)
        ),
        picked AS MATERIALIZED (
            SELECT DISTINCT ON (id) id, key, home FROM (${oldest('pending')} UNION ALL ${oldest('blocked')}) AS o ORDER BY id, key
        ),
        locked AS MATERIALIZED (
            SELECT j.id FROM ${p}jobs j WHERE j.id = ANY(ARRAY(SELECT id FROM picked)) AND j.status IN ('pending', 'blocked')
               AND j.run_at <= clock_timestamp() FOR UPDATE SKIP LOCKED
        )
        UPDATE ${p}jobs j
           SET status = CASE WHEN picked.home THEN 'pending' ELSE 'blocked' END, blocked_on = picked.key,
               updated_at = clock_timestamp()
          FROM picked WHERE j.id = picked.id AND j.id = ANY(ARRAY(SELECT id FROM locked))
    `, [
        moves.map(move => move.status), moves.map(move => move.lane), moves.map(move => move.place),
        moves.map(move => move.group), moves.map(move => move.key), moves.map(move => move.home),
        moves.map(move => move.most), moves.map(move => Boolean(move.hidden)),
    ]);
}

/**
 * The next keys with lines of some lanes, and those of them with room: nobody took their jobs (a process that stopped,
 * jobs that the app held for a while), or their slots ended by time. A paused lane has none: nobody may take them.
 * @param {Executor} executor
 * @param {string} p
 * @param {string} after
 * @param {readonly string[]} lanes
 * @returns {Promise<{ room: string[], last: string | null, any: boolean }>} `last`: null after the last key. `any`: a
 *     key has a line of these lanes.
 */
export async function lookAtLines(executor, p, after, lanes) {
    const [row] = await executor.query(`
        WITH RECURSIVE walk AS (
            (
                SELECT j.blocked_on::text COLLATE "C" AS key, j.lane::text COLLATE "C" AS lane FROM ${p}jobs j
                 WHERE (j.status || '') = 'blocked' AND j.blocked_on > $1 ORDER BY j.blocked_on, j.lane LIMIT 1
            )
            UNION ALL
            SELECT next.key, next.lane FROM walk CROSS JOIN LATERAL (
                SELECT j.blocked_on::text COLLATE "C" AS key, j.lane::text COLLATE "C" AS lane FROM ${p}jobs j
                 WHERE (j.status || '') = 'blocked' AND (j.blocked_on, j.lane) > (walk.key, walk.lane)
                 ORDER BY j.blocked_on, j.lane LIMIT 1
            ) AS next
        ),
        look AS MATERIALIZED (
            SELECT key, lane FROM walk LIMIT ${LOOK_KEYS}
        ),
        own AS MATERIALIZED (
            SELECT look.key, look.lane FROM look
             WHERE look.lane IN (
                 SELECT l.name FROM unnest(${arrayParam(2, 'text')}) AS l(name) WHERE ${notPaused(p, 'l.name')})
        )
        SELECT (
                   SELECT json_agg(DISTINCT own.key) FROM own CROSS JOIN ${roomOf(p, 'blocked', 'own')} AS r WHERE r.room > 0
               )::text AS room,
               (SELECT CASE WHEN count(*) = ${LOOK_KEYS} THEN max(key) END FROM look) AS last,
               (SELECT count(*) FROM own)::integer AS keys
    `, [after, lanes]);

    return {
        room: json(row?.room, []),
        last: (row?.last ?? null) === null ? null : String(row?.last),
        any: Number(row?.keys ?? 0) > 0,
    };
}

/**
 * Of keys whose lines got jobs: those with room now. A job of the key may have ended meanwhile, and its process did not
 * see the new ones.
 * @param {Executor} executor
 * @param {string} p
 * @param {readonly { lane: string, key: string }[]} lines
 * @returns {Promise<string[]>}
 */
export async function openLines(executor, p, lines) {
    const rows = await executor.query(`
        WITH line AS MATERIALIZED (
            SELECT DISTINCT * FROM unnest(${arrayParam(1, 'text')}, ${arrayParam(2, 'text')}) AS r(lane, key)
        )
        SELECT DISTINCT line.key FROM line CROSS JOIN ${roomOf(p, 'blocked', 'line')} AS r WHERE r.room > 0
    `, [lines.map(({ lane }) => lane), lines.map(({ key }) => key)]);

    return rows.map(row => String(row.key));
}

/**
 * The keys with a line of another lane than these: for the unblock of the lanes with limits only.
 * @param {Executor} executor
 * @param {string} p
 * @param {readonly string[]} keys
 * @param {readonly string[]} lanes
 * @returns {Promise<string[]>}
 */
export async function keysOfOthers(executor, p, keys, lanes) {
    const rows = await executor.query(`
        SELECT k.key FROM unnest(${arrayParam(1, 'text')}) AS k(key)
         CROSS JOIN LATERAL (
             WITH RECURSIVE walk AS (
                 SELECT '' COLLATE "C" AS lane
                 UNION ALL
                 SELECT next.lane FROM walk CROSS JOIN LATERAL (
                     SELECT j.lane::text COLLATE "C" AS lane FROM ${p}jobs j
                      WHERE (j.status || '') = 'blocked' AND j.blocked_on = k.key AND j.lane > walk.lane
                      ORDER BY j.blocked_on, j.lane LIMIT 1
                 ) AS next
             )
             SELECT 1 FROM walk WHERE lane <> '' AND lane <> ALL(${arrayParam(2, 'text')}) LIMIT 1
         ) AS other
    `, [keys, lanes]);

    return rows.map(row => String(row.key));
}

/**
 * Deletes a batch of the rows of keys and lanes that no turn used for a day: a key that comes back gets a new row, and
 * begins with the first group. SKIP LOCKED: a turn holds the rows of its keys.
 * @param {Executor} executor
 * @param {string} p
 * @param {number} limit
 * @returns {Promise<number>} The deleted rows.
 */
export async function deleteIdleTurns(executor, p, limit) {
    const deleteIdle = (/** @type {string} */ table, /** @type {string} */ used) => executor.run(`
        DELETE FROM ${p}${table} WHERE ctid = ANY(ARRAY(
            SELECT ctid FROM ${p}${table} WHERE ${used} < clock_timestamp() - interval '1 day'
             LIMIT $1 FOR UPDATE SKIP LOCKED
        ))
    `, [limit]);

    return await deleteIdle('limit_lanes', 'seen_at') + await deleteIdle('limit_turns', 'used_at');
}
