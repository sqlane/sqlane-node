# Test code that enqueues and handles jobs

A test calls your app's code, which enqueues in its transaction, then runs the jobs with
[`runner.drain()`](../api.md#runnerdrain) and checks the result. No runner starts, and no test waits on a timer.

This guide assumes you know these sections:

- [Run workers in a separate process](run_workers_in_a_separate_process.md): the modules that the tests import
- [Retry with backoff](../learn/job_lifecycle.md#retry-with-backoff)
- [Who fires what](../learn/schedules.md#who-fires-what)

The tests use Vitest. They run against a test database of their own: point `DATABASE_URL` at it.

**Conventions.** The examples use names that they do not define: `db` is your app's Drizzle database, `tx` a
transaction of it, `sqlane` your sqlane instance and `queuePool` its own pool.
[The examples' vocabulary](../check/global.d.ts) declares each of them.

## Migrate before the tests, drop after

Create sqlane's tables once before the tests, and drop them after:

```ts
beforeAll(async () => {
    await sqlane.schema.migrate();
    runner.mount(handlers);
});

afterAll(async () => {
    await sqlane.schema.drop();
    await sqlane.close();
    await Promise.all([appPool.end(), queuePool.end()]);
});
```

`schema.drop` deletes every table of sqlane under the table prefix, with its jobs: never point the tests at a shared
database. The same hook mounts the handlers, without `runner.start()`.

## Enqueue through your code, then drain

Call the code under test, then run the jobs that it added:

```ts
test('an ordered report is built', async () => {
    await orderReport('report-1');

    const { completed, failed } = await runner.drain();

    expect({ completed, failed }).toStrictEqual({ completed: 1, failed: 0 });
});
```

`drain` runs the due jobs of the mounted lanes until none is left, then resolves with the counts. It rejects with
`InvalidStateError` on a started runner: import the runner and its handlers, not the module that starts the worker.

## Run delayed jobs and retries at once

A job enqueued with a `delay` or a later `runAt` is not due yet, and neither is a retry in its backoff. Pass
`includeDelayed: true` to run them at once:

```ts
const { completed, retried } = await runner.drain({ includeDelayed: true });
```

To test a job's retries, call it once per attempt. `retried` counts the failed attempts that will run again.

## Test the handler of a schedule

`drain` fires no schedule. To test a schedule's handler, enqueue a job of its lane:

```ts
test('the nightly report runs', async () => {
    await sqlane.enqueue({ connection: db, lane: nightlyReport, payload: {} });

    await expect(runner.drain()).resolves.toMatchObject({ completed: 1, failed: 0 });
});
```

A job added by hand has no `job.schedule`: the handler of `nightly_report` falls back to the current time.

## The complete code

<details>
<summary>orders.test.ts</summary>

```ts
import { afterAll, beforeAll, expect, test } from 'vitest';
import { handlers, runner } from './handlers.js';
import { nightlyReport } from './jobs.js';
import { orderReport } from './orders.js';
import { appPool, db, queuePool, sqlane } from './sqlane.js';

beforeAll(async () => {
    await sqlane.schema.migrate();
    runner.mount(handlers);
});

afterAll(async () => {
    await sqlane.schema.drop();
    await sqlane.close();
    await Promise.all([appPool.end(), queuePool.end()]);
});

test('an ordered report is built', async () => {
    await orderReport('report-1');

    const { completed, failed } = await runner.drain();

    expect({ completed, failed }).toStrictEqual({ completed: 1, failed: 0 });
});

test('the nightly report runs', async () => {
    await sqlane.enqueue({ connection: db, lane: nightlyReport, payload: {} });

    await expect(runner.drain()).resolves.toMatchObject({ completed: 1, failed: 0 });
});
```

</details>

[`examples/testing_with_drain.js`](../../examples/testing_with_drain.js) runs the same tests against the larger app
of `examples/`. CI type-checks it against the current API.
