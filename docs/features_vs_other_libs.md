# sqlane vs BullMQ, pg-boss, Graphile Worker and other queues: features

sqlane and seven other job queues for Node.js, as a user of their public API sees them. Rows marked 🔬 were verified
by running the same scenario against each library ([method](../bench/compare/README.md#checks)); the others come from
each library's documentation and types. Versions are [at the bottom](#versions). For throughput, CPU per job and idle
cost, see the [benchmark](benchmark.md).

✅ yes · 🟠 partly, see the note · ❌ no

## Which queue to choose

A summary of the tables below, for sqlane and three other queues. How fast each runs, and at what cost: the
[benchmark](benchmark.md), measured as its [full report](benchmark_full.md#setup-and-method) says.

| Choose          | When                                                                                                                                            |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| sqlane          | Your data is in PostgreSQL, MySQL or MariaDB, and a job must commit with it. Or you need concurrency or rate limits per key across the cluster. |
| BullMQ          | You run Redis, and need priorities, parent/child workflows or a dashboard. Your jobs need not commit with your data.                            |
| pg-boss         | Your data is in PostgreSQL only, and you need priorities, parent/child workflows or a dashboard.                                                |
| Graphile Worker | Your data is in PostgreSQL only, and you want to add jobs with SQL from any client.                                                             |

## Storage

| Storage    | sqlane | BullMQ | pg-boss | Graphile Worker | Boring Node Queue | River | Sidequest | Izi Queue |
| ---------- | ------ | ------ | ------- | --------------- | ----------------- | ----- | --------- | --------- |
| PostgreSQL | ✅     | ✅     | ✅      | ✅              | ✅                | ✅    | ✅        | ✅        |
| MySQL      | ✅     | ❌     | ❌      | ❌              | ✅[^1]            | ❌    | ✅        | ✅        |
| MariaDB    | ✅     | ❌     | ❌      | ❌              | ✅[^1]            | ❌    | ❌        | ❌[^2]    |
| SQLite     | ❌     | ❌     | ❌      | ❌              | ✅                | ✅    | ✅        | ✅        |
| Redis      | ❌     | ✅[^3] | ❌      | ❌              | ✅                | ❌    | ❌        | ❌        |
| MongoDB    | ❌     | ❌     | ❌      | ❌              | ❌                | ❌    | ✅        | ❌        |

[^1]: Through its Knex adapter.

[^2]: Its README says MariaDB is not supported ([izi-queue#44](https://github.com/IagoCavalcante/izi-queue/issues/44)).

[^3]: Redis and Redis-compatible servers.

## Capabilities

| Capability                             | sqlane | BullMQ    | pg-boss | Graphile Worker | Boring Node Queue | River     | Sidequest | Izi Queue |
| -------------------------------------- | ------ | --------- | ------- | --------------- | ----------------- | --------- | --------- | --------- |
| 🔬 Enqueue in the caller's transaction | ✅     | ❌        | ✅      | ✅              | ✅                | ✅        | ❌        | ✅        |
| 🔬 Delayed job                         | ✅     | ✅        | ✅      | ✅              | ✅                | ✅        | ✅        | ✅        |
| 🔬 Retry after a configured backoff    | ✅     | ✅        | ✅      | 🟠[^4]          | ✅                | ✅        | ✅        | 🟠[^5]    |
| 🔬 Timeout that aborts the handler     | ✅     | ❌        | ✅      | ❌              | ✅                | ✅        | ✅        | ✅        |
| 🔬 Job of a killed worker runs again   | ✅     | ✅        | ✅      | ❌[^6]          | ✅                | ✅        | ✅        | ✅        |
| 🔬 Mutex key across lanes              | ✅     | ❌[^7]    | 🟠[^8]  | 🟠[^9]          | ❌                | ❌[^7]    | ❌        | ❌        |
| 🔬 Multiple mutex keys per job         | ✅     | ❌        | ❌      | ❌              | ❌                | ❌        | ❌        | ❌        |
| 🔬 Priority                            | ❌     | ✅        | ✅      | ✅              | ✅                | ✅        | 🟠[^10]   | ✅        |
| Configurable crash-recovery time       | ✅     | ✅        | ✅      | ❌[^7]          | ✅                | ✅        | ✅        | ✅[^11]   |
| Unique / deduplicated jobs             | ✅     | ✅        | ✅      | ✅              | ✅                | ✅        | 🟠[^12]   | ✅        |
| Parent/child workflows                 | ❌     | ✅        | ✅      | ❌              | ❌                | ❌[^7]    | ❌        | ❌        |
| Rate limiting                          | ✅     | ✅        | 🟠[^13] | 🟠[^14]         | 🟠[^13]           | ❌        | 🟠[^13]   | 🟠[^13]   |
| Cron                                   | ✅     | ✅        | ✅      | ✅              | ✅                | ✅        | ✅        | ✅        |
| Dashboard                              | ❌     | ✅[^15]   | ✅[^15] | ❌              | ❌                | ✅[^15]   | ✅        | ❌        |
| License                                | MIT    | MIT       | MIT     | MIT             | MIT               | MPL-2.0   | LGPL-3.0+ | MIT       |
| First release                          | 2026   | 2019[^16] | 2016    | 2019            | 2025              | 2026[^16] | 2025[^16] | 2025      |

[^4]: The backoff is fixed at e^min(attempt, 10) seconds, capped near 6 h: a configured 2 s backoff gave 3 s.

[^5]:
    Its README documents a custom backoff in seconds, but 0.10.0 treats it as milliseconds: a 2 s backoff became 2 ms,
    and the retry ran after about 1 s.

[^6]: Only after 4 hours: the job didn't run again within the check's 70 s.

[^7]:
    In the paid edition only: BullMQ Pro (groups), River Pro (concurrency limits by argument, workflows; Go, Ruby and Rust, not yet TypeScript),
    Graphile Worker Pro (recovery settings).

[^8]:
    Within one queue only (`group: { id }` with `groupConcurrency: 1`, or the `singleton` policy with a
    `singletonKey`), so the jobs must share a queue.

[^9]: `queue_name` runs its jobs one at a time across task identifiers, but a job has only one queue name.

[^10]: Priorities are per queue, not per job.

[^11]: With its `LifelinePlugin`.

[^12]: The key is the job class, optionally with all its arguments; there is no custom key.

[^13]:
    At enqueue only: a key accepts one job per time window, and the rest are rejected. pg-boss `sendThrottled` /
    `singletonSeconds`, Boring Node Queue `.dedup({ id, ttl })`, Sidequest `unique({ period })`, Izi Queue
    `unique.period`.

[^14]: Not built in; the docs point to the community package `graphile-worker-rate-limiter`, last updated in 2023.

[^15]:
    A separate package: BullMQ [bull-board](https://github.com/felixmosh/bull-board) (community, MIT) or
    [Taskforce.sh](https://taskforce.sh) (commercial); pg-boss
    [`@pg-boss/dashboard`](https://www.npmjs.com/package/@pg-boss/dashboard) (MIT); River
    [River UI](https://github.com/riverqueue/riverui), a separate binary.

[^16]:
    The year of the first working release of the current library. Earlier npm versions exist: BullMQ's npm name was
    used by an unrelated package in 2015, Sidequest published pre-release builds from 2018, and River's 2023 versions
    are empty placeholders.

## Enqueue in your transaction

| Library           | In your transaction                                                                                   | Drivers and ORMs                                                                                               |
| ----------------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| sqlane            | `sqlane.enqueue({ connection: tx, lane, payload })`                                                   | mysql2, pg, postgres.js, Knex, Kysely, Drizzle, Prisma, Sequelize, TypeORM, MikroORM ([adapters](adapters.md)) |
| BullMQ            | — no API takes your connection                                                                        | —                                                                                                              |
| pg-boss           | `boss.send(name, data, { db: fromKnex(tx) })`                                                         | Knex, Kysely, Drizzle, Prisma, PGlite, Bun SQL; any other through `executeSql`                                 |
| Graphile Worker   | `SELECT graphile_worker.add_job(...)` on your client                                                  | any that runs SQL                                                                                              |
| Boring Node Queue | `Job.dispatch(payload).with(knex(trx))`                                                               | Knex, Kysely                                                                                                   |
| River             | `client.insert(job, args, { tx })`                                                                    | node-postgres, Knex, Prisma (driver packages)                                                                  |
| Sidequest         | — no API takes your connection ([sidequest#149](https://github.com/sidequestjs/sidequest/issues/149)) | —                                                                                                              |
| Izi Queue         | `queue.insert(name, { args, tx: client })`                                                            | node-postgres, mysql2, better-sqlite3                                                                          |

🔬 An order is inserted and a job enqueued in each of two transactions, and the first one is rolled back. With
sqlane, pg-boss, Graphile Worker, Boring Node Queue, River and Izi Queue, only the committed order's job ran. With
BullMQ and Sidequest, the rolled-back order's job ran too.

## When a worker dies

How long until another worker runs the job of a crashed worker.

| Library           | Option                                                                                      | Default                                                  | 🔬 Shortest the check could set         |
| ----------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------- | --------------------------------------- |
| sqlane            | `leaseDuration` (10 s or more), per instance                                                | 4 min lease: due again within 5 min                      | see the note[^17]                       |
| BullMQ            | `lockDuration`, `stalledInterval`                                                           | 30 s, checked every 30 s                                 | 2 s                                     |
| pg-boss           | `expireInSeconds`, or `heartbeatSeconds` (10 s or more), per queue or job                   | 15 min                                                   | 2.5 s, `expireInSeconds: 2`             |
| Graphile Worker   | — not configurable (Graphile Worker Pro only)                                               | 4 h                                                      | not within 70 s                         |
| Boring Node Queue | `stalledThreshold`, `stalledInterval`                                                       | 30 s, checked every 30 s                                 | 2 s                                     |
| River             | `rescueAfter`                                                                               | 1 h, for jobs with a timeout; never for jobs without one | 18 s, `rescueAfter: 3 s`                |
| Sidequest         | `releaseStaleJobsMaxStaleMs`, `releaseStaleJobsIntervalMin`                                 | stale after 10 min, checked every 60 min                 | within a minute (1 min minimum)         |
| Izi Queue         | `LifelinePlugin` `rescueAfter`; a node is presumed dead after 4 missed `heartbeatInterval`s | 300 s; a node is dead after 60 s at least                | 60 s, `rescueAfter: 10 s` (its minimum) |

[^17]: `leaseDuration: '10s'`: due again at most 15 s after the crash (`leaseDuration + 2.1 × C`, `C` = 2.5 s).

## Cron

What a user of each library's schedules sees: where they're defined, what happens to runs missed while no worker
was up, and whether several instances add one job per scheduled time.

| Library           | Defined in             | Missed runs, by default                      | Missed-run option                              | One job per time, several instances | Time zones                             | Interval schedules    | Finest cron unit |
| ----------------- | ---------------------- | -------------------------------------------- | ---------------------------------------------- | ----------------------------------- | -------------------------------------- | --------------------- | ---------------- |
| sqlane            | Code and database[^18] | The latest one runs once[^19]                | `catchUp`: `latest`, `none`                    | ✅                                  | `timeZone`, default UTC                | `every`, 1 s to 1 day | Minute           |
| BullMQ            | Database (Redis)       | The next one runs late, once; others skipped | ❌                                             | ✅                                  | `tz`, default the process's zone       | `every`               | Second           |
| pg-boss           | Database               | Skipped                                      | `missed`: `skip`, `once`                       | ✅                                  | `tz`, default UTC                      | 🟠[^20]               | Minute[^20]      |
| Graphile Worker   | Code                   | Skipped                                      | `backfillPeriod`: every missed run in a window | ✅[^21]                             | ❌ UTC only                            | ❌                    | Minute           |
| Boring Node Queue | Database               | The next one runs late, once; others skipped | ❌                                             | ✅                                  | `.timezone()`, default UTC             | `.every()`[^22]       | Second[^23]      |
| River             | Code, in memory        | Skipped                                      | ❌                                             | 🟠[^24]                             | `timeZone`, default the process's zone | `every`, `@every`     | Minute           |
| Sidequest         | Code, in memory        | Skipped                                      | ❌                                             | ❌[^25]                             | `timezone`, default the process's zone | ❌                    | Second           |
| Izi Queue         | Code                   | Skipped[^26]                                 | ❌[^26]                                        | ✅                                  | `timezone`, default UTC                | ❌                    | Minute           |

[^18]:
    In code (`defineSchedule`), or written by the app at run time in its own transactions (`sqlane.schedules.create`),
    with labels, pauses and the health of each schedule.

[^19]: If it is at most 1 day old.

[^20]:
    No interval option; an RRULE such as `FREQ=MINUTELY;INTERVAL=5` does it. A 6-field cron is accepted, but adds at
    most one job per minute.

[^21]: If every worker has the same crontab.

[^22]: Counted from when a worker claims the schedule, not aligned to the clock.

[^23]: Accepted by its cron parser, but not documented.

[^24]: Only the leader adds the jobs; its docs warn of duplicates after a leadership change and suggest `unique`.

[^25]:
    Every process that registers a schedule enqueues every run. Registering it in one process gives one job per time,
    with no failover. `unique({ period })`, which its docs recommend for several instances, rejects every run after
    the first: `schedule()` computes the unique key once, at registration.

[^26]:
    A new leader starts from its current minute. `maxCatchUpMinutes` (default 5) only covers a late tick of a running
    leader.

## Rate limits

How each library limits the starts of jobs per period, from its documentation and source; not checked by running it.
River has no rate limit; Boring Node Queue, Sidequest and Izi Queue only throttle at enqueue[^13].

| Library         | Scope                                                                   | Per key                                     | Algorithm                                              | Over the limit                                                         | On a 429 from the handler                                                                    |
| --------------- | ----------------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| sqlane          | The cluster (`globalRateLimits`), or each process (`localRateLimits`)   | ✅ up to 10 keys per job, with a cost each  | GCRA: `max` per `per`, spread, with a `burst`          | Blocked out of the due jobs, FIFO per key, no attempt used             | `RateLimitedError`: pauses the key for every job, no attempt used                            |
| BullMQ          | A queue, in the cluster (`limiter` on the worker, `setGlobalRateLimit`) | ❌[^27]                                     | Fixed window: up to `2 × max` across a window boundary | Stays waiting; the worker waits for the window to end; no attempt used | `queue.rateLimit(ms)` and `Worker.RateLimitError()`: pauses the whole queue, no attempt used |
| pg-boss         | At enqueue only[^13]                                                    | 🟠 `singletonKey`: one job per key and slot | Fixed time slots, a unique index                       | Not added (`send` returns `null`), or added for the next slot          | ❌                                                                                           |
| Graphile Worker | Not built in[^14]                                                       | 🟠 flags, with that package                 | Leaky bucket in Redis, with that package               | Not fetched, no attempt used                                           | ❌ a thrown error retries after the backoff and uses an attempt                              |

[^27]: Its per-key `groupKey` was removed in BullMQ 3.0; per-group limits are in BullMQ Pro.

## Versions

Checked on 8 December 2026 on PostgreSQL 17, on Linux in the container of
[bench/compare](../bench/compare/README.md#linux-the-published-numbers): sqlane (measured on 8 December 2026), [BullMQ](https://github.com/taskforcesh/bullmq)
6.7.4, [pg-boss](https://github.com/timgit/pg-boss) 12.38.2, [Graphile Worker](https://github.com/graphile/worker)
0.18.0, [Boring Node Queue](https://github.com/boringnode/queue) 0.10.0, [River for
JavaScript](https://github.com/riverqueue/river) 0.3.2, [Sidequest](https://github.com/sidequestjs/sidequest) 1.17.0
and [Izi Queue](https://github.com/IagoCavalcante/izi-queue) 0.10.0. River's Go library and the paid editions (BullMQ
Pro, River Pro, Graphile Worker Pro) are not compared. To rerun the 🔬 checks: `pnpm bench:vs-other-libs --only checks`
([bench/compare](../bench/compare/README.md)).

If you maintain one of these libraries and a row is wrong or out of date, please
[open an issue](https://github.com/sqlane/sqlane-node/issues): we fix it.
