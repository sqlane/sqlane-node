# Monitor queues and alert on stuck jobs

Your pager fires when a lane falls behind, jobs stay blocked, the workers cannot use the database, or a schedule fails
or stops firing. Your metrics count failures, stalls and stuck jobs per lane.

This guide assumes you know these sections:

- [Watching the queue: stats and events](../learn/job_lifecycle.md#watching-the-queue-stats-and-events)
- [Leases and stalls](../learn/job_lifecycle.md#leases-and-stalls)
- [Failures and visibility](../learn/schedules.md#failures-and-visibility) of schedules

Your app provides the modules of the first imports: your sqlane instance, a pager and a metrics client.

**Conventions.** The examples use names that they do not define: `db` is your app's Drizzle database, `tx` a
transaction of it, `sqlane` your sqlane instance and `queuePool` its own pool.
[The examples' vocabulary](../check/global.d.ts) declares each of them.

## What to alert on

Start from these thresholds, then tune them to your lanes. Poll the calls about once a minute: each one reads every
matching row.

| Signal                                                                    | Alert when                             | Then see                                                                                            |
| ------------------------------------------------------------------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `oldestDueAgeMs` of [`lanes.stats`](../api.md#sqlanelanesstats)           | Over 5 minutes, on a lane not paused   | [Jobs stay pending and never run](troubleshooting.md#jobs-stay-pending-and-never-run)               |
| `stuck` of `lanes.stats`                                                  | Above 0 for 10 minutes                 | [Jobs are stuck past their timeout](troubleshooting.md#jobs-are-stuck-past-their-timeout)           |
| `failed` of `lanes.stats`                                                 | Grows faster than usual                | [Start here](troubleshooting.md#start-here)                                                         |
| `oldestBlockedAgeMs` of [`jobs.keyStats`](../api.md#sqlanejobskeystats)   | Over 5 minutes                         | [Jobs stay blocked](troubleshooting.md#jobs-stay-blocked)                                           |
| [`schedules.list`](../api.md#sqlanescheduleslist) with `minOverdue: '1h'` | Any schedule                           | [Schedules do not fire](troubleshooting.md#schedules-do-not-fire)                                   |
| An `error` event with `operation: 'server_check'`                         | Any                                    | [Jobs stay pending and never run](troubleshooting.md#jobs-stay-pending-and-never-run)               |
| `lease_lost` events, or `error` events with `operation: 'renew_leases'`   | They repeat                            | [`LeaseLostError` or `StalledError`](troubleshooting.md#leaselosterror-or-stallederror-in-the-logs) |
| A `schedule_job_not_added` event                                          | Its first try (`failedTriesInARow: 1`) | [Schedules do not fire](troubleshooting.md#schedules-do-not-fire)                                   |

The steps below page on the signals that need no history. They send the others to your metrics, whose alert rules
see a trend: "for 10 minutes", "faster than usual", "they repeat".

## Count and page from the events

Pass an `onEvent` to `createSqlane`. sqlane calls it in each process, for the jobs and schedules of that process; a
`stalled` event comes from the process whose runner recovered the job, so register it in every process with a
runner:

```ts
// alerts.ts
import type { SqlaneEvent } from '@sqlane/core';
import { metrics } from './metrics.js';
import { page } from './pager.js';

export const onEvent = (event: SqlaneEvent) => {
    switch (event.type) {
        case 'failed':
            metrics.increment('sqlane_failed', { lane: event.lane });
            // A schedule's job failed twice in a row
            if (event.schedule && (event.failedJobsInARow ?? 0) >= 2) {
                page(`${event.lane}/${event.schedule.key} failed`, event.error);
            }
            break;
        case 'stalled':
        case 'lease_lost':
            metrics.increment(`sqlane_${event.type}`, { lane: event.lane });
            break;
        case 'schedule_job_not_added':
            if (event.failedTriesInARow === 1) {
                page(`${event.lane}/${event.scheduleKey} cannot add its job`, event.error);
            }
            break;
        case 'error':
            metrics.increment('sqlane_error', { operation: event.operation });
            if (event.operation === 'server_check') {
                page('sqlane: the server check failed', event.error);
            }
            break;
        default:
            break;
    }
};
```

sqlane calls `onEvent` synchronously: let `page` and `metrics` queue their work, not wait for it. The
[operation table](../api.md#events) says what each `error` operation means.

## Poll the counts once a minute

Counts across all processes, and a schedule that no runner fires, have no event. A code-defined schedule polls them
once a minute, in one worker of the cluster:

```ts
// watch.ts
import { defineHandler, defineLane, defineSchedule } from '@sqlane/core';
import { metrics } from './metrics.js';
import { page } from './pager.js';
import { sqlane } from './queue.js';

const fiveMinutes = 5 * 60_000;

export const opsWatch = defineLane({ name: 'ops_watch', timeout: '1m' });
export const opsWatchEveryMinute = defineSchedule({
    lane: opsWatch,
    key: 'every-minute',
    timing: { every: '1m' },
    payload: {},
});
export const opsWatchHandler = defineHandler({
    lane: opsWatch,
    handler: async () => {
        // Lanes that fall behind; stuck and failed jobs to the metrics
        const { lanes } = await sqlane.lanes.stats();
        for (const row of lanes) {
            metrics.gauge('sqlane_stuck', row.stuck, { lane: row.lane });
            metrics.gauge('sqlane_failed_kept', row.failed, { lane: row.lane });
            if (!row.pausedGlobally && (row.oldestDueAgeMs ?? 0) > fiveMinutes) {
                page(`${row.lane}: due jobs wait`, row);
            }
        }

        // The limit key whose jobs have been blocked the longest
        const [worst] = (await sqlane.jobs.keyStats({ top: 1 })).keys;
        if (worst && (worst.oldestBlockedAgeMs ?? 0) > fiveMinutes) {
            page(`${worst.limit}: jobs blocked`, worst);
        }

        // Schedules overdue for over 1 hour, including those that no runner fires
        const { schedules } = await sqlane.schedules.list({
            filter: { minOverdue: '1h' },
            pageSize: 50,
        });
        if (schedules.length) {
            const reasons = schedules.map((s) =>
                `${s.lane}/${s.key}: ${s.firingProblem?.reason ?? 'behind'}`);
            page('overdue schedules', reasons);
        }
    },
});
```

Mount `opsWatchHandler` and `opsWatchEveryMinute` in your workers. The schedule adds one job per minute for the whole
cluster, whatever the number of workers.

> [!IMPORTANT]
> The watch is a job: it runs only while a worker runs. Check from outside sqlane too that your workers are up, such
> as with your platform's health checks.

## From a failed job to its schedule

A page names a job. Find the schedule that added it:

```ts
export async function scheduleOfJob(jobId: string) {
    const job = await sqlane.jobs.get({ jobId });
    if (!job?.schedule) return null;
    return sqlane.schedules.get({ schedule: { lane: job.lane, key: job.schedule.key } });
}
```

The schedule's `lastJob`, `failedJobsInARow` and `firingProblem` show its recent history. Then see
[Troubleshooting](troubleshooting.md).

## The complete code

<details>
<summary>alerts.ts</summary>

```ts
import type { SqlaneEvent } from '@sqlane/core';
import { metrics } from './metrics.js';
import { page } from './pager.js';

// Pass it to createSqlane({ onEvent })
export const onEvent = (event: SqlaneEvent) => {
    switch (event.type) {
        case 'failed':
            metrics.increment('sqlane_failed', { lane: event.lane });
            // A schedule's job failed twice in a row
            if (event.schedule && (event.failedJobsInARow ?? 0) >= 2) {
                page(`${event.lane}/${event.schedule.key} failed`, event.error);
            }
            break;
        case 'stalled':
        case 'lease_lost':
            metrics.increment(`sqlane_${event.type}`, { lane: event.lane });
            break;
        case 'schedule_job_not_added':
            if (event.failedTriesInARow === 1) {
                page(`${event.lane}/${event.scheduleKey} cannot add its job`, event.error);
            }
            break;
        case 'error':
            metrics.increment('sqlane_error', { operation: event.operation });
            if (event.operation === 'server_check') {
                page('sqlane: the server check failed', event.error);
            }
            break;
        default:
            break;
    }
};
```

</details>

<details>
<summary>watch.ts</summary>

```ts
import { defineHandler, defineLane, defineSchedule } from '@sqlane/core';
import { metrics } from './metrics.js';
import { page } from './pager.js';
import { sqlane } from './queue.js';

const fiveMinutes = 5 * 60_000;

// Mount opsWatchHandler and opsWatchEveryMinute in your workers
export const opsWatch = defineLane({ name: 'ops_watch', timeout: '1m' });
export const opsWatchEveryMinute = defineSchedule({
    lane: opsWatch,
    key: 'every-minute',
    timing: { every: '1m' },
    payload: {},
});
export const opsWatchHandler = defineHandler({
    lane: opsWatch,
    handler: async () => {
        // Lanes that fall behind; stuck and failed jobs to the metrics
        const { lanes } = await sqlane.lanes.stats();
        for (const row of lanes) {
            metrics.gauge('sqlane_stuck', row.stuck, { lane: row.lane });
            metrics.gauge('sqlane_failed_kept', row.failed, { lane: row.lane });
            if (!row.pausedGlobally && (row.oldestDueAgeMs ?? 0) > fiveMinutes) {
                page(`${row.lane}: due jobs wait`, row);
            }
        }

        // The limit key whose jobs have been blocked the longest
        const [worst] = (await sqlane.jobs.keyStats({ top: 1 })).keys;
        if (worst && (worst.oldestBlockedAgeMs ?? 0) > fiveMinutes) {
            page(`${worst.limit}: jobs blocked`, worst);
        }

        // Schedules overdue for over 1 hour, including those that no runner fires
        const { schedules } = await sqlane.schedules.list({
            filter: { minOverdue: '1h' },
            pageSize: 50,
        });
        if (schedules.length) {
            const reasons = schedules.map((s) =>
                `${s.lane}/${s.key}: ${s.firingProblem?.reason ?? 'behind'}`);
            page('overdue schedules', reasons);
        }
    },
});

// A page names a job: the schedule that added it
export async function scheduleOfJob(jobId: string) {
    const job = await sqlane.jobs.get({ jobId });
    if (!job?.schedule) return null;
    return sqlane.schedules.get({ schedule: { lane: job.lane, key: job.schedule.key } });
}
```

</details>
