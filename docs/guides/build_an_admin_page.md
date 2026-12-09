# Build an admin page: list, retry and cancel jobs

An admin page lists the jobs of a lane, shows one job, and retries or cancels it. It also lists the schedules and
runs one now. Each route is one call of your sqlane instance, from any process: no runner needed.

This guide assumes you know these sections:

- [Job states](../learn/job_lifecycle.md#job-states)
- [Cancel, retry, rerun and remove](../learn/job_lifecycle.md#cancel-retry-rerun-and-remove)
- [Failures and visibility](../learn/schedules.md#failures-and-visibility) of schedules

The code uses Express. Your app provides the modules of the first imports: a Drizzle instance `db`, an Express `app`,
your sqlane instance, and your lane definitions. Put the routes behind your app's admin login.

**Conventions.** The examples use names that they do not define: `db` is your app's Drizzle database, `tx` a
transaction of it, `sqlane` your sqlane instance and `queuePool` its own pool.
[The examples' vocabulary](../check/global.d.ts) declares each of them.

## List the jobs of a lane

[`jobs.list`](../api.md#sqlanejobslist) returns the jobs of one lane, newest first, one page at a time:

```ts
const statuses: readonly JobStatus[] = ['pending', 'blocked', 'running', 'completed', 'failed'];

app.get('/admin/jobs', async (req, res) => {
    const { lane, status, cursor } = req.query as Partial<Record<string, string>>;
    if (!lane) return res.status(400).json({ error: 'lane is required' });
    if (status && !statuses.includes(status as JobStatus)) {
        return res.status(400).json({ error: 'unknown status' });
    }
    const page = await sqlane.jobs.list({
        filter: { lane, status: status as JobStatus | undefined },
        pageSize: 50,
        cursor: cursor ?? null,
    });
    res.json(page); // { jobs, nextCursor }: pass nextCursor back as ?cursor= for the next page
});
```

## Show one job

[`jobs.get`](../api.md#sqlanejobsget) returns the job with its payload, attempts and last error:

```ts
app.get('/admin/jobs/:id', async (req, res) => {
    // Link each job with encodeURIComponent: an id may hold '/', '?' or '#'
    const job = await sqlane.jobs.get({ jobId: req.params.id });
    job ? res.json(job) : res.sendStatus(404);
});
```

## Retry or cancel a job

[`jobs.retry`](../api.md#sqlanejobsretry) runs a failed job again. [`jobs.cancel`](../api.md#sqlanejobscancel) fails
a waiting job. Each reports an id that it did not change, with the reason:

```ts
import type { Response } from 'express';

// One id: no ignored job means that it changed. Else 404 for a job that is gone, 409 for a status
// that the call does not change, such as a running job
function sendResult(res: Response, { ignoredJobs: [ignored] }: BulkResult) {
    if (!ignored) return res.sendStatus(204);
    return res.status(ignored.reason === 'not_found' ? 404 : 409).json(ignored);
}

app.post('/admin/jobs/:id/retry', async (req, res) => {
    sendResult(res, await sqlane.jobs.retry({ connection: db, jobIds: [req.params.id] }));
});

app.post('/admin/jobs/:id/cancel', async (req, res) => {
    sendResult(res, await sqlane.jobs.cancel({ connection: db, jobIds: [req.params.id] }));
});
```

## Retry every failed job of a lane

After a fix, retry the failed jobs of a lane in batches of 1000, each in its own transaction:

```ts
app.post('/admin/lanes/:lane/retry-failed', async (req, res) => {
    const { affectedCount } = await sqlane.jobs.retry({
        mode: 'batches',
        matching: { lane: req.params.lane },
    });
    res.json({ affectedCount });
});
```

## List and inspect the schedules

[`schedules.list`](../api.md#sqlanescheduleslist) filters by lane, label, pause and failures:

```ts
app.get('/admin/schedules', async (req, res) => {
    const query = req.query as Partial<Record<string, string>>;
    const page = await sqlane.schedules.list({
        filter: {
            lane: query.lane || undefined,
            labels: query.tenant ? { tenant: query.tenant } : undefined,
            paused: query.paused === undefined ? undefined : query.paused === 'true',
            minFailedJobsInARow: query.lastFailed ? 1 : undefined,
        },
        // Sorted by the next run, for a screen; 'laneAndKey' for exports and bulk actions
        orderBy: 'nextScheduledAt',
        pageSize: 50,
        cursor: query.cursor ?? null,
    });
    res.json(page);
});

app.get('/admin/schedules/:lane/:key', async (req, res) => {
    // Link each schedule with encodeURIComponent: a key may hold '/', '?' or '#'
    const { lane, key } = req.params;
    const schedule = await sqlane.schedules.get({ schedule: { lane, key } });
    schedule ? res.json(schedule) : res.sendStatus(404);
});
```

## Run a schedule now

[`schedules.runNow`](../api.md#sqlaneschedulesrunnow) needs a lane definition, and `list` gives lane names: keep a map
of your lanes.

```ts
export const lanesByName = new Map([sendDigest, buildReport].map((lane) => [lane.name, lane]));

app.post('/admin/schedules/:lane/:key/run-now', async (req, res) => {
    const lane = lanesByName.get(req.params.lane);
    if (!lane) return res.status(404).json({ error: 'lane not defined in this release' });
    try {
        const schedule = { lane, key: req.params.key };
        const { id } = await sqlane.schedules.runNow({ connection: db, schedule });
        res.json({ jobId: id }); // the next scheduled time still runs
    } catch (error) {
        if (error instanceof ScheduleNotFoundError) return res.sendStatus(404);
        throw error;
    }
});
```

## The complete code

<details>
<summary>admin.ts</summary>

```ts
import { ScheduleNotFoundError, type BulkResult, type JobStatus } from '@sqlane/core';
import type { Response } from 'express';
import { db } from './db.js';
import { app } from './http.js';
import { buildReport, sendDigest } from './lanes.js';
import { sqlane } from './queue.js';

const statuses: readonly JobStatus[] = ['pending', 'blocked', 'running', 'completed', 'failed'];

app.get('/admin/jobs', async (req, res) => {
    const { lane, status, cursor } = req.query as Partial<Record<string, string>>;
    if (!lane) return res.status(400).json({ error: 'lane is required' });
    if (status && !statuses.includes(status as JobStatus)) {
        return res.status(400).json({ error: 'unknown status' });
    }
    const page = await sqlane.jobs.list({
        filter: { lane, status: status as JobStatus | undefined },
        pageSize: 50,
        cursor: cursor ?? null,
    });
    res.json(page); // { jobs, nextCursor }: pass nextCursor back as ?cursor= for the next page
});

app.get('/admin/jobs/:id', async (req, res) => {
    // Link each job with encodeURIComponent: an id may hold '/', '?' or '#'
    const job = await sqlane.jobs.get({ jobId: req.params.id });
    job ? res.json(job) : res.sendStatus(404);
});

// One id: no ignored job means that it changed. Else 404 for a job that is gone, 409 for a status
// that the call does not change, such as a running job
function sendResult(res: Response, { ignoredJobs: [ignored] }: BulkResult) {
    if (!ignored) return res.sendStatus(204);
    return res.status(ignored.reason === 'not_found' ? 404 : 409).json(ignored);
}

app.post('/admin/jobs/:id/retry', async (req, res) => {
    sendResult(res, await sqlane.jobs.retry({ connection: db, jobIds: [req.params.id] }));
});

app.post('/admin/jobs/:id/cancel', async (req, res) => {
    sendResult(res, await sqlane.jobs.cancel({ connection: db, jobIds: [req.params.id] }));
});

app.post('/admin/lanes/:lane/retry-failed', async (req, res) => {
    const { affectedCount } = await sqlane.jobs.retry({
        mode: 'batches',
        matching: { lane: req.params.lane },
    });
    res.json({ affectedCount });
});

app.get('/admin/schedules', async (req, res) => {
    const query = req.query as Partial<Record<string, string>>;
    const page = await sqlane.schedules.list({
        filter: {
            lane: query.lane || undefined,
            labels: query.tenant ? { tenant: query.tenant } : undefined,
            paused: query.paused === undefined ? undefined : query.paused === 'true',
            minFailedJobsInARow: query.lastFailed ? 1 : undefined,
        },
        // Sorted by the next run, for a screen; 'laneAndKey' for exports and bulk actions
        orderBy: 'nextScheduledAt',
        pageSize: 50,
        cursor: query.cursor ?? null,
    });
    res.json(page);
});

app.get('/admin/schedules/:lane/:key', async (req, res) => {
    // Link each schedule with encodeURIComponent: a key may hold '/', '?' or '#'
    const { lane, key } = req.params;
    const schedule = await sqlane.schedules.get({ schedule: { lane, key } });
    schedule ? res.json(schedule) : res.sendStatus(404);
});

export const lanesByName = new Map([sendDigest, buildReport].map((lane) => [lane.name, lane]));

app.post('/admin/schedules/:lane/:key/run-now', async (req, res) => {
    const lane = lanesByName.get(req.params.lane);
    if (!lane) return res.status(404).json({ error: 'lane not defined in this release' });
    try {
        const schedule = { lane, key: req.params.key };
        const { id } = await sqlane.schedules.runNow({ connection: db, schedule });
        res.json({ jobId: id }); // the next scheduled time still runs
    } catch (error) {
        if (error instanceof ScheduleNotFoundError) return res.sendStatus(404);
        throw error;
    }
});
```

</details>
