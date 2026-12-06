---
'@sqlane/core': major
---

The health of the schedules: how their jobs ended, why runners do not add them, and how late they are.

- **`ScheduleRecord.lastJob`** keeps the status, `finishedAt` and `error` its job ended with after the job's cleanup;
  `'removed'` only for a job deleted unfinished. A cancelled job is `'failed'` with `JobCancelledError`.
- **`failedJobsInARow`**: the jobs of scheduled times that failed for good since the last that completed, in the
  order they ended; cancelled and run-now jobs never count. The `failed` event carries it (`null` for other jobs).
- **`firingProblem`**: `{ reason: 'no_runner', lastRunnerSeenAt }` when no runner that fires the schedule read it for
  2 minutes; `{ reason: 'job_not_added', since, scheduledAt, failedTriesInARow, error }` when sqlane refuses its job,
  until a job is added or a resume or a change moves the next time past it.
- **`overdueMs`**: the database time minus the next due time, once positive.
- **`schedules.list`** filters by `minFailedJobsInARow`, `minOverdue` and `firingProblem`, each reading about
  `limit` rows (`no_runner` from the coverage of the lanes: none in a healthy table), and orders by
  `nextScheduledAt` (the paused last).
- **The event `schedule_job_not_added`** (`lane`, `scheduleKey`, `scheduledAt`, `failedTriesInARow`, `error`) at each
  try of a runner, 5 s backing off to 60 s. The schedule's due time stays: a runner that can add the job (another
  release) adds it on time.
- A lane's first database-defined schedule, committed long after its first time with `catchUp: 'none'`, no longer
  skips that time.
- The end of a job of a scheduled time updates its schedule in the completion's transaction, never waiting for its
  row: PostgreSQL in the same statement, MySQL and MariaDB with one locking read (`SKIP LOCKED`) and one update per
  batch. A row that another transaction holds gets the end from a sweep, about 5 s later. Other jobs pay nothing.
- A runner reads its database-defined lanes at least every minute, whatever `pollInterval`.
- Migration `0014_schedules_as_data` gains the columns of the job ends and of the firing problem, four indexes of
  `<prefix>schedules`, and the table `<prefix>schedule_job_ends`.

What breaks:

- A job that a runner's lane definition refuses no longer emits an `error` event `schedule_fire`: listen to
  `schedule_job_not_added`, or read `firingProblem`. `schedule_fire` stays for database errors.
- `list` with `orderBy: 'nextScheduledAt'` and the three filters resolve instead of rejecting with
  `InvalidOptionsError`; a cursor of one order is refused by the other.
