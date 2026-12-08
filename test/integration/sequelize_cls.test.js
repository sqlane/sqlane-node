// Sequelize with CLS: a file of its own, as `Sequelize.useCLS()` is global (each test file runs in a module registry of
// its own).
import { setTimeout as sleep } from 'node:timers/promises';
import { createNamespace } from 'cls-hooked';
import { Sequelize } from 'sequelize';
import { afterAll, afterEach, beforeAll, describe, expect, inject, test } from 'vitest';
import { connectTestDatabase } from '../support/test_database.js';
import { dialectOptions } from './helpers/test_adapter.js';
import { sequelizeAdapter } from '../../src/adapters/sequelize.js';
import { createSqlane } from '../../src/index.js';
import { handle, testLane, runnerOf } from '../support/runners.js';

/** @typedef {import('../../src/adapters/sequelize.js').SequelizeConnection} SequelizeConnection */
/** @typedef {import('../../src/types.js').Sqlane<SequelizeConnection>} Sqlane */
/** @typedef {import('../../src/types.js').SqlaneEvent} SqlaneEvent */

const namespace = createNamespace('sqlane-test');

Sequelize.useCLS(namespace);

/**
 * Waits until the condition holds.
 * @param {() => boolean} condition
 * @returns {Promise<void>}
 */
async function waitFor(condition) {
    const deadline = Date.now() + 5000;

    // oxlint-disable-next-line no-await-in-loop -- polls
    while (!condition()) {
        if (Date.now() > deadline) {
            throw new Error('waitFor: timed out');
        }

        // oxlint-disable-next-line no-await-in-loop -- polls
        await sleep(10);
    }
}

/** The Sequelize dialects of the database: MariaDB through mysql2 (mysql) and through the mariadb driver (mariadb) */
const SEQUELIZE_DIALECTS = /** @type {const} */ ({
    mysql: ['mysql'],
    mariadb: ['mysql', 'mariadb'],
    postgres: ['postgres'],
})[inject('databaseDialect')];

describe.each(SEQUELIZE_DIALECTS)('sequelize, dialect %s', (sequelizeDialect) => {
    /** @type {import('../support/test_database.js').TestDatabaseConnection} */
    let database;
    /** @type {any} The app's Sequelize */
    let sequelize;
    /** @type {any} The queue's own Sequelize */
    let queueSequelize;
    let prefixCount = 0;
    /** @type {Sqlane[]} */
    let instances = [];

    /** @returns {Sequelize} */
    function createSequelize() {
        // The protocol of the URL picks the dialect of Sequelize
        return new Sequelize(inject('databaseUrl').replace(/^mysql:/, `${sequelizeDialect}:`), {
            dialect: sequelizeDialect,
            logging: false,
            pool: { max: 4 },
        });
    }

    beforeAll(async () => {
        database = await connectTestDatabase();
        sequelize = createSequelize();
        queueSequelize = createSequelize();
    });

    afterEach(async () => {
        await Promise.all(instances.map(sqlane => sqlane.close({ deadline: 0, mode: 'abandon' })));
        instances = [];
    });

    afterAll(async () => {
        await sequelize?.close();
        await queueSequelize?.close();
        await database?.close();
    });

    /**
     * @param {Partial<import('../../src/types.js').SqlaneOptions<any>>} [options]
     * @returns {Promise<{ sqlane: Sqlane, p: string, events: SqlaneEvent[] }>}
     */
    async function freshSqlane(options = {}) {
        prefixCount++;

        const p = `${database.tablePrefix}${prefixCount}_`;
        /** @type {SqlaneEvent[]} */
        const events = [];
        const sqlane = createSqlane({
            adapter: sequelizeAdapter(queueSequelize, dialectOptions()),
            tablePrefix: p,
            onEvent: event => events.push(event),
            ...options,
        });

        instances.push(sqlane);
        await sqlane.schema.migrate();

        return { sqlane, p, events };
    }

    /**
     * @param {string} p
     * @returns {Promise<string[]>} The statuses, in the order of the ids.
     */
    async function statuses(p) {
        return (await database.query(`SELECT status FROM ${p}jobs ORDER BY id`)).map(row => String(row.status));
    }

    test('enqueue on the instance joins the CLS transaction: it rolls back with it', async () => {
        const { sqlane, p } = await freshSqlane();

        await expect(sequelize.transaction(async () => {
            await sqlane.enqueue({ connection: sequelize, lane: testLane('ping'), payload: {}, dedupeKey: 'rolled_back' });
            throw new Error('rollback');
        })).rejects.toThrow('rollback');
        await sequelize.transaction(async () => {
            await sqlane.enqueue({ connection: sequelize, lane: testLane('ping'), payload: {}, dedupeKey: 'committed' });
            // Not visible before the commit of the CLS transaction
            await expect(statuses(p)).resolves.toStrictEqual([]);
        });

        await expect(statuses(p)).resolves.toStrictEqual(['pending']);
    });

    test('the commit of the CLS transaction wakes the worker at once', async () => {
        const { sqlane, events } = await freshSqlane({ pollInterval: '10s' });

        runnerOf(sqlane).mount([handle('ping', () => {})]);
        await runnerOf(sqlane).start();
        await sleep(100);
        await sequelize.transaction(async () => {
            await sqlane.enqueue({ connection: sequelize, lane: testLane('ping'), payload: {} });
            // The re-probes after the enqueue: 20, 50, 100, 200, then 500 ms
            await sleep(300);
        });

        const committedAt = Date.now();

        await waitFor(() => events.some(event => event.type === 'claimed'));
        expect(Date.now() - committedAt).toBeLessThan(150);
    });

    test('a handler woken by the commit of a CLS transaction does not run in it', async () => {
        const { sqlane, events } = await freshSqlane({ pollInterval: '10s' });
        /** @type {unknown[]} */
        const transactions = [];

        runnerOf(sqlane).mount([handle('ping', () => {
            transactions.push(namespace.get('transaction'));
        })]);
        await runnerOf(sqlane).start();
        await sleep(100);
        await sequelize.transaction(async () => {
            await sqlane.enqueue({ connection: sequelize, lane: testLane('ping'), payload: {} });
            // After the re-probes of the enqueue: the commit wakes the worker
            await sleep(300);
        });
        await waitFor(() => events.some(event => event.type === 'completed'));

        expect(transactions).toStrictEqual([undefined]);
    });

    test('the bulk methods on the instance join the CLS transaction: they roll back with it', async () => {
        const { sqlane } = await freshSqlane();
        const { id } = await sqlane.enqueue({ connection: sequelize, lane: testLane('ping'), payload: {}, delay: '1h' });

        await expect(sequelize.transaction(async () => {
            await expect(sqlane.jobs.cancel({ connection: sequelize, jobIds: [id] })).resolves
                .toMatchObject({ affectedCount: 1 });
            throw new Error('rollback');
        })).rejects.toThrow('rollback');
        await expect(sqlane.jobs.get({ jobId: id })).resolves.toMatchObject({ status: 'pending' });
        await expect(sqlane.jobs.cancel({ connection: sequelize, jobIds: [id] })).resolves
            .toMatchObject({ affectedCount: 1 });
        await expect(sqlane.jobs.get({ jobId: id })).resolves.toMatchObject({ status: 'failed' });
    });

    test('outside a CLS transaction: a transaction of its own', async () => {
        const { sqlane, p } = await freshSqlane();

        await sqlane.enqueue({ connection: sequelize, lane: testLane('ping'), payload: {} });
        await expect(statuses(p)).resolves.toStrictEqual(['pending']);
    });
});
