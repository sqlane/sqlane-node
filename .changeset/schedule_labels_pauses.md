---
'@sqlane/core': major
---

Schedules have labels and pause reasons, and writes that select them: `pause`, `resume` and `remove` by `schedule`,
`schedules` or `matching`; `runNow` and `moveToLane`.

- **Labels** are stored, compared (`changedFields: ['labels']`) and filtered: `schedules.list({ filter: { labels,
  paused } })` reads the new label index, not the other tenants' schedules.
- **`schedules.pause({ connection, schedule | schedules | matching, reason })`** and `resume`: a set of reasons per
  schedule; a resume removes one, and the last one starts from the next time after it, with no backlog. Writes and
  runners never change pauses. `matching: { lane, labels, definedIn }`, in your transaction or with
  `mode: 'batches'`; `ifNotFound: 'report'` for named schedules. Returns `{ matchedCount, affectedCount, notFound }`.
- **`schedules.remove`** takes the same selectors, `allowCodeDefined` and `cancelWaitingJobs` (cancels their pending,
  blocked and retrying jobs in the same transaction); returns `cancelledJobCount` too.
- **`schedules.runNow({ connection, schedule: { lane: LaneDefinition, key } })`** adds one extra job with the stored
  payload, id `<lane>:schedule:<key>:run_now:<ULID>`, `job.schedule.addedBy: 'run_now'`. It moves no time.
- **`schedules.moveToLane({ connection, from, to })`** moves the database-defined schedules of a lane, keeping their
  state; keys that `to` has stay (`conflictingKeys`).
- Migration `0014_schedules_as_data` gains the columns `labels`, `pauses` and `resumed_at` and the table
  `<prefix>schedule_labels`. A schedule paused in 10.x keeps its pause as the reason `'paused_globally'`.

What breaks:

- `schedules.pauseGlobally` and `resumeGlobally` are gone (a call is a `TypeError`: not a function), and so is the
  type `PauseGloballyOptions`. The `(schedule, options)` form of `remove` rejects with `InvalidOptionsError`. A pause
  never creates the row of a code-defined schedule that no runner mounted: it is not found.
- A pause reason is 1 to 64 printable ASCII characters, no space at either end.
- `remove` of a code-defined schedule needs `allowCodeDefined: true`; a missing one throws `ScheduleNotFoundError`
  unless `ifNotFound: 'report'`.
