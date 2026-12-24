// Graphile Worker: a runner per job name (its task), `concurrency: 4` each: its named queues run one job at a time, so
// a limit of 4 per name takes a runner per name. The runners of a worker process share one pool, as the docs allow
// (`run({ pgPool })`). Both sizes measured, each shape takes the better one (poolMax): up to DOCS_POOL_LANES lanes the
// docs' advice for one instance, `concurrentJobs + 2` connections (worker.graphile.org/docs/config, maxPoolSize), per
// runner: lanes × (4 + 2), its LISTEN included, within its share of SHARED_POOLS_BUDGET (common.mjs); above, lanes +
// 10: the docs' pool (about 1000 connections) saturated PostgreSQL there, enqueue-bound at rates lanes + 10 kept.
/* oxlint-disable no-await-in-loop -- runners start in batches */
import { readFileSync } from 'node:fs';
import { Logger, run, runMigrations } from 'graphile-worker';
import { Pool } from 'pg';
import { POOL, sharedPoolMax } from './common.mjs';

const { version } = JSON.parse(readFileSync(new URL('../../node_modules/graphile-worker/package.json', import.meta.url), 'utf8'));
/** Graphile's default `maxPoolSize`: the pool of a setup or a producer */
const MAX_POOL_SIZE = 10;
/** The connections of a runner beyond its `concurrency`, by Graphile's advice for `maxPoolSize` (`concurrentJobs +
 * 2`): with them, its LISTEN and a fetch or a completion of each of its jobs */
const RUNNER_EXTRA = 2;
/** The most lanes at which a worker's pool follows the docs (lanes × 6); above, lanes + 10 */
const DOCS_POOL_LANES = 10;
/** Runners start this many at once: all at once would open every connection together */
const START_BATCH = 20;

/** @returns {Logger} */
const silentLogger = () => new Logger(() => () => {});

/**
 * @param {number} lanes
 * @param {number} workers
 * @param {number} perLane
 * @returns {number} The `max` of a worker process's shared pool: the docs' size up to DOCS_POOL_LANES lanes, lanes + 10
 *     above (the better of the two measured).
 */
const poolMax = (lanes, workers, perLane) => (lanes <= DOCS_POOL_LANES
    ? sharedPoolMax(lanes, workers, perLane + RUNNER_EXTRA)
    : lanes + 10);

/** @type {import('./common.mjs').Adapter} */
export const adapter = {
    id: 'graphile-worker',
    name: 'Graphile Worker',
    version,
    repo: 'https://github.com/graphile/worker',
    backend: 'postgres',
    transactional: true,
    enqueue: 'bulk in transaction',
    laneLimit: true,
    processCap: false,
    mapping: 'a runner per job name with only its task, `concurrency: 4` each; one pg `Pool` per process (lanes × 6 up '
        + 'to 10 lanes, lanes + 10 above) shared by its runners, each holding one connection of it for its LISTEN; no '
        + 'process-wide limit: lanes × 4',
    retention: 'completed jobs are deleted',
    settings: [
        {
            setting: 'one pg `Pool` per worker process passed as `pgPool` to every runner, `max: lanes × (concurrency '
                + '+ 2)` = lanes × 6 up to 10 lanes (within 1000 / workers), lanes + 10 above; no idle timeout; each '
                + 'runner holds one of its connections for its LISTEN',
            default: 'a pool of `maxPoolSize: 10` per runner (graphile-worker/dist/config.js); it warns below '
                + '`concurrency`; the docs advise "10 or concurrentJobs + 2, whichever is larger" per instance',
            why: 'a shared `pgPool` is documented; the runners of a process need not each open their own. Both sizes '
                + 'were measured and each shape takes the better: at 10 lanes the docs\' `concurrentJobs + 2` per '
                + 'runner, so the pool does not bound the runners; from 100 lanes lanes + 10, as the docs\' pool '
                + '(about 1000 connections) saturated PostgreSQL there: in full-5 its 100 × 4 and 500 × 1 enqueued '
                + 'under 95% from 100 jobs/s and 100 × 1 from 1000, rates that lanes + 10 kept',
        },
    ],
    // A shared pool per worker, opened as needed. A producer adds jobs on its business transaction: its own pool stays
    // empty
    connections: ({ lanes, workers, perLane }) => ({
        postgres: workers * poolMax(lanes, workers, perLane),
    }),
    async open({ url, lanes, perLane, workers, role, handler }) {
        // A worker's pool, shared by its runners
        const pool = new Pool({
            connectionString: url,
            max: role === 'worker' ? poolMax(lanes.length, workers, perLane) : MAX_POOL_SIZE,
            ...POOL,
        });

        pool.on('error', () => {});

        if (role === 'setup') {
            await runMigrations({ pgPool: pool, logger: silentLogger() });
        }

        /** @type {import('graphile-worker').Runner[]} */
        const runners = [];

        return {
            // add_jobs(), as its addJobs() helper calls it (graphile-worker/dist/helpers.js): jobs of any task at once
            enqueueMany: async (jobs, client) => {
                await (client ?? pool).query(
                    // count(*): every job added, without sending the rows back
                    'SELECT count(*) FROM graphile_worker.add_jobs(array(SELECT json_populate_recordset('
                    + 'null::graphile_worker.job_spec, $1::json)))',
                    [JSON.stringify(jobs.map(({ lane, payload }) => ({ identifier: lane, payload, max_attempts: 1 })))],
                );
            },
            start: async () => {
                // A producer only adds jobs: a runner in it would run them too
                if (role !== 'worker') {
                    return;
                }

                for (let first = 0; first < lanes.length; first += START_BATCH) {
                    runners.push(...await Promise.all(lanes.slice(first, first + START_BATCH).map(lane => run({
                        pgPool: pool,
                        concurrency: perLane,
                        noHandleSignals: true,
                        logger: silentLogger(),
                        taskList: { [lane]: payload => handler(lane, payload) },
                    }))));
                }
            },
            stop: async () => {
                await Promise.all(runners.map(runner => runner.stop()));
                await pool.end();
            },
        };
    },
};
