// The statements of a turn on MySQL and MariaDB (turns.js; what MariaDB writes differently: mariadb_turns.js). The
// places (limit_turns.js) by the columns of the job: ready is pending; at home and in a line are one place, `blocked`
// with `blocked_on` = the key, at home from its enqueue. So the ready jobs are exactly the pending ones of the lane, on
// the index of the fair groups, and one index serves all the keys:
// `<p>jobs_places (blocked_on, lane, fair_group, run_at, id)`. It has no status: a job that never waits for a key adds
// its entry at the enqueue, and no change of its status moves it.
//
// The rows of the keys (`<p>limit_turns`, `<p>rate_limits`) are held from their read until the commit. MySQL has no
// statement that does it all, so what needs no row is read before: the ready jobs, the homes, the lanes beside.
import { incrementsOf, waitUs } from '../gcra.js';
import { homeOf, isHome, keptJobs } from '../limit_turns.js';
import { isRateKey } from '../rate_keys.js';
import { deleteIdleRows } from './mysql_worker.js';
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
/** The jobs that one statement moves of a group at most. The caller bounds them all */
const MOVE_BATCH = 1000;
/** The keys with lines that one look checks */
const LOOK_KEYS = 2000;
/** The rows of the keys, in whole seconds: how long a turn waits for them, how long a silent process holds them */
const ROW_WAIT_S = 1;
const ROW_HOLD_S = 2;
/** What a process remembers of the keys, at most: it only saves reads */
const MAX_REMEMBERED = 10_000;
/** The groups of a place that a process knows by name: the reads go from one to the next */
const MAX_KNOWN_GROUPS = 1000;
/** Above it, a read of so many groups is one walk over the index */
const MAX_STEPS = 64;
/** A place with more groups than it knows is asked again after this */
const LEARN_AGAIN_MS = 30_000;
/** The group of the jobs without one: after the others (printable ASCII) */
const NO_GROUP = '\u007F';

/**
 * For the slots, the lanes and the debts of a key. These tables are empty most of the time, and so say their
 * statistics: without the hint, MySQL then reads all slots for each key, however many there are by now.
 */
const BY_KEY = 'FORCE INDEX (PRIMARY)';
const NOW = 'UTC_TIMESTAMP(3)';
const NOW_US = 'UTC_TIMESTAMP(6)';
/** At the lock of a job `j` that was read before: meanwhile it may have run, failed, and wait for its retry */
const STILL_DUE = `j.status IN ('pending', 'blocked') AND j.run_at <= ${NOW}`;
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
export const JOB_COLUMNS = `j.id, ${epochUs('j.run_at')} DIV 1000 AS at, ${limitsText('limit_keys')} AS limit_keys,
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
 * @property {Map<string, KnownGroups>} groups Of a place (`placeName`).
 * @property {Set<string>} toLearn The places of keys with more groups than a turn reads: the next scout learns them.
 * @property {Map<string, Set<string>>} lanes Of the keys with several lanes: them.
 * @property {ReadonlyMap<string, number>} maxes The greatest max of keys whose jobs have several (store.js).
 */

/**
 * @typedef {{ names: string[] | null, at: number }} KnownGroups `names`: all groups of the place, sorted; the reads
 *     keep them right. Null: more than MAX_KNOWN_GROUPS. `at`: when that was seen.
 */

/**
 * @param {ReadonlyMap<string, number>} [maxes]
 * @returns {TurnMemory}
 */
export const createTurnMemory = (maxes = new Map()) => ({
    homes: new Set(), steps: new Set(['']), limits: new Map(), groups: new Map(),
    toLearn: new Set(), lanes: new Map(), maxes,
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

/**
 * @typedef {{ memory: TurnMemory, sql: TurnSql, passed?: readonly string[] }} TurnContext `passed`: jobs to read past.
 */

// ---- The transaction ----

/**
 * @param {string} idle The variable that ends a silent session.
 * @param {string} isolation The variable of the isolation level.
 * @returns {{ on: string, off: string, isolation: string }} `on`: bounds the waits of the session, and remembers them.
 *     `isolation`: for `on`, READ COMMITTED for the next transaction only. `off`: gives the values back.
 */
export const limitsOfTime = (idle, isolation) => ({
    on: `/* turn:limits */ SET @sqlane_idle = @@SESSION.${idle}, @sqlane_wait = @@SESSION.innodb_lock_wait_timeout,
    SESSION ${idle} = ${ROW_HOLD_S}, SESSION innodb_lock_wait_timeout = ${ROW_WAIT_S}`,
    isolation: `, @@${isolation} = 'READ-COMMITTED'`,
    off: `/* turn:limits_off */ SET SESSION ${idle} = @sqlane_idle, SESSION innodb_lock_wait_timeout = @sqlane_wait`,
});

/**
 * What a place asks of its groups. The conditions name no table; `alias` puts one before each column.
 * @typedef {object} GroupJobs
 * @property {number} n
 * @property {string} groups A SELECT of the groups as `grp`.
 * @property {readonly unknown[]} groupsParams
 * @property {string} table `<p>jobs`
 * @property {string} index
 * @property {(alias: string) => string} place The condition of the place and of its due jobs.
 * @property {readonly unknown[]} placeParams
 * @property {number} depth The most jobs of a group.
 */

/**
 * The statements that MySQL and MariaDB write differently (mariadb_turns.js).
 * @typedef {object} TurnSql
 * @property {{ on: string, off: string, isolation: string }} limits
 * @property {(place: GroupJobs) => { sql: string, params: unknown[] }} jobsOfGroups The oldest jobs of each group: `n`,
 *     `grp`, and JOB_COLUMNS.
 * @property {string} newRow After the VALUES of an upsert.
 * @property {(column: string) => string} newValue In its ON DUPLICATE KEY UPDATE.
 */

/** @type {TurnSql} */
export const MYSQL = {
    limits: limitsOfTime('wait_timeout', 'transaction_isolation'),
    jobsOfGroups: ({ n, groups, groupsParams, table, index, place, placeParams, depth }) => ({
        sql: `SELECT ${n} AS n, g.grp, d.*, NULL AS s FROM (${groups}) AS g JOIN LATERAL (
                 SELECT ${JOB_COLUMNS} FROM ${table} j FORCE INDEX (${index})
                  WHERE ${place('j.')} AND j.fair_group = g.grp ORDER BY j.fair_group, j.run_at, j.id LIMIT ${depth}
             ) AS d ON TRUE`,
        params: [...groupsParams, ...placeParams],
    }),
    newRow: ' AS new',
    newValue: column => `new.${column}`,
};

/**
 * A transaction that holds the rows of keys: a process that stops in it loses them after `ROW_HOLD_S`. The limits are
 * session variables: they get their values back after the commit, on the same connection. A connection that cannot
 * take them back is broken, and its pool drops it. The isolation is that of the next transaction only.
 * @template T, R
 * @param {import('../types.js').Adapter<any>} adapter
 * @param {(executor: Executor) => Promise<T>} func
 * @param {(result: T) => Promise<R>} then At once after the commit, beside the end of the limits: on another
 *     connection, or on this one once it is free.
 * @param {TurnSql} [sql]
 * @returns {Promise<R>}
 */
async function holdingRows(adapter, func, then, { limits } = MYSQL) {
    if (adapter.transactionalConnection) {
        // No connection outside a transaction (Prisma): the limits end before its commit
        return then(await adapter.queueTransaction(async (executor) => {
            await executor.run(limits.on, []);

            try {
                return await func(executor);
            } finally {
                await executor.run(limits.off, []);
            }
        }));
    }

    /** @type {Promise<R> | undefined} */
    let after;

    await adapter.withConnection(async (executor) => {
        await executor.run(`${limits.on}${limits.isolation}`, []);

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
            await executor.run(limits.off, []).catch(() => {});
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
 * @property {ReadonlySet<string>} newHomes Homes that no turn here had seen: their lanes and slots were not read.
 * @property {() => number} nowMs The time of the database.
 */

/**
 * @param {Executor} executor
 * @param {string} p
 * @param {{ lanes: readonly string[], keys: readonly string[], memory: TurnMemory }} params
 * @returns {Promise<Scout>}
 */
async function scoutTurn(executor, p, { lanes, keys, memory }) {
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
        // The next key after each known one: the homes, without a step for each `name:value`
        ...[...memory.steps].map(nextKey),
    ];
    const seen = [...keys, ...homes];
    const lanesRead = lanesOfKeys(p, seen, memory);

    reads.push(...lanesRead.parts);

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
            sql: `SELECT 'held', s.limit_key, COUNT(*) FROM ${p}concurrency_slots s ${BY_KEY}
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
        newHomes: new Set(), nowMs: () => Date.now(),
    };
    /** @type {string[]} */
    let nextKeys = [];

    const rows = await run(reads);

    for (const row of rows) {
        const a = String(row.a);

        if (row.kind === 'now') {
            const offset = Number(row.b) - performance.now();

            scout.nowMs = () => Math.floor(offset + performance.now());
        } else if (row.kind === 'paused') {
            scout.paused.add(a);
        } else if (row.kind === 'key') {
            nextKeys.push(a);
        } else if (row.kind === 'row') {
            scout.rows.add(a);
        } else if (row.kind === 'held' || row.kind === 'debt') {
            (row.kind === 'held' ? scout.held : scout.debts).set(a, Number(row.b));
        }
    }

    scout.blocked = nextKeys.length > 0;
    scout.lanesOf = await lanesRead.finish(rows, run);

    // Each new key shows the next one: to the last home at the first turn, no statement later
    for (let news = noteKeys(memory, nextKeys); news.steps.length; news = noteKeys(memory, nextKeys)) {
        scout.newHomes = new Set([...scout.newHomes, ...news.homes]);
        // oxlint-disable-next-line no-await-in-loop -- a step after the other
        nextKeys = (await run(news.steps.map(nextKey))).map(row => String(row.a));
    }

    return scout;
}

