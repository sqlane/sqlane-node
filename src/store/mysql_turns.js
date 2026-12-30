// The statements of a turn on MySQL (turns.js, limit_turns.js; PostgreSQL: postgres_turns.js). A waiting job is in one
// place: `ready` (pending), or the place of the key that it waits for (`blocked`, `blocked_on` = the key). The home of
// a key and its line are one place here: a job with a home is `blocked` from its enqueue. So `ready` is exactly the
// pending jobs of the lane, on the index of the fair groups, and one new index serves all the keys:
// `<p>jobs_places (blocked_on, lane, fair_group, run_at, id)`. It has no status: a job that never waits for a key adds
// its entry at the enqueue, and no change of its status moves it.
//
// The rows of the keys (`<p>limit_turns`, `<p>rate_limits`) are held from their read until the commit. MySQL has no
// statement that does it all, so what needs no row is read before: the ready jobs, the homes, the lanes beside.
import { incrementsOf, waitUs } from '../gcra.js';
import { homeOf, isHome, KEEP_MS } from '../limit_turns.js';
import { isRateKey } from '../rate_keys.js';
import { notPaused } from './pauses.js';

/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {import('../limit_turns.js').TurnView} TurnView */
/** @typedef {import('../limit_turns.js').TurnChoice} TurnChoice */
/** @typedef {import('../limit_turns.js').TurnJob} TurnJob */
/** @typedef {import('../limit_turns.js').Place} Place */
/** @typedef {import('../limit_turns.js').PlaceRequest} PlaceRequest */
/** @typedef {import('./store.js').StartableJob} StartableJob */

/** The most jobs that a turn reads of one group */
const JOBS_PER_GROUP = 100;
/** The groups that a turn reads over those that it wants: of the ready jobs, and of a key */
const EXTRA_READY = 16;
const EXTRA_OF_KEY = 8;
/** And of each lane over its part, if several lanes wait for the key */
const EXTRA_BESIDE = 4;
/** The groups that it reads of a place after a turn that only moved jobs: a crowd leaves in few turns */
const WIDE = 256;
/** The homes that a process remembers */
const MAX_HOMES = 64;
/** The jobs that one statement moves to the keys that they wait for */
const MOVE_BATCH = 1000;
/** The keys with lines that one look checks */
const LOOK_KEYS = 2000;
/** The rows of the keys, in whole seconds: how long a turn waits for them, how long a silent process holds them */
const ROW_WAIT_S = 1;
const ROW_HOLD_S = 2;
/** What a process remembers of the keys, at most: it only saves reads */
const MAX_REMEMBERED = 10_000;
/** The group of the jobs without one: after the others (printable ASCII) */
const NO_GROUP = '\u007F';

const NOW = 'UTC_TIMESTAMP(3)';
const NOW_US = 'UTC_TIMESTAMP(6)';
const HELD = `(s.held_until IS NULL OR s.held_until >= ${NOW})`;
/**
 * @param {string} column
 * @returns {string} The epoch µs of a time column.
 */
const epochUs = column => `TIMESTAMPDIFF(MICROSECOND, '1970-01-01', ${column})`;
/**
 * @param {string} column
 * @returns {string} A limits column of a job as text, null past its maxStalls: its start fails it, without its limits.
 */
const limitsText = column => `CAST(IF(j.stalls > j.max_stalls, NULL, j.${column}) AS CHAR)`;
const JOB_COLUMNS = `j.id, ${epochUs('j.run_at')} DIV 1000 AS at, ${limitsText('limit_keys')} AS limit_keys,
    ${limitsText('limit_maxes')} AS limit_maxes, ${limitsText('rate_limits')} AS rates`;
const ASCII_TEXT = 'VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin';

/**
 * @param {number} count
 * @param {string} [one]
 * @returns {string}
 */
const placeholders = (count, one = '?') => Array.from({ length: count }, () => one).join(', ');

/**
 * @param {unknown} value
 * @returns {string | null}
 */
const textOrNull = value => (value === null || value === undefined ? null : String(value));

/**
 * @param {unknown} json A JSON text; some drivers parse it.
 * @returns {any}
 */
const parsed = json => (typeof json === 'string' ? JSON.parse(json) : json);

/**
 * @param {readonly unknown[]} values
 * @returns {any[]}
 */
const distinct = values => [...new Set(values)];

/**
 * Of the keys that a process saw. All of it only saves reads: a wrong value costs a turn, never a job.
 * @typedef {object} TurnMemory
 * @property {Set<string>} homes The keys without a value with jobs lately.
 * @property {Set<string>} steps Where the walk over the keys goes on: after each home, and after all `name:value`.
 * @property {Map<string, import('../concurrency_keys.js').GlobalLimit | import('../rate_keys.js').GlobalRateLimit>}
 *     limits The limit of a key, by its last job.
 * @property {Map<string, number>} groups The groups of a place, at its last read that saw them all.
 */

/** @returns {TurnMemory} */
export const createTurnMemory = () => ({
    homes: new Set(), steps: new Set(['']), limits: new Map(), groups: new Map(),
});

/**
 * @template K, V
 * @param {Map<K, V>} map
 * @param {K} key
 * @param {V} value
 */
function remember(map, key, value) {
    if (map.size >= MAX_REMEMBERED && !map.has(key)) {
        map.clear();
    }

    map.set(key, value);
}

// ---- The transaction ----

const LIMITS_ON = `/* turn:limits */ SET @sqlane_idle = @@SESSION.wait_timeout, @sqlane_wait = @@SESSION.innodb_lock_wait_timeout,
    SESSION wait_timeout = ${ROW_HOLD_S}, SESSION innodb_lock_wait_timeout = ${ROW_WAIT_S},
    @@transaction_isolation = 'READ-COMMITTED'`;
const LIMITS_OFF = `/* turn:limits_off */ SET SESSION wait_timeout = @sqlane_idle,
    SESSION innodb_lock_wait_timeout = @sqlane_wait`;

/**
 * A transaction that holds the rows of keys: a process that stops in it loses them after `ROW_HOLD_S`. The limits are
 * session variables: they get their values back after the commit, on the same connection. A connection that cannot
 * take them back is broken, and its pool drops it. The isolation is that of the next transaction only.
 * @template T, R
 * @param {import('../types.js').Adapter<any>} adapter
 * @param {(executor: Executor) => Promise<T>} func
 * @param {(result: T) => Promise<R>} then At once after the commit, beside the end of the limits: on another
 *     connection, or on this one once it is free.
 * @returns {Promise<R>}
 */
export async function holdingRows(adapter, func, then) {
    if (adapter.transactionalConnection) {
        // No connection outside a transaction (Prisma): the limits end before its commit
        return then(await adapter.queueTransaction(async (executor) => {
            await executor.run(LIMITS_ON.replace(/,\s*@@transaction_isolation.*$/s, ''), []);

            try {
                return await func(executor);
            } finally {
                await executor.run(LIMITS_OFF, []);
            }
        }));
    }

    /** @type {Promise<R> | undefined} */
    let after;

    await adapter.withConnection(async (executor) => {
        await executor.run(LIMITS_ON, []);

        try {
            await executor.run('BEGIN', []);

            try {
                const result = await func(executor);

                await executor.run('COMMIT', []);
                after = then(result);
                // Its error comes from the await below
                after.catch(() => {});
            } catch (error) {
                // Also after a lock wait timeout: it ends the statement, not the transaction
                await executor.run('ROLLBACK', []).catch(() => {});
                throw error;
            }
        } finally {
            await executor.run(LIMITS_OFF, []).catch(() => {});
        }
    });

    return /** @type {Promise<R>} */ (after);
}

// ---- The reads before the rows ----

/**
 * @typedef {object} Scout What a turn reads before it holds the rows.
 * @property {Set<string>} paused Of the lanes.
 * @property {boolean} blocked There are blocked jobs, of any lane.
 * @property {Map<string, Set<string>>} lanesOf The lanes with jobs in the place of a key: of the asked keys, the homes.
 * @property {Map<string, number>} held The held slots of the homes, counted.
 * @property {Map<string, number>} debts Of the rate keys among the homes.
 * @property {Set<string>} rows The asked keys that have a row.
 * @property {number | null} nextDelayMs Until the next future job of the lanes.
 * @property {ReadonlySet<string>} newHomes Homes that no turn here had seen: their lanes and slots were not read.
 * @property {() => number} nowMs The time of the database.
 */

