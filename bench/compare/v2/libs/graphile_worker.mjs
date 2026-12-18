// Graphile Worker: a runner per job name (its task), `concurrency: 4` each: its named queues run one job at a time, so
// a limit of 4 per name takes a runner per name. Each runner has a pool of its own at Graphile's default size (10), one
// of its connections for its LISTEN.
/* oxlint-disable no-await-in-loop -- runners start in batches */
import { readFileSync } from 'node:fs';
import { Logger, run, runMigrations } from 'graphile-worker';
import { Pool } from 'pg';
import { POOL } from './common.mjs';

const { version } = JSON.parse(readFileSync(new URL('../../node_modules/graphile-worker/package.json', import.meta.url), 'utf8'));
/** Graphile's default `maxPoolSize`: a pool of our own only to set no idle timeout */
const MAX_POOL_SIZE = 10;
/** Runners start this many at once: all at once would open every connection together */
const START_BATCH = 20;

/** @returns {Logger} */
const silentLogger = () => new Logger(() => () => {});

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
    mapping: 'a runner per job name with only its task, `concurrency: 4` each; a pool (default 10) per runner, one '
        + 'connection for its LISTEN; no process-wide limit: lanes × 4',
    retention: 'completed jobs are deleted',
    settings: [
        { setting: 'a pg `Pool` of 10 per runner (one for its LISTEN), no idle timeout', default: 'default: `maxPoolSize: 10` (graphile-worker/dist/config.js); it warns below `concurrency`' },
    ],
    // A pool of 10 per runner in a worker, opened as needed: at most its 4 jobs, a fetch and its LISTEN. A producer
    // adds jobs on its business transaction: its own pool stays empty
    connections: ({ lanes, workers }) => ({ postgres: lanes * workers * 6 }),
    async open({ url, lanes, perLane, role, handler }) {
        const pool = new Pool({ connectionString: url, max: MAX_POOL_SIZE, ...POOL });

        pool.on('error', () => {});

        if (role === 'setup') {
            await runMigrations({ pgPool: pool, logger: silentLogger() });
        }

        /** @type {{ runner: import('graphile-worker').Runner, pool: Pool }[]} */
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
                    runners.push(...await Promise.all(lanes.slice(first, first + START_BATCH).map(async (lane) => {
                        const own = new Pool({ connectionString: url, max: MAX_POOL_SIZE, ...POOL });

                        own.on('error', () => {});

                        return {
                            pool: own,
                            runner: await run({
                                pgPool: own,
                                concurrency: perLane,
                                noHandleSignals: true,
                                logger: silentLogger(),
                                taskList: { [lane]: payload => handler(lane, payload) },
                            }),
                        };
                    })));
                }
            },
            stop: async () => {
                await Promise.all(runners.map(async (each) => {
                    await each.runner.stop();
                    await each.pool.end();
                }));
                await pool.end();
            },
        };
    },
};
