# Production checklist

Go through this list before the first deploy, and again before each major upgrade. Each item links to its details.

## Database and connections

- **A supported server.** MySQL 8.4, MariaDB 10.11 or PostgreSQL 15, or later. On MySQL and MariaDB, the `sql_mode`
  must pass the [server check](../adapters.md#the-dialect-and-the-server-check); the default parameter group of Amazon
  RDS and Aurora does not.
- **A pool of the queue's own,** with 2 or 3 connections, apart from your app's pool. See
  [Two pools](../learn/lanes_enqueue_and_runners.md#two-pools).
- **Your app's pool sized for the handlers too.** A runner runs up to `localMaxConcurrency` handlers at once, and each
  may hold one of your app's connections. See
  [The pool runs out of connections](troubleshooting.md#the-pool-runs-out-of-connections).
- **Listeners for lost connections on every pg `Pool`,** your app's and the queue's: `pool.on('error')`, and
  `client.on('error')` in `pool.on('connect')`. Without them, a restart or a failover of PostgreSQL can end the process.
  See [Lost connections](../adapters.md#lost-connections).
- **PgBouncer in transaction mode before 1.21:** `prepare: false` on the adapter. See the
  [adapter options](../api.md#adapters).
- **A wake-up across processes.** `notify: true` on PostgreSQL with pg, postgres.js or Drizzle, or a
  [`hint`](../api.md#hint). Without one, a worker in another process starts a job up to `pollInterval` (5 s) after
  the commit. See [Wake-up after the commit](../learn/lanes_enqueue_and_runners.md#wake-up-after-the-commit).

## Schema and deploys

- **Migrate at deploy,** once, before the workers of the new version start. `createSqlane` and `runner.start()`
  never migrate. See [`schema.migrate`](../api.md#sqlaneschemamigrate).
- **A readiness check** with [`schema.getMigrationStatus`](../api.md#sqlaneschemagetmigrationstatus) and
  [`schema.findSchemaProblems`](../api.md#sqlaneschemafindschemaproblems).
- **Rolling deploys.** Within a major, a runner keeps running on a database that a newer minor migrated. See
  [A database that a newer version migrated](../api.md#a-database-that-a-newer-version-migrated).
- **Old and new workers side by side.** During a rollout, both claim the jobs of a lane. Keep a payload change
  readable by both, or give the new payload a new lane. Schedules have their own rules: see
  [Deploys](../learn/schedules.md#deploys).
- **One major version at a time.** A major changes the API and the schema. Pin it in `package.json`, and read its
  upgrade guide before you move, such as [11.x → 12.0](../migrations/12.md).
- **A schema rollback** only when no process of a newer version uses the tables. See
  [`schema.rollback`](../api.md#sqlaneschemarollback).

## Handlers and lanes

- **Handlers safe to run twice.** sqlane runs a job at least once, and may run it again after its handler did its
  work. See [Job lifecycle](../learn/job_lifecycle.md#make-a-handler-safe-to-run-twice).
- **`signal` passed to the handler's I/O,** so that a timeout, a lost lease or a shutdown stops the handler. See
  [The handler context](../api.md#the-handler-context).
- **A `timeout` on every lane,** in the lane or in `createSqlane({ defaults })`. Without one, an attempt may run
  without end, and a hung handler keeps its slots. See [Timeout](../learn/job_lifecycle.md#timeout).
- **No CPU-heavy work on the event loop.** It delays the renewals of the leases: a block longer than
  `leaseDuration − 2.1 × C` (about 3 minutes at the default) loses them. Move it to a worker thread or another
  process.
- **A `retention` that fits your disk.** Failed jobs stay 30 days by default, with their payloads. See
  [Retention](../learn/job_lifecycle.md#retention).

## Crash recovery

- **A `leaseDuration`** in [`createSqlane`](../api.md#createsqlane), the same in every process: the jobs of a process
  that died are due again at most `leaseDuration + 2.1 × C` later (5 minutes by default). Shorter costs more
  statements, and rides out shorter database outages: keep it at least 2.2 × your database's failover time.

## Shutdown

- **`sqlane.close()` on `SIGTERM`,** with `exitsBy` set to your platform's grace period. Then end your pools. See
  [`runner.close`](../api.md#runnerclose).

## Logs and events

- **A `logger`** in [`createSqlane`](../api.md#createsqlane). Without one, sqlane writes no logs.
- **An `onEvent`** that logs every `error` event. The [operation table](../api.md#events) says what to do about each.
  Keep it fast: sqlane calls it synchronously.
- **Counts of the `failed`, `stalled` and `lease_lost` events** per lane, in your metrics. See
  [Count and page from the events](monitor_queues_and_alert_on_stuck_jobs.md#count-and-page-from-the-events).

## Alerts

- **Alerts on the queue,** with the thresholds of
  [What to alert on](monitor_queues_and_alert_on_stuck_jobs.md#what-to-alert-on): a lane that falls behind, stuck or
  blocked jobs, failures, and schedules that do not fire.
