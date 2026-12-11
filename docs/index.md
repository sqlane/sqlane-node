---
layout: home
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
