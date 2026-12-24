// River for JavaScript: a queue per job name, `maxWorkers: 4` each, one client per process. Each queue fetches on its
// own.
import { readFileSync } from 'node:fs';
import { PgDriver } from '@riverqueue/driver-pg';
import { createMigrator } from '@riverqueue/migrate';
import { Pool } from 'pg';
import { Client, defineJob, Workers } from 'riverqueue';
import { POOL } from './common.mjs';

const { version } = JSON.parse(readFileSync(new URL('../../node_modules/riverqueue/package.json', import.meta.url), 'utf8'));

/** @type {import('./common.mjs').Adapter} */
export const adapter = {
    id: 'river',
    name: 'River',
    version,
    repo: 'https://github.com/riverqueue/river',
    backend: 'postgres',
    transactional: true,
    enqueue: 'bulk in transaction',
    laneLimit: true,
    processCap: false,
    mapping: 'a queue per job name, `maxWorkers: 4` each, one client per process; no process-wide limit: lanes × 4',
    retention: 'completed jobs kept 24 hours (`completedJobRetentionPeriod` default)',
    settings: [
        { setting: '`fetchCooldown` at its default', default: '100 ms: at most one fetch per queue every 100 ms, so at most `maxWorkers` (4) jobs per lane per worker every 100 ms', why: 'the library\'s default; a shorter cooldown would favour River' },
        { setting: 'a pg `Pool` at node-postgres\'s default `max: 10`, no idle timeout', default: 'default: the README passes `new Pool({ connectionString })`' },
    ],
    // A pool of 10 per process
    connections: ({ workers, producers }) => ({ postgres: (workers + producers) * 10 }),
    async open({ url, lanes, perLane, role, handler }) {
        const pool = new Pool({ connectionString: url, max: 10, ...POOL });

        pool.on('error', () => {});

        const driver = new PgDriver(pool);

        if (role === 'setup') {
            await createMigrator(driver).migrateUp();
        }

        const job = defineJob()({ kind: 'bench' });
        const workers = new Workers();

        workers.add(job, ({ job: { args } }) => handler(/** @type {any} */ (args).lane, args));

        const client = new Client(driver, {
            ...role === 'worker' && {
                workers,
                queues: Object.fromEntries(lanes.map(lane => [lane, { maxWorkers: perLane }])),
            },
            logger: false,
        });
        /** @type {{ stop: (options?: object) => Promise<void> } | null} */
        let running = null;

        return {
            // insertMany takes jobs of any queue in one call
            enqueueMany: async (jobs, tx) => {
                await client.insertMany(
                    jobs.map(({ lane, payload }) => ({ job, args: payload, options: { queue: lane, maxAttempts: 1 } })),
                    tx ? { tx } : {},
                );
            },
            start: async () => {
                // A producer's client only inserts: started, it would also elect a leader and run maintenance
                if (role === 'worker') {
                    running = await client.start();
                }
            },
            stop: async () => {
                await running?.stop({ mode: 'cancel', timeout: { seconds: 1 } });
                await pool.end();
            },
        };
    },
};