/**
 * @param {Executor} executor
 * @param {string} p
 * @param {{ lanes: readonly string[], keys: readonly string[], memory: TurnMemory }} params
 * @returns {Promise<Scout>}
 */
export async function scoutTurn(executor, p, { lanes, keys, memory }) {
    const places = `${p}jobs FORCE INDEX (${p}jobs_places)`;
    const homes = [...memory.homes].filter(key => !keys.includes(key));
    const nextKey = (/** @type {string} */ step) => ({
        sql: `SELECT 'key' AS kind, blocked_on AS a, NULL AS b FROM ${places} WHERE blocked_on > ? ORDER BY blocked_on LIMIT 1`,
        params: [step],
    });
    const run = (/** @type {{ sql: string, params: unknown[] }[]} */ parts) => executor.query(
        `/* turn:scout */ ${parts.map(({ sql }) => `(${sql})`).join(' UNION ALL ')}`, parts.flatMap(({ params }) => params));
    /** @type {{ sql: string, params: unknown[] }[]} */
    const reads = [
        { sql: `SELECT 'now' AS kind, NULL AS a, ${epochUs(NOW)} DIV 1000 AS b`, params: [] },
        { sql: `SELECT 'paused', lane, NULL FROM ${p}paused_lanes WHERE lane IN (${placeholders(lanes.length)})`, params: [...lanes] },
        ...lanes.map(lane => ({
            sql: `SELECT 'next', NULL, TIMESTAMPDIFF(MICROSECOND, ${NOW}, MIN(run_at)) DIV 1000
                    FROM ${p}jobs FORCE INDEX (${p}jobs_status_lane_run_at)
                   WHERE status = 'pending' AND lane = ? AND run_at > ${NOW}`,
            params: [lane],
        })),
        // The next key after each known one: the homes, without a step for each `name:value`
        ...[...memory.steps].map(nextKey),
    ];
    const seen = [...keys, ...homes];

    if (seen.length) {
        reads.push({
            // Not DISTINCT with a constant: MySQL then reads the whole range of the key
            sql: `SELECT 'line', blocked_on, lane FROM ${places} WHERE blocked_on IN (${placeholders(seen.length)})
                   GROUP BY blocked_on, lane`,
            params: seen,
        });
    }

    if (keys.length) {
        reads.push({
            sql: `SELECT 'row', limit_key, NULL FROM ${p}limit_turns WHERE limit_key IN (${placeholders(keys.length)})`,
            params: [...keys],
        });
    }

    const slotKeys = seen.filter(key => !isRateKey(key));
    const rateHomes = homes.filter(isRateKey);

    if (slotKeys.length) {
        reads.push({
            sql: `SELECT 'held', s.limit_key, COUNT(*) FROM ${p}concurrency_slots s
                   WHERE s.limit_key IN (${placeholders(slotKeys.length)}) AND ${HELD} GROUP BY s.limit_key`,
            params: slotKeys,
        });
    }

    if (rateHomes.length) {
        reads.push({
            sql: `SELECT 'debt', limit_key, GREATEST(TIMESTAMPDIFF(MICROSECOND, ${NOW_US}, tat), 0) FROM ${p}rate_limits
                   WHERE limit_key IN (${placeholders(rateHomes.length)})`,
            params: rateHomes,
        });
    }

    /** @type {Scout} */
    const scout = {
        paused: new Set(), blocked: false, lanesOf: new Map(), held: new Map(), debts: new Map(), rows: new Set(),
        nextDelayMs: null, newHomes: new Set(), nowMs: () => Date.now(),
    };
    /** @type {string[]} */
    let nextKeys = [];

    for (const row of await run(reads)) {
        const a = String(row.a);

        if (row.kind === 'now') {
            const offset = Number(row.b) - performance.now();

            scout.nowMs = () => Math.floor(offset + performance.now());
        } else if (row.kind === 'paused') {
            scout.paused.add(a);
        } else if (row.kind === 'next') {
            if (row.b !== null) {
                scout.nextDelayMs = Math.min(scout.nextDelayMs ?? Infinity, Math.max(0, Number(row.b)));
            }
        } else if (row.kind === 'key') {
            nextKeys.push(a);
        } else if (row.kind === 'line') {
            scout.lanesOf.set(a, (scout.lanesOf.get(a) ?? new Set()).add(String(row.b)));
        } else if (row.kind === 'row') {
            scout.rows.add(a);
        } else {
            (row.kind === 'held' ? scout.held : scout.debts).set(a, Number(row.b));
        }
    }

    scout.blocked = nextKeys.length > 0;

    // Each new key shows the next one: to the last home at the first turn, no statement later
    for (let news = noteKeys(memory, nextKeys); news.steps.length; news = noteKeys(memory, nextKeys)) {
        scout.newHomes = new Set([...scout.newHomes, ...news.homes]);
        // oxlint-disable-next-line no-await-in-loop -- a step after the other
        nextKeys = (await run(news.steps.map(nextKey))).map(row => String(row.a));
    }

    return scout;
}

/**
 * @param {string} key
 * @returns {string} Where the walk goes on after it: `;` comes next after `:`, behind all keys of the limit.
 */
const stepOf = key => (isHome(key) ? key : `${key.slice(0, key.indexOf(':'))};`);

/**
 * Learns the homes. One of another lane too: it costs a range per turn.
 * @param {TurnMemory} memory
 * @param {readonly string[]} keys
 * @returns {{ homes: string[], steps: string[] }} The new ones.
 */
function noteKeys({ homes, steps }, keys) {
    // More limits than that: a look at the lines finds the jobs of the others
    const news = distinct(keys).filter(key => !steps.has(stepOf(key)))
        .slice(0, Math.max(0, (2 * MAX_HOMES) - steps.size));

    for (const key of news) {
        steps.add(stepOf(key));

        if (isHome(key)) {
            homes.add(key);
        }
    }

    return { homes: news.filter(isHome), steps: news.map(stepOf) };
}

// ---- The places ----

/**
 * The next groups of a place and their oldest jobs.
 * @param {string} p
 * @param {{ n: number, status: 'pending' | 'blocked', lane: string, key: string, after: string, need: number,
 *     depth: number }} place
 * @returns {{ sql: string, params: unknown[] }} `n`, `grp`, and the columns of the job.
 */
function placeJobs(p, { n, status, lane, key, after, need, depth }) {
    const isReady = status === 'pending';
    const index = isReady ? `${p}jobs_status_lane_group` : `${p}jobs_places`;
    const first = isReady ? 'status' : 'blocked_on';
    const where = `${isReady ? 'status = \'pending\'' : 'blocked_on = ?'} AND lane = ?`;
    const placeParams = isReady ? [lane] : [key, lane];
    // A job is blocked only once it is due
    const due = isReady ? ` AND j.run_at <= ${NOW}` : ' AND j.status = \'blocked\'';
    const groups = (/** @type {string} */ range) => `(SELECT fair_group AS grp FROM ${p}jobs FORCE INDEX (${index})
        WHERE ${where} AND fair_group ${range} GROUP BY ${first}, lane, fair_group${isReady ? ` HAVING MIN(run_at) <= ${NOW}` : ''} LIMIT ${need})`;
    const ofGroup = (/** @type {string} */ group, /** @type {string} */ order) => `
        SELECT ${JOB_COLUMNS} FROM ${p}jobs j FORCE INDEX (${index})
         WHERE ${where.replace(first, `j.${first}`).replace('lane', 'j.lane')} AND j.fair_group ${group}${due}
         ORDER BY ${order} LIMIT ${depth}`;
    const both = after !== '' && after !== NO_GROUP;

    return {
        sql: `(SELECT ${n} AS n, g.grp, d.* FROM (
                 SELECT grp FROM (${groups('> ?')}${both ? ` UNION ALL ${groups('<= ?')}` : ''}) AS u LIMIT ${need}
             ) AS g JOIN LATERAL (${ofGroup('= g.grp', 'j.fair_group, j.run_at, j.id')}) AS d ON TRUE)
             UNION ALL
             (SELECT ${n}, NULL, d.* FROM (${ofGroup('IS NULL', 'j.run_at, j.id')}) AS d)`,
        params: [
            ...placeParams, both ? after : '', ...both ? [...placeParams, after] : [],
            ...placeParams, ...placeParams,
        ],
    };
}

/**
 * @param {Record<string, unknown>} row
 * @returns {{ limits: import('../concurrency_keys.js').GlobalLimit[],
 *     rateLimits: import('../rate_keys.js').GlobalRateLimit[] }}
 */
