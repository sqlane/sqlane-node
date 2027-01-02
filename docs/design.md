# sqlane design

> Implemented, as published on npm. The API and the schema follow semantic versioning. The
> [changelog](../CHANGELOG.md) lists what each version added.

sqlane runs background jobs that are rows in the application's own SQL database (MySQL, MariaDB or PostgreSQL). The
application adds a job in its business transaction, so the job exists only if the transaction commits. In this document,
MySQL also stands for MariaDB, except in [MariaDB](#mariadb), which lists the differences.

## Goals

1. **Transactional enqueue.** sqlane inserts a job with the connection of the caller's transaction. The job exists only
   if that transaction commits, and it never starts before its data is visible.
2. **Cheap idle lanes.** 1000 lanes, most of them idle, cost about the same as 10. The database load of a
   process does not grow with the number of handled lanes. It grows only with the lanes that have pending jobs or
   database-defined schedules; past a cap of the latter, with the handled lanes ([Schedules](#schedules)).
3. **Low latency.** In the same process, a job starts right after the commit when the adapter sees the commit, and
   about 25 ms after it otherwise. In another process, a job starts within a few milliseconds with PostgreSQL NOTIFY,
   and about 25 ms after the commit with a hint. Without either, it starts within the poll interval, which is 5 s by
   default. See [Wake-up after the commit](#wake-up-after-the-commit).
4. **At-least-once execution.** A committed job runs at least once, also after a crash, a stall or a deploy.
5. **MySQL, MariaDB and PostgreSQL.** All three databases get the same features and the same API. Only the NOTIFY
   wake-up is PostgreSQL's: on MySQL and MariaDB, other processes wake by a hint or at their poll.
6. **Concurrency limits.** At most `max` jobs of a key of a global limit run at the same time in the cluster, and a
   flood on one key does not hold back the others. [Guarantees](#guarantees) gives the exact condition.
7. **Rate limits.** A key of a global rate limit starts at most `max` jobs per `per` in the cluster, spread evenly, and
   a job over the limit waits without using an attempt.
8. **Failure jobs.** When a job fails for good, sqlane adds a job of another lane, in the same transaction that marks the job as failed.
9. **Fair groups.** One group of a lane (a customer) with a big backlog does not starve the other groups of the lane:
   a runner gives the lane's slots to its due groups in turn.
10. **Library hygiene.** sqlane has no global state, does not read `process.env`, writes nothing to the console and never
    exits the process. The app injects the connections, the logger and the metrics.

## Non-goals

- Exactly-once execution. Handlers must be idempotent.
- A dashboard. `lanes.stats()` gives the counts per lane, and the tables are plain SQL (see [Data](#data)).
- Priorities, or a strict order across processes.
- Workflows, batches, job dependencies.
- SQLite, other databases.
- An ORM. Adapters wrap the transaction objects of the drivers and ORMs.

## Terms

This document uses the terms of the [glossary](learn/glossary.md), with the same meanings. A key alone is a limit key.

## API

The [API reference](api.md) describes every function, option, default, error and event. This section keeps only the
reasons behind the shape of the API.

- **Definition apart from the handler.** Producers import a small lane definition, not the handler and its
  dependencies. A lane says what a job is (`defineLane`); a handler says how a process runs it (`defineHandler`); a
  schedule says when one is added (`defineSchedule`), next to its lane. They are frozen values, with no instance.
- **Two scopes.** `sqlane` (`createSqlane`) acts on the database, for every process; the runner (`createRunner`) acts on
  this process: its mounts, its local pauses, `start`, `drain`, `close`. A producer creates no runner, so a web process
  cannot start a worker by mistake. A runner takes only a sqlane of its own copy of the package. The pauses say their
  scope in their names: `runner.pauseLocally` (memory, this process, sync) and `sqlane.lanes.pauseGlobally` (a row,
  every process, async).
- **Mounts at runtime.** A runner mounts and unmounts handlers and schedules at any time, so a process can change
  what it runs (a feature flag, a tenant, a test) without a restart. A claim and a fire keep the parts they began with;
  a job that runs keeps its handler, and counts toward the lane, by name, after an unmount.
- **Payload types, no validation.** A definition can declare its payload type, so the compiler checks `enqueue`, the
  handler, `globalConcurrencyLimits` and `globalRateLimits`. sqlane does not validate payloads at runtime, because the app knows its own rules. A
  payload is plain JSON without revivers. sqlane refuses a NUL character on both databases, because PostgreSQL `jsonb`
  refuses it.
- **No enqueue by name.** `enqueue` takes a definition only. An enqueue by name took the options of whatever
  definition the process knew, else the defaults: a producer without the definition silently enqueued jobs with other
  options (attempts, limits, retention) than the lane's. A producer imports the module of the lanes, which holds no
  handler code, so the definition costs it nothing. The reads and the admin methods (`jobs.list`, `retry`, `rerun`,
  `cancel`, `remove`, `runner.pauseLocally`, `getLaneStatus`) keep a name: they change no option of a job.
- **One adapter, raw connections.** The adapter gives the dialect and the queue's pool. `enqueue` takes the driver's
  own connection, so the job joins the app's transaction. A connection must be in a transaction, because MySQL cannot
  detect one safely.
- **Adapters are subpaths of the core**, not packages. None needs a dependency of its own, because each one uses the
  ORM instance that it gets. The core does not list the ORMs as peer dependencies. npm checks the range of an optional
  peer that the app has, so a new major version of any ORM would break the install of the core for all its users.
  Instead, an adapter checks the ORM it gets and throws a `ConfigError` with the supported versions. CI tests each
  supported major version. An ORM adapter runs sqlane's SQL on the driver connection under the ORM, or through its
  raw-SQL API, so there is one SQL per dialect. [Adapters](adapters.md) describes each one.
- **What a job is in its definition; how a process runs it in its handler.** The options stored on the row
  (`maxAttempts`, `maxStalls`, `retention`, the global limits) are fixed at enqueue, from the producer's definition.
  `timeout`, `backoff` and `failureLane` take effect in the process that runs or fails the job, from the definition
  mounted there. The local limits and the weight are per process: they are options of the handler, so each worker
  sets its own caps, and the producers never see them.
- **Limits are objects.** `defineConcurrencyLimit()` and `defineRateLimit()` return a frozen object, which a
  definition lists or keys. A typo in a string cannot create a new limit, and the max is declared once, so two lanes
  cannot disagree on it.
- **Maxes frozen with the keys.** A worker cannot see the limit behind the key of a row: the definition's function
  runs at enqueue. So the row stores each key with its max, and each rate limit key with its settings, as it stores
  `maxAttempts`. A deploy that changes a max applies to the new jobs.
- **A 429 is not a failure.** A handler that the other side refuses throws a `RateLimitedError`: the key pauses for
  every job, and the job waits without using an attempt. A retry would use attempts for an error that is not the
  job's, and the other jobs of the key would each get their own 429.
- **Handlers own their transactions.** sqlane does not wrap a handler in a transaction or any other app wrapper. It
  stores no result, except as the payload of a reply job.
- **A reply is a job.** A job with `replyTo` reports its end as a job on the client's reply lane, in the transaction
  that ends it. The client gets its result with the delivery, retries and transactions of any job, and needs no
  listener, no polling and no result table. The client decides where its replies go; the service declares only its
  result type (`defineLane<P, R>`), so a client's types check the reply against it.
- **Forwarding instead of workflows.** A pipeline step moves its reply address to the next step (`forwardReply`), in
  one transaction with the next job. The client sees one reply per request, from the last step, without knowing the
  steps. sqlane has no parent/child state or DAG to keep.
- **AbortSignal** for timeouts and close, instead of a hidden race. The lease is renewed while the handler runs, so a
  long job needs no timeout. A job with global limits needs one (see [Global limits](#global-limits)).
- **No implicit work.** `createSqlane` connects, migrates and starts nothing.

Four rules fix the shape of every call and name, so that a reader can predict them:

- **One object per call.** A function takes no argument, or one object of named parameters, chosen by key
  names and never by the runtime type of an argument. The subject, `connection` and the options sit side by side;
  a field holds an object only when that object is a value of its own, such as a filter, a schedule reference or a
  timing. An unknown key and a second argument throw. A closed list of exceptions keeps a positional shape: an
  adapter factory wraps a foreign object (`pgAdapter(pool, options)`); the error classes copy `Error(message,
  options)`; a callback gets one context object; and a few calls take their one, required subject bare
  (`runner.mount(parts)`, `limit.key(value)`, `setProgress(value)`). `connection` is required in every write from
  outside a handler, so each write names its transaction. `payload` is required wherever a job gets one, `{}` for
  none, so a forgotten payload is an error, not an empty object.
- **Type names from the call.** The name of the function decides a type's suffix, never its fields:
  `…Options` is the argument of a setup call (`define*`, `createSqlane`, `createRunner`, an adapter factory),
  `…Params` the argument of any other call, `…Settings` a fragment shared by several of them, `…Result` a return
  value, and `…Page` a result with a `nextCursor`. A name does not change when a field becomes required.
- **Verbs and references.** `get…` returns the state of one identified thing; a report over many rows is a
  noun (`stats`, `keyStats`, `fairGroupStats`); a collection is `list`. A thing names itself `name`; a row that refers
  to it says `lane`, `limit` or `fairGroup`. A limit key in an output is `{ limit, key }` for both kinds of limit.
  `limit` always names a limit: a page size is `pageSize`, a top-N count `top`.
- **Errors by what to fix.** The class says where the fix lives. `InvalidStateError`: the order of calls
  (a drain after `start()`, a call after `close()`). `SchemaNotReadyError`: the deployment (run `schema.migrate()`, or
  deploy the newer version). `InvalidParamsError`, or a more specific class: the arguments of the call.
  `ConfigError`: the code or configuration of a setup call, or the database server. Every class has a literal
  `code`.

## Data

Each table prefix (default `sqlane_`) has thirteen tables: the twelve tables below and `sqlane_migrations`. The names of
the tables and columns use snake_case. All times come from the database clock (`UTC_TIMESTAMP(3)` on MySQL,
`clock_timestamp()` on PostgreSQL), so clock skew between processes does not matter. Schedules compute their times in
the process, but they decide each time with the database clock ([Schedules](#schedules)).

In the tables below, `ts(3)` means `DATETIME(3)` with UTC values on MySQL, and `timestamptz(3)` on PostgreSQL. The
MySQL type does not depend on the session time zone, and it has no 2038 limit. sqlane sends a `runAt: Date` as a UTC
string on MySQL and as a `timestamptz` on PostgreSQL, never in the session time zone. It reads times back as epoch
milliseconds that SQL computes, and it computes every due time and wait time (`run_at - now`) in SQL. So sqlane does
not depend on the `timezone` or `dateStrings` settings of the pool.

### `sqlane_jobs`

| Column                                                                | Type              | Notes                                                                                                                                                                                                                                 |
| --------------------------------------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                                                                  | varchar(255), PK  | `<lane>:<dedupeKey>`, or a new ULID without `dedupeKey`. `<lane>:schedule:<key>:<ISO>` for the job of a scheduled time; `<lane>:schedule:<key>:run_now:<ULID>` for a `runNow`.                                                        |
| `lane`                                                                | varchar(128)      |                                                                                                                                                                                                                                       |
| `status`                                                              | varchar(16)       | `pending`, `blocked`, `running`, `completed`, `failed`.                                                                                                                                                                               |
| `run_at`                                                              | ts(3)             | Due time.                                                                                                                                                                                                                             |
| `attempts`, `max_attempts`                                            | int               |                                                                                                                                                                                                                                       |
| `stalls`, `max_stalls`                                                | int               |                                                                                                                                                                                                                                       |
| `limit_keys`, `limit_maxes`                                           | json / array null | The keys of the global limits and their maxes, frozen at enqueue, sorted by key. Written with the job row.                                                                                                                            |
| `rate_limits`                                                         | json null         | The rate limit keys with their settings, `[{ key, max, per_us, burst, cost }]`, frozen at enqueue, sorted by key.                                                                                                                     |
| `blocked_on`                                                          | varchar(255) null | The full key, or the rate limit key, of a `blocked` job. In a lane with fair groups and global limits, the key at which the job waits, also while it has room: see [Fair groups with global limits](#fair-groups-with-global-limits). |
| `fair_group`                                                          | varchar(255) null | The fair group, from the lane's `fairGroup` at enqueue. Since `0011_fair_groups`; written only when a job has one.                                                                                                                    |
| `reply_lane`                                                          | varchar(128) null | The lane of the reply address that the job holds now. Since `0012_replies`; see [Replies](#replies).                                                                                                                                  |
| `enqueue_token`                                                       | varchar(26)       | Per enqueue call: tells created rows from duplicates.                                                                                                                                                                                 |
| `lock_token`                                                          | varchar(26) null  | Set by the claim. Every final write checks it.                                                                                                                                                                                        |
| `locked_by`                                                           | varchar(255) null | `<host>:<pid>:<ULID>`.                                                                                                                                                                                                                |
| `locked_until`                                                        | ts(3) null        | The lease.                                                                                                                                                                                                                            |
| `timed_out_at`                                                        | ts(3) null        | Set on a timeout, cleared by the claim and by every transition out of `running`. For `stuck`.                                                                                                                                         |
| `last_error`                                                          | json null         |                                                                                                                                                                                                                                       |
| `completed_retention_ms`, `failed_retention_ms`                       | bigint            | Frozen at enqueue.                                                                                                                                                                                                                    |
| `failure_lane`                                                        | varchar(128) null | Not written: the definition of the process that fails the job decides its failure lane.                                                                                                                                               |
| `created_at`, `started_at`, `finished_at`, `expires_at`, `updated_at` | ts(3)             |                                                                                                                                                                                                                                       |

`attempts` counts the finished attempts: a completion, a retry and a failure each add one. A stall, a release, a
wait on a rate limit and the fail of a job past its `maxStalls` at its claim add none; the stalls have their own
count.

`id`, `lane` and the keys are case-sensitive: `ascii_bin` on MySQL, `COLLATE "C"` on PostgreSQL.

Indexes:

- MySQL: `(status, lane, run_at)`, `(status, blocked_on, run_at, id)`, `(expires_at)`, `(lane, created_at, id)`,
  `(status, lane, fair_group, run_at, id)`; since `0015_limit_turns`, `(blocked_on, lane, fair_group, run_at, id)`.
- PostgreSQL: partial `(lane, run_at, id) WHERE status = 'pending'`, partial `(locked_until) WHERE status =
  'running'`, partial `(blocked_on, run_at, id) WHERE status = 'blocked'`, `(expires_at)`, `(lane, created_at, id)`,
  partial `(lane, fair_group, run_at, id) WHERE status = 'pending'`; since `0015_limit_turns`, two partial ones of the
  pending and the blocked jobs by key, lane and group.

The index of the fair groups (`0011_fair_groups`) serves the claim of a lane with fair groups: the steps from one
group to the next with pending jobs, and the oldest due jobs of a group. It covers the pending rows of every lane (MySQL
and MariaDB have no partial index: their status changes too), so it costs every enqueue a few blocks: the statement
snapshot records it.

`(lane, created_at, id)` serves `sqlane.jobs.list()`: the jobs of a lane, newest first, of any status. Its columns
never change after the insert, so the index costs one entry per insert, and an update never moves it.

### `sqlane_payloads`

`id` (PK), `payload` (json). Apart from the hot table: the claim and the probe do not read it. It lives as long as its
job, in every status: cleanup ([Cleanup](#cleanup)) and `jobs.remove` delete the job and its payload together. A
completion leaves it, so `jobs.get` and `jobs.list` with `includePayload` show the payload of a completed job until it
is deleted. The cost is the payload rows of the completed jobs within their retention; in return, the completion on
MySQL and MariaDB runs one statement fewer.

The keys are columns of the job row: they commit with the job, in its statement, and a duplicate cannot add keys to
an existing job.

### `sqlane_concurrency_slots`

`limit_key`, `slot` (PK in this order), `job_id`, `lock_token`, `held_until` (null: held by a running job),
`created_at`; an index on `job_id`. One row per slot that a job holds, or that lingers after a release on close or a
stall. The primary key keeps two jobs out of one slot; there is no counter row, so the claims of a busy key do not
queue on one row. The held slots of a key are one range of the primary key.

### `sqlane_rate_limits`

`limit_key` (PK), `tat` (`ts(6)`: `DATETIME(6)`, `timestamptz(6)`); an index on `tat`. One row per rate limit key: its
theoretical arrival time, in microseconds of the database clock (`UTC_TIMESTAMP(6)`, `clock_timestamp()`). A claim
inserts a missing row at the current time. A row whose `tat` has passed is the same as no row, so the sweep of the stall
recovery deletes them in batches, with SKIP LOCKED: the keys of a limit per client do not pile up.

### `sqlane_paused_lanes`

`lane` (PK; the type and the collation of `sqlane_jobs.lane`), `paused_at` (`ts(3)`). One row per globally paused lane
([Global pauses](#global-pauses)); no row: not paused. The claims read it by its primary key.

### `sqlane_replies`

One row per job that ever held a reply address (`0012_replies`), also after it forwarded it. Apart from the hot table,
as the payloads: a job without an address pays one NULL column, `jobs.reply_lane`.

| Column                                          | Type              | Notes                                                                                       |
| ----------------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------- |
| `id`                                            | varchar(255), PK  | The job id.                                                                                 |
| `reply_lane`                                    | varchar(128)      | The reply lane. Never changes; `JobRecord.replyTo.lane` and the `replyLane` filter read it. |
| `correlation`                                   | json              | JSON `null` when not given; at most 4 KiB, checked in JS.                                   |
| `request_job_id`, `request_lane`                | varchar           | The job that the client enqueued; a forward copies them.                                    |
| `reply_count`                                   | int               | The replies added so far: the next `replyNumber` is `reply_count + 1`. A forward copies it. |
| `max_attempts`, `max_stalls`                    | int               | Of the reply job, resolved at the request's enqueue from the reply lane and the `defaults`. |
| `completed_retention_ms`, `failed_retention_ms` | bigint            | The same.                                                                                   |
| `forwarded_to_job_id`                           | varchar(255) null | The next step that took the address over.                                                   |
| `last_reply_job_id`                             | varchar(255) null | The last reply job added.                                                                   |
| `created_at`                                    | ts(3)             | Equal to the job's `created_at`, copied, never taken again: the order of `jobs.list`.       |

The index `(reply_lane, created_at, id)` serves `jobs.list({ filter: { replyLane } })` without a lane. It lives on
this table, not on the jobs: MySQL and MariaDB have no partial index, so on the jobs it would cost every job an entry.

Every join of an address to its job is on `id` and `created_at`. An orphan row, left by a job deleted by hand, never
matches a later job with the same id, and every insert is an upsert, so an orphan never blocks one.

### `sqlane_progress`

`id` (PK, the job id), `lock_token`, `value` (json), `updated_at` (`ts(3)`); no secondary index (`0013_progress`). One
row per job whose run wrote progress. A read shows it only while the job is `running` with the same `lock_token`
([Progress](#progress)).

### `sqlane_schedules`

| Column                                                      | Type               | Notes                                                                                  |
| ----------------------------------------------------------- | ------------------ | -------------------------------------------------------------------------------------- |
| `id`                                                        | varchar(255), PK   | `<lane>:<key>`. ASCII and case-sensitive.                                              |
| `lane`, `key`                                               | varchar(128), (64) | Unique together (`schedules_lane_key`).                                                |
| `defined_in`                                                | varchar(8)         | `'code'` or `'database'`: a code-defined mount never fires a `'database'` row.         |
| `timing_cron`, `timing_time_zone`                           | varchar null       | A cron timing, normalized.                                                             |
| `timing_every_ms`, `every_from`                             | bigint, ts(3) null | An interval: times `every_from + n × every`. Code-defined: `every_from` is 1970.       |
| `payload`                                                   | json null          | The definition copy; null until a runner writes it.                                    |
| `catch_up`, `overlap`, `jitter_ms`                          |                    | The settings of the copy. `jitter_offset_ms`: the fixed offset of the key.             |
| `definition_hash`                                           | varchar(64) null   | SHA-256 of the copy: a runner writes the copy only when its hash differs.              |
| `last_slot_at`                                              | ts(3) null         | The latest handled time. It only moves forward; times at or before it never get a job. |
| `next_scheduled_at`, `fire_at`                              | ts(3) null         | The next time and its due time (plus the offset). Null while paused.                   |
| `last_job_id`, `last_job_scheduled_at`, `last_job_late`     | null               | The job of the latest handled time that added one.                                     |
| `created_at`, `updated_at`                                  | ts(3)              | Times at or before `created_at` never get a job.                                       |
| `paused_at`                                                 | ts(3) null         | The time of the oldest pause reason; null: not paused. No process fires a paused row.  |
| `pauses`                                                    | json null          | The reasons, `[{ reason, pausedAt }]`, oldest first. Null: none.                       |
| `resumed_at`                                                | ts(3) null         | The last resume: a floor, as `last_slot_at`; the times of the pause never fire.        |
| `labels`                                                    | json null          | The labels; the source of `schedule_labels`.                                           |
| `last_job_status`, `last_job_finished_at`, `last_job_error` | null               | The end of the last job, kept after its cleanup; null until it ends.                   |
| `failed_jobs_in_a_row`, `last_end_at`                       | int, ts(3) null    | The streak of failures, and the latest end that counted for it.                        |
| `firing_problem_*`                                          | null               | `reason` (`'job_not_added'`), `since`, `scheduled_at`, `tries`, `error`.               |
| `write_token`                                               | varchar(26) null   | MySQL and MariaDB: marks the rows that a `sqlane.schedules` write inserted.            |

Each fire of a code-defined schedule reads and writes by primary key; the reads (`schedules.get`, `list`) seek
`(lane, key)`, or the index of a filter or an order: `(failed_jobs_in_a_row)` and `(firing_problem_reason)` (partial
on PostgreSQL: their columns rarely change), `(next_scheduled_at, lane, key)` (also `minOverdue`) and `(lane,
next_scheduled_at, key)` (the order of one lane) ([Schedule health](#schedule-health)). A fire moves
`next_scheduled_at` and `fire_at`: on MySQL and MariaDB it writes the entries of `schedules_firing` and of the two
orders; on PostgreSQL (not a HOT update) of every index.
The database-defined ones are found by `(defined_in, lane, fire_at)` (`schedules_firing`): a runner
reads the soonest `fire_at` of the lanes that have them once per poll, one index descent per such lane, by a skip
over the index; a lane without them costs nothing ([Schedules](#schedules)). sqlane
deletes a row only at `schedules.remove()`: services that share the table each know only their own schedules.

### `sqlane_schedule_labels`

`(lane, schedule_key, name)`, PK; `value` varchar(128), binary (`"C"`, `utf8mb4_0900_bin`, `utf8mb4_nopad_bin`);
index `schedule_labels_value (name, value, lane, schedule_key)`. One row per label of a schedule: the index of
`list({ filter: { labels } })` and `matching: { labels }`, ordered by `(lane, key)` for keyset pages. Written with the
row in the same transaction (a write whose labels change, a runner whose copy's labels change, `remove`,
`moveToLane`); the row's `labels` is the truth, so a runner rebuilds a code-defined schedule's rows from it.

### `sqlane_schedule_unfinished_jobs`

`(lane, schedule_key, job_id)`, PK. One row per pending, blocked or running job of a schedule: inserted with the job
(the fire, `jobs.retry`, `jobs.rerun`), deleted in the transaction of its final write (complete, fail for good, cancel,
remove). `overlap: 'prevent'` reads it, joined to the jobs. A job whose id has not the schedule form pays no statement.

### `sqlane_schedule_job_ends`

`id` (PK, identity), `lane`, `schedule_key`, `job_id`, `scheduled_at`, `outcome` (`completed`, `failed`,
`cancelled`, `removed`), `ended_at`, `error`; index `(lane, schedule_key, ended_at)`. The ends of jobs of scheduled
times whose schedule's row another transaction held, and of jobs that `jobs.cancel` and `jobs.remove` ended: folded
into the row by a sweep ([Schedule health](#schedule-health)). Usually empty.

### `sqlane_schedule_coverage`

`(lane, scope)`, PK; `covered_since`, `last_fired_at` (ts(3)). The scope of a code-defined schedule is its key. While
a runner mounts a scope, it stamps `last_fired_at`; a stamp more than 60 s after the previous one starts a new
`covered_since`. A time due more than 60 s before `covered_since` passed with no runner ([Schedules](#schedules)).

### Migrations

sqlane ships its schema as versioned migrations for each dialect. `sqlane.schema` applies them, reverts them, drops
their tables and checks them ([API](api.md#sqlaneschemamigrate)). `sqlane_migrations` records the id of each applied
migration, with `applied_at`.

**Tags.** Each migration is tagged in code with the lowest version of sqlane that ships it, per dialect. The ids differ
between dialects, so the tags do too. Order is id order, and the tags never decrease with the ids (a unit test checks
it).

| Migration                 | PostgreSQL | MySQL  | MariaDB |
| ------------------------- | ---------- | ------ | ------- |
| `0001_initial`            | 0.1.0      | 0.1.0  | 2.0.0   |
| `0002_pending_order`      | 3.0.0      | -      | -       |
| `0002_job_keys`           | -          | 3.0.0  | 3.0.0   |
| `0003_job_keys`           | 3.0.0      | -      | -       |
| `0004_schedules`          | 4.0.0      | 4.0.0  | 4.0.0   |
| `0005_concurrency_limits` | 6.0.0      | 6.0.0  | 6.0.0   |
| `0006_concurrency_slots`  | 6.0.0      | 6.0.0  | 6.0.0   |
| `0007_rate_limits`        | 6.0.0      | 6.0.0  | 6.0.0   |
| `0008_job_list`           | 7.1.0      | 7.1.0  | 7.1.0   |
| `0009_lanes`              | 9.0.0      | 9.0.0  | 9.0.0   |
| `0010_pause`              | 10.0.0     | 10.0.0 | 10.0.0  |
| `0011_fair_groups`        | 10.1.0     | 10.1.0 | 10.1.0  |
| `0012_replies`            | 11.0.0     | 11.0.0 | 11.0.0  |
| `0013_progress`           | 11.0.0     | 11.0.0 | 11.0.0  |
| `0014_schedules_as_data`  | 11.0.0     | 11.0.0 | 11.0.0  |

A migration merged before its release is tagged with the version that its changeset gives: the next minor, or the next
major. If the release turns out higher, because a major is cut after it, the tag stays lower than the real release.
This is harmless: every pin at or above the real version includes it, and it counts as part of that major's base.

**What each method does.**

- `schema.migrate({ targetVersion })` applies the known migrations tagged at or below `targetVersion` that are not
  recorded, in id order. By default it applies every known migration.
- `schema.rollback({ targetVersion })` reverts the recorded migrations tagged above `targetVersion`, newest first: the
  down statements of each, then the delete of its record. It rejects (`SchemaNotReadyError`, `unknown_migrations`)
  when a recorded migration is unknown to this version, because its down is not in this code. Every migration tagged
  after 6.0.0 has a down: today `0008_job_list`, `0009_lanes` and `0010_pause`, then every new one. A down that drops
  a column or a table loses its data; its comment and the changelog say so.
- `targetVersion` goes from `6.0.0` up to the higher of the installed version and the highest tag. `0005` and `0006`
  turned the mutex keys of 5.x into concurrency slots, which have no faithful reverse, so `6.0.0` is the floor.
- `schema.drop()` drops every table that sqlane created under the prefix in any version, `IF EXISTS`: the current
  tables, the legacy `sqlane_mutexes` and `sqlane_job_keys`, then `sqlane_migrations` last, in one `DROP TABLE` (atomic
  on MySQL 8.4). It drops only if `sqlane_jobs` has `enqueue_token` and `lock_token` (every version since
  `0001_initial`), or `sqlane_migrations` records `0001_initial`. Else it rejects (`ConfigError`: the tables are not
  sqlane's) and drops nothing. A recorded migration unknown to this version: `SchemaNotReadyError`
  (`unknown_migrations`), nothing dropped.
- `schema.rollback()` and `schema.drop()` reject (`InvalidStateError`) while their instance is started or draining.
  Other processes on the prefix are the app's concern.
- **The class of an error says where its fix lives** (docs/api.md › Errors): `SchemaNotReadyError` for sqlane's own
  tables or migrations (`missing_migrations`: migrate; `unknown_migrations`: a newer version migrated), with the
  driver's error as `cause`; `InvalidStateError` for the order of the calls; `ConfigError` for code or config. Every
  call of the API that reads or writes the tables turns a missing table, column or index of the driver
  (`transient_error.js`) into `SchemaNotReadyError` (`schema_error.js`); the runner's background loops report the
  driver's error as it is, after `start()` checked the migrations. A table that a newer major dropped is
  `missing_migrations` too: the driver's code cannot tell "behind" from "ahead".

**Locks.** All three methods hold the migration lock of the prefix, and wait for it up to `lockTimeout` (default
`'10m'`). They run on one connection of the queue's pool.

- On PostgreSQL, the whole run is one transaction under `pg_advisory_xact_lock`, because PostgreSQL can run DDL in a
  transaction. It sets `statement_timeout = 0` for its transaction, so a long migration of a big table is not
  cancelled.
- On MySQL and MariaDB, the lock is `GET_LOCK`, and each DDL statement commits on its own.
- Some ORMs, such as Prisma, have no connection outside a transaction. With them, the run is a transaction of the ORM
  (the adapter sets `transactionalConnection`), and sqlane does not begin or commit a transaction of its own. sqlane
  calls `pg_advisory_xact_lock` in a `FROM` clause, because the function returns `void`, and Prisma cannot read this
  type.
- For `schema.rollback()` and `schema.drop()`, `lockTimeout` also bounds each statement's wait for the lock of its
  table: PostgreSQL `lock_timeout`, MySQL and MariaDB `lock_wait_timeout`, restored after use. A timeout rejects with a
  `MigrationLockTimeoutError`. While a DDL waits for its table lock, the queue's own queries on that table wait behind
  it, as with `schema.migrate()`. So pass a short `lockTimeout`, such as `'10s'`, while processes run.
  `schema.migrate()` sets no lock timeout after its own lock.

**A cut run.** On PostgreSQL, a cut run leaves nothing: its transaction rolls back. On MySQL and MariaDB, each DDL
commits, so a run can stop between two statements.

- Each down statement is safe to run again: `IF EXISTS`, or a check of the catalog where the dialect has none (MySQL
  has no `DROP INDEX IF EXISTS`, and neither MySQL nor MariaDB has `RENAME COLUMN IF EXISTS`). So a cut rollback is
  finished by running it again. Every up migration after `0008_job_list` follows the same rule.
- The older up migrations keep their own rules: not every one of their statements can run again. On MariaDB, they use
  `IF NOT EXISTS`, all but `0005_concurrency_limits`: one `ALTER TABLE` without guards. On MySQL,
  `0005_concurrency_limits` and `0008_job_list` are each one `ALTER TABLE`, and `0007_rate_limits` ends with an
  `ADD COLUMN`. Each `ALTER TABLE` is atomic, but a crash after it and before the record makes the next
  `schema.migrate()` fail: record the id by hand (see `0008_job_list` below).

**The migration ids** are matched, never counted. MySQL and MariaDB have no `0003`. The migrations of 6.0 drop the
tables of 5.x, `sqlane_job_keys` and `sqlane_mutexes`. The schedules migration has the same id on every dialect. It is
needed only with schedules: `start()` throws a `SchemaNotReadyError` that asks for `schema.migrate()` when a process
has schedules and the table is missing.

**The reads.** `schema.getMigrationStatus()` tells what `schema.migrate()` would do, by the records.
`schema.findSchemaProblems()` tells whether the queries of this version find what they need, by the catalog. They can
disagree: records written by hand, an index built beforehand, or a cut run.

- Both only read, run outside any transaction, and never throw on a mismatch. sqlane never calls them by itself.
- They look in the current schema only: MySQL and MariaDB `TABLE_SCHEMA = DATABASE()`, PostgreSQL the `search_path`
  (`to_regclass`). A missing `sqlane_migrations` is read from the catalog, never by a failing `SELECT`, which would
  abort a PostgreSQL transaction.
- `findSchemaProblems()` compares with the definitions in `src/schema/expected.js`, written by hand from the
  migrations, per dialect. A test on every supported server checks them: no problem after a fresh `schema.migrate()`,
  after an upgrade from 8.0.0, and after the 5.x path.
- A migration is required when it is tagged at or below the base of the installed major, `X.0.0`. Within a major,
  the later migrations serve features that only fail on their own SQL without them (see [Versions](#versions)).

**The prefix.** A prefix must not share a table name with the app. A collision on any one table already breaks sqlane,
and `schema.drop()` drops it too. A `schema.migrate()` cut before its first table leaves only an empty
`sqlane_migrations`, which `schema.drop()` refuses: run `schema.migrate()` again.

`0008_job_list` builds the index `(job_name, created_at, id)` on the jobs: `(lane, created_at, id)` once `0009_lanes`
renames the column. `sqlane.jobs` requires it: on MySQL and
MariaDB, `jobs.list()` names it in an index hint and rejects without it.

- The build waits for the open transactions that wrote the jobs, and the writes that come after it wait for the build.
  On PostgreSQL, the migration sets no lock timeout after its lock, and `CREATE INDEX` blocks the writes of the table
  while it builds, because a migration is one transaction and `CREATE INDEX CONCURRENTLY` cannot run in one. MySQL and
  MariaDB build it online, but `ALTER TABLE` waits for the metadata lock, up to `lock_wait_timeout`.
- On a large PostgreSQL table, build the index before the migration, with the name and the columns of the migration,
  on a database before `0009_lanes`:
  `CREATE INDEX CONCURRENTLY <prefix>jobs_list ON <prefix>jobs (job_name, created_at, id)`, where `<prefix>` is the
  `tablePrefix` (`sqlane_` by default). The `IF NOT EXISTS` of the migration then skips it. A failed or cancelled
  concurrent build leaves an invalid index of that name, which `IF NOT EXISTS` would also skip: check
  `SELECT indisvalid FROM pg_index WHERE indexrelid = '<prefix>jobs_list'::regclass`, and drop and rebuild an invalid
  one.
- On MySQL, the `ALTER TABLE` commits before the id of the migration is recorded. A crash between the two makes the
  next `schema.migrate()` fail with `ER_DUP_KEYNAME` (1061), as with `0007_rate_limits`: record the id by hand
  (`INSERT INTO <prefix>migrations (id, applied_at) VALUES ('0008_job_list', UTC_TIMESTAMP(3))`). MariaDB has
  `ADD KEY IF NOT EXISTS`, so it runs again.

`0009_lanes` renames the columns of the lane: `job_name` to `lane` in `<prefix>jobs` and `<prefix>schedules`, and
`failure_job` to `failure_lane`; on MySQL and MariaDB, the index `<prefix>jobs_status_name_run_at` to
`<prefix>jobs_status_lane_run_at` too, which the hints of the queries name. The other indexes keep their names, and
their columns follow the rename. A rename changes only the metadata: no row is copied.

- PostgreSQL runs the renames in the transaction of the migration. MySQL and MariaDB run one `ALTER TABLE` for the jobs
  and one for the schedules, without an `ALGORITHM` clause, so the server picks; each runs only while the catalog has
  its old column, so a cut run runs again. The down renames back, with the same checks.
- On MySQL and MariaDB, `0009_lanes` also renames the index `<prefix>jobs_status_name_run_at`: if it was dropped or
  renamed by hand, restore it before `schema.migrate()` (`findSchemaProblems()` shows it).
- Each rename takes the lock of its table, as any DDL: it waits for the open transactions on the table, and the
  queries that come after it wait for it. Run `schema.migrate()` with no open transaction on the jobs table: the 8.x
  processes stopped.

`0010_pause` creates `<prefix>paused_lanes` and adds `<prefix>schedules.paused_at` (nullable, no default: metadata
only, no row is written). PostgreSQL runs both in the transaction of the migration. MySQL adds the column in a step of
its own that runs only while the catalog lacks the column (it has no `ADD COLUMN IF NOT EXISTS`), so a cut run runs
again; MariaDB has `IF NOT EXISTS`. The down drops both, with the pauses in them: the paused lanes and schedules run
again. `runner.start()` and `runner.drain()` read the records of the migrations once per runner and reject without
`0010_pause`: every claim and fire reads its table or its column. The check is not in the server check that
`schema.migrate()` shares, which must work on a schema without it. A read of the pauses on a schema without it (a
missing table or column: `42P01`, `42703`, `1146`, `1054`) is a `SchemaNotReadyError` that asks for
`schema.migrate()`.

`0011_fair_groups` adds `<prefix>jobs.fair_group` (nullable, no default: metadata only) and the index of the fair
groups. PostgreSQL runs both in the transaction of the migration: the build of the index holds the lock of the table,
so on a large table build it `CONCURRENTLY` beforehand, under its name. MySQL runs two steps, each only while the
catalog lacks its part (a new kind of step, `unlessIndexExists`): the column first (a nullable column at the end:
INSTANT), then the index (in place: the table stays writable); one `ALTER` with both would rebuild the table. MariaDB
has `IF NOT EXISTS`. The down drops the index, then the column, and the groups with it. It is optional in 10.x. From
11.0 it is required: the status reads (`getMigrationStatus`, `findSchemaProblems`) require it, and the runner does
too, through `0012_replies`, which comes after it: its claims, failure jobs and jobs of schedules always read and
write the groups. An enqueue with a group on a schema without it, and `lanes.fairGroupStats()`, are a
`SchemaNotReadyError` that names it (a missing column: `42703`, `1054`); an enqueue without a group writes no
`fair_group` column, with the statement without groups.

`0012_replies` adds `<prefix>jobs.reply_lane` (nullable, no default: metadata only) and creates `<prefix>replies` with
its index. PostgreSQL runs all three in the transaction of the migration. MySQL creates the table, then adds the
column in a step of its own that runs only while the catalog lacks it (a nullable column at the end: INSTANT);
MariaDB has `IF NOT EXISTS`. `0013_progress` creates `<prefix>progress`. Both are required in 11.0: every process that
ends, cancels or removes a job writes its reply, and every claim reads `reply_lane`. `runner.start()` and
`runner.drain()` reject without them, with the check of `0010_pause`; an enqueue and `sqlane.jobs` do not check: the
missing table or column fails their statement, a `SchemaNotReadyError`. The downs drop the tables and the column, and
the addresses and progress with them: a job then never replies, and its progress is gone.

`0014_schedules_as_data` adds the definition columns of `<prefix>schedules` and `(lane, key)` unique, makes
`last_slot_at` nullable, drops `spec`, adds the index `schedules_firing` `(defined_in, lane, fire_at)` and, on MySQL
and MariaDB, the column `write_token`, the columns `labels`, `pauses` and `resumed_at`, the columns of health
(`last_job_status`, `last_job_finished_at`, `last_job_error`, `failed_jobs_in_a_row`, `last_end_at`,
`firing_problem_*`) and their four indexes (`schedules_failed`, `schedules_problem`, `schedules_next`,
`schedules_lane_next`), and creates `<prefix>schedule_unfinished_jobs`, `<prefix>schedule_coverage`,
`<prefix>schedule_labels` and `<prefix>schedule_job_ends`. A row paused in 10.x
gets one reason, `'paused_globally'` at its `paused_at`, and no next time.
It converts the rows of 10.x in place: `key` from the id (a row without `:`, of 9.x, is deleted), the timing from
`spec` (`unknown` gives a null timing), and a row of each unfinished job whose id has the schedule form. Each step runs
again without change (`WHERE key IS NULL`, `ON CONFLICT DO NOTHING` / `INSERT IGNORE`, guards on the catalog on MySQL).
Required in 11.0. The down first deletes the database-defined rows (10.x has none, and a migration back would read
them as code-defined), then drops the tables and the columns, and writes `spec` back from the timing.

`0015_limit_turns` (12.5.0) creates `<prefix>limit_turns` and `<prefix>limit_lanes`, and the indexes of the waiting jobs
by key, lane and group: `jobs_places` and `jobs_lines` on PostgreSQL, `jobs_places` on MySQL and MariaDB. It is optional:
only a lane with fair groups and global limits needs it. Its enqueue, `runner.start()` and `drain()` reject without it,
and a later mount reports it, by name. PostgreSQL builds both indexes in the transaction of the migration, with the lock
of the table: on a large one, build them `CONCURRENTLY` beforehand, as
[the upgrade guide](migrations/12.md#big-postgresql-tables) shows. MySQL and MariaDB build theirs in place. The down
drops all of it. The jobs stay, and run by the claims of a lane with one of the two options.

### Versions

sqlane follows semantic versioning, and its schema follows these rules.

- Within a major, migrations only add. The code of a minor runs on the schema of its major's base, `X.0.0`. Only the
  feature that a later migration serves needs it, and that feature fails on its own SQL without it.
- To upgrade within a major, run `schema.migrate()` before or after the deploy.
- To upgrade to a new major, stop the processes of the old major, run `schema.migrate()`, then deploy.
- Run `schema.rollback()` only when no process of a newer version uses the prefix.
- One place runs `schema.migrate()` for a prefix. The processes on one prefix run the same major.

## Job states

The states and their changes are drawn in [Job states](learn/job_lifecycle.md#job-states). The notes below add what
happens inside.

`jobs.remove` deletes a job in any status but `running`.

A job that holds a reply address adds a reply job at each end: completed, failed (by any path), cancelled, or removed
while `pending` or `blocked`. A retry, a release, a stall and a rate limit are no end, and add none. See
[Replies](#replies).

A stall past `maxStalls` goes back to `pending` as any stall (running → pending), with its due time kept; its next
claim fails it at once, without a run (pending → running → failed, with its failure job; see
[Leases and stalls](#leases-and-stalls)).

A `RateLimitedError` on local rate limits only sends the job back to `pending`, like a release.

## How it works

### Enqueue

In the caller's transaction, with its connection (with a pool: in a transaction of sqlane):

1. Check the payload (JSON, at most `maxPayloadBytes`, default 256 KiB) and the options (`dedupeKey`, `delay` or `runAt`,
   `maxAttempts`, `maxStalls`, `retention`, `globalConcurrencyLimits`, `globalRateLimits`).
2. The global limits: the enqueue option if given, else the definition's function of the payload; as keys, sorted,
   with their maxes. The same for the rate limits, as rate limit keys with their settings and costs.
3. `INSERT` the jobs, with their keys, in the order of their ids. This order prevents deadlocks between concurrent
   enqueues. Then `INSERT` the payloads of the rows that have this call's `enqueue_token`. With a `dedupeKey`, an existing
   row means a duplicate. In this case, the enqueue returns `{ id, created: false }` and changes nothing, so it also
   skips the payload. Deduplication lasts while the row exists, in any state, so the retention is the deduplication
   window. After cleanup has deleted the row, the same `dedupeKey` adds a new job. On PostgreSQL, all of this is one
   statement (a CTE).
4. With `replyTo`: the address row, with the job's `created_at`, for the created jobs only. On PostgreSQL, one more CTE
   of the same statement; on MySQL and MariaDB, one more `INSERT` in the same transaction. A call without `replyTo`
   runs the statements without addresses, unchanged.
5. PostgreSQL with the NOTIFY hint: `pg_notify` in the same transaction, delivered on commit.

A `connection` is a pool, an ORM instance, or a client in a transaction (the contract of every call that takes one). With a pool, sqlane runs the statements in a transaction of its own, so the job and its payload and
address always commit together.

Frozen in the row at enqueue: `maxAttempts`, `maxStalls`, both retentions, the keys and their maxes, the rate limit keys
and their settings. Any process can then retry or stall the job without its definition. Read from the worker's
definition at run time: `backoff`, `timeout`, `fairShareWeight`, the local limits, of concurrency and of rate, and
`failureLane` (at the fail, [Failure jobs](#failure-jobs)). The column `failure_lane` stays, but sqlane does not write
it: the rows that have a value keep it, and nothing reads it.

`enqueueMany` inserts many jobs in one statement per table and returns `{ id, created }[]` in input order. `created`
comes from the call's `enqueue_token` (MySQL has no `RETURNING`): the payloads are inserted only for the rows with
this token, never for a duplicate committed by another transaction. A `dedupeKey`
repeated in one batch: the first is created, the rest are `created: false`. The jobs of one call may be of several
lanes (a `lane` on each job): each row carries its lane and the settings of its own definition, so the insert is the
same. On PostgreSQL the statement then sends one `NOTIFY` per lane that got a job (`SELECT DISTINCT lane FROM
inserted`); a call of one lane keeps its statement, with one `NOTIFY` of the lane. The process wakes, and hints, each
such lane once.

### Dispatcher: one loop per process

Each process runs one dispatcher loop. The loop finds the due jobs of the lanes that the process added, claims as
many as the free slots allow, and starts their handlers. The pseudo-code below shows its steps.

```text
loop while started
  lanes = handled lanes, not paused here, with a free slot (under each of its local limits and
    the runner's cap), and quota in each of their local rate limits
  if no lanes: wait for a wake, or the poll
  probe: the next run_at of each lane that has pending jobs and no global pause (one statement)
  if nothing due: wait until the next run_at (at most the poll interval) or a wake
  turn = the due lanes, the lowest running / weight first, at most 4 per free slot and 4 per
    free slot of each of their local limits; the others at the next turn
  lanes with global limits in the turn: their candidates (due jobs whose keys have room), and
    their due jobs with a full key, once per turn; a plan with fill() leaves them their share
    of the free slots, of the instance and of their local limits
  plain lanes with fair groups (a runner definition with fairGroup): the next groups with
    due jobs after the pointer of each (one statement, or two for several lanes; up to three
    and four on MySQL and MariaDB)
  plain lanes: lock the oldest due jobs of each, up to min(the rooms of its local limits, the
    free slots, twice its share of them), and take them by share (fill(): the lowest running
    / weight first, ties round-robin); a lane with fair groups locks the oldest due jobs of
    its groups instead, in the order of its groups
  lanes with global limits: claim their candidates whose keys have room, by share; block those
    with a full key
  claimed or blocked some: start the handlers, loop at once
    (a lane with limits stays in the turn while the claim left some of its candidates)
  none (other processes took them): back off 10–200 ms, with ±50 % jitter
  nothing due any more (all jobs blocked): wait for the end of a job of a key, the timer of a
    rate limit key, or the poll interval
  a deadlock, a serialization failure, ER_CHECKREAD: the turn again at once, after 5–30 ms, up
    to 3 times
  another error (a lock wait timeout too), or a 4th such error in a row: an `error` event, then
    wait min(poll interval, 1 s)
```

**Deadlocks of a turn are retried at once.** A deadlock, a serialization failure or a 1020 of a claim says nothing
about the next claim, so the turn runs again after a 5–30 ms jitter, logged at debug level, with no `error` event. A
lock wait timeout is not: the lock is likely still held, and 4 tries would wait 4 × `innodb_lock_wait_timeout` (200 s
by default) with no event; it is reported and backed off at once. After 3 such retries in a
row, the error is reported (`error` event, `logger.error`) and the loop backs off, as for any other error; a turn that
succeeds, or the back-off, resets the count. The retries are bounded, so a database that keeps failing costs 4 turns
per back-off, not a busy loop.

**The probe is the key to cheap idle lanes.** The probe is one statement, and it reads only the lanes that have
pending rows.

- On MySQL, the probe is
  `SELECT lane, MIN(run_at) FROM sqlane_jobs WHERE status = 'pending' GROUP BY status, lane`. With the index
  `(status, lane, run_at)`, MySQL uses a loose index scan, which makes one index lookup per pending lane. The
  `GROUP BY` names the whole index prefix, because `GROUP BY lane` alone gets a full index scan.
- PostgreSQL has no loose index scan. Instead, a recursive CTE skips from one pending lane to the next on the partial
  index. It makes two index lookups per pending lane.

**Free slots are shared by weight.** A free slot goes to the eligible due lane with the lowest
`running / fairShareWeight`, under its caps; ties go round-robin from a pointer that starts at a random lane in each
process, so a fleet does not send every process to the same lanes. The chooser, `fill()` in `fair_share.js`, is a heap
with exact integer comparisons (`a.running × b.weight` against `b.running × a.weight`). Each event changes one count by
one: a free slot raises the lowest share by `1 / weight`, and a finished job lowers its own lane's count. So after each
dispatch, for two lanes with due jobs and room, `running_a / w_a − running_b / w_b ≤ 1 / w_a`: the running counts stay
within one slot of the water-filling target at every moment, with no state but the counts and the pointer. The odd
remainder slot goes by ties, not by time, so it favors long jobs (see
[How free slots are shared](learn/limits_and_fair_share.md#how-a-runner-shares-localmaxconcurrency)).

**How many rows a claim locks.** Each lane of a claim locks at most twice its share of the free slots, rounded up, at
least one row (a lane with fair groups keeps all its `maxJobs`, which its groups share). The share is the lane's part of
the water level: the level L where Σ min(available, max(0, L × weight − running)) is the free slots, its `available`
being its `maxJobs` within the rooms of its local limits (`waterShares()`: one sort of the levels where lanes start and
stop filling, exact, without walking the slots). The cap is at least the slots that `fill()` gives the lane, but for a
local limit that several lanes share, which the level does not split: the choice does not change while each lane has the
rows of its cap. A claim of 100 due lanes with 100 free slots then locks about 200 rows, not 100 in each lane (10,000)
to start 100 jobs; in general about the larger of twice its free slots and a row per lane (4 per free slot at most: see
below). A lane with fewer due jobs than its cap leaves its slots to the others' extra rows, up to their own share again.
When a claim is not full and lanes took all the rows of their caps and have due jobs left, the others had fewer rows
than their share (few due jobs, rows that other processes hold, or a shared limit): those lanes claim the slots still
free at once, in a second round of the same turn, with their shares of those slots (`claimAndStartPlain`). Each round
fills the slots or has fewer lanes; at most 4 rounds, the rest to the next turn. Nothing is kept from one claim to the
next. Local limits with room for all the free slots cannot bind, and the claim leaves them out: without a binding limit,
the rows are taken in one order, not one at a time.

**Which lanes a claim requests.** A claim locks at least a row of each lane that it requests, so a claim of all
1000 due lanes would lock a thousand rows to start a few jobs. A claim requests at most 4 lanes per free slot: the
lanes furthest under their share first (`rankNames()`), and at most 4 per free slot of each of their local limits: a
full limit takes no more lanes, so the lanes after it get their turn. The lanes that the rule serves are always a prefix of that
order, and the other lanes are a margin for lanes whose jobs other processes hold. A claim that fills the free slots does not read the
next due times of its lanes: they stay in the backlog, and the next turn claims them again.

**Each lane once.** On MySQL and MariaDB, each requested lane is one branch of the `UNION ALL` that locks the due
jobs, and `SKIP LOCKED` does not skip the transaction's own locks: a lane requested twice would lock its jobs twice,
and the process would run each of them twice. A probe of more than 100 lanes reads all lanes (a long list makes a slow
range plan), so it also gives the lanes that the turn claims at once: the turn keeps each lane once. The store drops a
repeated lane as well (its first request counts), and the process does not start a job that the same claim gave
twice: an `error` event instead. On PostgreSQL the `UPDATE … FROM` of the claim updates a row once, however many
times it is locked, so there a repeated lane could only skew the share.

**The lanes with global limits** find their candidates once per turn, before the plain claim. A plan over all the
lanes of the turn gives them their share of the free slots, on their candidate counts, and the plain claim leaves
those slots free: in the instance, and in their local limits (the plain claim gets the rooms of the limits minus the
reserved slots, and a `maxJobs` within them). If other processes take the candidates first, the reserved slots stay
free for one turn, which comes at once.

The process ignores the lanes that it does not handle. An idle lane has no pending row, so it costs nothing. With 1000
lanes and pending jobs in 10 of them, the probe reads 10 index entries. A probe with one query per handled lane (a
`UNION`) would grow with the number of all lanes. A runner also reads, at each poll and at least every minute, the soonest
`fire_at` of the database-defined schedules of the lanes it handles or fires: one statement that skips from one lane
with such schedules to the next, one index descent each, and none for a lane without. When the table has more such
lanes than a cap (on PostgreSQL about a quarter of the handled lanes, rounded down to a power of two, 16 or more: 128
of 1000), it lists its lanes instead, one descent each ([Schedules](#schedules)).

These events wake the dispatcher:

- An enqueue in this process, or a hint from another process. See
  [Wake-up after the commit](#wake-up-after-the-commit).
- A finished job, which frees a slot. A job that finishes in a full local limit wakes every lane of the limit, not only
  its own: the slot it frees can go to any of them. A job with global limits first unblocks the jobs of its keys, and
  wakes their lanes, here and in the other processes.
- The timer of a rate limit key on which this process blocked jobs, and the time at which a local rate limit allows a
  start again (see [Rate limits](#rate-limits)).
- The poll interval (5 s by default). It is the fallback, and it also finds jobs whose delay has ended.

### Wake-up after the commit

A raw driver has no after-commit event, so `enqueue` does not know when the job becomes visible. The business logic
does not need to call anything, because sqlane uses the following signals.

- **Re-probes, the default for any driver.** After an enqueue of a handled lane, the dispatcher of this process probes
  again a few times. The steps are 20, 50, 100, 200 and 500 ms, 1 s and 2 s after the enqueue, and only the steps that
  are shorter than the poll interval count. A probe reads all the lanes, so a process has one series of re-probes. Each
  enqueue restarts the series from its own time, but a re-probe that is already due within the next 20 ms is kept. The
  series then goes on from the time of the new enqueue. So a burst of enqueues gives at most one re-probe per 20 ms. The hint transport sends the lane to the other processes
  at enqueue time, and it does not wait for an answer. The other processes then re-probe in the same way. The latency
  is the commit time plus at most one step, and it is never more than the poll interval. A rolled-back transaction
  costs only the re-probes.
- **PostgreSQL NOTIFY.** `pg_notify` runs in the transaction, and PostgreSQL delivers it at the commit. The receivers
  probe at once, without re-probes.
- **After-commit hooks.** An adapter can have an `afterCommit(connection, fn)` function. The ORM adapters build it from
  the after-commit hook or promise of the ORM. An `enqueue` on a pool runs in a transaction of its own, which has
  committed when `enqueue` returns, so it works the same way. After the commit, the process wakes at once and sends the
  hint. Then it re-probes as above, counted from the commit.
- **No `wake()`.** An enqueue in the process and the hints wake the runner; the poll is the fallback. A runner mounted
  after `start()` claims at once.

The commit event of an ORM is a signal, not a proof, so a probe of the table decides. The cases below were checked with
knex 3.3 and Sequelize 6.37, against MySQL 8.4 and PostgreSQL 18.

- **A late event is harmless, but an early event is not.** An event without a commit costs one probe. An event that
  comes before the job is visible would leave the job to the poll. The re-probes that follow the event cover this case.
- **Events without a commit.** Sequelize runs its `afterCommit` hooks in a `finally` block, so it also runs them when
  `COMMIT` fails. On PostgreSQL, a `COMMIT` after a failed statement whose error the app caught returns `ROLLBACK`. In
  that case, knex resolves its transaction and Sequelize runs its hooks, although nothing was committed.
- **Early events.** A nested transaction (a savepoint) completes before the outer `COMMIT`, and the outer transaction
  can still roll back. So the adapters hook the top-level transaction (knex `parentTransaction`, Sequelize `parent`).
  They never read the state flags of the ORM, because Sequelize sets `finished = 'commit'` when it sends `COMMIT`,
  before the server answers.
- **The server.** MySQL and PostgreSQL make a transaction visible before they answer `COMMIT`, also with semi-synchronous
  or synchronous replication. The queue's pool should connect to the server that the app writes to. On a replica, or on
  another member of a multi-primary cluster, the commit can become visible later.

### Hints

A hint is a message between processes. It says that jobs of a lane are ready. The app implements the generic
publish/subscribe interface below, for example with Redis or NATS. The [API reference](api.md#hint) shows an
implementation for ioredis.

<!-- check: signature -->

```ts
type Hint = {
    publish(channel: string, message: string): Promise<void>;
    /** Resolves to the unsubscribe function */
    subscribe(channel: string, onMessage: (message: string) => void): Promise<() => Promise<void>>;
};
```

- With `hint: null`, other processes find new jobs at their next poll. Re-probes in the same process and NOTIFY still
  work.
- With `hint: { publish, subscribe }`, the channel is `<tablePrefix>ready`, and the message is a lane, or `*`
  to wake all lanes (after a sweep). sqlane
  publishes the hint after an enqueue, and `enqueue` does not wait for `publish`. A failed publish never rejects
  `enqueue`. Instead, sqlane emits an `error` event. A process sends a hint only for the jobs that it cannot start
  itself. When a job frees slots of global limits, the message is the lane of each job that it unblocked. A
  receiver re-probes
  for a short while, as after its own enqueue, because the hint can arrive before the commit.
- With `{ notify: true }` on the pg, postgres.js or Drizzle adapter (PostgreSQL), sqlane listens on a dedicated
  connection. With pg, and with Drizzle over node-postgres, this connection comes from the queue's pool. postgres.js
  opens its own connection with `sql.listen`. The enqueue sends `pg_notify` in its transaction, so the hint arrives
  only after the commit. Each enqueue that adds a job calls `pg_notify`. PostgreSQL drops the duplicate notifications
  of a transaction, so it delivers one notification per transaction and lane. NOTIFY takes a global lock at the
  commit, so under a heavy write load it can limit the commit rate of the whole database.
- Hints are throttled. A process sends at most one message per lane in each interval of 100 ms.

A lost hint delays a job until the next poll. It never loses a job.

### Claim

**Names without global limits** (in the definition of the claiming process): the due jobs are found, claimed and read
at once, without candidates. A locked row with global limits or rate limits (from its enqueue options) is not taken:
the claim returns its lane, and the process claims that lane with its limits from then on. A row past its `maxStalls`
counts as one without limits, here and in the claim of lanes with global limits: its claim fails it
([Leases and stalls](#leases-and-stalls)).

- PostgreSQL: one statement, a transaction of its own. A `LATERAL` per due lane locks its oldest due jobs (`FOR UPDATE
  SKIP LOCKED`, at most its `maxJobs`, [twice its share](#dispatcher-one-loop-per-process)). The k-th locked row of a
  lane gets the share `(running + k − 1) / weight`, its share just before it takes the row. Ordering all rows by
  `(share, tie)` is the greedy of `fill()`, row by row. Without local limits, `LIMIT` keeps the instance's cap. With
  one local limit at most per lane, a `ROW_NUMBER` per limit in that order tells the rows that fit their limit, the
  first `room` of each, and `LIMIT` takes the first of them: the greedy rejects a row only for its limit until the
  instance is full. With a lane of several limits, a row that one of them rejects leaves room in the others: a
  recursive CTE walks the rows in that order and takes a row while the instance and each of its limits have room, a
  step per row. The shares are `float8`: equal rationals give the same double, and different ones (weights ≤ 1000)
  differ far above its precision. Integration tests check the choice against `fill()` on random claims, and on random
  claims with one local limit at most per lane. The statement also returns `unpicked`, the lanes with a locked row that
  the claim did not take. The runner replays the choice with `replayTie()` (`fill()` over the claimed
  rows, plus one row of each unpicked lane, under the counts and limit rooms that the claim was given) and moves the tie
  pointer as `fill()` would. The replay leaves out the lanes with no claimed row and a share above every claimed share:
  they never took a slot, nor tied. A property test checks the replay against `fill()` over all the locked rows.
  An `UPDATE … RETURNING` in a CTE claims the rows, joined with their payloads.
- MySQL: one short transaction. One `UNION ALL` locks the oldest due jobs of each lane with their payloads
  (`FOR UPDATE OF j SKIP LOCKED`); `fill()` chooses among them in JS, and one `UPDATE` claims them. The others are
  unlocked at the commit. The payloads are not locked: they are a consistent read, from the read view of the
  statement's first read, while the job rows are the latest committed ones. A job whose enqueue committed during the
  statement is locked without its payload. Before the `UPDATE`, one more statement of the same READ COMMITTED
  transaction, which gets a new read view, reads the payloads of the chosen jobs that came back without one. Only then:
  the usual claim keeps its statements. A test of each MySQL-family adapter checks that the queue transaction is READ
  COMMITTED.

So one turn of a process makes 2 round trips to the database on PostgreSQL: the probe and the claim statement. On
MySQL with the mysql2 adapter, it makes 6 round trips: the probe, and 5 for the claim transaction (the isolation level, `BEGIN`, the locking
read, the `UPDATE` and `COMMIT`).

**Lanes with fair groups.** A lane whose runner definition has `fairGroup` (and no job of it with global limits) is a
plain lane whose rows come in the order of its groups: the share between lanes, the caps and the tie pointer of the
lanes are those of the plain claim. Before the claim, the runner reads the next due groups of the lane (below). A lane
with no due group leaves the claim (with only delayed groups, its next due time is scheduled). `fair_groups.js` ranks
the due groups: the fewest jobs running in this runner first, then the rotation of the groups (byte order, the null
group last) from a pointer after the last group that won a tie, random at first. The claim requests at most
`min(4 × maxJobs, maxJobs + 8)` of them: the extra groups cover rows that other claims hold. Each group, the null group
too, locks its water-fill share of the lane's `maxJobs`, plus one for a group with fewer due rows than its share. The
probe does not count the due rows of a group: with many slots, one big group and many groups of one job, the slots
that the small groups cannot fill stay free for one turn, which comes at once.

The read of the groups stops once it has enough: the most groups that the claim requests, plus the number of groups with
jobs running in this runner (`groupsToRead`). The ranking takes the due groups without running jobs first, in the order
of the rotation. Of the groups read, at most the running ones have running jobs, so the others are enough to fill the
request; a read that finds fewer went all the way round and saw every due group. So the requests are those of a read of
all the groups: a property test compares them over many turns, an integration test on random lanes. Only the first claim
of a lane in a process reads all the due groups, to draw the random pointer among them.

Groups with delayed jobs only are in the index too, and the read has to pass them. The oldest 50 pending jobs of the
lane (`(lane, run_at, id)`) avoid that: if they are not all due, they show every due group, and the next due time. Only
a lane with 50 due jobs or more, in fewer groups than the claim asks for, still costs a step for each delayed group.

- PostgreSQL, one statement: the oldest jobs, then, if they are all due, a recursive CTE that steps from group to group
  on the index of the groups. A `LIMIT` over it ends it: PostgreSQL runs a step only when the next row is asked for.
  After as many steps as groups are needed, a step reads 32 entries, not one: they pass up to 32 delayed groups at once.
- MySQL and MariaDB: loose index scans (`GROUP BY status, lane, fair_group` with a `LIMIT`) of twice the groups needed,
  due or not. If too few are due, a second statement reads the oldest jobs, and if they are all due, a third one scans
  on for due groups only (`HAVING`).
- A claim with several grouped lanes first reads all their groups, one lookup each, up to 16 per lane on PostgreSQL and
  64 on MySQL and MariaDB. For lanes with few groups, that is much cheaper than the reads above for each lane. Lanes with
  more groups than that pay for both: 10 lanes of 100 groups ran 4 % fewer jobs/s on MySQL and 7 % fewer on MariaDB than
  with one read of all their groups (3 pairs of runs).

On PostgreSQL, the two ordered indexes of the pending jobs look alike to a planner without statistics (a new table, or
one last analyzed while empty): it expects one row, and may read and sort the whole lane by the wrong one. The read of the
oldest jobs avoids it with a lower bound over `(lane, run_at)`, without an upper one, and a filter on the status that
the planner takes for more rows (`ANY_PENDING`). One case is left: if the last `ANALYZE` saw finished jobs only, the
planner expects no pending job, and may still read the whole lane (up to 18 ms with 20,000 jobs). The steps over the
groups cannot use such a bound: a comparison of `(lane, fair_group)` does not end the scan at the jobs without a group,
and would read them all. They may take the wrong index for long group names, such as UUIDs. Both end at the next
`ANALYZE`.

With empty handlers, 4 processes with 10 slots and 100,000 jobs (medians of 5 runs), a lane with 10, 1,000 and 10,000
groups ran 4,800, 4,200 and 5,000 jobs/s on PostgreSQL 18, where the same lane without groups ran 6,100; on MySQL 8.4
2,200, 1,800 and 1,700, against 1,900; on MariaDB 11.8 3,100, 3,600 and 3,700, against 4,100. The runs differ by up to
20 % and more, so these numbers show no trend by the number of groups. (With a read of all the groups, 10,000 groups ran
270, 650 and 1,150 jobs/s.) The weak case, 5 groups with all the due jobs among 10,000 delayed ones, ran 1,900, 830 and
1,250 (before: 280, 780 and 1,200). 10 and 40 lanes with 5 groups each run as fast as with one read of all their groups,
within 2 % on MySQL. Jobs that take seconds hide it.

- PostgreSQL: the claim statement of grouped lanes (the plain one is unchanged) locks the groups in two CTEs, one for a
  group (`fair_group = $grp`), one for the null group (`fair_group IS NULL`), each a LATERAL with `ORDER BY fair_group,
  run_at, id … FOR UPDATE SKIP LOCKED`: the group is fixed per branch, and that order makes the generic plan read the
  index of the groups; `ORDER BY run_at, id` would read the old index and filter out the backlog of the other groups,
  and an `OR` would lose the ordered scan. PostgreSQL rejects `FOR UPDATE` in a `UNION`: the CTEs are united after
  their locks. The rows of a grouped lane rank by `running of the group + rank in the group − 1`, then the tie of the
  group: the order of `fill()` over its groups, row by row. Its rows past its `maxJobs` are cut; then the lane share of
  the k-th row and the pick, as for plain lanes. The statement also returns the groups with locked rows left: the
  runner replays the choice of the groups (`movedPointer`) for the pointer of the lane.
- MySQL and MariaDB: a branch of the `UNION ALL` per group, on the index of the groups (`FORCE INDEX`); the null group
  orders by `run_at, id`, which MySQL 8.4 reads from the index, where `ORDER BY fair_group, …` with `fair_group IS NULL`
  sorts every due row of the group. The runner orders the locked rows of each grouped lane by its groups before the
  choice by share. One lane alone takes at most its `maxJobs` of them: it locks more.
- Rows with global limits in a grouped lane (from another definition of the lane, or older enqueue options) make the
  lane a lane with global limits, FIFO, until the runner restarts, as any lane: with a warning.
- The claimed rows of a grouped lane are a prefix of the order of its groups: the walk of the local limits skips every
  later row of a lane once a limit is full, and `LIMIT` cuts a prefix. The pointer of the groups relies on it.

**Names with global limits** (concurrency or rate): the candidates, then one short transaction on the queue's pool. The
candidates are the oldest 500 due jobs of each lane, split by the held slots and the quota of their keys: those whose
keys have room, at most twice the free slots of the lane, and those with a full key or a rate limit key without quota.

1. `SELECT … WHERE id IN (candidates) AND status = 'pending' AND run_at <= now ORDER BY run_at, id FOR UPDATE SKIP
   LOCKED`.
2. Read the held slots of their keys. Block the jobs with a key whose held slots reach the max of the job:
   `status = 'blocked'`, `blocked_on` = that key.
3. Lock the rows of the rate limit keys of the others, in the order of the keys (a missing row is inserted first), and
   read their debts and their oldest blocked jobs. Block the jobs over the quota of a key, or behind an older job of the
   key ([Rate limits](#rate-limits)).
4. Choose among the others by share, FIFO within a lane, counting the slots and the quota that the choice takes
   (`pick()`).
5. Take a slot of each key of the chosen jobs (below). Drop the jobs that did not get all their slots.
6. Move the `tat` of each rate limit key by the costs of the jobs that start.
7. `UPDATE` to `running` with a new `lock_token`, `locked_by`, `locked_until = now + lease` (4 minutes).
8. Read the payloads.

**The plans of the search and of the unblocks on PostgreSQL.** A claim and a release with global limits read as many
rows as they need, not as many as wait. The planner does not know the lane or the key that they ask for, and its
statistics may be old or missing, so the shape of the statements leaves it no plan that depends on them:

- The oldest jobs of a lane or of a key are read under two limits, a number and an expression (`oldestFirst()`). With
  the number alone, the search read and sorted the whole backlog of a deep lane next to many small ones. With the
  expression alone (the room of the key), the unblock was planned for a tenth of the blocked jobs, and read the whole
  table to update one job.
- The search keeps the held slots and the quota of the keys in one JSON object each, and looks each job up in them. As
  a join of the jobs with their keys, it compared each job with each key when the statistics were missing. With fresh
  ones, its estimated cost had PostgreSQL compile the statement (JIT) at each claim: about 20 ms, and 450 ms with a
  rate limit.
- An unblock updates the jobs by `id = ANY(ARRAY(…))`, as a claim does.

`test/integration/limit_queries.test.js` bounds the rows and the cost of the plans, with fresh, old and no statistics.
MySQL and MariaDB need none of it: their statements name the index of each read of the jobs (`FORCE INDEX`), and look
the keys up by an index that the database builds on the CTE.

**The start time.** Each claim writes one time to `started_at` of its jobs and to `created_at` of their new slots: the
start of the run, which `JobInfo.startedAt`, the `claimed` event and `JobRecord.startedAt` show. On PostgreSQL, the
insert of the slots takes `clock_timestamp()` once, in a materialized CTE, and returns it (`RETURNING`) as epoch µs; the
claim's last statement writes it to `started_at` as a parameter, and without slots takes `clock_timestamp()` itself.
It returns the stored value, rounded to the millisecond. No statement is added to the hot path, but the time comes
before the insert's waits: a wait on another claim's insert of the same slot makes `startedAt` early by that wait
(milliseconds: the rest of the other claim's transaction). Taking it after the inserts would cost one more statement,
as an `UPDATE` of the slots in the last statement did. MySQL and
MariaDB have no `UPDATE … RETURNING`: the claim reads the database time in its latest read before the write (the lock
read, the read of the slots or of the rate limit keys, the read of the acquired slots), and writes it back as epoch µs
(`'1970-01-01' + INTERVAL ? MICROSECOND`, never a `Date`, which a driver's time zone would shift). The jobs `UPDATE`
reaches the new slots in the same statement, through a derived table of the acquired holds joined by the slots'
primary key: one row per hold, and no lock waits on the slots of other jobs. Its columns are `ascii`/`ascii_bin`, as
those of the join: with the utf8mb4 of a bare parameter, the join cannot use a key on the derived table and reads it
once per job, and MariaDB 11.8 fails on the collation mix.

Every claim statement also returns `reply_lane`, so the runner knows whether the run holds a reply address without a
statement, row or block more. The address cannot change under a running job but by the run's own forward: cancel and
remove skip `running`, and an enqueue that finds the job ignores its `replyTo`.

Then the handlers start. A job commits with its payload, since every enqueue runs in a transaction. A job without its
payload (a manual change) fails for good at once with a `MissingPayloadError`, without retries; its failure job runs,
and its reply.

### Leases and stalls

A lease is the time for which a process owns a running job: `leaseDuration` (`L`), 4 minutes by default, from 10 s to
1 day. `C = min(30 s, L / 4)` paces the rest (src/lease_timings.js); at the default, `C` is 30 s, as before 12.2.

- The process renews the leases of its running jobs every `C` (±10%), in one statement, and `min(5 s, C / 2)` after a
  renewal that failed. It also renews them while `close()` waits for the handlers and during `drain()`. The claim and
  the renewal write the lease's end, `now + L` on the database's clock, into the row: each process judges a lease by
  the value of the process that holds it, so processes with different values (a rollout) take no live job.
- Every final write (complete, retry, fail or release) has the condition `WHERE lock_token = :own`. So a process that
  lost its lease changes nothing.
- Completions go in batches. A process runs one write at a time, and the jobs that finish during a write go together
  in the next one. That write is one transaction with one commit, for at most 100 jobs. A lone job does not wait for
  other jobs. A commit flushes the log to disk, so one commit per job would limit the throughput.
- The renewal can fail, for example when the database is unreachable or the pool is exhausted. If the process cannot
  renew a lease until `C` before it ends, it aborts the handler's `signal` with a `LeaseLostError` and emits
  `lease_lost`. The job no longer belongs to the process. A job missing from the result of a renewal is not taken for
  lost: the renewal skips the rows that another transaction locks, such as the job's own final write.
- Each process runs stall recovery once at `start()`, then every `C` (the second at a random time of the first `C`,
  so that processes that start together spread); `close()` waits for a recovery that runs, until its deadline. It
  handles at most 100 jobs per run, and one transaction per
  job. Its first statement is one read without locks: the stale jobs, and whether there is work for each part of the
  sweep (ended lingers, orphan slots, blocked jobs, rate rows whose `tat` passed). Only the parts with work run, so an
  idle recovery is that one statement. A row that commits after the read waits for the next recovery, `C` later; the
  unblocks after the claims and releases, and the timers of the rate limit keys, do not wait for it. On PostgreSQL the
  read compares the leases and the `tat`s with the start of the statement, so their indexes find them; the recovery of a
  job checks its lease again. A `running` job whose lease has ended gets one more stall. It goes back to `pending` with
  a delay of `C` × 2^stalls of the recovering process, which is at most 1 h. So the first stall delays the job by `C`
  (30 s by default), and the second stall by `2 × C`. The `stalled` event has this delay (`delayMs`).
- **Past `maxStalls`.** After `maxStalls` stalls (2 by default), the next stall releases the job the same way, with
  `stalls = maxStalls + 1`, but keeps its due time: it is due at once, in its place in line, not behind the backlog of
  its lane. Its next claim, in a process that adds its lane, fails it at once, as a `FatalJobError` would (a
  `StalledError`, no retry), without a run and without an attempt used, with the failure job of the definition of that
  process. That claim treats the row as one without global limits and rate limits: never blocked, it takes no global
  slot and no global quota, and the process takes no quota of its local rate limits for it. It still counts toward the
  local concurrency of the process while its fail is written. The process emits `claimed`, then `failed`; `drain()`
  counts it, and `close()` waits for its write. The recovery locks the job row only: it reads neither the payload nor
  the failure lane. The recovery runs in every process, for every
  lane, and adds no failure job: only a process with the definition of the lane knows its failure lane. A job of a
  lane that no process adds waits `pending`, as any job of that lane, and holds no slot once its linger ends.
- The keys of a stalled job linger for one more lease (`L` of the recovering process, in `held_until`) instead of
  being deleted, because the old handler may still run. So a job with global limits runs again only after this time.
- So after a crash, the leases of the process end `L − 1.1 × C` to `L` later. Another process finds the jobs within
  `1.1 × C`, and it runs them again `C` later: at most `L + 2.1 × C` (5 minutes by default). A job with global limits
  waits one more lease.
- A database outage longer than `L − 2.1 × C` to `L − C` costs the leases of the running jobs: each stalls once, and
  never runs twice at once because of it, unless its handler ignores the `signal`.
- A timed-out handler that does not settle keeps its job, and its keys, for `max(L, 4 minutes)`: a short lease does
  not cut it. The default `exitsBy` of `close()` is `deadline + L`.
- The cost of a shorter lease: renewals and recoveries every `C`, against 2 + 2 per minute at the default. A runner
  renews only while it runs jobs; each renewal updates the row of every running job of the runner, and each recovery
  reads the running jobs whose lease ended. A process without a started runner sends neither. Idle statements per
  second of a started runner with handlers of 100 lanes and no jobs, on PostgreSQL 18, with the default
  `pollInterval`, over 5 minutes:

    | `leaseDuration` | `C`   | Idle statements per second | Renewals and recoveries per runner |
    | --------------- | ----- | -------------------------- | ---------------------------------- |
    | `'4m'`          | 30 s  | 0.44                       | 2 + 2 per minute                   |
    | `'2m'`          | 30 s  | 0.44                       | 2 + 2 per minute                   |
    | `'1m'`          | 15 s  | 0.48                       | 4 + 4 per minute                   |
    | `'30s'`         | 7.5 s | 0.54                       | 8 + 8 per minute                   |
    | `'10s'`         | 2.5 s | 0.80                       | 24 + 24 per minute                 |

- When a database write of a result fails, the process retries it for up to 10 minutes and renews the lease meanwhile.
  The wait for a pending `forwardReply` shares these 10 minutes, counted from the handler's end. When they pass, the
  process gives the run up: it stops renewing the lease, and the stall recovery takes the job.

### Global limits

A global limit counts the running jobs of each of its keys in the whole cluster: `order:42`, or the limit's name for a
limit without keys. A key of a limit of 1 is a mutex.

- **Format.** A job has at most 10 keys. A key has at most 255 printable ASCII characters. sqlane removes duplicate keys
  at enqueue, before it counts them. The keys are global strings, so jobs of different lanes can share them. Each key
  is stored with the max of its limit, frozen at enqueue.
- **Slots.** A running job holds one row of `sqlane_concurrency_slots` per key: `(key, slot)`, the lowest slot that no
  job holds. A job starts if, for each of its keys, fewer slots are held than its own max. The claim inserts the rows in
  the order of `(key, slot)`, so two claims rarely wait for each other in a circle (the gap locks of MySQL and MariaDB,
  see below), and a job holds all its slots or none: two claims that race for one slot conflict on the primary key, and
  the loser drops the slots it took. Every transition out of `running` deletes the rows in the same transaction, except
  when they linger (see below).
- **Locks on MySQL and MariaDB.** A claim waits for slots while it holds its jobs, so no statement before may lock more
  than its own rows. The claim locks its jobs by primary key (`FORCE INDEX (PRIMARY)`). Through an index of the lane,
  which MySQL chose for 4 claims in 10 under load, `SKIP LOCKED` keeps the locks on the index entries of the rows that
  it skips: their owner needs these entries to start its jobs, while the claim waits for a slot of the owner. The
  deletes of slots name their index too: a delete of many of the slots else scans the table, and waits for the slots of
  others. On MySQL, with 12 processes and 3 keys per job, about 100 deadlocks in 12 s became 0 to 9; with rate limits,
  127 to 237 per run became 0 or 1. Those left are between the inserts of a claim and the delete of a completion, which
  locks its slots in the order of its jobs (MariaDB 10.11 has a few of them too), and between two inserts (gap locks).
  The claim runs again at once, the completion after 100 ms and an `error` event.
- **Old and new workers together on MySQL.** With rate limits and concurrency limits on the same jobs, a mix of workers
  before and after this change had 4 to 5 times the deadlocks of the old ones alone, some as `error` events. Probably
  because an old claim locks the index entry first, and a new one the row (not proven). Each job still ran once, within
  its limits, and it ends with the last old worker.
- **Two maxes for one key.** Jobs enqueued before and after a deploy that changed a max carry different maxes. Each job
  checks its own: after a lowering, new jobs wait until the held slots drop below the new max. Two claims that race
  during the change can overshoot the lower max for a moment; with one max, the slots are exact.
- **Blocked jobs.** A claim blocks a due job whose key is full: `status = 'blocked'`, `blocked_on` = the key. It leaves
  the due jobs, and the next turn comes at once: a turn sees 500 due jobs of a lane, so a flood of one client holds the
  others back for a turn per 500 jobs, not for a poll. It ends when a turn blocks none: a blocked job is due again only
  once its key has room. Jobs of a key start in FIFO order among those that can start; a job with several keys waits
  only for its full keys, so under contention it can wait longer than a newer job with fewer keys.
- **Unblock.** After the end of a job with keys, and after a claim that blocked jobs, the process unblocks the keys: the
  oldest jobs blocked on each key, as many as its free slots by the max of its oldest blocked job, go back to `pending`,
  and their lanes are woken here and by a hint. The release and the claim each unblock after their own commit, so the
  later of the two sees both: a job is not left blocked on a key with room. The stall recovery sweeps the keys with
  blocked jobs about every 30 s, for a process that stopped before its unblock and for the slots whose linger ended.
- **Jobs with several keys.** An unblocked job that is still blocked by another key is blocked again on that key. The
  first key then has room, and no release comes to unblock its next job. So after a claim that blocked jobs, the process
  also unblocks the other keys of these jobs that have room. The first such unblock comes at once, the next ones every
  100 ms at most, for all these keys together: else a long line of jobs that all go on to wait for another key would
  move on turn after turn, and back when that key frees. So a job behind such a line waits about 0.1 s for each job
  before it, per free slot of the key.
- **Which jobs count.** A claim reads the keys of the rows, not the definition: a job of any lane with keys from its
  enqueue options counts. A worker claims a lane through the global limits when its definition has
  `globalConcurrencyLimits` or `globalRateLimits`, or once a plain claim met a row of the lane with limits.
- **Fair share.** A lane whose due jobs all have full keys has no candidates: it takes no slot and banks nothing.
- **Timeout.** JavaScript cannot stop a handler. On a timeout, sqlane aborts the `signal` with a `JobTimeoutError` and
  emits a `timed_out` event. The job stays `running`, and its lease is renewed. It keeps its slots and its slot of the
  process until the handler settles, but for at most one more lease. During this time, `lanes.stats()` counts it as
  `stuck`. Then the attempt fails with the `JobTimeoutError`. The job is retried after its backoff, or it fails for
  good, and its slots are freed. This applies to all jobs, with or without keys.
- **Linger.** The slots outlive their job row only in two cases, as rows with a `held_until` time. The first case is a
  release on close while the handler still runs. The slots then stay until `exitsBy` plus 2 s (see [Close](#close)).
  The second case is a stall. The slots then stay for one lease, because the old handler may still run. So the old run
  and the new run do not overlap, unless a handler ignores its `signal` past the lease or past `exitsBy`.
- **Sweep.** A claim takes over an ended linger; the stall recovery deletes the others, 100 at a time, then the orphan
  slots, then unblocks. On MySQL it locks the ended lingers first, in the order of `(key, slot)`, with SKIP LOCKED, and
  deletes them by primary key: a `DELETE … LIMIT` scans the table, waits for the slots that claims and releases hold,
  and holds the lingers that it already deleted, which they may wait for. A locked linger goes at the next sweep.
  PostgreSQL deletes them with SKIP LOCKED too. MariaDB keeps the one `DELETE`: the two statements deadlocked between
  concurrent sweeps on 10.11, the `DELETE` did not under the same load. A deadlock, a serialization failure or a 1020
  that is left runs the sweep again at once, after 5–30 ms, up to 3 times, as a turn of the dispatcher; then it is an
  `error` event.
- **A job with global limits needs a timeout.** The lease is renewed while a handler runs. Without a timeout, a hung
  handler would hold its slots in the whole cluster forever. So `runner.mount()` throws a `ConfigError` if the definition has
  `globalConcurrencyLimits` and no timeout, from the definition or from `defaults`. A job can also get limits only from its enqueue options. If its handler has
  no timeout, the job fails for good at the claim with a `FatalJobError` ("a job with global concurrency limits needs a
  timeout"), and its failure job runs.

### Fair groups with global limits

The claim of a lane with global limits asks for its due jobs, then for the room of their keys. By group, this would read
every group that waits for a full key. So a lane whose definition has `fairGroup` and global limits has a path of its own:
`turns.js` (the loop and what it remembers), `limit_turns.js` (the choice, the same for all databases) and
`store/*_turns.js`. The other lanes never run it.

- **One place per job.** Each waiting job is found under one key. A job with a _shared_ key (one without a value, such as
  `provider`) waits there from its enqueue: its _home_. A job that finds another key full moves to the _line_ of that key.
  All others are _ready_. PostgreSQL stores a job at home as `pending` with `blocked_on`, and one in a line as `blocked`;
  MySQL and MariaDB store both as `blocked`. So the stored status names a place. `store/shown_status.js` computes the one
  that users see: `blocked` while a limit of the job is full, else `pending`. One exception on MySQL and MariaDB: a job
  without a group that was delayed, or that a turn moved, shows its stored status.
- **A turn** holds the rows of its keys in `<prefix>limit_turns`, reads the next groups after the last one that started and
  their oldest jobs, and starts, in one transaction, the jobs whose keys all have room. Whoever holds the row of a key
  decides alone about it, so two processes neither pass a limit nor overtake the groups. A process runs one turn at a
  time. An enqueue touches none of these rows.
- **A free slot of a key stays free** for two reasons only. A _claim of a lane_, in `<prefix>limit_lanes`: a lane of
  another process waits for the key, and that process has a free slot for it. It ends with a start, or when that process
  looks and cannot use the slot; then the lane has no such claim for 1 s, and for longer if more lanes do the same. And a
  _kept slot_ (below). Both end by themselves, so a wrong one costs a part of the time, never a standstill.
- **A kept slot** is for a job that needs several keys, when one of them is full. All its keys keep a slot for it: the
  free ones at once, a full one with its next end of a job. So two such jobs never wait for each other: a key keeps a slot
  for one job at a time, and a job gets all its kept slots or none. The first time lasts 100 ms. The next time is twice as
  long as the last one was needed, up to 10 s, because it has to outlast the jobs at the full keys. A pause follows, ten
  times as long, in which these keys keep no slot for any job. So a key loses at most a tenth of one slot. The row of the
  key names the job (`kept_for`) and the last sign of life of a process that can start it (`kept_seen_at`). The slot is
  free again when the job is gone or paused, and 0.8 s after the last process that could start it stopped. No slot is kept
  while the quota of a rate limit of the job comes later than the end of the kept slot.
- **A process with other work** keeps one of its own slots free for its lane that waits longest, for a tenth of the lane's
  wait, at least 100 ms and at most 1 s, then not for ten times as long. Without it, such a lane would hardly ever have a
  slot just when its key has room.
- **Jobs behind others.** A turn reads a few jobs of each group. If all of them wait for another key, they move there.
  Where other groups start all the time, they move only if a look behind them finds a job without that key. A look that
  finds none waits twice as long the next time.
- **A process remembers** when to read which key, only to save reads. What it misses (a process that stopped, a rollback),
  a look every 0.7 s finds.

**What it costs.** Measured on one laptop, with PostgreSQL 18, MySQL 8.4 and MariaDB 11.8:

- **One limit key** starts at most 1,200 to 1,750 jobs per second, because each turn holds its row until the commit.
- **Many busy rate limit keys.** With 20 of them, such a lane started about 40 % fewer jobs per second than a lane with
  global limits only on PostgreSQL, and 30 % fewer on MySQL. On MariaDB, there was no difference.
- **A job that needs several busy limits.** Each limit allowed 1 job at a time, and another lane in its own process kept
  it full with jobs of 1 s. Starts of that job in 2 minutes, and the longest time without one:

    | Limits that the job needs | PostgreSQL      | MySQL           |
    | ------------------------- | --------------- | --------------- |
    | 1                         | 57 starts, 2 s  | 57 starts, 2 s  |
    | 2                         | 11 starts, 16 s | 19 starts, 16 s |
    | 3                         | 9 starts, 25 s  | 11 starts, 21 s |

    With jobs of 5 s and three limits, it was 1 to 2 minutes. If the other jobs take longer than 10 s, a start is luck.
    Five such lanes share the tries: each started about once a minute, and single waits took up to 4 minutes.

- **A long line.** A job behind more than 1,000 older ones of its group, which all wait for another key, starts only after
  some of them ran.

`test/support/turn_model.js` plays several processes with a fake clock. With it, `src/turns_model.test.js` checks that no
job waits for nothing, that no limit is exceeded, and that each lane and each group has its part.

### Rate limits

A rate limit counts the starts of jobs: `max` per `per`, with bursts of up to `burst`. A global limit counts per key in
the cluster, in `sqlane_rate_limits`; a local limit counts in the memory of each process. A rate limit key is `@<name>`
or `@<name>:<value>`: the `@` keeps it apart from the concurrency limit keys, whose names start with a letter.

- **GCRA, one row per key.** A key has one time, its `tat` (theoretical arrival time). With `T = per / max` and
  `τ = (burst − 1) × T`, a job of cost `c` may start at `t` if `max(tat, t) + c × T − T − τ ≤ t`, and its start sets
  `tat = max(tat, t) + c × T`. The times are whole microseconds: the increments are rounded up and the allowances down,
  so the rounding delays a start by microseconds, never adds one. Any window of length `per` sees at most
  `max + burst − 1` starts, counted by cost; with `burst: 1`, the starts are `per / max` apart. The next allowed time is
  exact, so a blocked job needs no polling, and there is no counter to reset, nor a refill to run.
- **Why not a fixed window, a log, or a retry.** A fixed window lets `2 × max` start across its boundary, and its
  counter needs a reset. A log of the starts needs a row per start. Turning a job over the limit into a failed attempt
  uses its attempts on a limit that is not an error, and its backoff grows. Pushing its `run_at` would keep the waiting
  jobs in the due index, where every claim reads them again, and would lose their order.
- **In the claim.** The claim locks the rows of the rate limit keys of its jobs: an `INSERT` of the missing rows at the
  current time, which locks the existing ones, in the order of the keys. On PostgreSQL, the statement that locks the
  jobs does it, when their lanes are known to have rate limit keys; else a statement of its own. Then a read of the
  rows, with the oldest job blocked on each key, in a statement after the lock: it sees the jobs that another claim
  blocked while it held a row (a single statement would read them in its snapshot, taken before it waited). The order of
  the locks is the same everywhere: the job rows, the rate rows, then the slots. So the claims, the releases and the
  writes of a `RateLimitedError` cannot deadlock. `pick()` counts the quota as it counts the slots, and the `tat` moves
  only for the jobs that also got all their slots: a job takes its quota only when it starts, and nothing is given
  back. A job whose concurrency limit key and rate limit key are both full is blocked on the concurrency limit key: its
  release unblocks it without a timer.
- **Blocked, with a timer.** A job over the quota is blocked on the rate limit key, with `run_at` unchanged and no
  attempt used, so a flood on one key does not hold back the others. The process that blocks it arms a timer at the time
  when the oldest blocked job of the key may start: one timer per process, over a heap of keys. The timer unblocks the
  oldest jobs of the key, as many as the quota allows now (at most 500), wakes their lanes here and by a hint, and arms
  itself for the next one. The unblock does not take the quota, the claims do: until they catch up, the next unblock
  of the key in the process counts the jobs that it made pending as if they started then. So a full batch is followed
  at once by the next one only while the quota admits more, and a long pause does not turn the whole queue pending.
  The unblock reads the oldest blocked job of the key first: by its settings and the debt, `n` jobs fit, and it
  locks `n + 1`, skipping the locked ones (on MySQL and MariaDB, in the transaction of the update). So its cost follows
  the jobs that it makes pending, not the length of the queue: a saturated key with 1,000 blocked jobs reads 2 rows,
  not 501. With `n = 0` it locks none, and waits for the oldest job, even if a cheaper one after it would fit. A job of
  other settings after the first `n` (a deploy changed the limit) waits for the next unblock, at once, like the one
  after a full batch. An unblock that finds all of them locked, by an unblock of the key in another process, checks
  the key again in 1 s. One that finds some of them locked reads past them, and does not count the jobs that the other
  one makes pending: it may make pending jobs that the quota does not admit yet. Their claims block them again, so the
  quota holds. An unblock that leaves no blocked job on its key arms one more, a check at the next start (in 1 s at
  the earliest): a claim that blocked a job behind the ones that it made pending, while it ran, saw them blocked and
  armed no timer.
  A newer job behind a blocked one arms no timer either: the timer of the key's queue covers it. The sweep of the
  stall recovery, about every 30 s, unblocks the due keys whose process stopped and takes over their timer. So a
  process that dies delays the jobs of its keys by up to about 30 s. A timer that fires after `drain()` returned keeps
  its key for the next `start()` or `drain()`; `close()` waits for an unblock that runs, and arms no timer after.
- **FIFO per key.** A job waits behind an older job blocked on any of its rate limit keys, even if the quota would let
  it start. So a job of a high cost, or with several keys, is not overtaken forever by cheaper jobs. The order is
  `run_at`, then the id.
- **A 429.** A `RateLimitedError` on rate limit keys of the job sets, in one transaction,
  `tat = max(tat, now + retryAfter + τ)` for each of them: it only extends, and `τ` makes the next start come at
  `retryAfter`, without a burst, then one per `per / max`. The job is blocked on its first key, with no attempt used,
  and its slots are freed. All the jobs of the key wait, as the other side refuses them all. There is no cap on the
  bounces of a job.
- **Local limits.** The same GCRA in memory, on the monotonic clock of the process. A local limit has no keys, and a
  start costs 1. A lane over one of its local rate limits gets no slot, and its jobs stay pending; the process wakes it
  when the limit allows a start. A `RateLimitedError` on a local limit pauses it in this process, and the job is
  pending again at once: another process may take it.
- **Settings frozen with the keys.** The `rate_limits` of a job hold `max`, `per`, `burst` and the cost of each key.
  After a deploy that changes a limit, each job checks its own settings against the one `tat` of the key.
- **Retries count.** A retry, or a run after a stall, starts the job again, so it takes its quota again: the other side
  sees every call.

### Failure jobs

When a job fails for good (no attempts left, a claim past `maxStalls`, or a `FatalJobError`), it gets a failure job if
the definition of its lane in the process that fails it has a `failureLane`. That definition decides, not the row: a job
enqueued under another definition gets the failure job of this one, or none. A job that fails after the unmount of its
handler uses the definition of that handler.

- The fail and the insert of the failure job commit together. If the database refuses the insert, the job still fails,
  but without its failure job. sqlane then logs an error and emits a `failure_job_not_added` event.
    - On PostgreSQL, the insert runs under a savepoint, because an error aborts the whole transaction.
    - On MySQL, an error rolls back only the failed statement. So sqlane deletes the job row of the insert, if it exists,
      by its enqueue token. sqlane uses no savepoint on MySQL, because some drivers, such as Prisma, prepare every
      statement, and MySQL cannot prepare `SAVEPOINT`.
    - A deadlock rolls back the whole transaction on both databases, so the write runs again.
- Payload (`FailedJobPayload`): `{ job: { id, lane, payload, attempt, maxAttempts }, error: { name, message, stack } }`.
  Exempt from `maxPayloadBytes`; `error.stack` is cut to 8 KiB.
- A `FatalJobError` fails the job at once, with the same failure job.
- The failure job is an ordinary job. Its options come from the definition of its lane, a definition object:
  `defineLane` and `runner.mount()` refuse a failure lane that has a `failureLane` of its own (`ConfigError`). It has
  no failure job of its own (no chains).
- A replayed fail (lost acknowledgment) or a lost lease adds no second failure job.
- A job that holds a reply address adds its reply in the same transaction, after the failure job: the fail, the failure
  job, then the reply ([Replies](#replies)). A refused failure job does not keep the reply from being added, nor the
  reverse.

### Replies

A job enqueued with `replyTo` holds a reply address: `jobs.reply_lane` and its row in `sqlane_replies`, written with
the job ([Enqueue](#enqueue)). Each end of the job adds one reply job to the reply lane, in the transaction of the end
(`src/reply_payload.js`, SQL in `src/store/*_replies.js`).

**The reply job.** A new ULID id (no dedupe key: a replayed end fails its `lock_token` check, so it cannot add a second
reply), `pending`, due now by the database clock, with `max_attempts`, `max_stalls` and the retentions of the address
row; no limits, no group, no address. Its payload, a `ReplyPayload`, is built in JS from the address row and the end:
the `result` is the handler's JSON text, spliced in; an `error` has no `stack`. No JSON function of a database builds
it, so MariaDB's quoting of nested JSON text does not matter. `maxPayloadBytes` does not apply.

**One sequence for every end.** The completion, the fail, `jobs.cancel`, `jobs.remove` and the forward add three
parts around their own write, which stays as without replies, and only when a job of the write holds an address:

1. **Lock the addresses.** The only read of `sqlane_replies`: from the job rows by primary key, locked, with the
   address joined by primary key (`id` and `created_at`), and filtered by the end's own condition (the lock token of
   the run, or the statuses that the bulk method changes) and `reply_lane IS NOT NULL`. The database decides which
   jobs reply: the runner's copy of `reply_lane` only says whether to call it.
2. **The end's write**, unchanged. Every path runs in a transaction (the runner's on the queue's pool, a bulk call's
   own, or the caller's), so the rows of step 1 stay locked, and the write changes all of them.
3. **Insert the reply jobs** of the rows of step 1, sorted by id, with `replyNumber` = `reply_count + 1`, and add 1 to
   `reply_count` and set `last_reply_job_id` (not for a remove, which deletes the address). PostgreSQL: one statement,
   with CTEs for the jobs, the payloads and the addresses. MySQL and MariaDB: three statements, in chunks of 500 rows
   and 4 MiB of payloads.

Why step 1 is current, at any isolation level: every write of `sqlane_replies` changes its job row in the same
transaction, so that the job no longer passes a step-1 filter (an end clears `lock_token` and leaves the status; a
forward clears `reply_lane`). A row that step 1 returns thus has an address that no committed writer changed after it,
also on PostgreSQL, where `FOR UPDATE OF j` checks the job row again after a wait but keeps the snapshot's address
row. The job row is locked before step 1 (fail, forward, cancel, remove) or by it (completion). On MySQL and MariaDB,
the locking read of step 1 is current in a caller's REPEATABLE READ transaction too; MariaDB 11.8 fails it with 1020
for a job row changed after the caller's snapshot, as the lock of the bulk methods already does.

**The completion** of a batch with an address: in a transaction (on PostgreSQL, the completion without one is one
statement on the pool): lock the addresses by id and lock token, the completion without replies, the `last_error` of the
invalid results among them, then the reply jobs. A job that step 1 does not return (its address moved by a forward
whose acknowledgment was lost, or its lease lost) completes without a reply.

**The value.** Only for a run that holds an address and did not forward: the handler's return value must be JSON within
`maxPayloadBytes` of the runner's instance (`undefined` is `null`), and a `ForwardedReply` must come from this run's
own move. Else the job still completes: the work is done, and a retry would not fix the value. Its reply and its
`last_error` are an `InvalidResultError`, with a warning; no failure job. A run without an address never looks at the
value.

**A refused reply.** A non-transient error of step 3 (a deadlock or a serialization failure stays transient: the
whole write runs again):

- PostgreSQL, the runner's completion: no savepoint up front, since it is hot for request/reply lanes. The error rolls
  the transaction back, and the batch runs again with a savepoint per reply (step 1 locks again).
- PostgreSQL, any other transaction: the batch under a savepoint; on an error, back to it, then each reply under a
  savepoint of its own. The postgres.js adapter runs them through `sql.savepoint` (`src/store/savepoint.js`), because
  postgres.js fails a transaction for any failed statement in it.
- MySQL and MariaDB: no savepoints (Prisma prepares every statement, and MySQL cannot prepare `SAVEPOINT`). The failed
  statement rolls back alone; sqlane deletes the reply rows of the batch by their ids and enqueue token, then adds
  each reply alone, with the same clean-up. The address update is the last statement, so it never needs one.
- The job still ends. sqlane logs a warning at once; the `error` (`reply_job`) and `reply_not_added` events come
  after the runner's write, or after the commit of a bulk call's own transaction, and not in the caller's.

**`replyNumber`** is unique and grows per address: every write that adds a reply holds the job row's lock, and
`retry` and `rerun` keep the row. Reply jobs retry, so they may run out of order: a client keeps the highest number
per request.

**Forwarding** (`src/forward_reply.js`). `forwardReply()` builds the next job at once, with the dedupe key `fwd:` +
base64url(SHA-256 of the job's id and `enqueuedAt`), 47 characters, so its checks throw synchronously. Then one short
transaction on the queue's pool, in this lock order (job row, then address):

1. Lock the job by id and lock token; none: `LeaseLostError`.
2. Holding an address: lock it (step 1 above). The next job gets a copy of the address row (lane, correlation,
   request job, `reply_count`, reply job settings) and is inserted with the enqueue's SQL. If it was created,
   `reply_lane` of this job becomes NULL and its address row gets `forwarded_to_job_id`. If a job with the derived id
   exists without the address, the call fails (only a hand-made job can be one).
3. Not holding one (none given, or moved by an earlier run): a plain insert with the derived key; an existing job is
   the earlier forward, `created: false`.
4. An address row that is missing (a hand edit): a plain insert, `reply_lane` cleared, and a refused reply.
5. Before the commit, an aborted `signal` rolls it back.

The runner keeps the call's promise, with a handler attached at once, so a rejection that the handler never awaits is
no `unhandledRejection`. It writes the run's end only after the call settles (within the 10 minutes of the end's
write, [Leases and stalls](#leases-and-stalls)); a rejected call fails the attempt. Then it reads whether the run still
holds an address: a forwarded run neither replies nor has its value checked. The forward's lock of the job row
serializes it with any end of the job. A transient error runs the forward again, while the signal holds and within
the 10 minutes.

**Reads.** `jobs.get` and `jobs.list` join the address by primary key. `jobs.list` with `filter.replyLane` and a lane
adds that join to the lane's walk; without a lane, it walks the index `(reply_lane, created_at, id)` of
`sqlane_replies` and joins each job by primary key (MySQL and MariaDB force the order). Both orders are those of
`jobs.list`, since the address has the job's `created_at`. Without a lane, a page reads the reply lane's kept jobs
until it fills, so a `status` filter that few of them pass reads them all. The bulk methods read a filter the same way.

### Progress

`setProgress()` keeps the latest value of a run in memory (checked as a payload, at most `maxProgressBytes`). A timer
of the runner, armed while some run has a value not written yet, writes the latest values of all such runs every
`progressInterval`, in one write, one write at a time (`src/progress.js`). A failed write leaves the runs to write at
the next interval, unless a newer value came.

The write inserts or updates the row of each job, only where the job is `running` with the run's lock token: a stale
run cannot overwrite a newer one, and a write for a deleted job adds no row. PostgreSQL: one statement on the pool;
MySQL and MariaDB: one `INSERT … SELECT … ON DUPLICATE KEY UPDATE` per chunk of 500 runs and 4 MiB of values, in a READ
COMMITTED transaction.

Nothing clears a row. A read shows it only while the job is `running` with the same lock token, so any end, stall,
release or new claim hides it at no cost. The end of a run does not wait for a write in flight: one that lands after
the end matches no running job with that token. The next run's first write replaces a stale row; the job's deletion
(cleanup, `jobs.remove`) deletes it. A run that never calls `setProgress()` writes nothing.

### Close

`close({ deadline, mode, exitsBy })` stops claiming and waits for the running handlers until the deadline. At the
deadline, sqlane aborts the `signal` of each handler that still runs. The `mode` option decides what happens to these
unfinished jobs.

| `mode`    | Effect                                                                                                                   |
| --------- | ------------------------------------------------------------------------------------------------------------------------ |
| `release` | The job goes back to `pending`, and no attempt is used. Its `run_at` is `exitsBy` + 2 s, and its keys linger until then. |
| `abandon` | sqlane writes nothing. The lease ends, and stall recovery counts one stall. This mode is for crashes.                    |

`deadline` and `exitsBy` are durations counted from the `close()` call. `exitsBy` is the latest time at which the
process exits, and its default is the deadline plus one lease. After this time, the old run has surely ended. Set
`exitsBy` lower if the app exits sooner.

`close()` never rejects because of its options, so a shutdown always releases the jobs. Each invalid option logs a
warning, and `close()` uses its default. This includes an `exitsBy` that is earlier than the deadline. An unknown key
logs a warning and is ignored. A handler that throws after the abort counts as unfinished, so its attempt is not used. `close()` resolves when the handlers have settled or
the deadline has passed, and the releases are written. It ends only what sqlane opened, such as the LISTEN connection
and the hint subscription. It never ends the app's pool.

### Drain

`drain({ timeout, includeDelayed })` claims and runs jobs until none is left, without `start()`:

- Only the lanes this instance added, and only the due jobs. Pending jobs of other lanes are not waited for, nor those
  of a paused lane (local or global): its probe skips them, so a drain ends.
- `includeDelayed: true` also runs the delayed jobs and the retries in backoff at once (each round makes the pending
  jobs of the mounted lanes due now, but those of the globally paused lanes): for tests like "fails 3 times, then the
  failure job runs".
- Returns counts: `completed`, `retried` (failed attempts that were retried), `failed` (jobs that failed for good).
  On timeout it rejects with `DrainTimeoutError`.
- A line of jobs that all go on to wait for another key ([Global limits](#global-limits)) moves on without the pause of
  100 ms. After 50 such steps without a start, `drain()` leaves the line as it is: the next `start()` or `drain()` goes
  on, or the sweep of a runner.
- It waits for the timers of the rate limit keys on which it blocked jobs, when they are due before the timeout, but not
  for the check after a key's last unblock.

### Schedules

`defineSchedule({ lane, key, timing, payload, … })` defines a code-defined schedule next to its lane, and a runner
fires it while it mounts it, before or after `start()`. A timing gives the **scheduled times**: the instants of a 5-field cron
in an IANA time zone, or of an `every` interval counted from 1970 (`schedule_timing.js`). Its row is
`<lane>:<key>`. A mount after `start()` registers and fires its schedules at once; an unmount stops them, and a fire in
flight completes.

**The registration.** At `start()` and at each mount, a runner reads the rows of its schedules by primary key, inserts
the missing ones (`created_at` = the database time, so earlier times never fire), writes its definition copy where
the row has another `definition_hash`, and inserts the coverage rows of its scopes. A row that a database-defined
schedule holds is reported once (`error` event `schedule_defined_in_database`) and never fired.

**The timer.** Each started process keeps one timer for the earliest due time of all its schedules. It sleeps at most
15 s, for the coverage stamps; with no schedules, `start()` runs no new statement and arms no timer.

**The coverage.** At each tick (at most every 5 s, at least every 15 s) a runner stamps the coverage of its scopes, in
transactions of 500 scopes with `FOR UPDATE SKIP LOCKED`: `last_fired_at` = now, and `covered_since` = now when the
last stamp is more than 60 s old. A held row is skipped: another runner stamps it.

**The fire.** At a due time, every process that has the schedule opens one short queue transaction for up to 100
schedules ([`store/fire_slots.js`](../src/store/fire_slots.js), the SQL of each dialect in `<dialect>_schedules.js`):

1. It locks the rows in id order with `SELECT … FOR UPDATE SKIP LOCKED`, with the coverage of each scope (read, not
   locked) and the database clock. It reads the coverage as the next stamp would write it: a row whose last stamp is
   more than 60 s old starts now (`coverageStartOf`). The stamp that restarts it may not have run: a mount just after
   a stamp, a failed stamp, or the stamp of another process not committed yet.
2. It decides each time in JS with that database time (`decideScheduledTime` in `schedule_decision.js`), in this
   order: more than 1 s ahead: deferred; a `'database'` row; paused; at or before the floor (`last_slot_at`, else
   `created_at`, and `resumed_at`): lost; no runner (no coverage, or `covered_since` more than 60 s after the due time) with
   `catchUp: 'none'` or a time over 1 day old: skipped (`last_slot_at` stays, the next time moves on); `overlap: 'prevent'` with an unfinished job
   (one read of `schedule_unfinished_jobs`): dropped, handled without a job; else added. `late`: added more than
   60 s after the due time.
3. It inserts the jobs of all added times, of all lanes, with their unfinished rows: one statement on PostgreSQL
   (CTEs, one NOTIFY per lane); the enqueue insert and one insert of the unfinished rows on MySQL and MariaDB. On-time
   jobs are due at their due time; late ones now, plus the offset.
4. It writes the rows of the handled times in one `UPDATE`: `last_slot_at`, `next_scheduled_at`, `fire_at`, the last
   job, and the definition copy where its hash differs.

A row that another process holds is skipped, never waited for: it is **busy**. About 1 s later, the process reads the
row with one plain `SELECT`. If it moved, the time is taken. If not, the process fires again, with a backoff of up to
60 s. A missing row (after `schedules.remove()`) is inserted again, created just before the time, so the time fires.

**Database-defined schedules.** `sqlane.schedules.create`, `upsert` and `update` (and their `…Many`) write rows with
`defined_in = 'database'` ([`schedules_api.js`](../src/schedules_api.js), the steps in
[`store/schedule_writes.js`](../src/store/schedule_writes.js)):

1. The call is checked whole before any statement: its shape (1–1000 items, one lane, distinct keys:
   `InvalidParamsError`), then every field of every item (`schedule_fields.js`). The payload is checked as an enqueue
   would build the job: with a lane definition, its `fairGroup` and limit functions run on it.
2. In the caller's transaction, or in a pool transaction of sqlane (retried on a deadlock or a serialization
   failure). The refusal is decided after the rows are locked and compared, before any change is written. PostgreSQL
   runs the call under a savepoint, as an error aborts the transaction. MySQL and MariaDB use none (Prisma prepares
   every statement, and MySQL cannot prepare `SAVEPOINT`): a refusal deletes the rows that the call inserted, by its
   token. Either way nothing is written and the transaction stays usable; on MySQL and MariaDB, a client outside a
   transaction commits each statement on its own.
3. One read of the database clock first; the next time and `every_from` are computed in JS from it, so an `every`
   counts from the write and a cron's first time is the first after it.
4. The existing rows are locked and compared in JS with the given fields (`schedule_changes.js`): an omitted field
   keeps its value and is not compared; the payload compares as canonical JSON. Only rows with a change are written,
   in one `UPDATE`; a changed timing restarts its next time from the write, a changed jitter moves `fire_at` only.
5. A created or changed row wakes the runners: the local one directly (after the commit when the adapter can tell),
   the others by `NOTIFY` `s:<lane>` on PostgreSQL (with the commit), else the hint. A hint (or a local wake) that may
   come before the commit reads again after 250 ms, 1 s and 3 s; a wake during a read reads once more after it.

**PostgreSQL** locks the existing rows (`FOR UPDATE`, with the clock in the same statement), inserts the new ones with
`ON CONFLICT DO NOTHING`, and locks those that a concurrent insert won. **MySQL and MariaDB** never read a missing
key with a lock: under the caller's REPEATABLE READ, it takes a gap lock, and two such writers deadlock at their
inserts. Create and upsert insert every row with a no-op `ON DUPLICATE KEY UPDATE write_token = write_token`: an
existing row gets an exclusive record lock and no write, an inserted one the call's token. A locking read of the rows,
which all exist now, reads them as they are and tells the inserted ones by the token. Update locks only the ids that a
plain read found. An unchanged row is not written (no row version, no binlog event). The SQL is the same on both: no
`VALUES()` or row alias. No column records what changed: the comparison is in JS.

**Their fire.** A runner fires the database-defined schedules of the lanes it mounts a handler or a
`defineDatabaseScheduleFiring` of ([`schedule_firing.js`](../src/schedule_firing.js)). At each poll, on a wake, and at the
soonest known `fire_at`, one read gives the soonest `fire_at` per lane whose rows fire (`fire_at` not null: a paused
row has none). From 16 handled lanes, the read lists no lane: it skips from one lane with such rows to the next on
`(defined_in, lane, fire_at)`, the lanes of other runners too, which the process then leaves out. PostgreSQL: a
recursive CTE, one index descent per lane with database-defined rows, which takes the lane's first entry: `fire_at`
sorts NULLs last, so it is the soonest, or NULL when no row of the lane fires (the lane is then left out). The descent
has no `fire_at IS NOT NULL`: after `lane >`, PostgreSQL before 18 does not stop on it, and would walk the entries of
a lane whose rows are all paused one by one. MySQL and MariaDB: `GROUP BY defined_in, lane`, a loose index scan, or a
scan of the `'database'` entries of the index when the optimizer finds the lanes have few rows each. A lane without
rows costs nothing. The skip stops past a cap of lanes (PostgreSQL: of the lanes it steps on, paused ones too; MySQL
and MariaDB: of those whose rows fire): a quarter of the handled lanes on PostgreSQL, where one of its descents costs
about 4 of a listed lane's; 4 times them on MySQL and MariaDB; rounded down to a power of two, 16 or more (1000
handled lanes: 128 on PostgreSQL, 2048 on MySQL and MariaDB). The cap is a literal: a few statement texts, each with
one generic plan (PostgreSQL plans a prepared statement with a `$n` limit again at each read). Past it, the read lists
the handled lanes, and goes on listing them for `readEveryMs` (1 minute) before it tries the skip again: PostgreSQL, one
index descent per lane (`unnest` and `LATERAL`); MySQL and MariaDB, `lane IN (…)` with `GROUP BY defined_in, lane`;
MariaDB 500 lanes per statement, below its `in_predicate_conversion_threshold`, which turns a longer `IN` list into a
join over every database-defined row. Below 16 handled lanes, the read lists them. The lanes with rows get the coverage
of the scope `''` (inserted once per process, stamped as above); each due lane is fired in
transactions of up to 100 rows: `… WHERE defined_in = 'database' AND lane = ? AND fire_at <= now ORDER BY fire_at
FOR UPDATE SKIP LOCKED` (PostgreSQL: `now` is `(SELECT clock_timestamp())`, an index bound, not a filter), then the decision and the writes of the code-defined fire, with the payload and settings of
the locked row. Every decided row moves `next_scheduled_at` and `fire_at`, so a lost or skipped time never stays due. A
job that sqlane refuses (the runner's lane definition cannot build it: a payload over `maxPayloadBytes`, a
`fairGroup` that throws) leaves the row's times as they are and records `firing_problem_*` (`tries` counts across the
runners), with a `schedule_job_not_added` event. Only this process backs off: it leaves the row out of its locks
(`id <> ALL(…)`, `NOT IN (…)`) for 5 s, doubling to 60 s; a runner that can build the job (another release) adds it on
time. A row whose timing this version cannot read (a form that a later version wrote) is left out the same way, with
one warning per process: it neither delays nor starves the rows after it, and the runners of that version fire it. A
lane whose due rows are all left out waits for the first of their tries, or the next poll. A code-defined
schedule backs off as after a failed fire. `drain()` fires nothing. A write and a fire of one row wait for each other on its
lock: the job has the old payload or the new one.

**Why at most one job per time.** A time is decided only while the transaction holds the row lock. The row and the
jobs commit together. `last_slot_at` outlives the job's retention, so the dedupe is permanent. The job id
`<lane>:schedule:<key>:<ISO>` is a second guard; `job.schedule`, `filter.scheduleKey` of `jobs.list` and the
unfinished rows read the key from it.

**The clock.** The decisions use the database time of the fire transaction. The process estimates its skew from the
statements that it runs anyway (the sample with the smallest round trip of the last 10 minutes, up to 50 ms), only to
time its timer. It logs a warning above 5 s.

**The coverage of a lane's first schedule.** A runner keeps, per lane, the local time since which it read the lane
at every poll (reset after a gap of reads over 60 s). The coverage row it inserts, or starts again, starts there, in
database time: a lane's first schedule, committed long after its first time (`catchUp: 'none'`), is not taken for one
that passed with no runner.

**Late times.** Each tick adds at most one job per schedule: the latest due time. A stall never makes a burst. A time
missed while runners fired (the coverage holds) is added, late; one that passed with no runner follows `catchUp`.

**DST.** A cron with all 24 hours counts elapsed time: it skips a skipped hour and fires at both passes of a repeated
hour. Any other cron is an appointment: a time in a gap fires once at the end of the gap, and a repeated time fires at
its first pass. The search works on wall-clock times from `Intl.DateTimeFormat`, and it is checked against a
brute-force oracle around every transition of 2026 in 10 zones.

**Jitter.** The offset is fixed by the key (cyrb53), in whole seconds from a jitter of 1 s, and cut below the next
time, so the due times keep the order of the times. The time stays the identity: `last_slot_at`, the job id and
`job.schedule.scheduledAt`.

**Errors.** A transient error retries the chunk once. A connection error fails the whole chunk and the rest of the
tick, with one `schedule_fire` error per outage. Any other error splits the chunk in halves, down to the bad schedule,
so one bad schedule does not block the others. Failed times back off from 5 s to 60 s.

**Why no leader, and no chained pending job.** A leader adds a moving part, and the row lock already picks one
process per time. A future pending job per schedule would make every probe read one index entry per scheduled lane,
and it breaks when that job is deleted or a deploy changes the timing.

### Schedule health

**Job ends** ([`store/schedule_ends.js`](../src/store/schedule_ends.js)). The end of a job of a scheduled time (its id
`<lane>:schedule:<key>:<ISO>`; a run-now job has none) updates its schedule's row: `last_job_*` when it is the last
job, and the streak. The completion batch never waits on a schedule's row: in the transaction of the completion, the
rows of its scheduled jobs are locked `FOR UPDATE SKIP LOCKED` and written; the ends of the rows that another
transaction holds (an application's transaction that writes the schedule) go to `schedule_job_ends`. PostgreSQL does
it in the completion's statement (CTEs: no statement more); MySQL and MariaDB add a locking read and an `UPDATE` per
batch with scheduled jobs. A job without the schedule form pays nothing: the ids are parsed in JS. A failure for good
does the same, and also folds the stored ends of a locked row; for a held row, the `failed` event's
`failedJobsInARow` is its stored count with its stored ends replayed. `jobs.cancel` and `jobs.remove` only insert
ends (the caller's transaction may be REPEATABLE READ: a locking read of a missing row would take a gap lock). An end
goes to `schedule_job_ends` only for a schedule that has a row, by a plain read (no lock; it sees the transaction's
own deletes): the jobs of a removed or moved schedule end with no stored end. `schedules.remove` with
`cancelWaitingJobs` deletes the rows before it cancels their jobs, so it stores none either.

**The fold.** A process that stored ends folds them 5 s later; a stall recovery (every 30 s) that finds an end of a
schedule with a row, or one without a row a day old, folds them too: young orphans make no sweep. A fold reads the
schedules with ends in batches of 100, each after the last by `(lane, key)` (a held row is not read again in the same
sweep, so held rows never make it loop), locks their rows `SKIP LOCKED` (a held row waits for the next fold,
`foldEndsMs` later), applies the ends in `ended_at` order, and deletes exactly the ends it read. Then, in a transaction
of its own, it deletes the ends without a row (a schedule removed or moved while its job ended) a day after their end:
their ids come from a plain read, then a delete by primary key (a locking delete by a scan would wait on an end that
another transaction inserted and has not committed, while holding the folded rows). `schedules.remove` deletes no end
(that delete would take gap locks under the caller's REPEATABLE READ): an end of a job scheduled before the row was
created, except its last job, belongs to an earlier schedule of that lane and key and is skipped.

**The streak.** A completion resets it, a failure adds one, in `ended_at` order (a stored end: the job's
`finished_at`; an end written at the completion or the failure: the time of its locking read, a few milliseconds
later); an end older than `last_end_at` does not reset a newer streak, and adds to it only while it runs. A cancel or
a remove only ends the last job (`'failed'` with `JobCancelledError`, `'removed'`). A fire that adds a job clears
`last_job_status`, `last_job_finished_at` and `last_job_error`: `lastJob` reads the job's row while it exists, else
them; `last_job_finished_at` is the job's `finished_at`. The ends of a schedule's jobs after a `moveToLane` are not
stored (the old lane's row is gone): the moved row's `lastJob` shows `'removed'` once that job is deleted.

**Firing problems.** `job_not_added` is stored by the fire ([Schedules](#schedules)) and cleared by the fire that
handles a time or adds a job. It shows while its time is at or after the row's next time: a resume or a write that
moves the next time past it ends it (the stored columns stay until a fire clears them; a new refusal starts its own
count). `no_runner` is computed at the read: not paused, and the coverage of the schedule's scope (`''` of its lane
for a database-defined one, its key for a code-defined one) was stamped more than 2 minutes ago, or never, and the
row was created and last resumed more than 2 minutes ago. A runner reads its database-defined lanes at least every
minute (`min(pollInterval, 60 s)`), so a live runner's stamp is never that old. `lastRunnerSeenAt` is the last stamp
when it is after the creation. It comes before a stored `job_not_added`. `overdueMs` is the database time minus
`fire_at`.

**The list** ([`store/schedule_reads.js`](../src/store/schedule_reads.js)). A page is one statement per phase: a
subquery picks the page's rows on an index, then the coverage and the last job are joined by primary key (a join
around the keyset can make a plan that reads every row after the cursor). The order is `(lane, key)`, or
`next_scheduled_at` in two phases, as MySQL and MariaDB sort NULL first: phase 1, `next_scheduled_at IS NOT NULL` by
`(next_scheduled_at, lane, key)` (`(lane, next_scheduled_at, key)` for one lane); phase 2, the rows without a next
time, by `(lane, key)`; a page that phase 1 does not fill goes on with phase 2 (a second statement), and the cursor
carries the phase. A filter with an index of its own drives the read and sorts its rows: labels, `job_not_added`
(`(firing_problem_reason)`), `minFailedJobsInARow` (`(failed_jobs_in_a_row)`), `minOverdue` (`(next_scheduled_at,
lane, key)`: a `fire_at` is never before its `next_scheduled_at`; `(defined_in, lane, fire_at)` with lanes), and
`paused: true` (the null entries of `(next_scheduled_at, lane, key)`, or `(lane, next_scheduled_at, key)` for one lane:
a paused row has no next time), and `definedIn: 'code'` (`(defined_in, lane, fire_at)`: the few code-defined rows,
sorted).
`no_runner` alone is driven by the coverage: one statement reads the stale or missing scopes (the coverage rows of
database-defined lanes older than 2 minutes; the database-defined lanes without one, by a loose index scan of
`(defined_in, lane, fire_at)` on MySQL and MariaDB and a recursive descent on PostgreSQL, one descent per lane; the
code-defined rows, one per definition in the code, whose coverage is stale or missing); then the page is a `UNION
ALL` of a page per stale lane on `(lane, key)` (or `(lane, next_scheduled_at, key)`) and the code-defined ones by
primary key. In a healthy table it reads no schedule. With another filter of an index, `no_runner` filters its rows.
MySQL and MariaDB name the index (`FORCE INDEX`); the keysets are row comparisons on PostgreSQL, ORs on MySQL and
MariaDB. A page of `no_runner` of a lane that no runner fires, and whose rows are all in their first 2 minutes, reads
every row of the lane: none qualifies. The scale test measures each filter at a million rows
([Benchmarks › Scale](contributing/benchmarks.md#scale)).

### Selecting schedules

`schedules.pause`, `resume`, `remove` and `moveToLane` ([`schedules_bulk.js`](../src/schedules_bulk.js), the SQL in
[`store/schedule_bulk.js`](../src/store/schedule_bulk.js)) take exactly one of `schedule`, `schedules` (up to 1000)
and `matching` (`lane` and/or `labels`, `definedIn`), checked whole before any statement
([`schedule_targets.js`](../src/schedule_targets.js)). They run as the jobs' bulk writes: in the caller's transaction
or one of sqlane's on a pool (PostgreSQL under a savepoint, MySQL and MariaDB without), or with `mode: 'batches'`
in queue transactions of 1000.

1. **Read the ids** with a plain read: the named ids by primary key, or a page of `matching` on the label index
   (`FORCE INDEX` on MySQL and MariaDB) or `(lane, key)`, with the database clock. A missing named id is decided here:
   `ScheduleNotFoundError` before any lock, or `notFound`.
2. **Lock by primary key**, in id order, in chunks of 1000. Never a locking read by lane or label: under the caller's
   REPEATABLE READ on MySQL and MariaDB, that takes gap and next-key locks, and a concurrent create of another tenant
   would wait. A matched row is checked again under its lock; one changed meanwhile is left out.
3. **Write in JS-decided values**, one statement per kind, with the database time read after the locks (a pause
   that waited stays after the reasons written meanwhile). A pause adds its reason (the JSON array of the row, read
   under the lock: a table of reasons with gap locks is not needed) and nulls `next_scheduled_at` and `fire_at`. A
   resume removes one reason; the last one sets `resumed_at` to the database time, and the next time is the first
   after it (`floorOf` = max(`last_slot_at` or `created_at`, `resumed_at`)): no backlog. A remove deletes the label
   rows, then the schedules; with `cancelWaitingJobs`, it cancels their unfinished pending and blocked jobs, read from
   `schedule_unfinished_jobs` after the row locks (MySQL and MariaDB: `LOCK IN SHARE MODE`, so that the caller's
   REPEATABLE READ snapshot does not hide the job of a fire the remove waited for), as `jobs.cancel` does, in the
   same transaction. Lock order: schedule rows, then jobs, as
   the fire.
4. **After the commit**, a resume wakes the lanes as a write does (`NOTIFY` `s:<lane>` on PostgreSQL), and a cancel
   emits its events.

Writes never touch pauses: `upsert` and the runner's sync keep the reasons, and keep `next_scheduled_at` null while
paused. A pause finds no row of a code-defined schedule that no runner mounted yet: it creates none.

`runNow` reads the row by primary key with a shared lock (`FOR SHARE`, `LOCK IN SHARE MODE`), then enqueues one job
with the given lane definition, id `<lane>:schedule:<key>:run_now:<ULID>` (the ULID's time is the database time), and
its unfinished row: it moves no time and is not `lastJob`. `moveToLane` reads a page of the database-defined rows of
`from`, leaves the keys that `to` has, locks the rest by primary key, sets their `id` and `lane`, then moves their
label rows: a key created in `to` meanwhile fails the first statement, and no label row of the batch has moved.

A `remove` in `'batches'` without `allowCodeDefined` reads the code-defined schedules of its scope once before the
first batch and refuses them, so that it removes nothing; one stored by a runner after that read is refused at its
batch. The page keyset is `(lane, key) > (…)` on PostgreSQL (an index bound; an OR is a filter there) and an OR on
MySQL and MariaDB (a range there).

### Global pauses

`sqlane.lanes.pauseGlobally({ connection, lane })` writes a row of `<prefix>paused_lanes` (an upsert that keeps the
first `paused_at`); `resumeGlobally` deletes it. Every statement that chooses a lane skips the paused ones, with a
filter `NOT EXISTS (SELECT 1 FROM <prefix>paused_lanes WHERE lane = …)`:

- the probe; the search of candidates; the claim by ids; the claim of due jobs (on PostgreSQL its `request` CTE, which
  its next due times read too); the oldest blocked job of a key, which a newer job waits behind (in the search, in the
  claim, in `unblock` for the room of a concurrency limit key, in `unblockRates` for the settings of a rate limit key),
  and the blocked jobs that the unblocks make pending; `makeDue` of `drain({ includeDelayed })`.
- Not the sweep's scan of the keys with blocked jobs: it reads keys, not lanes, and the unblocks that it calls skip
  the paused lanes.

So a paused lane's jobs stay where they are: pending, blocked, or running to their end. Its blocked jobs take no room
of a shared key, and never hold the jobs of other lanes behind them as the head of a key.

**A subquery, never a join.** The filter reads the primary key of a table of a few rows, at most one row per check.
PostgreSQL turns a bare `NOT EXISTS` into an anti join, which can end the ordered read of the blocked jobs of a key:
there the filter is `(NOT EXISTS (…)) IS TRUE` (`rowNotPaused`), which it leaves as a subquery.
Where the lane is a parameter, the subquery is uncorrelated: the database runs it once per statement on PostgreSQL (the
claim of one lane), once per `UNION ALL` branch on MySQL and MariaDB (one branch per lane). Where several lanes' rows
are read (the heads of the keys, the claim by ids), it is correlated on the row's lane. A join would change the plans
of the hot statements, and could lock the rows of the pauses in a locking read.

**MySQL and MariaDB: the paused lanes of the probe.** Each subquery in a statement costs its planning, at each call
(MySQL plans each statement, also when the subquery never runs). So the reads of the blocked jobs (the heads of the
keys in the search and the claim, the reads of `unblock` and `unblockRates`) and the search of candidates take the
paused lanes that the last probe of the process read: none (the usual case) adds nothing to the statement; some add
`lane NOT IN (…)`, and the search leaves their lanes out. A pause after the probe holds from the next one: a blocked
job of its lane can head a key for one turn, or take the room of one unblock on a shared key, until the next release or
sweep of the key. The list stands for one poll interval; after it (a closed runner, an idle one between two drains), and
after a resume in this process, until the next probe, the reads keep the subquery, as a process that has not probed
(without a runner) does. Above 50 paused lanes, the subquery too: no list of 50 parameters in each branch of a
`UNION ALL`. The claims keep the subquery in any case: a lane whose claims stay full is claimed again without a
probe.

**MySQL and MariaDB keep the loose index scan of the probe.** A filter on the lane in its `GROUP BY` scan would end the
loose index scan (`Using index for group-by`). The probe instead returns the paused lanes in the same statement
(`… UNION ALL SELECT lane, NULL FROM <prefix>paused_lanes`), and drops them in JS. The claim of due jobs reads its next
due times with the same probe. A `HAVING NOT EXISTS (…)` on the groups keeps the loose index scan too, and costs
less in an idle probe, but it does not tell the paused lanes to the reads below.

**No new index.** Without paused lanes, each filter is one probe of an empty primary key. A paused lane with many due
jobs costs nothing: the probe and the claims skip it before they read its jobs. The cost is in the heads of the keys:
an index scan on `(blocked_on, run_at, id)` (`jobs_blocked`) walks past the blocked jobs of the paused lanes that come
before the first one of another lane, one check of `paused_lanes` each. An index with the lane would not help: the
head is by key and time across lanes. A paused lane with many blocked jobs on a key that other lanes share is the case
of `paused_lane_blocked` in `bench:statements`.

**The resume.** Of a lane that was paused only. It reads the keys of the blocked jobs of the lane (a scan of the
blocked jobs: a resume is rare). The concurrency limit keys are unblocked as far as they have room; the rate limit keys
get the timer of the runner of this process when it is started or draining (an unblock now, then the next ones while
blocked jobs are left), else one unblock, the rest left to the sweep. Then the runner of this process wakes, and the
hint goes to the others, whether this process can start the lane or not. With a connection, all this runs after its
commit, when the adapter can tell. Else (a raw client in a transaction) it runs at once, as an enqueue does: the runner
of this process re-probes until it sees the lane, the hint makes the others re-probe, and the unblocks run again 1 s
and 5 s later, after the commit can have happened.

**Schedules** have pauses of their own, not of a lane: see [Selecting schedules](#selecting-schedules).

### Bulk operations

`jobs.retry`, `jobs.rerun`, `jobs.cancel` and `jobs.remove` (`src/jobs_bulk.js`, SQL in `src/store/job_writes.js`)
run in one transaction: sqlane's own on a pool given as `connection` (the adapter's `poolTransaction`, READ
COMMITTED), or the caller's. `connection` is required: there is no fallback to the queue's pool, so a call never
writes outside the transaction its caller meant. `mode: 'batches'` is the exception: it takes no `connection` and
runs on the queue's pool, a transaction per batch.

1. **Read** the candidates, without a lock: the ids with their status and whether their payload exists, or the jobs of
   the filter. The ignored ids are decided here, and `ifIgnored: 'throw'` rejects before any lock.
2. **Lock** the rest by primary key, in id order (byte order: `ascii_bin`, `COLLATE "C"`), with the status checked
   again in the condition: in READ COMMITTED, a row changed meanwhile is evaluated again, and a row in another status is
   not locked. MySQL and MariaDB force the primary key, so the locks follow the id order. An id read but not locked
   changed meanwhile: it is ignored with its new status.
3. **Write**, guarded by the status in the condition (the rows are locked by step 2; the guard is a defense). A
   remove on MySQL and MariaDB deletes the payloads, addresses and progress of its jobs by id; on PostgreSQL, CTEs of
   the delete do it. PostgreSQL returns the changed ids; MySQL and MariaDB count the changed rows.
4. **Replies** of `cancel`, and of `remove` for `pending` and `blocked` jobs: between steps 2 and 3, the addresses of
   the locked jobs that hold one are locked and read; after step 3, the reply jobs are inserted
   ([Replies](#replies)). A remove does not update the address rows, which it deletes.
5. **After the commit** of a transaction that sqlane owns: the `cancelled` and `reply_not_added` events, the wakes and
   hints of the retried or rerun lanes and of the reply lanes, and the unblock of the concurrency limit keys of the
   cancelled or removed pending jobs. In the caller's transaction: no event, and the rest at the adapter's
   after-commit hook, else at once. A refused reply logs its warning at once, in either case.

A retry or a rerun is due at `GREATEST(now, MAX(held_until))` of the job's slots, so it does not start beside a
handler that may still run. A completed job too may keep the lingering slots of an earlier run (a stall, or a release
on close): its completion deletes only the slots of its own lock token. A rerun is the write of a `reset` retry, from
`completed` instead of `failed`. No operation touches the slots. Every statement that can run on a caller's connection
returns one-word column names, which a transform of postgres.js does not rename; id lists are an array parameter on
PostgreSQL and chunks of 500 on MySQL and MariaDB. `batches` walks the jobs of the filter in the order of `jobs.list`
over the index of `0008_job_list`, a transaction per batch of 1000, so each job is read at most once.

### Cleanup

Cleanup is built in, so you need no external cron job. Every 5 minutes, each process deletes the completed and failed
jobs whose retention has ended, with their payloads, reply addresses and progress. It deletes them in batches of 1000
with SKIP LOCKED, so the processes share the work. A deleted job adds no reply. `cleanup: false` turns it off.

### Connections

- `enqueue` uses the caller's connection or transaction, as do the writes of `sqlane.jobs` and `sqlane.lanes`, which
  require one (except `mode: 'batches'`). A connection is a pool, an ORM instance, or a client in a transaction, for
  every call that takes one: MySQL cannot detect a transaction safely, so sqlane does not check.
- All other queue work uses the adapter's pool, which should be small. `forwardReply` runs a short transaction on it
  per call, so the forwards of a runner's handlers count toward its size. The queue's transactions on this pool use
  `READ COMMITTED`. `schema.migrate()` also runs on a connection of this pool.
- **A lost connection does not end the process.** pg and mysql2 emit `error` on a connection that the server ends, and
  Node.js ends the process when nobody listens. The listener of a pg pool covers only its idle clients, and that of a
  mysql2 pool only the first error. So the adapter listens on each connection that it takes, until the connection is
  back in the pool; a lost one, or one whose `ROLLBACK` failed, is closed instead. The caller gets the first error, not
  that of the `ROLLBACK`. LISTEN starts again on a new client, once per second until it works.
- **Whose connection it is decides who listens.** sqlane adds no listener to a connection that the app passes, nor to
  the queue's pool: the app decides what to log. An ORM takes its own connections, and most of them listen. Drizzle 0.45
  does not, so the adapter runs its transactions on the pool under it. Kysely does not either, and hides the client: the
  app adds the listener to its pool ([Lost connections](adapters.md#lost-connections)).
- **postgres.js 3 writes to a lost connection.** Its `begin` rejects, but the callback goes on, and the next statement
  throws in a timer. In a transaction of its own, the adapter sends nothing after the loss, and does not tell postgres.js
  how the callback ended, so that it sends no `COMMIT` or `ROLLBACK`.
- Handlers use whatever connections they open. The `localMaxConcurrency` of the runner limits the running handlers of a process, so they
  cannot exhaust the app's pool.

### MariaDB

MariaDB speaks the MySQL protocol, so the app tells the adapter (`{ dialect: 'mariadb' }`, see
[Adapters](adapters.md#the-dialect-and-the-server-check)), and the first `start()` or `schema.migrate()` checks it
against `VERSION()`. MariaDB has SQL files of its own: `store/mariadb_*.js` and `schema/mariadb.js` are copies of the
MySQL files, changed where MariaDB differs. A change of the MySQL SQL must be made in the copies too.

- **Upserts.** MariaDB has no row alias (`INSERT … AS new`), so the upserts read the new values with `VALUES(column)`.
- **Locks of a claim.** MariaDB has no `FOR UPDATE OF`. A claim and the final writes read the payload with a subquery,
  not a join, so `FOR UPDATE` locks the job row only, as on MySQL. The payload that the claim statement did not see is
  read again, as on MySQL.
- **Snapshot isolation of the claim.** `innodb_snapshot_isolation` (10.11.8, 11.0.6, 11.1.5, 11.2.4, 11.4.2 and later,
  [InnoDB system variables](https://mariadb.com/docs/server/server-usage/storage-engines/innodb/innodb-system-variables#innodb_snapshot_isolation);
  ON by default from 11.6.2) fails a locking read of a row that the statement's read view does not see with
  `ER_CHECKREAD` (errno 1020). The payload subquery of the claim opens that view, so a job whose enqueue commits
  during the claim statement failed the whole claim: 37–50 % of the claims under heavy enqueues on 11.8. In the claim of
  jobs with global limits, the subquery of the paused lanes opens it, and a job that another process unblocks or blocks
  during the statement failed the claim. An unblock reads them too, in the statement that locks the blocked jobs, when
  the last probe of the process is older than its poll interval (a busy worker, a sweep, a process without a runner) or
  saw more than 50 paused lanes. The statements of both claims and of the unblocks start with
  `/*M!101108 SET STATEMENT innodb_snapshot_isolation = OFF FOR */`: the job is locked, its
  payload not seen and read again, as on 10.11 and MySQL. Older versions skip the versioned comment; a version from
  the gap (11.0.0–11.0.5, 11.1.0–11.1.4, 11.2.0–11.2.3, 11.3, 11.4.0–11.4.1) answers `ER_UNKNOWN_SYSTEM_VARIABLE`
  (1193), and the store runs the transaction again without the prefix, from then on (a debug log). The claim of jobs
  with global limits and the unblocks read no payload in that statement, and check the newest version of each job (its
  status, its due time, its key), so they see all that they must. The other locking reads do without the prefix. They
  have no consistent read in the same statement (`renewLeases`, `deleteExpiredJobs`), or lock their one row, by primary
  key, before the payload subquery opens the view (`lockJob` of `failJob`; the stall recovery reads no payload). Each
  statement of the READ COMMITTED queue transaction has a read view of its own, so no view from an earlier statement is
  open.
- **Writes by a list of ids.** On a small table, MariaDB scans the whole table for `WHERE id IN (…)` and waits for
  the rows that other claims hold: concurrent claims then deadlock. These writes force the primary key (or the index
  of the column) with `FORCE INDEX`. A `DELETE` takes index hints only in its multi-table form, so it uses that form.
- **Collation.** MariaDB 10.11 has no `utf8mb4_0900_bin`, so the tables use `utf8mb4_bin`.

## Guarantees

The table lists each guarantee, with its exact conditions, and the mechanism that keeps it. For users,
[How sqlane works](learn/how_sqlane_works.md#guarantees) lists them with the sections that explain them.

| Guarantee                                                                                                                                                                                                                          | Mechanism                                                                                                                                                                                                                |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A job exists only if the caller's transaction commits.                                                                                                                                                                             | The INSERT runs in the caller's transaction, so a connection must be in one.                                                                                                                                             |
| A job does not start before its data is visible.                                                                                                                                                                                   | Other connections see only committed rows.                                                                                                                                                                               |
| A committed job runs at least once.                                                                                                                                                                                                | Leases, stall recovery, and the release on close.                                                                                                                                                                        |
| Only the current owner saves the result of a job.                                                                                                                                                                                  | The claim uses SKIP LOCKED, and every write checks the `lock_token`.                                                                                                                                                     |
| A job with a `dedupeKey` is added once while its row exists.                                                                                                                                                                       | The primary key is `<lane>:<dedupeKey>`.                                                                                                                                                                                 |
| At most `max` jobs with a common key of a global limit run at the same time, unless a handler ignores its `signal` past the lease or `exitsBy`, or two claims race during a change of the max.                                     | The primary key `(key, slot)` of `sqlane_concurrency_slots`, the claim, and the linger of slots.                                                                                                                         |
| A job blocked on a key is due again once the key has room.                                                                                                                                                                         | The unblock after each release and after each claim that blocks, also of the other keys of its jobs, and the sweep of the stall recovery.                                                                                |
| Any window of length `per` sees at most `max + burst − 1` starts of a key of a global rate limit, counted by cost, while its jobs carry one setting of the key.                                                                    | The row of the key in `sqlane_rate_limits`, locked by the claim, whose `tat` moves in the transaction of the claim.                                                                                                      |
| A job blocked on a rate limit key is due again once the key allows its start.                                                                                                                                                      | The timer of the process that blocked it, and the sweep of the stall recovery (up to about 30 s later if that process stopped).                                                                                          |
| A job that fails for good adds its failure job, if the database accepts it.                                                                                                                                                        | The INSERT of the failure job runs in the transaction of the fail.                                                                                                                                                       |
| A job that ends while holding a reply address adds one reply job per end, if the database accepts it.                                                                                                                              | Each end locks the address with the job row, and inserts the reply job in the transaction of the end. A replayed end fails its `lock_token` check.                                                                       |
| A forward moves the reply address atomically with the next job.                                                                                                                                                                    | The next job's insert and the move commit in one transaction, after a lock of the job row by its lock token.                                                                                                             |
| In one runner with one slot and no other process on the lane's rows, between two starts of a fair group of a lane, every other group of the lane that was due gets one turn (a start, or a claim that fails or puts back its job). | The claim locks the oldest due jobs of the groups that `fair_groups.js` ranks (fewest running here, then the rotation from the last tie winner), and ranks them as `fill()` over the groups; a property test replays it. |
| A lost hint does not lose a job.                                                                                                                                                                                                   | Hints only wake processes, and the database keeps the jobs.                                                                                                                                                              |
| Each scheduled time adds at most one job, ever.                                                                                                                                                                                    | `last_slot_at` in `sqlane_schedules`, locked and moved in the transaction of the enqueue; the job id `<lane>:schedule:<key>:<time>`.                                                                                     |
| A scheduled time adds a job if a started process with the schedule is up within 1 minute after it, or, with `catchUp: 'latest'`, at a later fire within 1 day (the latest due time only).                                          | The timer of each process, the lock pass, `last_slot_at` and the coverage. If a fire rolls back and a later time of the schedule is decided first, the earlier time is lost.                                             |

## Observability

- **Logs.** sqlane writes internal diagnostics, such as probe errors and reconnects, to an injected pino-compatible
  logger. Without a logger, it writes no logs.
- **Events.** `onEvent(event)` receives the events of the job lifecycle. The event is a typed union, and its `type` is
  one of `claimed`, `completed`, `retried`, `failed`, `rate_limited`, `timed_out`, `stalled`, `released`,
  `lease_lost`, `failure_job_not_added`, `reply_not_added`, `cancelled`, `schedule_fired`, `schedule_job_not_added`
  and `error`. The app maps the events to its metrics. `schedule_fired` comes once per handled scheduled time in the
  cluster, from the process that handled it. `rate_limited` comes
  each time a handler's `RateLimitedError` makes its job wait. New event types may come in minor versions.
- **Progress.** `JobRecord.progress` shows the latest progress of a running job, and `jobs.list({ filter: { replyLane,
  status: 'running' } })` that of every running step of a client's requests.
- **Schedules.** `schedules.list()` and `get()` give the next and the latest handled time of each schedule, its last
  job, the streak of failures, and why runners do not fire it (`firingProblem`), from the table, for every process.
- **Gauges.** For each lane, `lanes.stats()` returns the number of pending, blocked, due, running, stuck, failed
  and completed jobs, and the age of the oldest due job. A stuck job is a `running` job with a `timed_out_at` time: it
  timed out, and its handler has not settled yet. A blocked job, on a full key or on a rate limit key, counts in
  `blocked`, not in `pending`; a job held back by a local rate limit stays pending. The failed and completed jobs count
  until cleanup deletes them. The count reads every row kept. These numbers support alerts such as "the queue is stuck".
  OpenTelemetry support may come later, as a separate package.
- **The start delay.** `JobInfo` and the `claimed` event carry the due time (`runAt`, the job's place in line) and the
  start time (`startedAt`) of a run, both from the database clock: the start delay is `startedAt − runAt`.
- **Keys.** `sqlane.jobs.keyStats()` lists the keys of the global limits with blocked jobs, or held or lingering slots,
  worst first, in one statement on the queue's pool. The blocked keys come from a loose scan of the index of the
  blocked jobs: one index entry per key (a recursive CTE on PostgreSQL; `GROUP BY status, blocked_on` with `MIN(run_at)`
  on MySQL and MariaDB). The slots are aggregated per key. The details of the keys of the page are scalar subqueries:
  the count of blocked jobs (stopped at 1000 by a probe with `OFFSET 1000`), the keys, maxes and rate settings of the
  head job, the job of the newest slot, and the debt of a rate limit key. The max of a key and the next start of a rate
  limit key are computed in JS from the head's stored settings, as the unblock computes them. No index of its own. The
  filters (`type`, and the `limit` filter by name) narrow the keys before they are ranked, so `top` and `truncated`
  count only the matching keys. The name filter compares the stored key:
  `k = <name> OR LEFT(k, <length + 1>) = '<name>:'`, with `@` first for a rate limit; no `LIKE`, whose `_` is a
  wildcard and may be in a name. A name has no `:` and starts with a letter, so it matches only the keys of its own
  limits. The filter narrows the rows ranked, not the scans.

## Supported versions

| Component        | Minimum                     | Why                                                                                                                              |
| ---------------- | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Node.js          | 22.12                       | Node 22, 24 and 26 in CI.                                                                                                        |
| MySQL            | 8.4 LTS                     | 8.0 reached end of life (April 2026). SKIP LOCKED, window functions, CTEs.                                                       |
| MariaDB          | 10.11 LTS                   | 10.6 reached end of life (July 2026). SKIP LOCKED, `JSON_TABLE`. 10.11 and 11.8 in CI.                                           |
| PostgreSQL       | 15                          | 14 reached end of life (November 2026).                                                                                          |
| Drivers and ORMs | See [Adapters](adapters.md) | `mysql2`, `mariadb` and `pg` are optional peer dependencies. They are drivers, not ORMs, and their major versions change rarely. |

The first `start()` or `schema.migrate()` checks the server's version, and on MySQL and MariaDB its `sql_mode`. An older
server is a `ConfigError`, unless the adapter gets `allowUnsupportedDbVersion: true`
([the server check](adapters.md#the-dialect-and-the-server-check)).

## Package layout

```text
@sqlane/core                      core: definitions, runner, dispatcher, SQL per dialect, migrations
@sqlane/core/adapter-mysql2       mysql2Adapter
@sqlane/core/adapter-pg           pgAdapter (with the NOTIFY hint)
@sqlane/core/adapter-postgres-js  postgresJsAdapter (with the NOTIFY hint)
@sqlane/core/adapter-knex         knexAdapter
@sqlane/core/adapter-kysely       kyselyAdapter
@sqlane/core/adapter-drizzle      drizzleAdapter (with the NOTIFY hint on PostgreSQL)
@sqlane/core/adapter-prisma       prismaAdapter
@sqlane/core/adapter-sequelize    sequelizeAdapter
@sqlane/core/adapter-typeorm      typeOrmAdapter
@sqlane/core/adapter-mikro-orm    mikroOrmAdapter
```

One repository, one package at its root: `@sqlane/core`, with the adapters as subpaths. Helper packages, if any, get a
repository of their own. `test/` holds the integration tests and the test databases (see
[the contributing guide](../CONTRIBUTING.md)).

The source files in `src/` have snake_case names. These are the main ones:

- `create_sqlane.js` is the facade of `@sqlane/core`: the database side (enqueue, jobs, schedules, schemas, the hint,
  the events) and a slot for the runner. `sqlane_internals.js` keeps its internals, for its runner only.
- `create_runner.js` is the facade of the runner of a process, over a sqlane. `mounts.js` checks and adds the mounts.
  `create_sqlane.js` imports none of the runner side: only `create_runner.js` does.
- `define_lane.js`, `define_handler.js` and `define_schedule.js` define the lanes, the handlers and the schedules.
- `registry.js` keeps the handled lanes: their handlers, weights and local limits, and the running counts by lane.
- `fair_share.js` shares the free slots between the lanes: `fill()`, `rankNames()`, `chooseRows()`, and `replayTie()` for the choices made in SQL.
- `define_concurrency_limit.js` defines the concurrency limits; `concurrency_keys.js` checks the global limits of a
  job at enqueue.
- `define_rate_limit.js` defines the rate limits; `rate_keys.js` checks the global rate limits of a job at enqueue;
  `gcra.js` holds the arithmetic of GCRA, `local_rates.js` the local rate limits, and `rate_wakes.js` the timer of the
  rate limit keys.
- `runner.js` implements the `start()`, `close()` and `drain()` of a runner, and connects these parts. `dispatcher.js` runs the
  dispatcher loop: the wakes, the probes and the claims. `job_runs.js` runs a claimed job and writes its result, and
  `failure_lanes.js` adds its failure job. `leases.js` renews the leases. `key_unblocks.js` unblocks the jobs blocked on
  keys, with the timer of the rate limit keys. `local_limits.js` holds the rooms of the local limits, and the wake timer
  of the local rate limits. `reprobes.js` re-probes after an enqueue. `maintenance.js` recovers stalled jobs, sweeps the
  slots and runs the cleanup. `turns.js` and `limit_turns.js` run the lanes with fair groups and global limits.
- `enqueue.js` implements `enqueue` and `enqueueMany`; `reply_to.js` checks their `replyTo`.
- `reply_payload.js` holds the reply sequence shared by the dialects ([Replies](#replies)) and builds the payload of a
  reply job; `store/*_replies.js` holds its SQL. `forward_reply.js` implements `forwardReply()`, and
  `forwarded_reply.js` registers the `ForwardedReply` values it makes. `progress.js` writes the progress of the runs;
  `store/*_progress.js` holds its SQL. `store/savepoint.js` runs a savepoint by SQL or by the driver.
- `hint_channel.js` sends and receives the hints.
- `migrations.js` implements `schema.migrate()`, `schema.rollback()` and `schema.drop()`; `schema_status.js` implements
  `schema.getMigrationStatus()` and `schema.findSchemaProblems()`; `version.js` reads the installed version and
  compares versions.
- `server_check.js` checks the server at the first `start()` or `schema.migrate()`: the database of `dialect`, its
  version, and the `sql_mode` of MySQL and MariaDB. `create_runner.js` checks the migrations at `start()` and
  `drain()`. `schema_error.js` turns a missing table, column or index (`transient_error.js` reads the driver's codes)
  into a `SchemaNotReadyError` for the calls of the API.
- `cron.js` parses cron expressions and finds their times, `time_zone.js` reads wall-clock times from `Intl`,
  `schedule_timing.js` checks timings and computes their times, `schedule.js` checks the fields of a schedule,
  `schedule_decision.js` decides a time (pure), `schedule_ids.js` reads `job.schedule` from a job id,
  `scheduler.js` runs the timer, the coverage stamps and the fires of the code-defined schedules, and
  `schedule_firing.js` the fires of the database-defined ones. `schedules_api.js` implements the writes of
  `sqlane.schedules` (`schedule_fields.js` checks their items, `schedule_changes.js` compares them),
  `schedules_bulk.js` and `schedule_targets.js` `pause`, `resume`, `remove`, `runNow` and `moveToLane`, and
  `store/schedule_reads.js` `get()` and `list()`; `store/schedule_*.js` holds their SQL, and `store/schedule_ends.js`
  the job ends.
- `global_pauses.js` implements the global pauses of `sqlane.lanes` and `lanes.stats()`; `store/pauses.js` holds their
  SQL, and the filter of the claims.
- `errors.js` defines the error classes.
- `store/` holds the SQL of each dialect behind one store interface.
- `schema/` holds the schema of each dialect, as tagged migrations, and `expected.js`, what they create.
- `adapters/` holds one adapter per driver or ORM, each a subpath of the package that exports only its factory and
  types. Their shared internals (`dialect.js`, `executors.js`, `knex_driver.js`, `adapter_types.js`) are in no subpath.

Small helper modules, such as `backoff.js`, `duration.js` and `payload.js`, complete the list.

## Testing

- **Unit tests** sit next to the code, in `src/**/*.test.js`. They cover the modules that need no database, such as
  backoff, durations, payloads, global limits, GCRA, defaults, option checks and the error classes. They also check the
  adapters and the runner with small stub objects instead of a database.
- **Type tests** in `test/types/` and the examples in `examples/` are type-checked in CI, so the public API cannot
  change by accident. The smoke test in `test/package_smoke` runs in CI against the packed package.
- **Integration tests** in `test/integration/` give most of the value. The same suite runs against MySQL 8.4,
  MariaDB 10.11 and 11.8, and PostgreSQL 15 and 18 in Docker. It covers enqueue, claims, final writes, the runner, migrations, hints, stats,
  schedules and each adapter.
- **DST oracle tests** check the cron search against a brute-force oracle, minute by minute, around every DST
  transition of 2026 in 10 zones, from random starts and along chains of slots. They also bound the work of each
  search.
- **Benchmarks** ([benchmarks](contributing/benchmarks.md)): CI checks the statements of the hot paths on each
  supported version (`pnpm bench:statements`). `pnpm bench:regression` compares the CPU cost of a change with `main`.
