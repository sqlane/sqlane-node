# Quick start

This page builds a small app with Drizzle on PostgreSQL. The app saves an order, and in the same transaction a job
that sends its receipt. A worker runs the job after the commit. It takes about 10 minutes.

To skip the typing, [the complete app](#the-complete-app) gets the finished app and runs it.

## Requirements

- Node.js 22.12 or later.
- Docker, which runs PostgreSQL for this page. Your own PostgreSQL 15 or later works too: set `DATABASE_URL` to it.

sqlane also runs on MySQL 8.4 and MariaDB 10.11 or later; see [supported versions](design.md#supported-versions).

> [!IMPORTANT]
> **Not on Drizzle and PostgreSQL?** The steps stay the same, with these changes.
>
> - **Another library.** `db.ts`, `sqlane.ts` and the transaction in `orders.ts` change. Your library's section in
>   [Adapters](adapters.md#pick-your-library) shows them.
> - **`notify`** works on PostgreSQL only, with the pg, postgres.js and Drizzle adapters. Elsewhere, leave it out.
>   Workers in other processes then find a new job at their next poll, every 5 seconds by default, or at once with a
>   [hint](api.md#hint). See [wake-up after the commit](learn/lanes_enqueue_and_runners.md#wake-up-after-the-commit).
> - **MySQL and MariaDB** need strict mode in `sql_mode`. The default parameter group of Amazon RDS and Aurora MySQL
>   fails this check: see [the server check](adapters.md#the-dialect-and-the-server-check).
> - **Prisma** proposes to drop the sqlane tables unless you list them as external tables: see
>   [Prisma](adapters.md#prisma).

## 1. Start a database

Create a folder for the app, and save `compose.yaml` in it. It runs PostgreSQL 18 in Docker.

<!-- embed: examples/quick_start/compose.yaml -->

```yaml [compose.yaml]
services:
  postgres:
    image: postgres:18
    environment:
      # No password: the port is reachable from this machine only
      POSTGRES_HOST_AUTH_METHOD: trust
      POSTGRES_DB: app
    # 15432: no clash with a PostgreSQL of your own
    ports: ['127.0.0.1:15432:5432']
    healthcheck:
      test: ['CMD', 'pg_isready', '--host=127.0.0.1', '--username=postgres']
      interval: 2s
      retries: 60
```

Start the database:

```sh
docker compose up --detach --wait
```

## 2. Install

Make the folder an npm package of ES modules, then install sqlane, Drizzle and pg. sqlane has no dependencies: it
runs over the driver or ORM that your app already has. [tsx](https://tsx.is) runs the TypeScript files of this page.

```sh
npm init --yes
npm pkg set type=module
npm install @sqlane/core drizzle-orm pg
npm install --save-dev tsx @types/node @types/pg
```

## 3. Connect your app to the database

These two files are the usual Drizzle setup, and your own app has them already. `db.ts` creates your app's pool, and
`schema.ts` declares the `orders` table.

<!-- embed: examples/quick_start/db.ts -->

```ts [db.ts]
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';

// The database of compose.yaml, unless DATABASE_URL names another
export const databaseUrl = process.env.DATABASE_URL
    ?? 'postgres://postgres@127.0.0.1:15432/app';

// Your app's pool: your transactions and your handlers use it
export const pool = new Pool({ connectionString: databaseUrl });
// Without a listener, pg ends the process when a connection is lost
pool.on('error', console.error);
pool.on('connect', client => client.on('error', console.error));
export const db = drizzle({ client: pool });
```

<!-- embed: examples/quick_start/schema.ts -->

```ts [schema.ts]
import { integer, pgTable, serial } from 'drizzle-orm/pg-core';

export const orders = pgTable('orders', {
    id: serial('id').primaryKey(),
    total: integer('total').notNull(),
});
```

## 4. Create the sqlane instance

Give sqlane a small pool of its own, with 2 or 3 connections, so that the queue and your app never wait for each other's
connections ([two pools](learn/lanes_enqueue_and_runners.md#two-pools)). [`createSqlane`](api.md#createsqlane) creates
the sqlane instance over that pool, through [`drizzleAdapter`](adapters.md#drizzle). Create one instance per process, in
`sqlane.ts`, and import it from the other files. With `notify: true`, PostgreSQL wakes the workers of every process at
the commit.

<!-- embed: examples/quick_start/sqlane.ts -->

```ts [sqlane.ts]
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { createSqlane } from '@sqlane/core';
import { drizzleAdapter } from '@sqlane/core/adapter-drizzle';
import { databaseUrl } from './db.js';

// sqlane's own small pool, apart from your app's
export const queuePool = new Pool({ connectionString: databaseUrl, max: 3 });
// Without a listener, pg ends the process when a connection is lost
queuePool.on('error', console.error);
queuePool.on('connect', client => client.on('error', console.error));
const queueDb = drizzle({ client: queuePool });

export const sqlane = createSqlane({
    // notify: NOTIFY wakes the workers of every process at the commit
    adapter: drizzleAdapter(queueDb, { dialect: 'postgres', notify: true }),
});
```

## 5. Create the tables

[`sqlane.schema.migrate`](api.md#sqlaneschemamigrate) creates the `sqlane_*` tables, and updates them after an upgrade.
Run it at deploy, before the new version of your app runs jobs. `migrate.ts` also creates the `orders` table, which
your own migration tool creates in your app.

<!-- embed: examples/quick_start/migrate.ts -->

```ts [migrate.ts]
import { sql } from 'drizzle-orm';
import { db, pool } from './db.js';
import { queuePool, sqlane } from './sqlane.js';

// The sqlane_* tables: safe to run from several processes at once
const { applied } = await sqlane.schema.migrate();
console.log(`sqlane migrations applied: ${applied.join(', ') || 'none'}`);

// Your app's table: in your app, your own migration tool creates it
await db.execute(sql`
    CREATE TABLE IF NOT EXISTS orders (
        id serial PRIMARY KEY,
        total integer NOT NULL
    )
`);
console.log('orders table ready');

await Promise.all([pool.end(), queuePool.end()]);
```

```sh
npx tsx migrate.ts
```

You should see:

```text
sqlane migrations applied: 0001_initial, 0002_pending_order, …
orders table ready
```

A second run applies no migration: `sqlane migrations applied: none`. An `ECONNREFUSED` error means that the database
is not up: run step 1 again.

## 6. Define a lane

A lane is a named kind of job, such as `send_receipt`. [`defineLane`](api.md#definelane) defines it, with the options
of its jobs: here, up to 5 attempts of 1 minute each. The type parameter types the payload, in `enqueue` and in the
handler. Producers and workers both import the lane, so keep the definitions in a module of their own: `jobs.ts`.

<!-- embed: examples/quick_start/jobs.ts -->

```ts [jobs.ts]
import { defineLane } from '@sqlane/core';

export const sendReceipt = defineLane<{ orderId: number }>({
    name: 'send_receipt',
    maxAttempts: 5,
    timeout: '1m',
});
```

## 7. Enqueue in your transaction

`orders.ts` saves an order and its job in one transaction. Pass your transaction to
[`sqlane.enqueue`](api.md#sqlaneenqueue) as `connection`. The job then commits with the order, or rolls back with it,
and no worker sees it before the commit. A `dedupeKey` gives the job a fixed id, so a second enqueue with the same key
adds nothing. Other job settings, such as `delay`, sit beside `payload`.

<!-- embed: examples/quick_start/orders.ts -->

```ts [orders.ts]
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
```

## 8. Handle the jobs

The runner of a process runs the jobs of the lanes that it mounts. In `worker.ts`, [`createRunner`](api.md#createrunner)
creates it, and [`runner.mount`](api.md#runnermount) adds the handler that [`defineHandler`](api.md#definehandler)
defines. `localMaxConcurrency` caps the jobs that run at the same time in this process. A process that only enqueues
creates no runner.

Pass the handler's [`signal`](api.md#the-handler-context) to the APIs that you call, such as `fetch`. It aborts when an
attempt times out or the process shuts down, and the handler must stop then. A job runs at least once, and may run
again after its handler did its work, so make the handler safe to run twice ([job lifecycle](learn/job_lifecycle.md)).

<!-- embed: examples/quick_start/worker.ts -->

```ts [worker.ts]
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
```

## 9. Run it

`app.ts` runs the worker and places an order, in one process. [`runner.start`](api.md#runnerstart) starts claiming
jobs. The app then reads the job with [`sqlane.jobs.get`](api.md#sqlanejobsget) until it has run, and stops with
[`sqlane.close`](api.md#sqlaneclose). In your app, a worker runs until your platform stops it: the `SIGTERM` line gives
its running jobs up to 30 seconds to finish. `sqlane.close` leaves your pools open, so `app.ts` ends them.

<!-- embed: examples/quick_start/app.ts -->

```ts [app.ts]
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
```

```sh
npx tsx app.ts
```

You should see:

```text
order 1 placed, job send_receipt:receipt-1 enqueued
receipt sent for order 1
job send_receipt:receipt-1: completed
```

Each run places a new order, with the next number.

## 10. Check the queue

[`sqlane.lanes.stats`](api.md#sqlanelanesstats) counts the jobs of each lane by status. It reads the database, so it
works in any process, with or without a runner. Use it for dashboards and alerts. `stats.ts` prints the counts.

<!-- embed: examples/quick_start/stats.ts -->

```ts [stats.ts]
import { pool } from './db.js';
import { queuePool, sqlane } from './sqlane.js';

// Reads the database: works in any process, with or without a runner
const { lanes } = await sqlane.lanes.stats();
for (const row of lanes) {
    console.log(`${row.lane}: ${row.pending} pending, ${row.running} running, `
        + `${row.completed} completed, ${row.failed} failed`);
}

await Promise.all([pool.end(), queuePool.end()]);
```

```sh
npx tsx stats.ts
```

You should see, after one run of `app.ts`:

```text
send_receipt: 0 pending, 0 running, 1 completed, 0 failed
```

sqlane keeps a completed job for 1 hour by default, then deletes it ([retention](learn/job_lifecycle.md#retention)).

## The complete app

The finished app is in [examples/quick_start](../examples/quick_start/README.md), and CI runs it on every change. It
holds the files above, a `package.json` and a `tsconfig.json`. Get it and run it:

```sh
npx degit sqlane/sqlane-node/examples/quick_start sqlane-quick-start
cd sqlane-quick-start
docker compose up --detach --wait
npm install
npm run migrate
npm start
```

`npm run migrate`, `npm start` and `npm run stats` run steps 5, 9 and 10. `npm run typecheck` type-checks the files.
`docker compose down --volumes` stops the database and deletes its data.

## Next steps

- [Adapters](adapters.md): set up your own driver or ORM, on PostgreSQL, MySQL or MariaDB.
- [Job lifecycle](learn/job_lifecycle.md): retries, timeouts, stalls and retention.
- [Concurrency and rate limits](learn/limits_and_fair_share.md): limit the jobs of a key across the cluster.
- [Schedules](learn/schedules.md): run jobs on a cron or an interval, defined in code or in your database.
- [API reference](api.md): every function, option, error and event.
