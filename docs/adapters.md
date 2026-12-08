# Adapters

An adapter connects sqlane to the database driver or ORM that your app already uses. Each adapter is a subpath of
`@sqlane/core`, so you install no extra package. Find your library in the table, then read its section.

What all adapters share comes after the libraries: [two pools](#two-pools),
[the dialect and the server check](#the-dialect-and-the-server-check), [what `enqueue` accepts](#what-enqueue-accepts),
[wake-up after the commit](#wake-up-after-the-commit), [logs and plugins of your ORM](#logs-and-plugins-of-your-orm)
and [MariaDB](#mariadb).

## Pick your library

| Library                    | Import                             | Versions                      | MySQL | MariaDB | PostgreSQL |
| -------------------------- | ---------------------------------- | ----------------------------- | ----- | ------- | ---------- |
| [mysql2](#mysql2)          | `@sqlane/core/adapter-mysql2`      | mysql2 3.11+                  | ✅    | ✅      |            |
| [pg](#pg)                  | `@sqlane/core/adapter-pg`          | pg 8.13+                      |       |         | ✅         |
| [postgres.js](#postgresjs) | `@sqlane/core/adapter-postgres-js` | postgres 3.4+ and 4           |       |         | ✅         |
| [Knex](#knex)              | `@sqlane/core/adapter-knex`        | knex 3                        | ✅    | ✅      | ✅         |
| [Kysely](#kysely)          | `@sqlane/core/adapter-kysely`      | kysely 0.28 and 0.29          | ✅    | ✅      | ✅         |
| [Drizzle](#drizzle)        | `@sqlane/core/adapter-drizzle`     | drizzle-orm 0.45 and 1.0 (rc) | ✅    | ✅      | ✅         |
| [Prisma](#prisma)          | `@sqlane/core/adapter-prisma`      | Prisma 7                      | ✅    | ✅      | ✅         |
| [Sequelize](#sequelize)    | `@sqlane/core/adapter-sequelize`   | Sequelize 6                   | ✅    | ✅      | ✅         |
| [TypeORM](#typeorm)        | `@sqlane/core/adapter-typeorm`     | TypeORM 0.3 and 1.x           | ✅    | ✅      | ✅         |
| [MikroORM](#mikroorm)      | `@sqlane/core/adapter-mikro-orm`   | MikroORM 6 and 7              | ✅    | ✅      | ✅         |

Each subpath exports its factory, its `<Lib>AdapterOptions`, its `<Lib>Connection` (what `enqueue` takes, such as
`PgConnection`, `PrismaConnection` or `MikroOrmConnection`) and the input types of the factory. Every
`<Lib>AdapterOptions` is [`AdapterSettings`](api.md#adapters) (`dialect`, `allowUnsupportedDbVersion`,
`allowUnsupportedDbConfiguration`, from `@sqlane/core`) and the adapter's own options.
`Adapter` and `Executor`, also exported from `@sqlane/core`, are internal and may change in any release.

In the examples below, `buildReport` is the lane definition of the [mysql2](#mysql2) example, and `reportId` is a
string id of your app (a `dedupeKey` must be a string). `db`, `sql`, `prisma`, `sequelize`, `dataSource` and `orm` are your
app's own instances, and `reports` and `Report` are your app's table and model.

## mysql2

```js
import { mysql2Adapter } from '@sqlane/core/adapter-mysql2';
```

The adapter supports mysql2 3.11 and later, with its promise API. `mysql2Adapter(pool, { dialect })` takes the queue's
own `Pool`, and `dialect` is `'mysql'` or `'mariadb'`.

`enqueue` accepts a `Connection` or a `PoolConnection` in a transaction, or a `Pool`.

```js
import mysql from 'mysql2/promise';
import { createRunner, createSqlane, defineHandler, defineLane } from '@sqlane/core';
import { mysql2Adapter } from '@sqlane/core/adapter-mysql2';

// Shared by producers and workers
export const buildReport = defineLane({
    name: 'build_report',
    maxAttempts: 5,
    backoff: { type: 'exponential', delay: '5s', maxDelay: '1h' },
    timeout: '5m',
});

const appPool = mysql.createPool({ uri: process.env.DATABASE_URL }); // your app's connection pool
const queuePool = mysql.createPool({ uri: process.env.DATABASE_URL, connectionLimit: 3 }); // the queue's own pool
const sqlane = createSqlane({ adapter: mysql2Adapter(queuePool, { dialect: 'mysql' }) });

await sqlane.schema.migrate(); // creates or updates the sqlane_* tables

// Producer: the report row and its job commit together, or neither does
export async function orderReport(reportId) {
    const connection = await appPool.getConnection();

    try {
        await connection.beginTransaction();
        await connection.query('INSERT INTO reports (id) VALUES (?)', [reportId]);
        await sqlane.enqueue({ connection, lane: buildReport, payload: { reportId }, dedupeKey: reportId });
        await connection.commit();
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
}

// Worker: in the same process or in another one
const runner = createRunner({ sqlane });

runner.mount([defineHandler({
    lane: buildReport,
    handler: async ({ payload, signal }) => {
        await generateReport(payload.reportId, { signal }); // your code: it stops when the signal aborts
    },
})]);
await runner.start();

process.once('SIGTERM', () => sqlane.close({ deadline: '30s' }));
```

**Wake-up.** sqlane cannot see the commit of a mysql2 connection. After an enqueue in a transaction, the workers of this
process check the database a few times, and the job starts about 25 ms after the commit. Other processes need a
[hint](api.md#hint), or they find the job at their next poll.

**Caveats.** A connection that you pass to `enqueue` must be in a transaction. MySQL gives sqlane no safe way to check
this.

## pg

```js
import { pgAdapter } from '@sqlane/core/adapter-pg';
```

The adapter supports pg (node-postgres) 8.13 and later. `pgAdapter(pool, { dialect: 'postgres', notify, prepare })`
takes the queue's own `Pool`.

`enqueue` accepts a `Client` or a `PoolClient` in a transaction, or a `Pool`.

```js
import { Pool } from 'pg';
import { createSqlane } from '@sqlane/core';
import { pgAdapter } from '@sqlane/core/adapter-pg';

const appPool = new Pool({ connectionString: process.env.DATABASE_URL }); // your app's connection pool
const queuePool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3 }); // the queue's own pool
const sqlane = createSqlane({
    adapter: pgAdapter(queuePool, { dialect: 'postgres', notify: true }),
});

const client = await appPool.connect();

try {
    await client.query('BEGIN');
    await client.query('INSERT INTO reports (id) VALUES ($1)', [reportId]);
    await sqlane.enqueue({ connection: client, lane: buildReport, payload: { reportId }, dedupeKey: reportId });
    await client.query('COMMIT');
} catch (error) {
    await client.query('ROLLBACK');
    throw error;
} finally {
    client.release();
}
```

**Wake-up.** sqlane cannot see the commit of a pg client, so the workers of this process check the database a few times
after the enqueue. With `{ notify: true }`, sqlane sends a PostgreSQL NOTIFY inside your transaction. PostgreSQL
delivers it at the commit, so workers in every process start the job within a few milliseconds.

**Caveats.** A client that you pass to `enqueue` must be in a transaction. With `notify`, sqlane keeps one connection of
the queue's pool for LISTEN, so give that pool at least 2 connections. Each enqueue that adds a job calls `pg_notify`.
PostgreSQL drops the duplicate notifications of a transaction, so it delivers one notification per transaction and job
name. NOTIFY takes a global lock at the commit, so under a heavy write load it can limit the commit rate of the whole
database.

**Prepared statements.** By default (`prepare: true`), sqlane runs its SQL as named prepared statements
(`sqlane_<hash>`). Each connection parses and plans a statement once, and PostgreSQL then reuses a cached plan. sqlane
has about 55 statements at run time, and 40 more on the connection that runs `schema.migrate()`. Their number does not
grow with the lanes, the keys or the batch sizes. A connection that has run them all keeps 2–3.5 MB of plans
(PostgreSQL 17); the largest, the claims and `enqueueMany`, take about 0.3 MB each.

A pooler in transaction mode without prepared statement support, such as PgBouncer before 1.21, cannot keep them: set
`{ prepare: false }` there. PgBouncer 1.21 and later keep them in transaction mode with `max_prepared_statements` at
least 100, plus your app's own: its default is 200 since 1.24; set it on 1.21–1.23. Do not run `DISCARD ALL` or
`DEALLOCATE ALL` on a connection that sqlane uses, including one of your app's pool that you pass to `enqueue`: pg
remembers what it prepared, and each later run of the statement on that connection fails with "prepared statement … does
not exist". PgBouncer 1.22 and later, with `max_prepared_statements` set, handle these two commands themselves.

## postgres.js

```js
import { postgresJsAdapter } from '@sqlane/core/adapter-postgres-js';
```

The adapter supports postgres.js (the `postgres` package) 3.4 and later, including version 4.
`postgresJsAdapter(sql, { dialect: 'postgres', notify })` takes the `sql` function that `postgres(…)` returns for the
queue's own connection pool.

`enqueue` accepts the `sql` of a transaction from `sql.begin(…)`, including a savepoint. It also accepts a reserved
connection in a transaction, or the `sql` of `postgres(…)`.

```js
import postgres from 'postgres';
import { createSqlane } from '@sqlane/core';
import { postgresJsAdapter } from '@sqlane/core/adapter-postgres-js';

const sql = postgres(process.env.DATABASE_URL); // your app's connection pool
const queueSql = postgres(process.env.DATABASE_URL, { max: 3 }); // the queue's own pool, which must not transform results

// With { notify: true }, NOTIFY wakes the workers at the commit. This also works after an enqueue in a transaction.
const sqlane = createSqlane({
    adapter: postgresJsAdapter(queueSql, { dialect: 'postgres', notify: true }),
});

await sql.begin(async (sql) => {
    await sql`INSERT INTO reports ${sql({ id: reportId })}`;
    await sqlane.enqueue({ connection: sql, lane: buildReport, payload: { reportId }, dedupeKey: reportId });
});
```

**Wake-up.** postgres.js has no after-commit hook, so the workers of this process check the database a few times after
an enqueue in a transaction. With `{ notify: true }`, PostgreSQL wakes the workers of every process at the commit.

**Caveats.** The queue's own `postgres(…)` must not transform results, because sqlane reads its own column names.
`postgresJsAdapter` throws a `ConfigError` if it has a `transform` of columns, values or rows. Your app's `sql` can
keep its transform. A reserved connection (`sql.reserve()`) must be in a transaction when you pass it. With `notify`, NOTIFY takes a global lock at the commit, so under a heavy write load it can limit the commit rate of the whole
database.

**Prepared statements.** sqlane runs its SQL as named prepared statements, as postgres.js runs its tagged queries: each
connection parses and plans a statement once. Their number and memory are those of the [pg adapter](#pg): about 55, and
40 more for `schema.migrate()`; 2–3.5 MB per connection. `postgres({ prepare: false })`, for a pooler in transaction
mode without prepared statement support, turns them off for sqlane's SQL too. With PgBouncer 1.21 or later, set
`max_prepared_statements` to at least 100, plus your app's own. Do not run `DISCARD ALL` or `DEALLOCATE ALL` on a
connection that sqlane uses: postgres.js remembers what it prepared, and a statement in a transaction then fails with
"prepared statement … does not exist".

## Knex

```js
import { knexAdapter } from '@sqlane/core/adapter-knex';
```

The adapter supports knex 3 with the `mysql2`, `mariadb` or `pg` client. `knexAdapter(knex, { dialect, prepare })` takes
the queue's own knex instance. The dialect must match the client ([dialect](#the-dialect-and-the-server-check)).

`enqueue` accepts a knex instance or a knex transaction. The transaction can be nested.

```js
import knex from 'knex';
import { createSqlane } from '@sqlane/core';
import { knexAdapter } from '@sqlane/core/adapter-knex';

const db = knex({ client: 'pg', connection: process.env.DATABASE_URL }); // your app's connection pool
const queueDb = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { max: 3 } }); // the queue's own pool
const sqlane = createSqlane({ adapter: knexAdapter(queueDb, { dialect: 'postgres' }) });

await db.transaction(async (trx) => {
    await trx('reports').insert({ id: reportId });
    await sqlane.enqueue({ connection: trx, lane: buildReport, payload: { reportId }, dedupeKey: reportId });
});
```

**Wake-up.** sqlane waits for the commit of the outermost knex transaction, then wakes the workers at once. A nested
transaction is a savepoint, and the outer transaction can still roll back, so sqlane ignores its end.

**Caveats.** On PostgreSQL, knex also resolves a transaction when the server turned the `COMMIT` into a `ROLLBACK`.
In that case, the workers check the database once and find nothing. This costs one query and is harmless.

**Prepared statements.** With the `pg` client, `{ prepare: true }` runs sqlane's SQL as named prepared statements
(`sqlane_<hash>`), on the queue's connections and on the connection of a transaction that you pass to `enqueue`. Each
connection then parses and plans a statement once, as with the [pg adapter](#pg), where they are on by default. sqlane
has about 55 statements at run time, and 40 more on the connection that runs `schema.migrate()`; 2–3.5 MB of plans per
connection. The option is off by default, because sqlane cannot see a pooler in transaction mode in front of the
database. Behind PgBouncer, turn it on only with 1.21 or later and `max_prepared_statements` at least 100, plus your
app's own: its default is 200 since 1.24; set it on 1.21–1.23. Do not run `DISCARD ALL` or `DEALLOCATE ALL` on a
connection that sqlane uses: pg remembers what it prepared, and each later run of the statement on that connection fails
with "prepared statement … does not exist". With the `mysql2` or `mariadb` client, `prepare` throws a `ConfigError`.

## Kysely

```js
import { kyselyAdapter } from '@sqlane/core/adapter-kysely';
```

The adapter supports kysely 0.28 and 0.29, with a MySQL (also for MariaDB) or PostgreSQL dialect. It also works over postgres.js with
`kysely-postgres-js`. `kyselyAdapter(db, { dialect })` takes the queue's own Kysely instance.

`enqueue` accepts a Kysely instance or a Kysely transaction. The transaction can also be a controlled one, from
`db.startTransaction()`.

```js
import { Kysely, PostgresDialect } from 'kysely';
import { Pool } from 'pg';
import { createSqlane } from '@sqlane/core';
import { kyselyAdapter } from '@sqlane/core/adapter-kysely';

// queueDb is the queue's own Kysely instance. Kysely does not expose its dialect, so you pass it.
const queueDb = new Kysely({
    dialect: new PostgresDialect({ pool: new Pool({ connectionString: process.env.DATABASE_URL, max: 3 }) }),
});
const sqlane = createSqlane({ adapter: kyselyAdapter(queueDb, { dialect: 'postgres' }) });

await db.transaction().execute(async (trx) => {
    await trx.insertInto('reports').values({ id: reportId }).execute();
    await sqlane.enqueue({ connection: trx, lane: buildReport, payload: { reportId }, dedupeKey: reportId });
});
```

**Wake-up.** Kysely has no after-commit hook. After an enqueue in a transaction, the workers of this process check the
database a few times. Other processes need a [hint](api.md#hint).

**Caveats.** sqlane runs its SQL without your Kysely plugins, so a `CamelCasePlugin` does not rename the columns that
sqlane reads.

**Prepared statements.** Kysely sends unnamed statements, and sqlane cannot name its own through it: on PostgreSQL, each
run of a statement is parsed and planned again.

## Drizzle

```js
import { drizzleAdapter } from '@sqlane/core/adapter-drizzle';
```

The adapter supports drizzle-orm 0.45 and 1.0 (release candidate), over mysql2, node-postgres or postgres.js.
`drizzleAdapter(db, { dialect, notify })` takes the queue's own Drizzle database. The dialect must match its driver.

`enqueue` accepts a Drizzle database or a Drizzle transaction. The transaction can be nested.

```js
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { createSqlane } from '@sqlane/core';
import { drizzleAdapter } from '@sqlane/core/adapter-drizzle';

// queueDb is the queue's own Drizzle database, and it must use a pool.
const queueDb = drizzle({ client: new Pool({ connectionString: process.env.DATABASE_URL, max: 3 }) });
// On PostgreSQL, you can also pass { notify: true }.
const sqlane = createSqlane({ adapter: drizzleAdapter(queueDb, { dialect: 'postgres' }) });

await db.transaction(async (tx) => {
    await tx.insert(reports).values({ id: reportId });
    await sqlane.enqueue({ connection: tx, lane: buildReport, payload: { reportId }, dedupeKey: reportId });
});
```

**Wake-up.** Drizzle has no after-commit hook. After an enqueue in a transaction, the workers of this process check the
database a few times. On PostgreSQL, `{ notify: true }` wakes the workers of every process at the commit.

**Caveats.** The queue's Drizzle database must be over a pool, not over a single connection. `notify` is for
PostgreSQL only, and the adapter throws a `ConfigError` if you set it on MySQL. NOTIFY takes a global lock at the
commit, so under a heavy write load it can limit the commit rate of the whole database.

**Prepared statements.** Over node-postgres, sqlane always runs its SQL as named prepared statements, as the
[pg adapter](#pg) does by default, also in the transactions that you pass to `enqueue`. `drizzleAdapter` has no option
to turn them off.

> [!WARNING]
> Behind a pooler in transaction mode without prepared statement support, such as PgBouncer before 1.21, connect
> Drizzle through postgres.js with `postgres({ prepare: false })`.

Over postgres.js, sqlane follows `postgres({ prepare })`, as the [postgres.js adapter](#postgresjs) does. The limits of
the pg adapter apply: PgBouncer 1.21 or later needs `max_prepared_statements` of at least 100, plus your app's own, and
`DISCARD ALL` or `DEALLOCATE ALL` must not run on a connection that sqlane uses.

## Prisma

```js
import { prismaAdapter } from '@sqlane/core/adapter-prisma';
```

The adapter supports Prisma 7 on MySQL, MariaDB or PostgreSQL. On MySQL and MariaDB, Prisma 7 connects through its
`@prisma/adapter-mariadb` driver adapter. sqlane is tested with it, and with
`@prisma/adapter-pg` on PostgreSQL. `prismaAdapter(prisma, { dialect })` takes the queue's own Prisma client.

`enqueue` accepts a Prisma client, or the client of an interactive transaction from
`prisma.$transaction(async (tx) => …)`.

```js
import { PrismaPg } from '@prisma/adapter-pg';
import { createSqlane } from '@sqlane/core';
import { prismaAdapter } from '@sqlane/core/adapter-prisma';
// PrismaClient comes from the output folder of your Prisma generator.
import { PrismaClient } from './generated/prisma/client.js';

// queuePrisma is the queue's own Prisma client, with a small pool.
const queuePrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL, max: 3 }) });
// Prisma does not expose its provider, so you pass the dialect.
const sqlane = createSqlane({ adapter: prismaAdapter(queuePrisma, { dialect: 'postgres' }) });

await prisma.$transaction(async (tx) => {
    await tx.report.create({ data: { id: reportId } });
    await sqlane.enqueue({ connection: tx, lane: buildReport, payload: { reportId }, dedupeKey: reportId });
});
```

**Wake-up.** Prisma has no after-commit hook. After an enqueue in a transaction, the workers of this process check the
database a few times. Other processes need a [hint](api.md#hint).

> [!IMPORTANT]
> List the tables of sqlane as
> [external tables](https://www.prisma.io/docs/orm/prisma-schema/data-model/externally-managed-tables), or Prisma
> Migrate sees them as drift and proposes to drop them.

With the tables listed, Prisma Migrate leaves them alone, and `sqlane.schema.migrate()` creates them. External tables
are a Preview feature of Prisma, so they need the `externalTables` flag. This example is for PostgreSQL with the default
`tablePrefix`, `sqlane_`:

```ts
// prisma.config.ts
import { defineConfig, env } from 'prisma/config';

export default defineConfig({
    schema: 'prisma/schema.prisma',
    datasource: { url: env('DATABASE_URL') },
    experimental: { externalTables: true },
    tables: {
        external: [
            'public.sqlane_jobs',
            'public.sqlane_payloads',
            'public.sqlane_concurrency_slots',
            'public.sqlane_rate_limits',
            'public.sqlane_paused_lanes',
            'public.sqlane_replies',
            'public.sqlane_progress',
            'public.sqlane_schedules',
            'public.sqlane_schedule_labels',
            'public.sqlane_schedule_unfinished_jobs',
            'public.sqlane_schedule_job_ends',
            'public.sqlane_schedule_coverage',
            'public.sqlane_migrations',
        ],
    },
});
```

On MySQL and MariaDB, list the names without the schema: `'sqlane_jobs'`, and so on. With another `tablePrefix`, the
names start with it. A new version of sqlane can add a table: its migration guide and the changelog then say so.

Prisma has no connection outside a transaction, so `schema.migrate()` runs in one transaction.

**Prepared statements.** sqlane runs its SQL through Prisma's raw queries and has no option for them. On PostgreSQL,
`@prisma/adapter-pg` sends unnamed statements unless you give it a `statementNameGenerator`, which then names sqlane's
SQL too.

## Sequelize

```js
import { sequelizeAdapter } from '@sqlane/core/adapter-sequelize';
```

The adapter supports Sequelize 6 with MySQL (mysql2), MariaDB (mysql2 or mariadb) or PostgreSQL (pg).
`sequelizeAdapter(sequelize, { dialect, prepare })` takes the queue's own Sequelize instance. The dialect must match the
dialect of Sequelize ([dialect](#the-dialect-and-the-server-check)).

`enqueue` accepts a Sequelize instance or a Sequelize transaction. The transaction can be nested.

```js
import { createSqlane } from '@sqlane/core';
import { sequelizeAdapter } from '@sqlane/core/adapter-sequelize';

// queueSequelize is the queue's own Sequelize instance.
const sqlane = createSqlane({ adapter: sequelizeAdapter(queueSequelize, { dialect: 'postgres' }) });

await sequelize.transaction(async (t) => {
    await Report.create({ id: reportId }, { transaction: t });
    await sqlane.enqueue({ connection: t, lane: buildReport, payload: { reportId }, dedupeKey: reportId });
});
```

**Wake-up.** sqlane uses the `afterCommit` hook of the outermost transaction, so the workers wake at once after the
commit. Sequelize also runs this hook when the `COMMIT` fails. In that case, the workers check the database once and
find nothing.

**Caveats.** With CLS (`Sequelize.useCLS()`), `enqueue` follows the same rule as the queries of Sequelize. If you pass
the instance while a CLS transaction runs, the job joins that transaction.

```js
import { createNamespace } from 'cls-hooked';

Sequelize.useCLS(createNamespace('app')); // You set it on the class, so all instances share it.

await sequelize.transaction(async () => {
    await Report.create({ id: reportId }); // This query runs in the CLS transaction.
    // This job joins the CLS transaction, so it commits or rolls back with the report.
    await sqlane.enqueue({ connection: sequelize, lane: buildReport, payload: { reportId } });
});

// Outside a CLS transaction, sqlane uses a transaction of its own.
await sqlane.enqueue({ connection: sequelize, lane: buildReport, payload: { reportId } });
```

A CLS transaction belongs to one Sequelize instance. The queue has its own instance, so always pass your app's
instance, or its transaction, to `enqueue`.

**Prepared statements.** With the `postgres` dialect, `{ prepare: true }` runs sqlane's SQL as named prepared statements
(`sqlane_<hash>`), on the queue's connections and on the connection of a transaction that you pass to `enqueue`. Their
number, their memory, PgBouncer and `DISCARD ALL` are as for [Knex](#knex): the option is off by default for the same
reason. With the `mysql` or `mariadb` dialect, `prepare` throws a `ConfigError`.

## TypeORM

```js
import { typeOrmAdapter } from '@sqlane/core/adapter-typeorm';
```

The adapter supports TypeORM 0.3 and 1.x, with MySQL or MariaDB (mysql2) or PostgreSQL.
`typeOrmAdapter(dataSource, { dialect })` takes the queue's own `DataSource`, which must be initialized. The dialect
must match the type of the `DataSource` ([dialect](#the-dialect-and-the-server-check)).

`enqueue` accepts the `EntityManager` of a transaction, a `QueryRunner` in a transaction, or a `DataSource`. An
`EntityManager` outside a transaction gets a transaction of its own.

```js
import { createSqlane } from '@sqlane/core';
import { typeOrmAdapter } from '@sqlane/core/adapter-typeorm';

// queueDataSource must be initialized.
const sqlane = createSqlane({ adapter: typeOrmAdapter(queueDataSource, { dialect: 'postgres' }) });

await dataSource.transaction(async (manager) => {
    await manager.save(Report, { id: reportId });
    await sqlane.enqueue({ connection: manager, lane: buildReport, payload: { reportId }, dedupeKey: reportId });
});
```

**Wake-up.** The workers wake at once after the commit of the outermost transaction. The release of a savepoint does
not count as a commit.

**Caveats.** To see the commit, the adapter adds a subscriber to the `DataSource` of your transaction, for its
`afterTransactionCommit` event. It adds this subscriber once per `DataSource`.

**Prepared statements.** TypeORM sends unnamed statements, and sqlane cannot name its own through it: on PostgreSQL,
each run of a statement is parsed and planned again.

## MikroORM

```js
import { mikroOrmAdapter } from '@sqlane/core/adapter-mikro-orm';
```

The adapter supports MikroORM 6 and 7, with `@mikro-orm/mysql`, `@mikro-orm/mariadb` or `@mikro-orm/postgresql`.
`mikroOrmAdapter(em, { dialect, prepare })` takes the `EntityManager` of the queue's own MikroORM instance.

`enqueue` accepts an `EntityManager`. If it is in a transaction, the job joins that transaction. Otherwise, the enqueue
runs in a transaction of its own.

**The `connection`.** Every call that takes a `connection` (`enqueue`, `enqueueMany`, the writes of `sqlane.jobs`,
`sqlane.lanes` and `sqlane.schedules`) checks that it is an `EntityManager`, and rejects with an `InvalidParamsError`
otherwise: `mikroOrmAdapter: "connection" must be a MikroORM EntityManager`. Pass `em`, a fork, or the `em` of
`em.transactional()`.

```js
import { createSqlane } from '@sqlane/core';
import { mikroOrmAdapter } from '@sqlane/core/adapter-mikro-orm';

// queueOrm is the queue's own MikroORM instance. The dialect must match its driver.
const sqlane = createSqlane({ adapter: mikroOrmAdapter(queueOrm.em, { dialect: 'postgres' }) });

await orm.em.transactional(async (em) => {
    em.persist(em.create(Report, { id: reportId }));
    await sqlane.enqueue({ connection: em, lane: buildReport, payload: { reportId }, dedupeKey: reportId });
});
```

**Wake-up.** The workers wake at once after the commit of the outermost transaction. In MikroORM 7, an enqueue in a
nested transaction (a savepoint) cannot see the outer commit, so the workers check the database a few times instead.

**Caveats.** Inside `em.transactional()`, the global `EntityManager` refers to the current transaction, as it does
for MikroORM's own queries. So `sqlane.enqueue({ connection: orm.em, … })` there commits or rolls back with that transaction. `em.begin()` and
`em.commit()` on a fork work too.

**Prepared statements.** With `@mikro-orm/postgresql`, `{ prepare: true }` runs sqlane's SQL as named prepared
statements (`sqlane_<hash>`). In MikroORM 6, this covers all of sqlane's SQL, through knex. MikroORM 7 sends its SQL
through Kysely, which runs unnamed statements, so sqlane runs the queue's own SQL (claims, leases, results,
`schema.migrate()`) on the pg pool under it, and an enqueue still runs unnamed. In MikroORM 7, `prepare` needs 7.2 or
later, and the pool that MikroORM creates, not a Kysely instance or dialect of `driverOptions`. Their number, their
memory, PgBouncer and `DISCARD ALL` are as for [Knex](#knex): the option is off by default for the same reason. On MySQL
and MariaDB, `prepare` throws a `ConfigError`.

## Two pools

sqlane works with two kinds of connections.

- **Your app's connection.** You pass it to `enqueue`. It is usually the transaction in which you write your business
  data, so the job joins that transaction.
- **The queue's own pool.** You pass it once to the adapter, when you create the sqlane instance. sqlane uses it to
  find and claim jobs, to renew leases, to save results and to run `schema.migrate()`. A lease is the time for which a
  process owns a running job.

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
const queueDb = drizzle({ client: new Pool({ connectionString: process.env.DATABASE_URL, max: 3 }) });

const sqlane = createSqlane({ adapter: drizzleAdapter(queueDb, { dialect: 'postgres' }) });
```

`close()` never ends your pools. Close them yourself after `sqlane.close()`.

## The dialect and the server check

Each adapter takes the database as `dialect`: `'postgres'`, `'mysql'` or `'mariadb'`. It has no default. sqlane runs
SQL of its own for each database, so the dialect must match the server. Without it, or with another value, the adapter
throws a `ConfigError`. So does an option that the adapter does not take, such as a misspelt `prepared`, or `prepare`
on postgres.js, even when it is `undefined`: `pgAdapter: unknown options: prepared`.

| Library     | `dialect`                                                                                                                          |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| mysql2      | `'mysql'` or `'mariadb'`                                                                                                           |
| pg          | `'postgres'`                                                                                                                       |
| postgres.js | `'postgres'`                                                                                                                       |
| Knex        | `'mysql'` or `'mariadb'` with the `mysql2` client, `'mariadb'` with the `mariadb` client, `'postgres'` with `pg`                   |
| Kysely      | Any of the three: Kysely does not tell its database                                                                                |
| Drizzle     | `'mysql'` or `'mariadb'` with mysql2, `'postgres'` with node-postgres or postgres.js                                               |
| Prisma      | Any of the three: Prisma does not tell its database                                                                                |
| Sequelize   | `'mysql'` or `'mariadb'` with the `mysql` dialect, `'mariadb'` with `mariadb`, `'postgres'` with `postgres`                        |
| TypeORM     | `'mysql'` or `'mariadb'` with the type `mysql`, `'mariadb'` with `mariadb`, `'postgres'` with `postgres`                           |
| MikroORM    | `'mysql'` or `'mariadb'` with `@mikro-orm/mysql`, `'mariadb'` with `@mikro-orm/mariadb`, `'postgres'` with `@mikro-orm/postgresql` |

When the library tells its database, the adapter checks the dialect against it, and throws a `ConfigError` on a
mismatch. Knex, Drizzle, Sequelize and TypeORM check when you create the adapter, MikroORM 6 at its first query.

**The server check.** The first `start()` or `schema.migrate()` of an instance asks the server for its version, in one
statement. On MySQL and MariaDB, a second statement reads the `sql_mode` of the session. It checks three things:

- The server is the database of `dialect`. MariaDB is the server whose version contains `MariaDB`. PostgreSQL is the
  server whose `version()` starts with `PostgreSQL`: a compatible database that says so passes (YugabyteDB), one that
  does not fails (CockroachDB).
- The version is supported: MySQL 8.4, MariaDB 10.11 or PostgreSQL 15, or later.
- MySQL and MariaDB: the `sql_mode` has the flags below.

If a check fails, `start()` or `schema.migrate()` rejects with a `ConfigError`. For a missing table or migration,
`start()` and `drain()` reject with a `SchemaNotReadyError` instead. The instance keeps the result, so
`schema.migrate()` then `start()` asks once. A process that only enqueues never asks. If the database is down, `start()`
resolves anyway and emits an [`error` event](api.md#events) (`server_check`). The worker then checks again before it
claims a job, and claims nothing until the check passes; the stall recovery, the cleanup and the schedules wait for it
too. If the check then fails, the worker emits the error once, claims no job, runs no recovery or cleanup, and
registers and fires no schedule.

**Older versions.** With `allowUnsupportedDbVersion: true`, the adapter runs on a server below the supported version.
sqlane then logs a warning once per instance, through the `logger` of `createSqlane`. It still checks the database.
sqlane is not tested on these versions.

```js
const adapter = mysql2Adapter(queuePool, { dialect: 'mysql', allowUnsupportedDbVersion: true }); // MySQL 8.0
```

**The `sql_mode` of MySQL and MariaDB.** Without strict mode, the database stores a bad value with a warning instead
of an error: it truncates a string, or stores a zero date. sqlane needs the flags of each database's default mode:

| Database | Required flags                                                                                                |
| -------- | ------------------------------------------------------------------------------------------------------------- |
| MySQL    | `STRICT_TRANS_TABLES` or `STRICT_ALL_TABLES`, `NO_ZERO_DATE`, `NO_ZERO_IN_DATE`, `ERROR_FOR_DIVISION_BY_ZERO` |
| MariaDB  | `STRICT_TRANS_TABLES` or `STRICT_ALL_TABLES`, `ERROR_FOR_DIVISION_BY_ZERO`                                    |

`ALLOW_INVALID_DATES` and `NO_BACKSLASH_ESCAPES` are forbidden. Other flags, such as `ANSI_QUOTES`, `PIPES_AS_CONCAT`
or `ONLY_FULL_GROUP_BY`, do not matter. The default mode of each database passes.

A missing flag, or `ALLOW_INVALID_DATES`, is a `ConfigError`. Fix `sql_mode` in the server config, or on Amazon RDS
and Aurora in the DB parameter group (below). With `allowUnsupportedDbConfiguration: true`, sqlane logs a warning once
per instance instead, through the `logger` of `createSqlane`. This option is independent of
`allowUnsupportedDbVersion`.

**Amazon RDS and Aurora MySQL.** The default DB parameter group of RDS MySQL sets `sql_mode` to
`NO_ENGINE_SUBSTITUTION` only, which fails the check. Set the `sql_mode` parameter of a custom parameter group to the
default mode of MySQL 8.4:

```text
ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION
```

`sql_mode` applies to your app's queries too: in strict mode, MySQL rejects a value that it used to truncate with a
warning. If your app is not ready, pass `allowUnsupportedDbConfiguration: true` while you fix it.

`NO_BACKSLASH_ESCAPES` is always a `ConfigError`, even with `allowUnsupportedDbConfiguration`. The drivers escape
values on the client, with backslashes. With this flag, a quote in a value breaks the SQL, and a crafted value can
inject SQL.

```js
const adapter = mysql2Adapter(queuePool, { dialect: 'mysql', allowUnsupportedDbConfiguration: true });
```

The check reads the `sql_mode` of the one connection it runs on. If your pool sets another mode on some connections,
for example in a `connection` event, the check does not see it.

## What `enqueue` accepts

`enqueue` takes a connection of the same library as the adapter, as its required `connection` param:
`enqueue({ connection, lane, payload })`. `undefined` and `null` are an `InvalidParamsError`: to write on the queue's
pool, pass that pool. There are two cases.

- **A transaction, or a connection in a transaction.** The job joins your transaction. It commits or rolls back with
  your data.
- **A pool, or an ORM instance outside a transaction.** sqlane runs the insert in a short transaction of its own and
  commits it before `enqueue` returns. Use this case when the job does not belong to a business transaction.

A raw driver connection, such as a mysql2 `PoolConnection` or a pg `PoolClient`, must be in a transaction when you pass
it, to `enqueue` and to every other call that takes a `connection`. Outside a transaction it is not supported. sqlane
cannot always detect a transaction on such a connection, so it trusts you. The sections below list what each adapter
accepts.

The bulk methods of `sqlane.jobs` (`retry`, `rerun`, `cancel`, `remove`) take the same connections as `connection`. A
pool, or an ORM instance outside a transaction, runs them in a READ COMMITTED transaction of sqlane's own on it (each
adapter's `poolTransaction`; on Prisma, with a 60 s timeout). A connection or a client must be in a transaction, and
runs them in that transaction. The pauses of `sqlane.lanes`, and the writes of `sqlane.schedules`, take the same
connections. With Sequelize and CLS, an instance inside a CLS transaction counts as that transaction. An adapter of
your own without `poolTransaction` runs a pool as a caller's connection.

## Wake-up after the commit

A worker is a process whose runner has called `start()`. Each worker checks the database for due jobs at least once per poll
interval, which is 5 seconds by default. This poll is the safety net, so a job always runs even if nothing wakes the
worker. sqlane adds faster signals on top of it.

**Workers in the same process.** sqlane wakes them in one of two ways.

- If sqlane can see the commit of your transaction, the workers check the database right after the commit.
- If sqlane cannot see the commit, the workers check the database a few times after the enqueue. These checks are
  called re-probes. They come 20 ms, 50 ms, 100 ms, 200 ms, 500 ms, 1 s and 2 s after the enqueue, but only the steps
  that are shorter than the poll interval. So the job usually starts about 25 ms after the commit.

**Workers in other processes.** They need a message to know about a new job. You have two options.

- A **hint** is a message over a publish/subscribe service that you provide, such as Redis. You pass it as the `hint` option of
  `createSqlane`. The receivers then check the database a few times, as above. See [`Hint`](api.md#hint).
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
own transaction has committed when `enqueue` returns. The [design](design.md#wake-up-after-the-commit) explains the
wake-up in detail.

## Logs and plugins of your ORM

sqlane runs its SQL on the driver connection under Knex, Drizzle and Sequelize. So these libraries do not log the SQL
of sqlane, and they do not change it. MikroORM uses Knex (MikroORM 6) or Kysely (MikroORM 7) underneath, and it does
not log or change the SQL of sqlane either.

With Kysely, sqlane runs its SQL through your Kysely instance, but without its plugins (`withoutPlugins()`). So a
plugin such as `CamelCasePlugin` does not change the SQL or the results. The `log` option of Kysely can still log the
SQL of sqlane.

With Prisma and TypeORM, sqlane uses their raw query APIs. They log the SQL of sqlane like any other raw query, and
Prisma client extensions can see it.

## MariaDB

On MariaDB 10.11 and later, pass `dialect: 'mariadb'` to the adapter, with the mariadb driver too.
