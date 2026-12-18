// sqlane, from this checkout: a lane per job name with a local limit, the pg adapter with NOTIFY wakes.
import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { pgAdapter } from '../../../../src/adapters/pg.js';
import { createRunner, createSqlane, defineConcurrencyLimit, defineHandler, defineLane } from '../../../../src/index.js';
import { byLane, POOL } from './common.mjs';

/** The queue's own pool: docs/quick_start.md recommends 2 or 3 */
const POOL_MAX = 3;
const { version } = JSON.parse(readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8'));

/** @type {import('./common.mjs').Adapter} */
export const adapter = {
    id: 'sqlane',
    name: 'sqlane',
    version,
    repo: 'https://github.com/sqlane/sqlane-node',
    backend: 'postgres',
    transactional: true,
    enqueue: 'bulk in transaction',
    laneLimit: true,
    processCap: true,
    mapping: 'a lane per job name with `localConcurrencyLimits` of 4; `localMaxConcurrency: 200` per process',
    retention: 'completed jobs kept 1 hour (`retention.completed`)',
    settings: [
        { setting: '`localMaxConcurrency: 200`', default: '10', why: 'the process cap of every library that has one: a process runs no more jobs at once than its database pool can serve' },
        { setting: '`notify: true` on the pg adapter: NOTIFY wakes the other processes', default: 'off: a poll' },
        { setting: 'a pg `Pool` of 3 per process (the queue\'s own pool), no idle timeout', default: 'the application passes its pool', why: 'docs recommend 2 or 3: docs/quick_start.md, docs/learn/lanes_enqueue_and_runners.md#two-pools' },
    ],
    // A pool of 3 per process
    connections: ({ workers, producers }) => ({ postgres: (workers + producers) * POOL_MAX }),
    async open({ url, lanes, perLane, processCap, role, handler }) {
        const pool = new Pool({ connectionString: url, max: POOL_MAX, ...POOL });

        // A server that closes an idle connection must not kill the process
        pool.on('error', () => {});

        const sqlane = createSqlane({ adapter: pgAdapter(pool, { dialect: 'postgres', notify: true }) });

        if (role === 'setup') {
            await sqlane.schema.migrate();
        }

        const definitions = new Map(lanes.map(name => [name, defineLane({ name, maxAttempts: 1 })]));
        // Only a worker has a runner: a producer's enqueue needs none, and a runner would poll and maintain
        const runner = role === 'worker'
            ? createRunner({ sqlane, localMaxConcurrency: processCap })
            : null;

        // A local limit is a setting of the handler, not of the lane: each process counts its own jobs
        runner?.mount([...definitions.values()].map(lane => defineHandler({
            lane,
            handler: ({ job, payload }) => handler(job.lane, payload),
            localConcurrencyLimits: [defineConcurrencyLimit({ name: `${lane.name}_slots`, max: perLane })],
        })));

        return {
            // enqueueMany takes one lane: a call per lane, one after the other on the transaction's connection
            enqueueMany: async (jobs, client) => {
                for (const [lane, payloads] of byLane(jobs)) {
                    // oxlint-disable-next-line no-await-in-loop -- one connection: one call after the other
                    await sqlane.enqueueMany({
                        connection: client ?? pool,
                        lane: definitions.get(lane),
                        jobs: payloads.map(payload => ({ payload })),
                    });
                }
            },
            start: async () => {
                await runner?.start();
            },
            stop: async () => {
                await sqlane.close({ deadline: 0 });
                await pool.end();
            },
        };
    },
};
