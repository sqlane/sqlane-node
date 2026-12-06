---
'@sqlane/core': major
---

Schedules are stored as data: your app creates, changes, pauses and removes schedules at run time, in its own
transactions, next to the schedules defined in code, and reads how their jobs went.

```ts
await sqlane.schedules.create({
    connection: tx,
    schedule: {
        lane: sendDigest,
        key: `user-${userId}`,
        timing: { cron: '0 8 * * *', timeZone: 'Asia/Kolkata' },
        payload: { userId },
        labels: { tenant: '812' },
    },
});
await sqlane.schedules.pause({ connection: tx, matching: { labels: { tenant: '812' } }, reason: 'billing' });
```

- **Two kinds, one model.** `defineSchedule(lane, { key, timing, payload, labels, catchUp, overlap, jitter })` defines
  a code-defined schedule, fired by the runners that mount it. `sqlane.schedules.create`, `createMany`, `upsert`,
  `upsertMany`, `update` and `updateMany` write database-defined ones, fired by the runners that mount a handler of
  their lane, or `defineScheduleFiring(lane)`, without a restart. A lane has one schedule per key, of either kind.
- **Writes** take one object with a required `connection` (your transaction, or a pool), 1 to 1000 items of one lane.
  The first time is the first after the write, by the database clock; an `every` counts from the write. Upsert and
  update keep the fields you omit; an identical write changes nothing (`'unchanged'`). Each result has its `outcome`,
  `changedFields` and `nextScheduledAt`; `ifExists: 'keep'`, `ifNotFound: 'report'`, `ifInvalid: 'report'`. A
  refused call writes nothing and leaves your transaction usable.
- **Selecting schedules.** `pause`, `resume` and `remove` take `schedule`, `schedules` or
  `matching: { lane, labels, definedIn }`, in your transaction or with `mode: 'batches'`. Pauses are a set of reasons;
  a resume adds no backlog. `remove` has `allowCodeDefined` and `cancelWaitingJobs`. `runNow` adds an extra job now;
  `moveToLane` moves the database-defined schedules of a lane with their state.
- **Reads.** `schedules.get({ schedule })` and a paged `schedules.list({ filter, orderBy, limit, cursor })` return
  `ScheduleRecord`s of both kinds: timing, payload, labels, pauses, `nextScheduledAt`, `lastScheduledAt`, `lastJob`
  (its status, `finishedAt` and `error`, kept after the job's cleanup), `failedJobsInARow`, `firingProblem`
  (`no_runner` or `job_not_added`) and `overdueMs`. `list` filters by lane, labels, kind, pause, failures, lateness and
  firing problem, and orders by lane and key or by next time, reading about `limit` rows at a million schedules.
- **Jobs.** `job.schedule` (`{ key, scheduledAt, addedBy }`) on the handler's job, `jobs.get`, `jobs.list` and the job
  events; `jobs.list({ lane, scheduleKey })`. The `failed` event has `failedJobsInARow`.
- **Events.** `schedule_fired` has `lane`, `scheduleKey`, `late` and `jobId`; `schedule_job_not_added` comes when
  sqlane refuses a scheduled job (the schedule's due time stays, so a runner that can add it adds it on time). The
  `error` event operations are `schedule_fire` and `schedule_defined_in_database`.
- **Catch-up.** `catchUp: 'latest' | 'none'` decides the times that passed while no runner fired the schedule: the
  latest runs, late, while at most 1 day old. A backlog never drops a time: its job is added, `late: true`.
- **New exports**: `defineScheduleFiring`, `nextScheduledTimes`, `InvalidScheduleError`, `ScheduleAlreadyExistsError`,
  `ScheduleNotFoundError`, `ScheduleDefinedInCodeError`, and their types.
- The `Hint` message is an opaque string: a schedule write publishes `s:<lane>`. Pass messages on unchanged.

What breaks (the [migration guide](https://github.com/sqlane/sqlane-node/blob/main/docs/migrations/11.md#schedules)
has a table and a codemod):

- **Migration `0014_schedules_as_data`** is required, with no rolling deploy from 10.x: stop every 10.x process, run
  `schema.migrate()`, then deploy. It converts the 10.x rows in place: their last time and last job stay, and a global
  pause becomes the reason `'paused_globally'`. Keyless 9.x rows are deleted. A rollback to 10.x deletes the
  database-defined schedules: 10.x cannot represent them.
- **`defineSchedule`**: `cron`, `timezone`, `every` and `missed` are now `timing` and `catchUp`; `overlap: 'skip'` is
  `'prevent'` and checks every unfinished job of the schedule; `ScheduleDefinition.id` is gone; the jitter offset is
  fixed per key.
- **A schedule is `{ lane, key }`** (or its definition), never a `'<lane>:<key>'` string. `runner.getStatus` takes a
  schedule definition; a string is a lane.
- **`schedules.pauseGlobally` and `resumeGlobally` are gone**: `schedules.pause` and `resume` with a `reason`. A pause
  finds no code-defined schedule that no runner mounted yet. `schedules.remove` takes one object; a code-defined
  schedule needs `allowCodeDefined: true`, and a missing one throws `ScheduleNotFoundError` unless
  `ifNotFound: 'report'`. The `(schedule, options)` forms reject with `InvalidOptionsError`.
- **`schedules.runSlot` is removed**; `schedules.list()` returns a page of `ScheduleRecord` instead of
  `ScheduleInfo[]`, and rejects with `ConfigError` on a schema without `0014`.
- **Types.** `PauseGloballyOptions` and `RunSlotOptions` are removed; `ScheduleInfo` is `ScheduleRecord`.
  `ScheduleOptions<P>` is `ScheduleOptions<J, P>` (an old `ScheduleOptions<MyPayload>` still compiles, with the payload
  as `J`); `ScheduleTiming` is `{ cron, timeZone? } | { every }`; `ScheduleSettings` has `labels` and `catchUp`, no
  `key` or `missed`.
- **`job.scheduledAt` and `JobRecord.scheduledAt`** are `job.schedule?.scheduledAt`. A `JobInfo` or a job event built
  by hand needs `schedule`.
- **`schedule_fired`** has `lane` and `scheduleKey` instead of `scheduleId`. The `error` operation `schedule` is
  `schedule_fire`, for database errors only: a refused job is `schedule_job_not_added`.
- **The end of a job of a scheduled time** updates its schedule in the completion's transaction, without waiting for
  the schedule's row: PostgreSQL in the same statement, MySQL and MariaDB with one more locking read and update per
  batch with such jobs. Other jobs pay nothing. A runner with handlers reads its lanes' database-defined schedules at
  each poll, and at least every minute: one statement.
