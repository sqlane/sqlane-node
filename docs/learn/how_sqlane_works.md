# How sqlane works

An app that saves its data and then pushes a job to a separate queue writes twice. sqlane makes it one write: the job
is a row in your own database, added in your own transaction. This page shows the pieces, the path of a job from your
commit to its handler, and what sqlane guarantees.

The Learn pages build on each other. Read them in order: this page,
[Lanes, enqueue and runners](lanes_enqueue_and_runners.md), [Job lifecycle](job_lifecycle.md), then
[Limits and fair share](limits_and_fair_share.md). [Schedules](schedules.md) and
[Replies and progress](replies_and_progress.md) build on those. The [glossary](glossary.md) defines sqlane's words.

## The dual-write problem

Two writes to two systems can fail apart.

- A crash after your commit and before the push loses the job.
- A push before a rollback leaves a job for data that never existed.
- A worker can start the job before your commit is visible, and find no data.

sqlane inserts the job with the connection of your transaction, so the job and your data commit or roll back
together. Other connections see the job only after the commit, so it never starts before its data is visible. There is
no broker to run: sqlane uses your MySQL, MariaDB or PostgreSQL database.

## The pieces

| Piece           | What it is                                                                   | You create it with                          |
| --------------- | ---------------------------------------------------------------------------- | ------------------------------------------- |
| lane            | A named kind of job, such as `send_email`, and the options of its jobs.      | [`defineLane`](../api.md#definelane)        |
| job             | One unit of work: a row with its lane, payload, status and attempts.         | [`sqlane.enqueue`](../api.md#sqlaneenqueue) |
| adapter         | Connects sqlane to your driver or ORM, over a small pool of the queue's own. | an [adapter factory](../adapters.md)        |
| sqlane instance | Acts on the database: enqueues, reads and changes jobs, lanes and schedules. | [`createSqlane`](../api.md#createsqlane)    |
| handler         | The function that runs the jobs of one lane.                                 | [`defineHandler`](../api.md#definehandler)  |
| runner          | Claims and runs the jobs of the lanes whose handlers it mounts.              | [`createRunner`](../api.md#createrunner)    |

A process that only enqueues is a producer: it needs a sqlane instance and the lane definitions, and no runner. A
process whose runner has started is a worker. One process can be both. All lanes share the same `sqlane_*` tables,
which [`schema.migrate`](../api.md#sqlaneschemamigrate) creates; the [design](../design.md#data) describes them.

## From commit to handler

A job goes from your commit to its handler in five steps.

```mermaid
sequenceDiagram
    participant App as Your app
    participant DB as Database
    participant Worker as Worker (runner)
    App->>DB: BEGIN, write your data
    App->>DB: sqlane.enqueue({ connection: tx, … }): the job row
    App->>DB: COMMIT: the job becomes visible
    DB-->>Worker: wake-up: NOTIFY, a hint, or the next poll
    Worker->>DB: claim the due job, with a lease
    Worker->>Worker: run the handler
    Worker->>DB: renew the lease while the handler runs
    Worker->>DB: write the end: completed, a retry, or failed
```

1. **Enqueue.** `enqueue` inserts the job in your transaction. See
   [Enqueue in your transaction](lanes_enqueue_and_runners.md#enqueue-in-your-transaction).
2. **Wake-up.** The workers of your process look for the job right after the commit, or within about 25 ms. Those
   of other processes wake by PostgreSQL NOTIFY or a hint, or else find the job at their next poll. See
   [Wake-up after the commit](lanes_enqueue_and_runners.md#wake-up-after-the-commit).
3. **Claim.** A runner locks the due jobs of its lanes, so two runners never claim the same job. Each claimed job gets
   a lease, which its runner renews while the handler runs.
4. **Run.** The handler runs outside any transaction, with the job's payload. See
   [Handlers](lanes_enqueue_and_runners.md#handlers).
5. **End.** The runner writes how the handler ended: the job completes, waits for a retry, or fails. See
   [Job lifecycle](job_lifecycle.md).

A runner that stops renewing a lease, because its process crashed or hung, stalls the job. Another runner then makes
the job pending again. See [Leases and stalls](job_lifecycle.md#leases-and-stalls).

## Guarantees

Each row links to the section that gives the details and the exact conditions.

| Guarantee                                                                            | Details                                                                                 |
| ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| A job exists only if your transaction commits.                                       | [Enqueue in your transaction](lanes_enqueue_and_runners.md#enqueue-in-your-transaction) |
| A job never starts before its data is visible.                                       | [Enqueue in your transaction](lanes_enqueue_and_runners.md#enqueue-in-your-transaction) |
| A committed job runs at least once, also after a crash, a stall or a deploy.         | [Leases and stalls](job_lifecycle.md#leases-and-stalls)                                 |
| A dedupe key adds one job per lane while that job exists.                            | [Dedupe keys](lanes_enqueue_and_runners.md#dedupe-keys)                                 |
| A lost wake-up message never loses a job: the next poll finds it.                    | [Wake-up after the commit](lanes_enqueue_and_runners.md#wake-up-after-the-commit)       |
| At most `max` jobs of a global concurrency limit key run at once.                    | [`defineConcurrencyLimit`](../api.md#defineconcurrencylimit)                            |
| A global rate limit key allows at most `max + burst − 1` starts in any period `per`. | [Rate limits](limits_and_fair_share.md#rate-limits-the-spacing-of-starts)               |
| A job that fails for good adds its failure job, in the same transaction.             | [Failure jobs](job_lifecycle.md#failure-jobs)                                           |
| A job with a reply address adds one reply job each time it ends.                     | [When a job replies](replies_and_progress.md#when-a-job-replies)                        |
| Each scheduled time of a schedule adds at most one job.                              | [Schedules: guarantees](schedules.md#guarantees)                                        |

The concurrency guarantee holds while handlers stop when their `signal` aborts. A handler that runs on past its lease
can exceed `max`. The [design](../design.md#guarantees) gives the exact conditions of each row, and the mechanism that
keeps it.

sqlane does not promise these:

- **Exactly once.** A job can run again after its handler did its work, so a handler must be
  [safe to run twice](job_lifecycle.md#make-a-handler-safe-to-run-twice).
- **A strict order across processes.** Several runners claim at once, so jobs can start out of `runAt` order.
- **Priorities.** A runner shares its slots between lanes by
  [weight](limits_and_fair_share.md#how-a-runner-shares-localmaxconcurrency).
