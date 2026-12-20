// PostgreSQL: the plans of the statements of a runner on the jobs, as the jobs table grows. A file of its own: the pg
// executor names at most 1000 SQL texts per process, and the tables of other tests (a prefix each) would use them up.
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, inject, test } from 'vitest';
import { pgAdapter } from '../../src/adapters/pg.js';
import { createSqlane } from '../../src/index.js';
import { createStore } from '../../src/store/store.js';
import { recordingAdapter } from './helpers/statements.js';
import { createTestAdapter } from './helpers/test_adapter.js';
import { connectTestDatabase } from '../support/test_database.js';
import { testLane } from '../support/runners.js';

const LEASE_MS = 240_000;

/** @type {import('../support/test_database.js').TestDatabaseConnection} */
let database;
/** @type {import('./helpers/test_adapter.js').TestAdapter} */
let testAdapter;

beforeAll(async () => {
    database = await connectTestDatabase();
    testAdapter = createTestAdapter();
});

afterAll(async () => {
    await testAdapter?.close();
    await database?.close();
});

/**
 * @returns {Promise<{ p: string, sqlane: import('../../src/types.js').Sqlane<any> }>} Migrated tables of their own.
 */
async function freshTables() {
    const p = `${database.tablePrefix}plans_`;
    const sqlane = createSqlane({ adapter: testAdapter.adapter, tablePrefix: p });

    await sqlane.schema.migrate();

    return { p, sqlane };
}

/**
 * @param {number} secondsAgo
 * @returns {Date}
 */
function ago(secondsAgo) {
    return new Date(Date.now() - (secondsAgo * 1000));
}

/**
 * @param {string} name
 * @param {number} tie
 * @returns {import('../../src/store/store.js').DueRequest}
 */
function request(name, tie) {
    return { name, maxJobs: 2, running: 0, weight: 1, limits: [tie], tie };
}

/**
 * @param {string} table
 * @returns {Promise<number>} PostgreSQL: the sequential scans of the table so far.
 */
async function seqScans(table) {
    const [row] = await database.query('SELECT seq_scan FROM pg_stat_user_tables WHERE relname = $1', [table]);

    return Number(row.seq_scan);
}

describe.runIf(inject('databaseDialect') === 'postgres')('postgres: the plans of a worker\'s statements', () => {
    test('statements prepared on an empty jobs table keep their plans; once it holds 20k jobs, the probe, claim and completion read none of it in full', async () => {
        const { p, sqlane } = await freshTables();
        // One connection: the statements that it prepared on the empty table would be those that it runs on the full
        // one. The size of the table read before each statement, not each second
        const pool = new Pool({ connectionString: inject('databaseUrl'), max: 1 });
        const store = createStore(pgAdapter(pool, { dialect: 'postgres' }), p, undefined, { tableSizeCheckMs: 0 });
        const lanes = ['a', 'b'];
        const requests = lanes.map((name, tie) => request(name, tie));
        /**
         * @param {string} token
         * @returns {Promise<number>} The jobs claimed and completed.
         */
        const claimAndComplete = async (token) => {
            await store.probe(null);

            const { jobs } = await store.claimDue({
                requests, limitRooms: [2, 2], free: 4, lockToken: token, lockedBy: `test:${token}`, leaseMs: LEASE_MS,
                choose: rows => rows,
            });

            await store.completeJobs(jobs);

            return jobs.length;
        };

        try {
            // Analyzed empty, as autovacuum leaves a queue that drained
            await database.query(`ANALYZE ${p}jobs`);

            // PostgreSQL keeps a generic plan of a prepared statement from its sixth run on
            for (let round = 0; round < 8; round++) {
                for (const name of lanes) {
                    // oxlint-disable-next-line no-await-in-loop -- one round after the other
                    await sqlane.enqueue({
                        connection: testAdapter.pool, lane: testLane(name), payload: {}, runAt: ago(1),
                    });
                }

                // oxlint-disable-next-line no-await-in-loop -- one round after the other
                await expect(claimAndComplete(`W${round}`)).resolves.toBe(2);
            }

            // The probe, the claim and the completion: prepared once each, and run by their cached generic plans, not
            // planned at each run
            const { rows: [kept] } = await pool.query(`
                SELECT count(*)::integer AS prepared, (count(*) FILTER (WHERE generic_plans > 0))::integer AS generic
                  FROM pg_prepared_statements WHERE statement LIKE '%sqlane: planned at size band%'
            `);

            expect(kept).toStrictEqual({ prepared: 3, generic: 3 });

            for (const name of lanes) {
                // oxlint-disable-next-line no-await-in-loop -- one lane after the other
                await sqlane.enqueueMany({
                    connection: testAdapter.pool,
                    lane: testLane(name),
                    jobs: Array.from({ length: 10_000 }, () => ({ payload: {}, runAt: ago(1) })),
                });
            }

            // The statistics of the connection's statements so far, then of the ones on the full table
            await pool.query('SELECT pg_stat_force_next_flush()');

            const before = await seqScans(`${p}jobs`);

            await expect(claimAndComplete('FULL')).resolves.toBe(4);
            await pool.query('SELECT pg_stat_force_next_flush()');

            expect(await seqScans(`${p}jobs`) - before).toBe(0);
        } finally {
            await pool.end();
        }
    });

    test('the claim of several lanes plans at the cost of the jobs it may take, not of the backlogs of its lanes', async () => {
        // A plan whose cost grows with the backlog of a lane passes jit_above_cost (100000 by default) at about 35k
        // pending jobs a lane: each claim then compiled its expressions, 30 ms, for a few jobs
        const { p, sqlane } = await freshTables();
        const pool = new Pool({ connectionString: inject('databaseUrl'), max: 1 });
        /** @type {import('./helpers/statements.js').Statement[]} */
        const statements = [];
        const store = createStore(recordingAdapter(pgAdapter(pool, { dialect: 'postgres' }), statements), p);
        const lanes = ['a', 'b'];
        /** @param {number} jobs Added to each lane. */
        const add = async (jobs) => {
            for (const name of lanes) {
                // oxlint-disable-next-line no-await-in-loop -- one lane after the other
                await sqlane.enqueueMany({
                    connection: testAdapter.pool,
                    lane: testLane(name),
                    jobs: Array.from({ length: jobs }, () => ({ payload: {}, runAt: ago(1) })),
                });
            }

            await database.query(`ANALYZE ${p}jobs`);
        };
        /** @returns {Promise<number>} The planned cost of the claim of the lanes, as the runner sends it. */
        const claimCost = async () => {
            statements.length = 0;
            await store.claimDue({
                requests: lanes.map((name, tie) => request(name, tie)), limitRooms: [2, 2], free: 4, lockToken: 'T',
                lockedBy: 'test:T', leaseMs: LEASE_MS, choose: rows => rows,
            });

            const claim = statements.find(statement => statement.sql.includes('SKIP LOCKED'));
            const [row] = /** @type {{ 'QUERY PLAN': { Plan: { 'Total Cost': number } }[] }[]} */ (
                await database.query(`EXPLAIN (FORMAT JSON) ${claim?.sql}`, claim?.params));

            return row['QUERY PLAN'][0].Plan['Total Cost'];
        };

        try {
            await add(2000);

            const shallow = await claimCost();

            await add(38_000);

            await expect(claimCost()).resolves.toBeLessThan(2 * shallow);
        } finally {
            await pool.end();
        }
    });
});
