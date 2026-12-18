// BullMQ, on Redis (ioredis) or on its PostgreSQL backend. A limit per job name is a queue and a worker per name, each
// worker with `concurrency: 4`: a concurrency per group is BullMQ Pro. Its enqueue takes no transaction of the caller:
// after the COMMIT, on its own connection.
import { readFileSync } from 'node:fs';
import { createPostgresBackend, Queue, Worker } from 'bullmq';
import { byLane, hostPort, POOL } from './common.mjs';

const { version } = JSON.parse(readFileSync(new URL('../../node_modules/bullmq/package.json', import.meta.url), 'utf8'));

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
            : 'a queue and a worker per job name, `concurrency: 4` each (no process-wide limit: lanes × 4), a pool (default 10) per queue and worker plus '
                + 'the worker\'s LISTEN connection',
        retention: 'completed jobs kept (`removeOnComplete` default)',
        settings: redis
            ? [{ setting: '`maxRetriesPerRequest: null` on ioredis', default: '20', why: 'required by a Worker' }]
            : [{ setting: 'the pg pool of each queue and worker at its default size, no idle timeout (plus a LISTEN client of its own per worker)', default: 'default: the backend builds a node-postgres `Pool`, `max: 10` (bullmq/dist/esm/postgres/postgres-connection.js)' }],
        // Redis: a worker holds a connection for commands and one that blocks; a queue one. PostgreSQL: a pool of 10
        // per queue and worker, opened as needed: a worker's at most its 4 jobs and a fetch, plus its LISTEN
        // connection; a producer's queues at most its 512 transactions in flight (proc.mjs)
        connections: ({ lanes, workers, producers }) => (redis
            ? { postgres: 0, redis: lanes * ((2 * workers) + producers) }
            : { postgres: (lanes * workers * 6) + (producers * Math.min(lanes * 10, 512)) }),
        async open({ url, redisUrl, lanes, perLane, role, handler }) {
            const connection = redis
                ? { connection: { ...hostPort(/** @type {string} */ (redisUrl)), maxRetriesPerRequest: null } }
                : { connection: { connectionString: url, ...POOL, migrate: role === 'setup' } };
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
                },
            };
        },
    };
}

export const redisAdapter = bullmq('redis');
export const postgresAdapter = bullmq('postgres');
