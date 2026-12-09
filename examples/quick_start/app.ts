import { setTimeout as sleep } from 'node:timers/promises';
import { pool } from './db.js';
import { placeOrder } from './orders.js';
import { queuePool, sqlane } from './sqlane.js';
import { runner } from './worker.js';

await runner.start();
// At shutdown, running jobs get up to 30 s to finish
process.once('SIGTERM', () => sqlane.close({ deadline: '30s' }));

const { orderId, jobId } = await placeOrder(42);
console.log(`order ${orderId} placed, job ${jobId} enqueued`);

// A worker runs until it is stopped: this one stops after its job
let job = await sqlane.jobs.get({ jobId });
while (job?.status === 'pending' || job?.status === 'running') {
    await sleep(100);
    job = await sqlane.jobs.get({ jobId });
}
console.log(`job ${jobId}: ${job?.status}`);

await sqlane.close({ deadline: '30s' });
await Promise.all([pool.end(), queuePool.end()]);
