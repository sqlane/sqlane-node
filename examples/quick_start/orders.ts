import { db } from './db.js';
import { sendReceipt } from './jobs.js';
import { orders } from './schema.js';
import { sqlane } from './sqlane.js';

export async function placeOrder(total: number) {
    return db.transaction(async (tx) => {
        const [order] = await tx.insert(orders).values({ total }).returning();
        const { id } = await sqlane.enqueue({
            connection: tx, // commits with the order, or rolls back with it
            lane: sendReceipt,
            payload: { orderId: order.id },
            dedupeKey: `receipt-${order.id}`, // a second enqueue adds nothing
        });

        return { orderId: order.id, jobId: id };
    });
}
