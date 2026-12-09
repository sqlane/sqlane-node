# Schedules

A schedule adds a job to its lane at each scheduled time, with a stored payload: for
`timing: { cron: '0 8 * * *', timeZone: 'Asia/Kolkata' }`, 08:00 Kolkata time each day.

This page explains how schedules fire, what their jobs carry, and how to change them safely. The calls and their
options are in the [API reference](../api.md#sqlaneschedulescreate-and-createmany).

## Code-defined or database-defined

A lane has at most one schedule per key, of either kind:

| Kind             | Defined with                                                                                 | Changed by                                | Fired by the started runners that mount                                                            |
| ---------------- | -------------------------------------------------------------------------------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------- |
| code-defined     | [`defineSchedule`](../api.md#defineschedule)                                                 | a deploy                                  | the schedule definition                                                                            |
| database-defined | [`sqlane.schedules.create`](../api.md#sqlaneschedulescreate-and-createmany) and other writes | your app at run time, in its transactions | a handler of its lane, or [`defineDatabaseScheduleFiring`](../api.md#definedatabaseschedulefiring) |

Both kinds share the listing, the record type, the pauses and the rules below. No `sqlane.schedules` method needs a
runner.

**Example.** A digest that each user sets up, and a nightly cleanup in code:

```ts
import { createRunner, createSqlane, defineHandler, defineLane, defineSchedule } from '@sqlane/core';

export const sendDigest = defineLane<{ userId: number }>({ name: 'send_digest' });
export const purgeSessions = defineLane({ name: 'purge_sessions' });
export const purgeNightly = defineSchedule({ lane: purgeSessions, key: 'nightly', timing: { cron: '0 3 * * *' }, payload: {} });

// Web process: the schedule commits with the user, or not at all
await db.transaction(async (tx) => {
    await tx.insert(users).values({ id: 48213, email, timeZone: 'Asia/Kolkata' });
    const { nextScheduledAt } = await sqlane.schedules.create({
        connection: tx,
        schedule: {
            lane: sendDigest,
            key: 'user-48213',
            timing: { cron: '0 8 * * *', timeZone: 'Asia/Kolkata' },
            payload: { userId: 48213 }, // typed by the lane
            labels: { tenant: '812' },
        },
    });
});

// Worker: the handler of send_digest fires its database-defined schedules; purgeNightly is mounted
const runner = createRunner({ sqlane });
runner.mount([
    defineHandler({ lane: sendDigest, handler: async ({ payload, job }) => sendDigestEmail(payload.userId, job.schedule?.scheduledAt) }),
    defineHandler({ lane: purgeSessions, handler: async () => purgeExpiredSessions() }),
    purgeNightly,
]);
await runner.start();

// Later, from any process
const digest = { lane: sendDigest, key: 'user-48213' };
await sqlane.schedules.update({ connection: db, schedule: { ...digest, timing: { cron: '30 18 * * *', timeZone: 'Asia/Kolkata' } } });
await sqlane.schedules.pause({ connection: db, schedule: digest, reason: 'holiday' });
await sqlane.schedules.remove({ connection: db, schedule: digest });
```

### Code-defined and database-defined together

- **One listing.** `list()` returns both kinds; `definedIn` tells them apart.
- **One key per lane.** `create` of a code-defined schedule's key throws `ScheduleAlreadyExistsError`
  (`definedIn: 'code'`); `upsert` and `update` throw `ScheduleDefinedInCodeError`; `upsertMany` and `updateMany`
  report `'defined_in_code'`; `moveToLane` skips it; `remove` needs `allowCodeDefined`. `pause`, `resume`, `runNow` and
  `get` work on both kinds.
- **The same lane and key in code and in data.** Whichever is stored first keeps it. A runner that mounts a
  code-defined schedule whose lane and key belong to a database-defined one does not fire it, and emits an `error`
  event (`'schedule_defined_in_database'`).
- **A code-defined schedule is stored** when a started runner first mounts it: from then on `get`, `list`, `pause` and
  `runNow` find it. Before, a pause finds nothing. Each runner fires its own mounted definition, and writes it to the
  schedule when it differs: during a rolling deploy that changes it, the record shows the definition of the runner
  that wrote last, and each scheduled time still adds one job. A new spelling of the same timing, such as `MON-FRI`
  for `1-5`, is no change.
- **Removed from code.** It stops firing; its row stays, with its pauses and history, and shows
  `firingProblem: 'no_runner'` after 2 minutes, unless paused. A new `key` makes a new schedule. Pause it before the
  deploy that drops it, and remove it after, with `allowCodeDefined: true`.

## The calls of `sqlane.schedules`

| Method                      | Acts on                                                        | A named schedule that does not exist                                  |
| --------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------- |
| `create`, `createMany`      | database-defined                                               | created                                                               |
| `upsert`, `upsertMany`      | database-defined                                               | created                                                               |
| `update`, `updateMany`      | database-defined                                               | `ScheduleNotFoundError`, or `'not_found'` with `ifNotFound: 'report'` |
| `pause`, `resume`, `remove` | both (`remove` of a code-defined one needs `allowCodeDefined`) | as `update`; `matching` selects what exists                           |
| `runNow`                    | both                                                           | `ScheduleNotFoundError`                                               |
| `moveToLane`                | database-defined                                               | nothing moved                                                         |
| `get`, `list`               | both                                                           | `null`; not listed                                                    |

- **One object of named parameters** per call, as the writes of `sqlane.jobs` and `sqlane.lanes`. An unknown
  parameter, or an argument after the object, is an `InvalidParamsError`; `undefined` counts as absent.
- **`connection` is required in every write.** A client in your transaction (Drizzle `tx`, Kysely `trx`, a `pg`
  client after `BEGIN`): the write commits with it, and a rollback leaves no trace. A pool or an ORM instance outside a
  transaction: sqlane's own short transaction. `mode: 'batches'` takes no `connection`: it runs on sqlane's own pool.
- **A schedule is `{ lane, key }`** in every call, with a lane definition or a lane name. A schedule definition from
  `defineSchedule` counts as its `{ lane, key }`. A lane definition types `payload`; a lane name gives `JsonValue`.
- **Reads** (`get`, `list`) use sqlane's pool, outside your transactions: they see your writes after your commit.
  Inside the transaction, use the write's result (`nextScheduledAt`).
- **A refused call writes nothing**, and your transaction stays usable.

## Who fires what

- Of all the started runners that fire a schedule, exactly one adds the job of each scheduled time. Without a started
  runner, nothing fires.
- **The lane and key name a schedule** in every process on the database: two services that mount schedules of one
  lane need different keys.
- **What a runner fires is what it mounts.** A process without a runner, such as a web process, creates, changes,
  pauses and removes the schedules of any lane, and fires none.
- **No restart.** A runner sees a new or changed database-defined schedule at its next poll, or at once when the
  commit wakes it (PostgreSQL `notify`, or a [hint](../api.md#hint)).
- **Job options** (attempts, retention, limits, fair group) come from the lane definition of the runner that adds the
  job.
- **A lane that no runner fires** keeps its schedules as they are: never deleted, never in the way of other
  schedules. They show [`firingProblem`](../api.md#schedulerecord) `no_runner`.
- **Lanes whose workers scale to zero.** Mount
  [`defineDatabaseScheduleFiring({ lane })`](../api.md#definedatabaseschedulefiring) in a service that stays up: the
  jobs wait as pending until a worker comes.

## Jobs added by a schedule

A schedule's job is an ordinary job of its lane. The handler's `job`, [`JobRecord`](../api.md#jobrecord-and-joberror)
and the job [events](../api.md#events) have `schedule`, a `JobSchedule`, or `null` for other jobs:

| Field         | Type                              | Description                                                                            |
| ------------- | --------------------------------- | -------------------------------------------------------------------------------------- |
| `key`         | `string`                          | The schedule's key. Its lane is the job's lane.                                        |
| `scheduledAt` | `Date`                            | The scheduled time the job is for, also when late; for `runNow`, the time of the call. |
| `addedBy`     | `'scheduled_time'` \| `'run_now'` | Who added it.                                                                          |

- **Payload.** The schedule's payload when the job was added. sqlane does not check it against the lane's type at run
  time.
- **Stale work.** A handler that must not do stale work compares `job.schedule.scheduledAt` with the clock.
- **Job id** `<lane>:schedule:<key>:<scheduled time>`, such as
  `build_report:schedule:nightly:2026-11-11T02:00:00.000Z`. [`sqlane.enqueue`](../api.md#sqlaneenqueue) rejects a dedupe
  key that starts with `schedule:`, with `InvalidParamsError`.
- **A schedule's jobs**: `jobs.list({ filter: { lane, scheduleKey } })`. **A job's schedule**:
  `sqlane.schedules.get({ schedule: { lane: job.lane, key: job.schedule.key } })`.
- Each handled time emits a `schedule_fired` [event](../api.md#events), with `late` and `jobId`, in the process that
  handled it.

## Timing: cron or interval

| Form                                  | Means                                                                                                              |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `{ cron: string, timeZone?: string }` | Wall-clock times: a 5-field cron, read on the clock of `timeZone` (default `'UTC'`). Daylight saving time applies. |
| `{ every: Duration }`                 | Elapsed time: an interval from `'1s'` to `'1d'`. No time zone: daylight saving time never changes it.              |

- **`every` of a database-defined schedule** counts from the write that set it: a monitor created at 10:03:12 with
  `every: '1m'` gets its first job at 10:04:12, then one every minute. A write that changes `every` counts again from
  that write; restating the same `every` keeps the count.
- **`every` of a code-defined schedule** counts from 1970-01-01 00:00 UTC, the same in every process and release:
  `'6h'` fires at 00:00, 06:00, 12:00 and 18:00 UTC. For a local time of day, use `cron`.
- **One value.** A write that gives `timing` replaces it whole: to move a user to another zone, give the cron with the
  new `timeZone`.
- **`timeZone`** is an IANA name, case-insensitive, stored in IANA case: `asia/kolkata` as `Asia/Kolkata`. An alias
  such as `US/Pacific` is stored as given and gives the times of `America/Los_Angeles`.

A [`ScheduleRecord`](../api.md#schedulerecord) gives the timing back as a `StoredScheduleTiming`.

### Cron syntax

A cron expression has 5 fields, separated by spaces or tabs:

| Field        | Values | Names                                 |
| ------------ | ------ | ------------------------------------- |
| minute       | 0–59   |                                       |
| hour         | 0–23   |                                       |
| day of month | 1–31   |                                       |
| month        | 1–12   | `JAN`–`DEC`                           |
| day of week  | 0–7    | `SUN`–`SAT`; both 0 and 7 mean Sunday |

Each field is one item or a comma list of items, such as `0,30`. Names are case-insensitive.

| Item    | Meaning                                 | Example in the minute field |
| ------- | --------------------------------------- | --------------------------- |
| `*`     | Every value.                            | every minute                |
| `n`     | One value.                              | `5`: minute 5               |
| `a-b`   | A range.                                | `0-10`                      |
| `*/s`   | Every `s`-th value from the first one.  | `*/15`: 0, 15, 30, 45       |
| `a-b/s` | Every `s`-th value of the range.        | `0-30/10`: 0, 10, 20, 30    |
| `a/s`   | Every `s`-th value from `a` to the end. | `10/20`: 10, 30, 50         |

- **Day of week steps.** `*` and `a/s` count over 0–6: `1/2` is Monday, Wednesday and Friday.
- **Two day fields.** When both are restricted, a day matches if either one matches: `0 9 1 * MON` fires on the 1st
  and on every Monday. A field that starts with `*`, such as `*/2`, is not restricted; then both must match.
- **Macros** (case-insensitive): `@yearly` and `@annually` (`0 0 1 1 *`), `@monthly` (`0 0 1 * *`), `@weekly`
  (`0 0 * * 0`), `@daily` and `@midnight` (`0 0 * * *`), `@hourly` (`0 * * * *`).
- **Not supported**: a seconds field (use `every`), `L`, `W`, `#`, `?`, `H`, other macros such as `@reboot`, more
  than 256 characters, and a cron that never fires in the next 50 years, such as `'0 0 30 2 *'`.

## Time zone (timezone) and daylight saving time

On a day when the clocks change:

- A cron with an hour field of `*`, `0-23` or `*/1` follows elapsed time: no job in the skipped hour, two in a
  repeated hour.
- Any other cron fires once for each matching wall time: in the skipped hour, when the gap ends; in the repeated hour,
  at its first pass.
- `every` is elapsed time: daylight saving time never changes it.

In `'Europe/Berlin'`, 2026: on 29 March, 02:00 jumps to 03:00; on 25 October, 03:00 goes back to 02:00.

| `cron`       | 29 March                         | 25 October                            |
| ------------ | -------------------------------- | ------------------------------------- |
| `30 2 * * *` | Once, at 03:00 CEST (01:00 UTC). | Once, at the first 02:30 (00:30 UTC). |
| `30 * * * *` | No 02:30 that day.               | Twice: at 00:30 UTC and 01:30 UTC.    |

Zones with 30-minute shifts, such as `Australia/Lord_Howe`, follow the same rules.

## On time, late and catch-up

The database clock decides. A schedule's **due time** is its scheduled time plus its [jitter](#jitter) offset. A job
added more than 1 minute after its due time is **late**: `late: true` in `schedule_fired` and in `lastJob`, whatever
the cause (a backlog, a transaction that held the schedule, runners down).

- **No job is dropped for a backlog.** A runner adds each job at its due time, or as soon as it gets to it: 200,000
  digests due at 08:00 take a while.
- **Never a burst.** When several times of one schedule passed before a runner could add its job, the runner adds one
  job, for the latest of them. Times at or before `lastScheduledAt`, or before the schedule was created or last
  resumed, never get a job.
- **Catch-up** decides only about the times that passed while no runner fired the schedule (none fired it from
  1 minute after the time until the next runner): all down, scaled to zero, or none for the lane.

    | `catchUp`            | When a runner fires the schedule again                                                                           |
    | -------------------- | ---------------------------------------------------------------------------------------------------------------- |
    | `'latest'` (default) | One job, at once, for the latest of those times, if it is at most 1 day old. It is late. Earlier ones never run. |
    | `'none'`             | No job for them. The next job is at the next scheduled time.                                                     |

<details>
<summary>Examples of catch-up</summary>

| Timing              | No runner from                  | `'latest'`                                                                   | `'none'`                 |
| ------------------- | ------------------------------- | ---------------------------------------------------------------------------- | ------------------------ |
| `cron: '0 3 * * *'` | 02:00 to 09:00                  | One job at 09:00 for 03:00, late.                                            | Next: tomorrow 03:00.    |
| `cron: '0 3 * * *'` | Monday 02:00 to Thursday 09:00  | One job at Thursday 09:00 for Thursday 03:00. Monday to Wednesday never run. | Next: Friday 03:00.      |
| `cron: '0 3 * * *'` | Monday 02:00 to Thursday 02:00  | One job at Thursday 02:00 for Wednesday 03:00 (23 h old), late.              | Next: Thursday 03:00.    |
| `cron: '0 3 * * 1'` | Monday 02:00 to Wednesday 09:00 | None: the latest missed time, Monday 03:00, is over 1 day old.               | Next: next Monday 03:00. |
| `every: '1m'`       | 3 hours                         | One job for the latest minute.                                               | Next minute.             |

</details>

### First scheduled time

The first scheduled time is the first one after the write, by the database clock at the write, not at the commit.
`nextScheduledAt` in the write's result shows it inside your transaction. A time that passes before your commit gets
its job right after the commit; it is late if that is over 1 minute after its due time. Schedules written in one call
start together: give them a `jitter` to spread them.

### Jitter

Each job is added a fixed offset after its scheduled time: below `jitter`, set by the key, the same in every process
and for every time of the schedule. Many schedules on the same times spread out; one schedule keeps a steady spacing.
The offset is in whole seconds from a `jitter` of 1 second, and below the gap to the next scheduled time. `jitter` is
at most `'1d'`, and at most `every`. 200,000 digests at `0 8 * * *` with `jitter: '10m'` add about 330 jobs per second
instead of all at 08:00. `job.schedule.scheduledAt` and `nextScheduledAt` stay the scheduled time.

### The database clock

The database clock decides when a time is due and what a write's first time is. A runner whose clock is over
5 seconds off logs a warning, at most once every 10 minutes.

## Pause, resume and overlap

### Pause and resume

A paused schedule adds no job, has `nextScheduledAt: null` and is never overdue. Its pauses are a set of reasons: it
stays paused until the last reason is resumed. A resume adds no backlog, whatever `catchUp` says: after a pause from
Monday to Friday 10:00, a daily 08:00 schedule's next job is Saturday 08:00. A timing changed during a pause applies
from the resume. The jobs that the schedule already added still run: to hold them, use
[`lanes.pauseGlobally`](../api.md#sqlanelanespauseglobally-and-resumeglobally).

### Overlap

- **`'allow'`** (the default): jobs of one schedule may run at once.
- **`'prevent'`**: a scheduled time adds no job while a job of the schedule (a `runNow` job included) is `pending`
  (also while it waits for a retry), `blocked` or `running`. The time counts as handled: its `schedule_fired` event has
  `jobId: null`. A job cancelled, removed, completed or failed for good frees the schedule; a retry of a failed job
  holds it again.
- To queue the jobs instead, give the lane a global concurrency limit with a `max` of 1.

## Change a schedule

| A write changes                           | Next scheduled time                                                                       | Jobs already added                       | Pauses, history, `createdAt`                           |
| ----------------------------------------- | ----------------------------------------------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------ |
| `timing`                                  | The first time of the new timing after the write. Times of the old timing never run late. | Untouched: they keep their payload, run. | Kept                                                   |
| `payload`, `labels`, `catchUp`, `overlap` | Unchanged                                                                                 | Untouched: they keep the old payload.    | Kept                                                   |
| `jitter`                                  | Unchanged; its due time moves by the new offset                                           | Untouched                                | Kept                                                   |
| nothing (equal values)                    | Unchanged. Nothing written: `'unchanged'`                                                 | Untouched                                | Kept                                                   |
| `remove`, then `create` of the key        | A new schedule: the first time after the write                                            | Untouched                                | New: no pauses, `lastJob: null`, `failedJobsInARow: 0` |

At 12:00, a daily 18:00 changed to 11:00 gets no job today: its next time is 11:00 tomorrow. Changed to 18:30, its
next time is 18:30 today. A job of the old timing that is running finishes. A removed and created schedule never adds
a second job for a time that already had one.

### Labels

`labels` are names with string values, such as `{ tenant: '812', plan: 'pro' }`. `list`, `pause`, `resume` and
`remove` select by them, across lanes: every schedule of a tenant.

- At most 16. A name has 1 to 64 characters: a letter, then letters, digits, `_`, `.` or `-`. A value has 1 to 128
  characters, without control characters.
- A write that gives `labels` replaces them all; `labels: {}` removes them all. A write without `labels` keeps them.

### Concurrent writers

- **A runner and a write.** A runner that adds a job reads the payload under a lock of the schedule. If your
  transaction wrote the schedule first, the runner tries again about 1 s later, until your commit or rollback: the job
  gets what you committed. If the runner was first, your write waits a few milliseconds: that job has the old values,
  the next one the new. A job never mixes the two. Keep the transactions that write schedules short: the job waits for
  them.
- **Two writes of one schedule.** The second waits for the first transaction. Two `create`s: the second throws
  `ScheduleAlreadyExistsError` (or keeps the schedule), or creates it if the first rolled back. Two `upsert`s or
  `update`s: both succeed, and the last commit wins.
- **The last commit wins, also when it is stale.** `payload` is replaced whole, never merged, and sqlane compares no
  versions. A nightly sync that read a user's settings before the user changed them writes the old values back. Build
  each write from your own rows, read with a lock in the same transaction:

    ```ts
    await db.transaction(async (tx) => {
        const [config] = await tx.select().from(reportConfigs).where(eq(reportConfigs.id, 77)).for('update');
        await sqlane.schedules.update({ connection: tx, schedule: { ...toReport(config) } });
    });
    ```

    Every writer of that schedule (a user's edit, a sync, a migration) then waits on your row. Do not build a payload
    from `get()` and write it back: `get` reads outside your transaction, so an edit in between is lost.

## Deploys

- **Releases side by side.** A database-defined schedule fires in every runner that handles its lane, old release or
  new, with that runner's lane definition and handler. If the old release's handler cannot take a new payload, use a
  new lane, or create the schedules paused until the rollout is done (see
  [Move a code-defined schedule to data](#move-a-code-defined-schedule-to-data)).
- **A lane renamed.** Mount handlers of both names, [`moveToLane`](../api.md#sqlaneschedulesmovetolane) after the
  rollout, and drop the old handler once its jobs are done. **A lane deleted.** Its schedules show `no_runner`: remove
  them with `matching: { lane: 'old_name' }`.
- **A payload type changed.** sqlane neither checks nor changes stored payloads: rewrite them with `updateMany` from
  your rows, and let the handlers default a missing field.
- **A timing that a later version writes.** A runner leaves a schedule whose timing it cannot read to the runners of
  the version that wrote it, and logs a warning. Its record shows the timing as unknown.

## Failures and visibility

| What happened                     | Where you see it                                                             | Event                                            |
| --------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------ |
| The job ran and failed for good   | `lastJob.status: 'failed'`, `lastJob.error`, `failedJobsInARow`              | `failed`, with `schedule` and `failedJobsInARow` |
| sqlane refused the schedule's job | `firingProblem.reason: 'job_not_added'`, with `error`; a growing `overdueMs` | `schedule_job_not_added`                         |
| No runner fires the schedule      | `firingProblem.reason: 'no_runner'`; a growing `overdueMs`                   | none: poll `list`                                |
| The runners are behind            | `overdueMs` over a few seconds; late jobs                                    | `schedule_fired` with `late: true`               |

sqlane does not know which lanes your code defines: it sees which lanes the started runners fire. Two cases show
`no_runner`:

| Case                                                           | `lastRunnerSeenAt`                                  | What to do                                                                                                                          |
| -------------------------------------------------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| The lane's service is scaled to zero, or all its pods are down | Recent: minutes or hours ago                        | Nothing: when a runner comes back, `catchUp` decides. Or mount `defineDatabaseScheduleFiring({ lane })` in a service that stays up. |
| No code handles the lane (renamed, deleted, a typo)            | `null`, or older than your longest planned downtime | `moveToLane`, or `remove` with `matching: { lane: 'old_name' }`.                                                                    |

## Bulk sizes

| Call                                                      | Per call                  | Transaction                                                      |
| --------------------------------------------------------- | ------------------------- | ---------------------------------------------------------------- |
| `createMany`, `upsertMany`, `updateMany`                  | 1 to 1000 items, one lane | All or nothing: yours, or sqlane's own. A few statements in all. |
| `pause`, `resume`, `remove` with `schedules`              | 1 to 1000                 | All or nothing.                                                  |
| `pause`, `resume`, `remove` with `matching`; `moveToLane` | no limit                  | `'atomic'`: one; `'batches'`: one per 1000 schedules.            |
| `list`                                                    | 1 to 1000 per page        | A read.                                                          |

To write 52,000 schedules, loop over chunks of 1000, each in its own transaction (pass `db`) or all in yours. With a
transaction per chunk, an error leaves the earlier chunks written: `upsertMany`, or `createMany` with
`ifExists: 'keep'`, makes the loop safe to run again. With `matching`, `'atomic'` locks every match until its commit:
use `'batches'` beyond about 10,000 schedules.

## Guarantees and limits

### Guarantees

- Each scheduled time adds at most one job, across processes, restarts, deploys, moves and job cleanup. `runNow` adds
  extra jobs, never the job of a scheduled time.
- A scheduled time gets its job when a runner fires the schedule at or after it, unless a later time of the schedule
  supersedes it, `overlap: 'prevent'` drops it, or it passed while no runner fired the schedule: then `catchUp`
  decides.
- Every write joins the transaction you pass: a rollback leaves no trace, and brings a removed schedule back with its
  pauses and next scheduled time.
- After the commit of a remove or a pause, no runner adds a job of those schedules, except one it was adding at that
  moment: the remove or pause waits for it.
- The schedules of a lane that no runner fires never block or delete other schedules.
- The job then runs at least once, as every job does. See [Job lifecycle](job_lifecycle.md).

### Limits

- **`moveToLane` and the jobs already added.** They stay in the old lane, with their run. After the move,
  `overlap: 'prevent'` sees only the jobs of the new lane, and the end of a job of the old lane changes neither
  `lastJob` nor `failedJobsInARow` of the moved schedule: `lastJob` shows `'removed'` once that job is deleted.
- **`moveToLane` and a `create` of the same key.** A key created in the target lane while the move runs fails the move
  with the database's duplicate key error. Run the move again: it skips that key.
- **No start time, no timed resume.** A schedule's first time is the first of its timing after the write, and a pause
  lasts until a `resume`. For "first run at 09:00" or "resume on 10 January", enqueue a job with `runAt` whose handler
  creates or resumes the schedule.
- **`list` cost.** A page reads about `limit` schedules, whatever the filter, at a million schedules, except where
  [`list`](../api.md#sqlanescheduleslist) says otherwise.

<details>
<summary>MariaDB 11.8 and your REPEATABLE READ transaction</summary>

A write of `sqlane.schedules` in your transaction fails with
`ER_CHECKREAD` (1020, "Record has changed since last read") when another transaction changed one of its schedules
after your transaction's first read. The most common cause is a runner: a fire of the schedule (its next time and
last scheduled time) or the end of its job (`lastJob`, `failedJobsInARow`) changes the row, with no other writer of
yours. A concurrent sync or edit does too. MariaDB 11.8 turns `innodb_snapshot_isolation` on by default, and it
checks only REPEATABLE READ. Run your transactions that write schedules in READ COMMITTED (sqlane's own
transactions on a pool always do), or retry the transaction, as after a deadlock.

</details>

## Recipes

The recipes share these definitions. Your app provides the modules of the first lines: a Drizzle instance, its tables,
your sqlane instance (created with the `onEvent` of [Alerting](#alerting)) and runner, an Express app and a pager.

```ts
import { defineHandler, defineLane, defineSchedule, ScheduleNotFoundError, type SqlaneEvent } from '@sqlane/core';
import { and, asc, eq, gt, inArray } from 'drizzle-orm';
import { db } from './db';
import { notificationSettings, reportConfigs, subscriptions, tenants } from './schema';
import { billingRunner, sqlane } from './queue';
import { app } from './http';
import { page } from './pager';

// Items in arrays of at most `size`: the bulk calls take 1 to 1000
const chunks = <T>(items: T[], size: number) =>
    Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size));

export const sendDigest = defineLane<{ userId: number }>({ name: 'send_digest' });
export const buildReport = defineLane<{ reportConfigId: number; format: 'pdf' | 'csv'; recipients: string[] }>({
    name: 'build_report',
});

// weekday_mask: bit 0 = Sunday … bit 6 = Saturday, to a cron day-of-week list such as '1,3,5'
const maskToCronDays = (mask: number) => [0, 1, 2, 3, 4, 5, 6].filter((day) => mask & (1 << day)).join(',') || '*';

// One builder per kind of schedule. Each write states every setting that the app owns: upsert keeps a setting that
// a write omits, so a sync never leaves an old value behind.
export const toDigest = (row: typeof notificationSettings.$inferSelect) => ({
    lane: sendDigest,
    key: `user-${row.userId}`,
    timing: { cron: `${row.minute} ${row.hour} * * ${maskToCronDays(row.weekdayMask)}`, timeZone: row.timeZone },
    payload: { userId: row.userId },
    labels: { tenant: String(row.tenantId), kind: 'digest' },
    catchUp: 'latest',
    overlap: 'allow',
    jitter: null,
}) as const;
export const toReport = (config: typeof reportConfigs.$inferSelect) => ({
    lane: buildReport,
    key: `report-config-${config.id}`,
    timing: { cron: `0 ${config.hour} * * ${config.weekday}`, timeZone: config.timeZone },
    payload: { reportConfigId: config.id, format: config.format, recipients: config.recipients },
    labels: { tenant: String(config.tenantId) },
});
```

### Delete or pause with the owner

```ts
// A tenant closes its account: every schedule of the tenant, of any lane; their waiting jobs cancelled
await db.transaction(async (tx) => {
    await tx.delete(tenants).where(eq(tenants.id, 812));
    await sqlane.schedules.remove({ connection: tx, matching: { labels: { tenant: '812' } }, cancelWaitingJobs: true });
});

// A user deletes a report config that may have no schedule
await db.transaction(async (tx) => {
    await tx.delete(reportConfigs).where(eq(reportConfigs.id, 17));
    await sqlane.schedules.remove({
        connection: tx,
        schedule: { lane: buildReport, key: 'report-config-17' },
        ifNotFound: 'report',
    });
});

// A payment fails: pause every schedule of the tenant with the change of the subscription; resume on payment
await db.transaction(async (tx) => {
    await tx.update(subscriptions).set({ status: 'past_due' }).where(eq(subscriptions.tenantId, 812));
    await sqlane.schedules.pause({ connection: tx, matching: { labels: { tenant: '812' } }, reason: 'past_due' });
});

// A schedule created while the tenant is past due: created and paused in one transaction
await db.transaction(async (tx) => {
    const [tenant] = await tx.select().from(subscriptions).where(eq(subscriptions.tenantId, 812)).for('share');
    const [config] = await tx.insert(reportConfigs)
        .values({ tenantId: 812, hour: 7, weekday: 1, timeZone: 'America/Chicago', format: 'pdf', recipients: [] })
        .returning();
    const schedule = toReport(config);
    await sqlane.schedules.create({ connection: tx, schedule });
    if (tenant.status === 'past_due') {
        await sqlane.schedules.pause({
            connection: tx,
            schedule: { lane: schedule.lane, key: schedule.key },
            reason: 'past_due',
        });
    }
});
```

A pause with `matching` selects the schedules that exist when it runs: a schedule created later starts unpaused, as
in the last transaction above. To clear a pause, resume each of its reasons.

### Sync from a settings table

Make each user's digest match `notification_settings`, and remove the digests whose
row is gone or disabled. Pauses and unchanged schedules stay untouched, and memory stays at one page.

```ts
export async function syncDigests() {
    // 1. Upsert the enabled rows and remove the disabled ones: 1000 rows per transaction, the rows locked
    let afterUserId = 0;
    for (;;) {
        const rows = await db.transaction(async (tx) => {
            const page = await tx.select().from(notificationSettings)
                .where(gt(notificationSettings.userId, afterUserId))
                .orderBy(asc(notificationSettings.userId)).limit(1000).for('share');
            const enabled = page.filter((row) => row.enabled);
            const disabled = page.filter((row) => !row.enabled);
            if (enabled.length) await sqlane.schedules.upsertMany({ connection: tx, schedules: enabled.map(toDigest) });
            if (disabled.length) {
                await sqlane.schedules.remove({
                    connection: tx,
                    schedules: disabled.map((row) => ({ lane: sendDigest, key: `user-${row.userId}` })),
                    ifNotFound: 'report',
                });
            }
            return page;
        });
        if (rows.length === 0) break;
        afterUserId = rows.at(-1)!.userId;
    }

    // 2. Orphans: digests whose row is gone. Page the lane's database-defined schedules, and remove those without a
    //    row, checked under a lock: a user who enables the digest at that moment keeps it.
    let params: ScheduleListParams<typeof sendDigest> = {
        filter: { lane: sendDigest, definedIn: 'database' },
        pageSize: 1000,
    };
    for (;;) {
        const page = await sqlane.schedules.list(params);
        // Only the keys that this sync writes: a schedule created by hand in this lane stays
        const digests = page.schedules.filter((schedule) => /^user-\d+$/.test(schedule.key));
        await db.transaction(async (tx) => {
            const userIds = digests.map((schedule) => Number(schedule.key.slice('user-'.length)));
            const alive = new Set(userIds.length === 0 ? [] : (await tx.select({ userId: notificationSettings.userId })
                .from(notificationSettings).where(inArray(notificationSettings.userId, userIds)).for('share'))
                .map((row) => `user-${row.userId}`));
            const orphans = digests.filter((schedule) => !alive.has(schedule.key));
            if (orphans.length) {
                await sqlane.schedules.remove({
                    connection: tx,
                    schedules: orphans.map(({ lane, key }) => ({ lane, key })),
                    ifNotFound: 'report',
                });
            }
        });
        if (page.nextCursor === null) break;
        params = { ...params, cursor: page.nextCursor };
    }
}
```

- It touches only `send_digest`, and only database-defined schedules: reports and code-defined schedules are safe.
- A user's edit locks the settings row `for('update')` and writes the schedule in the same transaction: the sync waits
  for it, then reads the new row. Two syncs at once write the same values.
- A remove while you page by `'laneAndKey'` never skips or repeats a schedule.
- On MariaDB 11.8, run the sync's transactions in READ COMMITTED, or run one sync at a time and run a transaction
  again when it fails with `ER_CHECKREAD`, as after a deadlock (see [Limits](#limits)). In REPEATABLE READ, two syncs
  at once ran 884 of their 2000 transactions again at a million schedules
  ([Benchmarks](../contributing/benchmarks.md#scale)).
- [Benchmarks](../contributing/benchmarks.md#scale) has its cost at a million schedules.

### Move a code-defined schedule to data

A global hourly `sync_billing` becomes one schedule per tenant, during a
rolling deploy, with no hour synced twice and none missed.

```ts
// The lane of the global hourly sync and its handler, already in production
export const syncBilling = defineLane({ name: 'sync_billing' });
export const syncBillingHandler = defineHandler({ lane: syncBilling, handler: () => syncAllTenants() }); // your code
export const syncTenantBilling = defineLane<{ tenantId: number }>({ name: 'sync_tenant_billing' });
export const syncTenantBillingHandler = defineHandler({ lane: syncTenantBilling, handler: ({ payload }) => syncTenant(payload.tenantId) });
export const billingHourly = defineSchedule({ lane: syncBilling, key: 'hourly', timing: { cron: '0 * * * *' }, payload: {} });
export const billingCutover = defineLane({ name: 'billing_cutover' });
export const billingCutoverHandler = defineHandler({
    lane: billingCutover,
    handler: () => db.transaction(async (tx) => {
        await sqlane.schedules.pause({ connection: tx, schedule: billingHourly, reason: 'replaced' });
        await sqlane.schedules.resume({ connection: tx, matching: { lane: syncTenantBilling }, reason: 'cutover' });
    }),
});

// Release N still mounts billingHourly, and adds the new lanes' handlers
billingRunner.mount([syncBillingHandler, syncTenantBillingHandler, billingCutoverHandler, billingHourly]);

// 1. During the rollout: create the schedules of the tenants, paused
const allTenants = await db.select().from(tenants);
for (const chunk of chunks(allTenants, 1000)) {
    const schedules = chunk.map((tenant) => ({
        lane: syncTenantBilling,
        key: `tenant-${tenant.id}`,
        timing: { cron: `${tenant.billingMinute} * * * *` },
        payload: { tenantId: tenant.id },
        labels: { tenant: String(tenant.id) },
    }));
    await db.transaction(async (tx) => {
        await sqlane.schedules.createMany({ connection: tx, ifExists: 'keep', schedules });
        await sqlane.schedules.pause({
            connection: tx,
            schedules: schedules.map(({ lane, key }) => ({ lane, key })),
            reason: 'cutover',
        });
    });
}

// 2. After the rollout: switch in one transaction, at the end of an hour
await sqlane.enqueue({ connection: db, lane: billingCutover, payload: {}, runAt: new Date('2026-12-07T10:59:30Z') });

// 3. After release N+1, which no longer mounts billingHourly
await sqlane.schedules.remove({ connection: db, schedule: billingHourly, allowCodeDefined: true });
```

10:00 ran once, globally; 11:00 does not run globally; each tenant's first job is at its minute in 11:xx, as a resume
starts from the resume. Every runner, old release or new, obeys the pause of step 2.

### Admin UI: list, inspect, run now

`runNow` needs a lane definition, and `list` gives lane names: keep a map of
your lanes.

```ts
export const lanesByName = new Map([sendDigest, buildReport].map((lane) => [lane.name, lane]));

app.get('/admin/schedules', async (req, res) => {
    const page = await sqlane.schedules.list({
        filter: {
            lane: req.query.lane || undefined,
            labels: req.query.tenant ? { tenant: String(req.query.tenant) } : undefined,
            paused: req.query.paused === undefined ? undefined : req.query.paused === 'true',
            minFailedJobsInARow: req.query.lastFailed ? 1 : undefined,
        },
        // Sorted by the next run, for a screen; 'laneAndKey' for exports and bulk actions
        orderBy: 'nextScheduledAt',
        pageSize: 50,
        cursor: req.query.cursor ?? null,
    });
    res.json(page);
});

app.get('/admin/schedules/:lane/:key', async (req, res) => {
    // Link each schedule with encodeURIComponent: a key may hold '/', '?' or '#'
    const schedule = await sqlane.schedules.get({ schedule: { lane: req.params.lane, key: req.params.key } });
    schedule ? res.json(schedule) : res.sendStatus(404);
});

app.post('/admin/schedules/:lane/:key/run-now', async (req, res) => {
    const lane = lanesByName.get(req.params.lane);
    if (!lane) return res.status(404).json({ error: 'lane not defined in this release' });
    try {
        const { id } = await sqlane.schedules.runNow({ connection: db, schedule: { lane, key: req.params.key } });
        res.json({ jobId: id }); // the next scheduled time still runs
    } catch (error) {
        if (error instanceof ScheduleNotFoundError) return res.sendStatus(404);
        throw error;
    }
});
```

### Alerting

```ts
// "Failed twice in a row" and "cannot add its job": from the events, with no query. Pass it to createSqlane
export const onEvent = (event: SqlaneEvent) => {
    switch (event.type) {
        case 'failed':
            if (event.schedule && (event.failedJobsInARow ?? 0) >= 2) page(`${event.lane}/${event.schedule.key} failed`, event.error);
            break;
        case 'schedule_job_not_added':
            if (event.failedTriesInARow === 1) page(`${event.lane}/${event.scheduleKey} cannot add its job`, event.error);
            break;
        default:
            break;
    }
};

// "Overdue for over 1 hour", no runner included, which has no event: a code-defined schedule polls
export const opsWatch = defineLane({ name: 'ops_watch' });
export const overdueWatch = defineSchedule({ lane: opsWatch, key: 'overdue', timing: { every: '1m' }, payload: {} });
export const opsWatchHandler = defineHandler({
    lane: opsWatch,
    handler: async () => {
        const { schedules } = await sqlane.schedules.list({ filter: { minOverdue: '1h' }, pageSize: 50 });
        if (schedules.length) page('overdue schedules', schedules.map((s) => `${s.lane}/${s.key}: ${s.firingProblem?.reason ?? 'behind'}`));
    },
});

// From a failed job to its schedule
export async function scheduleOfJob(jobId: string) {
    const job = await sqlane.jobs.get({ jobId });
    return job?.schedule ? sqlane.schedules.get({ schedule: { lane: job.lane, key: job.schedule.key } }) : null;
}
```
