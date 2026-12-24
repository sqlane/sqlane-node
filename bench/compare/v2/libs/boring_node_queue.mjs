// Boring Node Queue on its Knex adapter: one worker per process, whose `concurrency` is shared by all job classes and
// queues (a second worker throws E_WORKER_ALREADY_RUNNING): no limit per job name. It runs min(lanes × 4, the process
// cap of 200).
import { readFileSync } from 'node:fs';
import { Job, Locator, QueueManager, Worker } from '@boringnode/queue';
import { knex as knexAdapter, KnexQueueSchemaService } from '@boringnode/queue/drivers/knex_adapter';
import knex from 'knex';
import { slotsOf } from './common.mjs';

const { version } = JSON.parse(readFileSync(
    new URL('../../node_modules/@boringnode/queue/package.json', import.meta.url),
    'utf8',
));

/** @type {import('./common.mjs').Adapter} */
export const adapter = {
    id: 'boring-node-queue',
    name: 'Boring Node Queue',
    version,
    repo: 'https://github.com/boringnode/queue',
    backend: 'postgres',
    transactional: true,
    enqueue: 'bulk in transaction',
    laneLimit: false,
    processCap: true,
    mapping: 'one job class, one worker per process with a global `concurrency` of min(lanes × 4, 200): no limit per job name',
    retention: 'completed jobs are deleted',
    settings: [
        { setting: '`notifications: true` on its Knex adapter: LISTEN/NOTIFY wakes the workers', default: 'off: a poll every 2 s when idle' },
        { setting: 'a Knex pool at its default size (2 to 10) per worker, no idle timeout; of 64 in a producer, where it holds the business transactions', default: 'default: Knex `{ min: 2, max: 10 }` (knex/lib/client.js)', why: 'producer: the harness\'s business pool of 64, as the other libraries\' producers' },
    ],
    // A Knex pool of 10 and a LISTEN connection per worker; a producer's Knex holds its business transactions
    connections: ({ workers, producers }) => ({ postgres: (workers * 11) + (producers * 1) }),
    async open(options) {
        const { url, role, handler } = options;
        const adapterOptions = { notifications: true };
        // A producer's business transactions run on its Knex: as many at once as the other producers' pools
        const db = knex({
            client: 'pg',
            connection: url,
            pool: role === 'producer'
                ? { min: 0, max: 64, idleTimeoutMillis: 2_147_483_647 }
                : { min: 2, max: 10, idleTimeoutMillis: 2_147_483_647 },
        });

        // createJobsTable() fails on a table that exists: a stage rerun on the same database
        if (role === 'setup' && !await db.schema.hasTable('queue_jobs')) {
            const schema = new KnexQueueSchemaService(db);

            await schema.createJobsTable();
            await schema.createSchedulesTable();
        }

        const BenchJob = class extends Job {
            static options = { name: 'bench', maxRetries: 0 };

            async execute() {
                await handler(/** @type {any} */ (this.payload).lane, this.payload);
            }
        };

        Locator.register('bench', BenchJob);

        /** @type {import('@boringnode/queue/types').QueueManagerConfig} */
        const config = {
            default: 'knex',
            adapters: { knex: knexAdapter(db, adapterOptions) },
            worker: { concurrency: slotsOf(options), gracefulShutdown: false },
        };

        await QueueManager.init(config);

        /** @type {Worker | null} */
        let worker = null;

        return {
            enqueueMany: async (jobs, client) => {
                let dispatch = BenchJob.dispatchMany(jobs.map(({ payload }) => payload));

                if (client) {
                    dispatch = dispatch.with(knexAdapter(client, adapterOptions));
                }

                await dispatch.run();
            },
            transaction: async (work) => {
                await db.transaction(trx => work(trx, (sql, values) => trx.raw(sql, values)));
            },
            start: async () => {
                if (role !== 'worker') {
                    return;
                }

                await QueueManager.destroy();
                worker = new Worker(config);
                await worker.init();
                void worker.start(['default']);
            },
            stop: async () => {
                await worker?.stop();
                await QueueManager.destroy();
                await db.destroy();
            },
        };
    },
};
