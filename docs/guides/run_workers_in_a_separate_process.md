# Run workers in a separate process

Your web process only enqueues: it is a producer. A worker process runs the jobs, and starts each one a few
milliseconds after the commit. You deploy and scale the two apart.

This guide assumes you know these sections:

- [Two pools](../learn/lanes_enqueue_and_runners.md#two-pools)
- [Wake-up after the commit](../learn/lanes_enqueue_and_runners.md#wake-up-after-the-commit)
- [Closing a runner](../learn/job_lifecycle.md#closing-a-runner)

The code uses Drizzle on PostgreSQL, with `DATABASE_URL` in the environment.

**Conventions.** The examples use names that they do not define: `db` is your app's Drizzle database, `tx` a
transaction of it, `sqlane` your sqlane instance and `queuePool` its own pool.
[The examples' vocabulary](../check/global.d.ts) declares each of them.

## Share the lane definitions

Both processes import the lanes. Keep them in a module without handler code, so the web process never loads the
handlers' dependencies:

```ts
// jobs.ts
import { defineLane, defineSchedule } from '@sqlane/core';

export const buildReport = defineLane<{ reportId: string }>({
    name: 'build_report',
    maxAttempts: 5,
    timeout: '5m',
});
export const nightlyReport = defineLane({ name: 'nightly_report', timeout: '10m' });

// At 03:00 in Berlin, every day
export const nightly = defineSchedule({
    lane: nightlyReport,
    key: 'nightly',
    timing: { cron: '0 3 * * *', timeZone: 'Europe/Berlin' },
    payload: {},
});
```

## Create the sqlane instance

Each process creates its own sqlane instance, from the same module. `notify: true` wakes the workers of every
process at the commit:

```ts
// sqlane.ts
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { createSqlane } from '@sqlane/core';
import { drizzleAdapter } from '@sqlane/core/adapter-drizzle';

/** The app's pool: business transactions, handlers */
export const appPool = new Pool({ connectionString: process.env.DATABASE_URL, max: 20 });
export const db = drizzle({ client: appPool });

/** The queue's own small pool: claims, leases, results, and the LISTEN connection of notify */
export const queuePool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3 });

// Without a listener, pg ends the process when a connection is lost
for (const pool of [appPool, queuePool]) {
    pool.on('error', console.error);
    pool.on('connect', client => client.on('error', console.error));
}

export const sqlane = createSqlane({
    adapter: drizzleAdapter(drizzle({ client: queuePool }), { dialect: 'postgres', notify: true }),
});
```

> [!NOTE]
> `notify` works on PostgreSQL with pg, postgres.js and Drizzle. On MySQL, MariaDB or another library, pass a
> [`hint`](../api.md#hint), such as Redis publish/subscribe. Without either, a worker starts a job up to its poll
> interval (5 s) after the commit.

## Enqueue from the web process

The web process creates no runner, so it runs no job and fires no schedule. It enqueues in its own transactions:

```ts
// orders.ts
import { buildReport } from './jobs.js';
import { reports } from './schema.js';
import { db, sqlane } from './sqlane.js';

// The report row and its job commit together, or neither does
export async function orderReport(reportId: string) {
    await db.transaction(async (tx) => {
        await tx.insert(reports).values({ id: reportId, status: 'ordered' });
        await sqlane.enqueue({ connection: tx, lane: buildReport, payload: { reportId } });
    });
}
```

## Write the handlers

The handlers hold the code that runs the jobs. Create the runner next to them, without starting it, so that tests can
use them too:

```ts
// handlers.ts
import { createRunner, defineHandler } from '@sqlane/core';
import { buildReport, nightlyReport } from './jobs.js';
import { sqlane } from './sqlane.js';

/** The runner of this process: one per sqlane instance */
export const runner = createRunner({ sqlane, localMaxConcurrency: 10 });

export const handlers = [
    defineHandler({
        lane: buildReport,
        handler: async ({ payload, signal }) => {
            const url = `https://reports.example.com/${payload.reportId}`;
            await fetch(url, { method: 'POST', signal });
        },
    }),
    defineHandler({
        lane: nightlyReport,
        handler: async ({ job, signal }) => {
            // The scheduled time, also when the job runs late. A job added by hand has none
            const day = job.schedule?.scheduledAt ?? new Date();
            const url = `https://reports.example.com/nightly?day=${day.toISOString()}`;
            await fetch(url, { method: 'POST', signal });
        },
    }),
];
```

## Start the worker

The worker mounts the handlers and the schedule, starts the runner, and closes it on `SIGTERM`:

```ts
// worker.ts
import { handlers, runner } from './handlers.js';
import { nightly } from './jobs.js';
import { appPool, queuePool, sqlane } from './sqlane.js';

// The workers that mount the schedule fire it: one job per scheduled time, whatever their number
runner.mount([...handlers, nightly]);
await runner.start();

process.once('SIGTERM', async () => {
    // Handlers that do not finish by the deadline are released: no attempt is used. Closes the
    // runner too.
    await sqlane.close({ deadline: '30s', mode: 'release', exitsBy: '35s' });
    await Promise.all([appPool.end(), queuePool.end()]);
});
```

Set `exitsBy` to your platform's grace period after `SIGTERM`.

## Run it

Run the worker as its own process, next to your web server: for example `npx tsx worker.ts`, or a second container of
the same image with that command. Migrate once at deploy, before the workers of the new version start: see the
[Production checklist](production_checklist.md#schema-and-deploys).

For more throughput, run more worker processes. Each runner claims its own jobs, at most `localMaxConcurrency` at
once.

## The complete code

Each step above shows its file whole. A larger app on the same layout is in `examples/`: limits, retries, a failure
lane, schedules and a producer-only script.

- [`jobs.js`](../../examples/jobs.js): the lanes, their limits and code-defined schedules
- [`sqlane.js`](../../examples/sqlane.js): the sqlane instance, with its own pool and `notify`
- [`enqueue_in_transaction.js`](../../examples/enqueue_in_transaction.js) and
  [`producer_only.js`](../../examples/producer_only.js): producers
- [`worker.js`](../../examples/worker.js): the handlers, the runner and the shutdown

CI type-checks these files against the current API.