function limitsOf(row) {
    const maxes = parsed(row.limit_maxes) ?? [];

    return {
        limits: (parsed(row.limit_keys) ?? []).map((/** @type {string} */ key, /** @type {number} */ at) => (
            { key, max: Number(maxes[at]) })),
        rateLimits: parsed(row.rates) ?? [],
    };
}

/**
 * @typedef {{ request: PlaceRequest, groups: string[], jobs: TurnJob[], need: number, depth: number,
 *     isShort: boolean }} PlaceRead `isShort`: it has more groups than these.
 */

/**
 * @param {string} group
 * @param {string} after
 * @returns {string} Sorts the groups in turn: those after `after` first.
 */
const turnOf = (group, after) => `${group > after ? 0 : 1}${group}`;

/**
 * Several lanes wait at the same key, each read as far as its part: the turn goes no further than the shortest read. A
 * group behind its end may have older jobs there, or its turn before the others.
 * @param {Map<PlaceRequest, PlaceRead>} reads
 */
export function endTogether(reads) {
    /** @type {Map<string, string>} The last group in turn that is read of all lanes, by key */
    const ends = new Map();

    for (const { request, groups, need } of reads.values()) {
        const last = groups.at(-1);

        if (last !== undefined && groups.length >= need) {
            const end = turnOf(last, request.after ?? '');

            ends.set(request.key, end < (ends.get(request.key) ?? '2') ? end : /** @type {string} */ (ends.get(request.key)));
        }
    }

    for (const read of reads.values()) {
        const end = ends.get(read.request.key);
        const isBefore = (/** @type {string} */ group) => end === undefined || turnOf(group, read.request.after ?? '') <= end;

        if (!read.groups.every(isBefore)) {
            read.groups = read.groups.filter(isBefore);
            read.jobs = read.jobs.filter(job => isBefore(job.group));
            read.isShort = true;
        }
    }
}

/**
 * @param {Executor} executor
 * @param {string} p
 * @param {readonly { request: PlaceRequest, need: number, room: number }[]} wanted `need`: groups. `room`: jobs. Of the
 *     key, for all its lanes together.
 * @param {TurnMemory} memory
 * @returns {Promise<Map<PlaceRequest, PlaceRead>>}
 */
async function readPlaces(executor, p, wanted, memory) {
    /** @type {Map<PlaceRequest, PlaceRead>} */
    const reads = new Map();

    if (!wanted.length) {
        return reads;
    }

    const lanesOfKey = (/** @type {string} */ key) => wanted.filter(({ request }) => request.key === key).length;
    const places = wanted.map(({ request, need: needOfKey, room }, n) => {
        const lanes = lanesOfKey(request.key);
        const need = lanes === 1 || needOfKey === 1 ? needOfKey : Math.ceil(needOfKey / lanes) + EXTRA_BESIDE;
        const groups = Math.min(memory.groups.get(`${request.lane}\n${request.key}`) ?? need, need);
        // One of each, if there are groups enough. Else two more than its part: others may have some
        const part = groups >= need ? 1 : Math.min(Math.ceil(room / Math.max(groups, 1)) + 2, JOBS_PER_GROUP);
        const depth = room > 0 ? part : 1;

        return { ...request, n, after: request.after ?? '', need, depth };
    });
    const parts = places.map(place => placeJobs(p, place));
    const rows = await executor.query(`/* turn:places */ ${parts.map(({ sql }) => sql).join(' UNION ALL ')}`,
        parts.flatMap(({ params }) => params));
    /** @type {Map<number, Record<string, unknown>[]>} */
    const rowsOf = new Map();

    for (const row of rows) {
        rowsOf.set(Number(row.n), [...rowsOf.get(Number(row.n)) ?? [], row]);
    }

    for (const [n, { request }] of wanted.entries()) {
        const { after, need, depth } = places[n];
        const found = rowsOf.get(n) ?? [];
        const all = distinct(found.map(row => textOrNull(row.grp) ?? NO_GROUP)).toSorted((a, b) => (a < b ? -1 : 1));
        const from = all.findIndex(group => group > after);
        const inTurn = from === -1 ? all : [...all.slice(from), ...all.slice(0, from)];
        const groups = inTurn.slice(0, need);
        const taken = new Set(groups);

        if (inTurn.length < need) {
            remember(memory.groups, `${request.lane}\n${request.key}`, inTurn.length);
        }

        reads.set(request, {
            request, groups, need, depth, isShort: groups.length >= need,
            jobs: found.filter(row => taken.has(textOrNull(row.grp) ?? NO_GROUP))
                .map(row => Object.assign(limitsOf(row), {
                    id: String(row.id),
                    lane: request.lane,
                    group: textOrNull(row.grp) ?? NO_GROUP,
                    runAtMs: Number(row.at),
                    behind: [],
                })),
        });
    }

    endTogether(reads);

    for (const job of [...reads.values()].flatMap(read => read.jobs)) {
        for (const limit of [...job.limits, ...job.rateLimits]) {
            remember(memory.limits, limit.key, limit);
        }
    }

    return reads;
}

/**
 * @param {string} key
 * @param {TurnMemory} memory
 * @param {{ held: number, debtUs: number }} state
 * @returns {{ room: number, waitUs: number | null } | null} By the last job seen with the key. Null: none seen.
 */
function roomOf(key, { limits }, { held, debtUs }) {
    const limit = limits.get(key);

    if (!limit) {
        return null;
    }

    if ('per_us' in limit) {
        const wait = waitUs(debtUs, limit);

        return { room: wait > 0 ? 0 : 1000, waitUs: wait > 0 ? wait : null };
    }

    return { room: limit.max - held, waitUs: null };
}

/**
 * The ready jobs of the lanes. Before the rows are held: a ready job that needs one goes to its home first.
 * @param {Executor} executor
 * @param {string} p
 * @param {{ lanes: readonly string[], after: string, want: number, wide: boolean, memory: TurnMemory }} params
 * @returns {Promise<Map<string, PlaceRead>>} By lane.
 */
export async function readReady(executor, p, { lanes, after, want, wide, memory }) {
    const reads = await readPlaces(executor, p, lanes.map(lane => ({
        request: { status: /** @type {const} */ ('pending'), lane, key: '', after },
        room: want,
        need: want + EXTRA_READY + (wide ? WIDE : 0),
    })), memory);

    return new Map([...reads.values()].map(read => [read.request.lane, read]));
}

// ---- With the rows held ----

/**
 * @typedef {{ row: import('../limit_turns.js').KeyRow, slots: Map<number, boolean>,
 *     lanes: import('../limit_turns.js').LaneRow[] }} HeldKey `slots`: of the key; false: its linger ended.
 */

/**
 * Holds the rows of the keys, in their order, and reads them with the slots and the waiting lanes of the keys. One
 * statement: the derived table takes all the locks before the subqueries open the read view. Its LIMIT keeps it one.
 * And the rows of the rate keys, which the claims of other lanes hold too: a locking read sees their last version.
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {readonly string[]} keys Sorted.
 * @param {readonly string[]} rateKeys Sorted.
 * @returns {Promise<{ rows: Map<string, HeldKey>, debts: Map<string, number>, nowMs: number | null }>} `debts`: of the
 *     rate keys that have a row. `nowMs`: the time of this read, after its waits. It is the start of the jobs: an
 *     earlier one would put more starts into a window than the quota.
 */
