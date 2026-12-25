// BullMQ, on Redis (ioredis) or on its PostgreSQL backend. A limit per job name is a queue and a worker per name, each
// worker with `concurrency: 4`: a concurrency per group is BullMQ Pro. Its enqueue takes no transaction of the caller:
// after the COMMIT, on its own connection. On PostgreSQL, one `pg.Pool` per process is shared by its queues and
// workers, as the docs show (docs.bullmq.io/guide/postgresql); each worker holds one of its connections for its LISTEN
// (a pool passed in lends it: postgres-connection.js). The docs size a pool for its backends' concurrency: a worker
// process's pool of lanes × (4 + 1) (within 1000 connections over the processes) ran PostgreSQL's 4 GB out of memory
// at 1010 connections (100 lanes × 1, 10000 jobs/s) and 1501 (500 × 1, 100 jobs/s), and its 10-lane steps enqueued
// no more (the database saturated either way): the pool stays lanes + 10.
import { readFileSync } from 'node:fs';
import { createPostgresBackend, Queue, Worker } from 'bullmq';
import { Pool } from 'pg';
import { byLane, hostPort, POOL } from './common.mjs';

const { version } = JSON.parse(readFileSync(new URL('../../node_modules/bullmq/package.json', import.meta.url), 'utf8'));
/** The pool of BullMQ on PostgreSQL, in meta.json */
const POSTGRES_POOL = {
    setting: 'one pg `Pool` per process passed as `connection` to every queue and worker, `max: lanes + 10`, '
        + '`options: \'-c search_path=bullmq\'`, no idle timeout; each worker checks out and holds one of its '
        + 'connections for its LISTEN',
    default: 'a node-postgres `Pool` of `max: 10` per queue and worker, plus a LISTEN client per worker '
        + '(bullmq/dist/esm/postgres/postgres-connection.js)',
    why: 'a shared pool is the documented setup (docs.bullmq.io/guide/postgresql); a pool passed in must set the '
        + 'schema\'s search_path itself. The docs size a pool for its backends\' concurrency: lanes × 5 per worker '
        + 'process ran PostgreSQL out of memory (1010 connections at 100 lanes × 1) and enqueued no more at 10 lanes',
};

/**
 * @param {'redis' | 'postgres'} backend
 * @returns {import('./common.mjs').Adapter}
 */
function bullmq(backend) {
    const redis = backend === 'redis';

    return {
        id: redis ? 'bullmq-redis' : 'bullmq-pg',
        name: redis ? 'BullMQ on Redis' : 'BullMQ on PostgreSQL',
        version,
        repo: 'https://github.com/taskforcesh/bullmq',
        backend,
        transactional: false,
        enqueue: 'bulk after commit',
        laneLimit: true,
        processCap: false,
        mapping: redis
            ? 'a queue and a worker per job name, `concurrency: 4` each (group concurrency is BullMQ Pro); no process-wide limit: lanes × 4'
            : 'a queue and a worker per job name, `concurrency: 4` each (no process-wide limit: lanes × 4); one pg `Pool` '
                + 'per process (lanes + 10) shared by its queues and workers, each worker holding one connection of it for its LISTEN',
        retention: 'completed jobs kept (`removeOnComplete` default)',
        settings: redis
            ? [{ setting: '`maxRetriesPerRequest: null` on ioredis', default: '20', why: 'required by a Worker' }]
            : [POSTGRES_POOL],
        // Redis: a worker holds a connection for commands and one that blocks; a queue one. PostgreSQL: a pool of
        // lanes + 10 per process, opened as needed: a worker's a LISTEN connection per lane plus 10; a producer's at
        // most its 512 transactions in flight (proc.mjs)
        connections: ({ lanes, workers, producers }) => (redis
            ? { postgres: 0, redis: lanes * ((2 * workers) + producers) }
            : { postgres: (workers * (lanes + 10)) + (producers * Math.min(lanes + 10, 512)) }),
        async open({ url, redisUrl, lanes, perLane, role, handler }) {
            // PostgreSQL: the setup migrates on a connection of its own; the others share a pool of the process
            const pool = !redis && role !== 'setup'
                ? new Pool({ connectionString: url, max: lanes.length + 10, options: '-c search_path=bullmq', ...POOL })
                : null;

            pool?.on('error', () => {});

            const connection = redis
                ? { connection: { ...hostPort(/** @type {string} */ (redisUrl)), maxRetriesPerRequest: null } }
                : { connection: pool ?? { connectionString: url, ...POOL, migrate: true } };
            const make = redis
                ? (/** @type {any[]} */ ...args) => args
                : (/** @type {any[]} */ ...args) => [...args, createPostgresBackend];
            /** @type {Map<string, Queue>} */
            const queues = new Map();
            /** @type {Worker[]} */
            const workers = [];

            if (role === 'setup') {
                // The PostgreSQL backend migrates behind one advisory lock: once, here
                if (!redis) {
                    // @ts-ignore -- the backend argument
                    const queue = new Queue(lanes[0], ...make(connection));

                    await queue.waitUntilReady();
                    await queue.close();
                }

                return { enqueueMany: async () => {}, start: async () => {}, stop: async () => {} };
            }

            for (const lane of lanes) {
                if (role === 'worker') {
                    const worker = new Worker(lane, job => handler(lane, job.data), ...make({
                        ...connection, concurrency: perLane, autorun: false,
                    }));

                    worker.on('error', () => {});
                    workers.push(worker);
                } else {
                    // @ts-ignore -- the backend argument
                    queues.set(lane, new Queue(lane, ...make(connection)));
                }
            }

            await Promise.all([...queues.values(), ...workers].map(each => each.waitUntilReady()));

            return {
                // addBulk takes the jobs of one queue: a call per lane's queue, all at once
                enqueueMany: async (jobs) => {
                    await Promise.all([...byLane(jobs)].map(([lane, payloads]) => {
                        const queue = /** @type {Queue} */ (queues.get(lane));

                        return queue.addBulk(payloads
                            .map(payload => ({ name: lane, data: payload, opts: { attempts: 1 } })));
                    }));
                },
                start: async () => {
                    for (const worker of workers) {
                        // Resolves when the worker stops
                        void worker.run();
                    }
                },
                stop: async () => {
                    await Promise.all([
                        ...workers.map(worker => worker.close(true)),
                        ...[...queues.values()].map(queue => queue.close()),
                    ]);
                    await pool?.end();
                },
            };
        },
    };
}

export const redisAdapter = bullmq('redis');
export const postgresAdapter = bullmq('postgres');