/** @typedef {{ sql: string, params: unknown[] }} Part A SELECT of `kind`, `a`, `b`, for a UNION ALL. */

/**
 * The lanes with jobs in the places of keys. Not a GROUP BY: with bad statistics, such as many keys with one job each,
 * MySQL and MariaDB read every entry of the key for it. The first and the last entry of a key are enough if they are of
 * one lane. Else a step from lane to lane, from those known.
 * @param {string} p
 * @param {readonly string[]} keys
 * @param {TurnMemory} memory
 * @returns {{ parts: Part[], finish: (rows: readonly Record<string, unknown>[],
 *     run: (parts: Part[]) => Promise<readonly Record<string, unknown>[]>) => Promise<Map<string, Set<string>>> }}
 *     `finish` takes the rows of the parts, and reads what is missing.
 */
function lanesOfKeys(p, keys, memory) {
    const places = `${p}jobs o FORCE INDEX (${p}jobs_places)`;
    const several = keys.filter(key => memory.lanes.has(key));
    const others = keys.filter(key => !memory.lanes.has(key));
    const end = (/** @type {string} */ order) => `(SELECT o.lane FROM ${places} WHERE o.blocked_on = k.k
        ORDER BY ${['blocked_on', 'lane', 'fair_group', 'run_at', 'id'].map(column => `o.${column}${order}`).join(', ')} LIMIT 1)`;
    const step = (/** @type {string} */ key, /** @type {string} */ after) => ({
        sql: `SELECT 'lane' AS kind, o.blocked_on AS a, o.lane AS b FROM ${places}
               WHERE o.blocked_on = ? AND o.lane > ? ORDER BY o.blocked_on, o.lane LIMIT 1`,
        params: [key, after],
    });

    return {
        parts: [
            ...others.length
                ? [{
                        sql: `SELECT 'ends' AS kind, k.k AS a, CONCAT(${end('')}, ' ', ${end(' DESC')}) AS b
                                FROM JSON_TABLE(?, '$[*]' COLUMNS (k ${ASCII_TEXT} PATH '$')) AS k`,
                        params: [JSON.stringify(others)],
                    }]
                : [],
            ...several.flatMap(key => ['', ...memory.lanes.get(key) ?? []].map(lane => step(key, lane))),
        ],
        finish: async (rows, run) => {
            /** @type {Map<string, Set<string>>} */
            const lanes = new Map();
            const known = new Map(several.map(key => [key, new Set(memory.lanes.get(key))]));
            /** @type {Part[]} */
            let steps = [];
            let found = rows.filter(({ kind }) => kind === 'lane');

            for (const row of rows.filter(({ kind, b }) => kind === 'ends' && b !== null)) {
                const key = String(row.a);
                const [first, last] = String(row.b).split(' ');

                if (first === last) {
                    lanes.set(key, new Set([first]));
                } else {
                    known.set(key, new Set());
                    steps.push(step(key, ''));
                }
            }

            do {
                for (const row of found) {
                    const key = String(row.a);
                    const lane = String(row.b);

                    lanes.set(key, (lanes.get(key) ?? new Set()).add(lane));

                    if (!known.get(key)?.has(lane)) {
                        known.get(key)?.add(lane);
                        steps.push(step(key, lane));
                    }
                }

                // oxlint-disable-next-line no-await-in-loop -- a step after the other
                found = steps.length ? [...await run(steps)] : [];
                steps = [];
            } while (found.length);

            for (const key of known.keys()) {
                const now = lanes.get(key);

                if (now && now.size > 1) {
                    remember(memory.lanes, key, now);
                } else {
                    memory.lanes.delete(key);
                }
            }

            return lanes;
        },
    };
}

/**
 * @param {Executor} executor
 * @param {string} p
 * @param {readonly string[]} keys
 * @param {TurnMemory} memory
 * @returns {Promise<{ key: string, lane: string }[]>} The lanes of the lines of the keys.
 */