export async function lockTurns(executor, p, keys, rateKeys) {
    // UTC_TIMESTAMP is the start of the statement, before its waits: what passed since then comes on top
    const nowSql = `${epochUs(NOW_US)} + TIMESTAMPDIFF(MICROSECOND, NOW(6), SYSDATE(6))`;
    const ofKeys = `
        SELECT 'key' AS kind, t.limit_key, t.last_group, ${epochUs('t.kept_until')} AS at_us, ${nowSql} AS now_us,
               (SELECT JSON_ARRAYAGG(JSON_ARRAY(s.slot, ${HELD})) FROM ${p}concurrency_slots s WHERE s.limit_key = t.limit_key) AS slots,
               (SELECT JSON_ARRAYAGG(JSON_ARRAY(l.lane, ${epochUs('l.waits_since')}, ${epochUs('l.seen_at')}))
                  FROM ${p}limit_lanes l WHERE l.limit_key = t.limit_key) AS lanes
          FROM (
              SELECT limit_key, last_group, kept_until FROM ${p}limit_turns
               WHERE limit_key IN (${placeholders(keys.length)}) ORDER BY limit_key LIMIT 1000 FOR UPDATE
          ) AS t`;
    const ofRates = `
        SELECT 'rate' AS kind, r.limit_key, NULL AS last_group, ${epochUs('r.tat')} AS at_us, ${nowSql} AS now_us, NULL AS slots, NULL AS lanes
          FROM (
              SELECT limit_key, tat FROM ${p}rate_limits
               WHERE limit_key IN (${placeholders(rateKeys.length)}) ORDER BY limit_key LIMIT 1000 FOR UPDATE
          ) AS r`;
    const parts = [...keys.length ? [ofKeys] : [], ...rateKeys.length ? [ofRates] : []];
    const all = await executor.query(`/* turn:lock */ ${parts.map(part => (parts.length > 1 ? `(${part})` : part)).join(' UNION ALL ')}`,
        [...keys, ...rateKeys]);
    const rows = all.filter(({ kind }) => kind === 'key');
    const last = all.at(-1);

    return {
        // The last one was locked last
        nowMs: last ? Math.floor(Number(last.now_us) / 1000) : null,
        debts: new Map(all.filter(({ kind }) => kind === 'rate').map(row => [
            String(row.limit_key), Math.max(0, Number(row.at_us) - Number(row.now_us)),
        ])),
        rows: new Map(rows.map((row) => {
            const key = String(row.limit_key);
            const nowUs = Number(row.now_us);

            return [key, {
                row: {
                    lastGroup: textOrNull(row.last_group),
                    keptMs: (row.at_us ?? null) === null ? null : (Number(row.at_us) - nowUs) / 1000,
                },
                slots: new Map((parsed(row.slots) ?? []).map((/** @type {[number, unknown]} */ [slot, held]) => (
                    [Number(slot), Boolean(Number(held))]))),
                lanes: (parsed(row.lanes) ?? []).map((/** @type {[string, number | null, number]} */ each) => ({
                    key,
                    lane: each[0],
                    since: each[1] === null ? null : Number(each[1]) / 1e6,
                    seenMs: (nowUs - Number(each[2])) / 1000,
                })),
            }];
        })),
    };
}

/**
 * Creates the missing rows of the keys. On its own, with no row held.
 * @param {Executor} executor
 * @param {string} p
 * @param {readonly string[]} keys Sorted.
 * @returns {Promise<void>}
 */
export async function createTurns(executor, p, keys) {
    await executor.run(`INSERT IGNORE INTO ${p}limit_turns (limit_key) VALUES ${placeholders(keys.length, '(?)')}`, keys);
}

/**
 * Creates the rows of rate keys that have none, and holds them: a new key has its full quota. The sweep deletes the row
 * of a key whose quota is full again.
 * @param {Executor} executor In the transaction of the rows.
 * @param {string} p
 * @param {readonly string[]} keys Sorted.
 * @returns {Promise<void>}
 */
async function createRates(executor, p, keys) {
    await executor.run(`/* turn:rates */
        INSERT INTO ${p}rate_limits (limit_key, tat) VALUES ${placeholders(keys.length, `(?, ${NOW_US})`)}
        ON DUPLICATE KEY UPDATE tat = tat
    `, keys);
}

/**
 * The other keys of the jobs that were read: their held slots, their lines (of the ready jobs), and whether an older
 * job of the group waits there (`TurnJob.behind`, written here).
 * @param {Executor} executor
 * @param {string} p
 * @param {{ lanes: readonly string[], reads: readonly PlaceRead[], held: Map<string, Map<number, boolean>> }} params
 *     `held`: the slots of the keys whose rows are held. The others are added.
 * @returns {Promise<Set<string>>} The keys with a line.
 */
async function readOtherKeys(executor, p, { lanes, reads, held }) {
    const jobs = reads.flatMap(({ request, jobs: list }) => list.map(job => ({
        job, place: request.key, keys: [...job.limits, ...job.rateLimits].map(({ key }) => key),
    })));
    /** @type {string[]} */
    const slotKeys = distinct(jobs.flatMap(({ job }) => job.limits.map(({ key }) => key)))
        .filter(key => !held.has(key));
    // A ready job with a home goes there: its other keys do not matter yet
    /** @type {string[]} */
    const lineKeys = distinct(jobs.filter(({ job, place }) => place === '' && homeOf(job) === null).flatMap(({ keys }) => keys));
    const pairs = jobs.filter(({ place }) => place !== '')
        .flatMap(({ job, place, keys }) => keys.filter(key => key !== place).map(key => ({ job, key })));
    /** @type {Map<string, { k: string, l: string, g: string | null }>} */
    const heads = new Map(pairs.map(({ job, key }) => [`${key}\n${job.lane}\n${job.group}`,
        { k: key, l: job.lane, g: job.group === NO_GROUP ? null : job.group }]));
    const places = `${p}jobs o FORCE INDEX (${p}jobs_places)`;
    const headOf = (/** @type {string} */ group, /** @type {string} */ order) => `(
        SELECT CONCAT(${epochUs('o.run_at')} DIV 1000, ' ', o.id) FROM ${places}
         WHERE o.blocked_on = x.k AND o.lane = x.l AND o.fair_group ${group} ORDER BY ${order} LIMIT 1)`;
    /** @type {{ sql: string, params: unknown[] }[]} */
    const parts = [];

    for (const key of slotKeys) {
        held.set(key, new Map());
    }

    if (slotKeys.length) {
        parts.push({
            sql: `SELECT 'slot' AS kind, s.limit_key AS a, s.slot AS b, ${HELD} AS c FROM ${p}concurrency_slots s
                   WHERE s.limit_key IN (${placeholders(slotKeys.length)})`,
            params: slotKeys,
        });
    }

    if (lineKeys.length) {
        parts.push({
            sql: `SELECT 'line' AS kind, blocked_on AS a, lane AS b, NULL AS c FROM ${p}jobs FORCE INDEX (${p}jobs_places)
                   WHERE blocked_on IN (${placeholders(lineKeys.length)}) AND lane IN (${placeholders(lanes.length)})
                   GROUP BY blocked_on, lane`,
            params: [...lineKeys, ...lanes],
        });
    }

    if (heads.size) {
        parts.push({
            sql: `SELECT 'head' AS kind, x.i AS a, IF(x.g IS NULL, ${headOf('IS NULL', 'o.run_at, o.id')},
                         ${headOf('= x.g', 'o.fair_group, o.run_at, o.id')}) AS b, NULL AS c
                    FROM JSON_TABLE(?, '$[*]' COLUMNS (i FOR ORDINALITY, k ${ASCII_TEXT} PATH '$.k',
                             l ${ASCII_TEXT} PATH '$.l', g ${ASCII_TEXT} PATH '$.g')) AS x`,
            params: [JSON.stringify([...heads.values()])],
        });
    }

    if (!parts.length) {
        return new Set();
    }

    const names = [...heads.keys()];
    /** @type {Map<string, string>} */
    const headById = new Map();
    /** @type {Set<string>} */
    const lines = new Set();

    for (const row of await executor.query(`/* turn:keys */ ${parts.map(({ sql }) => `(${sql})`).join(' UNION ALL ')}`,
        parts.flatMap(({ params }) => params))) {
        if (row.kind === 'slot') {
            held.get(String(row.a))?.set(Number(row.b), Boolean(Number(row.c)));
        } else if (row.kind === 'line') {
            lines.add(String(row.a));
        } else if (row.b !== null) {
            headById.set(names[Number(row.a) - 1], String(row.b));
        }
    }

    for (const { job, key } of pairs) {
        const head = headById.get(`${key}\n${job.lane}\n${job.group}`);

        if (head !== undefined) {
            const at = Number(head.slice(0, head.indexOf(' ')));

            if (at < job.runAtMs || (at === job.runAtMs && head.slice(head.indexOf(' ') + 1) < job.id)) {
                job.behind.push(key);
            }
        }
    }

    return lines;
}

/**
 * Writes how the lanes of this process wait for the keys, with their rows held.
 * @param {Executor} executor
 * @param {string} p
 * @param {readonly import('../limit_turns.js').LaneWait[]} waits
 * @returns {Promise<void>}
 */
