<!-- One logo for light and dark pages: a <picture> follows the system's theme, not GitHub's, and npm shows both of a
pair of #gh-*-mode-only images -->
<h1>
  <img alt="sqlane" height="64" src="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/public/logo_readme.svg">
</h1>

[![npm](https://img.shields.io/npm/v/@sqlane/core)](https://www.npmjs.com/package/@sqlane/core)
[![CI](https://github.com/sqlane/sqlane-node/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/sqlane/sqlane-node/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/node/v/@sqlane/core)](https://sqlane.com/quick-start#requirements)
[![License: MIT](https://img.shields.io/npm/l/@sqlane/core)](https://github.com/sqlane/sqlane-node/blob/main/LICENSE)

**Background jobs that commit with your data.**

A job queue for Node.js in your PostgreSQL, MySQL or MariaDB database. Enqueue in the transaction you already
have: a rollback removes the job with your data, and a commit hands it to a worker. No Redis. Concurrency and rate
limits per key, across the whole cluster.

```sh
npm install @sqlane/core
```

Node.js 22.12+ · ESM · TypeScript types · zero dependencies · npm provenance

[Quick start](https://sqlane.com/quick-start) ·
[Adapters](https://sqlane.com/adapters) ·
[API](https://sqlane.com/api) ·
[Features vs other libs](https://sqlane.com/features-vs-other-libs) ·
[Benchmark](https://sqlane.com/benchmark) ·
[Design](https://github.com/sqlane/sqlane-node/blob/main/docs/design.md)

<!-- embed: examples/hello_world.ts#readme -->

```ts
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
await runner.start();
```

<details>
<summary>The same with pg, postgres.js, mysql2, Knex, Kysely, Prisma, Sequelize, TypeORM or MikroORM</summary>

Each adapter takes the queue's own pool or instance and the database as `dialect`: `'postgres'`, `'mysql'` or
`'mariadb'`. Pass your transaction to `enqueue` as `connection`.

[pg](https://sqlane.com/adapters#pg)

```ts
import { pgAdapter } from '@sqlane/core/adapter-pg';

const adapter = pgAdapter(queuePool, { dialect: 'postgres' });
// client: a PoolClient of your app's pool, after BEGIN
await sqlane.enqueue({ connection: client, lane: sendReceipt, payload: { orderId } });
```

[postgres.js](https://sqlane.com/adapters#postgresjs)

<!-- check: prelude=postgres_js -->

```ts
import { postgresJsAdapter } from '@sqlane/core/adapter-postgres-js';

const adapter = postgresJsAdapter(queueSql, { dialect: 'postgres' });
await sql.begin(async (tx) => {
    await sqlane.enqueue({ connection: tx, lane: sendReceipt, payload: { orderId } });
});
```

[mysql2](https://sqlane.com/adapters#mysql2)

<!-- check: prelude=mysql2 -->

```ts
import { mysql2Adapter } from '@sqlane/core/adapter-mysql2';

const adapter = mysql2Adapter(queuePool, { dialect: 'mysql' }); // or 'mariadb'
// connection: a PoolConnection of your app's pool, after beginTransaction()
await sqlane.enqueue({ connection, lane: sendReceipt, payload: { orderId } });
```

[Knex](https://sqlane.com/adapters#knex)

<!-- check: prelude=knex -->

```ts
import { knexAdapter } from '@sqlane/core/adapter-knex';

const adapter = knexAdapter(queueKnex, { dialect: 'postgres' });
await knex.transaction(async (trx) => {
    await sqlane.enqueue({ connection: trx, lane: sendReceipt, payload: { orderId } });
});
```

[Kysely](https://sqlane.com/adapters#kysely)

<!-- check: prelude=kysely -->

```ts
import { kyselyAdapter } from '@sqlane/core/adapter-kysely';

const adapter = kyselyAdapter(queueDb, { dialect: 'postgres' });
await db.transaction().execute(async (trx) => {
    await sqlane.enqueue({ connection: trx, lane: sendReceipt, payload: { orderId } });
});
```

[Prisma](https://sqlane.com/adapters#prisma)

<!-- check: prelude=prisma -->

```ts
import { prismaAdapter } from '@sqlane/core/adapter-prisma';

const adapter = prismaAdapter(queuePrisma, { dialect: 'postgres' });
await prisma.$transaction(async (tx) => {
    await sqlane.enqueue({ connection: tx, lane: sendReceipt, payload: { orderId } });
});
```

[Sequelize](https://sqlane.com/adapters#sequelize)

<!-- check: prelude=sequelize -->

```ts
import { sequelizeAdapter } from '@sqlane/core/adapter-sequelize';

const adapter = sequelizeAdapter(queueSequelize, { dialect: 'postgres' });
await sequelize.transaction(async (t) => {
    await sqlane.enqueue({ connection: t, lane: sendReceipt, payload: { orderId } });
});
```

[TypeORM](https://sqlane.com/adapters#typeorm)

<!-- check: prelude=typeorm -->

```ts
import { typeOrmAdapter } from '@sqlane/core/adapter-typeorm';

const adapter = typeOrmAdapter(queueDataSource, { dialect: 'postgres' });
await dataSource.transaction(async (manager) => {
    await sqlane.enqueue({ connection: manager, lane: sendReceipt, payload: { orderId } });
});
```

[MikroORM](https://sqlane.com/adapters#mikroorm)

<!-- check: prelude=mikro_orm -->

```ts
import { mikroOrmAdapter } from '@sqlane/core/adapter-mikro-orm';

const adapter = mikroOrmAdapter(queueOrm.em, { dialect: 'postgres' });
await orm.em.transactional(async (em) => {
    await sqlane.enqueue({ connection: em, lane: sendReceipt, payload: { orderId } });
});
```

</details>

## Why sqlane

Most apps save their data, then push a job to a separate queue. A crash between the two loses the job; a rollback after
the push leaves a job for data that never existed. sqlane stores each job as a row that you insert in your own
transaction, so:

- The job exists only if the transaction commits. A rollback removes it with your data.
- Workers can't see the job before the commit, so it never starts before its data is visible.
- A crash after the commit loses nothing: the job is in the database, and a worker runs it.

## Features

- **[PostgreSQL, MySQL and MariaDB](https://sqlane.com/adapters#the-dialect-and-the-server-check).**
  PostgreSQL 15+, MySQL 8.4+, MariaDB 10.11+. The same API on all three.
- **[Atomic enqueue](https://sqlane.com/api#sqlaneenqueue).** Enqueue in your own
  transaction: commit → the job runs, rollback → it's gone.
  [`enqueueMany`](https://sqlane.com/api#sqlaneenqueuemany) adds a batch at once.
- **[Schedules in code or in your database](https://sqlane.com/api#schedules).**
  A cron in a time zone, or an interval. Define them in code, or create, change and pause them at run time in your own
  transaction, such as a digest per user:
  `sqlane.schedules.create({ connection: tx, schedule: { lane: sendDigest, key, timing: { cron: '0 8 * * *', timeZone }, payload } })`.
  One job per scheduled time across the cluster, catch-up after an outage, jitter, labels to pause or remove a
  tenant's schedules at once, and each schedule's last job, failures in a row and missing runners.
- **[Rate limits, global or local](https://sqlane.com/api#defineratelimit).** "100
  calls a second to the mail API", per key, across the cluster or per process. A job over the limit waits without
  using an attempt. A handler that gets a 429 throws
  [`RateLimitedError`](https://sqlane.com/api#how-a-handler-ends) to
  pause the key for every job. For APIs that charge points, a job can cost several units of a limit.
- **[Concurrency limits, global or local](https://sqlane.com/api#defineconcurrencylimit).**
  "One sync per order at a time": a job takes several keys, each with its own max, across processes and lanes.
  Local limits cap jobs per process. A flood on one key never blocks the others.
- **[Several limits on one job](https://sqlane.com/api#defineratelimit).**
  Concurrency and rate limits together, each with its own `max`, `per` and `burst`: "5000 calls an hour per token, 10
  a second overall, and 2 at once per repo". Up to 10 global keys per job, plus local limits.
- **[Your driver or ORM](https://sqlane.com/adapters).** mysql2, pg, postgres.js,
  Knex, Kysely, Drizzle, Prisma, Sequelize, TypeORM and MikroORM.
- **[Idle lanes cost nothing](https://github.com/sqlane/sqlane-node/blob/main/docs/design.md#dispatcher-one-loop-per-process).**
  One query per poll covers all lanes, so 1000 idle lanes cost about what one does.
- **[Fair share across lanes](https://sqlane.com/api#how-a-runner-shares-localmaxconcurrency).**
  A backlog of one lane never starves the others; weights tune the shares.
- **[Fair groups within a lane](https://sqlane.com/api#fair-groups).**
  One lane for every customer: a customer with a big backlog never starves the others. Global limits hold at the same
  time.
- **[Wake-up within milliseconds](https://sqlane.com/adapters#wake-up-after-the-commit).**
  NOTIFY on PostgreSQL, or any pub/sub such as Redis as a [hint](https://sqlane.com/api#hint);
  polling as the fallback.
- **[Failure jobs](https://sqlane.com/api#failedjobpayload).** A job of your choice
  runs when another fails for good.
- **[Replies and progress](https://sqlane.com/api#replies-and-progress).** A job
  reports its result or error to a reply lane of the client's, in the transaction that ends it; pipelines hand the
  reply on, and handlers report progress.
- **[Graceful shutdown](https://sqlane.com/api#runnerclose).** Running jobs get a
  deadline; the unfinished ones go back to the queue without using an attempt.
- **And the basics:** [retries with backoff](https://sqlane.com/api#backoff),
  delayed jobs and deduplication by `dedupeKey` ([enqueue](https://sqlane.com/api#sqlaneenqueue)),
  timeouts that abort the handler ([defineLane](https://sqlane.com/api#definelane)),
  [crash recovery](https://github.com/sqlane/sqlane-node/blob/main/docs/design.md#leases-and-stalls),
  [typed payloads](https://sqlane.com/api#typed-payloads-and-results),
  [events](https://sqlane.com/api#events) and
  [stats](https://sqlane.com/api#sqlanelanesstats), and
  [migrations by version](https://sqlane.com/api#sqlaneschemamigrate), with rollback
  and schema checks.

How sqlane compares with BullMQ, pg-boss and other queues:
[features](https://sqlane.com/features-vs-other-libs) ·
[performance](https://sqlane.com/benchmark).

## Performance

<!-- generated:readme -->

With 100 lanes and 4 worker processes:

- **Clears a backlog at 8,719 jobs/s**, 1.9 times as fast as pg-boss, the
  next fastest on PostgreSQL. [Chart](https://sqlane.com/benchmark#clearing-a-backlog)
- **Keeps up with 10,000 new jobs/s.** None of the other PostgreSQL queues kept up with
  10,000. [Chart](https://sqlane.com/benchmark#keeping-up-with-new-jobs)
- **Uses 0.59 CPU cores** for 1,000 jobs/s, about a quarter of pg-boss's
  2.41. [Chart](https://sqlane.com/benchmark#cpu-under-load)
- **Idle, it costs almost nothing:** 0.17% of one CPU core with 1 worker process, on par with
  Boring Node Queue; the other queues use more. [Chart](https://sqlane.com/benchmark#cpu-when-idle)
- **A typical job starts 15 ms after it is added**, the slowest 1 in 100 within
  20 ms. [Table](https://sqlane.com/benchmark#how-long-a-job-waits)
- **BullMQ on Redis clears a backlog faster:** 16,841 jobs/s. [Where others win](https://sqlane.com/benchmark#where-others-win)

[The benchmark](https://sqlane.com/benchmark) has the charts, [the full report](https://sqlane.com/benchmark-full) every setup, the method
and the data.

<!-- /generated:readme -->

## Getting started

The [quick start](https://sqlane.com/quick-start) builds the example above into a small app, in 10 steps: Drizzle
on PostgreSQL, in Docker. It shows what each command prints, and its
[finished app](https://github.com/sqlane/sqlane-node/tree/main/examples/quick_start) runs as is. With another driver or
ORM, read its section in [Adapters](https://sqlane.com/adapters).

## Documentation

The docs are at [sqlane.com](https://sqlane.com), with a version switcher for each major.

- The [quick start](https://sqlane.com/quick-start) builds a small app, step by step.
- The [API reference](https://sqlane.com/api) describes every function and option.
- The [adapters page](https://sqlane.com/adapters) explains each driver and ORM.
- The [feature comparison](https://sqlane.com/features-vs-other-libs) puts sqlane
  next to other queues, and the
  [benchmark](https://sqlane.com/benchmark) measures
  their cost.
- The [design](https://github.com/sqlane/sqlane-node/blob/main/docs/design.md) explains how sqlane works inside.
- The [examples folder](https://github.com/sqlane/sqlane-node/tree/main/examples) has more examples.
- The [changelog](https://github.com/sqlane/sqlane-node/blob/main/CHANGELOG.md) lists what changed in each version. The
  [upgrade guides](https://sqlane.com/upgrading) show how to upgrade your code and your database to a new major
  version.
- The [contributing guide](https://github.com/sqlane/sqlane-node/blob/main/CONTRIBUTING.md) explains the project setup.

## Versioning

sqlane follows [semantic versioning](https://semver.org). Major versions may come often; each one ships a migration
guide. New [event](https://sqlane.com/api#events)
types may come in minor versions, so handle unknown types in a `default` branch.

## Support and contributing

If you find a bug or have a question, open a [GitHub issue](https://github.com/sqlane/sqlane-node/issues). A use case
that sqlane does not cover yet is a good issue too. Please report a vulnerability privately, as
[SECURITY.md](https://github.com/sqlane/sqlane-node/blob/main/SECURITY.md) explains. To work on sqlane, read
[CONTRIBUTING.md](https://github.com/sqlane/sqlane-node/blob/main/CONTRIBUTING.md).

## License

sqlane is released under the [MIT license](https://github.com/sqlane/sqlane-node/blob/main/LICENSE).
