import { setTimeout as sleep } from 'node:timers/promises';
import { createRunner, defineHandler } from '@sqlane/core';
import { sendReceipt } from './jobs.js';
import { sqlane } from './sqlane.js';

export const runner = createRunner({ sqlane, localMaxConcurrency: 10 });

runner.mount([
    defineHandler({
        lane: sendReceipt,
        handler: async ({ payload, signal }) => {
            await sendReceiptEmail(payload.orderId, signal);
        },
    }),
]);

// Stands in for a call to your mail API, which gets the signal
async function sendReceiptEmail(orderId: number, signal: AbortSignal) {
    await sleep(100, undefined, { signal });
    console.log(`receipt sent for order ${orderId}`);
}