async function writeWaits(executor, p, waits) {
    const sorted = waits.toSorted((a, b) => (`${a.key}\n${a.lane}` < `${b.key}\n${b.lane}` ? -1 : 1));
    const kept = sorted.filter(({ wait }) => wait === 'keep');
    const keeps = kept.length ? `(l.limit_key, l.lane) IN (${placeholders(kept.length, '(?, ?)')})` : 'FALSE';
    const table = `${p}limit_lanes`;

    await executor.run(`/* turn:waits */
        INSERT INTO ${table} (limit_key, lane, waits_since, seen_at)
        VALUES ${sorted.map(({ wait }) => `(?, ?, ${wait === 'none' ? 'NULL' : NOW_US}, ${NOW})`).join(', ')} AS new
        ON DUPLICATE KEY UPDATE
            waits_since = IF(new.waits_since IS NOT NULL AND ${keeps.replaceAll('l.', `${table}.`)},
                             COALESCE(${table}.waits_since, new.waits_since), new.waits_since),
            seen_at = new.seen_at
    `, [...sorted.flatMap(({ key, lane }) => [key, lane]), ...kept.flatMap(({ key, lane }) => [key, lane])]);
}

const START_TIME = '\'1970-01-01\' + INTERVAL ? MICROSECOND';
const ASCII_PARAM = 'CAST(? AS CHAR(255) CHARACTER SET ascii) COLLATE ascii_bin';

/**
 * Starts the chosen jobs that nobody took and that get all their slots, straight from their places, and moves the last
 * group of the held keys. The locks: the jobs (a locked one is skipped, never waited for), then the slots by key.
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {{ choice: TurnChoice, held: Map<string, Map<number, boolean>>, rows: ReadonlySet<string>, nowMs: number,
 *     lockToken: string, lockedBy: string, leaseMs: number }} params `rows`: the keys whose rows are held.
 * @returns {Promise<string[]>} The ids of the started jobs.
 */
async function startJobs(executor, p, { choice, held, rows, nowMs, lockToken, lockedBy, leaseMs }) {
    const { chosen, lastGroups, usedKeeps, keeps } = choice;
    let { holds } = choice;
    let ids = chosen.map(job => job.id);
    const slots = `${p}concurrency_slots`;
    // Lingers that ended, in the way of the new slots
    const ended = holds.filter(({ key, slot }) => held.get(key)?.get(slot) === false);

    if (ended.length) {
        await executor.run(`/* turn:lingers */
            DELETE s FROM ${slots} s FORCE INDEX (PRIMARY)
             WHERE (s.limit_key, s.slot) IN (${placeholders(ended.length, '(?, ?)')}) AND s.held_until < ${NOW}
        `, ended.flatMap(({ key, slot }) => [key, slot]));
    }

    let taken = 0;

    // The slots with the check of their jobs, in one statement: only with the row of their key held. Without it, two
    // processes that take slots of one key while they lock jobs deadlock (gap locks)
    const together = rows.size > 0 && chosen.every(job => job.limits.length);

    if (!together) {
        const locked = new Set((await executor.query(`/* turn:jobs */
            SELECT j.id FROM ${p}jobs j FORCE INDEX (PRIMARY)
             WHERE j.id IN (${placeholders(ids.length)}) AND j.status IN ('pending', 'blocked') FOR UPDATE SKIP LOCKED
        `, ids)).map(row => String(row.id)));

        ids = ids.filter(id => locked.has(id));
        holds = holds.filter(({ id }) => locked.has(id));
        taken = holds.length
            ? await executor.run(`/* turn:slots */
                INSERT IGNORE INTO ${slots} (limit_key, slot, job_id, lock_token, held_until, created_at)
                VALUES ${placeholders(holds.length, `(?, ?, ?, ?, NULL, ${START_TIME})`)}
            `, holds.flatMap(({ key, slot, id }) => [key, slot, id, lockToken, nowMs * 1000]))
            : 0;
    } else {
        taken = await executor.run(`/* turn:slots */
            INSERT IGNORE INTO ${slots} (limit_key, slot, job_id, lock_token, held_until, created_at)
            SELECT h.k, h.s, j.id, ?, NULL, ${START_TIME}
              FROM (${holds.map(() => `SELECT ${ASCII_PARAM} AS k, CAST(? AS SIGNED) AS s, ${ASCII_PARAM} AS id`).join(' UNION ALL ')}) AS h
              STRAIGHT_JOIN ${p}jobs j FORCE INDEX (PRIMARY) ON j.id = h.id
             WHERE j.status IN ('pending', 'blocked')
               FOR UPDATE SKIP LOCKED
        `, [lockToken, nowMs * 1000, ...holds.flatMap(({ key, slot, id }) => [key, slot, id])]);
    }

    if (taken < holds.length) {
        ids = await keepWhole(executor, p, { ids, holds, lockToken });
    }

    // A rate key without a value may have no such row
    const pointers = [...lastGroups].filter(([key]) => rows.has(key));

    if (!ids.length) {
        return [];
    }

    const set = `j.status = 'running', j.blocked_on = NULL, j.lock_token = ?, j.locked_by = ?,
               j.locked_until = ${NOW} + INTERVAL ? MICROSECOND, j.started_at = ${START_TIME}, j.timed_out_at = NULL,
               j.updated_at = ${NOW}`;
    const setParams = [lockToken, lockedBy, leaseMs * 1000, nowMs * 1000];
    const where = `j.id IN (${placeholders(ids.length)}) AND j.status IN ('pending', 'blocked')`;

    const startedIds = new Set(ids);
    const increments = [...incrementsOf(chosen.filter(job => startedIds.has(job.id)))];
    const used = [...usedKeeps].filter(key => rows.has(key));
    const kept = [...keeps].filter(key => rows.has(key));
    const written = distinct([...pointers.map(([key]) => key), ...used, ...kept]);
    // Each row is written once, however many rows of the others it meets
    const tables = [
        ...written.length
            ? [{
                    from: `${p}limit_turns t FORCE INDEX (PRIMARY)`,
                    set: `t.last_group = ${pointers.length ? `CASE t.limit_key ${pointers.map(() => 'WHEN ? THEN ?').join(' ')} ELSE t.last_group END` : 't.last_group'},
                  t.kept_until = ${keptUntil('t.', used.length, kept.length)}`,
                    setParams: [...pointers.flat(), ...used, ...kept],
                    where: `t.limit_key IN (${placeholders(written.length)})`,
                    params: written,
                }]
            : [],
        ...increments.length
            ? [{
                    from: `${p}rate_limits r FORCE INDEX (PRIMARY)`,
                    set: `r.tat = GREATEST(r.tat, ${NOW_US}) + INTERVAL (CASE r.limit_key ${increments.map(() => 'WHEN ? THEN ?').join(' ')} END) MICROSECOND`,
                    setParams: increments.flat(),
                    where: `r.limit_key IN (${placeholders(increments.length)})`,
                    params: increments.map(([key]) => key),
                }]
            : [],
        { from: `${p}jobs j FORCE INDEX (PRIMARY)`, set, setParams, where, params: ids },
    ];
    const started = await executor.run(`/* turn:start */
        UPDATE ${tables.map(table => table.from).join(' JOIN ')} SET ${tables.map(table => table.set).join(', ')}
         WHERE ${tables.map(table => table.where).join(' AND ')}
    `, [...tables.flatMap(table => table.setParams), ...tables.flatMap(table => table.params)]);

    if (started < ids.length) {
        // They are locked here: never. Rolled back, or their slots would be held by nobody
        throw new Error(`sqlane: a turn started ${started} of ${ids.length} jobs`);
    }

    return ids;
}

/**
 * @param {string} t The alias of `<p>limit_turns`, with its dot, or nothing.
 * @param {number} used The keys whose kept slot was taken, as parameters.
 * @param {number} kept Then the keys that keep one from now on.
 * @returns {string} The new `kept_until` of a key.
 */
function keptUntil(t, used, kept) {
    const cases = [
        ...used ? [`WHEN ${t}limit_key IN (${placeholders(used)}) THEN NULL`] : [],
        ...kept ? [`WHEN ${t}limit_key IN (${placeholders(kept)}) THEN ${NOW_US} + INTERVAL ${KEEP_MS * 1000} MICROSECOND`] : [],
    ];

    return cases.length ? `CASE ${cases.join(' ')} ELSE ${t}kept_until END` : `${t}kept_until`;
}

