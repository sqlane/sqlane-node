// Smoke test of the packed package on MySQL, installed as an app installs it (CI job package_smoke):
// `docker compose up -d --wait mysql`, then `npm run mysql`. CI checks the output of steps 2 to 4.
// 1. A job commits with the business data, and runs right after the commit.
// 2. A rollback removes the business data and the job.
// 3. Jobs of one key of a global limit of 1 run one at a time; other keys run alongside.
// 4. A schedule written in the database fires, then is removed.
import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import mysql from 'mysql2/promise';
import {
    createRunner,
    createSqlane,
    defineConcurrencyLimit,
    defineHandler,
    defineLane,
    defineDatabaseScheduleFiring,
    nextScheduledTimes,
    ScheduleNotFoundError,
} from '@sqlane/core';
import { mysql2Adapter } from '@sqlane/core/adapter-mysql2';

const url = process.env.DATABASE_URL ?? 'mysql://root@127.0.0.1:13306/app';
const appPool = mysql.createPool({ uri: url }); // the app's: business transactions
const queuePool = mysql.createPool({ uri: url, connectionLimit: 3 }); // the queue's own: claims, leases, results

// The lane definitions: producers and workers import them
const sendReceipt = defineLane({ name: 'send_receipt' });
const perOrder = defineConcurrencyLimit({ name: 'order', max: 1 }); // one job per order at a time, in the whole cluster
const syncOrder = defineLane({
    name: 'sync_order',
    globalConcurrencyLimits: ({ payload }) => [perOrder.key(payload.orderId)],
    timeout: '1m',
});
const sendDigest = defineLane({ name: 'send_digest' });

const events = new EventEmitter();
const sqlane = createSqlane({
    adapter: mysql2Adapter(queuePool, { dialect: 'mysql' }), // or 'mariadb' on MariaDB
    onEvent: event => events.emit(event.type, event),
});

await sqlane.schema.migrate(); // creates the sqlane_* tables
console.log(`schema ok: ${(await sqlane.schema.getMigrationStatus()).ok}`);
await appPool.query('DROP TABLE IF EXISTS orders');
await appPool.query('CREATE TABLE orders (id INT PRIMARY KEY)');

// The worker: in this process here, usually in other processes too
let committedAt = 0;
const timeline = [];
const startedAt = performance.now();

const runner = createRunner({ sqlane });

runner.mount([
    defineHandler({
        lane: sendReceipt,
        handler: ({ payload }) => {
            console.log(`   send_receipt of order ${payload.orderId} ran ${ms(performance.now() - committedAt)} after the commit`);
        },
    }),
    defineHandler({
        lane: syncOrder,
        handler: async ({ payload, signal }) => {
            timeline.push({ order: payload.orderId, event: 'start', at: performance.now() - startedAt });
            await sleep(200, undefined, { signal }); // the work: stops when sqlane aborts the signal
            timeline.push({ order: payload.orderId, event: 'end', at: performance.now() - startedAt });
        },
    }),
    defineHandler({
        lane: sendDigest,
        handler: ({ payload, job }) => {
            console.log(`   send_digest of user ${payload.userId} ran for ${job.schedule?.key}`);
        },
    }),
    // The handler fires them too; a service without the handler needs this
    defineDatabaseScheduleFiring({ lane: sendDigest }),
]);
await runner.start();

console.log('1. Commit: order 1 and its job');
let done = completions(1);

await transaction(async (connection) => {
    await connection.query('INSERT INTO orders (id) VALUES (?)', [1]);
    await sqlane.enqueue({ connection, lane: sendReceipt, payload: { orderId: 1 } });
});
committedAt = performance.now();
await done;

console.log('2. Rollback: order 2 and its job');
await transaction(async (connection) => {
    await connection.query('INSERT INTO orders (id) VALUES (?)', [2]);
    await sqlane.enqueue({ connection, lane: sendReceipt, payload: { orderId: 2 }, dedupeKey: 'order-2' });
    throw new Error('payment declined');
}).catch(error => console.log(`   rolled back: ${error.message}`));

const [[orders]] = await appPool.query('SELECT COUNT(*) AS n FROM orders WHERE id = 2');
const [[jobs]] = await appPool.query('SELECT COUNT(*) AS n FROM sqlane_jobs WHERE id = ?', ['send_receipt:order-2']);

console.log(`   order 2: ${orders.n} rows in orders, ${jobs.n} jobs`);

console.log('3. A global limit of 1 per order: 3 syncs of order 1, 1 sync of order 3');
done = completions(4);
await sqlane.enqueueMany({
    connection: appPool,
    lane: syncOrder,
    jobs: [1, 1, 1, 3].map(orderId => ({ payload: { orderId } })),
});
await done;
printTimeline();

console.log('4. A schedule in the database: every second, then removed');
done = completions(1);

const digest = { lane: sendDigest, key: 'user-1' };
const timing = { every: '1s' };

let created = null;

await transaction(async (connection) => {
    created = await sqlane.schedules.create({ connection, schedule: { ...digest, timing, payload: { userId: 1 } } });
});

const record = await sqlane.schedules.get({ schedule: digest });
const [then] = nextScheduledTimes({ timing: record.timing, after: created.nextScheduledAt });

const apart = (then.getTime() - created.nextScheduledAt.getTime()) / 1000;

console.log(`   ${record.definedIn}-defined; its times ${apart} s apart`);
await done;

const { affectedCount } = await sqlane.schedules.remove({ connection: appPool, schedule: digest });
const again = await sqlane.schedules.remove({ connection: appPool, schedule: digest }).catch(error => error);

console.log(`   removed ${affectedCount}; removed again: ${again instanceof ScheduleNotFoundError ? 'not found' : again}`);

await sqlane.close();
await appPool.end();
await queuePool.end();

/**
 * Runs func in a transaction of the app: commits when it returns, rolls back when it throws.
 * @param {(connection: import('mysql2/promise').PoolConnection) => Promise<void>} func
 */
async function transaction(func) {
    const connection = await appPool.getConnection();

    try {
        await connection.beginTransaction();
        await func(connection);
        await connection.commit();
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
}

/**
 * @param {number} count
 * @returns {Promise<void>} Resolves when count more jobs have completed.
 */
function completions(count) {
    let left = count;

    return new Promise((resolve) => {
        events.on('completed', function onCompleted() {
            if (--left === 0) {
                events.off('completed', onCompleted);
                resolve();
            }
        });
    });
}

function printTimeline() {
    const origin = timeline[0].at;
    const running = { 1: 0, 3: 0 }; // the syncs running, by order
    let maxOrder1 = 0;
    let overlap = false;

    for (const { order, event, at } of timeline.toSorted((a, b) => a.at - b.at)) {
        running[order] += event === 'start' ? 1 : -1;
        maxOrder1 = Math.max(maxOrder1, running[1]);
        overlap ||= running[1] > 0 && running[3] > 0;
        console.log(`   ${ms(at - origin).padStart(6)}  sync of order ${order} ${event}s`);
    }

    console.log(`   order 1: at most ${maxOrder1} sync at a time; order 3 ran alongside: ${overlap ? 'yes' : 'no'}`);
}

/**
 * @param {number} value
 * @returns {string}
 */
function ms(value) {
    return `${Math.round(value)} ms`;
}
