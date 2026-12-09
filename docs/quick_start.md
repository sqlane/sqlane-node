# Quick start

The steps below build an app with Drizzle on PostgreSQL. With another library, only the adapter and
the transaction code change ([adapters](adapters.md)).

**0. Install.** sqlane has no dependencies: it runs over the driver or ORM that your app already has.

```sh
npm install @sqlane/core
```

**1. Define your lanes.** A lane, such as `send_receipt`, is the jobs that share a name: also their queue. Keep the
definitions in a module that producers and workers both import. The type parameter types the payload in `enqueue`
and in the handler.

```ts
// jobs.ts
import { defineLane } from '@sqlane/core';

export const sendReceipt = defineLane<{ orderId: number }>({
    name: 'send_receipt',
    maxAttempts: 5,
    timeout: '1m',
});
```

**2. Create the instance and the tables.** Give sqlane a small pool of its own, with 2–3 connections, so the queue and
your app never wait for each other's connections. `schema.migrate()` creates the `sqlane_*` tables and is safe to run
from several processes at once. To run it from your own migration tool, pin a version in each migration file: see
[`schema.migrate`](api.md#sqlaneschemamigrate).

```ts
// sqlane.ts
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { createSqlane } from '@sqlane/core';
import { drizzleAdapter } from '@sqlane/core/adapter-drizzle';

const url = process.env.DATABASE_URL;
const queuePool = new Pool({ connectionString: url, max: 3 }); // sqlane's own
const queueDb = drizzle({ client: queuePool });

export const sqlane = createSqlane({
    // notify: NOTIFY wakes the workers of every process at the commit
    adapter: drizzleAdapter(queueDb, { dialect: 'postgres', notify: true }),
});

await sqlane.schema.migrate();
```

**3. Enqueue in your transaction.** Pass your transaction to `enqueue` as `connection`: the job commits or rolls back
with the order. The job settings sit beside `payload`: a `dedupeKey` deduplicates, and `delay` runs the job later
([job settings](api.md#sqlaneenqueue)).

```ts
// orders.ts
import { db } from './db.js';
import { sendReceipt } from './jobs.js';
import { orders } from './schema.js';
import { sqlane } from './sqlane.js';

export async function placeOrder(total: number) {
    await db.transaction(async (tx) => {
        const [order] = await tx.insert(orders).values({ total }).returning();
        await sqlane.enqueue({
            connection: tx,
            lane: sendReceipt,
            payload: { orderId: order.id },
            dedupeKey: `receipt-${order.id}`, // deduplicates
        });
    });
}
```

**4. Handle jobs, start the runner, close on shutdown.** The runner of a process (`createRunner`) runs the handlers
that it mounts; a process that only enqueues creates none. Pass the handler's `signal` to APIs that accept
one, such as `fetch`: it aborts on a timeout or a shutdown. A handler must stop when it aborts: one that runs on past its lease can
exceed a concurrency limit ([guarantees](design.md#guarantees)).

```ts
// worker.ts
import { createRunner, defineHandler } from '@sqlane/core';
import { sendReceipt } from './jobs.js';
import { sqlane } from './sqlane.js';

const runner = createRunner({ sqlane, localMaxConcurrency: 10 });

runner.mount([
    defineHandler({
        lane: sendReceipt,
        handler: async ({ payload, signal }) => {
            await sendReceiptEmail(payload.orderId, { signal }); // your code
        },
    }),
]);
await runner.start();
process.once('SIGTERM', () => sqlane.close({ deadline: '30s' })); // stops the runner: running jobs get up to 30s
```
