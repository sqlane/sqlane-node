---
'@sqlane/core': major
---

Code-defined schedules take a `timing`, store their definition in the database, and are read with
`sqlane.schedules.get` and a paged `sqlane.schedules.list`; a job knows its schedule through `job.schedule`.

- `defineSchedule(lane, { key, timing: { cron, timeZone } | { every }, payload, labels, catchUp, overlap, jitter })`.
  `catchUp: 'latest' | 'none'` decides the times that passed while no runner fired the schedule: the latest one runs,
  late, while it is at most 1 day old. `overlap: 'prevent'` checks every unfinished job of the schedule.
- Each runner stores its definition copy (timing, payload, settings) in the schedule's row; `schedules.get({ schedule })`
  and `schedules.list({ filter, limit, cursor, includePayload })` return `ScheduleRecord`s.
- `nextScheduledTimes({ timing, count, after })` lists the next times of a timing, without a database.
- `job.schedule` (`{ key, scheduledAt, addedBy }`) on the handler's job, `jobs.get`, `jobs.list` and the job events;
  `jobs.list({ lane, scheduleKey })` lists the jobs of one schedule.
- Error event operations `schedule_fire` and `schedule_defined_in_database`; `InvalidScheduleError`.

What breaks (see `docs/migrations/11.md`):

- **Migration `0014_schedules_as_data`** is required: it converts the 10.x rows in place, drops `spec`, and adds
  `<prefix>schedule_unfinished_jobs` and `<prefix>schedule_coverage`. Keyless 9.x rows are deleted.
- **`defineSchedule`** options `cron`, `timezone`, `every` and `missed` are replaced by `timing` and `catchUp`;
  `overlap: 'skip'` is `'prevent'`; `ScheduleDefinition.id` is gone. The jitter offset is fixed per key.
- **Schedule ids.** `schedules.pauseGlobally`, `resumeGlobally` and `remove` take a definition or `{ lane, key }`, not a
  `'<lane>:<key>'` string. `runner.getStatus` takes a schedule definition; a string is always a lane.
- **`schedules.list()`** returns `{ schedules, nextCursor }` of `ScheduleRecord` instead of `ScheduleInfo[]`, and
  rejects with `ConfigError` on a schema without `0014`.
- **`schedules.runSlot` is removed.**
- **`job.scheduledAt` and `JobRecord.scheduledAt`** are now `job.schedule?.scheduledAt`. A `JobInfo` or job event built
  by hand needs `schedule`.
- **`schedule_fired`** has `lane` and `scheduleKey` instead of `scheduleId`. Firing and registration errors use the
  operation `schedule_fire` instead of `schedule`.