/**
 * Some slots were not taken: another transaction has the job, or a claim without the row of the key was first. A job
 * without all its slots does not start, and gives back those that it got.
 * @param {Executor} executor
 * @param {string} p
 * @param {{ ids: string[], holds: TurnChoice['holds'], lockToken: string }} params
 * @returns {Promise<string[]>} The jobs with all their slots.
 */
async function keepWhole(executor, p, { ids, holds, lockToken }) {
    const got = new Set((await executor.query(`/* turn:got */
        SELECT s.limit_key, s.job_id FROM ${p}concurrency_slots s FORCE INDEX (PRIMARY)
         WHERE (s.limit_key, s.slot) IN (${placeholders(holds.length, '(?, ?)')}) AND s.lock_token = ?
    `, [...holds.flatMap(({ key, slot }) => [key, slot]), lockToken])).map(row => `${row.limit_key}\n${row.job_id}`));
    const lost = new Set(holds.filter(({ key, id }) => !got.has(`${key}\n${id}`)).map(({ id }) => id));
    const partial = holds.filter(({ key, id }) => lost.has(id) && got.has(`${key}\n${id}`));

    if (partial.length) {
        await executor.run(`/* turn:partial */
            DELETE s FROM ${p}concurrency_slots s FORCE INDEX (PRIMARY)
             WHERE (s.limit_key, s.slot) IN (${placeholders(partial.length, '(?, ?)')}) AND s.lock_token = ?
        `, [...partial.flatMap(({ key, slot }) => [key, slot]), lockToken]);
    }

    return ids.filter(id => !lost.has(id));
}

/**
 * The started jobs with their payloads: after the commit, they are this turn's alone.
 * @param {Executor} executor
 * @param {string} p
 * @param {{ ids: readonly string[], chosen: readonly TurnJob[], lockToken: string }} params
 * @returns {Promise<StartableJob[]>} The oldest first.
 */
async function readStarted(executor, p, { ids, chosen, lockToken }) {
    if (!ids.length) {
        return [];
    }

    const limits = new Map(chosen.map(job => [job.id, job]));
    const rows = await executor.query(`/* turn:payloads */
        SELECT j.id, j.lane, j.attempts, j.max_attempts, j.stalls, j.max_stalls, ${epochUs('j.created_at')} DIV 1000 AS created_at_ms,
               ${epochUs('j.run_at')} DIV 1000 AS run_at_ms, ${epochUs('j.started_at')} DIV 1000 AS started_at_ms, j.reply_lane,
               j.fair_group, CAST(pl.payload AS CHAR) AS payload, pl.id IS NOT NULL AS payload_found
          FROM ${p}jobs j FORCE INDEX (PRIMARY) LEFT JOIN ${p}payloads pl ON pl.id = j.id
         WHERE j.id IN (${placeholders(ids.length)}) AND j.lock_token = ?
    `, [...ids, lockToken]);

    return rows.map(row => ({
        id: String(row.id),
        lane: String(row.lane),
        limits: limits.get(String(row.id))?.limits ?? [],
        rateLimits: limits.get(String(row.id))?.rateLimits ?? [],
        attempts: Number(row.attempts),
        maxAttempts: Number(row.max_attempts),
        stalls: Number(row.stalls),
        maxStalls: Number(row.max_stalls),
        enqueuedAt: new Date(Number(row.created_at_ms)),
        runAt: new Date(Number(row.run_at_ms)),
        startedAt: new Date(Number(row.started_at_ms)),
        waitedMs: Number(row.started_at_ms) - Number(row.run_at_ms),
        lockToken,
        fairGroup: textOrNull(row.fair_group),
        replyLane: textOrNull(row.reply_lane),
        payload: Number(row.payload_found)
            ? { found: true, payload: parsed(row.payload) }
            : { found: false, payload: undefined },
    })).toSorted((a, b) => Number(a.runAt) - Number(b.runAt) || (a.id < b.id ? -1 : 1));
}

// ---- After the turn ----

/**
 * Moves the oldest jobs of groups to the key that they wait for. The jobs of the group with other keys stay, and are
 * its oldest ones now.
 * @param {import('../types.js').Adapter<any>} adapter
 * @param {string} p
 * @param {TurnChoice['moves']} moves
 * @returns {Promise<number>} The moved jobs.
 */
export async function moveJobs(adapter, p, moves) {
    const most = Math.max(1, Math.floor(MOVE_BATCH / moves.length));
    const rows = await adapter.queue.query(`/* turn:to_move */ ${moves.map(({ place, group }, n) => {
        const index = place === '' ? 'jobs_status_lane_group' : 'jobs_places';

        return `(SELECT ${n} AS n, j.id, CAST(j.limit_keys AS CHAR) AS limit_keys, CAST(j.rate_limits AS CHAR) AS rates
                   FROM ${p}jobs j FORCE INDEX (${p}${index})
                  WHERE ${place === '' ? `j.status = 'pending' AND j.run_at <= ${NOW}` : 'j.blocked_on = ?'} AND j.lane = ?
                    AND j.fair_group ${group === NO_GROUP ? 'IS NULL' : '= ?'}
                  ORDER BY ${group === NO_GROUP ? '' : 'j.fair_group, '}j.run_at, j.id LIMIT ${most})`;
    }).join(' UNION ALL ')}`, moves.flatMap(({ place, lane, group }) => [
        ...place === '' ? [] : [place], lane, ...group === NO_GROUP ? [] : [group],
    ]));
    /** @type {Map<string, string>} */
    const keyOf = new Map();

    for (const row of rows) {
        const { key } = moves[Number(row.n)];
        const rates = (parsed(row.rates) ?? []).map((/** @type {{ key: string }} */ rate) => rate.key);
        const keys = [...parsed(row.limit_keys) ?? [], ...rates];

        if (keys.includes(key) && !keyOf.has(String(row.id))) {
            keyOf.set(String(row.id), key);
        }
    }

    if (!keyOf.size) {
        return 0;
    }

    return adapter.queueTransaction(async (executor) => {
        const ids = [...keyOf.keys()].toSorted();
        const locked = (await executor.query(`/* turn:lock_moved */
            SELECT j.id FROM ${p}jobs j FORCE INDEX (PRIMARY)
             WHERE j.id IN (${placeholders(ids.length)}) AND j.status IN ('pending', 'blocked') FOR UPDATE SKIP LOCKED
        `, ids)).map(row => String(row.id));
        /** @type {Map<string, string[]>} */
        const idsOf = new Map();

        for (const id of locked) {
            const key = /** @type {string} */ (keyOf.get(id));

            idsOf.set(key, [...idsOf.get(key) ?? [], id]);
        }

        if (!locked.length) {
            return 0;
        }

        const groups = [...idsOf];

        await executor.run(`/* turn:move */
            UPDATE ${p}jobs j FORCE INDEX (PRIMARY)
               SET j.status = 'blocked', j.updated_at = ${NOW},
                   j.blocked_on = ${groups.length === 1 ? '?' : `CASE ${groups.map(([, list]) => `WHEN j.id IN (${placeholders(list.length)}) THEN ?`).join(' ')} END`}
             WHERE j.id IN (${placeholders(locked.length)})
        `, [...groups.length === 1 ? [groups[0][0]] : groups.flatMap(([key, list]) => list.concat(key)), ...locked]);

        return locked.length;
    });
}

/**
 * The keys with room among some keys, by the first job in their place.
 * @param {Executor} executor
 * @param {string} p
 * @param {readonly string[]} keys
 * @param {readonly string[]} [lanes] Only their jobs. None: of all lanes.
 * @returns {Promise<Map<string, number>>} The room of those that have some.
 */
async function roomsOf(executor, p, keys, lanes = []) {
    const rows = await executor.query(`/* turn:room */
        SELECT x.k, ${limitsText('limit_keys')} AS limit_keys, ${limitsText('limit_maxes')} AS limit_maxes,
               ${limitsText('rate_limits')} AS rates,
               (SELECT COUNT(*) FROM ${p}concurrency_slots s WHERE s.limit_key = x.k AND ${HELD}) AS held,
               (SELECT GREATEST(TIMESTAMPDIFF(MICROSECOND, ${NOW_US}, r.tat), 0) FROM ${p}rate_limits r WHERE r.limit_key = x.k) AS debt_us
          FROM (
              SELECT g.k, (SELECT o.id FROM ${p}jobs o FORCE INDEX (${p}jobs_places) WHERE o.blocked_on = g.k${lanes.length ? ` AND o.lane IN (${placeholders(lanes.length)})` : ''}
                            ORDER BY o.blocked_on, o.lane, o.fair_group, o.run_at, o.id LIMIT 1) AS id
                FROM JSON_TABLE(?, '$[*]' COLUMNS (k ${ASCII_TEXT} PATH '$')) AS g
          ) AS x STRAIGHT_JOIN ${p}jobs j ON j.id = x.id
    `, [...lanes, JSON.stringify(distinct(keys))]);

    return new Map(rows.map((row) => {
        const { limits, rateLimits } = limitsOf(row);
        const limit = limits.find(({ key }) => key === row.k);
        const rate = rateLimits.find(({ key }) => key === row.k);
        const open = rate && waitUs(Number(row.debt_us ?? 0), rate) > 0 ? 0 : 1000;

        return /** @type {[string, number]} */ ([String(row.k), limit ? limit.max - Number(row.held) : open]);
    }).filter(([, room]) => room > 0));
}

