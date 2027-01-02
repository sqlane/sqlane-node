# Troubleshooting

Each section starts from a symptom. It lists the causes in the order to check them, each with a check and a fix.

A check is a call of your sqlane instance, or a query for `psql` or `mysql`. The calls are the stable way: they read
the database, so any process of the app can run them, such as a REPL or an admin route. The queries read sqlane's own
tables, for when you cannot run code. The tables may change in any release, so each query is for this version: CI
runs every query of this page on each supported database. Replace `sqlane_` with your `tablePrefix`.

**Conventions.** The examples use names that they do not define: `db` is your app's Drizzle database, `tx` a
transaction of it, `sqlane` your sqlane instance and `queuePool` its own pool.
[The examples' vocabulary](../check/global.d.ts) declares each of them.

## Start here

Count the jobs of each lane:

```ts
const { lanes } = await sqlane.lanes.stats();
console.table(lanes);
```

Find the lane, then the first row of this table that matches it:

| `lanes.stats` shows                                  | Go to                                                                                   |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `pausedGlobally: true`                               | [Jobs stay pending and never run](#jobs-stay-pending-and-never-run): the lane is paused |
| `due` above 0, and `oldestDueAgeMs` keeps growing    | [Jobs stay pending and never run](#jobs-stay-pending-and-never-run)                     |
| `due` above 0, and `oldestDueAgeMs` of a few seconds | [Jobs start seconds after the commit](#jobs-start-seconds-after-the-commit)             |
| `blocked` keeps growing                              | [Jobs stay blocked](#jobs-stay-blocked)                                                 |
| `stuck` above 0                                      | [Jobs are stuck past their timeout](#jobs-are-stuck-past-their-timeout)                 |
| `failed` keeps growing                               | The `lastError` of the failed jobs, below                                               |
| No row for the lane                                  | No job of the lane exists: the enqueue did not commit, or wrote to other tables         |

The failed jobs of a lane, newest first:

```ts
const { jobs } = await sqlane.jobs.list({
    filter: { lane: 'send_email', status: 'failed' },
    pageSize: 10,
});
for (const job of jobs) {
    console.log(job.id, job.attemptsMade, job.stalls, job.lastError?.name, job.lastError?.message);
}
```

A `lastError.name` of a sqlane class has its cause and fix in [Errors](../api.md#errors). `StalledError` is in
[`LeaseLostError` or `StalledError` in the logs](#leaselosterror-or-stallederror-in-the-logs).

Then read the `error` events of the workers, or their logs. The [operation table](../api.md#events) says what each
`operation` means and what to do.

## Jobs stay pending and never run

`due` grows, and `running` stays at 0, or below what the workers can run. Check these causes in order.

`due` counts only the pending jobs whose run time has come. A job with a later `runAt`, or a retry in its backoff, is
pending but not due: it waits on purpose.

**1. The workers cannot use the database.** `runner.start()` resolves even when the database is down. The worker then
claims nothing until its [server check](../adapters.md#the-dialect-and-the-server-check) passes. If the check fails
with a `ConfigError` or a `SchemaNotReadyError`, the worker emits the error once and never claims.

- Check: an `error` event with `operation: 'server_check'`, in the logs of each worker.
- Fix: bring the database back, or fix the config or the schema that the error names; then restart the worker.

**2. The lane is paused.** A global pause holds the lane in every process, across restarts. A local pause holds it in
one runner.

- Check: `pausedGlobally` in `lanes.stats`, or the query below; `runner.getLaneStatus({ lane }).pausedLocally` in
  each worker.
- Fix: [`lanes.resumeGlobally`](../api.md#sqlanelanespauseglobally-and-resumeglobally) or
  [`runner.resumeLocally`](../api.md#runnerpauselocally-and-resumelocally).

**3. No started runner mounts the lane.** A worker runs only the lanes whose handler it mounts. A runner that never
called `start()` claims nothing. `runner.drain()` is for tests and scripts: it returns once no due job is left.

- Check: `runner.getLaneStatus({ lane }).mounted` in each worker, for example from a
  [health route](../api.md#runnergetlanestatus-and-getschedulestatus).
- Fix: mount the lane's handler with [`runner.mount`](../api.md#runnermount), then call
  [`runner.start()`](../api.md#runnerstart).

**4. The producer writes to other tables.** A worker sees only the jobs of its own database and `tablePrefix`.

- Check: run the query below in the database of the workers. The producer's jobs are missing from it.
- Fix: give the producers and the workers the same database and `tablePrefix`.

**5. Every slot of the workers is busy.** A runner runs at most `localMaxConcurrency` jobs at once, shared by all its
lanes. Long jobs of one lane can take every slot.

- Check: `running` in `lanes.stats`, summed over the lanes, against `localMaxConcurrency` times the number of workers.
- Fix: add workers, raise `localMaxConcurrency`, or set a `timeout` on the lane of the long jobs. See
  [How a runner shares `localMaxConcurrency`](../learn/limits_and_fair_share.md#how-a-runner-shares-localmaxconcurrency).

The due jobs of each lane, and the paused lanes. On PostgreSQL:

<!-- sql: postgres -->

```sql
SELECT lane, COUNT(*) AS due, MIN(run_at) AS oldest_run_at
FROM sqlane_jobs
WHERE status = 'pending' AND run_at <= now()
GROUP BY lane
ORDER BY oldest_run_at;
```

On MySQL and MariaDB, where the times are UTC:

<!-- sql: mysql -->

```sql
SELECT lane, COUNT(*) AS due, MIN(run_at) AS oldest_run_at
FROM sqlane_jobs
WHERE status = 'pending' AND run_at <= UTC_TIMESTAMP(3)
GROUP BY lane
ORDER BY oldest_run_at;
```

On every database:

<!-- sql: postgres, mysql -->

```sql
SELECT lane, paused_at FROM sqlane_paused_lanes ORDER BY lane;
```

## Jobs start seconds after the commit

A worker in the process of the enqueue starts the job within about 25 ms of the commit. A worker in another process
finds it at its next poll, every `pollInterval` (5 s by default), unless a message wakes it.

- Check: the start delay of a run, `startedAt` minus `runAt` of its `claimed` [event](../api.md#events).
- Fix on PostgreSQL with pg, postgres.js or Drizzle: `notify: true` on the adapter.
- Fix on MySQL and MariaDB, or with another adapter: a [`hint`](../api.md#hint), such as one over Redis.
- With a hint already: look for `error` events with `operation` `hint_listen` or `hint_publish`.

See [Wake-up after the commit](../learn/lanes_enqueue_and_runners.md#wake-up-after-the-commit) for when sqlane sees
the commit of your transaction.

## Jobs stay blocked

A blocked job is due, but waits for a slot of a full global concurrency limit key, or for quota of a rate limit key.
List the limit keys where jobs wait, worst first:

```ts
const { keys } = await sqlane.jobs.keyStats({ top: 10 });
console.table(keys);
```

| [`jobs.keyStats`](../api.md#sqlanejobskeystats) shows                                      | Cause                                                                    | Fix                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `held` equal to `max`, and a large `oldestHeldAgeMs`                                       | Long or hung jobs hold every slot of the key.                            | Set a `timeout` on the lane, so a hung handler frees its slot; or raise the limit's `max`.                                                                                          |
| `lingering` above 0                                                                        | A stall or a release on close left slots that the old run may still use. | After a stall, wait one [`leaseDuration`](../api.md#createsqlane) after its recovery; after a release on close, until `exitsBy` plus 2 s. If it repeats, fix the stalls: see below. |
| A rate entry with a large `nextStartInMs`                                                  | The key's quota is used up.                                              | Wait. Raise the limit's `max` or lower `cost`, if the other side allows it.                                                                                                         |
| A rate entry after the handler threw `RateLimitedError`                                    | The other side asked to wait `retryAfter`.                               | Wait.                                                                                                                                                                               |
| The lane has `pausedGlobally: true` in `lanes.stats`                                       | A paused lane's blocked jobs stay blocked.                               | Resume the lane: sqlane unblocks them as far as their keys have room.                                                                                                               |
| The lane has a `fairGroup`, and a job needs two limits that are both full most of the time | The job needs room in both at the same moment, so it waits longer.       | Split the job in two, so that each part needs one limit. See [Fair groups with global limits](../learn/limits_and_fair_share.md#fair-groups-with-global-limits).                    |

For lanes without a `fairGroup`, this query lists the blocked jobs of each limit key. A key that starts with `@` is a
rate limit key:

<!-- sql: postgres, mysql -->

```sql
SELECT blocked_on, COUNT(*) AS blocked, MIN(run_at) AS oldest_run_at
FROM sqlane_jobs
WHERE status = 'blocked'
GROUP BY blocked_on
ORDER BY oldest_run_at;
```

> [!NOTE]
> For a lane with a `fairGroup` and global limits, do not read `status` and `blocked_on` with SQL. There, the columns say
> where a job waits, not whether its limit is full. Use `jobs.keyStats`, `jobs.list` or `lanes.stats`: they work it out.

In a lane without a `fairGroup`, a job becomes blocked only when a runner tries to claim it. So a lane that no worker
runs has no blocked jobs: see [Jobs stay pending and never run](#jobs-stay-pending-and-never-run).

## Jobs are stuck past their timeout

`stuck` counts the running jobs past their `timeout` whose handler has not settled. At the timeout, sqlane aborts the
handler's `signal` with a `JobTimeoutError`. A handler that ignores its `signal` runs on. Its job stays `running`, and
keeps its limit keys, for at most [`leaseDuration`](../api.md#createsqlane) or 4 minutes, whichever is longer. Then
the attempt fails, even if the handler returned.

- Check: the query below lists the stuck jobs and the process of each: `locked_by` is `<host>:<pid>:<id>`.
- Fix: pass `signal` to each I/O call of the handler, such as `fetch(url, { signal })`, and check `signal.aborted` in
  long loops. See [The handler context](../api.md#the-handler-context).

<!-- sql: postgres, mysql -->

```sql
SELECT id, lane, locked_by, started_at, timed_out_at
FROM sqlane_jobs
WHERE status = 'running' AND timed_out_at IS NOT NULL
ORDER BY timed_out_at;
```

## A job ran twice

sqlane runs a committed job at least once. It can run a job again after its handler did its work:

- an attempt failed or timed out after its side effect, and the job retried;
- the worker stalled: the process exited or hung, so its lease ran out (event `stalled`);
- the runner lost the lease (event `lease_lost`);
- `runner.close` released the job at its deadline (event `released`).

Two jobs with the same payload are another case: the job was enqueued twice. Their ids differ.

- Check: [`jobs.get({ jobId })`](../api.md#sqlanejobsget). `attemptsMade` above 1 means a retry, `stalls` above 0 a
  stall or a lost lease.
- Fix: make the handler safe to run twice, for example with a unique key in your own table. See
  [Job lifecycle](../learn/job_lifecycle.md#make-a-handler-safe-to-run-twice). For two jobs, pass a `dedupeKey` to
  [`enqueue`](../api.md#sqlaneenqueue): one job per key, while sqlane keeps the job.
- For stalls and lost leases, see the next section.

## `LeaseLostError` or `StalledError` in the logs

A running job holds a lease, which its runner renews while the handler runs.

- `LeaseLostError`: a renewal did not succeed in time. sqlane aborts the handler's `signal`, and this runner writes no
  result.
- `stalled` event: the lease ran out. Another runner makes the job pending again, and adds 1 to its `stalls`.
- `StalledError` as a failed job's `lastError`: the job stalled more than `maxStalls` times (default 2).

The causes:

| Cause                                                                                        | Check                                                   | Fix                                                                                                                                                                                                       |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The process exited without `close`: a crash, an out-of-memory kill, a deploy that killed it. | The process's restarts; `locked_by` in the query below. | Call [`sqlane.close`](../api.md#sqlaneclose) on `SIGTERM`, with `exitsBy` set to your platform's grace period. A shorter [`leaseDuration`](../api.md#createsqlane) runs the jobs of a crash again sooner. |
| Handler code blocks the event loop, so the renewal timers run late.                          | CPU time of the process; `renew_leases` events.         | Move CPU-heavy work to a worker thread or another process.                                                                                                                                                |
| The renewals wait for a connection of the queue's pool.                                      | `renew_leases` events.                                  | See [The pool runs out of connections](#the-pool-runs-out-of-connections).                                                                                                                                |
| The database is slow or down.                                                                | `renew_leases` events; the database's own metrics.      | Fix the database. The jobs run again after the stall. Set [`leaseDuration`](../api.md#createsqlane) to at least 2.2 × the outages to ride out.                                                            |

The running jobs of each process, and the end of their leases:

<!-- sql: postgres, mysql -->

```sql
SELECT locked_by, lane, COUNT(*) AS running, MIN(started_at) AS oldest_start,
    MIN(locked_until) AS first_lease_end
FROM sqlane_jobs
WHERE status = 'running'
GROUP BY locked_by, lane
ORDER BY locked_by, lane;
```

## The process exits when the database restarts

The process ends with an uncaught exception, such as `terminating connection due to administrator command` (57P01) or
`Connection terminated unexpectedly`, when PostgreSQL restarts, fails over or ends a connection.

- Check: the stack of the exception is in `pg` or `pg-pool`, and names no code of yours.
- Fix: update sqlane, whose pg adapter had this problem up to 12.4.1. Then add the two listeners of
  [Lost connections](../adapters.md#lost-connections) to every pg `Pool` that you create.
- With postgres.js 3.4, the exception is `Cannot read properties of null (reading 'write')`: update to postgres.js 4.

## The pool runs out of connections

Your app's requests wait for a connection, or the workers emit `renew_leases` events.

- **The queue shares your app's pool.** sqlane's claims, leases and results then wait behind your queries, and the
  reverse. Fix: give the adapter a pool of its own, with 2 or 3 connections. See
  [Two pools](../learn/lanes_enqueue_and_runners.md#two-pools).
- **Handlers take your app's connections.** A runner runs up to `localMaxConcurrency` handlers at once, and each may
  hold a connection. Fix: size your app's pool for the handlers and the requests together, or lower
  `localMaxConcurrency`.
- **A connection never goes back to the pool,** such as a client that your code checked out for an enqueue and did
  not release. Fix: release it in a `finally`.

The connections to this database. On PostgreSQL, a large `idle in transaction` count points to a connection that
was not released:

<!-- sql: postgres -->

```sql
SELECT application_name, state, COUNT(*) AS connections
FROM pg_stat_activity
WHERE datname = current_database()
GROUP BY application_name, state
ORDER BY connections DESC;
```

On MySQL and MariaDB:

<!-- sql: mysql -->

```sql
SELECT user, command, COUNT(*) AS connections
FROM information_schema.processlist
WHERE db = DATABASE()
GROUP BY user, command
ORDER BY connections DESC;
```

## `ConfigError` at migrate or start: the server check

The first `schema.migrate()` or `runner.start()` of an instance checks the database server. Its message names the
check that failed. See [the server check](../adapters.md#the-dialect-and-the-server-check).

- **Another database than `dialect`.** Fix: pass the server's database as the adapter's `dialect`: `'mariadb'` for
  MariaDB, also with the mysql2 driver.
- **A version below the supported one.** Fix: upgrade the server, or pass `allowUnsupportedDbVersion: true`. sqlane is
  not tested there.
- **MySQL and MariaDB: the `sql_mode`.** On Amazon RDS and Aurora, the default DB parameter group fails the check. Fix:
  set `sql_mode` in a custom parameter group, as the
  [server check](../adapters.md#the-dialect-and-the-server-check) shows.

The `sql_mode` of the server, and of this connection:

<!-- sql: mysql -->

```sql
SELECT @@GLOBAL.sql_mode AS global_mode, @@SESSION.sql_mode AS session_mode;
```

The check reads the session of one connection. A pool that sets another mode on some connections passes the check,
but runs sqlane's queries there with that mode.

## `SchemaNotReadyError` at start or in a call

sqlane's tables, or its recorded migrations, are not what the call needs. Its `reason` tells which.

`'missing_migrations'`:

- **This version's migrations did not run.** Fix: call [`schema.migrate()`](../api.md#sqlaneschemamigrate) at
  deploy, before the workers of the new version start.
- **The app uses other tables than the migrated ones:** another database, PostgreSQL schema or `tablePrefix`. Fix:
  migrate with the settings of the app.
- **A newer major migrated the database,** and dropped something that this version needs.
  `getMigrationStatus().unknownApplied` is not empty. Fix: deploy the newer version, or roll the schema back with it.

`'unknown_migrations'`, from `schema.rollback` or `schema.drop`: a newer version migrated the database. Fix: run the
call with that version.

Check with [`schema.getMigrationStatus()`](../api.md#sqlaneschemagetmigrationstatus) and
[`schema.findSchemaProblems()`](../api.md#sqlaneschemafindschemaproblems), from a process of the app:

```ts
const status = await sqlane.schema.getMigrationStatus();
const schema = await sqlane.schema.findSchemaProblems();
console.log(status.missingRequired, status.unknownApplied, schema.problems);
```

The migrations recorded in the database:

<!-- sql: postgres, mysql -->

```sql
SELECT id, applied_at FROM sqlane_migrations ORDER BY id;
```

## `MigrationLockTimeoutError` at migrate, rollback or drop

One call at a time holds the migration lock of a table prefix. Another call waits for it up to `lockTimeout` (default
`'10m'`). The lock ends with the transaction or the session that holds it, so a process that crashed does not keep it.

- **Another migrate runs,** such as a second deploy step, or a long migration of a big table. Fix: wait, then run it
  again. Concurrent calls are safe: one applies, the others find nothing missing.
- **A rollback or a drop waits for a table.** Its statements wait for the locks of the queue's running queries. Fix:
  stop the workers first, or pass a longer `lockTimeout`.

The session that holds the lock. On PostgreSQL, the advisory locks of all sessions; sqlane's lock is one of them:

<!-- sql: postgres -->

```sql
SELECT l.pid, l.granted, a.application_name, a.xact_start, a.state, a.query
FROM pg_locks AS l
JOIN pg_stat_activity AS a ON a.pid = l.pid
WHERE l.locktype = 'advisory'
ORDER BY l.granted DESC, a.xact_start;
```

On MySQL and MariaDB, the lock is named after the table prefix:

<!-- sql: mysql -->

```sql
SELECT id, user, host, time, state, info
FROM information_schema.processlist
WHERE id = IS_USED_LOCK('sqlane_migrations');
```

## Schedules do not fire

List the schedules that are late, with the reason of each:

```ts
const { schedules } = await sqlane.schedules.list({ filter: { minOverdue: '5m' } });
for (const s of schedules) console.log(s.lane, s.key, s.overdueMs, s.firingProblem);
```

| You see                                         | Cause                                                                     | Fix                                                                                                                                                        |
| ----------------------------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `firingProblem.reason: 'no_runner'`             | No started runner fires the schedule.                                     | Start a worker that mounts its lane's handler, or the code-defined schedule. See [Failures and visibility](../learn/schedules.md#failures-and-visibility). |
| `firingProblem.reason: 'job_not_added'`         | sqlane refuses the schedule's job; `error` says why.                      | Fix the cause, such as a payload over `maxPayloadBytes`, or a lane's `fairGroup` or limit function that throws.                                            |
| `overdueMs` that keeps growing, `late` jobs     | The runners are behind, or cannot fire.                                   | A few seconds is normal. Look for `error` events with `operation: 'schedule_fire'`.                                                                        |
| An `error` event `schedule_defined_in_database` | A database-defined schedule holds the lane and key of a code-defined one. | Remove one of the two.                                                                                                                                     |
| `paused: true`, in `schedules.get`              | The schedule is paused; `minOverdue` does not list it.                    | [`schedules.resume`](../api.md#sqlaneschedulespause-and-resume).                                                                                           |

`runner.drain()` fires no schedule. In a test, enqueue a job of the schedule's lane instead.
