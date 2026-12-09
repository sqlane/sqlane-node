# API reference

`@sqlane/core` is a job queue that lives in your own MySQL, MariaDB or PostgreSQL database, with no broker to run.
You enqueue a job in the same transaction as your business change, so the job exists only if that change commits.
This page lists every function, option, type, error and event; [the design document](design.md) explains how sqlane works inside.

```ts
import { Pool } from 'pg';
import { createRunner, createSqlane, defineHandler, defineLane } from '@sqlane/core';
import { pgAdapter } from '@sqlane/core/adapter-pg';

const appPool = new Pool({ connectionString: process.env.DATABASE_URL });
const queuePool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3 }); // sqlane's own
const sqlane = createSqlane({ adapter: pgAdapter(queuePool, { dialect: 'postgres' }) });
const sendReceipt = defineLane<{ orderId: number }>({ name: 'send_receipt' });

await sqlane.schema.migrate(); // once, at deploy: creates the sqlane tables

// Producer: the job commits with the order, or not at all
const client = await appPool.connect();
await client.query('BEGIN');
const { rows } = await client.query('INSERT INTO orders (total) VALUES ($1) RETURNING id', [42]);
await sqlane.enqueue({ connection: client, lane: sendReceipt, payload: { orderId: rows[0].id } });
await client.query('COMMIT');
client.release();

// Worker: runs the job after the commit, in this process or another
const runner = createRunner({ sqlane });
runner.mount([
    defineHandler({
        lane: sendReceipt,
        handler: async ({ payload }) => {
            await sendReceiptEmail(payload.orderId); // your code
        },
    }),
]);
await runner.start();
```

## Contents

