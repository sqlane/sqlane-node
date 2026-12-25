// The contract of a library adapter of the comparison (v2). Every adapter maps the same workload to its library:
// `lanes` job names, at most `perLane` jobs of a lane at once in each worker process, a handler per job.
//
// A library that can limit each lane (`laneLimit: true`) gets that limit, with as many slots per process as the lanes
// allow (lanes × perLane): the cost of honoring it, connections and polls included, is the library's. One that
// cannot (`laneLimit: false`) runs only a global concurrency per process, and the chart marks it. A library with a
// process-wide limit (`processCap: true`) caps a worker process at `processCap` jobs at once: in a real app a process
// runs no more jobs at once than its database pool can serve.

/** An option that the library has no API for. */
export class UnsupportedError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = 'UnsupportedError';
    }
}

/**
 * @typedef {object} OpenOptions
 * @property {string} url The PostgreSQL of the queue, or of the business table when the queue is on Redis.
 * @property {string} [redisUrl] The queue's Redis (BullMQ on Redis).
 * @property {string[]} lanes The job names.
 * @property {number} perLane The limit of a lane in one worker process.
 * @property {number} workers The worker processes of the stage.
 * @property {number} processCap The most jobs at once in one worker process, for a library with a process-wide limit.
 * @property {boolean} [laneLimit] false: no per-lane limit (matrix.mjs --no-lane-limit, an exploratory drain of a
 *     library whose adapter honours it: sqlane); true by default.
 * @property {'setup' | 'worker' | 'producer'} role setup: migrates and creates what the lanes need, once per stage;
 *     worker: runs jobs; producer: only enqueues, with no background work where the library allows.
 * @property {(lane: string, payload: any) => Promise<void>} handler
 */

/**
 * @typedef {object} Queue
 * @property {(jobs: { lane: string, payload: Record<string, any> }[], client?: any) => Promise<void>} enqueueMany The
 *     jobs of one producer tick, with the library's bulk enqueue where it has one (else one enqueue per job, at once).
 *     client: a pg Client in the caller's open transaction; ignored by a library that is not transactional (it
 *     enqueues after the COMMIT).
 * @property {(work: (client: any, query: (sql: string, values: any[]) => Promise<unknown>) => Promise<void>) =>
 *     Promise<void>} [transaction] A business transaction of the library's own client (Knex), for a library whose
 *     enqueue takes that client. `query` takes `?` placeholders.
 * @property {() => Promise<void>} start
 * @property {() => Promise<void>} stop
 */

/**
 * @typedef {object} Setting A setting that differs from the library's default.
 * @property {string} setting
 * @property {string} default
 * @property {string} [why]
 */

/**
 * @typedef {object} Adapter
 * @property {string} id
 * @property {string} name
 * @property {string} version
 * @property {string} repo
 * @property {'postgres' | 'redis'} backend
 * @property {boolean} transactional Its enqueue runs in the caller's transaction; without it, after the COMMIT.
 * @property {'bulk in transaction' | 'bulk after commit' | 'single after commit'} enqueue How enqueueMany adds a
 *     producer tick's jobs: one bulk call (per lane, where the library's takes one lane) in the business transaction,
 *     or after the COMMIT; or one enqueue per job after the COMMIT, all at once.
 * @property {boolean} laneLimit It can limit each lane.
 * @property {boolean} processCap It can limit the jobs of a whole process: it runs at most OpenOptions.processCap.
 * @property {string} mapping How the workload maps to the library, for the page.
 * @property {string} retention What happens to completed jobs (its default).
 * @property {Setting[]} settings
 * @property {(shape: { lanes: number, workers: number, producers: number, perLane: number }) =>
 *     { postgres: number, redis?: number }}
 *     connections The connections that a stage holds, estimated before it starts: a stage over the servers' limits
 *     fails without running.
 * @property {(options: OpenOptions) => Promise<Queue>} open
 */

/** No idle timeout on any pool: a closed connection's backend takes its CPU counters with it. */
export const POOL = { idleTimeoutMillis: 0 };

/** The connections of a stage's worker processes' shared pools, all processes together, beyond which a pool is not
 * sized to its runners' needs (it keeps at least lanes + 10: a LISTEN connection per lane and 10): in pass full-5,
 * PostgreSQL's 4 GB ran out at 1374 connections (Graphile Worker, 100 lanes × 4 workers, a pool of 10 per runner) and
 * 1427 (BullMQ on PostgreSQL, 100 × 4), while 1011 fit (Graphile Worker, 1000 × 1). */
export const SHARED_POOLS_BUDGET = 1000;

/**
 * @param {number} lanes
 * @param {number} workers The worker processes of the stage.
 * @param {number} perLaneConnections The connections that a lane's runner (or worker) needs at once.
 * @returns {number} The `max` of a worker process's shared pool: lanes × perLaneConnections, within its share of
 *     SHARED_POOLS_BUDGET, but at least lanes + 10.
 */
export function sharedPoolMax(lanes, workers, perLaneConnections) {
    return Math.max(lanes + 10, Math.min(lanes * perLaneConnections, Math.floor(SHARED_POOLS_BUDGET / workers)));
}

/** The pool of a producer's library client, where the library enqueues on its own connections. */
export const PRODUCER_POOL = 16;

/**
 * @param {string} url
 * @returns {{ host: string, port: number }}
 */
export function hostPort(url) {
    const { hostname, port, protocol } = new URL(url);

    // A URL without a port has an empty one: the protocol's default, not port 0
    return { host: hostname, port: Number(port) || (protocol === 'redis:' ? 6379 : 5432) };
}

/**
 * @param {OpenOptions} options
 * @returns {number} The slots of one worker process: lanes × perLane, at most processCap.
 */
export function slotsOf({ lanes, perLane, processCap }) {
    return Math.min(lanes.length * perLane, processCap);
}

/**
 * @param {{ lane: string, payload: Record<string, any> }[]} jobs
 * @returns {Map<string, Record<string, any>[]>} The payloads of each lane, for a bulk call that takes one lane.
 */
export function byLane(jobs) {
    /** @type {Map<string, Record<string, any>[]>} */
    const lanes = new Map();

    for (const { lane, payload } of jobs) {
        const payloads = lanes.get(lane);

        if (payloads) {
            payloads.push(payload);
        } else {
            lanes.set(lane, [payload]);
        }
    }

    return lanes;
}
