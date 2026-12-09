---
layout: home
# The page's title for llms.txt (config.js); the tab keeps the site's title, sqlane
title: sqlane

hero:
  text: Background jobs that commit with your data
  tagline: A job queue for Node.js in your PostgreSQL, MySQL or MariaDB database. Enqueue in the transaction you already have. No Redis.
  actions:
    - theme: brand
      text: Quick start
      link: /quick-start
    - theme: alt
      text: API reference
      link: /api
    - theme: alt
      text: GitHub
      link: https://github.com/sqlane/sqlane-node

features:
  - title: Atomic enqueue
    details: A rollback removes the job with your data; a commit hands it to a worker. Workers never see a job before its data.
    link: /api#sqlaneenqueue
    linkText: The enqueue reference
  - title: Your driver or ORM
    details: mysql2, pg, postgres.js, Knex, Kysely, Drizzle, Prisma, Sequelize, TypeORM and MikroORM.
    link: /adapters
    linkText: The adapters
  - title: Schedules in code or in your database
    details: Cron in a time zone, or an interval. One job per scheduled time across the cluster, with catch-up and jitter.
    link: /learn/schedules
    linkText: How schedules work
  - title: Concurrency and rate limits
    details: Per key, across the cluster or per process. Several limits on one job; a flood on one key never blocks the others.
    link: /learn/limits-and-fair-share
    linkText: How limits work
  - title: Fair share
    details: A backlog of one lane or one tenant never starves the others; weights tune the shares.
    link: /learn/limits-and-fair-share#fair-groups
    linkText: How fair groups work
  - title: Cheap when idle
    details: One query per poll covers all lanes, and NOTIFY or any pub/sub wakes workers within milliseconds.
    link: /performance-vs-other-libs
    linkText: The measurements
---

## Why sqlane

Most apps save their data, then push a job to a separate queue. A crash between the two loses the job; a rollback after
the push leaves a job for data that never existed. sqlane stores each job as a row that you insert in your own
transaction, so:

- The job exists only if the transaction commits. A rollback removes it with your data.
- Workers can't see the job before the commit, so it never starts before its data is visible.
- A crash after the commit loses nothing: the job is in the database, and a worker runs it.

## Status

sqlane is not production-ready yet. That means:

- No production use of sqlane is known yet.
- The tests run in CI on Node.js 22, 24 and 26, against MySQL, MariaDB and PostgreSQL servers.
- sqlane follows semantic versioning, but major versions may come often until it sees production use. Each major
  ships a migration guide, and the [changelog](../CHANGELOG.md) lists what each version changed.

## Good fit

- Your app keeps its data in PostgreSQL 15+, MySQL 8.4+ or MariaDB 10.11+, through one of the
  [supported drivers and ORMs](adapters.md).
- A job must exist only if its data commits: a receipt for an order, a webhook for a payment.
- You would rather not run Redis or another broker beside your database.
- You call APIs with rate limits, or share workers between tenants: sqlane limits each key across the cluster, and
  [fair groups](learn/limits_and_fair_share.md#fair-groups) share a lane between tenants.
- Your users or tenants own schedules, which your app writes in its own transactions.

## Not a fit

- You need exactly-once execution. A job runs at least once, so a handler must be safe to run twice.
- You need priorities, or a strict order across processes.
- You need workflows, batches or job dependencies.
- Your database is SQLite, or another database than PostgreSQL, MySQL and MariaDB.
- You need a dashboard. sqlane has none: [`sqlane.lanes.stats`](api.md#sqlanelanesstats) gives the counts per lane,
  and the tables are plain SQL.
- The job of a crashed worker must run again within seconds. sqlane runs it again after 4.5 to 5 minutes, and that time
  is not configurable.

## How it compares

[Which queue to choose](features_vs_other_libs.md#which-queue-to-choose): sqlane next to BullMQ, pg-boss and 5 more
queues, by [features](features_vs_other_libs.md) and by [performance](performance_vs_other_libs.md).