- [Glossary](#glossary)
- [Durations](#durations)
- [Definitions](#definitions)
    - [`defineLane`](#definelane)
        - [Backoff](#backoff)
            - [A backoff function](#a-backoff-function)
        - [Typed payloads and results](#typed-payloads-and-results)
    - [`defineHandler`](#definehandler)
        - [The handler context](#the-handler-context)
        - [How a handler ends](#how-a-handler-ends)
        - [`setProgress`](#setprogress)
        - [`forwardReply`](#forwardreply)
    - [`defineConcurrencyLimit`](#defineconcurrencylimit)
    - [`defineRateLimit`](#defineratelimit)
    - [`defineSchedule`](#defineschedule)
    - [`defineDatabaseScheduleFiring`](#definedatabaseschedulefiring)
    - [`nextScheduledTimes`](#nextscheduledtimes)
    - [`backoffDelay`](#backoffdelay)
- [sqlane instance](#sqlane-instance)
    - [`createSqlane`](#createsqlane)
    - [`sqlane.enqueue`](#sqlaneenqueue)
    - [`sqlane.enqueueMany`](#sqlaneenqueuemany)
    - [`sqlane.jobs.get`](#sqlanejobsget)
    - [`sqlane.jobs.list`](#sqlanejobslist)
    - [`sqlane.jobs.retry`, `rerun`, `cancel` and `remove`](#sqlanejobsretry-rerun-cancel-and-remove)
        - [`sqlane.jobs.retry`](#sqlanejobsretry)
        - [`sqlane.jobs.rerun`](#sqlanejobsrerun)
        - [`sqlane.jobs.cancel`](#sqlanejobscancel)
        - [`sqlane.jobs.remove`](#sqlanejobsremove)
    - [`sqlane.jobs.keyStats`](#sqlanejobskeystats)
    - [`sqlane.lanes.stats`](#sqlanelanesstats)
    - [`sqlane.lanes.fairGroupStats`](#sqlanelanesfairgroupstats)
    - [`sqlane.lanes.pauseGlobally` and `resumeGlobally`](#sqlanelanespauseglobally-and-resumeglobally)
    - [`sqlane.schedules.create` and `createMany`](#sqlaneschedulescreate-and-createmany)
        - [Schedule items](#schedule-items)
    - [`sqlane.schedules.upsert` and `upsertMany`](#sqlaneschedulesupsert-and-upsertmany)
    - [`sqlane.schedules.update` and `updateMany`](#sqlaneschedulesupdate-and-updatemany)
        - [`ScheduleWriteResult`](#schedulewriteresult)
    - [`sqlane.schedules.get`](#sqlaneschedulesget)
        - [`ScheduleRecord`](#schedulerecord)
    - [`sqlane.schedules.list`](#sqlanescheduleslist)
    - [`sqlane.schedules.pause` and `resume`](#sqlaneschedulespause-and-resume)
    - [`sqlane.schedules.remove`](#sqlaneschedulesremove)
    - [`sqlane.schedules.runNow`](#sqlaneschedulesrunnow)
    - [`sqlane.schedules.moveToLane`](#sqlaneschedulesmovetolane)
    - [`sqlane.schema.migrate`](#sqlaneschemamigrate)
    - [`sqlane.schema.rollback`](#sqlaneschemarollback)
    - [`sqlane.schema.drop`](#sqlaneschemadrop)
    - [`sqlane.schema.getMigrationStatus`](#sqlaneschemagetmigrationstatus)
    - [`sqlane.schema.findSchemaProblems`](#sqlaneschemafindschemaproblems)
    - [`sqlane.close`](#sqlaneclose)
- [sqlane runner](#sqlane-runner)
    - [`createRunner`](#createrunner)
    - [`runner.mount`](#runnermount)
        - [`Mount.unmount`](#mountunmount)
    - [`runner.start`](#runnerstart)
    - [`runner.drain`](#runnerdrain)
    - [`runner.close`](#runnerclose)
    - [`runner.pauseLocally` and `resumeLocally`](#runnerpauselocally-and-resumelocally)
    - [`runner.getLaneStatus` and `getScheduleStatus`](#runnergetlanestatus-and-getschedulestatus)
- [Behavior](#behavior)
    - [Job lifecycle](#job-lifecycle)
    - [Where job options come from](#where-job-options-come-from)
    - [Concurrency and rate limits](#concurrency-and-rate-limits)
    - [How a runner shares `localMaxConcurrency`](#how-a-runner-shares-localmaxconcurrency)
    - [Fair groups](#fair-groups)
    - [Schedules](#schedules)
        - [The calls of `sqlane.schedules`](#the-calls-of-sqlaneschedules)
        - [Who fires what](#who-fires-what)
        - [Jobs added by a schedule](#jobs-added-by-a-schedule)
        - [Timing](#timing)
        - [Cron syntax](#cron-syntax)
        - [Time zones and DST](#time-zones-and-dst)
        - [Labels](#labels)
        - [First scheduled time](#first-scheduled-time)
        - [On time, late and catch-up](#on-time-late-and-catch-up)
        - [Changes](#changes)
        - [Concurrent writers](#concurrent-writers)
        - [Pause and resume](#pause-and-resume)
        - [Overlap](#overlap)
        - [Jitter](#jitter)
        - [Code-defined and database-defined together](#code-defined-and-database-defined-together)
        - [Deploys](#deploys)
        - [Failures and visibility](#failures-and-visibility)
        - [Bulk sizes](#bulk-sizes)
        - [The database clock](#the-database-clock)
        - [Guarantees](#guarantees)
        - [Limits](#limits)
        - [Recipes](#recipes)
    - [Replies and progress](#replies-and-progress)
- [Types](#types)
    - [`EnqueueResult`](#enqueueresult)
    - [`JobRecord` and `JobError`](#jobrecord-and-joberror)
    - [`ReplyPayload`](#replypayload)
    - [`FailedJobPayload`](#failedjobpayload)
    - [`Hint`](#hint)
- [Errors](#errors)
- [Events](#events)
- [Adapters](#adapters)

## Glossary

sqlane's own words. Other terms are explained where they first appear.

| Term       | Meaning                                                                                                                                     |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| sqlane     | The library. The object that `createSqlane` returns is the sqlane instance.                                                                 |
| lane       | A named kind of job, such as `send_email`. All lanes share the same tables and the same workers.                                            |
| local      | Counted or applied in one runner only, in memory: `localConcurrencyLimits`, `pauseLocally`.                                                 |
| global     | Counted or applied by all processes, in the database: `globalConcurrencyLimits`, `pauseGlobally`.                                           |
| stall      | A running job's process stops renewing its [lease](#stalls) (it exited or hung). The job becomes pending again, or fails after `maxStalls`. |
| reply lane | A lane that gets a job when another job ends: the `replyTo.lane` of its enqueue. See [Replies and progress](#replies-and-progress).         |

## Durations

A `Duration` is a length of time, such as `timeout`: a number of milliseconds or a string.

```ts
type Duration = string | number;
```

**Number.** A non-negative safe integer of milliseconds: `1500`, not `1.5` or `-1`.

**String.** One or more parts, each a quantity followed directly by a unit:

| Unit | Meaning      |
| ---- | ------------ |
| `w`  | weeks (7 d)  |
| `d`  | days (24 h)  |
| `h`  | hours        |
| `m`  | minutes      |
| `s`  | seconds      |
| `ms` | milliseconds |

**Rules**

- Units are lowercase, from the largest to the smallest, each at most once.
- A quantity is a decimal number, such as `2`, `1.5` or `.5`, without a sign or an exponent.
- No space between a quantity and its unit. Spaces (not tabs or newlines) may separate the parts and surround the
  string.
- sqlane adds the parts and rounds to the nearest millisecond. `0` is valid, except where an option needs a positive
  length, such as `timeout`.
- An invalid duration throws the error of the option that holds it, such as `ConfigError` in a definition.

| Valid         | Milliseconds | Invalid    | Why                        |
| ------------- | ------------ | ---------- | -------------------------- |
| `'30s'`       | 30000        | `'5'`      | No unit.                   |
| `'1.5h'`      | 5400000      | `'1h30'`   | The last part has no unit. |
| `'.5s'`       | 500          | `'1 h'`    | A space before the unit.   |
| `'4m30s'`     | 270000       | `'1ms 1d'` | Units in the wrong order.  |
| `'1d 1h 1ms'` | 90000001     | `'1h1h'`   | A unit twice.              |
| `'2w'`        | 1209600000   | `'1H'`     | An uppercase unit.         |
| `1500`        | 1500         | `'1 days'` | Not a unit.                |

## Definitions

Each `define…` function is synchronous, needs no database, and returns a frozen value. Create definitions once at
module load: producers import the lane, and the worker mounts the handler with [`runner.mount`](#runnermount).

### `defineLane`

Defines a lane and the options of its jobs.

```ts
defineLane<P = any, R = unknown>(options: LaneOptions<P>): LaneDefinition<P, R>
```

`P` types the payload, and `R` what the lane's handler returns; see
[Typed payloads and results](#typed-payloads-and-results).

| Option                    | Type                                                                    | Default                 | Description                                            |
| ------------------------- | ----------------------------------------------------------------------- | ----------------------- | ------------------------------------------------------ |
| `name`                    | `string`                                                                | required                | The lane's name, matching `^[a-z][a-z0-9_.-]{0,127}$`. |
| `maxAttempts`             | integer ≥ 1                                                             | `3`                     | How many times a job may run.                          |
| `maxStalls`               | integer ≥ 0                                                             | `2`                     | How many stalls a job survives.                        |
| `backoff`                 | [`Backoff`](#backoff)                                                   | see [Backoff](#backoff) | The wait between a failed attempt and the next one.    |
| `retention`               | `{ completed?: Duration, failed?: Duration }`                           | `'1h'` / `'30d'`        | How long sqlane keeps a finished job.                  |
| `timeout`                 | [`Duration`](#durations) > 0                                            | none                    | How long one attempt may run.                          |
| `failureLane`             | `LaneDefinition<FailedJobPayload>`                                      | none                    | A lane that gets a job when a job fails for good.      |
| `globalConcurrencyLimits` | `({ payload }) => readonly (ConcurrencyLimit \| ConcurrencyLimitKey)[]` | none                    | The job's global concurrency limits.                   |
| `globalRateLimits`        | `({ payload }) => readonly (RateLimit \| RateLimitKey)[]`               | none                    | The job's global rate limits.                          |
| `fairGroup`               | `({ payload }) => string \| null \| undefined`                          | none                    | The job's fair group, or `null`/`undefined`.           |

**Returns** a frozen copy of `options`, a `LaneDefinition<P, R>`.

**Errors.** `defineLane` throws `ConfigError` (message prefix `defineLane("<name>")`) when an option is invalid or
unknown, such as `localConcurrencyLimits`; when `fairGroup` comes with global limits; or when `failureLane` is not a
lane definition, is the lane itself, or has a `failureLane` of its own. More than one argument throws `ConfigError`
too: `defineLane(): takes one object: defineLane({ name, … })`.

**Notes**

- **When sqlane reads an option.** `maxAttempts`, `maxStalls`, `retention`, the global limits and `fairGroup` are
  copied into the job at enqueue, from the producer's definition. `backoff`, `timeout` and `failureLane` are read when
  the job runs or fails, from the runner's definition. See [Where job options come from](#where-job-options-come-from).
- **`retention`.** `0` deletes the job at the next cleanup. An omitted field keeps its default.
- **`timeout`** aborts the `signal` with `JobTimeoutError`; see [Timeout](#timeout). A lane with
  `globalConcurrencyLimits` needs one, here or in `createSqlane({ defaults })`, or `runner.mount()` throws
  `ConfigError`.
- **Limit and group functions** are synchronous and run at enqueue; an enqueue option of the same name replaces their
  result. An invalid fair group name rejects the enqueue with `InvalidParamsError`. See
  [Concurrency and rate limits](#concurrency-and-rate-limits) and [Fair groups](#fair-groups).
- **`failureLane`** gets a job with a [`FailedJobPayload`](#failedjobpayload).

**Example**

```ts
export const sendEmailFailed = defineLane<FailedJobPayload>({ name: 'send_email_failed' });

export const sendEmail = defineLane<{ to: string }>({
    name: 'send_email',
    maxAttempts: 5,
    timeout: '1m',
    backoff: { type: 'exponential', delay: '10s', maxDelay: '10m' },
    failureLane: sendEmailFailed,
});
```

#### Backoff

The `backoff` option sets the wait after a failed attempt: a rule, an object with a `type`, or a
[function](#a-backoff-function).

| Field      | Type                                 | Default                     | Description                                                                     |
| ---------- | ------------------------------------ | --------------------------- | ------------------------------------------------------------------------------- |
| `type`     | `'exponential' \| 'fixed' \| 'list'` | required                    | Whether the wait doubles after each attempt, stays the same, or follows a list. |
| `delay`    | [`Duration`](#durations)             | required; not for `'list'`  | The wait after the first failed attempt; `0` is allowed.                        |
| `maxDelay` | [`Duration`](#durations)             | no cap                      | The longest wait, at least `delay`; only for `'exponential'`.                   |
| `delays`   | array of [`Duration`](#durations)    | required; only for `'list'` | The waits after attempts 1, 2, 3…; at least one entry; `0` is allowed.          |
| `jitter`   | number, 0–1                          | `0.2`                       | The largest share of the wait that sqlane removes at random.                    |

The default backoff is `{ type: 'exponential', delay: '5s', maxDelay: '1h', jitter: 0.2 }`. The three types are
exported from `@sqlane/core` as `ExponentialBackoff`, `FixedBackoff` and `ListBackoff`; `BackoffRule` is any of them.

**Notes**

- After attempt _n_, `'exponential'` waits `delay × 2^(n − 1)`, capped at `maxDelay`; `'fixed'` always waits
  `delay`; `'list'` waits `delays[n − 1]`, or its last entry once the list runs out.
- `maxAttempts` (default `3`, see [`defineLane`](#definelane)) alone sets how many attempts a job gets. A shorter list
  repeats its last entry; a longer one is not used to its end.
- **Jitter.** Every rule gets `jitter` `0.2` unless it sets one. Jitter only shortens the wait, to
  `wait × (1 − jitter × random)`, with `random` from 0 to just under 1: with `jitter: 0.5`, a 10 s entry waits 5 to
  10 s. `jitter: 0` gives exact waits. A function's result, a `RetryJobError`'s `delay` and a `RateLimitedError`'s
  `retryAfter` get no jitter.
- **The default.** A lane without `backoff` uses `defaults.backoff` of [`createSqlane`](#createsqlane), else the
  built-in default. A `backoff` you set replaces it as a whole: `{ type: 'exponential', delay: '5s' }` has no
  `maxDelay`. A lane that wants the built-in default while `defaults.backoff` is set writes out the object above.
  See [Where job options come from](#where-job-options-come-from).
- `defineLane` (or `createSqlane`, for `defaults.backoff`) throws `ConfigError` for an unknown field, a field of
  another `type`, an empty `delays`, or an entry that is not a duration.
- [`backoffDelay`](#backoffdelay) gives the wait of a rule in your code.

| Attempt that failed | `{ type: 'exponential', delay: '5s', maxDelay: '1m', jitter: 0 }` | `{ type: 'list', delays: ['10s', '1m', '10m'], jitter: 0 }` |
| ------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------- |
| 1                   | 5 s                                                               | 10 s                                                        |
| 2                   | 10 s                                                              | 1 min                                                       |
| 3                   | 20 s                                                              | 10 min                                                      |
| 4                   | 40 s                                                              | 10 min                                                      |
| 5 and later         | 1 min                                                             | 10 min                                                      |

**Example**

```ts
import { defineLane } from '@sqlane/core';

// 10 s, 1 min, 10 min, then every hour, each up to 20 % shorter
export const sendEmail = defineLane<{ to: string }>({
    name: 'send_email',
    maxAttempts: 10,
    backoff: { type: 'list', delays: ['10s', '1m', '10m', '1h'] },
});
```

##### A backoff function

`backoff` may be a function that returns the wait, from the attempt that failed.

```ts
type BackoffFunction<P = any> = (context: BackoffContext<P>) => Duration;
```

| Field     | Type                              | Description                                                                              |
| --------- | --------------------------------- | ---------------------------------------------------------------------------------------- |
| `payload` | the lane's `P`                    | The payload, as the handler got it. `any` in `createSqlane({ defaults })`.               |
| `job`     | [`JobInfo`](#the-handler-context) | The job, as the handler got it. `job.attempt` is the attempt that failed, from 1.        |
| `error`   | `unknown`                         | What the handler threw, as is, or a `JobTimeoutError`; as the `retried` event's `error`. |

**Returns** the wait before the next attempt, a [`Duration`](#durations), used as is: sqlane adds no jitter. Unlike a
`Duration` elsewhere, a number may have a fraction: sqlane rounds it to the millisecond before it checks it, so
`1500.7` waits 1501 ms. `0` makes the job due at once.

**Notes**

- **When sqlane calls it.** When an attempt fails, the job has attempts left, and the handler set no wait of its own.
  It runs once per retry, synchronously, in the runner that ran the attempt.
- **When it does not.** When the job fails for good (no attempts left, `FatalJobError`), when a `RateLimitedError`
  makes the job wait for its rate limit, and when the handler sets the wait: a valid `RetryJobError` `delay`, or the
  `retryAfter` of a `RateLimitedError` that [acts as a `RetryJobError`](#how-a-handler-ends) (its `limit` is not one
  of the job's rate limits). After an invalid `RetryJobError` `delay`, sqlane calls it with that error.
- **Synchronous.** For a wait that needs I/O, such as a server's `Retry-After`, throw a `RetryJobError` from the
  handler.
- **A built-in curve.** `backoffDelay({ rule, attempt: job.attempt })` returns what `rule` would wait, with its
  jitter; see [`backoffDelay`](#backoffdelay).
- **A throw or an invalid value.** The function throws, or returns a value that is not a duration: a negative
  number, `NaN`, `Infinity`, a string such as `'soon'` or `'5'`, `undefined`, `null`, a promise. The job then retries
  after the instance's default backoff: `defaults.backoff` if it is a rule, else the built-in default, with its jitter.
  The attempt counts as usual. sqlane logs a warning through the runner's `logger`, if any, and emits an `error`
  event `{ type: 'error', operation: 'backoff', error }`, then the `retried` event. `error` is what the function threw,
  or a `ConfigError` that names the lane, the job and the value.
- **To stop retrying,** throw `FatalJobError` from the handler: the function cannot fail a job.
- **Typed.** `BackoffContext<P>` and `BackoffFunction<P>` are exported. An `async` function is a type error.

**Example.** 2 min after an HTTP 503, 30 s after a timeout, else the built-in exponential waits:

```ts
import { backoffDelay, defineHandler, defineLane, JobTimeoutError } from '@sqlane/core';
import type { BackoffRule } from '@sqlane/core';

class HttpStatusError extends Error {
    status: number;

    constructor(status: number) {
        super(`HTTP ${status}`);
        this.status = status;
    }
}

const normalWaits: BackoffRule = { type: 'exponential', delay: '5s', maxDelay: '1h' };

export const callWebhook = defineLane<{ url: string }>({
    name: 'call_webhook',
    maxAttempts: 8,
    timeout: '30s',
    backoff: ({ job, error }) => {
        if (error instanceof HttpStatusError && error.status === 503) return '2m';
        if (error instanceof JobTimeoutError) return '30s';
        return backoffDelay({ rule: normalWaits, attempt: job.attempt });
    },
});

export const callWebhookHandler = defineHandler({
    lane: callWebhook,
    handler: async ({ payload, signal }) => {
        const response = await fetch(payload.url, { method: 'POST', signal });
        if (!response.ok) throw new HttpStatusError(response.status);
    },
});
```

**Example.** A server's `Retry-After`, in seconds, on a lane whose backoff is a function. Without the header, or with
an HTTP date, the handler throws an ordinary error and the lane's backoff applies. (`Number(null)` is `0`: a missing
header would retry at once.)

```ts
import { defineHandler, defineLane, RetryJobError } from '@sqlane/core';

export const fetchFeed = defineLane<{ feedUrl: string }>({
    name: 'fetch_feed',
    backoff: ({ job }) => (job.attempt < 3 ? '10s' : '5m'),
});

export const fetchFeedHandler = defineHandler({
    lane: fetchFeed,
    handler: async ({ payload, signal }) => {
        const response = await fetch(payload.feedUrl, { signal });
        const retryAfter = response.headers.get('retry-after'); // null when absent
        if (response.status === 503 && retryAfter !== null && /^\d+$/.test(retryAfter)) {
            throw new RetryJobError('The feed asks to wait', { delay: `${retryAfter}s` });
        }
        if (!response.ok) throw new Error(`The feed answered ${response.status}`); // the lane's backoff
    },
});
```

#### Typed payloads and results

`P` types the payload in `enqueue`, `enqueueMany`, `defineSchedule`, the lane's functions and the handler. `R` types
what the handler returns: the result that a [reply](#replies-and-progress) carries.

```ts
const buildReport = defineLane<{ reportId: string }>({ name: 'build_report' });
const renderInvoice = defineLane<{ invoiceId: string }, { pdfUrl: string }>({ name: 'billing.render_invoice' });
```

In JavaScript, use JSDoc:

```js
/** @type {import('@sqlane/core').LaneDefinition<{ reportId: string }>} */
export const buildReport = defineLane({ name: 'build_report' });
```

**Notes**

- The check is at compile time only. Without `P`, the payload is `any`; enqueue checks only JSON compatibility.
- `P` and `R` must be JSON-compatible: the types reject `Date`, `Map`, `Set`, functions and `bigint`.
- **Without `R`** (`unknown`), the handler may return anything, and a `replyTo` takes only an untyped reply lane. A
  client that wants a typed result needs the lane to declare `R`.
- **`R = void`** declares a handler that returns nothing: its reply's `result` is `null`. For "a result or nothing",
  declare `X | null` and return `null`.
- `HandlerPayload<J>` and `HandlerResult<J>` give the `P` and `R` of a lane definition `J`. `DeclaredPayload<J>` gives
  the `P` that `J` declares, `never` for a lane without one.
- **Declaration files.** A package built with `declaration: true` can export lanes, handlers and schedules as
  inferred. Annotate an exported limit, instance or runner with its exported type (`ConcurrencyLimit`, `RateLimit`,
  `Sqlane<C>`, `Runner`), or TypeScript reports TS2883.

### `defineHandler`

Defines how a process runs the jobs of a lane: the function to call, and the lane's settings in this process.

```ts
defineHandler<J extends LaneDefinition>(options: HandlerOptions<J>): LaneHandler<HandlerPayload<J>>

type HandlerOptions<J extends LaneDefinition = LaneDefinition> =
    { lane: J, handler: Handler<HandlerPayload<J>, HandlerResult<J>> } & HandlerSettings;
type Handler<P = any, R = any> = (context: HandlerContext<P, R>) => HandlerReturn<R> | Promise<HandlerReturn<R>>;
```

| Option                   | Type                                                                | Default  | Description                                                                                                       |
| ------------------------ | ------------------------------------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------- |
| `lane`                   | a lane definition                                                   | required | The lane whose jobs this handler runs, as [`defineLane`](#definelane) returns it.                                 |
| `handler`                | `Handler`                                                           | required | Runs one attempt of a job; it receives [the handler context](#the-handler-context).                               |
| `fairShareWeight`        | integer, 1–1000                                                     | `1`      | The lane's share of the runner's capacity; see [`localMaxConcurrency`](#how-a-runner-shares-localmaxconcurrency). |
| `localConcurrencyLimits` | array of [`defineConcurrencyLimit`](#defineconcurrencylimit) values | none     | A job starts only while each has room in this runner.                                                             |
| `localRateLimits`        | array of [`defineRateLimit`](#defineratelimit) values               | none     | Limits how often this runner starts the lane's jobs.                                                              |

The last three are the lane's settings in each process that mounts this handler: `HandlerSettings`. TypeScript types
the payload and the result of `handler` from `lane`, in either key order. A wrapper generic over the lane passes its
options on: `function withLog<J extends LaneDefinition>(options: HandlerOptions<J>) { return defineHandler(options); }`.

**Returns** a frozen `LaneHandler`: `lane`, `handler` and frozen copies of the settings, the fields of its input.

**Errors.** `defineHandler` throws `ConfigError` (message prefix `defineHandler("<lane name>")`) when `lane` is not a
lane definition, `handler` is not a function, an option is invalid or unknown, a local limit array names a limit twice,
or `localRateLimits` holds a `key()` or `cost()` result. A positional call `defineHandler(lane, fn, options)` throws
`ConfigError`: `defineHandler(): takes one object: defineHandler({ lane, handler, ...settings })`.

**Notes**

- **How `handler` ends** decides what happens to the job; see [How a handler ends](#how-a-handler-ends).
- **Local and global limits.** `localConcurrencyLimits` and `localRateLimits` are handler settings: one runner counts
  them in memory, so they take limit definitions without keys. The lane's (or the job's) `globalConcurrencyLimits` and
  `globalRateLimits` are counted in the database across every process, and take limit keys (`limit.key(value)`), built
  from the payload by the lane's callback.
- **What `handler` returns.** `HandlerReturn<R>` is the lane's `R`, JSON-compatible, or a
  [`ForwardedReply<R>`](#forwardreply); any value on a lane without `R`. It matters only for a job that holds a
  [reply address](#replies-and-progress).
- **A handler written apart** from `defineHandler` can be typed as `Handler<P, R>`. A bare `Handler<P>` accepts every
  handler of `P`.
- **Local limits** count in one runner; see [Concurrency and rate limits](#concurrency-and-rate-limits).
- **Make `handler` idempotent.** A job runs at least once, and may run again after its work is done; see
  [Job lifecycle](#job-lifecycle).

**Example.** At most 4 ERP calls at once per worker process:

```ts
const erpCalls = defineConcurrencyLimit({ name: 'erp_calls', max: 4 });

export const syncOrderHandler = defineHandler({
    lane: syncOrder,
    localConcurrencyLimits: [erpCalls],
    handler: async ({ payload, signal }) => {
        await erp.pushOrder(payload.orderId, { signal });
    },
});
```

#### The handler context

The handler's argument, one per attempt.

| Field          | Type           | Description                                                                  |
| -------------- | -------------- | ---------------------------------------------------------------------------- |
| `payload`      | the lane's `P` | The payload after a JSON round trip: a `Date` is a string.                   |
| `job`          | `JobInfo`      | The job and this attempt, below.                                             |
| `signal`       | `AbortSignal`  | Aborts when the handler must stop.                                           |
| `setProgress`  | function       | Sets the progress of this run; see [`setProgress`](#setprogress).            |
| `forwardReply` | function       | Hands the job's reply to the next step; see [`forwardReply`](#forwardreply). |

**`job`** is a `JobInfo`:

| Field                     | Type                             | Description                                                                  |
| ------------------------- | -------------------------------- | ---------------------------------------------------------------------------- |
| `id`                      | `string`                         | The job id.                                                                  |
| `lane`                    | `string`                         | The lane name.                                                               |
| `attempt`                 | `number`                         | The current attempt, 1 for the first run.                                    |
| `maxAttempts`             | `number`                         | Fixed at enqueue; a `one_more` retry raises it.                              |
| `enqueuedAt`              | `Date`                           | When the job was enqueued.                                                   |
| `globalConcurrencyLimits` | `readonly JobConcurrencyLimit[]` | Global concurrency limit keys and maxes, in lock order (by `<limit>:<key>`). |
| `schedule`                | `JobSchedule \| null`            | The schedule that added the job; else `null`. See below.                     |
| `runAt`                   | `Date`                           | When the job may start; jobs start in this order.                            |
| `startedAt`               | `Date`                           | When this attempt started, by the database clock.                            |
| `fairGroup`               | `string \| null`                 | The job's [fair group](#fair-groups), or `null`.                             |

**`job.globalConcurrencyLimits`**: `{ limit, key, max }` each, as in
[`JobRecord`](#jobrecord-and-joberror): `order.key(42)` is `{ limit: 'order', key: '42', max }`, `order` itself
`{ limit: 'order', key: null, max }`.

**`job.schedule`**, a `JobSchedule`, read from the job id: `key` (the schedule key; its lane is the job's lane),
`scheduledAt` (`Date`, the scheduled time, also when the job runs late) and `addedBy` (`'scheduled_time'`).

**`signal`** aborts with one of these `reason`s:

| `signal.reason`   | When                                                     |
| ----------------- | -------------------------------------------------------- |
| `JobTimeoutError` | The attempt ran past `timeout`; see [Timeout](#timeout). |
| `LeaseLostError`  | The runner lost the job's [lease](#stalls).              |
| `ShutdownError`   | [`runner.close`](#runnerclose) reached its deadline.     |

**Notes**

- **Stop on abort.** Pass `signal` to `fetch`, your driver or SDK, or check `signal.aborted`.
- **After an abort,** sqlane ignores how the handler ends; after a timeout the attempt fails.
- **`runAt`.** Retries, stalls, releases, `runner.drain({ includeDelayed })`, `jobs.retry()` and `jobs.rerun()` move
  it; waiting on a global limit key does not. `startedAt − runAt` is how late the job started.

**Example**

```ts
export const sendEmailHandler = defineHandler({
    lane: sendEmail,
    handler: async ({ payload, job, signal }) => {
        logger.info({ jobId: job.id, attempt: job.attempt });
        await fetch(mailApiUrl, { method: 'POST', body: JSON.stringify(payload), signal });
    },
});
```

#### How a handler ends

How your handler returns or throws tells sqlane what to do with the job.

| The handler               | What happens                                                                              |
| ------------------------- | ----------------------------------------------------------------------------------------- |
| returns or resolves       | The job completes; with a reply address, the value is the reply's result.                 |
| throws `RetryJobError`    | The attempt fails; the retry waits the error's `delay`.                                   |
| throws `FatalJobError`    | The job fails for good at once, even with attempts left.                                  |
| throws `RateLimitedError` | The job waits for its rate limit, without using an attempt; see below.                    |
| throws any other error    | The attempt fails; the job retries after its [backoff](#backoff) while attempts are left. |

See [Job lifecycle](#job-lifecycle) for statuses and events.

**The returned value.** sqlane reads it only when the job holds a [reply address](#replies-and-progress) as it ends;
otherwise it ignores it. The value must survive `JSON.stringify`, as a payload does, within `maxPayloadBytes`.
`undefined` becomes `null`. An invalid value still completes the job: its reply is an `error` with an
`InvalidResultError`, which also becomes the job's `lastError`, and sqlane logs a warning. No failure job is added.
A `ForwardedReply` that this run did not make is invalid too.

**`FatalJobError`.** Throw it when a retry cannot help. `details` carries structured data, such as the invalid
fields, to `lastError`, the failure job and the reply.

```ts
class FatalJobError extends SqlaneError {
    readonly code: 'FATAL_JOB';
    readonly details: unknown;
    constructor(message: string, options?: FatalJobErrorOptions); // ErrorOptions & { details?: unknown }
}
```

`details` must be JSON, at most 16 KiB of UTF-8. sqlane drops another value, with a warning and an `error` event
(operation `error_details`); the error still fails the job.

**`RetryJobError`.** Throw it when you know how long to wait. It uses an attempt. sqlane waits the `delay` as is,
without jitter; an invalid `delay` falls back to the [backoff](#backoff), a backoff function included.

```ts
class RetryJobError extends SqlaneError {
    readonly code: 'RETRY_JOB';
    readonly delay: Duration;
    constructor(message: string, options: RetryJobErrorOptions); // ErrorOptions & { delay: Duration }
}
```

**`RateLimitedError`.** Throw it when the other side limits your rate, such as with an HTTP 429. On the job's rate
limits, it uses no attempt.

```ts
type RateLimitedErrorOptions = { retryAfter: Duration; limit?: RateLimit | RateLimitKey; cause?: unknown };

class RateLimitedError extends SqlaneError {
    readonly code: 'RATE_LIMITED';
    readonly limit: RateLimit | RateLimitKey | undefined;
    readonly retryAfter: Duration;
    constructor(message: string, options: RateLimitedErrorOptions);
    constructor(options: RateLimitedErrorOptions);
}
```

| Option       | Type                                  | Description                                         |
| ------------ | ------------------------------------- | --------------------------------------------------- |
| `limit`      | a rate limit or a rate limit key      | The job's rate limit to pause; default all of them. |
| `retryAfter` | [`Duration`](#durations), 0 to 7 days | How long the limit starts no job.                   |
| `cause`      | `unknown`                             | The original error, as in `ErrorOptions`.           |

A `limit` that is not one of the job's rate limits, or a job with no rate limits at all, makes it act as a
`RetryJobError` with a `delay` of `retryAfter`: it then uses an attempt, and the backoff is not used.
For what the pause does, see [Concurrency and rate limits](#concurrency-and-rate-limits). Without a `message`, the
message names the key and the wait, such as `Rate limited on erp_api: retry after 60000 ms`. The constructor throws
`InvalidRateLimitError` when an option is invalid or unknown.

**Notes**

- The thrown error becomes the job's [`lastError`](#jobrecord-and-joberror).
- All three errors extend `SqlaneError`, with the `code` `FATAL_JOB`, `RETRY_JOB` or `RATE_LIMITED`. A thrown
  `JobCancelledError` is an ordinary error.

**Example**

```ts
const erpApi = defineRateLimit({ name: 'erp_api', max: 100, per: '1m' });
export const syncOrder = defineLane<{ orderId: number }>({ name: 'sync_order', globalRateLimits: () => [erpApi] });

export const syncOrderHandler = defineHandler({
    lane: syncOrder,
    handler: async ({ payload, signal }) => {
        const response = await fetch(`${erpUrl}/orders/${payload.orderId}`, { method: 'PUT', signal });
        if (response.status === 404) throw new FatalJobError(`Order ${payload.orderId} is not in the ERP`);
        if (response.status === 429) throw new RateLimitedError('ERP returned 429', { retryAfter: '1m' });
        if (response.status === 503) throw new RetryJobError('ERP is down', { delay: '1m' });
        if (!response.ok) throw new Error(`ERP answered ${response.status}`);
    },
});
```

#### `setProgress`

Sets the progress of this run, such as a percentage, for [`jobs.get`](#sqlanejobsget) and
[`jobs.list`](#sqlanejobslist) to show.

```ts
setProgress<V>(value: V & NoInfer<Jsonable<V>>): void
```

| Parameter | Type       | Description                                               |
| --------- | ---------- | --------------------------------------------------------- |
| `value`   | JSON value | The progress; the latest value replaces the earlier ones. |

**Returns** nothing. It is synchronous and never throws.

**Notes**

- **The value** must survive `JSON.stringify`, as a payload does, within `maxProgressBytes` of
  [`createSqlane`](#createsqlane). sqlane drops another value, with a warning and an `error` event (operation
  `progress_value`).
- **When it is written.** The runner writes the latest value of each run every `progressInterval` (default `'5s'`), in
  one write for all its runs. A value set and replaced within one interval is never written. A failed write emits an
  `error` event (operation `progress_write`), and the next interval tries again.
- **When it shows.** `JobRecord.progress` holds the value while the job runs this run. Once the run ends, by any path,
  it is `null`. The next run starts without progress.
- **After the run's end,** or once `signal` has aborted, sqlane ignores the call.
- **Cost.** A run that never calls it writes nothing.

**Example**

```ts
defineHandler({
    lane: renderInvoice,
    handler: async ({ payload, setProgress }) => {
        const pdfUrl = await renderPdf(payload.invoiceId, { onProgress: percent => setProgress({ percent }) });
        return { pdfUrl };
    },
});
```

#### `forwardReply`

Enqueues the next step of a pipeline and moves this job's reply address to it: the next step replies, this job does
not.

```ts
forwardReply<J extends LaneDefinition<any, R>>(params: ForwardReplyParams<J>): Promise<ForwardedReply<R>>
```

| Parameter        | Type              | Description                                                                                              |
| ---------------- | ----------------- | -------------------------------------------------------------------------------------------------------- |
| `lane`           | a lane definition | Required. The next step's lane; its `R` must be this lane's `R`.                                         |
| `payload`        | JSON value        | Required. The next job's payload, as in [`enqueue`](#sqlaneenqueue); `{}` when there is nothing to send. |
| the job settings | `JobSettings`     | Optional, beside them: the settings of [`enqueue`](#sqlaneenqueue) without `dedupeKey` and `replyTo`.    |

`ForwardReplyParams` is `enqueue`'s params without `connection`, `dedupeKey` and `replyTo`: `{ lane, payload }` and
`JobSettings` (`delay` or `runAt`, `maxAttempts`, `maxStalls`, `retention`, the global limits). A setting set to
`undefined` counts as absent. `connection`, `dedupeKey` and `replyTo` are unknown keys, also when set to `undefined`:
the forward sets them itself.

**Returns** a promise of a `ForwardedReply<R>`, once the next job and the move have committed. Return it from the
handler. Its one field, `nextJob`, is `{ id, created }` as `enqueue` returns it; `created` is `false` when an earlier
run of this job forwarded.

**Errors.** It throws synchronously:

| Error                | When                                                                                                       |
| -------------------- | ---------------------------------------------------------------------------------------------------------- |
| `InvalidParamsError` | Another call of this run is pending or has resolved, or the run has ended.                                 |
| `InvalidParamsError` | A key is unknown, `payload` is missing, or the call is positional: `forwardReply(lane, payload, options)`. |
| `InvalidParamsError` | The next lane is the reply lane of this job's address.                                                     |
| as `enqueue`         | The next job's lane, payload, settings or limits are invalid; see `enqueue`.                               |

The promise rejects:

| Error                 | When                                                                                                                |
| --------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `signal.reason`       | `signal` has aborted, before or during the call; no write.                                                          |
| `LeaseLostError`      | This run no longer owns its job.                                                                                    |
| `SchemaNotReadyError` | A table, column or index of sqlane is missing (`reason: 'missing_migrations'`), with the driver's error as `cause`. |

Other database errors reject too; sqlane first retries a deadlock or a serialization failure.

**Notes**

- **Errors fail the attempt.** A rejected call fails the attempt, even when the handler catches the error and returns.
  The job retries as after any error; throw `FatalJobError` to stop.
- **A job without a reply address** (none given, or moved by an earlier run) just enqueues the next job.
- **One step, once.** The next job's dedupe key is always `fwd:` and a hash of this job's id and `enqueuedAt`, 47
  characters. A retry after a committed forward, or a [`rerun`](#sqlanejobsrerun) while the next job is kept, finds
  that job (`created: false`) and starts no second pipeline. A rerun after cleanup deleted the next job starts a new
  one. For a dedupe key of your own, use `enqueue` and do not forward.
- **Its own transaction.** The call commits on the queue's pool, never in your transaction, and takes one of its
  connections. Size the pool for the forwards that the runner's handlers make at once.
- **The run's end waits.** The runner writes the run's end only after a pending call settles. When the call does not
  settle within 10 minutes of the handler's end, the runner gives the run up (an `error` event, operation
  `write_result`): the job [stalls](#stalls) and runs again.
- **The reply.** The next job's reply keeps `requestJob` and `correlation`, and its `replyNumber` goes on from this
  job's. `jobs.get` shows the move in this job's `replyTo.forwardedToJobId`.

**Example**

```ts
const parseFile = defineLane<{ fileUrl: string }, { importedCount: number }>({ name: 'import.parse_file' });
const loadRows = defineLane<{ rows: string[] }, { importedCount: number }>({ name: 'import.load_rows' });

defineHandler({
    lane: parseFile,
    handler: async ({ payload, forwardReply }) => {
        const rows = await parse(payload.fileUrl);
        return forwardReply({ lane: loadRows, payload: { rows } }); // a retry finds the same next job
    },
});
```

### `defineConcurrencyLimit`

Defines a concurrency limit: the most jobs that run at once under one limit key.

```ts
defineConcurrencyLimit(options: { name: string, max: number }): ConcurrencyLimit
```

| Option | Type           | Default  | Description                                             |
| ------ | -------------- | -------- | ------------------------------------------------------- |
| `name` | `string`       | required | The limit's name, matching `^[a-z][a-z0-9_.-]{0,127}$`. |
| `max`  | integer 1–1000 | required | The most jobs that run at once under one limit key.     |

**Returns** a frozen `ConcurrencyLimit`: `{ name, max, key }`.

**`limit.key(value)`** returns a frozen `ConcurrencyLimitKey`, `{ limit, key }`: `value` (a string or safe integer,
such as a customer id) gets its own count of `max` jobs, and `key` is `String(value)`. The limit without `key()` is
one limit key for all its jobs.

**Errors.**

| Error                          | When                                                                                                                                   |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| `ConfigError`                  | `defineConcurrencyLimit` gets an invalid `name` or `max`, an unknown option, or more than one argument.                                |
| `InvalidConcurrencyLimitError` | `key()` gets a value that is not a string or safe integer; or, at enqueue, a limit key is invalid or gets two `max` values in one job. |

**Notes**

- **Local or global.** `localConcurrencyLimits` takes the limit only, not `key()` results. See
  [Concurrency and rate limits](#concurrency-and-rate-limits).
- **A global limit key** is `name`, or `<name>:<value>` with `key()`: at most 255 printable ASCII characters, no space
  at either end.

**Example.** At most 2 syncs at once per customer, and 100 in all:

```ts
const perCustomer = defineConcurrencyLimit({ name: 'sync_per_customer', max: 2 });
const allSyncs = defineConcurrencyLimit({ name: 'sync_all', max: 100 });

export const syncCustomer = defineLane<{ customerId: number }>({
    name: 'sync_customer',
    timeout: '5m',
    globalConcurrencyLimits: ({ payload }) => [perCustomer.key(payload.customerId), allSyncs],
});
```

### `defineRateLimit`

Defines a rate limit: the most job starts in a period, such as 5000 per hour.

```ts
defineRateLimit(options: { name: string, max: number, per: Duration, burst?: number }): RateLimit
```

| Option  | Type                                  | Default  | Description                                             |
| ------- | ------------------------------------- | -------- | ------------------------------------------------------- |
| `name`  | `string`                              | required | The limit's name, matching `^[a-z][a-z0-9_.-]{0,127}$`. |
| `max`   | integer 1–1,000,000                   | required | The most starts per `per`, on average.                  |
| `per`   | [`Duration`](#durations), 1 ms to 7 d | required | The period of `max`.                                    |
| `burst` | integer 1–`max`                       | `1`      | How many starts may come at once after a quiet time.    |

**Returns** a frozen `RateLimit`: `{ name, max, per, burst, key, cost }`. `per` is in milliseconds.

**`limit.key(value, { cost? })`** returns a frozen `RateLimitKey`, `{ limit, key, cost }`: `value` (a string or safe
integer, such as an API token) gets its own quota, and `key` is `String(value)`. The options' type is
`RateLimitKeyOptions`.

**`limit.cost(n)`** returns a `RateLimitKey` with `key: null`: the whole limit, with a cost of `n`.

**Cost.** A start with cost `n` (1–`burst`, default 1) takes the quota of `n` starts.

**Errors.**

| Error                   | When                                                                                                                                               |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ConfigError`           | `defineRateLimit` gets an invalid or unknown option or more than one argument, or `max` is above the microseconds of `per`.                        |
| `InvalidRateLimitError` | `key()` gets a value that is not a string or safe integer, a cost outside 1–`burst`, or an unknown option; `cost()` gets a cost outside 1–`burst`. |
| `InvalidRateLimitError` | At enqueue, a limit key is invalid or gets two settings in one job.                                                                                |

**Notes**

- **Local or global.** `localRateLimits` takes the limit only; each start costs 1. For spacing and `burst`, see
  [Concurrency and rate limits](#concurrency-and-rate-limits).
- **A global limit key** has the same rules as a concurrency limit key. A rate limit and a concurrency limit never
  share a limit key, even with the same name.

**Example.** 5000 GitHub calls per hour per token:

```ts
const githubApi = defineRateLimit({ name: 'github_api', max: 5000, per: '1h', burst: 50 });

export const syncRepo = defineLane<{ tokenId: string, repo: string }>({
    name: 'sync_repo',
    globalRateLimits: ({ payload }) => [githubApi.key(payload.tokenId)],
});
```

### `defineSchedule`

Defines a code-defined schedule: a timing that adds a job to a lane at each scheduled time. Mount it in a runner to
fire it.

```ts
defineSchedule<J extends LaneDefinition, P = JsonValue>(options: ScheduleOptions<J, P>): ScheduleDefinition<HandlerPayload<J>>

type ScheduleOptions<J extends LaneDefinition = LaneDefinition, P = JsonValue> =
    { lane: J, key: string, timing: ScheduleTiming } & ScheduleSettings & PayloadField<J, P>;
```

| Option    | Type                                 | Default    | Description                                                                          |
| --------- | ------------------------------------ | ---------- | ------------------------------------------------------------------------------------ |
| `lane`    | a lane definition                    | required   | The lane of the jobs, as [`defineLane`](#definelane) returns it.                     |
| `key`     | `string`                             | required   | Names the schedule within its lane: 1–64 printable ASCII characters; case-sensitive. |
| `timing`  | `{ cron, timeZone? }` \| `{ every }` | required   | When it fires; see [Schedules](#schedules).                                          |
| `payload` | JSON value                           | required   | The payload of every job: the lane's payload type; `{}` for none.                    |
| `labels`  | `Record<string, string>`             | `{}`       | Up to 16 names with string values.                                                   |
| `catchUp` | `'latest'` \| `'none'`               | `'latest'` | Times that passed while no runner fired it: one job for the latest, or none.         |
| `overlap` | `'allow'` \| `'prevent'`             | `'allow'`  | `'prevent'`: a time adds no job while a job of the schedule is unfinished.           |
| `jitter`  | [`Duration`](#durations) \| `null`   | none       | The most delay after each scheduled time, up to `'1d'` and up to `every`.            |

**`timing`**: `{ cron: string, timeZone?: string }` reads a 5-field cron on the wall clock of `timeZone` (an IANA
name, default `'UTC'`); `{ every: Duration }` is an interval from `'1s'` to `'1d'`, counted from 1970-01-01 00:00 UTC.
See [Timing](#timing), [Cron syntax](#cron-syntax), [catch-up](#on-time-late-and-catch-up), [overlap](#overlap) and
[jitter](#jitter).

`ScheduleOptions` is the literal of a schedule in code and in the database alike: the same object goes to
`defineSchedule` and to [`sqlane.schedules.create`](#sqlaneschedulescreate-and-createmany) or
[`upsert`](#sqlaneschedulesupsert-and-upsertmany), so a schedule moves between them by copy and paste.

**Returns** a frozen `ScheduleDefinition<P>`: `{ lane, key, timing, payload, labels, catchUp, overlap, jitter }`,
`payload` as a frozen JSON copy.

**Errors.** `defineSchedule` throws `ConfigError` (message prefix `defineSchedule("<lane>")`) when:

- `lane` is not a lane definition, an option is unknown (also one set to `undefined`), or `catchUp` or `overlap` has
  another value;
- `payload` is missing: `defineSchedule("<lane>"): "payload" is required: pass {} for none`;
- `key` is missing, or not 1–64 printable ASCII characters without a space at either end;
- `timing` is missing, has an unknown key (also one set to `undefined`), has not exactly one of `cron` and `every`, or
  has `timeZone` with `every`;
- `cron` is invalid or never fires in the next 50 years, such as `'0 0 30 2 *'`; `timeZone` is unknown;
- `every` is under `'1s'` or over `'1d'`;
- `jitter` is not positive, over `'1d'`, or over `every`;
- a label name or value is invalid, or there are more than 16;
- `payload` does not survive `JSON.stringify`.

A positional call `defineSchedule(lane, options)` throws `ConfigError`:
`defineSchedule(): takes one object: defineSchedule({ lane, key, timing, payload, ...settings })`.

[`runner.mount()`](#runnermount) throws `ConfigError` when sqlane would refuse the schedule's job, such as a payload
larger than `maxPayloadBytes`, or when the runner already mounts a schedule with the same lane and key.

**Notes**

- **Firing.** Only a started runner that mounts the schedule fires it, with or without the lane's handler.
- **The lane and key** name the schedule in every process on the database; a new `key` makes a new schedule.
- **The jobs** are ordinary jobs of the lane; the handler reads the scheduled time in `job.schedule.scheduledAt`.

**Example**

```ts
export const nightlyReport = defineSchedule({
    lane: buildReport,
    key: 'nightly',
    timing: { cron: '0 3 * * *', timeZone: 'Europe/Berlin' },
    payload: { reportId: 'nightly' },
});

runner.mount([buildReportHandler, nightlyReport]); // in the worker
```

### `defineDatabaseScheduleFiring`

Makes a runner fire the database-defined schedules of a lane, without a handler of it: their jobs wait for the
runners that handle the lane. Code-defined schedules fire where they are mounted.

```ts
defineDatabaseScheduleFiring<J extends LaneDefinition>(
    options: DatabaseScheduleFiringOptions<J>,
): DatabaseScheduleFiring<HandlerPayload<J>>

type DatabaseScheduleFiringOptions<J extends LaneDefinition = LaneDefinition> = { lane: J };
```

**Returns** a frozen `DatabaseScheduleFiring`: `{ lane }`, a part of [`runner.mount`](#runnermount).

**Errors.** `ConfigError` (message prefix `defineDatabaseScheduleFiring()`) when `lane` is not a lane definition, or an
option is unknown. A lane alone, `defineDatabaseScheduleFiring(lane)`, throws `ConfigError`:
`defineDatabaseScheduleFiring(): takes one object: defineDatabaseScheduleFiring({ lane })`.

**Notes**

- **Who fires a database-defined schedule.** A started runner that mounts a handler of its lane, or
  `defineDatabaseScheduleFiring({ lane })`. Mount it in a service that stays up when the lane's workers scale to zero.
- **No row, no cost.** A runner reads the soonest due time of its lanes once per poll, on a write's wake, and at that
  time. Lanes without database-defined schedules cost nothing more.
- **The lane definition** of the firing runner builds the jobs, as a handler's would.
- [`runner.getLaneStatus({ lane }).firesDatabaseSchedules`](#runnergetlanestatus-and-getschedulestatus) is `true` when
  a handler or a firing of the lane is mounted.

**Example**

```ts
import { defineDatabaseScheduleFiring } from '@sqlane/core';

schedulerRunner.mount([defineDatabaseScheduleFiring({ lane: buildReport })]); // a service that stays up
```

### `nextScheduledTimes`

The next scheduled times of a timing, for display or to check user input. No database.

```ts
nextScheduledTimes(params: NextScheduledTimesParams): Date[]
```

| Parameter | Type                                       | Default  | Description                              |
| --------- | ------------------------------------------ | -------- | ---------------------------------------- |
| `timing`  | `ScheduleTiming` \| `StoredScheduleTiming` | required | An input timing, or a record's `timing`. |
| `count`   | integer, 1–100                             | `1`      | How many times.                          |
| `after`   | `Date`                                     | now      | The times are strictly after it.         |

**Returns** instants, soonest first; fewer than `count` only when the timing has no more. It ignores pauses and
jitter. An input `{ every }` counts from `after`.

**Errors.** `InvalidScheduleError` (`invalidFields`) for an invalid timing, such as one with an unknown key (also one
set to `undefined`), or a stored one this version cannot read (`cron` and `every` both `null`); `InvalidParamsError`
for `count`, `after` or an unknown param.

**Example**

```ts
nextScheduledTimes({ timing: { cron: '30 2 * * *', timeZone: 'Europe/Berlin' }, count: 2 });
```

### `backoffDelay`

The wait that a backoff rule gives after an attempt, with its jitter. For a
[backoff function](#a-backoff-function) that keeps a built-in curve for some errors. No database.

```ts
backoffDelay(params: { rule, attempt }): number
```

| Param     | Type                                                                         | Default  | Description                                                   |
| --------- | ---------------------------------------------------------------------------- | -------- | ------------------------------------------------------------- |
| `rule`    | `BackoffRule`: an `'exponential'`, `'fixed'` or `'list'` [backoff](#backoff) | required | Not a function.                                               |
| `attempt` | integer ≥ 1                                                                  | required | The attempt that failed: `job.attempt` in a backoff function. |

**Returns** an integer of milliseconds: what sqlane would wait after `attempt` if `rule` were the lane's backoff. The
rule's jitter applies, `0.2` unless it sets one; with `jitter: 0` the result is exact.

**Errors.** `InvalidParamsError` (message prefix `backoffDelay`) when a param is missing or unknown, `rule` is not a
valid rule, a function included, or `attempt` is not an integer ≥ 1. In a backoff function, that error is a throw:
the job retries after the default backoff.

**Example**

```ts
backoffDelay({ rule: { type: 'list', delays: ['10s', '1m'], jitter: 0 }, attempt: 3 }); // 60000
backoffDelay({ rule: { type: 'exponential', delay: '5s', maxDelay: '1h' }, attempt: 2 }); // 8000 to 10000
```

## sqlane instance

The sqlane instance that [`createSqlane`](#createsqlane) returns enqueues jobs, reads and changes them, and manages the
tables. Its namespaces have the types `SqlaneJobs<C>`, `SqlaneLanes<C>`, `SqlaneSchedules<C>` and `SqlaneSchema`. It
needs no runner, so a web process or a script uses it alone. It works before
[`runner.start()`](#runnerstart) and, except for `createRunner` and schema changes, after
[`sqlane.close()`](#sqlaneclose).

### `createSqlane`

Creates the sqlane instance over your database. It connects, migrates and starts nothing.

```ts
createSqlane<C>(options: SqlaneOptions<C>): Sqlane<C>
```

| Option             | Type                            | Default                      | Description                                                                                                             |
| ------------------ | ------------------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `adapter`          | `Adapter<C>`                    | required                     | Your driver's or ORM's [adapter](#adapters), over a small pool of sqlane's own.                                         |
| `tablePrefix`      | `string`                        | `'sqlane_'`                  | Prefix of sqlane's tables; matches `^[a-z][a-z0-9_]{0,31}$`.                                                            |
| `defaults`         | `JobDefaults`                   | see below                    | Job options of every lane that does not set its own.                                                                    |
| `hint`             | [`Hint`](#hint) \| `null`       | `null`                       | Wakes the other processes when a lane has work.                                                                         |
| `logger`           | `Logger`                        | none (no logs)               | Receives sqlane's logs; also the runner's default logger.                                                               |
| `onEvent`          | `(event: SqlaneEvent) => void`  | none                         | Receives every [event](#events) of the runners and of this instance.                                                    |
| `pollInterval`     | [`Duration`](#durations) > 0    | `'5s'`                       | How often a started runner looks for jobs when nothing wakes it; for database-defined schedules, at least every minute. |
| `maxPayloadBytes`  | integer ≥ 1                     | `262144`                     | Largest payload, in UTF-8 bytes of its JSON text (256 KiB).                                                             |
| `cleanup`          | `boolean`                       | `true`                       | Lets started runners delete jobs whose [retention](#retention) has ended, with their payloads.                          |
| `progressInterval` | [`Duration`](#durations) > 0    | `'5s'`                       | How often a runner writes the [progress](#setprogress) of its jobs.                                                     |
| `maxProgressBytes` | integer, 1 to `maxPayloadBytes` | `min(4096, maxPayloadBytes)` | Largest progress value, in UTF-8 bytes of its JSON text.                                                                |

**`adapter`** fixes `C`: the connections and transactions that `enqueue` accepts. sqlane claims jobs (a runner claims
a job when it takes a due one to run it) and writes results through its pool.

**`defaults`.** Each omitted field keeps its built-in default. Lanes and enqueue settings override
them; see [Where job options come from](#where-job-options-come-from).

| Field         | Type                         | Built-in default                                            |
| ------------- | ---------------------------- | ----------------------------------------------------------- |
| `maxAttempts` | integer ≥ 1                  | `3`                                                         |
| `maxStalls`   | integer ≥ 0                  | `2`                                                         |
| `backoff`     | [`Backoff`](#backoff)        | see [Backoff](#backoff)                                     |
| `retention`   | `{ completed?, failed? }`    | `{ completed: '1h', failed: '30d' }`, each field on its own |
| `timeout`     | [`Duration`](#durations) > 0 | none: an attempt may run without end                        |

**`logger`.** Methods `debug`, `info`, `warn` and `error`, each `(object: object, message?: string)` (the type
`LogFn`), so pino fits as it is. [`createRunner`](#createrunner) can give the runner its own.

| Level   | What sqlane logs                                                                                     |
| ------- | ---------------------------------------------------------------------------------------------------- |
| `debug` | Transient errors that sqlane retried at once.                                                        |
| `info`  | Recoveries, such as schedules that add their jobs again.                                             |
| `warn`  | What sqlane works around, such as a clock skew or an old database server.                            |
| `error` | Failed operations (each also emits an `error` event) and jobs that fail for good (a `failed` event). |

**`onEvent`** is called synchronously. When it throws, sqlane logs the error through `logger.error` and carries on.

**Returns** `Sqlane<C>`: [`enqueue`](#sqlaneenqueue), [`enqueueMany`](#sqlaneenqueuemany), [`close`](#sqlaneclose),
and the groups `jobs`, `lanes`, `schedules` and `schema`.

**Errors.** Throws `ConfigError` when `adapter` is missing; an option or `defaults` field is unknown or invalid, such
as a `maxProgressBytes` above `maxPayloadBytes`; `hint` lacks `publish` and `subscribe` functions; or you pass both
`hint` and an adapter with `notify: true`.

**Notes**

- Create one instance per process, and share it.
- A PostgreSQL adapter with `notify: true` wakes the other processes itself, without `hint`.
- Call [`sqlane.schema.migrate()`](#sqlaneschemamigrate) once before the first enqueue, for example at deploy.

**Example**

```ts
export const sqlane = createSqlane({
    adapter: pgAdapter(new Pool({ max: 3 }), { dialect: 'postgres', notify: true }),
    defaults: { timeout: '10m' },
    logger: pino(),
});
```

### `sqlane.enqueue`

Adds one job to a lane, in your transaction or in a short transaction of its own.

```ts
sqlane.enqueue(params: EnqueueParams): Promise<EnqueueResult>
```

| Parameter        | Type                                                  | Description                                                                         |
| ---------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `connection`     | a pool, an ORM instance, or a client in a transaction | Required. Where sqlane writes the job.                                              |
| `lane`           | a lane definition                                     | Required. The job's lane, as [`defineLane`](#definelane) returns it.                |
| `payload`        | JSON value                                            | Required. The data that the handler receives; `{}` when there is nothing to send.   |
| the job settings | see below                                             | Optional, beside the others: `dedupeKey`, `delay` or `runAt`, overrides, `replyTo`. |

The type of the params is `EnqueueParams<C, J>`: `{ connection, lane, payload }` and the job settings,
`EnqueueSettings` (`JobSettings` with `dedupeKey` and `replyTo`). A setting set to `undefined` counts as absent; its
type takes `undefined` too, also under `exactOptionalPropertyTypes`. An unknown key is an `InvalidParamsError`, and so
are the call-level keys that are reserved for later releases: `jobs`, `mode` and every `if…` key, whatever their value,
`undefined` too.

**`connection`** decides when the job becomes visible:

- A client in your transaction: after your commit; a rollback discards the job. Open the transaction before you pass
  the client: sqlane cannot always tell, and a client outside a transaction is not supported.
- A pool, or an ORM instance outside a transaction: at once; sqlane commits the job in a short transaction of its own.

It is required: `undefined` or `null` is an `InvalidParamsError` before any query. Every method that takes a
`connection` takes these; see [What `enqueue` accepts](adapters.md#what-enqueue-accepts).

**`payload`** is required for every lane, typed or not: write `payload: {}` when there is nothing to send. It must
survive `JSON.stringify`, without lone surrogates or NUL characters, within [`maxPayloadBytes`](#createsqlane). The
handler gets a JSON round trip: a `Date` arrives as a string. A typed lane, such as
`defineLane<{ userId: number }>(…)`, lets TypeScript check it; a lane without a payload type takes any JSON value.

**Job settings.** All optional.

| Setting                   | Type                             | Description                                                                     |
| ------------------------- | -------------------------------- | ------------------------------------------------------------------------------- |
| `dedupeKey`               | `string`                         | Gives the job a fixed id, so a second enqueue with it adds nothing.             |
| `delay`                   | [Duration](#durations)           | How long the job waits before it may start; default `0`.                        |
| `runAt`                   | `Date`                           | When the job may start; not together with `delay`.                              |
| `maxAttempts`             | integer ≥ 1                      | The most times the job runs before it fails.                                    |
| `maxStalls`               | integer ≥ 0                      | The most stalls the job survives before it fails.                               |
| `retention`               | `{ completed?, failed? }`        | How long the finished job is kept, merged field by field with the lane's.       |
| `globalConcurrencyLimits` | array of limits or limit keys    | Replaces the lane's global concurrency limits; `[]` clears them.                |
| `globalRateLimits`        | array of limits or limit keys    | Replaces the lane's global rate limits; `[]` clears them.                       |
| `replyTo`                 | `{ lane, correlation? } \| null` | Where the job's end is sent: see [Replies and progress](#replies-and-progress). |

An omitted setting comes from [the lane or `defaults`](#where-job-options-come-from). `backoff`, `timeout`,
`failureLane` and `fairGroup` are lane settings only.

**Returns** a promise of an [`EnqueueResult`](#enqueueresult), `{ id, created }`: the job id, and `true` only when
this call added the job.

**Errors.** `enqueue` checks everything before it writes, so a rejected call adds no job.

| Error                          | When                                                                                                                               |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `InvalidParamsError`           | `connection` is `undefined` or `null`, `payload` is `undefined`, a key is unknown or reserved, or the call is positional.          |
| `InvalidParamsError`           | The lane, payload, a setting, the dedupe key or the lane's fair group result is invalid.                                           |
| `InvalidParamsError`           | `replyTo` is invalid; see the notes.                                                                                               |
| `PayloadTooLargeError`         | The payload JSON is larger than `maxPayloadBytes`.                                                                                 |
| `InvalidConcurrencyLimitError` | A global concurrency limit or its limit key is invalid, or the job has more than 10.                                               |
| `InvalidRateLimitError`        | A global rate limit is invalid, or the job has more than 10 limit keys in all.                                                     |
| `SchemaNotReadyError`          | A table, column or index of sqlane is missing (`reason: 'missing_migrations'`), with the driver's error as `cause`; see the notes. |

Other errors from the database, the driver or the lane's `fairGroup` function pass through unchanged. See
[Errors](#errors).

**Notes**

- **A positional call.** `enqueue(connection, lane, payload, options)` rejects with an `InvalidParamsError` that
  names the one-object form: `enqueue(): takes one object: enqueue({ connection, lane, payload, ...settings })`.
- **A missing table.** Run [`schema.migrate`](#sqlaneschemamigrate). For a job with a fair group, the message of
  the `SchemaNotReadyError` names the migration `0011_fair_groups`.
- **Dedupe key.** 1 to 120 printable ASCII characters, no leading or trailing space, not starting with `schedule:`.
  The same dedupe key in two lanes gives two jobs.
- **An existing job.** When a job with the same id exists, in any status, `enqueue` ignores the call's settings and
  payload and returns `{ id, created: false }` (a [dedupe hit](#enqueueresult)). The id is free again once the job is
  removed or cleaned up. `replyTo` is ignored too: the existing job keeps its own reply address, or none. Put what
  identifies the requester in the dedupe key.
- **`replyTo.lane`** is a lane definition of the same tables (database and `tablePrefix`). It is not the job's own
  lane, and has no global limits and no fair group. Its `R` must match the job lane's `R`; any lane accepts an untyped
  reply lane.
- **`replyTo.correlation`** is your data, returned unchanged in each reply: JSON, at most 4 KiB, default `null`.
  TypeScript requires it unless the reply lane's correlation type allows `null`.
- **`delay`** counts from the database clock.
- **Global limits.** On a lane with a `fairGroup`, only `[]` is allowed. See
  [Concurrency and rate limits](#concurrency-and-rate-limits) and [Fair groups](#fair-groups).
- **Waking runners.** A new job wakes the lane's runners: in this process at once, in others through [`hint`](#hint)
  or PostgreSQL `notify`, else at their next poll. After `sqlane.close()`, other processes are not woken.
- **A generic wrapper.** A function generic over the lane that takes an `EnqueueParams<C, J>` passes it to `enqueue`
  without type arguments, and so do wrappers over `EnqueueManyParams<C, J>`, `EnqueueManyJob<J>[]` and
  `ForwardReplyParams<J>`: import these types from `@sqlane/core`. A job spread into new params with a generic lane,
  `enqueue({ connection, lane, ...job })`, needs the lane type: `enqueue<J>(…)`.

**Example**

```ts
await client.query('BEGIN');
await client.query('INSERT INTO users (id, email) VALUES ($1, $2)', [userId, email]);
const { id, created } = await sqlane.enqueue({
    connection: client,
    lane: sendWelcome,
    payload: { userId },
    dedupeKey: `welcome-${userId}`,
});
await client.query('COMMIT');

await sqlane.enqueue({ connection: pool, lane: nightlyCleanup, payload: {} }); // no payload type: still required
```

### `sqlane.enqueueMany`

Adds many jobs of one lane in one call, in your transaction or in a short transaction of its own.

```ts
sqlane.enqueueMany(params: EnqueueManyParams): Promise<EnqueueResult[]>
```

| Parameter    | Type                                                  | Description                                                                                                       |
| ------------ | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `connection` | a pool, an ORM instance, or a client in a transaction | Required. Where sqlane writes the jobs, as in `enqueue`.                                                          |
| `lane`       | a lane definition                                     | Required. The lane of every job: one lane per call.                                                               |
| `jobs`       | array of `EnqueueManyJob`                             | Required. One entry per job: `{ payload, ...settings }`, the params of `enqueue` without `connection` and `lane`. |

A job is an `enqueue` call minus `connection` and `lane`: it spreads into one, `enqueue({ connection, lane, ...job })`.
Its `payload` is required, and its settings sit beside it, as in [`enqueue`](#sqlaneenqueue). A job has no `lane` of
its own: the key is unknown.

**Returns** one [`EnqueueResult`](#enqueueresult) per job, in order. An empty `jobs` returns `[]`.

**Errors.** Every job is checked before any write, so one bad job adds no job. `InvalidParamsError` when
`connection` is missing (also with `jobs: []`), when `jobs` is not an array, when a job has an unknown key, or has the
key `options` (the message says to put the settings beside `payload`), or when the call is positional,
`enqueueMany(connection, lane, items)`; each job can raise the errors of `enqueue`. The message of a job's error names
its index: `enqueueMany("send_email"): jobs[3]: …`.

**Notes**

- **The connection.** All jobs commit or roll back together: with your transaction, or in one of sqlane's own.
- **Dedupe keys.** When jobs share a dedupe key, the first adds the job; later ones, and jobs whose job already
  exists, get `created: false`.
- **Waking runners.** At least one new job wakes the lane's runners once.
- **One lane per call.** For several lanes, make one call per lane in the same transaction. Likewise, all jobs of
  one call share one reply lane type: make one call per reply lane type.
- **Payload types.** On a lane without a payload type, one call may mix payloads, such as `{ a: 1 }`, `{ b: 'x' }`
  and `1`, inline or in an array built before the call; each is checked as JSON. In a prebuilt array whose payloads
  differ in a nested object, annotate the array: `const jobs: EnqueueManyJob<typeof lane>[] = …`.

**Example**

```ts
const results = await sqlane.enqueueMany({
    connection: trx,
    lane: syncUser,
    jobs: users.map(user => ({ payload: { userId: user.id }, dedupeKey: `user-${user.id}`, maxAttempts: 5 })),
});
const added = results.filter(result => result.created).length;
```

### `sqlane.jobs.get`

Reads one job by its id, with its payload.

```ts
sqlane.jobs.get<P = any>(params: JobGetParams): Promise<JobRecord<P> | null>
```

`JobGetParams`:

| Parameter | Type     | Description                                                        |
| --------- | -------- | ------------------------------------------------------------------ |
| `jobId`   | `string` | The full job id, as [`sqlane.enqueue`](#sqlaneenqueue) returns it. |

**Returns** a [`JobRecord`](#jobrecord-and-joberror), or `null` when no job has this id (also after cleanup).

**Errors.** `InvalidParamsError` when `jobId` is not a string, a key is unknown, or the call is positional,
`jobs.get(jobId)`: `jobs.get(): takes one object: jobs.get({ jobId })`. `SchemaNotReadyError`
(`reason: 'missing_migrations'`, the driver's error as `cause`) when a table, column or index of sqlane is missing.
Other database and driver errors pass through. See [Errors](#errors).

**Notes**

- **Job ids** are `<lane>:<dedupeKey>`, a schedule's job id, or a ULID. Pass the full id, not the dedupe key.
- **Strings that cannot be ids** (empty, over 255 characters, not printable ASCII, or with a leading or trailing
  space) resolve to `null` without a query.
- **`payload`** is included whenever the database holds one: in every status, until the job is deleted. A job has
  none only after a manual change of the tables.
- **`P`** is a TypeScript type only; sqlane does not check it.
- **Connections.** `get` reads with the adapter's pool, outside your transactions, without a lock. It works before
  `runner.start()` and after `close()`.

**Example**

```ts
const job = await sqlane.jobs.get<{ reportId: string }>({ jobId: reportJobId });
```

### `sqlane.jobs.list`

Lists the jobs of one lane, or of one reply lane across all lanes, newest first, one page at a time.

```ts
sqlane.jobs.list<J extends LaneDefinition | string>(params: JobListParams<J>): Promise<JobPage<HandlerPayload<J>>>
```

`JobListParams`:

| Parameter        | Type               | Default  | Description                                                    |
| ---------------- | ------------------ | -------- | -------------------------------------------------------------- |
| `filter`         | `JobFilter`, below | required | Which jobs.                                                    |
| `pageSize`       | integer, 1–1000    | `100`    | The most jobs on one page.                                     |
| `cursor`         | `string \| null`   | `null`   | The previous page's `nextCursor`; `null` reads the first page. |
| `includePayload` | `boolean`          | `false`  | Adds each job's `payload` to its record.                       |

**Filter**

| Field         | Type                                                | Default                      | Description                                                            |
| ------------- | --------------------------------------------------- | ---------------------------- | ---------------------------------------------------------------------- |
| `lane`        | a lane definition or a lane name                    | required, unless `replyLane` | The lane whose jobs `list` returns.                                    |
| `replyLane`   | a lane definition or a lane name                    | none                         | Keeps only jobs whose reply address has this lane.                     |
| `status`      | [`JobStatus`](#job-lifecycle) or a list of statuses | every status                 | Keeps only jobs with one of these statuses.                            |
| `scheduleKey` | `string`                                            | none                         | With `lane`: keeps only the jobs of the lane's schedule with this key. |

**Returns** a page:

| Field        | Type                                     | Description                                         |
| ------------ | ---------------------------------------- | --------------------------------------------------- |
| `jobs`       | [`JobRecord[]`](#jobrecord-and-joberror) | The jobs of the page, newest first.                 |
| `nextCursor` | `string \| null`                         | The next page's cursor, or `null` on the last page. |

**Errors.** `list` rejects with `InvalidParamsError` when:

| Argument                                 | Invalid when                                                                              |
| ---------------------------------------- | ----------------------------------------------------------------------------------------- |
| `params` or `filter`                     | Not an object, or has an unknown field; a known field set to `undefined` is absent.       |
| the call                                 | A positional call `jobs.list(filter, options)`, a filter key beside `filter`, or `limit`. |
| `lane`, `replyLane` or `status`          | `lane` is missing without `replyLane`, or `lane` or `replyLane` is invalid.               |
| `status`                                 | `status` holds an unknown status, is empty or repeats one.                                |
| `pageSize`, `includePayload` or `cursor` | A value is invalid, or `cursor` is not from `list` or belongs to another filter.          |

The messages name the one-object form: `jobs.list(): takes one object: jobs.list({ filter, pageSize, cursor,
includePayload })`, `jobs.list(): "lane" is a filter key: jobs.list({ filter: { lane, … } })` and
`jobs.list: the page size is "pageSize": jobs.list({ filter, pageSize })`.

It rejects with `SchemaNotReadyError` (`reason: 'missing_migrations'`, the driver's error as `cause`) when a table,
column or index of sqlane is missing. Other database and driver errors pass through. See [Errors](#errors).

**Notes**

- **Order.** By `enqueuedAt`, then id in descending byte order; no two jobs tie.
- **Which jobs.** Finished ones too, until cleanup deletes them ([Retention](#retention)).
- **Typed payloads.** A lane definition gives `payload` the lane's type; a lane name, or no `lane`, gives `any`.
- **`replyLane`** matches `JobRecord.replyTo.lane`, also after the job forwarded its address. Without `lane`, a client
  finds its jobs in the lanes of a service's pipeline, which it does not know.
- **Cost of `replyLane` alone.** `list` reads the reply lane's kept jobs, newest first, until the page fills. With a
  `status` that few of them have, it reads them all: add `lane`, or keep a short retention on the requests.
- **Connections.** As [`jobs.get`](#sqlanejobsget).

**Paging**

- Pass the same params with each `nextCursor` as `cursor` (`params = { ...params, cursor: page.nextCursor }`) until
  it is `null`. Keep the same filter: leaving out `status` differs from listing all five. `pageSize` and
  `includePayload` may change.
- **TypeScript.** Declare the params with their type (`let params: JobListParams<typeof lane>`) and reassign them, as
  in the example: TypeScript infers `page`. A loop that builds each call's params from the previous page's cursor
  (`list({ ...params, cursor })` with `cursor = page.nextCursor`) needs `page` annotated (`JobPage<…>`): `list` is
  generic, so TypeScript would infer `page` and `cursor` from each other (error TS7022 under `noImplicitAny`, an
  `any` page without it).
- A cursor is opaque and works from any process on the same tables. It grants nothing: not an access token.
- A page may hold fewer jobs than `pageSize`, even none, while `nextCursor` is set.
- Each page applies `status` when read, and holds only jobs after the previous page's last. A job enqueued while you
  page shows only on a new first page.

**Example**

```ts
// The steps of this client's requests that run now, with their progress
const { jobs } = await sqlane.jobs.list({ filter: { replyLane: invoiceRendered, status: 'running' } });

// The failed reports with their payloads, 50 at a time
let params: JobListParams<typeof buildReport> = {
    filter: { lane: buildReport, status: 'failed' },
    pageSize: 50,
    includePayload: true,
};
for (;;) {
    const page = await sqlane.jobs.list(params);
    for (const job of page.jobs) console.log(job.id, job.payload?.reportId);
    if (page.nextCursor === null) break;
    params = { ...params, cursor: page.nextCursor };
}
```

### `sqlane.jobs.retry`, `rerun`, `cancel` and `remove`

`retry` runs failed jobs again, `rerun` runs completed jobs again, `cancel` fails waiting jobs, and `remove` deletes
jobs, many per call. They share parameters, result and transaction rules. See [Job lifecycle](#job-lifecycle).

```ts
sqlane.jobs.retry(params: RetryParams): Promise<BulkResult>
sqlane.jobs.rerun(params: BulkParams): Promise<BulkResult>
sqlane.jobs.cancel(params: BulkParams): Promise<BulkResult>
sqlane.jobs.remove(params: BulkParams): Promise<BulkResult>
```

| Method   | Changes jobs in status (never `running`)    | Default `status` of `matching` |
| -------- | ------------------------------------------- | ------------------------------ |
| `retry`  | `failed`                                    | `'failed'`                     |
| `rerun`  | `completed`                                 | `'completed'`                  |
| `cancel` | `pending`, `blocked`                        | both                           |
| `remove` | `pending`, `blocked`, `completed`, `failed` | all four                       |

**Parameters.** One object: `RetryParams` for `retry`, `BulkParams` for the others, both a `JobTargets` with more
fields. Pass exactly one of `jobIds` and `matching`. `undefined` counts as absent.

| Parameter               | Type                                                  | Default    | Description                                                                   |
| ----------------------- | ----------------------------------------------------- | ---------- | ----------------------------------------------------------------------------- |
| `connection`            | a pool, an ORM instance, or a client in a transaction | required   | Where the call runs; see Transactions below.                                  |
| `jobIds`                | `string[]`                                            | —          | Full job ids, 1 to 1000 distinct ones; repeats count once.                    |
| `matching`              | `JobScope`                                            | —          | Every job that matches when the call runs; see below.                         |
| `mode`                  | `'atomic'` \| `'batches'`                             | `'atomic'` | One transaction, or one per batch of up to 1000 jobs.                         |
| `ifIgnored`             | `'report'` \| `'throw'`                               | `'report'` | With `jobIds`: `'throw'` rejects the whole call when any id would be ignored. |
| `includeAffectedJobIds` | `boolean`                                             | `false`    | Adds the changed jobs' ids to the result.                                     |
| `budget`                | `'reset'` \| `'one_more'`                             | `'reset'`  | `retry` only; see [`retry`](#sqlanejobsretry).                                |

`connection` is required, except with `mode: 'batches'`. That mode takes `matching` and no `connection`: it runs on
sqlane's own pool. An id that cannot be a job id finds no job, as with [`jobs.get`](#sqlanejobsget).

`matching` (`JobScope`) needs `lane`, `replyLane` or both:

| Field       | Type                                      | Description                                                        |
| ----------- | ----------------------------------------- | ------------------------------------------------------------------ |
| `lane`      | a lane definition or a lane name          | The lane of the jobs.                                              |
| `replyLane` | a lane definition or a lane name          | The reply lane of the jobs, as in [`jobs.list`](#sqlanejobslist).  |
| `status`    | a status, or a non-empty list of statuses | Only statuses that the method changes; default in the table above. |

**Returns** a `BulkResult`:

| Field            | Type               | Description                                                          |
| ---------------- | ------------------ | -------------------------------------------------------------------- |
| `affectedCount`  | `number`           | How many jobs the call changed.                                      |
| `affectedJobIds` | `string[]`         | The changed jobs' ids, unordered; only with `includeAffectedJobIds`. |
| `ignoredJobs`    | `BulkIgnoredJob[]` | With `jobIds`: each unchanged id, in order of first appearance.      |

`BulkIgnoredJob` (exported from `@sqlane/core`):

| Field    | Type                                          | Description                                                                             |
| -------- | --------------------------------------------- | --------------------------------------------------------------------------------------- |
| `jobId`  | `string`                                      | The id, as you passed it.                                                               |
| `reason` | `'not_found'` \| `'status'` \| `'no_payload'` | No such job; a status the method does not change; or no payload for `retry` or `rerun`. |
| `status` | `JobStatus`                                   | The job's status, with `'status'` and `'no_payload'`.                                   |

More reasons may come in a minor version: handle an unknown `reason`.

**Errors.**

| Error                 | When                                                                                                                |
| --------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `InvalidParamsError`  | A parameter is missing, invalid or unknown, or two parameters do not go together.                                   |
| `IgnoredJobsError`    | `ifIgnored` is `'throw'` and the call would ignore some ids. The call changed nothing.                              |
| `SchemaNotReadyError` | A table, column or index of sqlane is missing (`reason: 'missing_migrations'`), with the driver's error as `cause`. |

`IgnoredJobsError` has the code `IGNORED_JOBS` and an `ignoredJobs` list. Other database and driver errors pass through.
See [Errors](#errors). Parameters that do not go together: both or neither of `jobIds` and `matching`; no
`connection` without `mode: 'batches'`; `mode: 'batches'` with `jobIds` or `connection`; `ifIgnored` with `matching`;
`budget` with `rerun`, `cancel` or `remove`. A second argument, such as an options object, is an `InvalidParamsError`
too.

**Transactions.**

| Call                                | Runs in                                                             | All or nothing | Run again after a deadlock |
| ----------------------------------- | ------------------------------------------------------------------- | -------------- | -------------------------- |
| `connection` is a pool              | A `READ COMMITTED` transaction of sqlane's own on it.               | Yes            | Yes                        |
| `connection` is in your transaction | Your transaction: you commit, and a rollback undoes it.             | With yours     | No: you decide             |
| `mode: 'batches'`                   | One transaction per batch of up to 1000 jobs, on sqlane's own pool. | No             | Yes, per batch             |

Open your transaction before you pass its client: a client outside a transaction is not supported. `mode: 'batches'`
reads the jobs of `matching` in `jobs.list` order, each at most once, so it ends even while new jobs arrive. Use it
for a large filter that one transaction should not lock at once.

**Your transaction on MySQL and MariaDB.**

- **`READ COMMITTED` for `remove`.** Under `REPEATABLE READ`, `jobs.remove` locks ranges of sqlane's reply address
  and progress tables until your commit, so a new reply address or progress write waits. Pass a pool, or run it in a
  `READ COMMITTED` transaction.
- **MariaDB 11.8.** In a `REPEATABLE READ` transaction, a call rejects with a database error (1020) when a job it
  locks changed after your transaction's snapshot. Run it again in a new transaction.

**After the commit**, sqlane:

| Method   | Work                                                                                                |
| -------- | --------------------------------------------------------------------------------------------------- |
| `retry`  | Wakes the runners of the retried lanes.                                                             |
| `rerun`  | Wakes the runners of the rerun lanes.                                                               |
| `cancel` | Emits a `cancelled` [event](#events) per job, with `jobId`, `lane` and `attempt`; then as `remove`. |
| `remove` | Rechecks the global concurrency limit keys of `pending` jobs, so a blocked job may start.           |

`cancel` and `remove` also wake the runners of the reply lanes that got a reply, and emit the events of a refused
reply (below). In your transaction, `cancel` emits no event, and neither emits the events of a refused reply; the
other work runs after your commit when the adapter can tell, else at once. A failure here never rejects the call:
sqlane emits an `error` event with the operation `after_commit` or `unblock`.

**Replies.** `cancel`, and `remove` of a `pending` or `blocked` job, add the [reply](#replies-and-progress) of each
job that holds a reply address, in the call's transaction. When the database refuses a reply job, the job is still
cancelled or removed and counts as affected. sqlane logs a warning at once; the `reply_not_added` and `error`
[events](#events) follow the `cancelled` rule above.

**Notes**

- A job claimed by a runner during the call is left, and reported with its new status (or `not_found`).
- A call that is not all or nothing may have changed some jobs before it rejected. Call it again with
  `ifIgnored: 'report'`.
- No runner needed: they work before `runner.start()` and after `runner.close()`.

**Example**

```ts
try {
    await sqlane.jobs.cancel({ connection: appPool, jobIds, ifIgnored: 'throw' });
} catch (error) {
    if (error instanceof IgnoredJobsError) console.warn(error.ignoredJobs);
    else throw error;
}
```

#### `sqlane.jobs.retry`

Runs `failed` jobs again: each becomes `pending` and may start now, keeping its id, `enqueuedAt` and payload.

```ts
sqlane.jobs.retry(params: RetryParams): Promise<BulkResult>
```

Other parameters and result: see
[`retry`, `rerun`, `cancel` and `remove`](#sqlanejobsretry-rerun-cancel-and-remove).

**`budget`** sets the retried job's attempts:

| Value               | Effect on the job                                                                              |
| ------------------- | ---------------------------------------------------------------------------------------------- |
| `'reset'` (default) | `attemptsMade` and `stalls` go back to 0: full `maxAttempts` and `maxStalls` again.            |
| `'one_more'`        | `maxAttempts` becomes `attemptsMade + 1`; `stalls` stays and `maxStalls` rises to it if lower. |

The new maximums stay: a later `'reset'` does not restore the enqueue's values.

**Notes**

- A `completed` job is not retried, though it keeps its payload: ignored as `'status'`; see
  [`rerun`](#sqlanejobsrerun). A failed job without a payload is skipped, reported as `'no_payload'` with `jobIds`.
- `finishedAt`, `expiresAt` and `blockedOn` become `null`; `lastError` stays until the next error.
- `runAt` is now, or later while an earlier run still keeps a place in a global concurrency limit key (after a
  [stall](#stalls) or a [release on close](#closing-a-runner)).
- An earlier [failure job](#failedjobpayload) stays; a new final failure adds another. `retry` emits no event.

**Example**

```ts
await sqlane.jobs.retry({ mode: 'batches', matching: { lane: sendEmail }, budget: 'one_more' });
```

#### `sqlane.jobs.rerun`

Runs `completed` jobs again: each becomes `pending` and may start now, keeping its id, `enqueuedAt` and payload.

```ts
sqlane.jobs.rerun(params: BulkParams): Promise<BulkResult>
```

Parameters and result: see [`retry`, `rerun`, `cancel` and `remove`](#sqlanejobsretry-rerun-cancel-and-remove).

**Notes**

- The job changes in place: its id, `enqueuedAt`, `startedAt`, payload, dedupe key, `maxAttempts`, `maxStalls`,
  retention and global limits stay as stored.
- `attemptsMade` and `stalls` go back to 0. `finishedAt`, `expiresAt` and `blockedOn` become `null`; `lastError` stays
  until the next error.
- `runAt` is now, or later while an earlier run still keeps a place in a global concurrency limit key (after a
  [stall](#stalls) or a [release on close](#closing-a-runner)).
- A completed job without a payload is skipped, reported as `'no_payload'` with `jobIds`.
- The job runs again with its lane's handler, so make handlers idempotent; see [Job lifecycle](#job-lifecycle).
  `rerun` emits no event.

**Example**

```ts
await sqlane.jobs.rerun({ connection: appPool, jobIds: [jobId] });
```

#### `sqlane.jobs.cancel`

Cancels `pending` and `blocked` jobs: each becomes `failed` at once, without running again.

```ts
sqlane.jobs.cancel(params: BulkParams): Promise<BulkResult>
```

Parameters and result: see [`retry`, `rerun`, `cancel` and `remove`](#sqlanejobsretry-rerun-cancel-and-remove).

**Notes**

- `finishedAt` becomes now, `blockedOn` `null`, `expiresAt` now plus the `failed` [retention](#retention).
- `lastError` becomes `{ name: 'JobCancelledError', message: 'Cancelled by jobs.cancel()', code: 'JOB_CANCELLED' }`,
  without a stack. A handler may throw the same error, so only a `cancelled` [event](#events) proves a cancel; a
  cancel in your transaction emits none.
- `attemptsMade` and the payload stay, so `retry` can run the job again. No failure job is added.
- A job with a reply address replies an `error` with this `JobCancelledError`.

**Example**

```ts
await sqlane.jobs.cancel({ connection: appPool, matching: { lane: sendEmail } });
```

#### `sqlane.jobs.remove`

Deletes jobs and their payloads, in any status but `running`.

```ts
sqlane.jobs.remove(params: BulkParams): Promise<BulkResult>
```

Parameters and result: see [`retry`, `rerun`, `cancel` and `remove`](#sqlanejobsretry-rerun-cancel-and-remove).

**Notes**

- Removing a job frees its dedupe key. Its reply address and progress go with it.
- A `pending` or `blocked` job with a reply address replies an `error` with a `JobRemovedError` (message
  `'Removed by jobs.remove()'`). A `completed` or `failed` job does not reply.
- A place that an earlier run still keeps in a global concurrency limit key stays until it frees.
- `remove` emits no event, except for a refused reply.

**Example**

```ts
await sqlane.jobs.remove({ connection: appPool, jobIds: [`send_email:welcome-${userId}`] });
```

### `sqlane.jobs.keyStats`

Lists the global limit keys where jobs wait, worst first, for alerts on blocked jobs or full concurrency limit keys;
all of them, or the keys of one limit.

```ts
sqlane.jobs.keyStats(params?: JobKeyStatsParams): Promise<JobKeyStatsResult>
```

`JobKeyStatsParams`:

| Parameter | Type                                                | Default     | Description                                    |
| --------- | --------------------------------------------------- | ----------- | ---------------------------------------------- |
| `limit`   | a `ConcurrencyLimit`, a `RateLimit` or a limit name | every limit | Only the limit keys of this limit; see Filter. |
| `type`    | `'concurrency'` \| `'rate'`                         | all types   | Only limit keys of this type.                  |
| `top`     | integer, 1–1000                                     | `100`       | The most limit keys in the result.             |
| `orderBy` | `'blocked'` \| `'held'`                             | `'blocked'` | Which limit keys come first; see Notes.        |

**Filter.** `limit` selects the rows whose `limit` is that limit's name: all its keys, and the limit itself
(`key: null`).

- A definition matches its own type: `limit: perCustomer` returns concurrency entries only.
- A name matches the limits of both types with that name, unless `type` narrows it. A name that no limit key uses
  returns `{ keys: [], truncated: false }`.
- A key of a limit (`perCustomer.key(42)`) is not a filter: find its entry by `key` in the result.
- The filters apply first, then the order, then `top`, so the keys of other limits never take places in the result.

**Returns** a `JobKeyStatsResult`:

| Field       | Type         | Description                                                            |
| ----------- | ------------ | ---------------------------------------------------------------------- |
| `keys`      | `KeyStats[]` | The matching limit keys, worst first, at most `top`.                   |
| `truncated` | `boolean`    | `true` when more limit keys matched than `top`; there is no next page. |

**Concurrency entries.** A limit key has `max` places, each held while a job runs in it. After a [stall](#stalls) or
a [release on close](#closing-a-runner), a place lingers a while, as the old handler may still run.

| Field                | Type             | Description                                                                                     |
| -------------------- | ---------------- | ----------------------------------------------------------------------------------------------- |
| `type`               | `'concurrency'`  | The entry type.                                                                                 |
| `limit`              | `string`         | The concurrency limit's name.                                                                   |
| `key`                | `string \| null` | The limit key value, or `null` for the limit itself, as in `JobRecord.globalConcurrencyLimits`. |
| `max`                | `number \| null` | The jobs that may run at once, or `null` when unknown.                                          |
| `held`               | `number`         | Places held by running jobs.                                                                    |
| `lingering`          | `number`         | Places that ended runs still keep.                                                              |
| `blocked`            | `number`         | Jobs blocked on this limit key, up to 1000.                                                     |
| `blockedTruncated`   | `boolean`        | `true` when more than 1000 are blocked.                                                         |
| `oldestBlockedAgeMs` | `number \| null` | Now minus the oldest blocked job's `runAt`; `null` when none.                                   |
| `oldestHeldAgeMs`    | `number \| null` | Age of the oldest held or lingering place, from its run's `startedAt`; `null` when none.        |

**Rate entries.**

| Field                | Type             | Description                                                                              |
| -------------------- | ---------------- | ---------------------------------------------------------------------------------------- |
| `type`               | `'rate'`         | The entry type.                                                                          |
| `limit`              | `string`         | The rate limit's name.                                                                   |
| `key`                | `string \| null` | The limit key value, or `null` for the limit itself, as in `JobRecord.globalRateLimits`. |
| `blocked`            | `number`         | Jobs blocked on this limit key, up to 1000.                                              |
| `blockedTruncated`   | `boolean`        | `true` when more than 1000 are blocked.                                                  |
| `oldestBlockedAgeMs` | `number`         | Now minus the oldest blocked job's `runAt`.                                              |
| `nextStartInMs`      | `number`         | Milliseconds until the oldest blocked job may start; `0` means now.                      |

`type` may gain members in a minor version: give a `switch` on it a `default` branch.

**Errors.** `keyStats` rejects before any query with `InvalidParamsError` when:

| Argument                 | Invalid when                                                                                     |
| ------------------------ | ------------------------------------------------------------------------------------------------ |
| the call                 | `params` is not an object or is a limit definition, or another argument follows it.              |
| `params`                 | It has an unknown field; a known field set to `undefined` is absent.                             |
| `limit`                  | It is a number, a key of a limit, a name that does not match the name pattern, or another value. |
| `limit` and `type`       | The definition's type is not `type`, such as a `RateLimit` with `type: 'concurrency'`.           |
| `orderBy`                | It is `'held'` for rate limit keys only: with `type: 'rate'` or a `RateLimit`.                   |
| `top`, `type`, `orderBy` | `top` is not an integer from 1 to 1000, or `type` or `orderBy` is not one of its values.         |

A number as `limit` gets the message `jobs.keyStats: "limit" filters by a limit; the page size is "top":
keyStats({ top: 20 })`. `keyStats` rejects with `SchemaNotReadyError` (`reason: 'missing_migrations'`) when a table,
column or index of sqlane is missing.

**Notes**

- **Listed:** a concurrency limit key with blocked jobs or held or lingering places; a rate limit key with blocked
  jobs. Never local limits.
- **`'blocked'` order:** by `oldestBlockedAgeMs`, oldest first; limit keys without blocked jobs last.
- **`'held'` order:** concurrency limit keys with held or lingering places, by `oldestHeldAgeMs`; then the other
  concurrency limit keys; then rate limit keys, by `oldestBlockedAgeMs`.
- **Ties** go by stored limit key, in byte order.
- **`top` and `truncated`** count only the limit keys that match `limit` and `type`.
- A job counts only on the limit key in its `JobRecord.blockedOn`.
- A job becomes `blocked` only when a runner tries to claim it, so a lane that no process runs shows nothing here: use
  `oldestDueAgeMs` of [`sqlane.lanes.stats`](#sqlanelanesstats).
- `max` comes from the jobs at enqueue, so it may differ after a deploy; `null` when no blocked or running job carries
  the limit key.
- Ages are whole milliseconds from one database time per call. Poll at alert pace, such as once a minute: cost grows
  with blocked limit keys. No runner needed.

**Example**

```ts
const [worst] = (await sqlane.jobs.keyStats({ top: 10 })).keys;
if ((worst?.oldestBlockedAgeMs ?? 0) > 5 * 60_000) console.error('sqlane: jobs blocked > 5 min', worst);

// The 10 customers with the oldest blocked syncs; limit: 'sync_per_customer', type: 'concurrency' does the same
const { keys, truncated } = await sqlane.jobs.keyStats({ limit: perCustomer, top: 10 });
```

### `sqlane.lanes.stats`

Counts the jobs of each lane by status, for dashboards and alerts.

```ts
sqlane.lanes.stats(): Promise<LaneStatsResult>
```

**Returns** a promise of a `LaneStatsResult`, `{ lanes }`: one `LaneStats` per lane that has jobs in any status or is
paused by [`lanes.pauseGlobally`](#sqlanelanespauseglobally-and-resumeglobally), sorted by lane name.

| Field            | Type             | Description                                                                         |
| ---------------- | ---------------- | ----------------------------------------------------------------------------------- |
| `lane`           | `string`         | The name of the lane.                                                               |
| `pending`        | `number`         | The jobs that wait to run, whether their run time has come or not.                  |
| `due`            | `number`         | The pending jobs whose run time has come; they are part of `pending`.               |
| `blocked`        | `number`         | The jobs that wait for a full global concurrency limit key or for rate limit quota. |
| `running`        | `number`         | The jobs that run now, in every process.                                            |
| `stuck`          | `number`         | The running jobs past their `timeout` whose handler has not settled yet.            |
| `failed`         | `number`         | The failed jobs that sqlane still keeps.                                            |
| `completed`      | `number`         | The completed jobs that sqlane still keeps.                                         |
| `oldestDueAgeMs` | `number \| null` | How long the oldest due pending job has waited, in milliseconds; `null` when none.  |
| `pausedGlobally` | `boolean`        | `true` while `lanes.pauseGlobally` holds the lane.                                  |

**Errors.** `stats` rejects with `SchemaNotReadyError` (`reason: 'missing_migrations'`) when the schema is not
migrated. Other errors from the database pass through unchanged.

**Notes**

- **No runner needed.** `stats` reads the database, so it covers every lane.
- **`failed` and `completed`** count a job until cleanup, a little after its [retention](#retention).
- **`blocked`** jobs do not count in `oldestDueAgeMs`. When `blocked` grows, see
  [`jobs.keyStats`](#sqlanejobskeystats).
- **Paused lanes.** Their `due` and `oldestDueAgeMs` keep growing: skip them in alerts.
- **Cost.** `stats` reads every job row sqlane keeps: poll it every few seconds at most.

**Example**

```ts
const { lanes } = await sqlane.lanes.stats();

for (const row of lanes) {
    if (!row.pausedGlobally && (row.oldestDueAgeMs ?? 0) > 5 * 60_000) {
        logger.warn(`Lane ${row.lane} has waited ${row.oldestDueAgeMs} ms`);
    }
}
```

### `sqlane.lanes.fairGroupStats`

Counts the jobs of each [fair group](#fair-groups) of one lane, worst first.

```ts
sqlane.lanes.fairGroupStats(params: LaneFairGroupStatsParams): Promise<LaneFairGroupStatsResult>
```

`LaneFairGroupStatsParams`:

| Parameter | Type                             | Default       | Description                              |
| --------- | -------------------------------- | ------------- | ---------------------------------------- |
| `lane`    | a lane definition or a lane name | required      | The lane whose groups you count.         |
| `top`     | integer, 1–1000                  | `100`         | The most groups in the result.           |
| `orderBy` | `'oldestDue'` \| `'pending'`     | `'oldestDue'` | Which groups come first (see the notes). |

**Returns** a promise of a `LaneFairGroupStatsResult`, `{ fairGroups, truncated }`: `fairGroups` holds at most `top`
`FairGroupStats`, worst first, and `truncated` is `true` when more groups matched. A `FairGroupStats` has `fairGroup`
(`string | null`; `null` stands for the jobs without a group) and the `pending`, `due`, `blocked`, `running` and
`oldestDueAgeMs` fields of [`LaneStats`](#sqlanelanesstats), for that group.

**Errors.**

| Error                 | When                                                                                                                                       |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `InvalidParamsError`  | The params are not one object, `lane` is neither a lane definition nor a lane name, or a field is invalid or unknown (`limit`: use `top`). |
| `SchemaNotReadyError` | The migration `0011_fair_groups`, or a table, is missing (`reason: 'missing_migrations'`): run [`schema.migrate`](#sqlaneschemamigrate).   |

**Notes**

- **Which groups.** A group is listed while it has a pending, blocked or running job. A lane without groups returns
  one entry, with `fairGroup: null`.
- **Order.** `'oldestDue'`: largest `oldestDueAgeMs` first, groups with no due job last. `'pending'`: most pending
  jobs first. Ties go by group name in byte order, with the `null` group last.
- **No cursor.** To see more groups, raise `top`.
- **Paused lanes.** `oldestDueAgeMs` keeps growing: check `pausedGlobally` in [`lanes.stats`](#sqlanelanesstats).
- **Cost.** It reads every unfinished job of the lane: poll it every few seconds at most. No runner is needed.

**Example**

```ts
const { fairGroups } = await sqlane.lanes.fairGroupStats({ lane: sendEmail, top: 20 });
const late = fairGroups.filter(group => (group.oldestDueAgeMs ?? 0) > 10 * 60_000);
```

### `sqlane.lanes.pauseGlobally` and `resumeGlobally`

Stops every process from starting jobs of a lane, until you resume it; the pause holds across restarts and deploys.

```ts
sqlane.lanes.pauseGlobally(params: LanePauseParams): Promise<void>
sqlane.lanes.resumeGlobally(params: LanePauseParams): Promise<void>
```

| Parameter    | Type                                                  | Description                                     |
| ------------ | ----------------------------------------------------- | ----------------------------------------------- |
| `connection` | a pool, an ORM instance, or a client in a transaction | Required. The connection that sqlane writes on. |
| `lane`       | a lane definition or a lane name                      | Required. The lane to pause or resume.          |

**Returns** a promise that resolves once sqlane has written the change. With a pool or an ORM instance as
`connection`, `resumeGlobally` also waits until the lane's blocked jobs are unblocked and this process is woken; in
your transaction, that work runs after your commit.

**Errors.**

| Error                 | When                                                                                                               |
| --------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `InvalidParamsError`  | `connection` or `lane` is missing, `lane` is neither a lane definition nor a lane name, or a parameter is unknown. |
| `SchemaNotReadyError` | The schema is not migrated (`reason: 'missing_migrations'`).                                                       |

Other errors from the database or the driver pass through unchanged.

**Notes**

- **What stops.** No runner, in any process, claims a job of the lane; each sees the pause at its next poll at the
  latest. Running jobs finish. Enqueues and schedules go on: their jobs wait as pending.
- **Blocked jobs** of a paused lane stay blocked and take no room of their limit keys. On resume, sqlane makes them
  pending as far as their limit keys have room or quota. Runners start the lane at their next poll, or sooner.
- **Any lane name** works, also one with no job yet. Both methods are idempotent.
- **`connection`.** A client in your transaction applies the change on commit; a rollback discards it. A pool applies
  it at once. As in [`sqlane.enqueue`](#sqlaneenqueue), a client outside a transaction is not supported.
- **Seeing the pause.** [`lanes.stats`](#sqlanelanesstats) shows `pausedGlobally: true`.
- **One process only.** To hold a lane in this runner only, use
  [`runner.pauseLocally`](#runnerpauselocally-and-resumelocally).

**Example**

```ts
await sqlane.lanes.pauseGlobally({ connection: appPool, lane: sendEmail }); // the mail provider is down
await sqlane.lanes.resumeGlobally({ connection: appPool, lane: sendEmail });
```

### `sqlane.schedules.create` and `createMany`

Creates database-defined schedules: your app writes them at run time, such as a digest a user sets up. A runner that
mounts a handler of the lane, or [`defineDatabaseScheduleFiring`](#definedatabaseschedulefiring), fires them.

```ts
sqlane.schedules.create(params: ScheduleCreateParams): Promise<ScheduleWriteResult>
sqlane.schedules.createMany(params: ScheduleCreateManyParams): Promise<ScheduleWriteResult[]>

type ScheduleCreateParams<C, J, P> = { connection: C, schedule: ScheduleOptions<J, P>, ifExists?: 'throw' | 'keep' };
type ScheduleCreateManyParams<C, J, P> = {
    connection: C, schedules: readonly ScheduleOptions<J, P>[], ifExists?: 'throw' | 'keep', ifInvalid?: 'throw' | 'report',
};
```

| Parameter    | Type                                                  | Default   | Description                                                                                                                                                                               |
| ------------ | ----------------------------------------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `connection` | a pool, an ORM instance, or a client in a transaction | required  | In your transaction: the schedules commit with it, or not at all. A pool: sqlane's own transaction. MySQL and MariaDB, a client outside a transaction: each statement commits on its own. |
| `schedule`   | [schedule item](#schedule-items)                      | required  | `createMany`: `schedules`, 1 to 1000 of them, of one lane, with different keys.                                                                                                           |
| `ifExists`   | `'throw'` \| `'keep'`                                 | `'throw'` | When the lane has a schedule with the key, of either kind: throw `ScheduleAlreadyExistsError` (nothing written), or keep the stored one as it is (outcome `'kept_existing'`).             |
| `ifInvalid`  | `'throw'` \| `'report'`                               | `'throw'` | `createMany`: one invalid item throws `InvalidScheduleError` (nothing written), or is reported as outcome `'invalid'` while the others are written.                                       |

**Returns** a [`ScheduleWriteResult`](#schedulewriteresult); `createMany`, one per item, in order.

**Errors.** A refused call writes nothing, and your transaction stays usable.

| Error                        | When                                                                                                                                                                                                                                 |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `InvalidScheduleError`       | An invalid field, such as an unknown key of `timing` (also one set to `undefined`): `invalidFields` lists every one of every item.                                                                                                   |
| `ScheduleAlreadyExistsError` | `ifExists: 'throw'` and existing keys: `schedules` lists each, with its `definedIn`.                                                                                                                                                 |
| `InvalidParamsError`         | A missing `connection`, an unknown parameter or schedule field (also one set to `undefined`), two lanes or a repeated key in one call; over 1000 items: `schedules.createMany: "schedules" takes 1 to 1000 schedules, got 52000: …`. |
| `SchemaNotReadyError`        | The schema is not migrated (`reason: 'missing_migrations'`).                                                                                                                                                                         |

Other errors from the database or the driver pass through unchanged.

#### Schedule items

A schedule item is a `ScheduleOptions`, the literal of [`defineSchedule`](#defineschedule): one shape in code and in
the database, so a schedule moves between them by copy and paste.

| Field     | Type                                   | Default    | Description                                                                                                                                                                                                         |
| --------- | -------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lane`    | lane definition (or name, in `update`) | required   | The lane of the jobs.                                                                                                                                                                                               |
| `key`     | `string`                               | required   | 1–64 printable ASCII characters, no space at either end; case-sensitive.                                                                                                                                            |
| `timing`  | `{ cron, timeZone? }` \| `{ every }`   | required   | As in [`defineSchedule`](#defineschedule), but `every` counts from the write that set it.                                                                                                                           |
| `payload` | the lane's payload type                | required   | Must survive `JSON.stringify`, within `maxPayloadBytes`; `{}` for a lane without a payload type. With a lane definition, the write also runs the lane's `fairGroup` and limit functions on it, as an enqueue would. |
| `labels`  | `Record<string, string>`               | `{}`       | Up to 16 ([Labels](#labels)). Replaced whole when given, kept when omitted; compared regardless of order.                                                                                                           |
| `catchUp` | `'latest'` \| `'none'`                 | `'latest'` | Times that passed while no runner fired it: one job for the latest, if at most 1 day old, or none.                                                                                                                  |
| `overlap` | `'allow'` \| `'prevent'`               | `'allow'`  | `'prevent'`: a time adds no job while a job of the schedule is unfinished.                                                                                                                                          |
| `jitter`  | [`Duration`](#durations) \| `null`     | none       | A fixed delay per key after each scheduled time, at most `every` and at most `'1d'`.                                                                                                                                |

**Notes**

- **The first time** is the first after the write, by the database clock. A monitor created at 10:03:12 with
  `every: '1m'` gets its first job at 10:04:12. Schedules written in one call start together: give them a `jitter`.
- **A time before the commit.** A schedule whose time passes while its transaction is open gets one job for the
  latest such time right after the commit, not late; a commit over 1 minute after it, late.
- **One identity space.** A lane has at most one schedule per key, of either kind: a key of a code-defined schedule
  (one a runner mounted) exists.
- **Concurrent creates** of one key: the second waits for the first transaction, then throws (or keeps), or creates
  it if the first rolled back.
- **Imports**: write chunks of 1000, each in a transaction of its own or all in yours.
- **Payload types.** On a lane without a payload type, the items of one `createMany` or `upsertMany` may have
  different payloads, such as `{ a: 1 }`, `{ b: 'x' }` and `1`, inline or in an array built before the call; each is
  checked as JSON. In a prebuilt array whose payloads differ in a nested object, annotate the array:
  `const schedules: ScheduleOptions<typeof lane>[] = …`.
- **Time zones** are stored in their IANA case: `asia/kolkata` as `Asia/Kolkata`, an alias such as `us/pacific` as
  `US/Pacific`.

**Example.** A user picks "daily at 08:00" in a form:

```ts
await db.transaction(async (tx) => {
    await tx.insert(digestSettings).values({ userId, hour: 8 });
    const { nextScheduledAt } = await sqlane.schedules.create({
        connection: tx,
        schedule: {
            lane: sendDigest,
            key: `user:${userId}`,
            timing: { cron: '0 8 * * *', timeZone: user.timeZone },
            payload: { userId },
        },
    });
    return nextScheduledAt; // shown to the user
});
```

### `sqlane.schedules.upsert` and `upsertMany`

Creates each database-defined schedule, or changes the given fields of the stored one.

```ts
sqlane.schedules.upsert(params: ScheduleUpsertParams): Promise<ScheduleWriteResult>
sqlane.schedules.upsertMany(params: ScheduleUpsertManyParams): Promise<ScheduleWriteResult[]>

type ScheduleUpsertParams<C, J, P> = { connection: C, schedule: ScheduleOptions<J, P> };
type ScheduleUpsertManyParams<C, J, P> = { connection: C, schedules: readonly ScheduleOptions<J, P>[], ifInvalid?: 'throw' | 'report' };
```

The parameters of [`create`](#sqlaneschedulescreate-and-createmany), without `ifExists`.

**Returns** outcome `'created'`, `'updated'` (with `changedFields`) or `'unchanged'` (nothing written); `upsertMany`
also `'defined_in_code'` and, with `ifInvalid: 'report'`, `'invalid'`.

**Errors.** As for `create`, without `ScheduleAlreadyExistsError`; `upsert` of a code-defined key throws
`ScheduleDefinedInCodeError`, nothing written.

**Notes**

- **Omitted fields keep their value.** `lane`, `key`, `timing` and `payload` are required; an omitted optional field
  gets its default on create, and keeps its stored value on change. It is not compared either: a sync that makes the
  stored schedules match your rows must state every setting it owns (`catchUp`, `overlap`, `jitter: null` for none).
- **Never touched**: pauses, `lastScheduledAt`, `lastJob` and `createdAt`.
- **Two upserts** of one key: the second waits for the first transaction; the last commit wins.

### `sqlane.schedules.update` and `updateMany`

Changes the given fields of database-defined schedules.

```ts
sqlane.schedules.update(params: ScheduleUpdateParams): Promise<ScheduleWriteResult>
sqlane.schedules.updateMany(params: ScheduleUpdateManyParams): Promise<ScheduleWriteResult[]>
```

| Parameter    | Type                                                        | Default   | Description                                                                                                             |
| ------------ | ----------------------------------------------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------- |
| `connection` | as in `create`                                              | required  |                                                                                                                         |
| `schedule`   | `{ lane, key }` and the [fields](#schedule-items) to change | required  | `lane`: a lane definition or a name (an untyped payload). `updateMany`: `schedules`, 1 to 1000, of one lane.            |
| `ifNotFound` | `'throw'` \| `'report'`                                     | `'throw'` | No schedule with the key: throw `ScheduleNotFoundError` (every missing key, nothing written), or outcome `'not_found'`. |
| `ifInvalid`  | `'throw'` \| `'report'`                                     | `'throw'` | `updateMany`: as in `createMany`.                                                                                       |

**Returns** outcome `'updated'` (with `changedFields`), `'unchanged'` or `'not_found'`; `updateMany` also
`'defined_in_code'` and `'invalid'`.

**Errors.** `ScheduleNotFoundError`, `ScheduleDefinedInCodeError` (`update`), `InvalidScheduleError` (also a change
that conflicts with a stored field, such as an `every` below the stored `jitter`), `InvalidParamsError`,
`SchemaNotReadyError`. A refused call writes nothing, and your transaction stays usable.

**What a change does**

| Change               | Next scheduled time                                 | Jobs already added |
| -------------------- | --------------------------------------------------- | ------------------ |
| `timing`             | The first time of the new timing after the write    | Untouched          |
| `payload`            | Unchanged; the next job gets the new payload, whole | Untouched          |
| `jitter`             | Unchanged; its due time moves by the new offset     | Untouched          |
| `catchUp`, `overlap` | Unchanged                                           | Untouched          |

- A changed `every` counts again from the write; the same `every` restated keeps its count.
- At 12:00, a daily 18:00 changed to 11:00 gets no job today: its next time is 11:00 tomorrow.
- A change while a job of the schedule runs: the job finishes; the next time follows the new timing.
- A fire and a change of one schedule wait for each other: a job has the old payload or the new one, never a mix.

**Example.** The user moves the digest to 18:30:

```ts
await sqlane.schedules.update({
    connection: tx,
    schedule: { lane: sendDigest, key: `user:${userId}`, timing: { cron: '30 18 * * *', timeZone: user.timeZone } },
});
```

#### `ScheduleWriteResult`

| Field             | Type                     | Description                                                                                                                               |
| ----------------- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `lane`, `key`     | `string`                 | The schedule.                                                                                                                             |
| `outcome`         | below                    | What the write did.                                                                                                                       |
| `changedFields`   | `ScheduleField[]`        | For `'updated'`: which of `'timing'`, `'payload'`, `'labels'`, `'catchUp'`, `'overlap'`, `'jitter'` changed.                              |
| `nextScheduledAt` | `Date \| null`           | The next scheduled time after the write, by the database clock; `null` while paused or when nothing is stored. Valid in your transaction. |
| `invalidFields`   | `InvalidScheduleField[]` | For `'invalid'`: `{ itemIndex, key, field, message }` per invalid field.                                                                  |

| `outcome`           | Meaning                                                                        |
| ------------------- | ------------------------------------------------------------------------------ |
| `'created'`         | Created.                                                                       |
| `'updated'`         | A stored field changed.                                                        |
| `'unchanged'`       | Every given value equals the stored one. Nothing written.                      |
| `'kept_existing'`   | `ifExists: 'keep'` found the key. The stored schedule was left as it is.       |
| `'not_found'`       | `ifNotFound: 'report'`: no schedule with the key.                              |
| `'defined_in_code'` | `upsertMany`, `updateMany`: the key is a code-defined schedule's. Not written. |
| `'invalid'`         | `ifInvalid: 'report'`: not written.                                            |

`itemIndex` is the index in this call: in a chunked import, add the chunk's offset, or use `key`. `field` is a path
such as `'timing.timeZone'`. More outcomes may come in a minor version.

### `sqlane.schedules.get`

Reads one schedule stored in the database. No runner is needed.

```ts
sqlane.schedules.get(params: ScheduleGetParams): Promise<ScheduleRecord | null>
```

`schedule` is `{ lane, key }`, with a lane definition or name, or a schedule definition. A lane definition types
`payload`.

**Returns** the [`ScheduleRecord`](#schedulerecord), with its payload, or `null` when the lane has no schedule with
the key. A code-defined schedule has a row once a started runner has mounted it.

**Errors.** `InvalidParamsError` for an invalid `schedule`; `SchemaNotReadyError` when the schema is not migrated.
Other errors from the database or the driver pass through unchanged.

### `sqlane.schedules.list`

Lists the schedules stored in the database, from all processes, one page at a time: by lane then key, or by next
scheduled time.

```ts
sqlane.schedules.list<L extends LaneDefinition | string = string>(
    params?: ScheduleListParams<L>,
): Promise<SchedulePage<HandlerPayload<L>>>
```

`ScheduleListParams`:

| Parameter                    | Type                                         | Default        | Description                                                                                |
| ---------------------------- | -------------------------------------------- | -------------- | ------------------------------------------------------------------------------------------ |
| `filter.lane`                | a lane definition or name, or a list of them | every lane     | The schedules of these lanes.                                                              |
| `filter.definedIn`           | `'code'` \| `'database'`                     | both           | One kind.                                                                                  |
| `filter.labels`              | `Record<string, string>`                     | none           | All of these labels.                                                                       |
| `filter.paused`              | `boolean`                                    | both           | Paused or not.                                                                             |
| `filter.minFailedJobsInARow` | integer, from 1                              | none           | `failedJobsInARow` at least this. `1`: the latest ended scheduled job failed.              |
| `filter.minOverdue`          | `Duration`                                   | none           | `overdueMs` at least this.                                                                 |
| `filter.firingProblem`       | `'no_runner'` \| `'job_not_added'`           | none           | `firingProblem.reason` is this.                                                            |
| `pageSize`                   | integer, 1–1000                              | `100`          | The most schedules on one page.                                                            |
| `cursor`                     | `string \| null`                             | `null`         | The previous page's `nextCursor`.                                                          |
| `orderBy`                    | `'laneAndKey'` \| `'nextScheduledAt'`        | `'laneAndKey'` | `'laneAndKey'`: each schedule exactly once while you page. `'nextScheduledAt'`: see below. |
| `includePayload`             | `boolean`                                    | `false`        | Adds each schedule's `payload`.                                                            |

**Returns** `{ schedules, nextCursor }`: up to `pageSize` records, and the next page's cursor, `null` on the last
page. Pass it back with the same filter and order (`params = { ...params, cursor: page.nextCursor }`). One lane
definition as `filter.lane` types `payload`; a name, a list or no lane gives `any`. In TypeScript, page as the example
does, or annotate `page` (`SchedulePage<…>`): see [`jobs.list` › Paging](#sqlanejobslist).

**`orderBy: 'nextScheduledAt'`.** The soonest next time first (ties by lane, then key), then the schedules without
one (paused) by lane and key. A schedule whose next time moves while you page (it fired, or it was changed) can show
twice or not at all; `'laneAndKey'` shows each exactly once.

**Cost.** A page reads about `pageSize` schedules over a million, with any filter, alone or with `lane`, except:

- `minFailedJobsInARow`, `minOverdue`, `firingProblem: 'job_not_added'`, and `paused: true` without
  `'nextScheduledAt'`, read every matching schedule and sort them. `minOverdue` also reads the schedules whose
  scheduled time passed and whose due time, with its jitter, has not yet come.
- `labels` with `'nextScheduledAt'` reads every schedule of the labels.
- `firingProblem: 'no_runner'` reads every schedule of a lane that no runner fires, when all of them are in their
  first 2 minutes.

How each read uses the indexes: [design.md › Schedule health](design.md#schedule-health); measured at a million:
[Benchmarks](contributing/benchmarks.md#scale).

**Errors.** `InvalidParamsError` for an invalid or unknown parameter, `limit`
(`schedules.list: the page size is "pageSize": schedules.list({ pageSize })`), or a cursor of another filter or
order; `SchemaNotReadyError` when the schema is not migrated. Other errors from the database or the driver pass through
unchanged.

#### `ScheduleRecord`

| Field              | Type                      | Description                                                                                                                                   |
| ------------------ | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `lane`, `key`      | `string`                  | The schedule's name.                                                                                                                          |
| `definedIn`        | `'code'` \| `'database'`  | Where it is defined.                                                                                                                          |
| `timing`           | `StoredScheduleTiming`    | `{ cron, timeZone, every, everyFrom }`; code-defined: as the runner that fired it last has it.                                                |
| `payload`          | the lane's type           | Absent from `list` without `includePayload`, and before a runner stored it.                                                                   |
| `labels`           | `Record<string, string>`  | Its labels.                                                                                                                                   |
| `catchUp`          | `'latest'` \| `'none'`    |                                                                                                                                               |
| `overlap`          | `'allow'` \| `'prevent'`  |                                                                                                                                               |
| `jitter`           | `number \| null`          | Milliseconds, as `timing.every`: a number is a valid `Duration`, so `jitter: record.jitter` writes it back.                                   |
| `paused`           | `boolean`                 | `pauses` is not empty.                                                                                                                        |
| `pauses`           | `{ reason, pausedAt }[]`  | Its reasons, oldest first.                                                                                                                    |
| `nextScheduledAt`  | `Date \| null`            | The next scheduled time, without the jitter offset; `null` while paused.                                                                      |
| `overdueMs`        | `number \| null`          | Database time minus the next due time (scheduled time + jitter offset), once positive; else and while paused `null`. A few seconds is normal. |
| `lastScheduledAt`  | `Date \| null`            | The latest scheduled time runners handled: they never add a job for it or an earlier one again.                                               |
| `lastJob`          | `ScheduleLastJob \| null` | The job of the latest handled time that added one: `id`, `scheduledAt`, `late`, `status`, `finishedAt`, `error`. See below.                   |
| `failedJobsInARow` | `number`                  | Jobs of scheduled times (not run-now jobs) that failed for good since the last one that completed, in the order they ended. See below.        |
| `firingProblem`    | `FiringProblem \| null`   | Why runners do not add its jobs now; `null` while they can, and while paused. See below.                                                      |
| `createdAt`        | `Date`                    | When its row was created.                                                                                                                     |

`timing` is a [`StoredScheduleTiming`](#timing).

**`lastJob`.** `status` is live while the job exists; after its cleanup, the status it ended with, with its
`finishedAt` and `error`; `'removed'`: deleted unfinished (`jobs.remove`, `schedules.remove` with
`cancelWaitingJobs` cancels instead). A cancelled job is `'failed'` with `error.name` `'JobCancelledError'`. `error`:
the job's last error, also while it waits for a retry. A run-now job never shows here. A cancelled job deleted within
about 30 s of its cancel may show `'removed'` until then; after `moveToLane`, the job of the old lane shows
`'removed'` once it is deleted.

**`failedJobsInARow`.** Counted in the order the jobs ended (database time): a completion resets it, a failure for
good adds one; a cancelled or removed job, and a run-now job, never count. It settles within about 5 s of a job's end
(at once, unless your transaction holds the schedule's row then).

**`firingProblem`.**

- `{ reason: 'no_runner', lastRunnerSeenAt }`: no runner that fires the schedule (a handler of its lane, or a
  `defineDatabaseScheduleFiring`, for a database-defined one; a runner that mounts it, for a code-defined one) read it
  for 2 minutes, after the first 2 minutes of the schedule and of each resume. `lastRunnerSeenAt`: when one last did,
  `null` if never since the schedule was created.
- `{ reason: 'job_not_added', since, scheduledAt, failedTriesInARow, error }`: runners try to add the job of
  `scheduledAt`, and sqlane refuses it (a payload over `maxPayloadBytes`, a lane's `fairGroup` or limit function that
  throws). `failedTriesInARow` counts the tries of all runners. Each runner tries again 5 s later, backing off to
  60 s, and emits [`schedule_job_not_added`](#events) at each try; the schedule's due time stays, so a runner that
  can add the job (another release) adds it on time. Clears when a job is added, or when a resume or a change moves
  the next time past `scheduledAt`.

**Example.** Every schedule whose latest ended job failed:

```ts
let params: ScheduleListParams = { filter: { minFailedJobsInARow: 1 } };
for (;;) {
    const page = await sqlane.schedules.list(params);
    for (const schedule of page.schedules) console.log(schedule.lane, schedule.key, schedule.failedJobsInARow);
    if (page.nextCursor === null) break;
    params = { ...params, cursor: page.nextCursor };
}
```

### `sqlane.schedules.pause` and `resume`

Adds a reason to the pauses of schedules, and removes one. A schedule is paused while it has a reason: no process
fires it.

```ts
sqlane.schedules.pause(params: SchedulePauseParams): Promise<ScheduleBulkResult>
sqlane.schedules.resume(params: SchedulePauseParams): Promise<ScheduleBulkResult>
```

| Parameter    | Type                                                  | Default    | Description                                                                                                                                                                             |
| ------------ | ----------------------------------------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `connection` | a pool, an ORM instance, or a client in a transaction | required   | As in [`create`](#sqlaneschedulescreate-and-createmany). Absent with `mode: 'batches'`.                                                                                                 |
| `schedule`   | a schedule definition, or `{ lane, key }`             |            | One schedule. Exactly one of `schedule`, `schedules` and `matching`.                                                                                                                    |
| `schedules`  | the same, 1 to 1000                                   |            | Several, of any lanes.                                                                                                                                                                  |
| `matching`   | `{ lane?, labels?, definedIn? }`                      |            | Every schedule of `lane` and with all of `labels` (at least one of the two), of both kinds unless `definedIn` says one. A lane alone is `matching: { lane }`, not `schedule: { lane }`. |
| `mode`       | `'atomic'` \| `'batches'`                             | `'atomic'` | `'batches'`: `matching` only, without `connection`, in transactions of 1000 on sqlane's own pool. Run again after a failure: the done ones change nothing.                              |
| `ifNotFound` | `'throw'` \| `'report'`                               | `'throw'`  | `schedule`, `schedules`: a missing one throws `ScheduleNotFoundError` (every missing one, nothing written), or is listed in `notFound`.                                                 |
| `reason`     | `string`                                              | required   | 1 to 64 printable ASCII characters, no space at either end. Your name for the pause: `'billing'`, `'holiday'`, `'incident'`.                                                            |

**Returns** a `ScheduleBulkResult`: `matchedCount` (found), `affectedCount` (changed: a reason already there, or not
there, changes nothing) and `notFound` (`{ lane, key }[]`, with `ifNotFound: 'report'`).

**Errors.** `ScheduleNotFoundError`, `InvalidParamsError` (two selectors, a lane with no key, `connection` with
`'batches'`, `ifNotFound` with `matching`, an invalid `reason`), `SchemaNotReadyError`. A refused call writes nothing,
and your transaction stays usable. Other errors from the database or the driver pass through unchanged.

**Notes**

- **Reasons are a set.** Billing pauses tenant 812's schedules, the user paused one for a holiday: the billing resume
  leaves that one paused. `pauses` lists them, oldest first.
- **A resume adds no backlog.** The next time is the first after the resume, whatever `catchUp` says: paused Monday,
  resumed Friday, no job at the resume.
- **Writes keep pauses.** `upsert`, `update` and a runner's sync never pause or resume; a paused schedule stays paused
  and its `nextScheduledAt` stays `null`.
- **No row, no pause.** A code-defined schedule has a row once a started runner mounted it; before, a pause finds
  nothing. A remove of a paused schedule removes its pauses: a new schedule with the key starts unpaused.
- **Jobs already added** run. To hold them, use [`lanes.pauseGlobally`](#sqlanelanespauseglobally-and-resumeglobally).
- **Locks.** In your transaction, the matched rows stay locked until your commit: a fire of them waits; other
  schedules are not locked, on MySQL and MariaDB under REPEATABLE READ too.

**Example.** A tenant's payment fails:

```ts
await db.transaction(async (tx) => {
    await tx.update(subscriptions).set({ status: 'past_due' }).where(eq(subscriptions.tenantId, 812));
    await sqlane.schedules.pause({ connection: tx, matching: { labels: { tenant: '812' } }, reason: 'billing' });
});
// Ops, during an incident
await sqlane.schedules.pause({ mode: 'batches', matching: { lane: buildReport }, reason: 'incident' });
```

### `sqlane.schedules.remove`

Deletes schedules: their rows, pauses and labels.

```ts
sqlane.schedules.remove(params: ScheduleRemoveParams): Promise<ScheduleRemoveResult>
```

The parameters of [`pause`](#sqlaneschedulespause-and-resume), without `reason`, and:

| Parameter           | Type      | Default | Description                                                                                                                                                                             |
| ------------------- | --------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `allowCodeDefined`  | `boolean` | `false` | Lets it remove code-defined schedules. Without it, naming or matching one throws `ScheduleDefinedInCodeError`, nothing removed; with `mode: 'batches'`, checked before the first batch. |
| `cancelWaitingJobs` | `boolean` | `false` | Also cancels their pending and blocked jobs, waiting for a retry included, in the same transaction, as [`jobs.cancel`](#sqlanejobscancel) does. Running jobs finish.                    |

**Returns** the counts of `pause`, and `cancelledJobCount`.

**Errors.** As for `pause`, and `ScheduleDefinedInCodeError`.

**Notes**

- **In your transaction**, with the rows it belongs to: a rollback restores the schedules with their pauses and next
  times. After the commit no process adds a job from them; a fire holding a row at the remove ends first, and the
  remove waits for it.
- **Jobs already added** stay unless `cancelWaitingJobs`. A cancelled job fails with `JobCancelledError`,
  `'Cancelled by schedules.remove()'`.
- **Removed and created again** in one transaction: a new schedule, no history, no pauses; its first time is after
  the write.
- **A code-defined schedule still mounted** gets its row back at its next fire, not paused. Remove it once no
  deployed code mounts it.

**Example.** A tenant closes its account:

```ts
await db.transaction(async (tx) => {
    await tx.delete(tenants).where(eq(tenants.id, 812));
    await sqlane.schedules.remove({ connection: tx, matching: { labels: { tenant: '812' } }, cancelWaitingJobs: true });
});
```

### `sqlane.schedules.runNow`

Adds one job of a schedule now, with its stored payload.

```ts
sqlane.schedules.runNow(params: ScheduleRunNowParams): Promise<EnqueueResult>

type ScheduleRunNowParams<C, J> = { connection: C, schedule: { lane: J, key: string } | ScheduleDefinition };
```

`schedule.lane` must be a lane definition: the job takes its options. An admin UI that has lane names keeps a map of
its lane definitions.

**Returns** an [`EnqueueResult`](#enqueueresult), `{ id, created: true }`: `id` is
`<lane>:schedule:<key>:run_now:<ULID>`, the ULID of the database time of the call, so `created` is always `true`.
`job.schedule` is `{ key, scheduledAt, addedBy: 'run_now' }`.

**Errors.** `ScheduleNotFoundError`; `InvalidParamsError` for a lane name, or a code-defined schedule whose payload no
runner of 11 stored yet; the errors of [`enqueue`](#sqlaneenqueue) for the stored payload with the lane definition
(`PayloadTooLargeError`, `InvalidConcurrencyLimitError`, `InvalidRateLimitError`, `InvalidParamsError`);
`SchemaNotReadyError`.
Other errors from the database, the driver or the lane's functions pass through unchanged.

**Notes**

- **Extra.** It moves nothing: the next scheduled time still comes, and the job is not the schedule's `lastJob`.
  With `overlap: 'prevent'`, a scheduled time drops while this job is unfinished.
- **Twice**: two jobs. Paused: it runs all the same. Code-defined: with the payload the runners stored.
- **In your transaction**: the job exists at your commit; a rollback adds none.

### `sqlane.schedules.moveToLane`

Moves the database-defined schedules of a lane to another, keeping their keys, timings, payloads, labels, pauses,
next times and history.

```ts
sqlane.schedules.moveToLane(params: { connection, mode?, from, to }): Promise<MoveToLaneResult>
```

| Parameter    | Type                      | Default    | Description                                            |
| ------------ | ------------------------- | ---------- | ------------------------------------------------------ |
| `connection` | as in `pause`             | required   | Absent with `mode: 'batches'`.                         |
| `mode`       | `'atomic'` \| `'batches'` | `'atomic'` | As in `pause`.                                         |
| `from`       | a lane definition or name | required   | Code-defined schedules stay: they move with your code. |
| `to`         | a lane definition         | required   | Its jobs are checked and run by it. Not `from`.        |

**Returns** `{ movedCount, conflictingKeys, conflictingCount }`: a key that `to` already has stays in `from`;
`conflictingKeys` lists the first 1000.

**Errors.** `InvalidParamsError` (`to` not a lane definition, `from` the same lane as `to`, `connection` with
`mode: 'batches'`, or missing without it), `SchemaNotReadyError`. A key created in `to` while the move runs: the
database's duplicate key error. Other errors from the database or the driver pass through unchanged.

**Notes**

- Jobs already added stay in `from`.
- After a duplicate key error, the schedules of that key's batch stay in `from` with their labels; run the move again.

### `sqlane.schema.migrate`

Creates or updates the tables of sqlane: it applies the missing migrations, in order.

```ts
sqlane.schema.migrate(params?: SchemaMigrateParams): Promise<SchemaMigrateResult>
```

| Parameter       | Type                     | Default         | Description                                                             |
| --------------- | ------------------------ | --------------- | ----------------------------------------------------------------------- |
| `targetVersion` | `'X.Y.Z'`                | every migration | Applies only the migrations of this sqlane version and the ones before. |
| `lockTimeout`   | [`Duration`](#durations) | `'10m'`         | How long `migrate` waits for another process that is migrating.         |

**Returns** a promise of `{ applied }`: the ids of the applied migrations, in order, such as `0009_lanes`; empty when
none is missing.

**Errors.**

| Error                       | When                                                                                                                                                               |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `InvalidParamsError`        | `lockTimeout` is invalid, `targetVersion` is not a valid version (see the notes), a key is unknown (also one set to `undefined`), or the params are not an object. |
| `MigrationLockTimeoutError` | Another process holds the migration lock for longer than `lockTimeout`.                                                                                            |
| `ConfigError`               | The database server is not the adapter's dialect, is too old, or has an unsupported `sql_mode`.                                                                    |
| `ClosedError`               | You call it after `sqlane.close()`.                                                                                                                                |

**Notes**

- **When to call it.** At deploy, before any process of the new version runs jobs. `createSqlane` and
  `runner.start()` never migrate. Concurrent calls are safe: one applies.
- **`targetVersion`** is `'X.Y.Z'`, from `'6.0.0'` up to the installed version (an installed `12.1.0-rc.1` counts as
  `12.1.0`). `'v12.0.0'`, `'12.0'` and pre-releases are invalid.
- **Required and optional.** A migration up to `X.0.0` of the installed major version is required. A later one is
  optional: only its feature needs it. Replies and progress need `0012_replies` and `0013_progress`, both required.
- **The server check** runs at the first `migrate()` or `runner.start()` of an instance, and again after a failure.

**Running it from your own migration tool.** Each migration file calls `migrate` with a pinned version. Its `down`
calls [`rollback`](#sqlaneschemarollback) to the version that the file before it pins, or [`drop`](#sqlaneschemadrop)
in the first file.
Run it outside your tool's transaction, with your app's `tablePrefix` and, in `down`, a short `lockTimeout`.

**Example.** A Knex migration file; `config` makes Knex run it without a transaction:

```ts
// migrations/20261201_sqlane_12_0_0.ts
import type { Knex } from 'knex';
import { createSqlane } from '@sqlane/core';
import { knexAdapter } from '@sqlane/core/adapter-knex';

export const config = { transaction: false };

const sqlaneOf = (knex: Knex) => createSqlane({ adapter: knexAdapter(knex, { dialect: 'postgres' }) });

export async function up(knex: Knex) {
    await sqlaneOf(knex).schema.migrate({ targetVersion: '12.0.0' });
}

export async function down(knex: Knex) {
    await sqlaneOf(knex).schema.rollback({ targetVersion: '11.0.0', lockTimeout: '10s' });
}
```

### `sqlane.schema.rollback`

Takes the tables back to an older sqlane version: it reverts the migrations tagged above that version, newest first.

```ts
sqlane.schema.rollback(params: SchemaRollbackParams): Promise<SchemaRollbackResult>
```

| Parameter       | Type                     | Default  | Description                                                            |
| --------------- | ------------------------ | -------- | ---------------------------------------------------------------------- |
| `targetVersion` | `'X.Y.Z'`                | required | The version to go back to, from `'6.0.0'` up to the installed version. |
| `lockTimeout`   | [`Duration`](#durations) | `'10m'`  | How long it waits for the migration lock, and for each table's lock.   |

**Returns** a promise of `{ reverted }`: the ids of the reverted migrations, newest first; empty when none is above
`targetVersion` or sqlane has no tables.

**Errors.**

| Error                       | When                                                                                                                                              |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `InvalidParamsError`        | `targetVersion` is missing or invalid, `lockTimeout` is invalid, a key is unknown (also one set to `undefined`), or the params are not an object. |
| `MigrationLockTimeoutError` | The migration lock or a table's lock is not free within `lockTimeout`.                                                                            |
| `SchemaNotReadyError`       | A newer version applied a migration unknown here (`reason: 'unknown_migrations'`): its down statements are not in this code. Nothing reverted.    |
| `InvalidStateError`         | This instance's runner is started, starting or draining.                                                                                          |
| `ClosedError`               | You call it after `sqlane.close()`.                                                                                                               |

**Notes**

- **`targetVersion`** follows the rules of [`migrate`](#sqlaneschemamigrate).
- **Data loss.** A reverted migration that drops a column or table loses its data.
- **Database-defined schedules.** A rollback to a `targetVersion` below `'11.0.0'` deletes them, with their labels and
  health: the schema there has no such schedule, and a migration back up would turn their rows into code-defined
  schedules that no code defines.
  Export them first, for example with `schedules.list({ filter: { definedIn: 'database' } })`. The jobs they added
  stay.
- **Who may run.** Only when no process of a newer version uses the tables.
- **Lock waits.** The queue's queries wait behind the rollback's table locks: pass a short `lockTimeout`, such as
  `'10s'`.
- **A cut rollback,** after a crash or a timeout, finishes when you run it again.

**Example.** See the `down` in [`migrate`](#sqlaneschemamigrate):

```ts
const { reverted } = await sqlane.schema.rollback({ targetVersion: '11.0.0', lockTimeout: '10s' });
```

### `sqlane.schema.drop`

Drops every table of sqlane under the table prefix, with all its data.

```ts
sqlane.schema.drop(params?: SchemaDropParams): Promise<SchemaDropResult>
```

| Parameter     | Type                     | Default | Description                                                          |
| ------------- | ------------------------ | ------- | -------------------------------------------------------------------- |
| `lockTimeout` | [`Duration`](#durations) | `'10m'` | How long it waits for the migration lock, and for the tables' locks. |

**Returns** a promise of `{ dropped }`: the tables that existed, in drop order, with `<prefix>migrations` last; empty
when no table exists.

**Errors.**

| Error                       | When                                                                                                                                  |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `InvalidParamsError`        | `lockTimeout` is invalid, a key is unknown (also one set to `undefined`), or the params are not an object.                            |
| `MigrationLockTimeoutError` | The migration lock or a table's lock is not free within `lockTimeout`.                                                                |
| `ConfigError`               | The tables under the prefix were not created by sqlane. It drops nothing.                                                             |
| `SchemaNotReadyError`       | A newer version applied a migration unknown here (`reason: 'unknown_migrations'`): its tables would be left behind. It drops nothing. |
| `InvalidStateError`         | This instance's runner is started, starting or draining.                                                                              |
| `ClosedError`               | You call it after `sqlane.close()`.                                                                                                   |

**Notes**

- **Any version.** `drop` removes the tables of every sqlane version.
- **Stop the other processes first:** every process that uses the same table prefix.
- **Your own tables** stay, but choose a `tablePrefix` that none of them starts with.

**Example.** A test teardown:

```ts
afterAll(async () => {
    await sqlane.schema.drop();
    await sqlane.close();
});
```

### `sqlane.schema.getMigrationStatus`

Tells which migrations are missing from the database, by the records that [`migrate`](#sqlaneschemamigrate) keeps.

```ts
sqlane.schema.getMigrationStatus(): Promise<MigrationStatus>
```

**Returns** a promise of a `MigrationStatus`:

| Field             | Type       | Description                                                                                                                                            |
| ----------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ok`              | `boolean`  | `true` when `missingRequired` is empty. Unknown migrations do not make it `false`.                                                                     |
| `missingRequired` | `string[]` | The ids of missing migrations tagged at or below `X.0.0` of the installed major, such as `'0014_schedules_as_data'`: this version's queries need them. |
| `missingOptional` | `string[]` | The ids of missing migrations tagged above `X.0.0`: only the features they serve need them.                                                            |
| `unknownApplied`  | `string[]` | The ids of applied migrations that this version does not know, sorted: a newer version migrated the database. `ok` ignores them.                       |

**Notes**

- **Required or optional:** see [`migrate`](#sqlaneschemamigrate). With no tables, every migration is missing.
- **A read only.** It never rejects because of a mismatch; database errors still reject.
- **Records, not tables.** To check the tables themselves, use [`findSchemaProblems`](#sqlaneschemafindschemaproblems).
- **Not automatic.** Call it at boot, in a readiness probe or in a deploy check.
- **A newer schema.** `unknownApplied` is how a deployment tells a database that a newer version migrated: see the
  [table below](#a-database-that-a-newer-version-migrated). A startup that should refuse such a database checks it
  itself.

**Example**

```ts
const status = await sqlane.schema.getMigrationStatus();
if (!status.ok) throw new Error(`Missing sqlane migrations: ${status.missingRequired.join(', ')}`);
if (status.unknownApplied.length > 0) logger.info({ unknownApplied: status.unknownApplied }, 'newer sqlane schema');
```

#### A database that a newer version migrated

Recorded migrations unknown to this version. Within a major, migrations only add, and a minor runs on the schema of
any later minor: a runner keeps running on a database that a newer process migrated, during a rolling deploy.

| Call                                                                    | What it does                                                                                                                                                                                                                                        |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`runner.start`](#runnerstart), [`drain`](#runnerdrain)                 | Run. They check only that the migrations they need are recorded; they never read the unknown ones.                                                                                                                                                  |
| `enqueue*`, `forwardReply`, every read and write                        | Run. A column or table that a newer migration added is ignored. If a newer major dropped or renamed something this version needs, the call rejects with `SchemaNotReadyError` `missing_migrations`: the database cannot tell "behind" from "ahead". |
| [`schema.migrate`](#sqlaneschemamigrate)                                | Applies the known migrations that are not recorded, ignores the unknown ones, and resolves.                                                                                                                                                         |
| `schema.getMigrationStatus`                                             | Lists them in `unknownApplied`; `ok` ignores them. Never rejects for the schema state.                                                                                                                                                              |
| [`schema.findSchemaProblems`](#sqlaneschemafindschemaproblems)          | Ignores extra tables, columns and indexes: it checks only what this version's migrations create.                                                                                                                                                    |
| [`schema.rollback`](#sqlaneschemarollback), [`drop`](#sqlaneschemadrop) | Reject before any change: `SchemaNotReadyError` `unknown_migrations`. The down statements, or the tables, of the unknown migrations are not in this code.                                                                                           |

### `sqlane.schema.findSchemaProblems`

Checks that the tables, columns and indexes this version needs exist in the database, as they really are.

```ts
sqlane.schema.findSchemaProblems(): Promise<SchemaProblems>
```

**Returns** a promise of `{ ok, problems }`: `problems` lists every `SchemaProblem` found, and `ok` is `true` when
none has `required: true`. Each `SchemaProblem` has these fields:

| Field      | Type          | Description                                                                                          |
| ---------- | ------------- | ---------------------------------------------------------------------------------------------------- |
| `table`    | `string`      | The table, with its prefix.                                                                          |
| `column`   | `string`      | The column, for a column problem.                                                                    |
| `index`    | `string`      | The index, with its prefix, for an index problem; the primary key of MySQL and MariaDB is `PRIMARY`. |
| `issue`    | `SchemaIssue` | What is wrong (see the table below).                                                                 |
| `expected` | `string`      | What this version expects, for a wrong type, nullability or index.                                   |
| `found`    | `string`      | What the database has, for a wrong type, nullability or index.                                       |
| `required` | `boolean`     | `false` when the problem comes from an optional migration.                                           |

`SchemaIssue`, exported from `@sqlane/core`, is the union of these:

| `issue`             | Meaning                                                      |
| ------------------- | ------------------------------------------------------------ |
| `missing_table`     | The table does not exist.                                    |
| `missing_column`    | The column does not exist.                                   |
| `wrong_type`        | The column has another type.                                 |
| `wrong_nullability` | The column allows `NULL` when it should not, or the reverse. |
| `missing_index`     | The index does not exist.                                    |
| `wrong_index`       | The index exists but differs.                                |

**Notes**

- **What it compares.** The tables, columns and indexes of this version's migrations, by name, in the connection's
  current schema only. It ignores extras, so you may add your own. It can disagree with `getMigrationStatus` after a
  hand edit.
- **A read only.** It never rejects because of a mismatch; database errors still reject.
- **Not automatic.** No sqlane method calls it: check it yourself, also in processes that only enqueue.

**Example.** A readiness probe:

```ts
app.get('/ready', async (req, res) => {
    const [status, schema] = await Promise.all([
        sqlane.schema.getMigrationStatus(),
        sqlane.schema.findSchemaProblems(),
    ]);
    const ready = status.ok && schema.ok;
    res.status(ready ? 200 : 503).json({ missing: status.missingRequired, problems: schema.problems });
});
```

### `sqlane.close`

Closes the runner of this process, if any, then stops waking the other processes.

```ts
sqlane.close(params?: CloseParams): Promise<void>
```

It takes the params of [`runner.close`](#runnerclose) and passes them to the runner.

**Returns** a promise that resolves once the runner is closed and sqlane has stopped its [`hint`](#hint). A second
call returns the same promise.

**Errors.** `close` never rejects because of its params. It warns of them as [`runner.close`](#runnerclose) does,
through the runner's `logger`, or through its own `logger` when it has no runner.

**What it adds to `runner.close`**

- **Wake-ups stop.** sqlane drops the wake-ups it has not sent: those jobs run at the next poll.
- **The instance is closed at once.** `createRunner({ sqlane })` throws `ClosedError`, and `schema.migrate`, `rollback`
  and `drop` reject with it. `enqueue`, `enqueueMany` and the reads still work, without waking other processes.
- **Your pools** and `hint` connections stay open: end them after `close`.

Call `sqlane.close` at shutdown; call `runner.close` alone in a process that keeps enqueueing.

**Example**

```ts
process.once('SIGTERM', async () => {
    await sqlane.close({ deadline: '30s' });
    await queuePool.end();
});
```

## sqlane runner

A runner claims and runs jobs, and fires schedules, in this process. A process that only enqueues needs no runner. A
lane runs here when its handler is mounted here and no pause holds it.

All runner methods are synchronous, except `start`, `drain` and `close`.

### `createRunner`

Creates the runner of this process for a sqlane instance.

```ts
createRunner(options: RunnerOptions): Runner

type RunnerOptions = { sqlane: Sqlane<any>, localMaxConcurrency?: number, logger?: Logger };
```

| Option                | Type          | Default                      | Description                                                            |
| --------------------- | ------------- | ---------------------------- | ---------------------------------------------------------------------- |
| `sqlane`              | `Sqlane<any>` | required                     | The instance whose jobs it runs, from [`createSqlane`](#createsqlane). |
| `localMaxConcurrency` | integer ≥ 1   | `10`                         | How many handlers this runner runs at the same time.                   |
| `logger`              | `Logger`      | the sqlane instance's logger | Where the runner writes its logs.                                      |

**Returns** a frozen `Runner`. Its events go to the `onEvent` of the sqlane instance (see
[`createSqlane`](#createsqlane)).

**Errors.** `createRunner` throws synchronously:

| Error         | When                                                                   |
| ------------- | ---------------------------------------------------------------------- |
| `ConfigError` | An option is invalid or unknown.                                       |
| `ConfigError` | The sqlane instance has a runner already.                              |
| `ConfigError` | `sqlane` is not a sqlane instance made by this copy of `@sqlane/core`. |
| `ConfigError` | A positional call `createRunner(sqlane, options)`, or more arguments.  |
| `ClosedError` | You called [`sqlane.close`](#sqlaneclose) before.                      |

The message of a positional call names the object form:
`createRunner(): takes one object: createRunner({ sqlane, … })`.

**Notes**

- **One runner per sqlane instance**, even after [`runner.close`](#runnerclose). To run jobs again, create a new
  instance.
- **`localMaxConcurrency`** caps all lanes together: see
  [How a runner shares `localMaxConcurrency`](#how-a-runner-shares-localmaxconcurrency).
- The runner uses the instance's `pollInterval` and `cleanup`.

**Example**

```ts
export const runner = createRunner({ sqlane, localMaxConcurrency: 20 });
```

### `runner.mount`

Adds handlers and schedules to this runner.

```ts
runner.mount(parts: readonly (LaneHandler | ScheduleDefinition | DatabaseScheduleFiring)[]): Mount
```

| Parameter | Type                                     | Description                                                                                                                                                                        |
| --------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `parts`   | array of handlers, schedules and firings | Handlers from [`defineHandler`](#definehandler), schedules from [`defineSchedule`](#defineschedule), firings from [`defineDatabaseScheduleFiring`](#definedatabaseschedulefiring). |

**Returns** a frozen `Mount`. Its [`unmount()`](#mountunmount) removes all the parts of this call.

**Errors.** `mount` checks all parts first. When it throws, it mounts nothing.

| Error               | When                                                                                                            |
| ------------------- | --------------------------------------------------------------------------------------------------------------- |
| `ConfigError`       | `parts` is not an array, or a part is not a handler, a schedule or a firing.                                    |
| `ConfigError`       | A lane has a handler mounted here already, or `parts` holds two handlers of one lane.                           |
| `ConfigError`       | A schedule with the same lane and key is mounted here already, or `parts` holds it twice.                       |
| `ConfigError`       | Two different lane definitions share one name, among the mounted lanes, their failure lanes and schedule lanes. |
| `ConfigError`       | Two handlers use local limits of one name with different settings.                                              |
| `ConfigError`       | A lane has `globalConcurrencyLimits` but no `timeout`, in its definition or in `createSqlane({ defaults })`.    |
| `ConfigError`       | A schedule's job would be refused at enqueue, for example for its payload size or its global limits.            |
| `InvalidStateError` | [`runner.drain()`](#runnerdrain) is running.                                                                    |
| `ClosedError`       | The runner is closed (an `InvalidStateError` too).                                                              |

**Notes**

- **Any time.** After [`runner.start()`](#runnerstart), new parts take effect at once.
- **Schedules.** A mounted schedule fires here even without a handler of its lane. See [Schedules](#schedules).
- **The handler** runs outside any transaction; see [How a handler ends](#how-a-handler-ends). Its options apply to
  this runner only.

**Example**

```ts
runner.mount([
    defineHandler({
        lane: sendEmail,
        handler: async ({ payload, signal }) => {
            await mailer.send(payload.to, { signal });
        },
    }),
    defineSchedule({ lane: buildReport, key: 'hourly', timing: { cron: '0 * * * *' }, payload: { reportId: 'hourly' } }),
]);
```

#### `Mount.unmount`

Removes all the parts of one `runner.mount()` call from this runner, at once.

```ts
mount.unmount(): void
```

**Errors.** `unmount` throws `InvalidStateError` while [`runner.drain()`](#runnerdrain) runs. After
[`runner.close`](#runnerclose), it does nothing.

**Notes**

- The runner stops claiming the mount's lanes and firing its schedules. Running jobs finish with their old handler;
  `runner.close()` waits for them.
- You can mount the same lanes again at once. The old running jobs count toward the new handler's local limits.
- A second call does nothing.

**Example.** Swap a handler:

```ts
emailMount.unmount();
emailMount = runner.mount([makeEmailHandler(nextConfig)]);
```

### `runner.start`

Starts claiming jobs and firing mounted schedules in this process.

```ts
runner.start(): Promise<void>
```

**Returns** a promise that resolves once started. Then the runner:

- claims and runs the due jobs of the mounted lanes that no pause holds;
- renews the leases of its running jobs, and makes stalled jobs of any process pending again (see [Stalls](#stalls));
- deletes the jobs whose retention has ended, unless `createSqlane({ cleanup: false })` (see [Retention](#retention));
- stores its mounted schedules, and fires those that are not paused, with the database-defined schedules of the
  lanes it handles or fires.

**Errors.**

| Error                 | When                                                                                                                                  |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `SchemaNotReadyError` | The sqlane tables are missing or out of date (`reason: 'missing_migrations'`): run [`sqlane.schema.migrate()`](#sqlaneschemamigrate). |
| `ConfigError`         | The database server does not match the adapter's `dialect`, or fails its check.                                                       |
| `InvalidStateError`   | [`runner.drain()`](#runnerdrain) is running.                                                                                          |
| `ClosedError`         | The runner is closed.                                                                                                                 |

**Notes**

- **Database down.** `start` resolves anyway, emits an `error` [event](#events), and retries on its own; it claims
  nothing until its checks pass. When the database comes back and a check fails with a `SchemaNotReadyError` or a
  `ConfigError`, it emits that `error` event once and stops: no claim, no retry. Migrate or fix the config, then
  start a new process.
- **A newer schema** does not stop it: see
  [a database that a newer version migrated](#a-database-that-a-newer-version-migrated).
- After a rejected start, you can call `start()` again. A second call to a started runner does nothing.

**Example**

```ts
await sqlane.schema.migrate();

const runner = createRunner({ sqlane });
runner.mount([defineHandler({ lane: sendEmail, handler: ({ payload }) => mailer.send(payload.to) })]);
await runner.start();
```

### `runner.drain`

Runs the due jobs of the mounted lanes until none is left, without `start()`: for tests and scripts.

```ts
runner.drain(params?: RunnerDrainParams): Promise<DrainResult>
```

| Parameter        | Type                     | Default | Description                                            |
| ---------------- | ------------------------ | ------- | ------------------------------------------------------ |
| `timeout`        | [`Duration`](#durations) | `'10s'` | How long `drain` may run before it rejects.            |
| `includeDelayed` | `boolean`                | `false` | Also runs delayed jobs and retries in backoff at once. |

**Returns** a promise of `{ completed, retried, failed }`, once no due job of the mounted, unpaused lanes is left:

| Field       | Type     | Description                               |
| ----------- | -------- | ----------------------------------------- |
| `completed` | `number` | The jobs that completed.                  |
| `retried`   | `number` | The failed attempts that will be retried. |
| `failed`    | `number` | The jobs that failed for good.            |

**Errors.**

| Error                 | When                                                                                                                                  |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `DrainTimeoutError`   | The drain did not finish within `timeout`; its code is `DRAIN_TIMEOUT`.                                                               |
| `InvalidParamsError`  | `timeout` is not a valid duration, a key is unknown (also one set to `undefined`), or the params are not an object.                   |
| `InvalidStateError`   | The runner has started, or is starting.                                                                                               |
| `InvalidStateError`   | Another `drain()` runs.                                                                                                               |
| `SchemaNotReadyError` | The sqlane tables are missing or out of date (`reason: 'missing_migrations'`): run [`sqlane.schema.migrate()`](#sqlaneschemamigrate). |
| `ClosedError`         | The runner is closed.                                                                                                                 |

**Notes**

- `drain` fires no schedule: enqueue a job of the schedule's lane to test its handler.
- **During a drain**, `mount`, [`unmount`](#mountunmount) and `start` throw `InvalidStateError`; a pause applies to the
  next claims.
- **Retries in tests.** A failed attempt waits for its backoff: call `drain({ includeDelayed: true })` once per
  attempt to run it at once.

**Example.** A test:

```ts
beforeAll(() => sqlane.schema.migrate());

test('sends the email', async () => {
    runner.mount([defineHandler({ lane: sendEmail, handler: ({ payload }) => { sent.push(payload.to); } })]);
    await sqlane.enqueue({ connection: queuePool, lane: sendEmail, payload: { to: 'ana@example.com' } });

    const { completed } = await runner.drain();
    assert.equal(completed, 1);
});
```

For the teardown, see [`schema.drop`](#sqlaneschemadrop).

### `runner.close`

Stops the runner of this process. It claims no more jobs and gives the running handlers time to finish before it stops
them.

```ts
runner.close(params?: CloseParams): Promise<void>
```

| Parameter  | Type                       | Default                                          | Description                                                                |
| ---------- | -------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------- |
| `deadline` | [`Duration`](#durations)   | `'30s'`                                          | How long close waits for the running handlers, from the call.              |
| `mode`     | `'release'` \| `'abandon'` | `'release'`                                      | What happens to the jobs whose handlers have not finished by the deadline. |
| `exitsBy`  | [`Duration`](#durations)   | `deadline` plus 4 minutes (`'4m30s'` by default) | The latest time your process exits, from the call; at least `deadline`.    |

**Returns** a promise that resolves once every handler settled or the deadline passed, and unfinished jobs are
released.

**Errors.** `close` never rejects. An invalid option logs a warning and falls back to its default. An unknown key
(also one set to `undefined`), params that are not an object, and an argument after the params log a warning on each
call and are ignored. A failed release write emits an `error` [event](#events).

**Notes**

- **On the call.** No new claims or schedule fires; a fire already started completes. Leases of running jobs keep
  renewing until the deadline.
- **At the deadline.** Each unfinished handler's `signal` aborts with a `ShutdownError` (code `SHUTDOWN`); sqlane
  ignores its later result.
- **`mode: 'release'`.** Each unfinished job goes back to pending without using an attempt (event `released`). It can
  run again only 2 seconds after `exitsBy`.
- **`mode: 'abandon'`.** sqlane writes nothing; the job stalls when its lease runs out (see [Stalls](#stalls)).
- **Set `exitsBy`** to your platform's `SIGTERM` grace period.
- **A second call** returns the same promise and ignores its options.
- **After close.** `start()` and `drain()` reject with `ClosedError` (code `CLOSED`), and `mount()` throws it.
  `createRunner({ sqlane })` throws `ConfigError` (one runner per instance); after `sqlane.close()`, `ClosedError`.
  Enqueues and reads still work.
- `close` never ends your pools. [`sqlane.close`](#sqlaneclose) closes the runner with the same options.

**Example.** The platform kills the process 30 seconds after `SIGTERM`:

```ts
process.once('SIGTERM', async () => {
    await sqlane.close({ deadline: '20s', exitsBy: '25s' }); // closes the runner too
    await queuePool.end();
});
```

### `runner.pauseLocally` and `resumeLocally`

Stops or restarts the claims of one lane in this runner only.

```ts
runner.pauseLocally(params: RunnerPauseParams): void
runner.resumeLocally(params: RunnerPauseParams): void
```

| Parameter | Type                             | Description                                  |
| --------- | -------------------------------- | -------------------------------------------- |
| `lane`    | a lane definition or a lane name | Required. The lane, or the name of the lane. |

**Errors.** Both throw `InvalidParamsError` when `lane` is neither a lane definition nor a lane name, for an unknown
parameter, and for a lane passed bare, `pauseLocally(lane)`:
`pauseLocally(): takes one object: pauseLocally({ lane })`.

**Notes**

- Running jobs finish; pending jobs stay for other processes. Mounted schedules of the lane go on firing.
- A pause works before the lane is mounted and survives an unmount. Both methods are idempotent.
- To pause a lane in every process, use [`sqlane.lanes.pauseGlobally`](#sqlanelanespauseglobally-and-resumeglobally),
  which takes the same `lane` with a `connection`.

| Pause                 | Where         | Stored    | Lasts                  |
| --------------------- | ------------- | --------- | ---------------------- |
| `runner.pauseLocally` | this runner   | in memory | until resume or close  |
| `lanes.pauseGlobally` | every process | database  | until `resumeGlobally` |

**Example**

```ts
runner.pauseLocally({ lane: sendEmail });
mailer.once('healthy', () => runner.resumeLocally({ lane: sendEmail }));
```

### `runner.getLaneStatus` and `getScheduleStatus`

Return what this runner does with a lane, or with a schedule.

```ts
runner.getLaneStatus(params: RunnerGetLaneStatusParams): RunnerLaneStatus
runner.getScheduleStatus(params: RunnerGetScheduleStatusParams): RunnerScheduleStatus
```

| Parameter  | Type                                                                  | Description                                                                                |
| ---------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `lane`     | a lane definition or a lane name                                      | `getLaneStatus`. Required. The lane, or the name of the lane.                              |
| `schedule` | `{ lane, key }` (a lane definition or name), or a schedule definition | `getScheduleStatus`. Required. The schedule, as in [`schedules.get`](#sqlaneschedulesget). |

**Returns** for a lane, a `RunnerLaneStatus`:

| Field                    | Type      | Description                                                                                                                       |
| ------------------------ | --------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `mounted`                | `boolean` | A handler of the lane is mounted in this runner.                                                                                  |
| `pausedLocally`          | `boolean` | [`runner.pauseLocally`](#runnerpauselocally-and-resumelocally) holds the lane.                                                    |
| `running`                | `number`  | The lane's jobs that run in this runner, by any of its handlers.                                                                  |
| `claimsByFairGroup`      | `boolean` | This runner claims the lane by [fair group](#fair-groups) now.                                                                    |
| `firesDatabaseSchedules` | `boolean` | This runner fires the lane's database-defined schedules: a handler or a [firing](#definedatabaseschedulefiring) of it is mounted. |

For a schedule, a `RunnerScheduleStatus`: `{ mounted }`, `true` when the schedule is mounted here.

**Errors.** `InvalidParamsError` for a `lane` that is neither a lane definition nor a string, a `schedule` that is
neither a schedule definition nor a valid `{ lane, key }` (a string such as `'build_report:nightly'` too), an unknown
parameter (a top-level `lane` and `key` in `getScheduleStatus` too: `schedule` holds them), and an argument that is not
one object: `getLaneStatus(): takes one object: getLaneStatus({ lane })`.

**Notes**

- An unknown lane or an invalid lane name returns `mounted: false`; so does an unknown schedule. A `{ lane, key }`
  with an invalid lane name or key throws, as in `schedules.get`.
- `mounted` is about this runner's code-defined schedules: a database-defined schedule is never mounted. Its firing
  shows in `getLaneStatus({ lane }).firesDatabaseSchedules`.
- **`claimsByFairGroup`** is `true` when the mounted lane has a `fairGroup` and no job of the lane carries global
  limits (such as one enqueued by an older deploy).
- **`running`** counts jobs of an old handler too, after an [unmount](#mountunmount).
- They read memory only. For all processes, use [`sqlane.lanes.stats`](#sqlanelanesstats).

**Example**

```ts
app.get('/health/jobs', (req, res) => {
    res.json({
        email: runner.getLaneStatus({ lane: sendEmail }),
        nightly: runner.getScheduleStatus({ schedule: { lane: buildReport, key: 'nightly' } }).mounted,
    });
});
```

## Behavior

### Job lifecycle

A job's `status` says where it is in its life. Most changes made by a runner emit an [event](#events); `jobs.retry`,
`jobs.rerun`, `jobs.remove`, and `jobs.cancel` inside your transaction emit none.

**Delivery.** A job runs at least once, and may run again after its handler did its work (after a stall, a release or
a lost lease): make handlers idempotent, for example with a unique key in your own table.

| `status`    | Meaning                                                                     |
| ----------- | --------------------------------------------------------------------------- |
| `pending`   | Waits for its run time, then for a runner to claim it.                      |
| `blocked`   | Due, but waits for a full global concurrency limit key or rate limit quota. |
| `running`   | A runner claimed it and runs its handler. `startedAt` is set.               |
| `completed` | The handler returned. `finishedAt` is set.                                  |
| `failed`    | Failed for good, or cancelled by `jobs.cancel`. `finishedAt` is set.        |

A blocked job's `JobRecord.blockedOn` says what it waits for. There is no `cancelled` status: a cancelled job is
`failed`, with `JobCancelledError` as its `lastError`.

```text
             enqueue
                │
                ▼
   ┌──────► pending ◄──────► blocked
   │            │ claim         ▲
   │            ▼               │ RateLimitedError (global)
   │  backoff, release, stall,  │
   │  RateLimitedError (local)  │
   └──────── running ───────────┘
                │
                ├───────► completed
                │             │
                │             └──► pending   (jobs.rerun)
                ▼
              failed ◄─── cancel (pending or blocked)
                │
                └──► pending   (jobs.retry)
```

#### Attempts and retries

- `JobRecord.attemptsMade` counts the finished attempts; in the handler, `job.attempt` is the current one, from 1.
- The lane's `maxAttempts` (default 3, fixed at enqueue) sets the number of attempts.
- By [how the handler ends](#how-a-handler-ends):

| The handler                                        | The job becomes                                 | Event                                   |
| -------------------------------------------------- | ----------------------------------------------- | --------------------------------------- |
| returns                                            | `completed`                                     | `completed`                             |
| throws, with attempts left                         | `pending`, after its [backoff](#backoff)        | `retried`                               |
| throws `RetryJobError`, with attempts left         | `pending`, after the error's `delay`            | `retried`                               |
| throws with no attempts left, or `FatalJobError`   | `failed`; sqlane logs the error                 | `failed`                                |
| throws `RateLimitedError` on the job's rate limits | `blocked` (a global limit) or `pending` (local) | `rate_limited`                          |
| passes its `timeout`                               | as a throw: `pending` or `failed`               | `timed_out`, then `retried` or `failed` |

- A `RateLimitedError` on the job's rate limits (all, without `limit`) uses no attempt. With another `limit`, or on a
  job without rate limits, it acts as a `RetryJobError` with `delay: retryAfter`, and uses an attempt.
- A job past `maxStalls` fails without running; see [Stalls](#stalls).
- When a job fails for good, sqlane adds a failure job with a [`FailedJobPayload`](#failedjobpayload) to the lane's
  `failureLane`, if any, in the same transaction.
- A job that holds a reply address adds a reply job each time it completes or fails for good; see
  [Replies and progress](#replies-and-progress).

#### Timeout

- The lane's `timeout` limits one attempt (no default: no limit). At the timeout, sqlane aborts the handler's
  `signal` with a `JobTimeoutError`. Event: `timed_out`.
- Until the handler settles, the job is stuck: it stays `running` with `JobRecord.stuck` `true`, for at most about
  one more lease, and keeps its limit keys. Then the attempt fails, even if the handler returned.

#### Stalls

- A running job holds a lease, a hold on the job with an expiry, that its runner renews while the handler runs.
  When a renewal fails in time, sqlane aborts the `signal` with a
  `LeaseLostError` (event: `lease_lost`), and this runner writes no result.
- A stall happens when the runner stops renewing: the process exited or hung, the lease was lost, or
  `mode: 'abandon'` on close.
- Another runner then makes the job `pending`, after a delay that grows with each stall, and adds 1 to
  `JobRecord.stalls`, not to `attemptsMade`. Event: `stalled`.
- The lane's `maxStalls` (default 2, fixed at enqueue) sets how many stalls a job survives. After more, the next
  claim fails the job without running it, with a `StalledError`, and sqlane adds the failure job.

#### Closing a runner

At the deadline of [`runner.close`](#runnerclose), each unfinished handler's `signal` aborts with a `ShutdownError`.
`mode: 'release'` (default) makes the job `pending`, using no attempt (event: `released`); it can run again 2 seconds
after `exitsBy`, so the old handler cannot overlap it. `'abandon'` lets it stall.

#### Cancel, retry, rerun and remove

`jobs.cancel`, `jobs.retry`, `jobs.rerun` and `jobs.remove` never change a `running` job; see
[`sqlane.jobs.retry`, `rerun`, `cancel` and `remove`](#sqlanejobsretry-rerun-cancel-and-remove).

#### Retention

- sqlane keeps a finished job for the lane's `retention` (default `completed: '1h'`, `failed: '30d'`, cancelled
  jobs included), until `JobRecord.expiresAt`; then a started runner deletes it. The payload lives as long as its
  job: a completed or failed job keeps it until then, and the job and its payload are deleted together.
- With large payloads, a shorter `completed` retention frees the space sooner. It also shortens the time in which a
  dedupe key adds no new job, and in which [`jobs.rerun`](#sqlanejobsrerun) can run the job again.
- `createSqlane({ cleanup: false })` turns deletion off.
- A finished job keeps its dedupe key until sqlane deletes it.
- Deleting a job also deletes its reply address and progress, and adds no reply.

#### Example

```ts
const job = await sqlane.jobs.get({ jobId });

if (job?.status === 'failed') console.log(job.attemptsMade, job.stalls, job.lastError?.name);
```

### Where job options come from

For each option, the leftmost column that sets it wins:

| Option                    | Enqueue option | Lane definition    | `createSqlane({ defaults })` | Built-in default                   | Taken       |
| ------------------------- | -------------- | ------------------ | ---------------------------- | ---------------------------------- | ----------- |
| `maxAttempts`             | yes            | yes                | yes                          | `3`                                | at enqueue  |
| `maxStalls`               | yes            | yes                | yes                          | `2`                                | at enqueue  |
| `retention`               | yes, per field | yes, per field     | yes, per field               | `completed: '1h'`, `failed: '30d'` | at enqueue  |
| `delay` / `runAt`         | yes            | —                  | —                            | start at once                      | at enqueue  |
| `globalConcurrencyLimits` | yes            | yes (a function)   | —                            | none                               | at enqueue  |
| `globalRateLimits`        | yes            | yes (a function)   | —                            | none                               | at enqueue  |
| `fairGroup`               | —              | yes (a function)   | —                            | none                               | at enqueue  |
| `backoff`                 | —              | yes, or a function | yes, or a function           | see [Backoff](#backoff)            | at run time |
| `timeout`                 | —              | yes                | yes                          | none                               | at run time |
| `failureLane`             | —              | yes                | —                            | none                               | at run time |

**Rules**

- **At enqueue.** sqlane copies these into the job from the definition passed to `enqueue` and the producer's
  `defaults`; a later change applies only to new jobs.
- **At run time.** sqlane reads these when the job runs or fails, from the mounted lane definition, then that
  process's `defaults`, so a change reaches existing jobs once the runner runs new code.
- **`retention` merges field by field. `backoff` does not**: a lane's `backoff`, a rule or a function, replaces the
  whole `defaults.backoff`. To keep the built-in backoff while `defaults.backoff` is set, a lane writes it out:
  `{ type: 'exponential', delay: '5s', maxDelay: '1h', jitter: 0.2 }`; see [Backoff](#backoff).
- **Global limits replace.** An enqueue option replaces what the lane's function returns, and `[]` clears it. On a
  lane with a `fairGroup`, the only enqueue value allowed is `[]`. See
  [Concurrency and rate limits](#concurrency-and-rate-limits).
- **Handler options.** Only [`defineHandler`](#definehandler) sets `fairShareWeight`, `localConcurrencyLimits` and
  `localRateLimits`, for the runner that mounts it.
- **A lane with `globalConcurrencyLimits` needs a `timeout`**, in its definition or in `defaults`. Without one,
  `runner.mount()` throws `ConfigError`.
- **Reply jobs.** `maxAttempts`, `maxStalls` and `retention` of a reply job come from the reply lane's definition and
  the `defaults` of the instance that enqueues the request, taken at that enqueue. `backoff`, `timeout` and
  `failureLane` are read as for any job.

**Example**

```ts
const sqlane = createSqlane({ adapter, defaults: { timeout: '10m' } });
const sendEmail = defineLane<{ to: string }>({ name: 'send_email', maxAttempts: 5 });

// maxAttempts 5 (lane), maxStalls 2 (built-in), timeout '10m' (defaults)
await sqlane.enqueue({ connection: trx, lane: sendEmail, payload: { to: 'ada@example.com' } });

// This job only
await sqlane.enqueue({
    connection: trx,
    lane: sendEmail,
    payload: { to: 'ada@example.com' },
    maxAttempts: 1,
    retention: { completed: '1d' },
});
```

### Concurrency and rate limits

A concurrency limit caps how many jobs run at once; a rate limit, how many start per period. See
[`defineConcurrencyLimit`](#defineconcurrencylimit) and [`defineRateLimit`](#defineratelimit).

**Local or global.** A limit counts in one runner or in all processes:

| Scope            | Local                                                        | Global                                                                 |
| ---------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------- |
| Declared in      | `defineHandler`: `localConcurrencyLimits`, `localRateLimits` | `defineLane` or enqueue: `globalConcurrencyLimits`, `globalRateLimits` |
| Counted by       | each runner, in memory                                       | all processes, in the database                                         |
| Limit keys       | none: one count per limit name                               | one count per limit key                                                |
| A job that waits | stays `pending`                                              | becomes `blocked`                                                      |

- A job starts only when every one of its limits, local and global, has room.
- **Local.** Lanes of one runner that list the same limit share one count. Each runner counts apart: 3 runners with a
  local limit of 50 starts per second may start 150 per second in all. Same-name local limits with different settings
  in one runner make `runner.mount()` throw `ConfigError`.
- **Global.** sqlane calls the lane's limit functions at enqueue. Each returned limit is one limit key;
  `limit.key(value)` gives one per value, such as `perCustomer.key(42)`.

**Blocked jobs.** A due job becomes `blocked` when one of its global limit keys has no room or quota left.
`JobRecord.blockedOn` names that limit key: its `limit` and `key`, `{ type: 'concurrency', limit: 'order', key: '42' }`
for `order.key(42)`.

- Waiting uses no attempt. The job becomes `pending` when its limit key has room again.
- It keeps its `runAt`: blocked jobs of one limit key leave in `runAt` order, and on a rate limit key a new job waits
  behind an older blocked one. [`sqlane.jobs.keyStats`](#sqlanejobskeystats) shows the limit keys with blocked jobs.

**Settings fixed at enqueue.** sqlane copies each global limit key with its `max` (and `per`, `burst` and `cost` for a
rate limit) into the job, so a changed limit applies only to later enqueues. A local limit comes from the running
runner's handler.

**At most 10 limit keys per job**, global concurrency and rate together. The same limit key twice counts once. More
than 10 concurrency limit keys reject the enqueue with `InvalidConcurrencyLimitError`; more than 10 in all, with
`InvalidRateLimitError`.

**The spacing of starts.** A rate limit starts one job every `per / max`. After a quiet time, up to `burst` jobs may
start at once. Any period of length `per` sees at most `max + burst − 1` starts.

| Limit                               | Starts                                                                                |
| ----------------------------------- | ------------------------------------------------------------------------------------- |
| `{ max: 10, per: '1s' }`            | One every 100 ms.                                                                     |
| `{ max: 10, per: '1s', burst: 10 }` | Up to 10 at once after a quiet time, then one every 100 ms; at most 19 in one second. |

A job with cost `n` takes the quota of `n` starts. Every start takes quota, also a retry or a run after a stall, and a
run that fails at once gets nothing back.

**`RateLimitedError`.** A handler throws it when the other side limits the rate, such as on HTTP 429:

```ts
throw new RateLimitedError({ limit: githubApi.key(payload.tokenId), retryAfter: '30s', cause: error });
```

On a global limit key the job becomes `blocked`; on a local limit, `pending`. Neither uses an attempt. See
[How a handler ends](#how-a-handler-ends) for the options and other cases.

**After a stall or a close.** A stalled run keeps its concurrency place for about one more lease; after
`runner.close({ mode: 'release' })`, until `exitsBy`. The next job of that limit key may wait. `jobs.keyStats` shows
these places as `lingering`.

**Example.** One sync per customer at a time, and at most 5000 GitHub calls per hour per token:

```ts
const perCustomer = defineConcurrencyLimit({ name: 'sync_per_customer', max: 1 });
const githubApi = defineRateLimit({ name: 'github_api', max: 5000, per: '1h' });

export const syncCustomer = defineLane<{ customerId: number, tokenId: string }>({
    name: 'sync_customer',
    timeout: '10m',
    globalConcurrencyLimits: ({ payload }) => [perCustomer.key(payload.customerId)],
    globalRateLimits: ({ payload }) => [githubApi.key(payload.tokenId)],
});
```

### How a runner shares `localMaxConcurrency`

A runner runs at most `localMaxConcurrency` handlers at once (default 10), shared between lanes by each handler's
`fairShareWeight`, so a busy lane cannot starve the others.

**Rules**

- **The lowest share first.** The next job to start comes from the lane with the lowest
  `running / fairShareWeight`, where `running` counts the lane's jobs that run in this runner.
- **`fairShareWeight`.** A [`defineHandler`](#definehandler) option: an integer from 1 to 1000, default 1.
- **Ties.** Lanes with the same share take turns, in the order you mounted their handlers.
- **Only lanes that can start a job** take part: with a due job and room under every local limit of the handler.
- **No memory.** A lane that waited does not catch up later with extra capacity.
- **Within a lane.** Jobs start in order of their run time, or by group with a `fairGroup`: see
  [Fair groups](#fair-groups).
- **Per runner; no preemption.** Other processes do not count. A running job always finishes; shares even out as
  handlers end.

With more due jobs than `localMaxConcurrency`, the running jobs settle in proportion to the weights:

| `localMaxConcurrency` | Lane A weight | Lane B weight | A runs | B runs |
| --------------------- | ------------- | ------------- | ------ | ------ |
| 8                     | 1             | 1             | 4      | 4      |
| 8                     | 3             | 1             | 6      | 2      |
| 12                    | 5             | 1             | 10     | 2      |
| 8 (B has 1 due job)   | 3             | 1             | 7      | 1      |

Capacity that a lane cannot use goes to the other lanes, as in the last row.
[`runner.getLaneStatus({ lane })`](#runnergetlanestatus-and-getschedulestatus) shows `running`.

**Example.** Payments get five times the capacity of reports, and reports still progress:

```ts
const runner = createRunner({ sqlane, localMaxConcurrency: 12 });

runner.mount([
    defineHandler({ lane: chargeCard, handler: chargeCardHandler, fairShareWeight: 5 }),
    defineHandler({ lane: buildReport, handler: buildReportHandler }),
]);
```

With both lanes busy, 10 payments and 2 reports run.

### Fair groups

A fair group splits one lane between its users, such as tenants, so one large backlog does not delay the others.

**Rules**

- **Setting the group.** The lane's [`fairGroup`](#definelane) function returns each job's group at enqueue.
  `null` or `undefined` means no group; the jobs without a group form one group together.
- **Group names.** 1 to 255 printable ASCII characters, with no space at either end.
- **Sharing inside a lane.** The lane's next job in a runner comes from the due group with the fewest jobs
  running in this runner. Within a group, jobs start in order of their run time.
- **Ties.** Tied groups take turns in byte order of name, the no-group jobs last, starting after the last winner.
- **Sharing between lanes.** A lane with 50 groups still gets one share, by its `fairShareWeight`. See
  [How a runner shares `localMaxConcurrency`](#how-a-runner-shares-localmaxconcurrency).
- **Per runner; no preemption.** Each runner counts its own running jobs. A group alone can use the lane's whole
  share; counts even out as jobs end.
- **Fixed at enqueue.** A job keeps its group through retries and stalls. Groups belong to one lane.
- **No global limits.** A lane with `fairGroup` cannot have `globalConcurrencyLimits` or `globalRateLimits`:
  `defineLane` throws `ConfigError`.
- **Dedupe keys** are unique per lane, not per group: include the group when two groups may share a value.

`JobRecord.fairGroup` and the [events](#events) carry the group.
[`runner.getLaneStatus({ lane })`](#runnergetlanestatus-and-getschedulestatus) shows `claimsByFairGroup: true`;
[`lanes.fairGroupStats`](#sqlanelanesfairgroupstats) shows each group's backlog.

**Example.** A tenant with 100,000 due emails does not hold back a tenant with 2:

```ts
export const sendEmail = defineLane<{ tenantId: string, to: string }>({
    name: 'send_email',
    fairGroup: ({ payload }) => payload.tenantId,
});
```

### Schedules

A schedule adds a job to its lane at each scheduled time, with a stored payload: for
`timing: { cron: '0 8 * * *', timeZone: 'Asia/Kolkata' }`, 08:00 Kolkata time each day. A lane has at most one
schedule per key, of either kind:

| Kind             | Defined with                                                                        | Changed by                                | Fired by the started runners that mount                                                   |
| ---------------- | ----------------------------------------------------------------------------------- | ----------------------------------------- | ----------------------------------------------------------------------------------------- |
| code-defined     | [`defineSchedule`](#defineschedule)                                                 | a deploy                                  | the schedule definition                                                                   |
| database-defined | [`sqlane.schedules.create`](#sqlaneschedulescreate-and-createmany) and other writes | your app at run time, in its transactions | a handler of its lane, or [`defineDatabaseScheduleFiring`](#definedatabaseschedulefiring) |

Both kinds share the listing, the record type, the pauses and the rules below. No `sqlane.schedules` method needs a
runner.

**Example.** A digest that each user sets up, and a nightly cleanup in code:

```ts
import { createRunner, createSqlane, defineHandler, defineLane, defineSchedule } from '@sqlane/core';

export const sendDigest = defineLane<{ userId: number }>({ name: 'send_digest' });
export const purgeSessions = defineLane({ name: 'purge_sessions' });
export const purgeNightly = defineSchedule({ lane: purgeSessions, key: 'nightly', timing: { cron: '0 3 * * *' }, payload: {} });

// Web process: the schedule commits with the user, or not at all
await db.transaction(async (tx) => {
    await tx.insert(users).values({ id: 48213, email, timeZone: 'Asia/Kolkata' });
    const { nextScheduledAt } = await sqlane.schedules.create({
        connection: tx,
        schedule: {
            lane: sendDigest,
            key: 'user-48213',
            timing: { cron: '0 8 * * *', timeZone: 'Asia/Kolkata' },
            payload: { userId: 48213 }, // typed by the lane
            labels: { tenant: '812' },
        },
    });
});

// Worker: the handler of send_digest fires its database-defined schedules; purgeNightly is mounted
const runner = createRunner({ sqlane });
runner.mount([
    defineHandler({ lane: sendDigest, handler: async ({ payload, job }) => sendDigestEmail(payload.userId, job.schedule?.scheduledAt) }),
    defineHandler({ lane: purgeSessions, handler: async () => purgeExpiredSessions() }),
    purgeNightly,
]);
await runner.start();

// Later, from any process
const digest = { lane: sendDigest, key: 'user-48213' };
await sqlane.schedules.update({ connection: db, schedule: { ...digest, timing: { cron: '30 18 * * *', timeZone: 'Asia/Kolkata' } } });
await sqlane.schedules.pause({ connection: db, schedule: digest, reason: 'holiday' });
await sqlane.schedules.remove({ connection: db, schedule: digest });
```

#### The calls of `sqlane.schedules`

| Method                      | Acts on                                                        | A named schedule that does not exist                                  |
| --------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------- |
| `create`, `createMany`      | database-defined                                               | created                                                               |
| `upsert`, `upsertMany`      | database-defined                                               | created                                                               |
| `update`, `updateMany`      | database-defined                                               | `ScheduleNotFoundError`, or `'not_found'` with `ifNotFound: 'report'` |
| `pause`, `resume`, `remove` | both (`remove` of a code-defined one needs `allowCodeDefined`) | as `update`; `matching` selects what exists                           |
| `runNow`                    | both                                                           | `ScheduleNotFoundError`                                               |
| `moveToLane`                | database-defined                                               | nothing moved                                                         |
| `get`, `list`               | both                                                           | `null`; not listed                                                    |

- **One object of named parameters** per call, as the writes of `sqlane.jobs` and `sqlane.lanes`. An unknown
  parameter, or an argument after the object, is an `InvalidParamsError`; `undefined` counts as absent.
- **`connection` is required in every write.** A client in your transaction (Drizzle `tx`, Kysely `trx`, a `pg`
  client after `BEGIN`): the write commits with it, and a rollback leaves no trace. A pool or an ORM instance outside a
  transaction: sqlane's own short transaction. `mode: 'batches'` takes no `connection`: it runs on sqlane's own pool.
- **A schedule is `{ lane, key }`** in every call, with a lane definition or a lane name. A schedule definition from
  `defineSchedule` counts as its `{ lane, key }`. A lane definition types `payload`; a lane name gives `JsonValue`.
- **Reads** (`get`, `list`) use sqlane's pool, outside your transactions: they see your writes after your commit.
  Inside the transaction, use the write's result (`nextScheduledAt`).
- **A refused call writes nothing**, and your transaction stays usable.

#### Who fires what

- Of all the started runners that fire a schedule, exactly one adds the job of each scheduled time. Without a started
  runner, nothing fires.
- **The lane and key name a schedule** in every process on the database: two services that mount schedules of one
  lane need different keys.
- **What a runner fires is what it mounts.** A process without a runner, such as a web process, creates, changes,
  pauses and removes the schedules of any lane, and fires none.
- **No restart.** A runner sees a new or changed database-defined schedule at its next poll, or at once when the
  commit wakes it (PostgreSQL `notify`, or a [hint](#hint)).
- **Job options** (attempts, retention, limits, fair group) come from the lane definition of the runner that adds the
  job.
- **A lane that no runner fires** keeps its schedules as they are: never deleted, never in the way of other
  schedules. They show [`firingProblem`](#schedulerecord) `no_runner`.
- **Lanes whose workers scale to zero.** Mount
  [`defineDatabaseScheduleFiring({ lane })`](#definedatabaseschedulefiring) in a service that stays up: the jobs wait as
  pending until a worker comes.

#### Jobs added by a schedule

A schedule's job is an ordinary job of its lane. The handler's `job`, [`JobRecord`](#jobrecord-and-joberror) and the
job [events](#events) have `schedule`, a `JobSchedule`, or `null` for other jobs:

| Field         | Type                              | Description                                                                            |
| ------------- | --------------------------------- | -------------------------------------------------------------------------------------- |
| `key`         | `string`                          | The schedule's key. Its lane is the job's lane.                                        |
| `scheduledAt` | `Date`                            | The scheduled time the job is for, also when late; for `runNow`, the time of the call. |
| `addedBy`     | `'scheduled_time'` \| `'run_now'` | Who added it.                                                                          |

- **Payload.** The schedule's payload when the job was added. sqlane does not check it against the lane's type at run
  time.
- **Stale work.** A handler that must not do stale work compares `job.schedule.scheduledAt` with the clock.
- **Job id** `<lane>:schedule:<key>:<scheduled time>`, such as `build_report:schedule:nightly:2026-11-11T02:00:00.000Z`.
  [`sqlane.enqueue`](#sqlaneenqueue) rejects a dedupe key that starts with `schedule:`, with `InvalidParamsError`.
- **A schedule's jobs**: `jobs.list({ filter: { lane, scheduleKey } })`. **A job's schedule**:
  `sqlane.schedules.get({ schedule: { lane: job.lane, key: job.schedule.key } })`.
- Each handled time emits a `schedule_fired` [event](#events), with `late` and `jobId`, in the process that handled it.

#### Timing

| Form                                  | Means                                                                                                              |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `{ cron: string, timeZone?: string }` | Wall-clock times: a 5-field cron, read on the clock of `timeZone` (default `'UTC'`). Daylight saving time applies. |
| `{ every: Duration }`                 | Elapsed time: an interval from `'1s'` to `'1d'`. No time zone: daylight saving time never changes it.              |

- **`every` of a database-defined schedule** counts from the write that set it: a monitor created at 10:03:12 with
  `every: '1m'` gets its first job at 10:04:12, then one every minute. A write that changes `every` counts again from
  that write; restating the same `every` keeps the count.
- **`every` of a code-defined schedule** counts from 1970-01-01 00:00 UTC, the same in every process and release:
  `'6h'` fires at 00:00, 06:00, 12:00 and 18:00 UTC. For a local time of day, use `cron`.
- **One value.** A write that gives `timing` replaces it whole: to move a user to another zone, give the cron with the
  new `timeZone`.
- **`timeZone`** is an IANA name, case-insensitive, stored in IANA case: `asia/kolkata` as `Asia/Kolkata`. An alias
  such as `US/Pacific` is stored as given and gives the times of `America/Los_Angeles`.

**`StoredScheduleTiming`** is the timing as a [`ScheduleRecord`](#schedulerecord) gives it back:

| Field       | Type             | Set for                                                       |
| ----------- | ---------------- | ------------------------------------------------------------- |
| `cron`      | `string \| null` | A cron, in one spelling: `MON-FRI` is `1-5`.                  |
| `timeZone`  | `string \| null` | A cron.                                                       |
| `every`     | `number \| null` | An interval, in milliseconds.                                 |
| `everyFrom` | `Date \| null`   | An interval: the scheduled times are `everyFrom + n × every`. |

`cron` and `every` both `null`: a timing that a later version of sqlane wrote, or a code-defined schedule whose
definition no runner has stored yet. Show it as unknown.

#### Cron syntax

A cron expression has 5 fields, separated by spaces or tabs:

| Field        | Values | Names                                 |
| ------------ | ------ | ------------------------------------- |
| minute       | 0–59   |                                       |
| hour         | 0–23   |                                       |
| day of month | 1–31   |                                       |
| month        | 1–12   | `JAN`–`DEC`                           |
| day of week  | 0–7    | `SUN`–`SAT`; both 0 and 7 mean Sunday |

Each field is one item or a comma list of items, such as `0,30`. Names are case-insensitive.

| Item    | Meaning                                 | Example in the minute field |
| ------- | --------------------------------------- | --------------------------- |
| `*`     | Every value.                            | every minute                |
| `n`     | One value.                              | `5`: minute 5               |
| `a-b`   | A range.                                | `0-10`                      |
| `*/s`   | Every `s`-th value from the first one.  | `*/15`: 0, 15, 30, 45       |
| `a-b/s` | Every `s`-th value of the range.        | `0-30/10`: 0, 10, 20, 30    |
| `a/s`   | Every `s`-th value from `a` to the end. | `10/20`: 10, 30, 50         |

- **Day of week steps.** `*` and `a/s` count over 0–6: `1/2` is Monday, Wednesday and Friday.
- **Two day fields.** When both are restricted, a day matches if either one matches: `0 9 1 * MON` fires on the 1st
  and on every Monday. A field that starts with `*`, such as `*/2`, is not restricted; then both must match.
- **Macros** (case-insensitive): `@yearly` and `@annually` (`0 0 1 1 *`), `@monthly` (`0 0 1 * *`), `@weekly`
  (`0 0 * * 0`), `@daily` and `@midnight` (`0 0 * * *`), `@hourly` (`0 * * * *`).
- **Not supported**: a seconds field (use `every`), `L`, `W`, `#`, `?`, `H`, other macros such as `@reboot`, more
  than 256 characters, and a cron that never fires in the next 50 years, such as `'0 0 30 2 *'`.

#### Time zones and DST

On a day when the clocks change:

- A cron with an hour field of `*`, `0-23` or `*/1` follows elapsed time: no job in the skipped hour, two in a
  repeated hour.
- Any other cron fires once for each matching wall time: in the skipped hour, when the gap ends; in the repeated hour,
  at its first pass.
- `every` is elapsed time: daylight saving time never changes it.

In `'Europe/Berlin'`, 2026: on 29 March, 02:00 jumps to 03:00; on 25 October, 03:00 goes back to 02:00.

| `cron`       | 29 March                         | 25 October                            |
| ------------ | -------------------------------- | ------------------------------------- |
| `30 2 * * *` | Once, at 03:00 CEST (01:00 UTC). | Once, at the first 02:30 (00:30 UTC). |
| `30 * * * *` | No 02:30 that day.               | Twice: at 00:30 UTC and 01:30 UTC.    |

Zones with 30-minute shifts, such as `Australia/Lord_Howe`, follow the same rules.

#### Labels

`labels` are names with string values, such as `{ tenant: '812', plan: 'pro' }`. `list`, `pause`, `resume` and
`remove` select by them, across lanes: every schedule of a tenant.

- At most 16. A name has 1 to 64 characters: a letter, then letters, digits, `_`, `.` or `-`. A value has 1 to 128
  characters, without control characters.
- A write that gives `labels` replaces them all; `labels: {}` removes them all. A write without `labels` keeps them.

#### First scheduled time

The first scheduled time is the first one after the write, by the database clock at the write, not at the commit.
`nextScheduledAt` in the write's result shows it inside your transaction. A time that passes before your commit gets
its job right after the commit; it is late if that is over 1 minute after its due time. Schedules written in one call
start together: give them a `jitter` to spread them.

#### On time, late and catch-up

The database clock decides. A schedule's **due time** is its scheduled time plus its [jitter](#jitter) offset. A job
added more than 1 minute after its due time is **late**: `late: true` in `schedule_fired` and in `lastJob`, whatever
the cause (a backlog, a transaction that held the schedule, runners down).

- **No job is dropped for a backlog.** A runner adds each job at its due time, or as soon as it gets to it: 200,000
  digests due at 08:00 take a while.
- **Never a burst.** When several times of one schedule passed before a runner could add its job, the runner adds one
  job, for the latest of them. Times at or before `lastScheduledAt`, or before the schedule was created or last
  resumed, never get a job.
- **Catch-up** decides only about the times that passed while no runner fired the schedule (none fired it from
  1 minute after the time until the next runner): all down, scaled to zero, or none for the lane.

    | `catchUp`            | When a runner fires the schedule again                                                                           |
    | -------------------- | ---------------------------------------------------------------------------------------------------------------- |
    | `'latest'` (default) | One job, at once, for the latest of those times, if it is at most 1 day old. It is late. Earlier ones never run. |
    | `'none'`             | No job for them. The next job is at the next scheduled time.                                                     |

| Timing              | No runner from                  | `'latest'`                                                                   | `'none'`                 |
| ------------------- | ------------------------------- | ---------------------------------------------------------------------------- | ------------------------ |
| `cron: '0 3 * * *'` | 02:00 to 09:00                  | One job at 09:00 for 03:00, late.                                            | Next: tomorrow 03:00.    |
| `cron: '0 3 * * *'` | Monday 02:00 to Thursday 09:00  | One job at Thursday 09:00 for Thursday 03:00. Monday to Wednesday never run. | Next: Friday 03:00.      |
| `cron: '0 3 * * *'` | Monday 02:00 to Thursday 02:00  | One job at Thursday 02:00 for Wednesday 03:00 (23 h old), late.              | Next: Thursday 03:00.    |
| `cron: '0 3 * * 1'` | Monday 02:00 to Wednesday 09:00 | None: the latest missed time, Monday 03:00, is over 1 day old.               | Next: next Monday 03:00. |
| `every: '1m'`       | 3 hours                         | One job for the latest minute.                                               | Next minute.             |

#### Changes

| A write changes                           | Next scheduled time                                                                       | Jobs already added                       | Pauses, history, `createdAt`                           |
| ----------------------------------------- | ----------------------------------------------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------ |
| `timing`                                  | The first time of the new timing after the write. Times of the old timing never run late. | Untouched: they keep their payload, run. | Kept                                                   |
| `payload`, `labels`, `catchUp`, `overlap` | Unchanged                                                                                 | Untouched: they keep the old payload.    | Kept                                                   |
| `jitter`                                  | Unchanged; its due time moves by the new offset                                           | Untouched                                | Kept                                                   |
| nothing (equal values)                    | Unchanged. Nothing written: `'unchanged'`                                                 | Untouched                                | Kept                                                   |
| `remove`, then `create` of the key        | A new schedule: the first time after the write                                            | Untouched                                | New: no pauses, `lastJob: null`, `failedJobsInARow: 0` |

At 12:00, a daily 18:00 changed to 11:00 gets no job today: its next time is 11:00 tomorrow. Changed to 18:30, its
next time is 18:30 today. A job of the old timing that is running finishes. A removed and created schedule never adds
a second job for a time that already had one.

#### Concurrent writers

- **A runner and a write.** A runner that adds a job reads the payload under a lock of the schedule. If your
  transaction wrote the schedule first, the runner tries again about 1 s later, until your commit or rollback: the job
  gets what you committed. If the runner was first, your write waits a few milliseconds: that job has the old values, the
  next one the new. A job never mixes the two. Keep the transactions that write schedules short: the job waits for
  them.
- **Two writes of one schedule.** The second waits for the first transaction. Two `create`s: the second throws
  `ScheduleAlreadyExistsError` (or keeps the schedule), or creates it if the first rolled back. Two `upsert`s or
  `update`s: both succeed, and the last commit wins.
- **The last commit wins, also when it is stale.** `payload` is replaced whole, never merged, and sqlane compares no
  versions. A nightly sync that read a user's settings before the user changed them writes the old values back. Build
  each write from your own rows, read with a lock in the same transaction:

    ```ts
    await db.transaction(async (tx) => {
        const [config] = await tx.select().from(reportConfigs).where(eq(reportConfigs.id, 77)).for('update');
        await sqlane.schedules.update({ connection: tx, schedule: { ...toReport(config) } });
    });
    ```

    Every writer of that schedule (a user's edit, a sync, a migration) then waits on your row. Do not build a payload
    from `get()` and write it back: `get` reads outside your transaction, so an edit in between is lost.

#### Pause and resume

A paused schedule adds no job, has `nextScheduledAt: null` and is never overdue. Its pauses are a set of reasons: it
stays paused until the last reason is resumed. A resume adds no backlog, whatever `catchUp` says: after a pause from
Monday to Friday 10:00, a daily 08:00 schedule's next job is Saturday 08:00. A timing changed during a pause applies
from the resume. The jobs that the schedule already added still run: to hold them, use
[`lanes.pauseGlobally`](#sqlanelanespauseglobally-and-resumeglobally).

#### Overlap

- **`'allow'`** (the default): jobs of one schedule may run at once.
- **`'prevent'`**: a scheduled time adds no job while a job of the schedule (a `runNow` job included) is `pending`
  (also while it waits for a retry), `blocked` or `running`. The time counts as handled: its `schedule_fired` event has
  `jobId: null`. A job cancelled, removed, completed or failed for good frees the schedule; a retry of a failed job
  holds it again.
- To queue the jobs instead, give the lane a global concurrency limit with a `max` of 1.

#### Jitter

Each job is added a fixed offset after its scheduled time: below `jitter`, set by the key, the same in every process
and for every time of the schedule. Many schedules on the same times spread out; one schedule keeps a steady spacing.
The offset is in whole seconds from a `jitter` of 1 second, and below the gap to the next scheduled time. `jitter` is
at most `'1d'`, and at most `every`. 200,000 digests at `0 8 * * *` with `jitter: '10m'` add about 330 jobs per second
instead of all at 08:00. `job.schedule.scheduledAt` and `nextScheduledAt` stay the scheduled time.

#### Code-defined and database-defined together

- **One listing.** `list()` returns both kinds; `definedIn` tells them apart.
- **One key per lane.** `create` of a code-defined schedule's key throws `ScheduleAlreadyExistsError`
  (`definedIn: 'code'`); `upsert` and `update` throw `ScheduleDefinedInCodeError`; `upsertMany` and `updateMany`
  report `'defined_in_code'`; `moveToLane` skips it; `remove` needs `allowCodeDefined`. `pause`, `resume`, `runNow` and
  `get` work on both kinds.
- **The same lane and key in code and in data.** Whichever is stored first keeps it. A runner that mounts a
  code-defined schedule whose lane and key belong to a database-defined one does not fire it, and emits an `error`
  event (`'schedule_defined_in_database'`).
- **A code-defined schedule is stored** when a started runner first mounts it: from then on `get`, `list`, `pause` and
  `runNow` find it. Before, a pause finds nothing. Each runner fires its own mounted definition, and writes it to the
  schedule when it differs: during a rolling deploy that changes it, the record shows the definition of the runner
  that wrote last, and each scheduled time still adds one job. A new spelling of the same timing, such as `MON-FRI`
  for `1-5`, is no change.
- **Removed from code.** It stops firing; its row stays, with its pauses and history, and shows
  `firingProblem: 'no_runner'` after 2 minutes, unless paused. A new `key` makes a new schedule. Pause it before the
  deploy that drops it, and remove it after, with `allowCodeDefined: true`.

#### Deploys

- **Releases side by side.** A database-defined schedule fires in every runner that handles its lane, old release or
  new, with that runner's lane definition and handler. If the old release's handler cannot take a new payload, use a
  new lane, or create the schedules paused until the rollout is done (see
  [Move a code-defined schedule to data](#recipes)).
- **A lane renamed.** Mount handlers of both names, [`moveToLane`](#sqlaneschedulesmovetolane) after the rollout, and
  drop the old handler once its jobs are done. **A lane deleted.** Its schedules show `no_runner`: remove them with
  `matching: { lane: 'old_name' }`.
- **A payload type changed.** sqlane neither checks nor changes stored payloads: rewrite them with `updateMany` from
  your rows, and let the handlers default a missing field.
- **A timing that a later version writes.** A runner leaves a schedule whose timing it cannot read to the runners of
  the version that wrote it, and logs a warning. Its record shows the timing as unknown.

#### Failures and visibility

| What happened                     | Where you see it                                                             | Event                                            |
| --------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------ |
| The job ran and failed for good   | `lastJob.status: 'failed'`, `lastJob.error`, `failedJobsInARow`              | `failed`, with `schedule` and `failedJobsInARow` |
| sqlane refused the schedule's job | `firingProblem.reason: 'job_not_added'`, with `error`; a growing `overdueMs` | `schedule_job_not_added`                         |
| No runner fires the schedule      | `firingProblem.reason: 'no_runner'`; a growing `overdueMs`                   | none: poll `list`                                |
| The runners are behind            | `overdueMs` over a few seconds; late jobs                                    | `schedule_fired` with `late: true`               |

sqlane does not know which lanes your code defines: it sees which lanes the started runners fire. Two cases show
`no_runner`:

| Case                                                           | `lastRunnerSeenAt`                                  | What to do                                                                                                                          |
| -------------------------------------------------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| The lane's service is scaled to zero, or all its pods are down | Recent: minutes or hours ago                        | Nothing: when a runner comes back, `catchUp` decides. Or mount `defineDatabaseScheduleFiring({ lane })` in a service that stays up. |
| No code handles the lane (renamed, deleted, a typo)            | `null`, or older than your longest planned downtime | `moveToLane`, or `remove` with `matching: { lane: 'old_name' }`.                                                                    |

#### Bulk sizes

| Call                                                      | Per call                  | Transaction                                                      |
| --------------------------------------------------------- | ------------------------- | ---------------------------------------------------------------- |
| `createMany`, `upsertMany`, `updateMany`                  | 1 to 1000 items, one lane | All or nothing: yours, or sqlane's own. A few statements in all. |
| `pause`, `resume`, `remove` with `schedules`              | 1 to 1000                 | All or nothing.                                                  |
| `pause`, `resume`, `remove` with `matching`; `moveToLane` | no limit                  | `'atomic'`: one; `'batches'`: one per 1000 schedules.            |
| `list`                                                    | 1 to 1000 per page        | A read.                                                          |

To write 52,000 schedules, loop over chunks of 1000, each in its own transaction (pass `db`) or all in yours. With a
transaction per chunk, an error leaves the earlier chunks written: `upsertMany`, or `createMany` with
`ifExists: 'keep'`, makes the loop safe to run again. With `matching`, `'atomic'` locks every match until its commit:
use `'batches'` beyond about 10,000 schedules.

#### The database clock

The database clock decides when a time is due and what a write's first time is. A runner whose clock is over
5 seconds off logs a warning, at most once every 10 minutes.

#### Guarantees

- Each scheduled time adds at most one job, across processes, restarts, deploys, moves and job cleanup. `runNow` adds
  extra jobs, never the job of a scheduled time.
- A scheduled time gets its job when a runner fires the schedule at or after it, unless a later time of the schedule
  supersedes it, `overlap: 'prevent'` drops it, or it passed while no runner fired the schedule: then `catchUp`
  decides.
- Every write joins the transaction you pass: a rollback leaves no trace, and brings a removed schedule back with its
  pauses and next scheduled time.
- After the commit of a remove or a pause, no runner adds a job of those schedules, except one it was adding at that
  moment: the remove or pause waits for it.
- The schedules of a lane that no runner fires never block or delete other schedules.
- The job then runs at least once, as every job does. See [Job lifecycle](#job-lifecycle).

#### Limits

- **`moveToLane` and the jobs already added.** They stay in the old lane, with their run. After the move,
  `overlap: 'prevent'` sees only the jobs of the new lane, and the end of a job of the old lane changes neither
  `lastJob` nor `failedJobsInARow` of the moved schedule: `lastJob` shows `'removed'` once that job is deleted.
- **`moveToLane` and a `create` of the same key.** A key created in the target lane while the move runs fails the move
  with the database's duplicate key error. Run the move again: it skips that key.
- **MariaDB 11.8 and your REPEATABLE READ transaction.** A write of `sqlane.schedules` in your transaction fails with
  `ER_CHECKREAD` (1020, "Record has changed since last read") when another transaction changed one of its schedules
  after your transaction's first read. The most common cause is a runner: a fire of the schedule (its next time and
  last scheduled time) or the end of its job (`lastJob`, `failedJobsInARow`) changes the row, with no other writer of
  yours. A concurrent sync or edit does too. MariaDB 11.8 turns `innodb_snapshot_isolation` on by default, and it
  checks only REPEATABLE READ. Run your transactions that write schedules in READ COMMITTED (sqlane's own
  transactions on a pool always do), or retry the transaction, as after a deadlock.
- **No start time, no timed resume.** A schedule's first time is the first of its timing after the write, and a pause
  lasts until a `resume`. For "first run at 09:00" or "resume on 10 January", enqueue a job with `runAt` whose handler
  creates or resumes the schedule.
- **`list` cost.** A page reads about `limit` schedules, whatever the filter, at a million schedules, except where
  [`list`](#sqlanescheduleslist) says otherwise.

#### Recipes

The recipes share these definitions. Your app provides the modules of the first lines: a Drizzle instance, its tables,
your sqlane instance (created with the `onEvent` of [Alerting](#recipes)) and runner, an Express app and a pager.

```ts
import { defineHandler, defineLane, defineSchedule, ScheduleNotFoundError, type SqlaneEvent } from '@sqlane/core';
import { and, asc, eq, gt, inArray } from 'drizzle-orm';
import { db } from './db';
import { notificationSettings, reportConfigs, subscriptions, tenants } from './schema';
import { billingRunner, sqlane } from './queue';
import { app } from './http';
import { page } from './pager';

// Items in arrays of at most `size`: the bulk calls take 1 to 1000
const chunks = <T>(items: T[], size: number) =>
    Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size));

export const sendDigest = defineLane<{ userId: number }>({ name: 'send_digest' });
export const buildReport = defineLane<{ reportConfigId: number; format: 'pdf' | 'csv'; recipients: string[] }>({
    name: 'build_report',
});

// weekday_mask: bit 0 = Sunday … bit 6 = Saturday, to a cron day-of-week list such as '1,3,5'
const maskToCronDays = (mask: number) => [0, 1, 2, 3, 4, 5, 6].filter((day) => mask & (1 << day)).join(',') || '*';

// One builder per kind of schedule. Each write states every setting that the app owns: upsert keeps a setting that
// a write omits, so a sync never leaves an old value behind.
export const toDigest = (row: typeof notificationSettings.$inferSelect) => ({
    lane: sendDigest,
    key: `user-${row.userId}`,
    timing: { cron: `${row.minute} ${row.hour} * * ${maskToCronDays(row.weekdayMask)}`, timeZone: row.timeZone },
    payload: { userId: row.userId },
    labels: { tenant: String(row.tenantId), kind: 'digest' },
    catchUp: 'latest',
    overlap: 'allow',
    jitter: null,
}) as const;
export const toReport = (config: typeof reportConfigs.$inferSelect) => ({
    lane: buildReport,
    key: `report-config-${config.id}`,
    timing: { cron: `0 ${config.hour} * * ${config.weekday}`, timeZone: config.timeZone },
    payload: { reportConfigId: config.id, format: config.format, recipients: config.recipients },
    labels: { tenant: String(config.tenantId) },
});
```

**Delete or pause with the owner.**

```ts
// A tenant closes its account: every schedule of the tenant, of any lane; their waiting jobs cancelled
await db.transaction(async (tx) => {
    await tx.delete(tenants).where(eq(tenants.id, 812));
    await sqlane.schedules.remove({ connection: tx, matching: { labels: { tenant: '812' } }, cancelWaitingJobs: true });
});

// A user deletes a report config that may have no schedule
await db.transaction(async (tx) => {
    await tx.delete(reportConfigs).where(eq(reportConfigs.id, 17));
    await sqlane.schedules.remove({
        connection: tx,
        schedule: { lane: buildReport, key: 'report-config-17' },
        ifNotFound: 'report',
    });
});

// A payment fails: pause every schedule of the tenant with the change of the subscription; resume on payment
await db.transaction(async (tx) => {
    await tx.update(subscriptions).set({ status: 'past_due' }).where(eq(subscriptions.tenantId, 812));
    await sqlane.schedules.pause({ connection: tx, matching: { labels: { tenant: '812' } }, reason: 'past_due' });
});

// A schedule created while the tenant is past due: created and paused in one transaction
await db.transaction(async (tx) => {
    const [tenant] = await tx.select().from(subscriptions).where(eq(subscriptions.tenantId, 812)).for('share');
    const [config] = await tx.insert(reportConfigs)
        .values({ tenantId: 812, hour: 7, weekday: 1, timeZone: 'America/Chicago', format: 'pdf', recipients: [] })
        .returning();
    const schedule = toReport(config);
    await sqlane.schedules.create({ connection: tx, schedule });
    if (tenant.status === 'past_due') {
        await sqlane.schedules.pause({
            connection: tx,
            schedule: { lane: schedule.lane, key: schedule.key },
            reason: 'past_due',
        });
    }
});
```

A pause with `matching` selects the schedules that exist when it runs: a schedule created later starts unpaused, as
in the last transaction above. To clear a pause, resume each of its reasons.

**Sync from a settings table.** Make each user's digest match `notification_settings`, and remove the digests whose
row is gone or disabled. Pauses and unchanged schedules stay untouched, and memory stays at one page.

```ts
export async function syncDigests() {
    // 1. Upsert the enabled rows and remove the disabled ones: 1000 rows per transaction, the rows locked
    let afterUserId = 0;
    for (;;) {
        const rows = await db.transaction(async (tx) => {
            const page = await tx.select().from(notificationSettings)
                .where(gt(notificationSettings.userId, afterUserId))
                .orderBy(asc(notificationSettings.userId)).limit(1000).for('share');
            const enabled = page.filter((row) => row.enabled);
            const disabled = page.filter((row) => !row.enabled);
            if (enabled.length) await sqlane.schedules.upsertMany({ connection: tx, schedules: enabled.map(toDigest) });
            if (disabled.length) {
                await sqlane.schedules.remove({
                    connection: tx,
                    schedules: disabled.map((row) => ({ lane: sendDigest, key: `user-${row.userId}` })),
                    ifNotFound: 'report',
                });
            }
            return page;
        });
        if (rows.length === 0) break;
        afterUserId = rows.at(-1)!.userId;
    }

    // 2. Orphans: digests whose row is gone. Page the lane's database-defined schedules, and remove those without a
    //    row, checked under a lock: a user who enables the digest at that moment keeps it.
    let params: ScheduleListParams<typeof sendDigest> = {
        filter: { lane: sendDigest, definedIn: 'database' },
        pageSize: 1000,
    };
    for (;;) {
        const page = await sqlane.schedules.list(params);
        // Only the keys that this sync writes: a schedule created by hand in this lane stays
        const digests = page.schedules.filter((schedule) => /^user-\d+$/.test(schedule.key));
        await db.transaction(async (tx) => {
            const userIds = digests.map((schedule) => Number(schedule.key.slice('user-'.length)));
            const alive = new Set(userIds.length === 0 ? [] : (await tx.select({ userId: notificationSettings.userId })
                .from(notificationSettings).where(inArray(notificationSettings.userId, userIds)).for('share'))
                .map((row) => `user-${row.userId}`));
            const orphans = digests.filter((schedule) => !alive.has(schedule.key));
            if (orphans.length) {
                await sqlane.schedules.remove({
                    connection: tx,
                    schedules: orphans.map(({ lane, key }) => ({ lane, key })),
                    ifNotFound: 'report',
                });
            }
        });
        if (page.nextCursor === null) break;
        params = { ...params, cursor: page.nextCursor };
    }
}
```

- It touches only `send_digest`, and only database-defined schedules: reports and code-defined schedules are safe.
- A user's edit locks the settings row `for('update')` and writes the schedule in the same transaction: the sync waits
  for it, then reads the new row. Two syncs at once write the same values.
- A remove while you page by `'laneAndKey'` never skips or repeats a schedule.
- On MariaDB 11.8, run the sync's transactions in READ COMMITTED, or run one sync at a time and run a transaction
  again when it fails with `ER_CHECKREAD`, as after a deadlock (see [Limits](#limits)). In REPEATABLE READ, two syncs
  at once ran 884 of their 2000 transactions again at a million schedules
  ([Benchmarks](contributing/benchmarks.md#scale)).
- [Benchmarks](contributing/benchmarks.md#scale) has its cost at a million schedules.

**Move a code-defined schedule to data.** A global hourly `sync_billing` becomes one schedule per tenant, during a
rolling deploy, with no hour synced twice and none missed.

```ts
// The lane of the global hourly sync and its handler, already in production
export const syncBilling = defineLane({ name: 'sync_billing' });
export const syncBillingHandler = defineHandler({ lane: syncBilling, handler: () => syncAllTenants() }); // your code
export const syncTenantBilling = defineLane<{ tenantId: number }>({ name: 'sync_tenant_billing' });
export const syncTenantBillingHandler = defineHandler({ lane: syncTenantBilling, handler: ({ payload }) => syncTenant(payload.tenantId) });
export const billingHourly = defineSchedule({ lane: syncBilling, key: 'hourly', timing: { cron: '0 * * * *' }, payload: {} });
export const billingCutover = defineLane({ name: 'billing_cutover' });
export const billingCutoverHandler = defineHandler({
    lane: billingCutover,
    handler: () => db.transaction(async (tx) => {
        await sqlane.schedules.pause({ connection: tx, schedule: billingHourly, reason: 'replaced' });
        await sqlane.schedules.resume({ connection: tx, matching: { lane: syncTenantBilling }, reason: 'cutover' });
    }),
});

// Release N still mounts billingHourly, and adds the new lanes' handlers
billingRunner.mount([syncBillingHandler, syncTenantBillingHandler, billingCutoverHandler, billingHourly]);

// 1. During the rollout: create the schedules of the tenants, paused
const allTenants = await db.select().from(tenants);
for (const chunk of chunks(allTenants, 1000)) {
    const schedules = chunk.map((tenant) => ({
        lane: syncTenantBilling,
        key: `tenant-${tenant.id}`,
        timing: { cron: `${tenant.billingMinute} * * * *` },
        payload: { tenantId: tenant.id },
        labels: { tenant: String(tenant.id) },
    }));
    await db.transaction(async (tx) => {
        await sqlane.schedules.createMany({ connection: tx, ifExists: 'keep', schedules });
        await sqlane.schedules.pause({
            connection: tx,
            schedules: schedules.map(({ lane, key }) => ({ lane, key })),
            reason: 'cutover',
        });
    });
}

// 2. After the rollout: switch in one transaction, at the end of an hour
await sqlane.enqueue({ connection: db, lane: billingCutover, payload: {}, runAt: new Date('2026-12-07T10:59:30Z') });

// 3. After release N+1, which no longer mounts billingHourly
await sqlane.schedules.remove({ connection: db, schedule: billingHourly, allowCodeDefined: true });
```

10:00 ran once, globally; 11:00 does not run globally; each tenant's first job is at its minute in 11:xx, as a resume
starts from the resume. Every runner, old release or new, obeys the pause of step 2.

**Admin UI: list, inspect, run now.** `runNow` needs a lane definition, and `list` gives lane names: keep a map of
your lanes.

```ts
export const lanesByName = new Map([sendDigest, buildReport].map((lane) => [lane.name, lane]));

app.get('/admin/schedules', async (req, res) => {
    const page = await sqlane.schedules.list({
        filter: {
            lane: req.query.lane || undefined,
            labels: req.query.tenant ? { tenant: String(req.query.tenant) } : undefined,
            paused: req.query.paused === undefined ? undefined : req.query.paused === 'true',
            minFailedJobsInARow: req.query.lastFailed ? 1 : undefined,
        },
        // Sorted by the next run, for a screen; 'laneAndKey' for exports and bulk actions
        orderBy: 'nextScheduledAt',
        pageSize: 50,
        cursor: req.query.cursor ?? null,
    });
    res.json(page);
});

app.get('/admin/schedules/:lane/:key', async (req, res) => {
    // Link each schedule with encodeURIComponent: a key may hold '/', '?' or '#'
    const schedule = await sqlane.schedules.get({ schedule: { lane: req.params.lane, key: req.params.key } });
    schedule ? res.json(schedule) : res.sendStatus(404);
});

app.post('/admin/schedules/:lane/:key/run-now', async (req, res) => {
    const lane = lanesByName.get(req.params.lane);
    if (!lane) return res.status(404).json({ error: 'lane not defined in this release' });
    try {
        const { id } = await sqlane.schedules.runNow({ connection: db, schedule: { lane, key: req.params.key } });
        res.json({ jobId: id }); // the next scheduled time still runs
    } catch (error) {
        if (error instanceof ScheduleNotFoundError) return res.sendStatus(404);
        throw error;
    }
});
```

**Alerting.**

```ts
// "Failed twice in a row" and "cannot add its job": from the events, with no query. Pass it to createSqlane
export const onEvent = (event: SqlaneEvent) => {
    switch (event.type) {
        case 'failed':
            if (event.schedule && (event.failedJobsInARow ?? 0) >= 2) page(`${event.lane}/${event.schedule.key} failed`, event.error);
            break;
        case 'schedule_job_not_added':
            if (event.failedTriesInARow === 1) page(`${event.lane}/${event.scheduleKey} cannot add its job`, event.error);
            break;
        default:
            break;
    }
};

// "Overdue for over 1 hour", no runner included, which has no event: a code-defined schedule polls
export const opsWatch = defineLane({ name: 'ops_watch' });
export const overdueWatch = defineSchedule({ lane: opsWatch, key: 'overdue', timing: { every: '1m' }, payload: {} });
export const opsWatchHandler = defineHandler({
    lane: opsWatch,
    handler: async () => {
        const { schedules } = await sqlane.schedules.list({ filter: { minOverdue: '1h' }, pageSize: 50 });
        if (schedules.length) page('overdue schedules', schedules.map((s) => `${s.lane}/${s.key}: ${s.firingProblem?.reason ?? 'behind'}`));
    },
});

// From a failed job to its schedule
export async function scheduleOfJob(jobId: string) {
    const job = await sqlane.jobs.get({ jobId });
    return job?.schedule ? sqlane.schedules.get({ schedule: { lane: job.lane, key: job.schedule.key } }) : null;
}
```

### Replies and progress

A job can report its end to the one who enqueued it: give it a reply address with the `replyTo` option of
[`enqueue`](#sqlaneenqueue). When the job ends, sqlane adds a reply job to the reply lane, in the same transaction as
the end. The client runs that lane's handler, so a result arrives as a job, with retries, and never gets lost.

**Setting up.** The service declares its result type `R` on its lane. The client defines a reply lane of
[`ReplyPayload<R, Correlation>`](#replypayload), where `Correlation` is the type of its own data:

```ts
// Service: a lane definition that clients import
export const renderInvoice = defineLane<{ invoiceId: string }, { pdfUrl: string }>({ name: 'billing.render_invoice' });

defineHandler({
    lane: renderInvoice,
    handler: async ({ payload, setProgress }) => {
        const pdfUrl = await renderPdf(payload.invoiceId, { onProgress: percent => setProgress({ percent }) });
        return { pdfUrl };
    },
});

// Client
const invoiceRendered = defineLane<ReplyPayload<{ pdfUrl: string }, { orderId: number }>>({
    name: 'shop.invoice_rendered',
});

const { id } = await services.enqueue({
    connection: servicesPool,
    lane: renderInvoice,
    payload: { invoiceId },
    dedupeKey: `shop:${orderId}`,
    replyTo: { lane: invoiceRendered, correlation: { orderId } }, // required: the correlation type is not nullable
});

defineHandler({
    lane: invoiceRendered,
    handler: async ({ payload }) => {
        const { correlation } = payload; // shared fields: read them before the switch
        switch (payload.outcome) {
            case 'result': return attachInvoice(correlation.orderId, payload.result.pdfUrl);
            case 'error': return markFailed(correlation.orderId, payload.error.message);
            default: return markFailed(correlation.orderId, 'unknown outcome');
        }
    },
});
```

**When a job replies.** A job that holds a reply address adds one reply job each time it ends:

| The job                                                  | Reply                                                            |
| -------------------------------------------------------- | ---------------------------------------------------------------- |
| completes                                                | `result`; `error` with `InvalidResultError` for an invalid value |
| fails for good, for any cause                            | `error`; and a failure job, when the lane has a `failureLane`    |
| is cancelled by `jobs.cancel`                            | `error` with `JobCancelledError`                                 |
| is removed by `jobs.remove` while `pending` or `blocked` | `error` with `JobRemovedError`                                   |
| is removed when finished, or cleaned up                  | none                                                             |
| has forwarded its address                                | none: the next step replies                                      |

**Rules**

- **Any cause** of a final failure: no attempts left, `FatalJobError`, a stall past `maxStalls`, a missing payload.
- **Again after `retry` and `rerun`.** They keep the address, so the next end replies again: a client may get `error`,
  then `result`, for one `requestJob.id`.
- **Order.** Reply jobs retry, so they may run out of order. Keep the reply with the highest `replyNumber` per
  `requestJob.id`.
- **Same transaction** as the one that ends the job, or as the call of `jobs.cancel` or `jobs.remove`, which may be
  yours.
- **A refused reply.** If the database refuses the reply job, the job still ends, with a warning, a `reply_not_added`
  [event](#events) and an `error` event (operation `reply_job`); from `jobs.cancel` and `jobs.remove`, the events come
  only after the commit of a transaction that sqlane owns.
- **Same tables.** The reply job goes to the tables of the job's instance. Mount the reply lane's handler in a runner
  on the same database and `tablePrefix`. A client of another database runs a second sqlane instance over the
  service's tables; its business transaction is atomic with the enqueue only on that database.
- **The reply job's options.** `maxAttempts`, `maxStalls` and `retention` come from the reply lane's definition and
  the client instance's `defaults`, taken at the request's enqueue: the service's runner does not have the client's
  definition. For the same reason, a reply lane may not have global limits or a fair group. `maxPayloadBytes` does
  not apply to a reply job.
- **`correlation`** comes back as the same JSON value. On PostgreSQL, the keys of an object may come back in another
  order, as in a payload.

**Pipelines.** A step that hands its work to another lane calls [`forwardReply`](#forwardreply): the reply address
moves to the next job, in one transaction with its enqueue. The last step replies once, with the first job as
`requestJob`, and `replyNumber` goes on across the steps.

**Finding a client's jobs.** `jobs.list({ filter: { replyLane } })` lists the jobs that reply to a lane, in every
lane of a service's pipeline; the bulk methods take the same filter as `matching`. `JobRecord.replyTo` shows a job's
address.

**Progress.** A handler calls [`setProgress`](#setprogress); `JobRecord.progress` shows the latest written value while
the job runs.

```ts
// Every running step
const { jobs } = await services.jobs.list({ filter: { replyLane: invoiceRendered, status: 'running' } });
for (const job of jobs) {
    if (job.progress) showProgress(job.replyTo?.correlation, job.progress.value);
}

await services.jobs.cancel({ connection: servicesPool, matching: { replyLane: invoiceRendered } }); // every waiting job
```

## Types

### `EnqueueResult`

What [`enqueue`](#sqlaneenqueue) returns, and [`enqueueMany`](#sqlaneenqueuemany) for each job, and
[`schedules.runNow`](#sqlaneschedulesrunnow). Exported from `@sqlane/core`.

```ts
type EnqueueResult = { id: string; created: boolean };
```

| Field     | Type      | Description                                                                                                                |
| --------- | --------- | -------------------------------------------------------------------------------------------------------------------------- |
| `id`      | `string`  | The job id: `<lane>:<dedupeKey>`, a new ULID without a dedupe key, or `<lane>:schedule:<key>:run_now:<ULID>` for `runNow`. |
| `created` | `boolean` | `true` only when this call added the job.                                                                                  |

**A dedupe hit.** When a job with the id exists, in any status, nothing is added and `created` is `false`; the call's
settings, payload and `replyTo` are ignored, and the existing job keeps its own. The id is free again once the job is
removed or cleaned up (see [Retention](#retention)). In `enqueueMany`, the first job with a dedupe key adds the job;
later jobs with the same key get `created: false`. A `runNow` id has a new ULID, so its `created` is always `true`.

### `JobRecord` and `JobError`

A `JobRecord` is a job as [`sqlane.jobs.get`](#sqlanejobsget) and [`sqlane.jobs.list`](#sqlanejobslist) read it. A
`JobError` is an error that sqlane wrote to a job. Both are exported from `@sqlane/core`.

**`JobRecord<P>`.** Every field is always present, except `payload`.

| Field                     | Type                                            | Description                                                             |
| ------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------- |
| `id`                      | `string`                                        | The full job id.                                                        |
| `lane`                    | `string`                                        | The name of the job's lane.                                             |
| `status`                  | `JobStatus`                                     | See [Job lifecycle](#job-lifecycle).                                    |
| `attemptsMade`            | `number`                                        | Finished attempts: each run that completes, is retried or fails adds 1. |
| `maxAttempts`             | `number`                                        | The most attempts, fixed at enqueue.                                    |
| `stalls`                  | `number`                                        | How often the job's lease ended while it ran.                           |
| `maxStalls`               | `number`                                        | The most stalls survived, fixed at enqueue.                             |
| `runAt`                   | `Date`                                          | When the job may start; for a started job, when its last run was due.   |
| `enqueuedAt`              | `Date`                                          | The insert time, not the commit time.                                   |
| `startedAt`               | `Date \| null`                                  | The start of the last run; `null` if it never ran.                      |
| `finishedAt`              | `Date \| null`                                  | When it completed or failed for good, else `null`.                      |
| `expiresAt`               | `Date \| null`                                  | From when cleanup may delete the finished job, else `null`.             |
| `schedule`                | `JobSchedule \| null`                           | The schedule that added the job, else `null`.                           |
| `stuck`                   | `boolean`                                       | `true` when `running` past its timeout.                                 |
| `lastError`               | `JobError \| null`                              | The last error written to the job.                                      |
| `blockedOn`               | `BlockedOn \| null`                             | What a `blocked` job waits for, else `null`.                            |
| `globalConcurrencyLimits` | `readonly JobConcurrencyLimit[]`                | Its global concurrency limit keys: `{ limit, key, max }`.               |
| `globalRateLimits`        | `readonly JobRateLimit[]`                       | Its global rate limit keys: `{ limit, key, max, per, burst, cost }`.    |
| `replyTo`                 | object \| `null`                                | Its reply address, below; `null` if it never had one.                   |
| `progress`                | `{ value: JsonValue, updatedAt: Date } \| null` | The progress of its current run, while it runs; else `null`.            |
| `payload`                 | `P`                                             | The payload as JSON gives it back.                                      |

**Notes on `JobRecord`**

- **`status`.** `pending` excludes `blocked`; a cancelled job is `failed`. `JobStatus` gains members only in a major
  version.
- **`attemptsMade`.** A stall, a release by `runner.close` and a wait for rate limit quota add none. See
  [Attempts and retries](#attempts-and-retries).
- **`runAt`.** A `blocked` job, or one waiting after a global `RateLimitedError`, keeps its `runAt`.
- **`stuck`.** Its handler may still run; see [Timeout](#timeout).
- **`expiresAt`.** The job stays readable until cleanup deletes it; see [Retention](#retention).
- **`lastError`.** Written for a failed attempt, a stall, a global `RateLimitedError`, `jobs.cancel`, and a completion
  with an invalid result (a job with a reply address); kept if the job later completes.
- **`progress`.** The latest value that the runner wrote, and `updatedAt`, the database time of that write. See
  [`setProgress`](#setprogress).
- **`payload`.** Absent when `jobs.list` ran without `includePayload`, or after a manual change of the tables. A job keeps its payload in every status, until cleanup or `jobs.remove`
  deletes both.

**Limit keys: which `key` is which.**

Every limit key in an output has the same two fields: `limit`, the limit's name, and `key`, the value passed to
`limit.key()` as a string, or `null` for the limit itself. `order.key(42)` reads `{ limit: 'order', key: '42' }`,
`order` reads `{ limit: 'order', key: null }`, `stripe.key('acct_1')` reads `{ limit: 'stripe', key: 'acct_1' }`.
This holds for `globalConcurrencyLimits`, `globalRateLimits`, `blockedOn`, [`jobs.keyStats`](#sqlanejobskeystats),
`job.globalConcurrencyLimits` in a [handler](#the-handler-context) and the `rate_limited` event. A key value may
contain `:`; a limit name may not. Both arrays are sorted by the full limit key, `<limit>:<key>`. In
`globalRateLimits`, `per` is in ms and `cost` is the quota one start uses.

**`replyTo`.**

```ts
replyTo: {
    type: 'lane';
    lane: string;
    correlation: JsonValue;
    requestJob: { id: string; lane: string };
    forwardedToJobId: string | null;
    lastReplyJobId: string | null;
} | null;
```

| Field              | Description                                                                        |
| ------------------ | ---------------------------------------------------------------------------------- |
| `type`             | Always `'lane'`; may gain members in a minor version: give a `switch` a `default`. |
| `lane`             | The reply lane.                                                                    |
| `correlation`      | As given at enqueue; `null` when not given.                                        |
| `requestJob`       | The job that the client enqueued: this job, unless a forward reached it.           |
| `forwardedToJobId` | The next step that took the address over with [`forwardReply`](#forwardreply).     |
| `lastReplyJobId`   | The last reply job added; `null` before any.                                       |

A job that forwarded keeps its `replyTo`, with `forwardedToJobId` set; it no longer replies. `JsonValue` is any JSON
value as sqlane reads it back: a string, number, boolean, `null`, array or plain object of them.

**`BlockedOn`** (exported from `@sqlane/core`).

```ts
type BlockedOn =
    | { type: 'concurrency'; limit: string; key: string | null }
    | { type: 'rate'; limit: string; key: string | null };
```

`type` may gain members in a minor version: give a `switch` on it a `default` branch.

**`JobError`.**

| Field     | Type        | Description                                         |
| --------- | ----------- | --------------------------------------------------- |
| `name`    | `string`    | Such as `TypeError` or `JobTimeoutError`.           |
| `message` | `string`    | The error's `message`.                              |
| `stack`   | `string`    | Cut to 8192 UTF-16 code units; absent if none.      |
| `code`    | `string`    | Present only when the error's `code` is a string.   |
| `details` | `JsonValue` | The `details` of a `FatalJobError`; absent if none. |

**Notes on `JobError`**

- **`name`.** Whatever the handler threw, not always a sqlane class. A thrown non-`Error` gets `name` `Error` and
  the value as a string as `message`.
- **`StalledError`.** Written when a job stalls or exceeds `maxStalls`; no such class exists.
- **Text.** NUL characters and lone surrogates become U+FFFD.

**Example.** Why each job waits:

```ts
const { jobs } = await sqlane.jobs.list({ filter: { lane: sendEmail, status: ['blocked', 'pending'] } });

for (const job of jobs) {
    const stalled = job.lastError?.name === 'StalledError';
    const { blockedOn } = job;
    const waitsFor =
        blockedOn?.type === 'concurrency'
            ? `limit ${blockedOn.limit}${blockedOn.key === null ? '' : `, key ${blockedOn.key}`}`
        : blockedOn?.type === 'rate' ? `limit ${blockedOn.limit}`
        : 'its run time';
    console.log(job.id, waitsFor, stalled ? '(stalled before)' : '');
}
```

### `ReplyPayload`

The payload of a reply job. A reply lane is `defineLane<ReplyPayload<R, Correlation>>(…)`, with the `R` of the lane
it gets replies from and the type of your `correlation`.

```ts
type ReplyPayload<R = any, Correlation = null> = {
    requestJob: { id: string; lane: string };
    correlation: Correlation;
    replyNumber: number;
} & (
    | { outcome: 'result'; result: ReplyResult<R> }
    | { outcome: 'error'; error: JobError }
);
```

| Field         | Type                                  | Description                                                          |
| ------------- | ------------------------------------- | -------------------------------------------------------------------- |
| `requestJob`  | `{ id, lane }`                        | The job that the client enqueued, its id as `enqueue` returned it.   |
| `correlation` | `Correlation`                         | The `replyTo.correlation` of the enqueue, or `null`.                 |
| `replyNumber` | `number`                              | 1 for the address's first reply, then 1 more for each.               |
| `outcome`     | `'result' \| 'error'`                 | Whether the job produced a result.                                   |
| `result`      | `ReplyResult<R>`                      | With `'result'`: the handler's return value after a JSON round trip. |
| `error`       | [`JobError`](#jobrecord-and-joberror) | With `'error'`: why there is no result; never with a `stack`.        |

`ReplyResult<R>` is `R` without `undefined` and `void`: `null` for a handler that returns nothing, `any` for an
untyped `R`.

**Notes**

- **`outcome`** may gain members in a minor version: read the shared fields before a `switch` on it, and give the
  `switch` a `default` branch.
- **Through a pipeline,** `requestJob` and `correlation` stay those of the first job, and `replyNumber` goes on.
- **The reply job's own id** is `job.id` in its handler; `requestJob.id` is the id of the request.
- See [Replies and progress](#replies-and-progress) for when a job replies and an example.

### `FailedJobPayload`

The payload of a failure job: when a job fails for good and its lane has a `failureLane`, sqlane adds a job with this
payload to that lane.

```ts
type FailedJobPayload = {
    job: { id: string; lane: string; payload: any; attempt: number; maxAttempts: number };
    error: JobError;
};
```

| Field             | Type                                  | Description                                         |
| ----------------- | ------------------------------------- | --------------------------------------------------- |
| `job.id`          | `string`                              | The failed job's full id.                           |
| `job.lane`        | `string`                              | Its lane name.                                      |
| `job.payload`     | `any`                                 | Its payload, or `null` when the database held none. |
| `job.attempt`     | `number`                              | The attempt that failed, from 1.                    |
| `job.maxAttempts` | `number`                              | Its `maxAttempts`.                                  |
| `error`           | [`JobError`](#jobrecord-and-joberror) | The error that failed it for good.                  |

**Notes**

- **When.** See [Attempts and retries](#attempts-and-retries). [`jobs.cancel`](#sqlanejobscancel) adds no failure
  job. A failure lane with its own `failureLane` makes [`defineLane`](#definelane) throw `ConfigError`.
- **Same transaction** as the one that marks the job `failed`. If the database refuses the failure job, the job still
  fails, with `failure_job_not_added` and `error` [events](#events) and a warning.
- **Which failure lane.** The one in the lane definition mounted in the failing runner.
- **An ordinary job.** It takes its options from the failure lane's definition; `maxPayloadBytes` does not apply.
- **`job.attempt` after stalls.** A job past `maxStalls` fails without running again: `job.attempt` is then one more
  than `JobRecord.attemptsMade`.

**Example.** A failure lane for `build_report`:

```ts
import { defineHandler, defineLane, type FailedJobPayload } from '@sqlane/core';

export const buildReportFailed = defineLane<FailedJobPayload>({ name: 'build_report_failed' });
export const buildReport = defineLane<{ reportId: string }>({ name: 'build_report', failureLane: buildReportFailed });

export const reportFailure = defineHandler({
    lane: buildReportFailed,
    handler: async ({ payload: { job, error } }) => {
        const { reportId } = job.payload as { reportId: string };
        console.error(`report ${reportId} (job ${job.id}) failed at attempt ${job.attempt}: ${error.message}`);
    },
});
```

### `Hint`

A `Hint` lets sqlane wake the other processes as soon as a lane has work, not at their next poll (`pollInterval`,
default `'5s'`). Write it over a pub/sub service such as Redis, and pass it as the optional `createSqlane({ hint })`.

```ts
type Hint = {
    publish: (channel: string, message: string) => Promise<void>;
    subscribe: (channel: string, onMessage: (message: string) => void) => Promise<() => Promise<void>>;
};
```

| Field       | Description                                                                      |
| ----------- | -------------------------------------------------------------------------------- |
| `publish`   | Sends `message` to every subscriber of `channel`.                                |
| `subscribe` | Calls `onMessage` per message on `channel`; resolves to an unsubscribe function. |

`createSqlane` throws `ConfigError` when `hint` is not an object or either field is not a function.

**Channel and message.** The channel is `tablePrefix` + `ready` (`'sqlane_ready'` by default). A message is an
opaque string, such as a lane name, `'*'` or `'s:<lane>'` (a schedule write); pass it to `onMessage` unchanged.

**When sqlane publishes.** Whenever a lane may have a job to run now, such as after an enqueue, a `jobs.retry` or a
`jobs.rerun`. After an enqueue, it publishes on commit if your adapter reports commits, else at once; receivers then
keep looking until the job is visible.

**Failures.** A failure in your `Hint` never rejects a sqlane call; `enqueue` does not wait for `publish`. sqlane logs
it and emits an [`error` event](#events) with this `operation`:

| `operation`        | When                                               |
| ------------------ | -------------------------------------------------- |
| `hint_publish`     | `publish` rejected.                                |
| `hint_listen`      | `subscribe` rejected; the runner starts and polls. |
| `hint_unsubscribe` | The unsubscribe function rejected.                 |
| `hint_message`     | Code that ran in `onMessage` threw.                |

A lost message only delays a job until the next poll.

**Processes.** A runner subscribes in [`runner.start()`](#runnerstart); every process publishes.

**Closing.** [`runner.close()`](#runnerclose) unsubscribes; enqueues after it still publish.
[`sqlane.close()`](#sqlaneclose) stops publishing and drops unsent messages. Close your connections after it.

**PostgreSQL.** The adapter option `notify: true` does the same without a pub/sub service (see [Adapters](#adapters)).
`createSqlane` throws `ConfigError` when you pass both.

**Example.** Redis, through ioredis:

```ts
import { Redis } from 'ioredis';
import { createSqlane, type Hint } from '@sqlane/core';

const publisher = new Redis(process.env.REDIS_URL!);
const subscriber = new Redis(process.env.REDIS_URL!); // a subscribed connection cannot publish

const hint: Hint = {
    publish: async (channel, message) => {
        await publisher.publish(channel, message);
    },
    subscribe: async (channel, onMessage) => {
        const listener = (from: string, message: string) => from === channel && onMessage(message);
        subscriber.on('message', listener);
        await subscriber.subscribe(channel);
        return async () => {
            subscriber.off('message', listener);
            await subscriber.unsubscribe(channel);
        };
    },
};

const sqlane = createSqlane({ adapter, hint });

// On shutdown: sqlane first, then your connections
await sqlane.close();
await Promise.all([publisher.quit(), subscriber.quit()]);
```

## Errors

Every error sqlane creates is a `SqlaneError` with a stable `code`. All classes are exported from `@sqlane/core`.

| Class                          | `code`                      | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------ | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ConfigError`                  | `CONFIG`                    | A configuration to fix in code: an option of [`createSqlane`](#createsqlane), [`createRunner`](#createrunner), a definition, [`runner.mount`](#runnermount) or an adapter is invalid, or `createSqlane` or `unmount()` gets an argument that it does not take; a positional setup call (`createRunner(sqlane)`, `defineHandler(lane, fn)`, `defineSchedule(lane, options)`), whose message names the object form; the database server fails its check (dialect, version, `sql_mode`); a second runner for one sqlane; tables under the prefix that sqlane did not create, in [`schema.drop`](#sqlaneschemadrop). Also the `error` of an `error` event when a [backoff function](#a-backoff-function) returns an invalid value, or a code-defined schedule that a database-defined one shadows. |
| `InvalidParamsError`           | `INVALID_PARAMS`            | An argument of a call that is not a setup call is invalid: `enqueue`, `enqueueMany`, `forwardReply`, a method of `sqlane.jobs`, `.lanes`, `.schedules` or `.schema`, a runner's `start`, `drain`, `pauseLocally`, `resumeLocally`, `getLaneStatus` or `getScheduleStatus`, [`nextScheduledTimes`](#nextscheduledtimes) or [`backoffDelay`](#backoffdelay). This includes a `connection`, such as one that is not an EntityManager for [`mikroOrmAdapter`](adapters.md#mikroorm), an unknown key of the params, also one set to `undefined`, and an argument after the params object (or any argument of a call that takes none, such as `lanes.stats()`). `close` never throws for its params: it logs a warning.                                                                              |
| `PayloadTooLargeError`         | `PAYLOAD_TOO_LARGE`         | An enqueued payload's JSON exceeds `maxPayloadBytes`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `InvalidConcurrencyLimitError` | `INVALID_CONCURRENCY_LIMIT` | A global concurrency limit or limit key is invalid, or a job has more than 10 concurrency limit keys.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `InvalidRateLimitError`        | `INVALID_RATE_LIMIT`        | A global rate limit is invalid, a job has more than 10 limit keys in all, or `new RateLimitedError()` gets invalid options or a message that is not a string.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `InvalidStateError`            | `INVALID_STATE`             | A call that the lifecycle state of the sqlane instance or the runner does not allow, such as `start()` during [`runner.drain`](#runnerdrain); the closed state is its subclass `ClosedError`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `ClosedError`                  | `CLOSED`                    | `start`, `drain` or `mount` after [`runner.close`](#runnerclose), or `createRunner` or a schema change after [`sqlane.close`](#sqlaneclose). An `InvalidStateError`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `SchemaNotReadyError`          | `SCHEMA_NOT_READY`          | sqlane's own tables or recorded migrations are not what the call needs; `reason` tells which (see the notes).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `DrainTimeoutError`            | `DRAIN_TIMEOUT`             | [`runner.drain`](#runnerdrain) passes its `timeout`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `MigrationLockTimeoutError`    | `MIGRATION_LOCK_TIMEOUT`    | [`schema.migrate`](#sqlaneschemamigrate), [`rollback`](#sqlaneschemarollback) or [`drop`](#sqlaneschemadrop) waits past `lockTimeout` for its lock.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `IgnoredJobsError`             | `IGNORED_JOBS`              | A [bulk `sqlane.jobs` method](#sqlanejobsretry-rerun-cancel-and-remove) with `ifIgnored: 'throw'` would ignore some ids; nothing changes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `JobTimeoutError`              | `JOB_TIMEOUT`               | An attempt passes the lane's `timeout`: aborts the [`signal`](#the-handler-context) and fails the attempt.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `ShutdownError`                | `SHUTDOWN`                  | [`runner.close`](#runnerclose) reaches its deadline with the handler running: aborts its `signal`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `LeaseLostError`               | `LEASE_LOST`                | The runner cannot renew the lease in time: aborts the handler's `signal`; [`forwardReply()`](#forwardreply) rejects with it when the run no longer owns its job.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `MissingPayloadError`          | `MISSING_PAYLOAD`           | The job's payload is missing: the job fails for good.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `JobCancelledError`            | `JOB_CANCELLED`             | The `lastError` of a job that [`jobs.cancel`](#sqlanejobscancel) cancelled.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `JobRemovedError`              | `JOB_REMOVED`               | The reply error of a waiting job that [`jobs.remove`](#sqlanejobsremove) deleted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `InvalidResultError`           | `INVALID_RESULT`            | A handler's return value is not JSON, or larger than `maxPayloadBytes`, or a `ForwardedReply` that this run did not make, for a job with a reply address: the job completes, and replies this error.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `FatalJobError`                | `FATAL_JOB`                 | Thrown by your handler to fail the job at once; see [How a handler ends](#how-a-handler-ends).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `RetryJobError`                | `RETRY_JOB`                 | Thrown by your handler to retry after its own `delay` instead of the backoff.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `InvalidScheduleError`         | `INVALID_SCHEDULE`          | A schedule item of a [`sqlane.schedules` write](#sqlaneschedulescreate-and-createmany) is invalid, or a timing of [`nextScheduledTimes`](#nextscheduledtimes).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `ScheduleAlreadyExistsError`   | `SCHEDULE_ALREADY_EXISTS`   | [`schedules.create`](#sqlaneschedulescreate-and-createmany) with `ifExists: 'throw'` found keys. Nothing written.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `ScheduleNotFoundError`        | `SCHEDULE_NOT_FOUND`        | [`schedules.update`](#sqlaneschedulesupdate-and-updatemany), `pause`, `resume` or `remove` with `ifNotFound: 'throw'`, or `runNow`, found no schedule with a key. Nothing written.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `ScheduleDefinedInCodeError`   | `SCHEDULE_DEFINED_IN_CODE`  | `schedules.upsert` or `update` of a key of a code-defined schedule, or `remove` of one without `allowCodeDefined`. Nothing written.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `RateLimitedError`             | `RATE_LIMITED`              | Thrown by your handler when the other side limits the rate: the job waits for its rate limit, using no attempt. `new RateLimitedError(message, { retryAfter, limit?, cause? })`, or without the `message`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

Each method lists the errors it throws. Other database and driver errors pass through unchanged.

An unknown key has one message form: `<call>: unknown <what>: <keys>`, such as `drain(): unknown params: deadline`,
`pgAdapter: unknown options: prepared` or `schedules.create: unknown fields of a schedule: bogus`. In a field of
`invalidFields`, the form is `has unknown fields: <keys>`. [`close`](#runnerclose) logs a warning instead:
`sqlane: close(): unknown params: <keys>`.

**`SqlaneError`.** The base class of all the classes above; it extends `Error`.

| Field   | Type              | Description                                                                              |
| ------- | ----------------- | ---------------------------------------------------------------------------------------- |
| `code`  | `SqlaneErrorCode` | Such as `'CONFIG'`. Each class has its literal code, such as `ConfigError`'s `'CONFIG'`. |
| `name`  | `string`          | Such as `'ConfigError'`.                                                                 |
| `cause` | `unknown`         | The cause passed to the constructor, if any.                                             |

`SqlaneErrorCode`, exported from `@sqlane/core`, is the union of the codes in the table above. It may grow in a minor
release: keep a `default` branch when you switch on it. The constructor of `SqlaneError` takes a `SqlaneErrorCode` too.

Extra fields: `SchemaNotReadyError.reason` (`SchemaNotReadyReason`: `'missing_migrations'` or `'unknown_migrations'`; it
may grow in a minor release), `InvalidScheduleError.invalidFields` (`{ itemIndex, key, field, message }[]`),
`ScheduleAlreadyExistsError.schedules` (`{ lane, key, definedIn }[]`), `ScheduleNotFoundError.schedules` and
`ScheduleDefinedInCodeError.schedules` (`{ lane, key }[]`), `IgnoredJobsError.ignoredJobs` (the jobs the call would
have ignored, as its result lists them), `RetryJobError.delay` (the wait before the next attempt), `RateLimitedError.limit` and `retryAfter` (the rate limit
the handler named, if any, and the wait it asked for), and `FatalJobError.details` (the structured data, as given).
The options of the constructors are exported as `<Class>Options`: `SchemaNotReadyErrorOptions`,
`RateLimitedErrorOptions`, `IgnoredJobsErrorOptions`, `FatalJobErrorOptions`, `RetryJobErrorOptions`,
`InvalidScheduleErrorOptions`, `ScheduleAlreadyExistsErrorOptions`, `ScheduleNotFoundErrorOptions` and
`ScheduleDefinedInCodeErrorOptions`.

**Notes**

- **`InvalidStateError` cases.** The fix is the order of the calls: `start()`, `mount()` or `unmount()` during
  [`runner.drain`](#runnerdrain); `drain()` after `start()` or during another drain;
  [`schema.rollback`](#sqlaneschemarollback) or [`drop`](#sqlaneschemadrop) while this instance's runner is started,
  starting or draining.
- **`SchemaNotReadyError` reasons.** `'missing_migrations'`: a table, column, index or required migration is missing;
  run [`schema.migrate`](#sqlaneschemamigrate). [`runner.start`](#runnerstart), [`drain`](#runnerdrain) and every
  call that reads or writes sqlane's tables throw it, with the driver's error as `cause`. `'unknown_migrations'`: a
  newer version migrated the database, and [`schema.rollback`](#sqlaneschemarollback) or
  [`drop`](#sqlaneschemadrop) cannot proceed without that version.
- **Behind or ahead.** A table or column that a newer major dropped is `'missing_migrations'` too: the driver's error
  cannot tell "behind" from "ahead";
  [`getMigrationStatus().unknownApplied`](#a-database-that-a-newer-version-migrated) can.
- **Checking an error.** Use `instanceof` with the exported class, or compare `code`; both work for every class. A
  `ClosedError` is also an `InvalidStateError`.
- **Errors of a job.** `JobTimeoutError`, `ShutdownError` and `LeaseLostError` reach your handler as `signal.reason`.
  A job's `lastError` is a plain [`JobError`](#jobrecord-and-joberror): check its `name`.
- **`JobCancelledError` in a handler.** Throwing it is an ordinary failure: the job is retried or fails as usual. The
  same holds for `JobRemovedError` and `InvalidResultError`.
- **In a reply.** A reply's `error` is a `JobError`: its `name` tells `JobCancelledError`, `JobRemovedError` and
  `InvalidResultError` apart from a handler's error.

**Example.** Map errors to HTTP statuses:

```ts
try {
    await sqlane.enqueue({ connection: pool, lane: buildExport, payload: req.body });
} catch (error) {
    if (!(error instanceof SqlaneError)) throw error;
    switch (error.code) {
        case 'PAYLOAD_TOO_LARGE': return res.status(413).end();
        case 'INVALID_PARAMS': return res.status(400).end();
        case 'SCHEMA_NOT_READY': return res.status(503).end();
        default: throw error;
    }
}
```

## Events

sqlane reports what happens to jobs and schedules through the `onEvent` option of [`createSqlane`](#createsqlane).

```ts
onEvent?: (event: SqlaneEvent) => void
```

`onEvent` gets the events of the instance (`cancelled`, `error`, also without a runner) and of its runners. Switch on
`type`. `SqlaneEvent` is exported from `@sqlane/core`, and so is `JobEvent`: the events of a job, with the common fields
below.

**Common fields.** Every event but `error`, `schedule_fired` and `schedule_job_not_added` has these fields; those
have only their own.

| Field       | Type                  | Description                                                    |
| ----------- | --------------------- | -------------------------------------------------------------- |
| `jobId`     | `string`              | The job id.                                                    |
| `lane`      | `string`              | The job's lane.                                                |
| `attempt`   | `number`              | From 1; after a stall, that of the stalled run.                |
| `fairGroup` | `string \| null`      | The [fair group](#fair-groups), or `null`; not on `cancelled`. |
| `schedule`  | `JobSchedule \| null` | The schedule that added the job, as `job.schedule`, or `null`. |

**Event types**

| `type`                   | Other fields                                                       | When                                                                  |
| ------------------------ | ------------------------------------------------------------------ | --------------------------------------------------------------------- |
| `claimed`                | `runAt`, `enqueuedAt`, `startedAt` (`Date`)                        | The handler starts.                                                   |
| `completed`              | `durationMs`                                                       | The handler returned.                                                 |
| `retried`                | `durationMs`, `delayMs`, `error`                                   | The attempt failed; the job runs again after `delayMs`.               |
| `failed`                 | `durationMs`, `error`, `failedJobsInARow`                          | The job failed for good.                                              |
| `rate_limited`           | `durationMs`, `limit`, `key`, `scope`, `retryAt`, `error`          | The handler threw a `RateLimitedError`; the job waits.                |
| `timed_out`              | `durationMs`                                                       | The attempt passed `timeout`; `signal` aborted.                       |
| `stalled`                | none                                                               | The lease ran out; the job is pending again.                          |
| `released`               | none                                                               | [`runner.close`](#runnerclose) in `'release'` mode gave the job back. |
| `lease_lost`             | none                                                               | The lease was not renewed; `signal` aborted.                          |
| `failure_job_not_added`  | `failureLane`, `error`                                             | The database refused the job's failure job.                           |
| `reply_not_added`        | `replyLane`, `error`                                               | The database refused the job's [reply job](#replies-and-progress).    |
| `cancelled`              | none                                                               | [`jobs.cancel`](#sqlanejobscancel) committed its own transaction.     |
| `schedule_fired`         | `lane`, `scheduleKey`, `scheduledAt`, `late`, `jobId`              | This process handled a due scheduled time.                            |
| `schedule_job_not_added` | `lane`, `scheduleKey`, `scheduledAt`, `failedTriesInARow`, `error` | sqlane refused the job of a scheduled time; this process tries again. |
| `error`                  | `operation`, `error`                                               | An internal operation failed.                                         |

**Fields**

- `durationMs` and `delayMs` (`number`, ms): the handler's run time; the wait before the next attempt.
- `error` (`unknown`): the error thrown, as is. For the `operation` `backoff`: what the function threw, or a
  `ConfigError` that names the lane, the job and the value.
- `rate_limited`: `limit` (`string`); `key` (`string | null`), the limit key value, `null` without a key or for a local
  limit; `scope`, `'global'` or `'local'`; `retryAt` (`Date`), the earliest next run.
- `failureLane` and `replyLane` (`string`), `scheduleKey` (`string`), `scheduledAt` (`Date`, the scheduled time).
- `late` (`boolean`): the job was added more than 1 minute after its due time. `jobId` of `schedule_fired`
  (`string | null`): `null` when `overlap: 'prevent'` dropped the time.
- `failedJobsInARow` of `failed` (`number | null`): the job of a scheduled time: its schedule's
  [`failedJobsInARow`](#schedulerecord) with this failure; `null` for other jobs (a run-now job included).
- `schedule_job_not_added`: `failedTriesInARow` (`number`), the refused tries of all runners in a row, this one
  included; `error` (`JobError`), why sqlane refused the job. 5 s, then backing off to 60 s, between the tries of a
  runner; the schedule shows [`firingProblem`](#schedulerecord) `job_not_added`.
- `operation` (`ErrorOperation`, exported from `@sqlane/core`): what failed, one of the values below. A minor version
  may add values: give a `switch` on it a `default` branch.

| `operation`                    | When                                                                                                                                                                                                                                                            |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `after_commit`                 | The work after the commit of a write failed: the wake, the hint or the unblock after an enqueue, a bulk jobs call, a schedules write, or a global pause or resume.                                                                                              |
| `backoff`                      | A [backoff function](#a-backoff-function) threw or returned a value that is not a duration; the job retries after the default backoff.                                                                                                                          |
| `delete_expired_jobs`          | The deletion of [expired jobs](#retention) failed; it runs again at its next interval.                                                                                                                                                                          |
| `dispatch`                     | A claim turn of the runner failed; the next turn tries again.                                                                                                                                                                                                   |
| `drain`                        | A claim round of [`drain()`](#runnerdrain) lost a race (a deadlock); the next round does the work again.                                                                                                                                                        |
| `error_details`                | A `FatalJobError`'s `details` is not JSON or larger than 16 KiB; dropped.                                                                                                                                                                                       |
| `failure_job`                  | The database refused the failure job of a failed job; a `failure_job_not_added` event comes too.                                                                                                                                                                |
| `fold_schedule_ends`           | Recording the ends of the jobs of schedules failed; it is tried again soon.                                                                                                                                                                                     |
| `hint_listen`                  | `Hint.subscribe` rejected at `start()`; the runner starts and polls.                                                                                                                                                                                            |
| `hint_message`                 | Code that ran on a message of the [`hint`](#hint) threw.                                                                                                                                                                                                        |
| `hint_publish`                 | `Hint.publish` rejected.                                                                                                                                                                                                                                        |
| `hint_unsubscribe`             | The unsubscribe function of the hint rejected.                                                                                                                                                                                                                  |
| `mark_timed_out`               | Writing the timeout of an attempt failed.                                                                                                                                                                                                                       |
| `progress_value`               | `setProgress()` got a value that is not JSON or too large; dropped.                                                                                                                                                                                             |
| `progress_write`               | A runner failed to write progress; it tries again at the next interval.                                                                                                                                                                                         |
| `read_payloads`                | Reading the payloads of claimed jobs failed; the jobs are released.                                                                                                                                                                                             |
| `recover_stale_jobs`           | The recovery of [stalled](#stalls) jobs failed; it runs again at its next interval.                                                                                                                                                                             |
| `release`                      | Releasing claimed jobs failed: after `read_payloads`, or at [`runner.close`](#runnerclose).                                                                                                                                                                     |
| `renew_leases`                 | Renewing the leases of running jobs failed or took too long.                                                                                                                                                                                                    |
| `reply_job`                    | The database refused a reply job; a `reply_not_added` event comes too.                                                                                                                                                                                          |
| `resume`                       | The unblock or the wake after [`lanes.resumeGlobally`](#sqlanelanespauseglobally-and-resumeglobally) failed.                                                                                                                                                    |
| `run_job`                      | An unexpected error while running a job, outside the handler's own result.                                                                                                                                                                                      |
| `schedule_defined_in_database` | A mounted schedule's lane and key belong to a database-defined schedule: the runner does not fire it.                                                                                                                                                           |
| `schedule_fire`                | A runner failed to register or fire its schedules (a database error); it retries with a backoff. A job that sqlane refuses is a `schedule_job_not_added` event instead.                                                                                         |
| `server_check`                 | The [server check](adapters.md#the-dialect-and-the-server-check) of `start()` could not run (the database is down) and runs again before the first claim; or it failed then, with a `ConfigError` or a `SchemaNotReadyError` (once; the runner claims nothing). |
| `start_job`                    | Internal invariant: one claim returned a job twice; it runs once.                                                                                                                                                                                               |
| `unblock`                      | Unblocking the jobs that waited on a key of a global limit failed.                                                                                                                                                                                              |
| `write_result`                 | A runner failed to write a run's end (it retries for 10 minutes), or a `forwardReply` did not settle in time.                                                                                                                                                   |

**Notes**

- **Keep `onEvent` fast.** sqlane calls it synchronously; if it throws, sqlane logs the error and goes on.
- **Stalls.** A job past its `maxStalls` emits `claimed`, then `failed` with `durationMs` `0` and an `error` named
  `'StalledError'`. See [Stalls](#stalls).
- **`rate_limited`** uses no attempt. **`cancelled`**: `attempt` is the attempt the job would have run next.
- **`reply_not_added`** from `jobs.cancel` and `jobs.remove` follows the `cancelled` rule: only after the commit of a
  transaction that sqlane owns, with `attempt` as on `cancelled` and the job's `fairGroup`.
- **`schedule_fired`.** Once per scheduled time, across all processes; none for a paused schedule, nor for a time
  that passed with no runner and that `catchUp` does not add.
- **`error`.** Also logged; never rejects your calls.
- **New types.** A minor version may add event types: give your `switch` a `default` branch.

**Example.** Log slow jobs and lost leases:

```ts
const sqlane = createSqlane({
    adapter,
    onEvent: (event: SqlaneEvent) => {
        if (event.type === 'completed' && event.durationMs > 10_000) console.warn(`slow job ${event.jobId}`);
        if (event.type === 'lease_lost') console.error(`lost the lease of job ${event.jobId}`);
    },
});
```

## Adapters

An adapter connects sqlane to your database library. Create one over the queue's own pool and pass it as
`createSqlane({ adapter })`. [`adapters.md`](adapters.md) has the details and an example for each library.

| Library     | Import                             | Factory                                | Takes                                              |
| ----------- | ---------------------------------- | -------------------------------------- | -------------------------------------------------- |
| mysql2      | `@sqlane/core/adapter-mysql2`      | `mysql2Adapter(pool, options)`         | A `mysql2/promise` `Pool` (MySQL, MariaDB).        |
| pg          | `@sqlane/core/adapter-pg`          | `pgAdapter(pool, options)`             | A `pg` `Pool`.                                     |
| postgres.js | `@sqlane/core/adapter-postgres-js` | `postgresJsAdapter(sql, options)`      | The `sql` from `postgres(…)`.                      |
| Knex        | `@sqlane/core/adapter-knex`        | `knexAdapter(knex, options)`           | Knex with the `mysql2`, `mariadb` or `pg` client.  |
| Kysely      | `@sqlane/core/adapter-kysely`      | `kyselyAdapter(db, options)`           | A `Kysely` instance.                               |
| Drizzle     | `@sqlane/core/adapter-drizzle`     | `drizzleAdapter(db, options)`          | Drizzle over mysql2, node-postgres or postgres.js. |
| Prisma      | `@sqlane/core/adapter-prisma`      | `prismaAdapter(prisma, options)`       | A Prisma client.                                   |
| Sequelize   | `@sqlane/core/adapter-sequelize`   | `sequelizeAdapter(sequelize, options)` | A Sequelize instance.                              |
| TypeORM     | `@sqlane/core/adapter-typeorm`     | `typeOrmAdapter(dataSource, options)`  | An initialized `DataSource`.                       |
| MikroORM    | `@sqlane/core/adapter-mikro-orm`   | `mikroOrmAdapter(em, options)`         | The `EntityManager` of a MikroORM instance.        |

Knex, Kysely, Drizzle and the ORMs support all three databases. sqlane runs on MySQL 8.4+, MariaDB 10.11+ and
PostgreSQL 15+; [`adapters.md`](adapters.md) lists the supported library versions.

**Options.** Every factory takes these, the type `AdapterSettings` (exported from `@sqlane/core`); each
`<Lib>AdapterOptions` adds the adapter's own:

| Option                            | Type                                 | Default  | Description                                                          |
| --------------------------------- | ------------------------------------ | -------- | -------------------------------------------------------------------- |
| `dialect`                         | `'mysql' \| 'mariadb' \| 'postgres'` | required | The database that the library talks to; see below.                   |
| `allowUnsupportedDbVersion`       | `boolean`                            | `false`  | Runs below the supported version, with a warning.                    |
| `allowUnsupportedDbConfiguration` | `boolean`                            | `false`  | MySQL, MariaDB: runs with an unsupported `sql_mode`, with a warning. |

pg and postgres.js take only `'postgres'`; mysql2 takes `'mysql'` or `'mariadb'`. Some adapters take more options:

| Option    | Type      | Default                     | Adapters                                           | Description                                            |
| --------- | --------- | --------------------------- | -------------------------------------------------- | ------------------------------------------------------ |
| `notify`  | `boolean` | `false`                     | pg, postgres.js, Drizzle on PostgreSQL             | Wakes the other processes by LISTEN/NOTIFY, on commit. |
| `prepare` | `boolean` | `true` for pg, else `false` | pg, and Knex, Sequelize and MikroORM on PostgreSQL | Uses named prepared statements.                        |

**Errors.** The factory throws `ConfigError` for an invalid option, an option that it does not take (also one set to
`undefined`), or a `dialect` that the library (not Kysely or Prisma) reports wrong. The first
[`runner.start`](#runnerstart), [`schema.migrate`](#sqlaneschemamigrate), [`rollback`](#sqlaneschemarollback) or
[`drop`](#sqlaneschemadrop) checks the server and throws `ConfigError` for another database than `dialect`, or a
version below the supported one (unless `allowUnsupportedDbVersion`). On MySQL and MariaDB, it also throws for
`NO_BACKSLASH_ESCAPES` in `sql_mode` and, unless `allowUnsupportedDbConfiguration`, for `ALLOW_INVALID_DATES` or a
missing required flag:

| Database | Required flags                                                                                                |
| -------- | ------------------------------------------------------------------------------------------------------------- |
| MySQL    | `STRICT_TRANS_TABLES` or `STRICT_ALL_TABLES`, `NO_ZERO_DATE`, `NO_ZERO_IN_DATE`, `ERROR_FOR_DIVISION_BY_ZERO` |
| MariaDB  | `STRICT_TRANS_TABLES` or `STRICT_ALL_TABLES`, `ERROR_FOR_DIVISION_BY_ZERO`                                    |

The default `sql_mode` has them all.

**Notes**

- **The queue's own pool.** Give the adapter 2 or 3 connections, apart from your app's pool; see
  [Two pools](adapters.md#two-pools).
- **What `enqueue` takes.** See [`sqlane.enqueue`](#sqlaneenqueue) and
  [`adapters.md`](adapters.md#what-enqueue-accepts).
- **`notify`.** Not together with a [`hint`](#hint): `createSqlane` throws `ConfigError`.
- **`prepare`.** Set it to `false` behind a transaction-mode pooler without prepared statements, such as PgBouncer
  before 1.21.
- **postgres.js.** The factory throws `ConfigError` when the queue's `sql` transforms results.

**Example**

```ts
import { Pool } from 'pg';
import { createSqlane } from '@sqlane/core';
import { pgAdapter } from '@sqlane/core/adapter-pg';

const queuePool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3 }); // the queue's own pool
const sqlane = createSqlane({ adapter: pgAdapter(queuePool, { dialect: 'postgres', notify: true }) });
```
