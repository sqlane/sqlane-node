# Lanes, enqueue and runners

A job needs three things: a lane that names its kind, an enqueue that adds it in your transaction, and a runner that
runs it. This page explains each, the connections they use, how a worker learns of a new job, and how to pause, drain
and close a runner. The options of each call are in the [API reference](../api.md).

**Conventions.** The examples use names that they do not define: `db` is your app's Drizzle database, `tx` a
transaction of it, `sqlane` your sqlane instance and `queuePool` its own pool.
[The examples' vocabulary](../check/global.d.ts) declares each of them.

## Lanes

A lane is a named kind of job, such as `send_email`. [`defineLane`](../api.md#definelane) gives its name and the
options of its jobs, such as `maxAttempts` and `timeout`. Its type parameter types the payload.

```ts
// jobs.ts
import { defineLane } from '@sqlane/core';

export const sendEmail = defineLane<{ to: string }>({
    name: 'send_email',
    maxAttempts: 5,
    timeout: '1m',
});
```

- **One module for both sides.** A definition needs no database. Producers import it to enqueue, and workers import it
  to mount its handler. Keep handler code out of this module, so a producer does not load the handlers' dependencies.
- **Idle lanes are cheap.** All lanes share the same tables and runners, and a runner's poll reads only the lanes that
  have pending jobs.
- **Some options are fixed at enqueue.** The job takes `maxAttempts`, `maxStalls`, `retention`, its global limits and
  its fair group from the producer's definition. A runner reads `backoff`, `timeout` and `failureLane` when the job
  runs. See [Where job options come from](../api.md#where-job-options-come-from).

## Handlers

A handler says how a runner runs the jobs of one lane: a function, and the lane's settings in this process.
[`defineHandler`](../api.md#definehandler) creates it, and [`runner.mount`](../api.md#runnermount) adds it to a runner.

```ts
// handlers.ts
import { defineHandler } from '@sqlane/core';
import { sendEmail } from './jobs.js';

export const sendEmailHandler = defineHandler({
    lane: sendEmail,
    handler: async ({ payload, signal }) => {
        await mailer.send(payload.to, { signal });
    },
});
```

- **The context.** The handler gets the `payload`, the `job` with its id and attempt, and a `signal`. See
  [The handler context](../api.md#the-handler-context).
- **Stop when `signal` aborts.** It aborts on a timeout, a lost lease or a shutdown. Pass it to `fetch`, your driver
  or SDK.
- **How it ends decides the job.** A return completes the job; a throw retries it or fails it. See
  [How a handler ends](../api.md#how-a-handler-ends) and [Retry with backoff](job_lifecycle.md#retry-with-backoff).
- **No transaction.** The handler runs outside any transaction, and opens its own connections, usually from your app's
  pool.
- **Safe to run twice.** A job runs at least once, and may run again. See
  [Make a handler safe to run twice](job_lifecycle.md#make-a-handler-safe-to-run-twice).

## Enqueue in your transaction

Pass your transaction to [`sqlane.enqueue`](../api.md#sqlaneenqueue) as `connection`: the job commits or rolls back
with your data.

```ts
await db.transaction(async (tx) => {
    const [user] = await tx.insert(users).values({ email }).returning();
    await sqlane.enqueue({ connection: tx, lane: sendEmail, payload: { to: user.email } });
});
```

- **Not visible before the commit.** Other connections see the job only after your commit, so no worker starts it
  before your data is visible.
- **Job settings sit beside `payload`.** `delay` or `runAt` start it later; `maxAttempts` and the other overrides
  replace the lane's options for this job.
- **Many jobs** go in one call: [`sqlane.enqueueMany`](../api.md#sqlaneenqueuemany), of one lane, or of several with
  a `lane` on each job.

### What `enqueue` accepts

`enqueue` takes a connection of the same library as the adapter, as its required `connection` param:
`enqueue({ connection, lane, payload })`. `undefined` and `null` are an `InvalidParamsError`: to write on the queue's
pool, pass that pool. There are two cases.

- **A transaction, or a connection in a transaction.** The job joins your transaction. It commits or rolls back with
  your data.
- **A pool, or an ORM instance outside a transaction.** sqlane runs the insert in a short transaction of its own and
  commits it before `enqueue` returns. Use this case when the job does not belong to a business transaction.

A raw driver connection, such as a mysql2 `PoolConnection` or a pg `PoolClient`, must be in a transaction when you pass
it, to `enqueue` and to every other call that takes a `connection`. Outside a transaction it is not supported. sqlane
cannot always detect a transaction on such a connection, so it trusts you. The section of each library in
[Adapters](../adapters.md) lists what its adapter accepts.

The bulk methods of `sqlane.jobs` (`retry`, `rerun`, `cancel`, `remove`) take the same connections as `connection`. A
pool, or an ORM instance outside a transaction, runs them in a READ COMMITTED transaction of sqlane's own on it (each
adapter's `poolTransaction`; on Prisma, with a 60 s timeout). A connection or a client must be in a transaction, and
runs them in that transaction. The pauses of `sqlane.lanes`, and the writes of `sqlane.schedules`, take the same
connections. With Sequelize and CLS, an instance inside a CLS transaction counts as that transaction. An adapter of
your own without `poolTransaction` runs a pool as a caller's connection.

## Dedupe keys

A `dedupeKey` gives a job a fixed id in its lane: a second enqueue with the same key adds no job while the first one
exists.

```ts
const { id, created } = await sqlane.enqueue({
    connection: tx,
    lane: sendEmail,
    payload: { to: user.email },
    dedupeKey: `welcome-${user.id}`,
});
```

- **A dedupe hit** returns the existing job's id with `created: false`. It ignores the call's payload and settings.
- **The window is the job's life.** The key stays taken in every status, until sqlane deletes the finished job at the
  end of its [retention](job_lifecycle.md#retention). Then the same key adds a new job.
- **Per lane.** The same key in two lanes gives two jobs.
- **Not a guard against a second run.** A dedupe key stops a second job, not a second run of one job: the handler must
  still be [safe to run twice](job_lifecycle.md#make-a-handler-safe-to-run-twice).

The rules of a key's text are in the notes of [`sqlane.enqueue`](../api.md#sqlaneenqueue).

## Two pools

sqlane works with two kinds of connections.

- **Your app's connection.** You pass it to `enqueue`. It is usually the transaction in which you write your business
  data, so the job joins that transaction.
- **The queue's own pool.** You pass it once to the adapter, when you create the sqlane instance. sqlane uses it to
  find and claim jobs, to renew leases, to save results and to run `schema.migrate()`. A
  [lease](job_lifecycle.md#leases-and-stalls) is the time for which a process owns a running job.

Give the queue a small pool of its own, with 2 or 3 connections. Then the queue and your app do not wait for each
other's connections. With the `notify` option, the pg adapter, and the Drizzle adapter over node-postgres, also take
their LISTEN connection from this pool. postgres.js opens a separate connection for LISTEN. Your handlers do not use
the queue's pool. They open their own connections, usually from your app's pool.

```js
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { createSqlane } from '@sqlane/core';
import { drizzleAdapter } from '@sqlane/core/adapter-drizzle';

// Your app's connection pool
const db = drizzle({ client: new Pool({ connectionString: process.env.DATABASE_URL }) });
// The queue's own pool
const queuePool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
const queueDb = drizzle({ client: queuePool });

const sqlane = createSqlane({ adapter: drizzleAdapter(queueDb, { dialect: 'postgres' }) });
```

`close()` never ends your pools. Close them yourself after `sqlane.close()`.

## Runners and workers

A runner claims and runs the jobs of the lanes whose handlers it mounts, in its process. A process whose runner has
started is a worker.

```ts
// worker.ts
import { createRunner } from '@sqlane/core';
import { sendEmailHandler } from './handlers.js';
import { sqlane } from './sqlane.js';

const runner = createRunner({ sqlane, localMaxConcurrency: 20 });
runner.mount([sendEmailHandler]);
await runner.start();
```

- **One runner per sqlane instance.** [`createRunner`](../api.md#createrunner) creates it. A process that only
  enqueues is a producer, and creates none.
- **`localMaxConcurrency`** caps the handlers that run at once in this runner, all lanes together. The lanes share it
  by weight: see
  [How a runner shares `localMaxConcurrency`](limits_and_fair_share.md#how-a-runner-shares-localmaxconcurrency).
- **Mount at any time.** [`runner.mount`](../api.md#runnermount) also takes schedules. After `start()`, new handlers
  run at once.
- **`start()` checks the database server.** If the database is down, `start()` resolves anyway, and the worker claims
  nothing until the check passes. See [the server check](../adapters.md#the-dialect-and-the-server-check) and
  [`runner.start`](../api.md#runnerstart).
- **Producers and workers apart.** Your web process can enqueue, and a worker process run the jobs. See
  [Run workers in a separate process](../guides/run_workers_in_a_separate_process.md).

## Wake-up after the commit

Each worker checks the database for due jobs at least once per poll interval, which is 5 seconds by default. This poll
is the safety net, so a job always runs even if nothing wakes the worker. sqlane adds faster signals on top of it.

**Workers in the same process.** sqlane wakes them in one of two ways.

- If sqlane can see the commit of your transaction, the workers check the database right after the commit.
- If sqlane cannot see the commit, the workers check the database a few times after the enqueue. These checks are
  called re-probes. They come 20 ms, 50 ms, 100 ms, 200 ms, 500 ms, 1 s and 2 s after the enqueue, but only the steps
  that are shorter than the poll interval. So the job usually starts about 25 ms after the commit.

**Workers in other processes.** They need a message to know about a new job. You have two options.

- A **hint** is a message over a publish/subscribe service that you provide, such as Redis. You pass it as the `hint`
  option of `createSqlane`. The receivers then check the database a few times, as above. See
  [`Hint`](../api.md#hint).
- On PostgreSQL, **NOTIFY** does the same without any extra service. Set `{ notify: true }` on the pg, postgres.js or
  Drizzle adapter. PostgreSQL delivers the message at the commit, so other processes start the job within a few
  milliseconds. You cannot combine `notify` with the `hint` option.

Without a hint or NOTIFY, other processes find the job at their next poll. A lost message never loses a job, because
the job is in the database.

This table shows when sqlane can see the commit of your transaction.

| Library     | sqlane sees the commit of your transaction | `notify` option |
| ----------- | ------------------------------------------ | --------------- |
| mysql2      | No                                         | No              |
| pg          | No                                         | Yes             |
| postgres.js | No                                         | Yes             |
| Knex        | Yes, the commit of the outermost one       | No              |
| Kysely      | No                                         | No              |
| Drizzle     | No                                         | Yes, PostgreSQL |
| Prisma      | No                                         | No              |
| Sequelize   | Yes, the commit of the outermost one       | No              |
| TypeORM     | Yes, the commit of the outermost one       | No              |
| MikroORM    | Yes, except for a nested one in MikroORM 7 | No              |

An enqueue with a pool, or with an ORM instance outside a transaction, always wakes the workers at once, because its
own transaction has committed when `enqueue` returns. The [design](../design.md#wake-up-after-the-commit) explains the
wake-up in detail.

## Pause, drain and close

A runner can stop claiming one lane, run the due jobs once without starting, or stop for good.

| Call                                                                                  | What it does                                                                  | Use it                     |
| ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | -------------------------- |
| [`runner.pauseLocally`](../api.md#runnerpauselocally-and-resumelocally)               | Stops the claims of one lane in this runner, until `resumeLocally`.           | To relieve one process.    |
| [`sqlane.lanes.pauseGlobally`](../api.md#sqlanelanespauseglobally-and-resumeglobally) | Stops the claims of one lane in every process, until `resumeGlobally`.        | When a dependency is down. |
| [`runner.drain`](../api.md#runnerdrain)                                               | Runs the due jobs of the mounted lanes until none is left, without `start()`. | In tests and scripts.      |
| [`sqlane.close`](../api.md#sqlaneclose)                                               | Stops claiming, gives the running handlers until a deadline, then stops.      | On shutdown.               |

- **A pause lets running jobs finish.** Enqueues go on, and their jobs wait as pending. After a local pause, other
  runners may still claim them.
- **A drain fires no schedule.** See
  [Test code that enqueues and handles jobs](../guides/test_code_that_enqueues_and_handles_jobs.md).
- **Close on `SIGTERM`.** Set `exitsBy` to your platform's grace period. At the deadline, the unfinished jobs go back
  to pending without using an attempt. See [Closing a runner](job_lifecycle.md#closing-a-runner).

```ts
process.once('SIGTERM', async () => {
    await sqlane.close({ deadline: '20s', exitsBy: '25s' }); // closes the runner too
    await queuePool.end();
});
```
