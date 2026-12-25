// pg-boss: one queue, a group per job name. `localGroupConcurrency` limits each name in a process; the process's
// slots are `localConcurrency` fetch loops × `batchSize` jobs a fetch (a batch completes when all its jobs do):
// lanes × 4, at most the process cap (200: 8 × 25).
import { readFileSync } from 'node:fs';
import { PgBoss } from 'pg-boss';
import { POOL, slotsOf } from './common.mjs';

const { version } = JSON.parse(readFileSync(new URL('../../node_modules/pg-boss/package.json', import.meta.url), 'utf8'));
const QUEUE = 'lanes';
const LOOPS = 8;

/** @type {import('./common.mjs').Adapter} */
export const adapter = {
    id: 'pg-boss',
    name: 'pg-boss',
    version,
    repo: 'https://github.com/timgit/pg-boss',
    backend: 'postgres',
    transactional: true,
    enqueue: 'bulk in transaction',
    laneLimit: true,
    processCap: true,
    mapping: `one queue, a group per job name: \`localGroupConcurrency: 4\`; \`localConcurrency: ${LOOPS}\` fetch loops `
        + `× \`batchSize\` min(lanes × 4, 200) / ${LOOPS}: at most 200 jobs per process`,
    retention: 'completed jobs kept 7 days, then deleted (`deleteAfterSeconds` default)',
    settings: [
        { setting: '`useListenNotify: true`, `notify: true` on the queue', default: 'off: a poll every 2 s', why: 'tuned per pg-boss\'s docs, for latency' },
        { setting: '`batchSize` min(lanes × 4, 200) / 8 (at most 25), `burstWhenBatchFull: true`', default: '1, off', why: 'tuned per pg-boss\'s docs, for throughput, to the process cap of every library that has one, 200 = 8 × 25: a process runs no more jobs at once than its database pool can serve' },
        { setting: '`localConcurrency: 8`', default: '1', why: 'tuned per pg-boss\'s docs, for throughput' },
        { setting: 'its pg pool at the default `max: 10`, no idle timeout', default: 'default: `max: 10` (pg-boss/dist/db.js)' },
    ],
    // A pool of 10 per process, and a worker's LISTEN connection (a pg.Client of its own)
    connections: ({ workers, producers }) => ({ postgres: (workers * 11) + (producers * 10) }),
    async open(options) {
        const { url, perLane, role, handler } = options;
        const boss = new PgBoss({
            connectionString: url,
            ...POOL,
            // Only the setup migrates; the others check the schema version
            migrate: role === 'setup',
            // Only a worker LISTENs. A producer's insert still NOTIFYs: that follows the queue's `notify`
            useListenNotify: role === 'worker',
            // The producer and the setup run no background work: no maintenance, cron or instance heartbeat
            ...role !== 'worker' && { supervise: false, schedule: false, registerInstance: false },
        });

        boss.on('error', () => {});
        await boss.start();

        if (role === 'setup') {
            // One attempt, as the other libraries (default `retryLimit: 2`, three attempts)
            await boss.createQueue(QUEUE, { notify: true, retryLimit: 0 });
        }

        const batchSize = Math.max(1, Math.ceil(slotsOf(options) / LOOPS));

        return {
            // insert() takes the jobs of one queue, each with its group: one call
            enqueueMany: async (jobs, client) => {
                await boss.insert(QUEUE, jobs.map(({ lane, payload }) => ({ data: payload, group: { id: lane } })), {
                    ...client && { db: { executeSql: (text, values) => client.query(text, values) } },
                });
            },
            start: async () => {
                // A producer only sends jobs: a work() in it would fetch them too
                if (role !== 'worker') {
                    return;
                }

                await boss.work(QUEUE, {
                    localConcurrency: LOOPS,
                    localGroupConcurrency: perLane,
                    batchSize,
                    burstWhenBatchFull: batchSize > 1,
                }, async (jobs) => {
                    await Promise.all(jobs.map(job => handler(/** @type {any} */ (job.data).lane, job.data)));
                });
            },
            stop: () => boss.stop({ graceful: false, close: true, timeout: 1000 }),
        };
    },
};
