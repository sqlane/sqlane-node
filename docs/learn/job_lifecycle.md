# Job lifecycle

A job can run twice, wait for a retry, stall or fail. This page follows a job from its enqueue until sqlane deletes
it. The options it names are in the [API reference](../api.md).

**Conventions.** The examples use names that they do not define: `db` is your app's Drizzle database, `tx` a
transaction of it, `sqlane` your sqlane instance and `queuePool` its own pool.
[The examples' vocabulary](../check/global.d.ts) declares each of them.

## Job states

A job's `status` says where it is in its life. Most changes made by a runner emit an [event](../api.md#events);
`jobs.retry`, `jobs.rerun`, `jobs.remove`, and `jobs.cancel` inside your transaction emit none.

| `status`    | Meaning                                                              |
| ----------- | -------------------------------------------------------------------- |
| `pending`   | Waits for its run time, then for a runner to claim it.               |
| `blocked`   | Due, but one of its global limits is full now.                       |
| `running`   | A runner claimed it and runs its handler. `startedAt` is set.        |
| `completed` | The handler returned. `finishedAt` is set.                           |
| `failed`    | Failed for good, or cancelled by `jobs.cancel`. `finishedAt` is set. |

A blocked job's `JobRecord.blockedOn` says what it waits for. In a lane with a `fairGroup` and global limits, a waiting
job is `blocked` or `pending` by its limits at the moment you read it, without a claim in between; see
[Blocked jobs](limits_and_fair_share.md#blocked-jobs). There is no `cancelled` status: a cancelled job is
`failed`, with `JobCancelledError` as its `lastError`.

```mermaid
stateDiagram-v2
    [*] --> pending: enqueue
    pending --> running: claim
    pending --> blocked: claim, limit key full
    blocked --> pending: room in the limit key
    running --> completed: the handler returns
    running --> pending: retry, release, stall
    running --> blocked: RateLimitedError, global
    running --> failed: no attempts left, FatalJobError
    pending --> failed: jobs.cancel
    blocked --> failed: jobs.cancel
    failed --> pending: jobs.retry
    completed --> pending: jobs.rerun
    completed --> [*]: retention ends
    failed --> [*]: retention ends
```

- `jobs.remove` deletes a job in any status but `running`.
- A `RateLimitedError` on a local rate limit sends the job back to `pending`, like a release.
- A stall past `maxStalls` goes back to `pending` as any stall. Its next claim fails it at once, without a run; see
  [Leases and stalls](#leases-and-stalls).
- A failure for good adds a [failure job](#failure-jobs); a cancel adds none.

## Make a handler safe to run twice

A job runs at least once, and may run again after its handler did its work (after a stall, a release or a lost lease):
make handlers idempotent, for example with a unique key in your own table.

## Retry with backoff

- `JobRecord.attemptsMade` counts the finished attempts; in the handler, `job.attempt` is the current one, from 1.
- The lane's `maxAttempts` (default 3, fixed at enqueue) sets the number of attempts.
- By [how the handler ends](../api.md#how-a-handler-ends):

| The handler                                        | The job becomes                                   | Event                                   |
| -------------------------------------------------- | ------------------------------------------------- | --------------------------------------- |
| returns                                            | `completed`                                       | `completed`                             |
| throws, with attempts left                         | `pending`, after its [backoff](../api.md#backoff) | `retried`                               |
| throws `RetryJobError`, with attempts left         | `pending`, after the error's `delay`              | `retried`                               |
| throws with no attempts left, or `FatalJobError`   | `failed`; sqlane logs the error                   | `failed`                                |
| throws `RateLimitedError` on the job's rate limits | `blocked` (a global limit) or `pending` (local)   | `rate_limited`                          |
| passes its `timeout`                               | as a throw: `pending` or `failed`                 | `timed_out`, then `retried` or `failed` |

- A `RateLimitedError` on the job's rate limits (all, without `limit`) uses no attempt. With another `limit`, or on a
  job without rate limits, it acts as a `RetryJobError` with `delay: retryAfter`, and uses an attempt.
- A job past `maxStalls` fails without running; see [Leases and stalls](#leases-and-stalls).
- A job that holds a reply address adds a reply job each time it completes or fails for good; see
  [Replies and progress](replies_and_progress.md).

## Timeout

- The lane's `timeout` limits one attempt (no default: no limit). At the timeout, sqlane aborts the handler's
  `signal` with a `JobTimeoutError`. Event: `timed_out`.
- Until the handler settles, the job is stuck: it stays `running` with `JobRecord.stuck` `true`, and keeps its limit
  keys, for at most [`leaseDuration`](../api.md#createsqlane) or 4 minutes from the timeout, whichever is longer (a
  short lease does not cut the time a timed-out handler gets to settle). Then the attempt fails, even if the handler returned.

## Leases and stalls

- A running job holds a lease, a hold on the job with an expiry, that its runner renews while the handler runs. The
  lease lasts [`leaseDuration`](../api.md#createsqlane) (default 4 minutes). When a renewal fails in time, sqlane
  aborts the `signal` with a `LeaseLostError` (event: `lease_lost`), and this runner writes no result.
- A stall happens when the runner stops renewing: the process exited or hung, the lease was lost, or
  `mode: 'abandon'` on close.
- Another runner then makes the job `pending`, after a delay that grows with each stall (event: `stalled`, with
  `delayMs`), and adds 1 to `JobRecord.stalls`, not to `attemptsMade`. With the default lease, the job of a process
  that died is due again 4 to 5 minutes later; a shorter `leaseDuration` shortens it.
- The lane's `maxStalls` (default 2, fixed at enqueue) sets how many stalls a job survives. After more, the next
  claim fails the job without running it, with a `StalledError`, and sqlane adds the failure job.

## Closing a runner

At the deadline of [`runner.close`](../api.md#runnerclose), each unfinished handler's `signal` aborts with a
`ShutdownError`. `mode: 'release'` (default) makes the job `pending`, using no attempt (event: `released`); it can run
again 2 seconds after `exitsBy`, so the old handler cannot overlap it. `'abandon'` lets it stall.

## Failure jobs

When a job fails for good, sqlane adds a failure job with a [`FailedJobPayload`](../api.md#failedjobpayload) to the
lane's `failureLane`, if any, in the same transaction. A job cancelled by `jobs.cancel` gets no failure job.

## Cancel, retry, rerun and remove

`jobs.cancel`, `jobs.retry`, `jobs.rerun` and `jobs.remove` never change a `running` job; see
[`sqlane.jobs.retry`, `rerun`, `cancel` and `remove`](../api.md#sqlanejobsretry-rerun-cancel-and-remove).

## Retention

- sqlane keeps a finished job for the lane's `retention` (default `completed: '1h'`, `failed: '30d'`, cancelled
  jobs included), until `JobRecord.expiresAt`; then a started runner deletes it. The payload lives as long as its
  job: a completed or failed job keeps it until then, and the job and its payload are deleted together.
- With large payloads, a shorter `completed` retention frees the space sooner. It also shortens the time in which a
  dedupe key adds no new job, and in which [`jobs.rerun`](../api.md#sqlanejobsrerun) can run the job again.
- `createSqlane({ cleanup: false })` turns deletion off.
- A finished job keeps its dedupe key until sqlane deletes it.
- Deleting a job also deletes its reply address and progress, and adds no reply.

## Watching the queue: stats and events

- **Counts per lane and status:** [`sqlane.lanes.stats`](../api.md#sqlanelanesstats).
- **One job,** with its status, attempts, stalls and last error: [`sqlane.jobs.get`](../api.md#sqlanejobsget).
- **The jobs of a lane:** [`sqlane.jobs.list`](../api.md#sqlanejobslist).
- **Blocked jobs by limit key:** [`sqlane.jobs.keyStats`](../api.md#sqlanejobskeystats).
- **Each change as it happens:** the [events](../api.md#events), through the `onEvent` option of `createSqlane`.
- **A queue that looks stuck:** [Troubleshooting](../guides/troubleshooting.md).

```ts
const job = await sqlane.jobs.get({ jobId });

if (job?.status === 'failed') console.log(job.attemptsMade, job.stalls, job.lastError?.name);
```
