// The example of the README: an order and its job commit together, and a worker runs the job after the commit. Its
// region `hero` is the code of the website's home page (docs/snippets/hero.md), at most 60 columns wide. Both are
// copies, which `node scripts/check_doc_blocks.js --fix` updates.
// #region readme
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { createRunner, createSqlane, defineHandler, defineLane } from '@sqlane/core';
import { drizzleAdapter } from '@sqlane/core/adapter-drizzle';
import { orders } from './schema.js';

const url = process.env.DATABASE_URL;
const appPool = new Pool({ connectionString: url }); // yours
const queuePool = new Pool({ connectionString: url, max: 3 }); // sqlane's own

// Without a listener, pg ends the process when a connection is lost
for (const pool of [appPool, queuePool]) {
    pool.on('error', console.error);
    pool.on('connect', client => client.on('error', console.error));
}

const db = drizzle({ client: appPool });
const queueDb = drizzle({ client: queuePool });

const sendReceipt = defineLane<{ orderId: number }>({ name: 'send_receipt' });
const sqlane = createSqlane({ adapter: drizzleAdapter(queueDb, { dialect: 'postgres' }) });
await sqlane.schema.migrate(); // creates the sqlane_* tables
const runner = createRunner({ sqlane });

// #region hero
// The order and its job commit together, or not at all
await db.transaction(async (tx) => {
    const [order] = await tx.insert(orders)
        .values({ total: 42 }).returning();
    await sqlane.enqueue({
        connection: tx,
        lane: sendReceipt,
        payload: { orderId: order.id },
    });
});

// After the commit, a worker runs the job
runner.mount([defineHandler({
    lane: sendReceipt,
    handler: ({ payload }) => emailReceipt(payload.orderId),
})]);
// #endregion
await runner.start();
// #endregion

/**
 * Stands in for a call to your mail API.
 * @param {number} orderId The order of the receipt.
 */
async function emailReceipt(orderId: number) {
    console.log(`receipt sent for order ${orderId}`);
}