/**
 * The next keys with lines, and those of them with room (postgres_turns.js).
 * @param {Executor} executor
 * @param {string} p
 * @param {string} after
 * @param {readonly string[]} [lanes] Only the lines of these lanes, if they are not paused: a turn starts no other.
 *     None: of all lanes, for a process without turns.
 * @returns {Promise<{ room: string[], last: string | null, any: boolean }>}
 */
export async function lookAtLines(executor, p, after, lanes = []) {
    const rows = await executor.query(`/* turn:look */
        SELECT blocked_on, lane FROM ${p}jobs FORCE INDEX (${p}jobs_places)
         WHERE blocked_on > ?${lanes.length ? ` AND lane IN (${placeholders(lanes.length)})` : ''}
         GROUP BY blocked_on, lane HAVING lane NOT IN (SELECT lane FROM ${p}paused_lanes) LIMIT ${LOOK_KEYS}
    `, [after, ...lanes]);
    const keys = distinct(rows.map(row => String(row.blocked_on)));

    return {
        room: keys.length ? [...(await roomsOf(executor, p, keys, lanes)).keys()] : [],
        last: rows.length >= LOOK_KEYS ? /** @type {string} */ (keys.at(-1)) : null,
        any: keys.length > 0,
    };
}

/**
 * Of keys whose lines got jobs: those with room now.
 * @param {Executor} executor
 * @param {string} p
 * @param {readonly { key: string }[]} lines
 * @returns {Promise<string[]>}
 */
export async function openLines(executor, p, lines) {
    return [...(await roomsOf(executor, p, lines.map(({ key }) => key))).keys()];
}

/**
 * The keys that a lane without turns waits for: only these are for the unblocks. A job at its home is `blocked`: an
 * unblock would make it ready, and the next turn would bring it home again.
 * @param {Executor} executor
 * @param {string} p
 * @param {readonly string[]} keys
 * @param {readonly string[]} turnLanes
 * @returns {Promise<string[]>}
 */
export async function keysBeside(executor, p, keys, turnLanes) {
    if (!turnLanes.length || !keys.length) {
        return [...keys];
    }

    return distinct((await executor.query(`/* turn:beside */
        SELECT blocked_on, lane FROM ${p}jobs FORCE INDEX (${p}jobs_places) WHERE blocked_on IN (${placeholders(keys.length)})
         GROUP BY blocked_on, lane
    `, keys)).filter(row => !turnLanes.includes(String(row.lane))).map(row => String(row.blocked_on)));
}

/**
 * The unblock of the lanes with limits only, in a process with turns: the lines of the turns stay. The jobs without a
 * group of other lanes, each lane by its own range of the index, however long the lines of the turns are.
 * @param {Executor} executor
 * @param {string} p
 * @param {readonly string[]} keys
 * @param {{ turnLanes: readonly string[],
 *     inTransaction: (func: (executor: Executor) => Promise<string[]>) => Promise<string[]> }} options
 * @returns {Promise<string[]>} The lanes of the jobs that it made pending.
 */
export async function unblockBeside(executor, p, keys, { turnLanes, inTransaction }) {
    const lines = (await executor.query(`/* turn:beside */
        SELECT DISTINCT blocked_on, lane FROM ${p}jobs FORCE INDEX (${p}jobs_places) WHERE blocked_on IN (${placeholders(keys.length)})
    `, keys)).map(row => ({ key: String(row.blocked_on), lane: String(row.lane) })).filter(({ lane }) => !turnLanes.includes(lane));

    if (!lines.length) {
        return [];
    }

    const rooms = await roomsOf(executor, p, lines.map(({ key }) => key));
    const open = lines.filter(({ key }) => rooms.has(key));

    if (!open.length) {
        return [];
    }

    const rows = await executor.query(open.map(() => `(
        SELECT j.id, j.lane, j.blocked_on, ${epochUs('j.run_at')} AS at
          FROM ${p}jobs j FORCE INDEX (${p}jobs_places)
         WHERE j.blocked_on = ? AND j.lane = ? AND j.fair_group IS NULL AND j.status = 'blocked' AND ${notPaused(p, 'j.lane')}
         ORDER BY j.run_at, j.id LIMIT ?)`).join(' UNION ALL '),
    open.flatMap(({ key, lane }) => [key, lane, rooms.get(key)]));
    /** @type {Map<string, number>} */
    const used = new Map();
    const picked = rows.toSorted((a, b) => Number(a.at) - Number(b.at)).filter((row) => {
        const key = String(row.blocked_on);

        used.set(key, (used.get(key) ?? 0) + 1);

        return Number(used.get(key)) <= Number(rooms.get(key));
    }).map(row => String(row.id));

    if (!picked.length) {
        return [];
    }

    // Locked by primary key: a lock through the index of the places, and one of an older version through jobs_blocked,
    // wait for each other's entries
    return inTransaction(async (transaction) => {
        const locked = await transaction.query(`
            SELECT j.id, j.lane FROM ${p}jobs j FORCE INDEX (PRIMARY)
             WHERE j.id IN (${placeholders(picked.length)}) AND j.status = 'blocked' FOR UPDATE SKIP LOCKED
        `, picked);

        if (locked.length) {
            await transaction.run(`
                UPDATE ${p}jobs SET status = 'pending', blocked_on = NULL, updated_at = ${NOW}
                 WHERE id IN (${placeholders(locked.length)}) AND status = 'blocked'
            `, locked.map(row => String(row.id)));
        }

        return distinct(locked.map(row => String(row.lane)));
    });
}

// ---- The turn ----

/** Ends the transaction of a turn that writes nothing: a commit would wait for the disk with the rows held */
class NothingToWriteError extends Error {
    constructor() {
        super('sqlane: a turn with nothing to write');
        this.name = 'NothingToWriteError';
    }
}

/**
 * A turn (store.js, `takeTurn`).
 * @param {import('../types.js').Adapter<any>} adapter
 * @param {string} p
 * @param {import('./store.js').TakeTurnParams} params
 * @param {{ memory: TurnMemory, release: (ids: readonly string[], lockToken: string) => Promise<void> }} context
 *     `release` puts started jobs back whose payloads could not be read.
 * @returns {Promise<import('./store.js').TurnTaken>}
 */
