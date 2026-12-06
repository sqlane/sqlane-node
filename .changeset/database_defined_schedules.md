---
'@sqlane/core': major
---

Database-defined schedules: your app writes schedules at run time, in its own transactions, and the runners of their
lane fire them.

- `sqlane.schedules.create`, `createMany`, `upsert`, `upsertMany`, `update` and `updateMany`: one params object with a
  required `connection` (your transaction, or a pool); 1 to 1000 items of one lane per call. The first time is the
  first after the write, by the database clock; an `every` counts from the write. Upsert and update keep the fields you
  omit, and an identical write changes nothing (`'unchanged'`). Each result has its `outcome`, `changedFields` and
  `nextScheduledAt`. Options `ifExists: 'keep'`, `ifNotFound: 'report'`, `ifInvalid: 'report'`.
- A refused call writes nothing and leaves your transaction usable: `InvalidScheduleError` (every invalid field),
  `ScheduleAlreadyExistsError`, `ScheduleNotFoundError`, `ScheduleDefinedInCodeError`.
- A runner fires the database-defined schedules of the lanes it mounts a handler of, or `defineScheduleFiring(lane)`;
  `runner.getStatus(lane).firesDatabaseSchedules`. A runner whose lanes have no database-defined schedules adds one
  read per poll.
- The `Hint` message is an opaque string: a schedule write publishes `s:<lane>`. Pass messages on unchanged.
- Migration `0014_schedules_as_data` gains the index `schedules_firing` and, on MySQL and MariaDB, the column
  `write_token`.
- A time zone alias keeps its IANA case: `us/pacific` is stored as `US/Pacific`.
