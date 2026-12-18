---
'@sqlane/core': minor
---

`enqueueMany` adds jobs of several lanes in one call: put a `lane` on each job, and none at the top,
`enqueueMany({ connection, jobs: [{ lane, payload, ...settings }] })`. A transaction that enqueued over 50 lanes made 50
round trips; it now makes one: one statement on PostgreSQL, one transaction on MySQL and MariaDB. Each job takes the
settings of its own lane and is typed by it, the results keep the order of the jobs, and all jobs commit or roll back
together. Each lane that gets a job wakes its runners once: one hint, or one PostgreSQL `NOTIFY`, per lane. A `lane` at
the top and on a job is an `InvalidParamsError`. The form with one `lane` at the top is unchanged. New types:
`EnqueueManyLaneJob`, `EnqueueManyLanesParams`.