export async function takeTurn(adapter, p, params, { memory, release }) {
    const { lanes, keys, create, want, wide, placesOf, choose, start, ...owner } = params;
    // One request per lane, as the choice of the places wants it: its pointer
    const readyAfter = placesOf(new Map()).find(({ key }) => key === '')?.after ?? '';
    const [scout, ready] = await Promise.all([
        scoutTurn(adapter.queue, p, { lanes, keys, memory }),
        readReady(adapter.queue, p, { lanes, after: readyAfter, want, wide, memory }),
    ]);
    const missing = create.filter(key => !scout.rows.has(key));

    if (missing.length) {
        await createTurns(adapter.queue, p, missing);
    }

    const rateKeys = keys.filter(isRateKey);
    const rowKeys = keys.filter(key => scout.rows.has(key) || create.includes(key));
    /** @type {TurnView | undefined} */
    let view;
    /** @type {TurnChoice | undefined} */
    let choice;
    /** @type {string[]} */
    let ids = [];
    const nothing = new NothingToWriteError();

    const turn = async (/** @type {Executor} */ executor, /** @type {boolean} */ withRows) => {
        let { rows, debts, nowMs } = withRows
            ? await lockTurns(executor, p, rowKeys, rateKeys)
            : { rows: /** @type {Map<string, HeldKey>} */ (new Map()), debts: new Map(), nowMs: null };
        const noRow = withRows ? rateKeys.filter(key => !debts.has(key)) : [];

        if (noRow.length) {
            // Another claim may have created it, and taken quota, while this one waited: read again
            await createRates(executor, p, noRow);
            ({ rows, debts, nowMs } = await lockTurns(executor, p, rowKeys, rateKeys));
        }

        const held = new Map([...rows].map(([key, { slots }]) => [key, slots]));
        const requests = placesOf(new Map([...rows].map(([key, { row }]) => [key, row])));

        view = await readView(executor, p, { lanes, keys, want, wide, requests, scout, ready, held, debts, memory });
        view.lanes = [...rows.values()].flatMap(row => row.lanes);

        const { choice: chose, waits } = choose(view);

        choice = chose;

        return { waits, chose, held, nowMs: nowMs ?? scout.nowMs(), rows: new Set(rows.keys()) };
    };
    const write = async (
        /** @type {Executor} */ executor,
        /** @type {Awaited<ReturnType<typeof turn>>} */ { waits, chose, held, nowMs, rows },
    ) => {
        if (waits.length) {
            await writeWaits(executor, p, waits);
        }

        if (chose.chosen.length) {
            ids = await startJobs(executor, p, { choice: chose, held, rows, nowMs, ...owner });
        }

        // With pointers to write, the start of the jobs wrote them
        const keeps = ids.length && [...chose.lastGroups.keys()].some(key => rows.has(key)) ? [] : [...chose.keeps];

        if (keeps.length) {
            await executor.run(`/* turn:keep */
                UPDATE ${p}limit_turns SET kept_until = ${NOW_US} + INTERVAL ${KEEP_MS * 1000} MICROSECOND
                 WHERE limit_key IN (${placeholders(keeps.length)})
            `, keeps);
        }

        if (!waits.length && !ids.length && !keeps.length) {
            throw nothing;
        }
    };

    // All full, and no lane beside that takes turns there: nothing can start, so the rows are not waited for. The next
    // end of a job is a turn of its process
    const isFull = rowKeys.length > 0
        && rowKeys.every(key => !missing.includes(key) && isFullFor(key, { lanes, scout, memory }));

    /** @type {StartableJob[]} */
    let jobs = [];
    const started = async () => {
        try {
            return await readStarted(adapter.queue, p, {
                ids, chosen: /** @type {TurnChoice} */ (choice).chosen, lockToken: owner.lockToken,
            });
        } catch (error) {
            await release(ids, owner.lockToken);
            throw error;
        }
    };

    try {
        if (!isFull && (rowKeys.length || rateKeys.length)) {
            jobs = await holdingRows(adapter, async executor => write(executor, await turn(executor, true)), started);
        } else {
            // Full keys: their rows are not held, so no job of them starts
            const result = await turn(adapter.queue, false);

            if (result.chose.chosen.length) {
                await adapter.queueTransaction(executor => write(executor, result));
                jobs = await started();
            }
        }
    } catch (error) {
        if (error !== nothing) {
            throw error;
        }
    }

    start?.(jobs);

    const chose = /** @type {TurnChoice} */ (choice);
    const moved = chose.moves.length ? await moveJobs(adapter, p, chose.moves) : 0;
    const lines = moved ? chose.moves.filter(move => !move.home) : [];

    return {
        view: /** @type {TurnView} */ (view), jobs, moved,
        open: lines.length ? await openLines(adapter.queue, p, lines) : [],
    };
}

/**
 * @param {string} key
 * @param {{ lanes: readonly string[], scout: Scout, memory: TurnMemory }} context
 * @returns {boolean} The key has no free slot, by the last job seen with it, and only these lanes wait for it. If the
 *     max of its jobs has changed, a look at the lines finds it.
 */
function isFullFor(key, { lanes, scout, memory }) {
    const state = isRateKey(key) ? null : roomOf(key, memory, { held: scout.held.get(key) ?? 0, debtUs: 0 });

    return state !== null && state.room <= 0 && [...scout.lanesOf.get(key) ?? []].every(lane => lanes.includes(lane));
}

/**
 * Reads the asked places with room, and makes the view of the turn.
 * @param {Executor} executor
 * @param {string} p
 * @param {{ lanes: readonly string[], keys: readonly string[], want: number, wide: boolean,
 *     requests: readonly PlaceRequest[], scout: Scout, ready: Map<string, PlaceRead>,
 *     held: Map<string, Map<number, boolean>>, debts: Map<string, number>, memory: TurnMemory }} params
 * @returns {Promise<TurnView>}
 */
async function readView(executor, p, { lanes, keys, want, wide, requests, scout, ready, held, debts, memory }) {
    const heldOf = (/** @type {string} */ key) => [...held.get(key)?.values() ?? []].filter(Boolean).length;
    const stateOf = (/** @type {string} */ key) => ({
        held: held.has(key) ? heldOf(key) : scout.held.get(key) ?? 0,
        debtUs: debts.get(key) ?? 0,
    });
    // A home is one place here: its jobs are blocked. Its other request stays empty
    const asked = requests.filter(({ key, lane, status }) => key !== '' && status === 'blocked' && !scout.paused.has(lane)
        && scout.lanesOf.get(key)?.has(lane));
    const reads = await readPlaces(executor, p, asked.map((request) => {
        const room = Math.min(want, roomOf(request.key, memory, stateOf(request.key))?.room ?? want);

        // Full, by the last job seen: its first job alone tells whether the max has changed
        return { request, room, need: room > 0 ? room + EXTRA_OF_KEY + (wide ? WIDE : 0) : 1 };
    }), memory);
    const readyReads = lanes.filter(lane => !scout.paused.has(lane)).flatMap(lane => ready.get(lane) ?? []);
    const lines = await readOtherKeys(executor, p, { lanes, reads: [...reads.values(), ...readyReads], held });
    /** @type {number[]} */
    const waitsUs = [];
    const places = requests.map((request) => {
        const read = request.key === '' ? readyReads.find(({ request: { lane } }) => lane === request.lane) : reads.get(request);

        if (!read || !read.jobs.length) {
            return { ...request, exists: false, room: request.key === '' && !scout.paused.has(request.lane) ? want : 0, cut: false, depth: 1, jobs: [] };
        }

        const { depth } = read;
        const cut = read.isShort;

        if (request.key === '') {
            return { ...request, exists: true, room: want, cut, depth, jobs: read.jobs };
        }

        // By its first job, as the read before the rows cannot know it
        const [first] = read.jobs;
        const limit = first.limits.find(({ key }) => key === request.key);
        const rate = first.rateLimits.find(({ key }) => key === request.key);
        const wait = rate ? waitUs(debts.get(request.key) ?? 0, rate) : 0;
        const quota = wait > 0 ? 0 : 1000;
        const room = limit ? limit.max - heldOf(request.key) : quota;

        if (wait > 0) {
            waitsUs.push(wait);
        }

        return { ...request, exists: true, room, cut, depth, jobs: room > 0 ? read.jobs : [] };
    });
    const homes = [...memory.homes].filter(key => !keys.includes(key)).map(key => ({
        key, lanes: lanes.filter(lane => !scout.paused.has(lane) && scout.lanesOf.get(key)?.has(lane)),
    }));
    /** @type {string[]} */
    const openHomes = [];
    let fullHomes = false;

    for (const { key, lanes: own } of homes) {
        const state = roomOf(key, memory, { held: scout.held.get(key) ?? 0, debtUs: scout.debts.get(key) ?? 0 });

        if (scout.newHomes.has(key) || (own.length && (!state || state.room > 0))) {
            openHomes.push(key);
        } else if (own.length) {
            fullHomes = true;

            if (state?.waitUs) {
                waitsUs.push(state.waitUs);
            }
        }
    }

    return {
        places,
        held: new Map([...held].map(([key, slots]) => [
            key, new Set([...slots].filter(([, isHeld]) => isHeld).map(([slot]) => slot)),
        ])),
        debts,
        lines,
        openHomes,
        fullHomes,
        waitMs: waitsUs.length ? Math.ceil(Math.min(...waitsUs) / 1000) : null,
        others: keys.flatMap(key => [...scout.lanesOf.get(key) ?? []].map(lane => ({ key, lane })))
            .filter(({ lane }) => !lanes.includes(lane)),
        lanes: [],
        blocked: scout.blocked,
        nextDelayMs: scout.nextDelayMs,
    };
}
