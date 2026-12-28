// The global pauses of lanes (`<p>paused_lanes`); the pauses of schedules are schedule_bulk.js.
// Each write is one statement, on the caller's connection or the queue's pool. The claims read the paused lanes in
// their own statements: a filter on `<p>paused_lanes` (notPaused).

/** @typedef {import('../types.js').Executor} Executor */

/**
 * The filter of the claims: the lane is not paused. A subquery, never a join: it reads the primary key of
 * `<p>paused_lanes`, at most one row; a lane given as a parameter makes it uncorrelated (run once per statement).
 * @param {string} p
 * @param {string} lane The SQL of the lane: a column, qualified, or a parameter.
 * @returns {string}
 */
export const notPaused = (p, lane) => `NOT EXISTS (SELECT 1 FROM ${p}paused_lanes pl WHERE pl.lane = ${lane})`;

/**
 * PostgreSQL: `notPaused` for the rows of an ordered read. The planner turns a bare NOT EXISTS into an anti join, which
 * may read all the rows and sort them; under IS TRUE it stays a subquery, run for each row that the index gives.
 * @param {string} p
 * @param {string} lane The column of the lane, qualified.
 * @returns {string}
 */
export const rowNotPaused = (p, lane) => `(${notPaused(p, lane)}) IS TRUE`;

/** Above it, the paused lanes of a probe are checked with the subquery, not as parameters */
export const MAX_PAUSED_PARAMS = 50;

/**
 * MySQL and MariaDB: the filter of the paused lanes in a read of the blocked jobs (the head of a key, the jobs that an
 * unblock takes), by the paused lanes that the last probe of the process saw. No pause seen: no filter, so no subquery
 * to plan in the statement. None seen yet (no probe: a process without a runner): the subquery of `notPaused`. A pause
 * after the probe holds until the next probe: a blocked job of its lane can head a key for one turn.
 * @param {string} p
 * @param {string} lane The column of the lane, qualified.
 * @param {readonly string[] | null | undefined} paused The paused lanes of the last probe; null: no probe yet.
 * @returns {{ sql: string, params: string[] }} ` AND …`, or nothing; and its parameters.
 */
export function pausedFilter(p, lane, paused) {
    // Many paused lanes: the subquery, not as many parameters in each branch
    if (paused === null || paused === undefined || paused.length > MAX_PAUSED_PARAMS) {
        return { sql: ` AND ${notPaused(p, lane)}`, params: [] };
    }

    if (!paused.length) {
        return { sql: '', params: [] };
    }

    return { sql: ` AND ${lane} NOT IN (${paused.map(() => '?').join(', ')})`, params: [...paused] };
}

/**
 * @typedef {object} PauseSql The statements of a dialect family.
 * @property {(p: string) => string} pauseLane Keeps the time of the first pause.
 * @property {(p: string) => string} resumeLane
 * @property {(p: string) => string} readPausedLanes
 * @property {(p: string) => string} blockedKeysOfLane
 */

/** @type {Record<'mysql' | 'postgres', PauseSql>} */
const SQL = {
    postgres: {
        pauseLane: p => `INSERT INTO ${p}paused_lanes (lane, paused_at) VALUES ($1, clock_timestamp())
            ON CONFLICT (lane) DO NOTHING`,
        resumeLane: p => `DELETE FROM ${p}paused_lanes WHERE lane = $1`,
        readPausedLanes: p => `SELECT lane FROM ${p}paused_lanes`,
        blockedKeysOfLane: p => `SELECT DISTINCT blocked_on FROM ${p}jobs WHERE status = 'blocked' AND lane = $1`,
    },
    // MySQL and MariaDB. UTC_TIMESTAMP is the time of the statement: one value in it
    mysql: {
        pauseLane: p => `INSERT INTO ${p}paused_lanes (lane, paused_at) VALUES (?, UTC_TIMESTAMP(3))
            ON DUPLICATE KEY UPDATE paused_at = paused_at`,
        resumeLane: p => `DELETE FROM ${p}paused_lanes WHERE lane = ?`,
        readPausedLanes: p => `SELECT lane FROM ${p}paused_lanes`,
        blockedKeysOfLane: p => `SELECT DISTINCT blocked_on FROM ${p}jobs WHERE status = 'blocked' AND lane = ?`,
    },
};

/**
 * @typedef {object} PauseStore
 * @property {(lane: string, connection?: unknown) => Promise<void>} pauseLane
 * @property {(lane: string, connection?: unknown) => Promise<boolean>} resumeLane True: the lane was paused.
 * @property {() => Promise<string[]>} readPausedLanes The paused lanes, in no order.
 * @property {(lane: string) => Promise<string[]>} blockedKeysOfLane The keys of its blocked jobs, once each: they
 *     scan the blocked jobs.
 */

/**
 * @param {import('../types.js').Adapter<any>} adapter
 * @param {string} p
 * @returns {PauseStore}
 */
export function createPauseStore(adapter, p) {
    const sql = SQL[adapter.dialect === 'postgres' ? 'postgres' : 'mysql'];
    /**
     * @param {unknown} connection
     * @returns {Executor} The caller's connection, or the queue's pool.
     */
    const on = connection => (connection === undefined ? adapter.queue : adapter.wrap(connection));

    return {
        pauseLane: async (lane, connection) => {
            await on(connection).query(sql.pauseLane(p), [lane]);
        },
        resumeLane: async (lane, connection) => await on(connection).run(sql.resumeLane(p), [lane]) > 0,
        readPausedLanes: async () => (await adapter.queue.query(sql.readPausedLanes(p), []))
            .map(row => String(row.lane)),
        blockedKeysOfLane: async lane => (await adapter.queue.query(sql.blockedKeysOfLane(p), [lane]))
            .map(row => String(row.blocked_on)),
    };
}
