// MySQL and MariaDB: the locks of the claim, the completion and the unblock of jobs with global limits. Each statement
// locks its own rows only: a lock on a row or an index entry of another transaction is a deadlock under load.
// PostgreSQL locks rows only, never index entries.
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, test } from 'vitest';
import { mysql2Executor } from '../../src/adapters/executors.js';
import { createSqlane, defineConcurrencyLimit, defineLane } from '../../src/index.js';
import * as mariadbFinal from '../../src/store/mariadb_final.js';
import * as mariadbWorker from '../../src/store/mariadb_worker.js';
import * as mysqlFinal from '../../src/store/mysql_final.js';
import * as mysqlWorker from '../../src/store/mysql_worker.js';
import { createTestAdapter } from './helpers/test_adapter.js';
import { connectTestDatabase } from '../support/test_database.js';

const isMariadb = inject('databaseDialect') === 'mariadb';
const worker = isMariadb ? mariadbWorker : mysqlWorker;
const final = isMariadb ? mariadbFinal : mysqlFinal;

describe.runIf(inject('databaseDialect') !== 'postgres')('mysql, mariadb: the locks of the jobs with global limits', () => {
    /** @type {import('../support/test_database.js').TestDatabaseConnection} */
    let database;
    /** @type {import('./helpers/test_adapter.js').TestAdapter} */
    let testAdapter;
    /** @type {import('mysql2/promise').PoolConnection} Another transaction, which holds a row */
    let other;
    /** @type {import('mysql2/promise').PoolConnection} The transaction of the claim or the completion */
    let worked;
    let prefixCount = 0;

    beforeAll(async () => {
        database = await connectTestDatabase();
        testAdapter = createTestAdapter();
    });

    // Two transactions at READ COMMITTED, as those of the queue. A lock wait fails after a second
    beforeEach(async () => {
        const pool = /** @type {import('mysql2/promise').Pool} */ (testAdapter.pool);

        other = await pool.getConnection();
        worked = await pool.getConnection();

        for (const connection of [other, worked]) {
            // oxlint-disable-next-line no-await-in-loop -- one connection after the other
            await connection.query('SET SESSION innodb_lock_wait_timeout = 1');
            // oxlint-disable-next-line no-await-in-loop -- one connection after the other
            await connection.query('SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED');
            // oxlint-disable-next-line no-await-in-loop -- one connection after the other
            await connection.beginTransaction();
        }
    });

    afterEach(() => {
        // Closed: their transactions roll back, their settings go
        other.destroy();
        worked.destroy();
    });

    afterAll(async () => {
        await testAdapter?.close();
        await database?.close();
    });

    /**
     * @param {number} count
     * @param {{ lanes?: string[], keys?: string[] }} [options] keys: more keys of each job, one slot each.
     * @returns {Promise<{ p: string, ids: string[] }>} Tables of their own, with due jobs on the key `shared`.
     */
    async function dueJobs(count, { lanes = ['l'], keys = [] } = {}) {
        prefixCount++;

        const p = `${database.tablePrefix}${prefixCount}_`;
        const sqlane = createSqlane({ adapter: testAdapter.adapter, tablePrefix: p });
        const shared = defineConcurrencyLimit({ name: 'shared', max: 1000 });
        const own = defineConcurrencyLimit({ name: 'own', max: 1 });
        /** @type {string[]} */
        const ids = [];

        await sqlane.schema.migrate();

        for (let n = 0; n < count; n++) {
            // oxlint-disable-next-line no-await-in-loop -- in the order of the ids
            const { id } = await sqlane.enqueue({
                connection: testAdapter.pool,
                lane: defineLane({
                    name: lanes[n % lanes.length],
                    timeout: '1m',
                    globalConcurrencyLimits: () => [shared, ...keys.map(key => own.key(`${key}${n}`))],
                }),
                payload: {},
                runAt: new Date(Date.now() - 5000),
            });

            ids.push(id);
        }

        await database.query(`ANALYZE TABLE ${p}jobs`);

        return { p, ids };
    }

    /**
     * @param {string} p
     * @param {string} key
     * @param {number} slots
     * @returns {Promise<unknown>} The first slots of the key are of another job.
     */
    const takeSlots = (p, key, slots) => database.query(`
        INSERT INTO ${p}concurrency_slots (limit_key, slot, job_id, lock_token, created_at)
        VALUES ${Array.from({ length: slots }, () => '(?, ?, \'other\', \'other\', UTC_TIMESTAMP(3))').join(', ')}
    `, Array.from({ length: slots }, (_, slot) => [key, slot]).flat());

    /**
     * An executor that takes the first slots of the shared key for another job, once the claim has read the held slots.
     * @param {string} p
     * @param {number} slots
     * @returns {import('../../src/types.js').Executor}
     */
    function losingTheSlots(p, slots) {
        const executor = mysql2Executor(worked);

        return {
            ...executor,
            query: async (sql, params) => {
                const rows = await executor.query(sql, params);

                if (sql.includes('SELECT s.limit_key, s.slot')) {
                    await takeSlots(p, 'shared', slots);
                }

                return rows;
            },
        };
    }

    /**
     * Waits up to 5 s until `worked` waits for a lock of the test (GET_LOCK).
     * @returns {Promise<void>}
     */
    async function untilStopped() {
        const deadline = Date.now() + 5000;

        while (Date.now() < deadline) {
            // oxlint-disable-next-line no-await-in-loop -- polls
            const [row] = await database.query(
                'SELECT state FROM information_schema.processlist WHERE id = ?',
                [worked.threadId],
            );

            if (row?.state === 'User lock') {
                return;
            }

            // oxlint-disable-next-line no-await-in-loop -- polls
            await sleep(10);
        }

        throw new Error('The statement did not read the paused lanes');
    }

    /**
     * Stops each statement that reads the paused lanes at a job of the lane `stopped`, but those of `other`.
     * @param {string} p
     * @returns {Promise<void>}
     */
    async function stopAtPausedLane(p) {
        await database.query(`RENAME TABLE ${p}paused_lanes TO ${p}paused_table`);
        await database.query(`INSERT INTO ${p}paused_table (lane, paused_at) VALUES ('stopped', UTC_TIMESTAMP(3))`);
        await database.query(`CREATE VIEW ${p}paused_lanes AS SELECT lane, paused_at FROM ${p}paused_table
            WHERE GET_LOCK(CONCAT('${p}', lane), 10) = 1`);
        await worked.query('SET SESSION innodb_snapshot_isolation = ON');
        await other.query('SELECT GET_LOCK(?, 0)', [`${p}stopped`]);
    }

    /**
     * Changes the job once `worked` has stopped, then lets it go on.
     * @param {string} p
     * @param {string} id
     * @returns {Promise<void>}
     */
    async function changeMeanwhile(p, id) {
        await untilStopped();
        await database.query(`UPDATE ${p}jobs SET max_attempts = 77 WHERE id = ?`, [id]);
        await other.query('SELECT RELEASE_ALL_LOCKS()');
    }

    /**
     * @param {string} p
     * @returns {Promise<void>}
     */
    async function dropView(p) {
        // The transactions hold the view
        await other.rollback();
        await worked.rollback();
        await database.query(`DROP VIEW ${p}paused_lanes`);
    }

    /**
     * @param {string} p
     * @param {string[]} candidateIds
     * @param {{ executor?: import('../../src/types.js').Executor,
     *     pick?: import('../../src/store/store.js').ClaimParams['pick'] }} [options]
     * @returns {Promise<import('../../src/store/store.js').ClaimResult>} In the transaction of `worked`, still open.
     */
    const claim = (p, candidateIds, { executor = mysql2Executor(worked), pick = locked => locked } = {}) =>
        worker.claim(executor, p, {
            candidateIds, fullIds: [], lockToken: 'T', lockedBy: 'test:T', leaseMs: 60_000, pick,
        });

    test('a claim holds no lock on a job that it skipped: the transaction that holds the job can write it', async () => {
        // As many ids as due jobs: MySQL reads an index of the lane, unless the statement names the primary key
        const { p, ids } = await dueJobs(5);

        await other.query(`SELECT id FROM ${p}jobs WHERE id = ? FOR UPDATE`, [ids[0]]);

        /** @type {string[]} */
        const locked = [];

        await claim(p, ids, {
            pick: (jobs) => {
                locked.push(...jobs.map(job => job.id));

                return [];
            },
        });

        expect(locked).toStrictEqual(ids.slice(1));
        // The status is in the indexes of the lane: the write needs their entries
        await expect(mysql2Executor(other).run(`UPDATE ${p}jobs SET status = 'running' WHERE id = ?`, [ids[0]]))
            .resolves.toBe(1);
    });

    test('a completion of most of the running jobs does not wait for a slot that another transaction holds', async () => {
        const { p, ids } = await dueJobs(30);
        const { jobs } = await claim(p, ids);

        await worked.commit();
        await worked.beginTransaction();
        await database.query(`ANALYZE TABLE ${p}concurrency_slots`);
        await other.query(`SELECT slot FROM ${p}concurrency_slots WHERE limit_key = 'shared' AND slot = 29 FOR UPDATE`);

        await expect(final.completeJobs(mysql2Executor(worked), p, jobs.slice(0, 25)))
            .resolves.toMatchObject({ changed: 25 });
        await worked.commit();
        await expect(database.query(`SELECT slot FROM ${p}concurrency_slots ORDER BY slot`))
            .resolves.toStrictEqual([25, 26, 27, 28, 29].map(slot => ({ slot })));
    });

    test('a claim that gives slots back does not wait for a slot that another transaction holds', async () => {
        const { p, ids } = await dueJobs(5, { keys: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'] });

        await takeSlots(p, 'other', 1);
        await other.query(`SELECT slot FROM ${p}concurrency_slots WHERE limit_key = 'other' FOR UPDATE`);

        // Each job gets all its slots but that of the shared key, and gives them back
        const { jobs } = await claim(p, ids, { executor: losingTheSlots(p, ids.length) });

        await worked.commit();
        expect(jobs).toStrictEqual([]);
        await expect(database.query(`SELECT COUNT(*) AS slots FROM ${p}concurrency_slots WHERE lock_token = 'T'`))
            .resolves.toStrictEqual([{ slots: 0 }]);
    });

    // innodb_snapshot_isolation (MariaDB 10.11.8 and later; ON by default from 11.6.2, ON here on 10.11 too). The read
    // of the paused lanes opens the read view of a statement that locks jobs. Here it stops right there, on a lock of
    // the test, and a change of the next job commits, as an unblock or a claim does under load
    describe.runIf(isMariadb)('mariadb: a job changed during the statement that locks it', () => {
        test('claimed as it is now, no 1020', async () => {
            const { p, ids: [pausedId, id] } = await dueJobs(2, { lanes: ['stopped', 'l'] });

            await stopAtPausedLane(p);

            try {
                const claiming = Promise.allSettled([claim(p, [pausedId, id])]);

                await changeMeanwhile(p, id);
                await expect(claiming).resolves.toMatchObject([{ value: { jobs: [{ id, maxAttempts: 77 }] } }]);
            } finally {
                await dropView(p);
            }
        });

        // Without the paused lanes of a recent probe, or with many of them, an unblock reads them in its statement
        test.each([
            { on: 'a concurrency key', key: 'shared', run: mariadbFinal.unblock, unblocked: ['l'] },
            { on: 'a rate key', key: '@api', run: mariadbFinal.unblockRates, unblocked: { lanes: ['l'] } },
        ])('unblocked from $on, no 1020', async ({ key, run, unblocked }) => {
            const { p, ids: [, id] } = await dueJobs(2, { lanes: ['stopped', 'l'] });

            await database.query(`UPDATE ${p}jobs SET status = 'blocked', blocked_on = ?, rate_limits = ?`, [
                key,
                JSON.stringify([{ key: '@api', max: 5, per_us: 1_000_000, burst: 5, cost: 1 }]),
            ]);
            await stopAtPausedLane(p);

            try {
                // Its first read, without locks, on `other`: it does not stop there
                const unblocking = Promise.allSettled([run(mysql2Executor(other), p, [key], {
                    inTransaction: func => func(mysql2Executor(worked)),
                })]);

                await changeMeanwhile(p, id);
                await expect(unblocking).resolves.toMatchObject([{ value: unblocked }]);
            } finally {
                await dropView(p);
            }
        });
    });
});