export async function readLanes(executor, p, keys, memory) {
    const { parts, finish } = lanesOfKeys(p, keys, memory);
    const run = (/** @type {Part[]} */ some) => executor.query(
        `/* turn:beside */ ${some.map(({ sql }) => `(${sql})`).join(' UNION ALL ')}`, some.flatMap(({ params }) => params));

    return [...await finish(await run(parts), run)].flatMap(([key, lanes]) => [...lanes].map(lane => ({ key, lane })));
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
 * The jobs that another transaction holds, mostly none. One parameter, however many they are. An id may hold any
 * character of a dedupe key.
 * @param {readonly string[]} passed
 * @returns {{ sql: (alias: string) => string, params: string[] }} More conditions on a job.
 */
const notPassed = passed => (passed.length
    ? { sql: alias => ` AND NOT JSON_CONTAINS(?, JSON_QUOTE(${alias}id))`, params: [JSON.stringify(passed)] }
    : { sql: () => '', params: [] });

/**
 * The next groups of a place and their oldest jobs.
 * @param {string} p
 * @param {{ n: number, status: 'pending' | 'blocked', lane: string, key: string, after: string, need: number,
 *     depth: number }} place
 * @param {readonly string[]} passed
 * @param {TurnSql} sql
 * @returns {{ sql: string, params: unknown[] }} `n`, `grp`, and the columns of the job.
 */
function placeJobs(p, { n, status, lane, key, after, need, depth }, passed, { jobsOfGroups }) {
    const isReady = status === 'pending';
    const table = `${p}jobs`;
    const index = isReady ? `${p}jobs_status_lane_group` : `${p}jobs_places`;
    const where = `${isReady ? 'status = \'pending\'' : 'blocked_on = ?'} AND lane = ?`;
    const groupParams = isReady ? [lane] : [key, lane];
    const skip = notPassed(passed);
    const placeParams = [...groupParams, ...skip.params];
    // A job is blocked only once it is due
    const place = (/** @type {string} */ alias) => (isReady
        ? `${alias}status = 'pending' AND ${alias}lane = ? AND ${alias}run_at <= ${NOW}`
        : `${alias}blocked_on = ? AND ${alias}lane = ? AND ${alias}status = 'blocked'`) + skip.sql(alias);
    const groups = (/** @type {string} */ range) => `(SELECT fair_group AS grp FROM ${table} FORCE INDEX (${index})
        WHERE ${where} AND fair_group ${range}
        GROUP BY ${isReady ? 'status' : 'blocked_on'}, lane, fair_group${isReady ? ` HAVING MIN(run_at) <= ${NOW}` : ''} LIMIT ${need})`;
    const both = after !== '' && after !== NO_GROUP;
    const ofGroups = jobsOfGroups({
        n, table, index, place, placeParams, depth,
        groups: `SELECT grp FROM (${groups('> ?')}${both ? ` UNION ALL ${groups('<= ?')}` : ''}) AS u LIMIT ${need}`,
        groupsParams: [...groupParams, both ? after : '', ...both ? [...groupParams, after] : []],
    });

    return {
        sql: `(${ofGroups.sql}) UNION ALL (SELECT ${n}, NULL, d.*, NULL FROM (
                 SELECT ${JOB_COLUMNS} FROM ${table} j FORCE INDEX (${index})
                  WHERE ${place('j.')} AND j.fair_group IS NULL ORDER BY j.run_at, j.id LIMIT ${depth}
             ) AS d)`,
        params: [...ofGroups.params, ...placeParams],
    };
}

/**
 * @param {string} p
 * @param {{ n: number, lane: string }} place
 * @returns {{ sql: string, params: unknown[] }} A row with the columns of `placeJobs`, without a job: `at` is the delay
 *     of the next future job of the lane, in ms.
 */
const nextJobOf = (p, { n, lane }) => ({
    sql: `(SELECT ${n}, NULL, NULL, TIMESTAMPDIFF(MICROSECOND, ${NOW}, MIN(run_at)) DIV 1000, NULL, NULL, NULL, NULL
             FROM ${p}jobs FORCE INDEX (${p}jobs_status_lane_run_at)
            WHERE status = 'pending' AND lane = ? AND run_at > ${NOW})`,
    params: [lane],
});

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
 * @param {Record<string, unknown>} row
 * @param {string} lane
 * @returns {TurnJob}
 */
const turnJob = (row, lane) => ({
    ...limitsOf(row),
    id: String(row.id),
    lane,
    group: textOrNull(row.grp) ?? NO_GROUP,
    runAtMs: Number(row.at),
    behind: [],
});

/**
 * @typedef {{ request: PlaceRequest, groups: string[], jobs: TurnJob[], need: number, depth: number,
 *     isShort: boolean, nextDelayMs: number | null }} PlaceRead `isShort`: it has more groups than these.
 *     `nextDelayMs`: of the ready jobs, until the next future one of the lane.
 */

/**
 * @param {string} group
 * @param {string} after
 * @returns {string} Sorts the groups in turn: those after `after` first.
 */
const turnOf = (group, after) => `${group > after ? 0 : 1}${group}`;

/**
 * @param {{ lane: string, key: string }} place
 * @returns {string}
 */
const placeName = ({ lane, key }) => `${lane}\n${key}`;

/**
 * Where the reads of a place start: after the pointer, then after each known group in turn. The groups that came
 * meanwhile show up between them.
 * @param {readonly string[]} names All its known groups, sorted.
 * @param {string} after
 * @param {number} need The most groups.
 * @returns {{ starts: string[], isAll: boolean }}
 */
export function startsOf(names, after, need) {
    const at = names.findIndex(name => name > after);
    const later = at === -1 ? [] : names.slice(at);
    const sooner = at === -1 ? names : names.slice(0, at);
    const inTurn = [after, ...later, ...after === '' ? [] : ['', ...sooner.filter(name => name !== after)]];
    const starts = inTurn.slice(0, need + 1);

    return { starts, isAll: starts.length === inTurn.length };
}

/**
 * Corrects the known groups by what a read found after each start.
 * @param {string[]} names Changed.
 * @param {ReadonlyMap<string, string | null>} nextOf The next group after each start. Null: none.
 * @returns {boolean} A group is new: others may come right after it.
 */
export function correctGroups(names, nextOf) {
    let isNew = false;

    for (const [start, next] of nextOf) {
        const from = names.findIndex(name => name > start);

        if (from !== -1) {
            const to = next === null ? -1 : names.findIndex(name => name >= next);

            names.splice(from, (to === -1 ? names.length : to) - from);
        }

        if (next !== null && !names.includes(next)) {
            const at = names.findIndex(name => name > next);

            names.splice(at === -1 ? names.length : at, 0, next);
            isNew = true;
        }
    }

    return isNew;
}

/**
 * The next entries of the place of a key after each start: the next group and its oldest jobs. By the order of the
 * index alone, whatever the statistics say.
 * @param {string} p
 * @param {{ n: number, lane: string, key: string, starts: readonly string[], depth: number }} place
 * @param {readonly string[]} passed
 * @returns {{ sql: string, params: unknown[] }} `n`, `grp`, the columns of the job, and `s`: the start.
 */
function stepsOf(p, { n, lane, key, starts, depth }, passed) {
    const skip = notPassed(passed);
    // Short, as there is one for each group: the ids from the index, then all their rows
    const read = (/** @type {number} */ at, /** @type {string} */ group, /** @type {string} */ order) => `(SELECT ${at} AS s, id
        FROM ${p}jobs FORCE INDEX (${p}jobs_places) WHERE blocked_on = ? AND lane = ? AND fair_group ${group}${skip.sql('')} ORDER BY ${order} LIMIT ${depth})`;
    const inOrder = 'blocked_on, lane, fair_group, run_at, id';

    return {
        sql: `(SELECT ${n} AS n, j.fair_group AS grp, ${JOB_COLUMNS}, u.s FROM (
                 ${[...starts.map((_, at) => read(at, '> ?', inOrder)), read(-1, 'IS NULL', 'run_at, id')].join(' UNION ALL ')}
             ) AS u STRAIGHT_JOIN ${p}jobs j FORCE INDEX (PRIMARY) ON j.id = u.id WHERE j.status = 'blocked')`,
        params: [...starts.flatMap(start => [key, lane, start, ...skip.params]), key, lane, ...skip.params],
    };
}

/**
 * @param {Executor} executor
 * @param {string} p
 * @param {readonly { request: PlaceRequest, need: number, room: number }[]} wanted `need`: groups. `room`: jobs. Of the
 *     key, for all its lanes together.
 * @param {TurnContext} context
 * @returns {Promise<Map<PlaceRequest, PlaceRead>>}
 */
async function readPlaces(executor, p, wanted, { memory, passed = [], sql: dialectSql }) {
    /** @type {Map<PlaceRequest, PlaceRead>} */
    const reads = new Map();

    if (!wanted.length) {
        return reads;
    }

    const lanesOfKey = (/** @type {string} */ key) => wanted.filter(({ request }) => request.key === key).length;
    const places = wanted.map(({ request, need: needOfKey, room }, n) => {
        const lanes = lanesOfKey(request.key);
        const need = lanes === 1 || needOfKey === 1 ? needOfKey : Math.ceil(needOfKey / lanes) + EXTRA_BESIDE;
        const names = memory.groups.get(placeName(request))?.names ?? null;
        const groups = Math.min(names?.length ?? need, need);
        // One of each, if there are groups enough. Else two more than its part: others may have some
        const part = groups >= need ? 1 : Math.min(Math.ceil(room / Math.max(groups, 1)) + 2, JOBS_PER_GROUP);
        const depth = room > 0 ? part : 1;
        const after = request.after ?? '';
        const isStepped = request.status === 'blocked' && names !== null && need <= MAX_STEPS;

        return { ...request, n, after, need, depth, ...isStepped && startsOf(names, after, need) };
    });
    const parts = places.flatMap(({ starts, ...place }) => [
        starts ? stepsOf(p, { ...place, starts }, passed) : placeJobs(p, place, passed, dialectSql),
        // With the ready jobs, at one time: in a statement of its own, a job that gets due between them is in neither
        ...place.status === 'pending' ? [nextJobOf(p, place)] : [],
    ]);
    const rows = await executor.query(`/* turn:places */ ${parts.map(({ sql }) => sql).join(' UNION ALL ')}`,
        parts.flatMap(({ params }) => params));
    /** @type {Map<number, Record<string, unknown>[]>} */
    const rowsOf = new Map();

    /** @type {Map<number, number>} */
    const delays = new Map();

    for (const row of rows) {
        const n = Number(row.n);

        if (row.id !== null) {
            rowsOf.set(n, [...rowsOf.get(n) ?? [], row]);
        } else if (row.at !== null) {
            delays.set(n, Math.max(0, Number(row.at)));
        }
    }

    for (const [n, { request }] of wanted.entries()) {
        const { after, need, depth, starts, isAll } = places[n];
        // Two reads may find the same job
        const found = [...new Map((rowsOf.get(n) ?? []).map(row => [String(row.id), row])).values()];
        const all = distinct(found.map(row => textOrNull(row.grp) ?? NO_GROUP));
        const inTurn = all.toSorted((a, b) => (turnOf(a, after) < turnOf(b, after) ? -1 : 1));
        const groups = inTurn.slice(0, need);
        const taken = new Set(groups);
        const isShort = noteGroups(memory, request, {
            starts, isAll, groups: inTurn, rows: rowsOf.get(n) ?? [], hasEnough: inTurn.length >= need,
        });

        reads.set(request, {
            request, groups, need, depth, isShort, nextDelayMs: delays.get(n) ?? null,
            jobs: found.filter(row => taken.has(textOrNull(row.grp) ?? NO_GROUP))
                .map(row => turnJob(row, request.lane)),
        });
    }

    for (const job of [...reads.values()].flatMap(read => read.jobs)) {
        for (const limit of [...job.limits, ...job.rateLimits]) {
            remember(memory.limits, limit.key, limit);
        }
    }

    return reads;
}

/**
 * Remembers the groups of a place after its read.
 * @param {TurnMemory} memory
 * @param {PlaceRequest} request
 * @param {{ starts?: string[], isAll?: boolean, groups: readonly string[],
 *     rows: readonly Record<string, unknown>[], hasEnough: boolean }} read `starts`: of a read by steps.
 * @returns {boolean} The place has more groups than these.
 */
function noteGroups(memory, request, { starts, isAll = false, groups, rows, hasEnough }) {
    const name = placeName(request);
    const known = memory.groups.get(name);

    if (request.status === 'pending' && hasEnough) {
        memory.groups.delete(name);
    } else if (!starts || !known?.names) {
        if (!hasEnough) {
            remember(memory.groups, name, {
                names: groups.filter(group => group !== NO_GROUP).toSorted((a, b) => (a < b ? -1 : 1)), at: Date.now(),
            });
        } else if (request.status === 'blocked' && (!known || Date.now() - known.at > LEARN_AGAIN_MS)) {
            memory.toLearn.add(name);
        }
    }

    if (!starts || !known?.names) {
        return hasEnough;
    }

    /** @type {Map<string, string | null>} */
    const nextOf = new Map(starts.map(start => [start, null]));

    for (const row of rows) {
        const start = starts[Number(row.s)];

        const next = start === undefined ? null : nextOf.get(start) ?? null;

        if (start !== undefined && (next === null || String(row.grp) < next)) {
            nextOf.set(start, String(row.grp));
        }
    }

    const isNew = correctGroups(known.names, nextOf);

    if (known.names.length > MAX_KNOWN_GROUPS) {
        memory.groups.delete(name);
    }

    return !isAll || isNew || hasEnough;
}

/**
 * Learns the groups of the places that have more than a turn reads. Without a row held: with bad statistics, this reads
 * the whole place, once.
 * @param {Executor} executor
 * @param {string} p
 * @param {TurnMemory} memory
 * @returns {Promise<void>}
 */
async function learnGroups(executor, p, memory) {
    const names = [...memory.toLearn].slice(0, MAX_HOMES);

    memory.toLearn.clear();

    if (!names.length) {
        return;
    }

    const rows = await executor.query(`/* turn:learn */ ${names.map((_, n) => `(
        SELECT ${n} AS n, fair_group AS grp FROM ${p}jobs FORCE INDEX (${p}jobs_places)
         WHERE blocked_on = ? AND lane = ? AND fair_group > '' GROUP BY blocked_on, lane, fair_group LIMIT ${MAX_KNOWN_GROUPS + 1}
    )`).join(' UNION ALL ')}`, names.flatMap(name => name.split('\n').toReversed()));

    for (const [n, name] of names.entries()) {
        const groups = rows.filter(row => Number(row.n) === n).map(row => String(row.grp));

        remember(memory.groups, name, {
            names: groups.length > MAX_KNOWN_GROUPS ? null : groups.toSorted((a, b) => (a < b ? -1 : 1)),
            at: Date.now(),
        });
    }
}

/**
 * @param {string} key
 * @param {TurnMemory} memory
 * @param {{ held: number, debtUs: number }} state
 * @returns {{ room: number, waitUs: number | null } | null} By the last job seen with the key. Null: none seen.
 */
function roomOf(key, { limits, maxes }, { held, debtUs }) {
    const limit = limits.get(key);

    if (!limit) {
        return null;
    }

    if ('per_us' in limit) {
        const wait = waitUs(debtUs, limit);

        return { room: wait > 0 ? 0 : 1000, waitUs: wait > 0 ? wait : null };
    }

    return { room: Math.max(limit.max, maxes.get(key) ?? 0) - held, waitUs: null };
}

/**
 * The ready jobs of the lanes. Before the rows are held: a ready job that needs one goes to its home first.
 * @param {Executor} executor
 * @param {string} p
 * @param {{ lanes: readonly string[], after: string, want: number, wide: boolean, context: TurnContext }} params
 * @returns {Promise<Map<string, PlaceRead>>} By lane.
 */
async function readReady(executor, p, { lanes, after, want, wide, context }) {
    const reads = await readPlaces(executor, p, lanes.map(lane => ({
        request: { status: /** @type {const} */ ('pending'), lane, key: '', after },
        room: want,
        need: want + EXTRA_READY + (wide ? WIDE : 0),
    })), context);

    return new Map([...reads.values()].map(read => [read.request.lane, read]));
}

// ---- With the rows held ----

/**
 * @typedef {{ row: import('../limit_turns.js').KeyRow, slots: Map<number, boolean>,
 *     lanes: import('../limit_turns.js').LaneRow[] }} HeldKey `slots`: of the key; false: its linger ended.
 */

/**
 * Holds the rows of the keys, in their order, then those of the rate keys, which the claims of other lanes hold too.
 * And reads them with the slots and the waiting lanes of the keys. One statement: the derived table takes all the locks
 * before the subqueries open the read view. So they see what committed during its waits, and no lock meets a row that
 * is newer than an open view (an error 1020 on MariaDB). A SELECT for each key: of a list of them, MySQL reads all rows
 * of a small table, and waits for those of other keys. Both databases read a row by its key as a constant, in the
 * order of the statement.
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {readonly string[]} keys Sorted.
 * @param {readonly string[]} rateKeys Sorted.
 * @returns {Promise<{ rows: Map<string, HeldKey>, debts: Map<string, number>, nowMs: number | null }>} `debts`: of the
 *     rate keys that have a row. `nowMs`: the time of this read, after its waits. It is the start of the jobs: an
 *     earlier one would put more starts into a window than the quota.
 */
export async function lockTurns(executor, p, keys, rateKeys) {
    const locks = [
        ...keys.map(() => `(SELECT 'key' AS kind, limit_key, last_group, kept_until AS at, used_at, kept_for, kept_from, kept_seen_at
            FROM ${p}limit_turns
            WHERE limit_key = ? FOR UPDATE)`),
        ...rateKeys.map(() => `(SELECT 'rate' AS kind, limit_key, NULL AS last_group, tat AS at, NULL AS used_at, NULL AS kept_for,
            NULL AS kept_from, NULL AS kept_seen_at FROM ${p}rate_limits
            WHERE limit_key = ? FOR UPDATE)`),
    ];
    // UTC_TIMESTAMP is the start of the statement, before its waits: what passed since then comes on top
    const all = await executor.query(`/* turn:lock */
        SELECT t.kind, t.limit_key, t.last_group, ${epochUs('t.at')} AS at_us, ${epochUs('t.used_at')} AS used_us,
               t.kept_for, ${epochUs('t.kept_from')} AS from_us, ${epochUs('t.kept_seen_at')} AS seen_us,
               ${epochUs(NOW_US)} + TIMESTAMPDIFF(MICROSECOND, NOW(6), SYSDATE(6)) AS now_us,
               IF(t.kind = 'key', (SELECT JSON_ARRAYAGG(JSON_ARRAY(s.slot, ${HELD}))
                  FROM ${p}concurrency_slots s ${BY_KEY} WHERE s.limit_key = t.limit_key), NULL) AS slots,
               IF(t.kind = 'key', (
                   SELECT JSON_ARRAYAGG(JSON_ARRAY(l.lane, ${epochUs('l.waits_since')}, ${epochUs('l.seen_at')}))
                  FROM ${p}limit_lanes l ${BY_KEY} WHERE l.limit_key = t.limit_key), NULL) AS lanes
          FROM (${locks.join(' UNION ALL ')}) AS t
    `, [...keys, ...rateKeys]);
    const rows = all.filter(({ kind }) => kind === 'key');
    const last = all.at(-1);

    return {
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
                    usedMs: (nowUs - Number(row.used_us)) / 1000,
                    keep: (row.at_us ?? null) === null
                        ? null
                        : {
                                id: textOrNull(row.kept_for),
                                ms: (Number(row.at_us) - Number(row.from_us)) / 1000,
                                leftMs: (Number(row.at_us) - nowUs) / 1000,
                                seenMs: (nowUs - Number(row.seen_us)) / 1000,
                            },
                },
                slots: new Map((parsed(row.slots) ?? []).map((/** @type {[number, unknown]} */ [slot, held]) => (
                    [Number(slot), Boolean(Number(held))]))),
                lanes: (parsed(row.lanes) ?? []).map((/** @type {[string, number | null, number]} */ each) => ({
                    key,
                    lane: each[0],
                    since: each[1] === null ? null : Number(each[1]) / 1e6,
                    waitedMs: each[1] === null ? null : (nowUs - Number(each[1])) / 1000,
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
    await executor.run(`INSERT IGNORE INTO ${p}limit_turns (limit_key, used_at) VALUES ${placeholders(keys.length, `(?, ${NOW})`)}`, keys);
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
 * The other keys of the jobs that were read: their held slots, their debts, their lines (of the ready jobs), and
 * whether an older job of the group waits there (`TurnJob.behind`, written here).
 * @param {Executor} executor
 * @param {string} p
 * @param {{ lanes: readonly string[], reads: readonly { request: { key: string }, jobs: readonly TurnJob[] }[],
 *     held: Map<string, Map<number, boolean>>,
 *     debts: Map<string, number> }} params `held`, `debts`: of the keys whose rows are held. The others are added.
 * @returns {Promise<Set<string>>} The keys with a line.
 */
async function readOtherKeys(executor, p, { lanes, reads, held, debts }) {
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
            sql: `SELECT 'slot' AS kind, s.limit_key AS a, s.slot AS b, ${HELD} AS c FROM ${p}concurrency_slots s ${BY_KEY}
                   WHERE s.limit_key IN (${placeholders(slotKeys.length)})`,
            params: slotKeys,
        });
    }

    /** @type {string[]} */
    const rateKeys = distinct(jobs.flatMap(({ job }) => job.rateLimits.map(({ key }) => key)))
        .filter(key => !debts.has(key));

    if (rateKeys.length) {
        parts.push({
            sql: `SELECT 'debt' AS kind, r.limit_key AS a, GREATEST(TIMESTAMPDIFF(MICROSECOND, ${NOW_US}, r.tat), 0) AS b,
                         NULL AS c
                    FROM ${p}rate_limits r ${BY_KEY} WHERE r.limit_key IN (${placeholders(rateKeys.length)})`,
            params: rateKeys,
        });
    }

    if (lineKeys.length) {
        // A lookup for each lane and key, not a GROUP BY (`lanesOfKeys`)
        const hasLine = `(SELECT 1 FROM ${places} WHERE o.blocked_on = k.k AND o.lane = ? LIMIT 1) IS NOT NULL`;

        parts.push({
            sql: `SELECT 'line' AS kind, k.k AS a, NULL AS b, NULL AS c
                    FROM JSON_TABLE(?, '$[*]' COLUMNS (k ${ASCII_TEXT} PATH '$')) AS k WHERE ${lanes.map(() => hasLine).join(' OR ')}`,
            params: [JSON.stringify(lineKeys), ...lanes],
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
        } else if (row.kind === 'debt') {
            debts.set(String(row.a), Number(row.b));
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
 * @param {string} time
 * @param {number} ms
 * @returns {string}
 */
const timeFrom = (time, ms) => (ms === 0 ? time : `${time} + INTERVAL ${Math.round(ms) * 1000} MICROSECOND`);

/**
 * Writes how the lanes of this process wait for the keys, with their rows held.
 * @param {Executor} executor
 * @param {string} p
 * @param {readonly import('../limit_turns.js').LaneWait[]} waits
 * @param {TurnSql} sql
 * @returns {Promise<void>}
 */
async function writeWaits(executor, p, waits, { newRow, newValue }) {
    const sorted = waits.toSorted((a, b) => (`${a.key}\n${a.lane}` < `${b.key}\n${b.lane}` ? -1 : 1));
    const kept = sorted.filter(({ keep }) => keep);
    const keeps = kept.length ? `(l.limit_key, l.lane) IN (${placeholders(kept.length, '(?, ?)')})` : 'FALSE';
    const table = `${p}limit_lanes`;

    await executor.run(`/* turn:waits */
        INSERT INTO ${table} (limit_key, lane, waits_since, seen_at)
        VALUES ${sorted.map(({ sinceMs, seenMs }) => (
            `(?, ?, ${sinceMs === null ? 'NULL' : timeFrom(NOW_US, sinceMs)}, ${timeFrom(NOW, seenMs)})`)).join(', ')}${newRow}
        ON DUPLICATE KEY UPDATE
            waits_since = IF(${keeps.replaceAll('l.', `${table}.`)},
                             COALESCE(${table}.waits_since, ${newValue('waits_since')}), ${newValue('waits_since')}),
            seen_at = ${newValue('seen_at')}
    `, [...sorted.flatMap(({ key, lane }) => [key, lane]), ...kept.flatMap(({ key, lane }) => [key, lane])]);
}

const START_TIME = '\'1970-01-01\' + INTERVAL ? MICROSECOND';
const ASCII_PARAM = 'CAST(? AS CHAR(255) CHARACTER SET ascii) COLLATE ascii_bin';

/**
 * @param {number} count The keys whose kept slot was taken, as parameters, twice.
 * @returns {string} The assignments that end it, of `<p>limit_turns t`: the pause begins.
 */
const endKeeps = count => `t.kept_for = IF(t.limit_key IN (${placeholders(count)}), NULL, t.kept_for),
                  t.kept_until = IF(t.limit_key IN (${placeholders(count)}), LEAST(t.kept_until, ${NOW_US}), t.kept_until)`;

/**
 * Starts the chosen jobs that nobody took and that get all their slots, straight from their places, and moves the last
 * group of the held keys. The locks: the jobs (a locked one is skipped, never waited for), then the slots by key.
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {{ choice: TurnChoice, held: Map<string, Map<number, boolean>>, rows: ReadonlySet<string>, nowMs: number,
 *     lockToken: string, lockedBy: string, leaseMs: number }} params `rows`: the keys whose rows are held.
 * @returns {Promise<{ ids: string[], lost: string[] }>} The started jobs, and those whose slot another claim took. The
 *     others are held by a transaction.
 */
async function startJobs(executor, p, { choice, held, rows, nowMs, lockToken, lockedBy, leaseMs }) {
    const { chosen, lastGroups, usedKeeps } = choice;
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
    /** @type {string[]} */
    let lost = [];

    // The slots with the check of their jobs, in one statement: only with the row of their key held. Without it, two
    // processes that take slots of one key while they lock jobs deadlock (gap locks)
    const together = rows.size > 0 && chosen.every(job => job.limits.length);

    if (!together) {
        const locked = new Set((await executor.query(`/* turn:jobs */
            SELECT j.id FROM ${p}jobs j FORCE INDEX (PRIMARY)
             WHERE j.id IN (${placeholders(ids.length)}) AND ${STILL_DUE} FOR UPDATE SKIP LOCKED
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
             WHERE ${STILL_DUE}
               FOR UPDATE SKIP LOCKED
        `, [lockToken, nowMs * 1000, ...holds.flatMap(({ key, slot, id }) => [key, slot, id])]);
    }

    if (taken < holds.length) {
        ({ ids, lost } = await keepWhole(executor, p, { ids, holds, lockToken }));
    }

    // A rate key without a value may have no such row
    const pointers = [...lastGroups].filter(([key]) => rows.has(key));

    if (!ids.length) {
        return { ids, lost };
    }

    const set = `j.status = 'running', j.blocked_on = NULL, j.lock_token = ?, j.locked_by = ?,
               j.locked_until = ${NOW} + INTERVAL ? MICROSECOND, j.started_at = ${START_TIME}, j.timed_out_at = NULL,
               j.updated_at = ${NOW}`;
    const setParams = [lockToken, lockedBy, leaseMs * 1000, nowMs * 1000];
    const where = `j.id IN (${placeholders(ids.length)}) AND j.status IN ('pending', 'blocked')`;

    const startedIds = new Set(ids);
    const increments = [...incrementsOf(chosen.filter(job => startedIds.has(job.id)))];
    const used = [...usedKeeps].filter(key => rows.has(key));
    const written = distinct([...pointers.map(([key]) => key), ...used]);
    // Each row is written once, however many rows of the others it meets
    const tables = [
        ...written.length
            ? [{
                    from: `${p}limit_turns t FORCE INDEX (PRIMARY)`,
                    set: `t.last_group = ${pointers.length ? `CASE t.limit_key ${pointers.map(() => 'WHEN ? THEN ?').join(' ')} ELSE t.last_group END` : 't.last_group'},
                  t.used_at = ${NOW}${used.length ? `, ${endKeeps(used.length)}` : ''}`,
                    setParams: [...pointers.flat(), ...used, ...used],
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

    return { ids, lost };
}

/**
 * A slot of each key stays free for a job that needs several of them, from now on; or still, as this process could
 * start it. With their rows held, after the start of the jobs: that ends the kept slots that they took.
 * @param {Executor} executor
 * @param {string} p
 * @param {Pick<TurnChoice, 'keeps' | 'seenKeeps'>} choice
 * @returns {Promise<void>}
 */
async function keepSlots(executor, p, { keeps, seenKeeps }) {
    /** @type {Map<string, { id: string, ms: number, keys: string[] }>} */
    const byJob = new Map();
    const seen = [...seenKeeps].filter(key => !keeps.has(key));

    for (const [key, { id, ms }] of keeps) {
        byJob.set(id, { id, ms, keys: [...byJob.get(id)?.keys ?? [], key] });
    }

    // Nearly always one: all keys of a job keep their slot together
    for (const { id, ms, keys } of byJob.values()) {
        // oxlint-disable-next-line no-await-in-loop -- one connection
        await executor.run(`/* turn:keep */
            UPDATE ${p}limit_turns SET kept_for = ?, kept_from = ${NOW_US}, kept_seen_at = ${NOW_US},
                   kept_until = ${NOW_US} + INTERVAL ? MICROSECOND
             WHERE limit_key IN (${placeholders(keys.length)})
        `, [id, Math.round(ms * 1000), ...keys]);
    }

    if (seen.length) {
        await executor.run(`/* turn:keep */
            UPDATE ${p}limit_turns SET kept_seen_at = ${NOW_US} WHERE limit_key IN (${placeholders(seen.length)})
        `, seen);
    }
}

/**
 * @param {unknown} key
 * @param {unknown} slot
 * @returns {string}
 */
const slotOf = (key, slot) => `${key}\n${slot}`;

/**
 * Some slots were not taken: another transaction has the job, or a claim without the row of the key was first. A job
 * without all its slots does not start, and gives back those that it got.
 * @param {Executor} executor
 * @param {string} p
 * @param {{ ids: string[], holds: TurnChoice['holds'], lockToken: string }} params
 * @returns {Promise<{ ids: string[], lost: string[] }>} `ids`: the jobs with all their slots. `lost`: those with a slot
 *     that another claim has.
 */
async function keepWhole(executor, p, { ids, holds, lockToken }) {
    const isOurs = new Map((await executor.query(`/* turn:got */
        SELECT s.limit_key, s.slot, s.lock_token FROM ${p}concurrency_slots s FORCE INDEX (PRIMARY)
         WHERE (s.limit_key, s.slot) IN (${placeholders(holds.length, '(?, ?)')})
    `, holds.flatMap(({ key, slot }) => [key, slot]))).map(row => (
        [slotOf(row.limit_key, row.slot), row.lock_token === lockToken])));
    const missing = holds.filter(({ key, slot }) => !isOurs.get(slotOf(key, slot)));
    const broken = new Set(missing.map(({ id }) => id));
    const partial = holds.filter(({ key, slot, id }) => broken.has(id) && isOurs.get(slotOf(key, slot)));

    if (partial.length) {
        await executor.run(`/* turn:partial */
            DELETE s FROM ${p}concurrency_slots s FORCE INDEX (PRIMARY)
             WHERE (s.limit_key, s.slot) IN (${placeholders(partial.length, '(?, ?)')}) AND s.lock_token = ?
        `, [...partial.flatMap(({ key, slot }) => [key, slot]), lockToken]);
    }

    return {
        ids: ids.filter(id => !broken.has(id)),
        lost: distinct(missing.filter(({ key, slot }) => isOurs.has(slotOf(key, slot))).map(({ id }) => id)),
    };
}

/**
 * The started jobs with their payloads: after the commit, they are this turn's alone.
 * @param {Executor} executor
 * @param {string} p
 * @param {{ ids: readonly string[], choice: TurnChoice, lockToken: string }} params
 * @returns {Promise<StartableJob[]>} The oldest first. Their limits name their slots: the completion deletes these by
 *     primary key.
 */
async function readStarted(executor, p, { ids, choice, lockToken }) {
    if (!ids.length) {
        return [];
    }

    const slots = new Map(choice.holds.map(({ key, slot, id }) => [`${id}\n${key}`, slot]));
    const limits = new Map(choice.chosen.map(job => [job.id, {
        limits: job.limits.map(limit => ({ ...limit, slot: slots.get(`${job.id}\n${limit.key}`) })),
        rateLimits: job.rateLimits,
    }]));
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
    const rows = await adapter.queue.query(`/* turn:to_move */ ${moves.map(({ place, group, most }, n) => {
        const index = place === '' ? 'jobs_status_lane_group' : 'jobs_places';

        return `(SELECT ${n} AS n, j.id, CAST(j.limit_keys AS CHAR) AS limit_keys, CAST(j.rate_limits AS CHAR) AS rates
                   FROM ${p}jobs j FORCE INDEX (${p}${index})
                  WHERE ${place === '' ? `j.status = 'pending' AND j.run_at <= ${NOW}` : 'j.blocked_on = ?'} AND j.lane = ?
                    AND j.fair_group ${group === NO_GROUP ? 'IS NULL' : '= ?'}
                  ORDER BY ${group === NO_GROUP ? '' : 'j.fair_group, '}j.run_at, j.id LIMIT ${Math.min(most, MOVE_BATCH)})`;
    }).join(' UNION ALL ')}`, moves.flatMap(({ place, lane, group }) => [
        ...place === '' ? [] : [place], lane, ...group === NO_GROUP ? [] : [group],
    ]));
    /** @type {Map<string, string>} */
    const keyOf = new Map();

    /** @type {Set<number>} The moves with a job behind that does not have the key */
    const shows = new Set();

    // From the youngest: a job goes there only once it is known whether it hides one
    for (const row of rows.toReversed()) {
        const { key, hidden = false } = moves[Number(row.n)];
        const rates = (parsed(row.rates) ?? []).map((/** @type {{ key: string }} */ rate) => rate.key);
        const keys = [...parsed(row.limit_keys) ?? [], ...rates];

        if (!keys.includes(key)) {
            shows.add(Number(row.n));
        } else if (!hidden || shows.has(Number(row.n))) {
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
             WHERE j.id IN (${placeholders(ids.length)}) AND ${STILL_DUE} FOR UPDATE SKIP LOCKED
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
               (SELECT COUNT(*) FROM ${p}concurrency_slots s ${BY_KEY} WHERE s.limit_key = x.k AND ${HELD}) AS held,
               (SELECT GREATEST(TIMESTAMPDIFF(MICROSECOND, ${NOW_US}, r.tat), 0) FROM ${p}rate_limits r ${BY_KEY} WHERE r.limit_key = x.k) AS debt_us
          FROM (
              SELECT g.k, (SELECT o.id FROM ${p}jobs o FORCE INDEX (${p}jobs_places) WHERE o.blocked_on = g.k${lanes.length ? ` AND o.lane IN (${placeholders(lanes.length)})` : ''}
                            ORDER BY o.blocked_on, o.lane, o.fair_group, o.run_at, o.id LIMIT 1) AS id
                FROM JSON_TABLE(?, '$[*]' COLUMNS (k ${ASCII_TEXT} PATH '$')) AS g
          ) AS x STRAIGHT_JOIN ${p}jobs j ${BY_KEY} ON j.id = x.id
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
 * @param {{ lanes: readonly string[], homes: Iterable<string> }} [turns] Only the lines of these lanes, if they are
 *     not paused: a turn starts no other. Without the homes: each turn looks at them, and their lines can be long.
 *     None: all lines, for a process without turns.
 * @returns {Promise<{ room: string[], last: string | null, any: boolean }>}
 */
export async function lookAtLines(executor, p, after, turns) {
    const lanes = turns?.lanes ?? [];
    const skipped = [...turns?.homes ?? []].filter(home => home > after).toSorted((a, b) => (a < b ? -1 : 1));
    // Between two homes each: a range of the index, where NOT IN would read them
    const ranges = [after, ...skipped]
        .map((_, at) => `(blocked_on > ?${at < skipped.length ? ' AND blocked_on < ?' : ''})`);
    const rows = await executor.query(`/* turn:look */
        SELECT blocked_on, lane FROM ${p}jobs FORCE INDEX (${p}jobs_places)
         WHERE (${ranges.join(' OR ')})${lanes.length ? ` AND lane IN (${placeholders(lanes.length)})` : ''}
         GROUP BY blocked_on, lane HAVING lane NOT IN (SELECT lane FROM ${p}paused_lanes) LIMIT ${LOOK_KEYS}
    `, [after, ...skipped.flatMap(home => [home, home]), ...lanes]);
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
 * The first blocked lane that takes no turns comes right after a lane with turns, or is the first one of all.
 * @param {Executor} executor
 * @param {string} p
 * @param {readonly string[]} turnLanes
 * @returns {Promise<boolean>} A lane without turns has blocked jobs: the sweep has to look at their keys.
 */
export async function hasBlockedBeside(executor, p, turnLanes) {
    const starts = ['', ...turnLanes];
    const rows = await executor.query(`/* turn:beside */ ${starts.map(() => `(
        SELECT lane FROM ${p}jobs FORCE INDEX (${p}jobs_status_lane_group)
         WHERE status = 'blocked' AND lane > ? ORDER BY status, lane LIMIT 1)`).join(' UNION ALL ')}`, starts);

    return rows.some(row => !turnLanes.includes(String(row.lane)));
}

/**
 * The unblock of the lanes with limits only, in a process with turns: the lines of the turns stay. The jobs without a
 * group of other lanes, each lane by its own range of the index, however long the lines of the turns are.
 * @param {Executor} executor
 * @param {string} p
 * @param {readonly string[]} keys
 * @param {{ turnLanes: readonly string[], memory: TurnMemory,
 *     inTransaction: (func: (executor: Executor) => Promise<string[]>) => Promise<string[]> }} options
 * @returns {Promise<string[]>} The lanes of the jobs that it made pending.
 */
export async function unblockBeside(executor, p, keys, { turnLanes, memory, inTransaction }) {
    const lines = (await readLanes(executor, p, keys, memory)).filter(({ lane }) => !turnLanes.includes(lane));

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
                UPDATE ${p}jobs FORCE INDEX (PRIMARY) SET status = 'pending', blocked_on = NULL, updated_at = ${NOW}
                 WHERE id IN (${placeholders(locked.length)}) AND status = 'blocked'
            `, locked.map(row => String(row.id)));
        }

        return distinct(locked.map(row => String(row.lane)));
    });
}

/**
 * Deletes a batch of the rows of keys and lanes that no turn used for a day: a key that comes back gets a new row, and
 * begins with the first group.
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {number} limit
 * @returns {Promise<number>} The deleted rows.
 */
export async function deleteIdleTurns(executor, p, limit) {
    return await deleteIdleRows(executor, {
        table: `${p}limit_lanes`, columns: ['limit_key', 'lane'], idle: `seen_at < ${NOW} - INTERVAL 1 DAY`, limit,
    }) + await deleteIdleRows(executor, {
        table: `${p}limit_turns`, columns: ['limit_key'], idle: `used_at < ${NOW} - INTERVAL 1 DAY`, limit,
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
 * @param {{ memory: TurnMemory, sql?: TurnSql,
 *     release: (ids: readonly string[], lockToken: string) => Promise<void> }} context `sql`: of MySQL by default.
 *     `release` puts started jobs back whose payloads could not be read.
 * @returns {Promise<import('./store.js').TurnTaken>}
 */
export async function takeTurn(adapter, p, params, { memory, release, sql = MYSQL }) {
    const { lanes, keys, create, want, wide, passed, placesOf, choose, ...owner } = params;
    const context = { memory, passed, sql };
    // One request per lane, as the choice of the places wants it: its pointer
    const readyAfter = placesOf(new Map()).find(({ key }) => key === '')?.after ?? '';
    const [scout, ready] = await Promise.all([
        scoutTurn(adapter.queue, p, { lanes, keys, memory }),
        readReady(adapter.queue, p, { lanes, after: readyAfter, want, wide, context }),
        learnGroups(adapter.queue, p, memory),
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
    /** @type {string[]} */
    let lost = [];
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

        const owners = await readOwners(executor, p, keptJobs([...rows.values()].map(({ row }) => row)));

        view = await readView(executor, p, {
            lanes, keys, want, wide, requests, scout, ready, held, debts, owners, context,
        });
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
            await writeWaits(executor, p, waits, sql);
        }

        if (chose.chosen.length) {
            ({ ids, lost } = await startJobs(executor, p, { choice: chose, held, rows, nowMs, ...owner }));
        }

        const keepers = chose.keeps.size + chose.seenKeeps.size;

        if (keepers) {
            await keepSlots(executor, p, chose);
        }

        if (!waits.length && !ids.length && !keepers) {
            throw nothing;
        }
    };

    // All full, and no lane beside that takes turns there: none of their jobs can start, so the rows are not waited
    // for. The next end of a job is a turn of its process. Not with a rate key: its job may start, but only while its
    // row is held
    const isFull = rowKeys.length > 0 && !rateKeys.length
        && rowKeys.every(key => !missing.includes(key) && isFullFor(key, { lanes, scout, memory }));

    /** @type {StartableJob[]} */
    let jobs = [];
    const started = async () => {
        try {
            return await readStarted(adapter.queue, p, {
                ids, choice: /** @type {TurnChoice} */ (choice), lockToken: owner.lockToken,
            });
        } catch (error) {
            await release(ids, owner.lockToken);
            throw error;
        }
    };

    try {
        if (!isFull && (rowKeys.length || rateKeys.length)) {
            jobs = await holdingRows(adapter, async executor => (
                write(executor, await turn(executor, true))), started, sql);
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

    return { view: /** @type {TurnView} */ (view), jobs, lost };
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
 * @param {Executor} executor
 * @param {string} p
 * @param {readonly string[]} ids The jobs for which the held keys keep a slot.
 * @returns {Promise<TurnView['owners']>} Those that may still start.
 */
async function readOwners(executor, p, ids) {
    if (!ids.length) {
        return [];
    }

    const rows = await executor.query(`/* turn:owners */
        SELECT j.lane, j.blocked_on, j.fair_group AS grp, ${JOB_COLUMNS} FROM ${p}jobs j FORCE INDEX (PRIMARY)
         WHERE j.id IN (${placeholders(ids.length)}) AND ${STILL_DUE}
           AND j.lane NOT IN (SELECT lane FROM ${p}paused_lanes)
    `, ids);

    return rows.map(row => Object.assign(turnJob(row, String(row.lane)), { place: textOrNull(row.blocked_on) ?? '' }));
}

/**
 * Reads the asked places with room, and makes the view of the turn.
 * @param {Executor} executor
 * @param {string} p
 * @param {{ lanes: readonly string[], keys: readonly string[], want: number, wide: boolean,
 *     requests: readonly PlaceRequest[], scout: Scout, ready: Map<string, PlaceRead>,
 *     held: Map<string, Map<number, boolean>>, debts: Map<string, number>, owners: TurnView['owners'],
 *     context: TurnContext }} params
 * @returns {Promise<TurnView>}
 */
async function readView(executor, p, {
    lanes, keys, want, wide, requests, scout, ready, held, debts, owners, context,
}) {
    const { memory } = context;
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
    }), context);
    const readyReads = lanes.filter(lane => !scout.paused.has(lane)).flatMap(lane => ready.get(lane) ?? []);
    const delays = [...ready.values()].flatMap(({ nextDelayMs }) => nextDelayMs ?? []);
    const lines = await readOtherKeys(executor, p, {
        lanes, held, debts, reads: [
            ...reads.values(), ...readyReads,
            ...owners.map(job => ({ request: { lane: job.lane, key: job.place }, jobs: [job] })),
        ],
    });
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
        const room = limit ? Math.max(limit.max, memory.maxes.get(request.key) ?? 0) - heldOf(request.key) : quota;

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
    /** @type {string[]} */
    const fullHomes = [];

    for (const { key, lanes: own } of homes) {
        const state = roomOf(key, memory, { held: scout.held.get(key) ?? 0, debtUs: scout.debts.get(key) ?? 0 });

        if (scout.newHomes.has(key) || (own.length && (!state || state.room > 0))) {
            openHomes.push(key);
        } else if (own.length) {
            fullHomes.push(key);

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
        owners,
        lines,
        openHomes,
        fullHomes,
        waitMs: waitsUs.length ? Math.ceil(Math.min(...waitsUs) / 1000) : null,
        others: keys.flatMap(key => [...scout.lanesOf.get(key) ?? []].map(lane => ({ key, lane })))
            .filter(({ lane }) => !lanes.includes(lane)),
        lanes: [],
        blocked: scout.blocked,
        nextDelayMs: delays.length ? Math.min(...delays) : null,
    };
}
