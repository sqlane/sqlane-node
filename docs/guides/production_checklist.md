# Production checklist

Go through this list before the first deploy, and again before each major upgrade. Each item links to its details.

## Database and connections

- **A supported server.** MySQL 8.4, MariaDB 10.11 or PostgreSQL 15, or later. On MySQL and MariaDB, the `sql_mode`
  must pass the [server check](../adapters.md#the-dialect-and-the-server-check); the default parameter group of Amazon
  RDS and Aurora does not.
- **A pool of the queue's own,** with 2 or 3 connections, apart from your app's pool. See
  [Two pools](../adapters.md#two-pools).
- **Your app's pool sized for the handlers too.** A runner runs up to `localMaxConcurrency` handlers at once, and each
  may hold one of your app's connections. See
  [The pool runs out of connections](troubleshooting.md#the-pool-runs-out-of-connections).
- **PgBouncer in transaction mode before 1.21:** `prepare: false` on the adapter. See the
  [adapter options](../api.md#adapters).
- **A wake-up across processes.** `notify: true` on PostgreSQL with pg, postgres.js or Drizzle, or a
  [`hint`](../api.md#hint). Without one, a worker in another process starts a job up to `pollInterval` (5 s) after
  the commit. See [Wake-up after the commit](../adapters.md#wake-up-after-the-commit).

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
- **No CPU-heavy work on the event loop.** It delays the renewals of the leases. Move it to a worker thread or another
  process.
- **A `retention` that fits your disk.** Failed jobs stay 30 days by default, with their payloads. See
  [Retention](../learn/job_lifecycle.md#retention).

## Shutdown

- **`sqlane.close()` on `SIGTERM`,** with `exitsBy` set to your platform's grace period. Then end your pools. See
  [`runner.close`](../api.md#runnerclose).

## Logs and events

- **A `logger`** in [`createSqlane`](../api.md#createsqlane). Without one, sqlane writes no logs.
- **An `onEvent`** that logs every `error` event. The [operation table](../api.md#events) says what to do about each.
  Keep it fast: sqlane calls it synchronously.
- **Counts of the `failed`, `stalled` and `lease_lost` events** per lane, in your metrics.

## Alerts

Start from these thresholds, then tune them to your lanes. Poll the calls about once a minute: each one reads every
matching row.

| Signal                                                                    | Alert when                             | Then see                                                                                            |
| ------------------------------------------------------------------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `oldestDueAgeMs` of [`lanes.stats`](../api.md#sqlanelanesstats)           | Over 5 minutes, on a lane not paused   | [Jobs stay pending and never run](troubleshooting.md#jobs-stay-pending-and-never-run)               |
| `stuck` of `lanes.stats`                                                  | Above 0 for 10 minutes                 | [Jobs are stuck past their timeout](troubleshooting.md#jobs-are-stuck-past-their-timeout)           |
| `failed` of `lanes.stats`                                                 | Grows faster than usual                | [Start here](troubleshooting.md#start-here)                                                         |
| `oldestBlockedAgeMs` of [`jobs.keyStats`](../api.md#sqlanejobskeystats)   | Over 5 minutes                         | [Jobs stay blocked](troubleshooting.md#jobs-stay-blocked)                                           |
| [`schedules.list`](../api.md#sqlanescheduleslist) with `minOverdue: '1h'` | Any schedule                           | [Schedules do not fire](troubleshooting.md#schedules-do-not-fire)                                   |
| An `error` event with `operation: 'server_check'`                         | Any                                    | [Jobs stay pending and never run](troubleshooting.md#jobs-stay-pending-and-never-run)               |
| `lease_lost` events, or `error` events with `operation: 'renew_leases'`   | They repeat                            | [`LeaseLostError` or `StalledError`](troubleshooting.md#leaselosterror-or-stallederror-in-the-logs) |
| A `schedule_job_not_added` event                                          | Its first try (`failedTriesInARow: 1`) | [Schedules do not fire](troubleshooting.md#schedules-do-not-fire)                                   |
