// Sidequest: a queue per job name, `concurrency: 4` each, the engine in the process (`runner: 'inline'`). Its enqueue
// takes no transaction of the caller: after the COMMIT, on its own connection. Polling is its only wake.
import { readFileSync } from 'node:fs';
import { Sidequest } from 'sidequest';
import { BenchJob, setHandler } from './sidequest_job.mjs';

const { version } = JSON.parse(readFileSync(new URL('../../node_modules/sidequest/package.json', import.meta.url), 'utf8'));

/** @type {import('./common.mjs').Adapter} */
export const adapter = {
    id: 'sidequest',
    name: 'Sidequest',
    version,
    repo: 'https://github.com/sidequestjs/sidequest',
    backend: 'postgres',
    transactional: false,
    enqueue: 'single after commit',
    laneLimit: true,
    processCap: true,
    mapping: 'a queue per job name, `concurrency: 4` each; `maxConcurrentJobs: 200` per process',
    retention: 'completed jobs kept 30 days (`cleanupFinishedJobsOlderThan` default)',
    settings: [
        { setting: '`maxConcurrentJobs: 200`', default: '10', why: 'the process cap of every library that has one: a process runs no more jobs at once than its database pool can serve' },
        { setting: 'its Knex pool at the default size (2 to 10), no idle timeout', default: 'default: Knex `{ min: 2, max: 10 }` (knex/lib/client.js), idle 30 s' },
    ],
    // Its own pool (knex, default 10) per process
    connections: ({ workers, producers }) => ({ postgres: (workers + producers) * 10 }),
    async open({ url, lanes, perLane, processCap, role, handler }) {
        setHandler(handler);

        /** @type {import('sidequest').SidequestConfig<any>} */
        const config = {
            // Knex's default size; no idle timeout (a closed connection takes its backend's counters with it)
            backend: { driver: '@sidequest/postgres-backend', config: { connection: url, pool: { min: 2, max: 10, idleTimeoutMillis: 2_147_483_647 } } },
            queues: lanes.map(name => ({ name, concurrency: perLane })),
            maxConcurrentJobs: processCap,
            fork: false,
            runner: 'inline',
            gracefulShutdown: false,
            logger: { level: 'error' },
            dashboard: { enabled: false },
            // configure() migrates by default, in every process: only the setup does
            skipMigration: role !== 'setup',
        };
        let started = false;

        // configure() migrates (the setup only) and connects; a worker's start() also stores its queues' concurrency
        // and runs the engine. A producer enqueues without start()
        await Sidequest.configure(config);

        return {
            // No bulk enqueue: one per job, all at once
            enqueueMany: async (jobs) => {
                await Promise.all(jobs.map(({ lane, payload }) => Sidequest.build(BenchJob).queue(lane).maxAttempts(1)
                    .enqueue(payload)));
            },
            start: async () => {
                if (role === 'worker') {
                    await Sidequest.start(config);
                    started = true;
                }
            },
            stop: async () => {
                if (started) {
                    await Sidequest.stop();
                }
            },
        };
    },
};
