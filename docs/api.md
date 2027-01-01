# API reference

`@sqlane/core` is a job queue that lives in your own MySQL, MariaDB or PostgreSQL database, with no broker to run.
You enqueue a job in the same transaction as your business change, so the job exists only if that change commits.
This page lists every function, option, type, error and event. The Learn pages, from
[How sqlane works](learn/how_sqlane_works.md) on, explain how jobs, limits and schedules behave;
[the design document](design.md) explains how sqlane works inside.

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

**Conventions.** The examples use names that they do not define: `db` is your app's Drizzle database, `tx` a
transaction of it, `sqlane` your sqlane instance and `queuePool` its own pool.
[The examples' vocabulary](check/global.d.ts) declares each of them.

## Glossary

sqlane's own words, such as lane, limit key and slot, are in the [glossary](learn/glossary.md). Other terms are
explained where they first appear.

## Durations

A `Duration` is a length of time, such as `timeout`: a number of milliseconds or a string.

<!-- check: signature -->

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

<!-- check: signature -->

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
unknown, such as `localConcurrencyLimits`; or when `failureLane` is not a
lane definition, is the lane itself, or has a `failureLane` of its own. More than one argument throws `ConfigError`
too: `defineLane(): takes one object: defineLane({ name, … })`.

**Notes**

- **When sqlane reads an option.** `maxAttempts`, `maxStalls`, `retention`, the global limits and `fairGroup` are
  copied into the job at enqueue, from the producer's definition. `backoff`, `timeout` and `failureLane` are read when
  the job runs or fails, from the runner's definition. See [Where job options come from](#where-job-options-come-from).
- **`retention`.** `0` deletes the job at the next cleanup. An omitted field keeps its default.
- **`timeout`** aborts the `signal` with `JobTimeoutError`; see [Timeout](learn/job_lifecycle.md#timeout). A lane with
  `globalConcurrencyLimits` needs one, here or in `createSqlane({ defaults })`, or `runner.mount()` throws
  `ConfigError`.
- **Limit and group functions** are synchronous and run at enqueue; an enqueue option of the same name replaces their
  result. An invalid fair group name rejects the enqueue with `InvalidParamsError`. See
  [Concurrency and rate limits](learn/limits_and_fair_share.md) and
  [Fair groups](learn/limits_and_fair_share.md#fair-groups).
- **Per customer.** A fair group takes turns between customers; a keyed global limit caps each one. To choose, see
  [Fair groups or keyed limits?](learn/limits_and_fair_share.md#fair-groups-or-keyed-limits).
- **`fairGroup` with global limits.** Customers take turns, and the limits hold in all processes. It needs the
  migration `0015_limit_turns`. See
  [Fair groups with global limits](learn/limits_and_fair_share.md#fair-groups-with-global-limits).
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

<!-- check: signature -->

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
        // The lane's backoff
        if (!response.ok) throw new Error(`The feed answered ${response.status}`);
    },
});
```

#### Typed payloads and results

`P` types the payload in `enqueue`, `enqueueMany`, `defineSchedule`, the lane's functions and the handler. `R` types
what the handler returns: the result that a [reply](learn/replies_and_progress.md) carries.

```ts
const buildReport = defineLane<{ reportId: string }>({ name: 'build_report' });
const renderInvoice = defineLane<{ invoiceId: string }, { pdfUrl: string }>({
    name: 'billing.render_invoice',
});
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

<!-- check: signature -->

```ts
defineHandler<J extends LaneDefinition>(options: HandlerOptions<J>): LaneHandler<HandlerPayload<J>>

type HandlerOptions<J extends LaneDefinition = LaneDefinition> =
    { lane: J, handler: Handler<HandlerPayload<J>, HandlerResult<J>> } & HandlerSettings;
type Handler<P = any, R = any> =
    (context: HandlerContext<P, R>) => HandlerReturn<R> | Promise<HandlerReturn<R>>;
```

| Option                   | Type                                                                | Default  | Description                                                                                                                                     |
| ------------------------ | ------------------------------------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `lane`                   | a lane definition                                                   | required | The lane whose jobs this handler runs, as [`defineLane`](#definelane) returns it.                                                               |
| `handler`                | `Handler`                                                           | required | Runs one attempt of a job; it receives [the handler context](#the-handler-context).                                                             |
| `fairShareWeight`        | integer, 1–1000                                                     | `1`      | The lane's share of the runner's capacity; see [`localMaxConcurrency`](learn/limits_and_fair_share.md#how-a-runner-shares-localmaxconcurrency). |
| `localConcurrencyLimits` | array of [`defineConcurrencyLimit`](#defineconcurrencylimit) values | none     | A job starts only while each has room in this runner.                                                                                           |
| `localRateLimits`        | array of [`defineRateLimit`](#defineratelimit) values               | none     | Limits how often this runner starts the lane's jobs.                                                                                            |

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
  [reply address](learn/replies_and_progress.md).
- **A handler written apart** from `defineHandler` can be typed as `Handler<P, R>`. A bare `Handler<P>` accepts every
  handler of `P`.
- **Local limits** count in one runner; see [Concurrency and rate limits](learn/limits_and_fair_share.md).
- **Make `handler` idempotent.** A job runs at least once, and may run again after its work is done; see
  [Job lifecycle](learn/job_lifecycle.md#make-a-handler-safe-to-run-twice).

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

| Field                     | Type                             | Description                                                                    |
| ------------------------- | -------------------------------- | ------------------------------------------------------------------------------ |
| `id`                      | `string`                         | The job id.                                                                    |
| `lane`                    | `string`                         | The lane name.                                                                 |
| `attempt`                 | `number`                         | The current attempt, 1 for the first run.                                      |
| `maxAttempts`             | `number`                         | Fixed at enqueue; a `one_more` retry raises it.                                |
| `enqueuedAt`              | `Date`                           | When the job was enqueued.                                                     |
| `globalConcurrencyLimits` | `readonly JobConcurrencyLimit[]` | Global concurrency limit keys and maxes, in lock order (by `<limit>:<key>`).   |
| `schedule`                | `JobSchedule \| null`            | The schedule that added the job; else `null`. See below.                       |
| `runAt`                   | `Date`                           | When the job may start; jobs start in this order.                              |
| `startedAt`               | `Date`                           | When this attempt started, by the database clock.                              |
| `fairGroup`               | `string \| null`                 | The job's [fair group](learn/limits_and_fair_share.md#fair-groups), or `null`. |

**`job.globalConcurrencyLimits`**: `{ limit, key, max }` each, as in
[`JobRecord`](#jobrecord-and-joberror): `order.key(42)` is `{ limit: 'order', key: '42', max }`, `order` itself
`{ limit: 'order', key: null, max }`.

**`job.schedule`**, a `JobSchedule`, read from the job id: `key` (the schedule key; its lane is the job's lane),
`scheduledAt` (`Date`, the scheduled time, also when the job runs late) and `addedBy` (`'scheduled_time'`).

**`signal`** aborts with one of these `reason`s:

| `signal.reason`   | When                                                                           |
| ----------------- | ------------------------------------------------------------------------------ |
| `JobTimeoutError` | The attempt ran past `timeout`; see [Timeout](learn/job_lifecycle.md#timeout). |
| `LeaseLostError`  | The runner lost the job's [lease](learn/job_lifecycle.md#leases-and-stalls).   |
| `ShutdownError`   | [`runner.close`](#runnerclose) reached its deadline.                           |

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

See [Job lifecycle](learn/job_lifecycle.md#job-states) for statuses and events.

**The returned value.** sqlane reads it only when the job holds a [reply address](learn/replies_and_progress.md) as it
ends; otherwise it ignores it. The value must survive `JSON.stringify`, as a payload does, within `maxPayloadBytes`.
`undefined` becomes `null`. An invalid value still completes the job: its reply is an `error` with an
`InvalidResultError`, which also becomes the job's `lastError`, and sqlane logs a warning. No failure job is added. A
`ForwardedReply` that this run did not make is invalid too.

**`FatalJobError`.** Throw it when a retry cannot help. `details` carries structured data, such as the invalid
fields, to `lastError`, the failure job and the reply.

<!-- check: signature -->

```ts
class FatalJobError extends SqlaneError {
    readonly code: 'FATAL_JOB';
    readonly details: unknown;
    /** FatalJobErrorOptions: ErrorOptions & { details?: unknown } */
    constructor(message: string, options?: FatalJobErrorOptions);
}
```

`details` must be JSON, at most 16 KiB of UTF-8. sqlane drops another value, with a warning and an `error` event
(operation `error_details`); the error still fails the job.

**`RetryJobError`.** Throw it when you know how long to wait. It uses an attempt. sqlane waits the `delay` as is,
without jitter; an invalid `delay` falls back to the [backoff](#backoff), a backoff function included.

<!-- check: signature -->

```ts
class RetryJobError extends SqlaneError {
    readonly code: 'RETRY_JOB';
    readonly delay: Duration;
    /** RetryJobErrorOptions: ErrorOptions & { delay: Duration } */
    constructor(message: string, options: RetryJobErrorOptions);
}
```

**`RateLimitedError`.** Throw it when the other side limits your rate, such as with an HTTP 429. On the job's rate
limits, it uses no attempt.

<!-- check: signature -->

```ts
type RateLimitedErrorOptions = {
    retryAfter: Duration;
    limit?: RateLimit | RateLimitKey;
    cause?: unknown;
};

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
For what the pause does, see [Concurrency and rate limits](learn/limits_and_fair_share.md). Without a `message`, the
message names the key and the wait, such as `Rate limited on erp_api: retry after 60000 ms`. The constructor throws
`InvalidRateLimitError` when an option is invalid or unknown.

**Notes**

- The thrown error becomes the job's [`lastError`](#jobrecord-and-joberror).
- All three errors extend `SqlaneError`, with the `code` `FATAL_JOB`, `RETRY_JOB` or `RATE_LIMITED`. A thrown
  `JobCancelledError` is an ordinary error.

**Example**

```ts
const erpApi = defineRateLimit({ name: 'erp_api', max: 100, per: '1m' });
export const syncOrder = defineLane<{ orderId: number }>({
    name: 'sync_order',
    globalRateLimits: () => [erpApi],
});

export const syncOrderHandler = defineHandler({
    lane: syncOrder,
    handler: async ({ payload, signal }) => {
        const response = await fetch(`${erpUrl}/orders/${payload.orderId}`, {
            method: 'PUT',
            signal,
        });
        if (response.status === 404) {
            throw new FatalJobError(`Order ${payload.orderId} is not in the ERP`);
        }
        if (response.status === 429) {
            throw new RateLimitedError('ERP returned 429', { retryAfter: '1m' });
        }
        if (response.status === 503) throw new RetryJobError('ERP is down', { delay: '1m' });
        if (!response.ok) throw new Error(`ERP answered ${response.status}`);
    },
});
```

#### `setProgress`

Sets the progress of this run, such as a percentage, for [`jobs.get`](#sqlanejobsget) and
[`jobs.list`](#sqlanejobslist) to show.

<!-- check: signature -->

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
        const pdfUrl = await renderPdf(payload.invoiceId, {
            onProgress: percent => setProgress({ percent }),
        });
        return { pdfUrl };
    },
});
```

#### `forwardReply`

Enqueues the next step of a pipeline and moves this job's reply address to it: the next step replies, this job does
not.

<!-- check: signature -->

```ts
forwardReply<J extends LaneDefinition<any, R>, P = JsonValue>(
    params: ForwardReplyParams<J, P>,
): Promise<ForwardedReply<R>>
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
  `write_result`): the job [stalls](learn/job_lifecycle.md#leases-and-stalls) and runs again.
- **The reply.** The next job's reply keeps `requestJob` and `correlation`, and its `replyNumber` goes on from this
  job's. `jobs.get` shows the move in this job's `replyTo.forwardedToJobId`.

**Example**

```ts
type Imported = { importedCount: number };
const parseFile = defineLane<{ fileUrl: string }, Imported>({ name: 'import.parse_file' });
const loadRows = defineLane<{ rows: string[] }, Imported>({ name: 'import.load_rows' });

defineHandler({
    lane: parseFile,
    handler: async ({ payload, forwardReply }) => {
        const rows = await parse(payload.fileUrl);
        // A retry finds the same next job
        return forwardReply({ lane: loadRows, payload: { rows } });
    },
});
```

### `defineConcurrencyLimit`

Defines a concurrency limit: the most jobs that run at once under one limit key.

<!-- check: signature -->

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
  [Concurrency and rate limits](learn/limits_and_fair_share.md).
- **A global limit key** is `name`, or `<name>:<value>` with `key()`: at most 255 printable ASCII characters, no space
  at either end.
- **Per customer.** A keyed limit caps each customer; a fair group takes turns between them. To choose, see
  [Fair groups or keyed limits?](learn/limits_and_fair_share.md#fair-groups-or-keyed-limits).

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

<!-- check: signature -->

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
  [Concurrency and rate limits](learn/limits_and_fair_share.md).
- **A global limit key** has the same rules as a concurrency limit key. A rate limit and a concurrency limit never
  share a limit key, even with the same name.
- **Per customer.** A keyed limit caps each customer; a fair group takes turns between them. To choose, see
  [Fair groups or keyed limits?](learn/limits_and_fair_share.md#fair-groups-or-keyed-limits).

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

<!-- check: signature -->

```ts
defineSchedule<J extends LaneDefinition, P = JsonValue>(
    options: ScheduleOptions<J, P>,
): ScheduleDefinition<HandlerPayload<J>>

type ScheduleOptions<J extends LaneDefinition = LaneDefinition, P = JsonValue> =
    { lane: J, key: string, timing: ScheduleTiming } & ScheduleSettings & PayloadField<J, P>;
```

| Option    | Type                                 | Default    | Description                                                                          |
| --------- | ------------------------------------ | ---------- | ------------------------------------------------------------------------------------ |
| `lane`    | a lane definition                    | required   | The lane of the jobs, as [`defineLane`](#definelane) returns it.                     |
| `key`     | `string`                             | required   | Names the schedule within its lane: 1–64 printable ASCII characters; case-sensitive. |
| `timing`  | `{ cron, timeZone? }` \| `{ every }` | required   | When it fires; see [Schedules](learn/schedules.md).                                  |
| `payload` | JSON value                           | required   | The payload of every job: the lane's payload type; `{}` for none.                    |
| `labels`  | `Record<string, string>`             | `{}`       | Up to 16 names with string values.                                                   |
| `catchUp` | `'latest'` \| `'none'`               | `'latest'` | Times that passed while no runner fired it: one job for the latest, or none.         |
| `overlap` | `'allow'` \| `'prevent'`             | `'allow'`  | `'prevent'`: a time adds no job while a job of the schedule is unfinished.           |
| `jitter`  | [`Duration`](#durations) \| `null`   | none       | The most delay after each scheduled time, up to `'1d'` and up to `every`.            |

**`timing`**: `{ cron: string, timeZone?: string }` reads a 5-field cron on the wall clock of `timeZone` (an IANA name,
default `'UTC'`); `{ every: Duration }` is an interval from `'1s'` to `'1d'`, counted from 1970-01-01 00:00 UTC. See
[Timing](learn/schedules.md#timing-cron-or-interval), [Cron syntax](learn/schedules.md#cron-syntax),
[catch-up](learn/schedules.md#on-time-late-and-catch-up), [overlap](learn/schedules.md#overlap) and
[jitter](learn/schedules.md#jitter).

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

// in the worker
runner.mount([defineHandler({ lane: buildReport, handler: buildReportHandler }), nightlyReport]);
```

### `defineDatabaseScheduleFiring`

Makes a runner fire the database-defined schedules of a lane, without a handler of it: their jobs wait for the
runners that handle the lane. Code-defined schedules fire where they are mounted.

<!-- check: signature -->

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

// A service that stays up
schedulerRunner.mount([defineDatabaseScheduleFiring({ lane: buildReport })]);
```

### `nextScheduledTimes`

The next scheduled times of a timing, for display or to check user input. No database.

<!-- check: signature -->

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

<!-- check: signature -->

```ts
backoffDelay(params: BackoffDelayParams): number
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
// 8000 to 10000
backoffDelay({ rule: { type: 'exponential', delay: '5s', maxDelay: '1h' }, attempt: 2 });
```

## sqlane instance

The sqlane instance that [`createSqlane`](#createsqlane) returns enqueues jobs, reads and changes them, and manages the
tables. Its namespaces have the types `SqlaneJobs<C>`, `SqlaneLanes<C>`, `SqlaneSchedules<C>` and `SqlaneSchema`. It
needs no runner, so a web process or a script uses it alone. It works before
[`runner.start()`](#runnerstart) and, except for `createRunner` and schema changes, after
[`sqlane.close()`](#sqlaneclose).

### `createSqlane`

Creates the sqlane instance over your database. It connects, migrates and starts nothing.

<!-- check: signature -->

```ts
createSqlane<C>(options: SqlaneOptions<C>): Sqlane<C>
```

| Option             | Type                                        | Default                      | Description                                                                                                             |
| ------------------ | ------------------------------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `adapter`          | `Adapter<C>`                                | required                     | Your driver's or ORM's [adapter](#adapters), over a small pool of sqlane's own.                                         |
| `tablePrefix`      | `string`                                    | `'sqlane_'`                  | Prefix of sqlane's tables; matches `^[a-z][a-z0-9_]{0,31}$`.                                                            |
| `defaults`         | `JobDefaults`                               | see below                    | Job options of every lane that does not set its own.                                                                    |
| `hint`             | [`Hint`](#hint) \| `null`                   | `null`                       | Wakes the other processes when a lane has work.                                                                         |
| `logger`           | `Logger`                                    | none (no logs)               | Receives sqlane's logs; also the runner's default logger.                                                               |
| `onEvent`          | `(event: SqlaneEvent) => void`              | none                         | Receives every [event](#events) of the runners and of this instance.                                                    |
| `pollInterval`     | [`Duration`](#durations) > 0                | `'5s'`                       | How often a started runner looks for jobs when nothing wakes it; for database-defined schedules, at least every minute. |
| `maxPayloadBytes`  | integer ≥ 1                                 | `262144`                     | Largest payload, in UTF-8 bytes of its JSON text (256 KiB).                                                             |
| `cleanup`          | `boolean`                                   | `true`                       | Lets started runners delete jobs whose [retention](learn/job_lifecycle.md#retention) has ended, with their payloads.    |
| `progressInterval` | [`Duration`](#durations) > 0                | `'5s'`                       | How often a runner writes the [progress](#setprogress) of its jobs.                                                     |
| `maxProgressBytes` | integer, 1 to `maxPayloadBytes`             | `min(4096, maxPayloadBytes)` | Largest progress value, in UTF-8 bytes of its JSON text.                                                                |
| `leaseDuration`    | [`Duration`](#durations), `'10s'` to `'1d'` | `'4m'`                       | How long a runner owns a running job without renewing it; it sets the crash-recovery time.                              |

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
`LogFn`), so pino fits as it is. An entry about an error has it in the field `err`, whose type, message and stack pino
logs by default. [`createRunner`](#createrunner) can give the runner its own.

| Level   | What sqlane logs                                                                                     |
| ------- | ---------------------------------------------------------------------------------------------------- |
| `debug` | Transient errors that sqlane retried at once.                                                        |
| `info`  | Recoveries, such as schedules that add their jobs again.                                             |
| `warn`  | What sqlane works around, such as a clock skew or an old database server.                            |
| `error` | Failed operations (each also emits an `error` event) and jobs that fail for good (a `failed` event). |

**`onEvent`** is called synchronously. When it throws, sqlane logs the error through `logger.error` and carries on.

**`leaseDuration`** is how long a runner owns a running job without renewing it. A shorter lease runs the jobs of a
process that died (killed, out of memory, a lost machine) again sooner. It costs more database work: see
[Leases and stalls](design.md#leases-and-stalls). Below, `C` is the smaller of 30 s and `leaseDuration / 4`.

- **Renewal.** A runner renews the leases of its running jobs every `C`.
- **Lost lease.** A runner that cannot renew a lease until `C` before its end loses it. The handler's `signal` aborts
  with a `LeaseLostError` (event `lease_lost`), and the runner writes no result. No other runner starts the job within
  about `2 × C` of that abort; with different values, the smaller `C`. Stop the handler within that time, or the two
  runs overlap.
- **Recovery.** Every started runner looks for jobs whose lease ended once at `start()`, then every `C`. It makes each
  one pending again and adds 1 to its stalls (event `stalled`). The job is due `C × 2^n` later, at most 1 hour later,
  with `n` its stalls before this one. This wait is the event's `delayMs`.
- **Crash.** The job of a process that died is due again between about `leaseDuration` and
  `leaseDuration + 2.1 × C` after the crash.
- **Global limits.** The [keys](#defineconcurrencylimit) of a stalled job stay held for one more `leaseDuration` after
  its recovery, and at most `C` longer. No job with those keys starts before then, this one included.
- **Different values.** Processes with different values, such as during a rollout, never take each other's live jobs.
  The runner that recovers a job sets its delay and how long its keys stay held. Use one value in every process once
  the rollout is done.
- **Database outages.** A runner that cannot reach the database loses its leases `leaseDuration − 2.1 × C` to
  `leaseDuration − C` after its last renewal. Each running job then stalls once. A job already at its
  [`maxStalls`](#definelane) fails at its next claim with a `StalledError`. An outage of `F` costs no lease when
  `leaseDuration − 2.1 × C ≥ F`: about 3 minutes at the default. `leaseDuration ≥ 2.2 × F` is enough at any value.
- **A blocked event loop** delays the renewals too. A handler that blocks it for longer than
  `leaseDuration − 2.1 × C` can lose its lease while it runs on: about 3 minutes at the default, 4.75 s at `'10s'`.
  Another runner can then start the job beside it. Move CPU-heavy work to a worker thread, or keep a longer lease.

| `leaseDuration` | `C`   | Due again after a crash | With global limits |
| --------------- | ----- | ----------------------- | ------------------ |
| `'4m'`          | 30 s  | 4–5 min                 | 7.5–8.5 min        |
| `'2m'`          | 30 s  | 2–3 min                 | 3.5–4.5 min        |
| `'1m'`          | 15 s  | 59–92 s                 | 104–137 s          |
| `'30s'`         | 7.5 s | 29–46 s                 | 52–68 s            |
| `'10s'`         | 2.5 s | 10–15 s                 | 17–23 s            |

The times count from the crash, for the first stall of a job.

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
import { Pool } from 'pg';
import pino from 'pino';

export const sqlane = createSqlane({
    adapter: pgAdapter(new Pool({ max: 3 }), { dialect: 'postgres', notify: true }),
    defaults: { timeout: '10m' },
    logger: pino(),
});
```

### `sqlane.enqueue`

Adds one job to a lane, in your transaction or in a short transaction of its own.

<!-- check: signature -->

```ts
sqlane.enqueue<J extends LaneDefinition, P = JsonValue, Correlation = any, V = Correlation>(
    params: EnqueueParams<C, J, P, Correlation, V>,
): Promise<EnqueueResult>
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
`connection` takes these; see [What `enqueue` accepts](learn/lanes_enqueue_and_runners.md#what-enqueue-accepts).

**`payload`** is required for every lane, typed or not: write `payload: {}` when there is nothing to send. It must
survive `JSON.stringify`, without lone surrogates or NUL characters, within [`maxPayloadBytes`](#createsqlane). The
handler gets a JSON round trip: a `Date` arrives as a string. A typed lane, such as
`defineLane<{ userId: number }>(…)`, lets TypeScript check it; a lane without a payload type takes any JSON value.

**Job settings.** All optional.

| Setting                   | Type                             | Description                                                                             |
| ------------------------- | -------------------------------- | --------------------------------------------------------------------------------------- |
| `dedupeKey`               | `string`                         | Gives the job a fixed id, so a second enqueue with it adds nothing.                     |
| `delay`                   | [Duration](#durations)           | How long the job waits before it may start; default `0`.                                |
| `runAt`                   | `Date`                           | When the job may start; not together with `delay`.                                      |
| `maxAttempts`             | integer ≥ 1                      | The most times the job runs before it fails.                                            |
| `maxStalls`               | integer ≥ 0                      | The most stalls the job survives before it fails.                                       |
| `retention`               | `{ completed?, failed? }`        | How long the finished job is kept, merged field by field with the lane's.               |
| `globalConcurrencyLimits` | array of limits or limit keys    | Replaces the lane's global concurrency limits; `[]` clears them.                        |
| `globalRateLimits`        | array of limits or limit keys    | Replaces the lane's global rate limits; `[]` clears them.                               |
| `replyTo`                 | `{ lane, correlation? } \| null` | Where the job's end is sent: see [Replies and progress](learn/replies_and_progress.md). |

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
  the `SchemaNotReadyError` names the migration `0011_fair_groups`. For a lane with a `fairGroup` and global limits, it
  names `0015_limit_turns`.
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
- **Global limits.** They replace those of the lane for this job. If the lane has a `fairGroup` but no global limits of
  its own, only `[]` is allowed. See
  [Concurrency and rate limits](learn/limits_and_fair_share.md) and
  [Fair groups](learn/limits_and_fair_share.md#fair-groups).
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

// No payload type: still required
await sqlane.enqueue({ connection: pool, lane: nightlyCleanup, payload: {} });
```

### `sqlane.enqueueMany`

Adds many jobs in one call, of one lane or of several, in your transaction or in a short transaction of its own.

<!-- check: signature -->

```ts
sqlane.enqueueMany<J extends LaneDefinition, P = JsonValue, Correlation = any, V = Correlation>(
    params: EnqueueManyParams<C, J, P, Correlation, V>,
): Promise<EnqueueResult[]>
sqlane.enqueueMany<const Jobs extends readonly { lane: LaneDefinition }[]>(
    params: EnqueueManyLanesParams<C, Jobs>,
): Promise<EnqueueResult[]>
```

Two forms: one `lane` at the top for all the jobs, or a `lane` on each job and none at the top.

| Parameter    | Type                                                  | Description                                                                                                                                                                  |
| ------------ | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `connection` | a pool, an ORM instance, or a client in a transaction | Required. Where sqlane writes the jobs, as in `enqueue`.                                                                                                                     |
| `lane`       | a lane definition                                     | The lane of every job. Required unless each job has its own.                                                                                                                 |
| `jobs`       | array of `EnqueueManyJob`, or of `EnqueueManyLaneJob` | Required. One entry per job: `{ payload, ...settings }`, the params of `enqueue` without `connection` and `lane`; with a lane on each job, `{ lane, payload, ...settings }`. |

A job is an `enqueue` call minus `connection` (and minus `lane` in the one-lane form): it spreads into one,
`enqueue({ connection, lane, ...job })` or `enqueue({ connection, ...job })`. Its `payload` is required, and its
settings sit beside it, as in [`enqueue`](#sqlaneenqueue). Each job takes the settings of its own lane: `maxAttempts`,
`retention`, the global limits, the fair group, the failure lane.

**Returns** one [`EnqueueResult`](#enqueueresult) per job, in the order of the jobs, whatever their lanes. An empty
`jobs` returns `[]`.

**Errors.** Every job is checked before any write, so one bad job adds no job, of any lane. `InvalidParamsError` when
`connection` is missing (also with `jobs: []`), when `jobs` is not an array, when a job has an unknown key, or has the
key `options` (the message says to put the settings beside `payload`), when a job has a `lane` and the call has one at
the top, when a job of a call without a `lane` at the top has none, or when the call is positional,
`enqueueMany(connection, lane, items)`; each job can raise the errors of `enqueue`. The message of a job's error names
its lane and its index: `enqueueMany("send_email"): jobs[3]: …`.

**Notes**

- **The connection.** All jobs commit or roll back together, whatever their lanes: with your transaction, or in one of
  sqlane's own. On PostgreSQL the call is one statement; on MySQL and MariaDB, one statement per table.
- **Dedupe keys.** A job id is `<lane>:<dedupeKey>`, so one key on two lanes adds two jobs. When jobs of one lane share
  a dedupe key, the first adds the job; later ones, and jobs whose job already exists, get `created: false`.
- **Waking runners.** Each lane that got a new job wakes its runners once: one hint, or one PostgreSQL `NOTIFY`, per
  lane.
- **Jobs of several lanes.** Put a `lane` on each job: one call, one round trip, instead of one call per lane. Each
  job's payload, settings and `replyTo` are typed by its own lane, and one call may mix reply lane types. A prebuilt
  array of several lanes is a union: `(EnqueueManyLaneJob<typeof a> | EnqueueManyLaneJob<typeof b>)[]`. A type error
  in this form reads "No overload matches this call", with the message of the one-lane form.
- **One lane at the top.** All jobs of one call share one reply lane type: make one call per reply lane type, or put
  a lane on each job.
- **Payload types.** On a lane without a payload type, one call may mix payloads, such as `{ a: 1 }`, `{ b: 'x' }`
  and `1`, inline or in an array built before the call; each is checked as JSON. In a prebuilt array whose payloads
  differ in a nested object, annotate the array: `const jobs: EnqueueManyJob<typeof lane>[] = …`.

**Example**

```ts
const results = await sqlane.enqueueMany({
    connection: tx,
    lane: syncUser,
    jobs: newUsers.map(user => ({
        payload: { userId: user.id },
        dedupeKey: `user-${user.id}`,
        maxAttempts: 5,
    })),
});
const added = results.filter(result => result.created).length;

// Jobs of several lanes: a lane on each job, one call
await sqlane.enqueueMany({
    connection: tx,
    jobs: [
        { lane: sendWelcome, payload: { userId }, dedupeKey: `welcome-${userId}` },
        { lane: syncUser, payload: { userId: user.id } },
    ],
});
```

### `sqlane.jobs.get`

Reads one job by its id, with its payload.

<!-- check: signature -->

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
const job = await sqlane.jobs.get<{ reportId: string }>({ jobId });
```

### `sqlane.jobs.list`

Lists the jobs of one lane, or of one reply lane across all lanes, newest first, one page at a time.

<!-- check: signature -->

```ts
sqlane.jobs.list<J extends LaneDefinition | string>(
    params: JobListParams<J>,
): Promise<JobPage<HandlerPayload<J>>>
```

`JobListParams`:

| Parameter        | Type               | Default  | Description                                                    |
| ---------------- | ------------------ | -------- | -------------------------------------------------------------- |
| `filter`         | `JobFilter`, below | required | Which jobs.                                                    |
| `pageSize`       | integer, 1–1000    | `100`    | The most jobs on one page.                                     |
| `cursor`         | `string \| null`   | `null`   | The previous page's `nextCursor`; `null` reads the first page. |
| `includePayload` | `boolean`          | `false`  | Adds each job's `payload` to its record.                       |

**Filter**

| Field         | Type                                                                   | Default                      | Description                                                            |
| ------------- | ---------------------------------------------------------------------- | ---------------------------- | ---------------------------------------------------------------------- |
| `lane`        | a lane definition or a lane name                                       | required, unless `replyLane` | The lane whose jobs `list` returns.                                    |
| `replyLane`   | a lane definition or a lane name                                       | none                         | Keeps only jobs whose reply address has this lane.                     |
| `status`      | [`JobStatus`](learn/job_lifecycle.md#job-states) or a list of statuses | every status                 | Keeps only jobs with one of these statuses.                            |
| `scheduleKey` | `string`                                                               | none                         | With `lane`: keeps only the jobs of the lane's schedule with this key. |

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
- **Which jobs.** Finished ones too, until cleanup deletes them ([Retention](learn/job_lifecycle.md#retention)).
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
const { jobs } = await sqlane.jobs.list({
    filter: { replyLane: invoiceRendered, status: 'running' },
});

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
jobs, many per call. They share parameters, result and transaction rules. See [Job lifecycle](learn/job_lifecycle.md).

<!-- check: signature -->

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

**Replies.** `cancel`, and `remove` of a `pending` or `blocked` job, add the [reply](learn/replies_and_progress.md) of
each job that holds a reply address, in the call's transaction. When the database refuses a reply job, the job is still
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

<!-- check: signature -->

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
- `runAt` is now, or later while an earlier run still keeps a slot of a global concurrency limit key (after a
  [stall](learn/job_lifecycle.md#leases-and-stalls) or a [release on close](learn/job_lifecycle.md#closing-a-runner)).
- An earlier [failure job](#failedjobpayload) stays; a new final failure adds another. `retry` emits no event.

**Example**

```ts
await sqlane.jobs.retry({ mode: 'batches', matching: { lane: sendEmail }, budget: 'one_more' });
```

#### `sqlane.jobs.rerun`

Runs `completed` jobs again: each becomes `pending` and may start now, keeping its id, `enqueuedAt` and payload.

<!-- check: signature -->

```ts
sqlane.jobs.rerun(params: BulkParams): Promise<BulkResult>
```

Parameters and result: see [`retry`, `rerun`, `cancel` and `remove`](#sqlanejobsretry-rerun-cancel-and-remove).

**Notes**

- The job changes in place: its id, `enqueuedAt`, `startedAt`, payload, dedupe key, `maxAttempts`, `maxStalls`,
  retention and global limits stay as stored.
- `attemptsMade` and `stalls` go back to 0. `finishedAt`, `expiresAt` and `blockedOn` become `null`; `lastError` stays
  until the next error.
- `runAt` is now, or later while an earlier run still keeps a slot of a global concurrency limit key (after a
  [stall](learn/job_lifecycle.md#leases-and-stalls) or a [release on close](learn/job_lifecycle.md#closing-a-runner)).
- A completed job without a payload is skipped, reported as `'no_payload'` with `jobIds`.
- The job runs again with its lane's handler, so make handlers idempotent; see
  [Job lifecycle](learn/job_lifecycle.md#make-a-handler-safe-to-run-twice). `rerun` emits no event.

**Example**

```ts
await sqlane.jobs.rerun({ connection: appPool, jobIds: [jobId] });
```

#### `sqlane.jobs.cancel`

Cancels `pending` and `blocked` jobs: each becomes `failed` at once, without running again.

<!-- check: signature -->

```ts
sqlane.jobs.cancel(params: BulkParams): Promise<BulkResult>
```

Parameters and result: see [`retry`, `rerun`, `cancel` and `remove`](#sqlanejobsretry-rerun-cancel-and-remove).

**Notes**

- `finishedAt` becomes now, `blockedOn` `null`, `expiresAt` now plus the `failed`
  [retention](learn/job_lifecycle.md#retention).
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

<!-- check: signature -->

```ts
sqlane.jobs.remove(params: BulkParams): Promise<BulkResult>
```

Parameters and result: see [`retry`, `rerun`, `cancel` and `remove`](#sqlanejobsretry-rerun-cancel-and-remove).

**Notes**

- Removing a job frees its dedupe key. Its reply address and progress go with it.
- A `pending` or `blocked` job with a reply address replies an `error` with a `JobRemovedError` (message
  `'Removed by jobs.remove()'`). A `completed` or `failed` job does not reply.
- An earlier run may still hold a slot of a global concurrency limit key: the slot stays until it frees.
- `remove` emits no event, except for a refused reply.

**Example**

```ts
await sqlane.jobs.remove({ connection: appPool, jobIds: [`send_email:welcome-${userId}`] });
```

### `sqlane.jobs.keyStats`

Lists the global limit keys where jobs wait, worst first, for alerts on blocked jobs or full concurrency limit keys;
all of them, or the keys of one limit.

<!-- check: signature -->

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

**Concurrency entries.** A limit key has `max` slots, each held while a job runs in it. After a
[stall](learn/job_lifecycle.md#leases-and-stalls) or a [release on close](learn/job_lifecycle.md#closing-a-runner), a
slot lingers a while, as the old handler may still run.

| Field                | Type             | Description                                                                                     |
| -------------------- | ---------------- | ----------------------------------------------------------------------------------------------- |
| `type`               | `'concurrency'`  | The entry type.                                                                                 |
| `limit`              | `string`         | The concurrency limit's name.                                                                   |
| `key`                | `string \| null` | The limit key value, or `null` for the limit itself, as in `JobRecord.globalConcurrencyLimits`. |
| `max`                | `number \| null` | The jobs that may run at once, or `null` when unknown.                                          |
| `held`               | `number`         | Slots held by running jobs.                                                                     |
| `lingering`          | `number`         | Slots that ended runs still keep.                                                               |
| `blocked`            | `number`         | Jobs blocked on this limit key, up to 1000.                                                     |
| `blockedTruncated`   | `boolean`        | `true` when more than 1000 are blocked.                                                         |
| `oldestBlockedAgeMs` | `number \| null` | Now minus the oldest blocked job's `runAt`; `null` when none.                                   |
| `oldestHeldAgeMs`    | `number \| null` | Age of the oldest held or lingering slot, from its run's `startedAt`; `null` when none.         |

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

- **Listed:** a concurrency limit key with blocked jobs or held or lingering slots; a rate limit key with blocked
  jobs. Never local limits.
- **`'blocked'` order:** by `oldestBlockedAgeMs`, oldest first; limit keys without blocked jobs last.
- **`'held'` order:** concurrency limit keys with held or lingering slots, by `oldestHeldAgeMs`; then the other
  concurrency limit keys; then rate limit keys, by `oldestBlockedAgeMs`.
- **Ties** go by stored limit key, in byte order.
- **`top` and `truncated`** count only the limit keys that match `limit` and `type`.
- A job counts on one limit key only, also when several of its limits are full. Mostly this is the one in its
  `JobRecord.blockedOn`.
- In a lane without a `fairGroup`, a job becomes `blocked` only when a runner tries to claim it. So a lane that no
  process runs shows nothing here: use `oldestDueAgeMs` of [`sqlane.lanes.stats`](#sqlanelanesstats).
- `max` comes from the jobs at enqueue, so it may differ after a deploy; `null` when no blocked or running job carries
  the limit key.
- Ages are whole milliseconds from one database time per call. Poll at alert pace, such as once a minute: cost grows
  with blocked limit keys. No runner needed.

**Example**

```ts
const [worst] = (await sqlane.jobs.keyStats({ top: 10 })).keys;
if ((worst?.oldestBlockedAgeMs ?? 0) > 5 * 60_000) {
    console.error('sqlane: jobs blocked > 5 min', worst);
}

// The 10 customers with the oldest blocked syncs; limit: 'sync_per_customer', type: 'concurrency'
// does the same
const { keys, truncated } = await sqlane.jobs.keyStats({ limit: perCustomer, top: 10 });
```

### `sqlane.lanes.stats`

Counts the jobs of each lane by status, for dashboards and alerts.

<!-- check: signature -->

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
- **`failed` and `completed`** count a job until cleanup, a little after its
  [retention](learn/job_lifecycle.md#retention).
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

Counts the jobs of each [fair group](learn/limits_and_fair_share.md#fair-groups) of one lane, worst first.

<!-- check: signature -->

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

<!-- check: signature -->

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
// The mail provider is down
await sqlane.lanes.pauseGlobally({ connection: appPool, lane: sendEmail });
await sqlane.lanes.resumeGlobally({ connection: appPool, lane: sendEmail });
```

### `sqlane.schedules.create` and `createMany`

Creates database-defined schedules: your app writes them at run time, such as a digest a user sets up. A runner that
mounts a handler of the lane, or [`defineDatabaseScheduleFiring`](#definedatabaseschedulefiring), fires them.

<!-- check: signature -->

```ts
sqlane.schedules.create<J extends LaneDefinition, P = JsonValue>(
    params: ScheduleCreateParams<C, J, P>,
): Promise<ScheduleWriteResult>
sqlane.schedules.createMany<J extends LaneDefinition, P = JsonValue>(
    params: ScheduleCreateManyParams<C, J, P>,
): Promise<ScheduleWriteResult[]>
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
| `labels`  | `Record<string, string>`               | `{}`       | Up to 16 ([Labels](learn/schedules.md#labels)). Replaced whole when given, kept when omitted; compared regardless of order.                                                                                         |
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

<!-- check: signature -->

```ts
sqlane.schedules.upsert<J extends LaneDefinition, P = JsonValue>(
    params: ScheduleUpsertParams<C, J, P>,
): Promise<ScheduleWriteResult>
sqlane.schedules.upsertMany<J extends LaneDefinition, P = JsonValue>(
    params: ScheduleUpsertManyParams<C, J, P>,
): Promise<ScheduleWriteResult[]>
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

<!-- check: signature -->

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
    schedule: {
        lane: sendDigest,
        key: `user:${userId}`,
        timing: { cron: '30 18 * * *', timeZone: user.timeZone },
    },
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

<!-- check: signature -->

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

<!-- check: signature -->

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

`timing` is a **`StoredScheduleTiming`**, the timing as a record gives it back:

| Field       | Type             | Set for                                                       |
| ----------- | ---------------- | ------------------------------------------------------------- |
| `cron`      | `string \| null` | A cron, in one spelling: `MON-FRI` is `1-5`.                  |
| `timeZone`  | `string \| null` | A cron.                                                       |
| `every`     | `number \| null` | An interval, in milliseconds.                                 |
| `everyFrom` | `Date \| null`   | An interval: the scheduled times are `everyFrom + n × every`. |

`cron` and `every` both `null`: a timing that a later version of sqlane wrote, or a code-defined schedule whose
definition no runner has stored yet. Show it as unknown.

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
    for (const schedule of page.schedules) {
        console.log(schedule.lane, schedule.key, schedule.failedJobsInARow);
    }
    if (page.nextCursor === null) break;
    params = { ...params, cursor: page.nextCursor };
}
```

### `sqlane.schedules.pause` and `resume`

Adds a reason to the pauses of schedules, and removes one. A schedule is paused while it has a reason: no process
fires it.

<!-- check: signature -->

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
    await tx.update(subscriptions).set({ status: 'past_due' })
        .where(eq(subscriptions.tenantId, 812));
    await sqlane.schedules.pause({
        connection: tx,
        matching: { labels: { tenant: '812' } },
        reason: 'billing',
    });
});
// Ops, during an incident
await sqlane.schedules.pause({
    mode: 'batches',
    matching: { lane: buildReport },
    reason: 'incident',
});
```

### `sqlane.schedules.remove`

Deletes schedules: their rows, pauses and labels.

<!-- check: signature -->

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
    await sqlane.schedules.remove({
        connection: tx,
        matching: { labels: { tenant: '812' } },
        cancelWaitingJobs: true,
    });
});
```

### `sqlane.schedules.runNow`

Adds one job of a schedule now, with its stored payload.

<!-- check: signature -->

```ts
sqlane.schedules.runNow<J extends LaneDefinition>(
    params: ScheduleRunNowParams<C, J>,
): Promise<EnqueueResult>
```

`params` holds `connection`, as in `create`, and `schedule`: `{ lane, key }`, or the code-defined schedule that
[`defineSchedule`](#defineschedule) returns. `schedule.lane` must be a lane definition: the job takes its options. An admin UI that has lane names keeps a map of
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

<!-- check: signature -->

```ts
sqlane.schedules.moveToLane(params: MoveToLaneParams<C>): Promise<MoveToLaneResult>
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

<!-- check: signature -->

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
  A lane with a `fairGroup` and global limits needs `0015_limit_turns`, which is optional.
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

const sqlaneOf = (knex: Knex) =>
    createSqlane({ adapter: knexAdapter(knex, { dialect: 'postgres' }) });

export async function up(knex: Knex) {
    await sqlaneOf(knex).schema.migrate({ targetVersion: '12.0.0' });
}

export async function down(knex: Knex) {
    await sqlaneOf(knex).schema.rollback({ targetVersion: '11.0.0', lockTimeout: '10s' });
}
```

### `sqlane.schema.rollback`

Takes the tables back to an older sqlane version: it reverts the migrations tagged above that version, newest first.

<!-- check: signature -->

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

<!-- check: signature -->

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

<!-- check: signature -->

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
if (status.unknownApplied.length > 0) {
    logger.info({ unknownApplied: status.unknownApplied }, 'newer sqlane schema');
}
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

<!-- check: signature -->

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
    res.status(ready ? 200 : 503)
        .json({ missing: status.missingRequired, problems: schema.problems });
});
```

### `sqlane.close`

Closes the runner of this process, if any, then stops waking the other processes.

<!-- check: signature -->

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

<!-- check: signature -->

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
  [How a runner shares `localMaxConcurrency`](learn/limits_and_fair_share.md#how-a-runner-shares-localmaxconcurrency).
- The runner uses the instance's `pollInterval` and `cleanup`.

**Example**

```ts
export const runner = createRunner({ sqlane, localMaxConcurrency: 20 });
```

### `runner.mount`

Adds handlers and schedules to this runner.

<!-- check: signature -->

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
- **Schedules.** A mounted schedule fires here even without a handler of its lane. See [Schedules](learn/schedules.md).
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
    defineSchedule({
        lane: buildReport,
        key: 'hourly',
        timing: { cron: '0 * * * *' },
        payload: { reportId: 'hourly' },
    }),
]);
```

#### `Mount.unmount`

Removes all the parts of one `runner.mount()` call from this runner, at once.

<!-- check: signature -->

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

<!-- check: signature -->

```ts
runner.start(): Promise<void>
```

**Returns** a promise that resolves once started. Then the runner:

- claims and runs the due jobs of the mounted lanes that no pause holds;
- renews the leases of its running jobs, and makes stalled jobs of any process pending again (see
  [Stalls](learn/job_lifecycle.md#leases-and-stalls));
- deletes the jobs whose retention has ended, unless `createSqlane({ cleanup: false })` (see
  [Retention](learn/job_lifecycle.md#retention));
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
runner.mount([
    defineHandler({ lane: sendEmail, handler: ({ payload }) => mailer.send(payload.to) }),
]);
await runner.start();
```

### `runner.drain`

Runs the due jobs of the mounted lanes until none is left, without `start()`: for tests and scripts.

<!-- check: signature -->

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
    const sent: string[] = [];
    runner.mount([defineHandler({
        lane: sendEmail,
        handler: ({ payload }) => { sent.push(payload.to); },
    })]);
    await sqlane.enqueue({
        connection: queuePool,
        lane: sendEmail,
        payload: { to: 'ana@example.com' },
    });

    const { completed } = await runner.drain();
    expect(completed).toBe(1);
    expect(sent).toEqual(['ana@example.com']);
});
```

For the teardown, see [`schema.drop`](#sqlaneschemadrop).

### `runner.close`

Stops the runner of this process. It claims no more jobs and gives the running handlers time to finish before it stops
them.

<!-- check: signature -->

```ts
runner.close(params?: CloseParams): Promise<void>
```

| Parameter  | Type                       | Default                                                                 | Description                                                                |
| ---------- | -------------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `deadline` | [`Duration`](#durations)   | `'30s'`                                                                 | How long close waits for the running handlers, from the call.              |
| `mode`     | `'release'` \| `'abandon'` | `'release'`                                                             | What happens to the jobs whose handlers have not finished by the deadline. |
| `exitsBy`  | [`Duration`](#durations)   | `deadline` plus [`leaseDuration`](#createsqlane) (`'4m30s'` by default) | The latest time your process exits, from the call; at least `deadline`.    |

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
  run again only 2 seconds after `exitsBy`, even if the process exits sooner. With a long `leaseDuration`, set
  `exitsBy`: its default, `deadline` plus `leaseDuration`, would hold the released jobs that long.
- **`mode: 'abandon'`.** sqlane writes nothing; the job stalls when its lease runs out (see
  [Stalls](learn/job_lifecycle.md#leases-and-stalls)).
- **Set `exitsBy`** to your platform's `SIGTERM` grace period.
- **Stall recovery.** `close` waits, until the deadline, for a [stall recovery](#createsqlane) that runs.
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

<!-- check: signature -->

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

<!-- check: signature -->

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
| `claimsByFairGroup`      | `boolean` | This runner claims the lane by [fair group](learn/limits_and_fair_share.md#fair-groups) now.                                      |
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
- **`claimsByFairGroup`** is `true` when the mounted lane has a `fairGroup`. One exception: the lane has no global
  limits of its own, but a job of it carries some, such as one that an older deploy enqueued. The runner then starts
  the lane's jobs oldest first, until it restarts.
- **`running`** counts jobs of an old handler too, after an [unmount](#mountunmount).
- They read memory only. For all processes, use [`sqlane.lanes.stats`](#sqlanelanesstats).

**Example**

```ts
app.get('/health/jobs', (req, res) => {
    res.json({
        email: runner.getLaneStatus({ lane: sendEmail }),
        nightly: runner.getScheduleStatus({
            schedule: { lane: buildReport, key: 'nightly' },
        }).mounted,
    });
});
```

## Where job options come from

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
  lane with a `fairGroup` but without global limits, the only enqueue value allowed is `[]`. See
  [Concurrency and rate limits](learn/limits_and_fair_share.md).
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
await sqlane.enqueue({ connection: tx, lane: sendEmail, payload: { to: 'ada@example.com' } });

// This job only
await sqlane.enqueue({
    connection: tx,
    lane: sendEmail,
    payload: { to: 'ada@example.com' },
    maxAttempts: 1,
    retention: { completed: '1d' },
});
```

## Behavior

How jobs, limits, schedules and replies behave is explained in the Learn pages. The sections that this page
held moved there; their old links land here.

- [How sqlane works](learn/how_sqlane_works.md) and [Lanes, enqueue and runners](learn/lanes_enqueue_and_runners.md):
  the pieces, the path of a job, the guarantees, connections and wake-up.
- <a id="job-lifecycle"></a>[Job lifecycle](learn/job_lifecycle.md): statuses, retries, timeouts, stalls and retention.
    - <a id="attempts-and-retries"></a>Attempts and retries:
      [Retry with backoff](learn/job_lifecycle.md#retry-with-backoff)
    - <a id="timeout"></a>[Timeout](learn/job_lifecycle.md#timeout)
    - <a id="stalls"></a>Stalls: [Leases and stalls](learn/job_lifecycle.md#leases-and-stalls)
    - <a id="closing-a-runner"></a>[Closing a runner](learn/job_lifecycle.md#closing-a-runner)
    - <a id="cancel-retry-rerun-and-remove"></a>[Cancel, retry, rerun and remove](learn/job_lifecycle.md#cancel-retry-rerun-and-remove)
    - <a id="retention"></a>[Retention](learn/job_lifecycle.md#retention)
    - <a id="example"></a>Example:
      [Watching the queue: stats and events](learn/job_lifecycle.md#watching-the-queue-stats-and-events)
- <a id="concurrency-and-rate-limits"></a>[Limits and fair share](learn/limits_and_fair_share.md): concurrency and rate
  limits, `fairShareWeight` and fair groups.
    - <a id="how-a-runner-shares-localmaxconcurrency"></a>[How a runner shares `localMaxConcurrency`](learn/limits_and_fair_share.md#how-a-runner-shares-localmaxconcurrency)
    - <a id="fair-groups"></a>[Fair groups](learn/limits_and_fair_share.md#fair-groups)
- <a id="schedules"></a>[Schedules](learn/schedules.md): timing, catch-up, changes, deploys and guarantees.
    - <a id="the-calls-of-sqlaneschedules"></a>[The calls of `sqlane.schedules`](learn/schedules.md#the-calls-of-sqlaneschedules)
    - <a id="who-fires-what"></a>[Who fires what](learn/schedules.md#who-fires-what)
    - <a id="jobs-added-by-a-schedule"></a>[Jobs added by a schedule](learn/schedules.md#jobs-added-by-a-schedule)
    - <a id="timing"></a>Timing: [Timing: cron or interval](learn/schedules.md#timing-cron-or-interval)
    - <a id="cron-syntax"></a>[Cron syntax](learn/schedules.md#cron-syntax)
    - <a id="time-zones-and-dst"></a>Time zones and DST:
      [Time zone (timezone) and daylight saving time](learn/schedules.md#time-zone-timezone-and-daylight-saving-time)
    - <a id="labels"></a>[Labels](learn/schedules.md#labels)
    - <a id="first-scheduled-time"></a>[First scheduled time](learn/schedules.md#first-scheduled-time)
    - <a id="on-time-late-and-catch-up"></a>[On time, late and catch-up](learn/schedules.md#on-time-late-and-catch-up)
    - <a id="changes"></a>Changes: [Change a schedule](learn/schedules.md#change-a-schedule)
    - <a id="concurrent-writers"></a>[Concurrent writers](learn/schedules.md#concurrent-writers)
    - <a id="pause-and-resume"></a>[Pause and resume](learn/schedules.md#pause-and-resume)
    - <a id="overlap"></a>[Overlap](learn/schedules.md#overlap)
    - <a id="jitter"></a>[Jitter](learn/schedules.md#jitter)
    - <a id="code-defined-and-database-defined-together"></a>[Code-defined and database-defined together](learn/schedules.md#code-defined-and-database-defined-together)
    - <a id="deploys"></a>[Deploys](learn/schedules.md#deploys)
    - <a id="failures-and-visibility"></a>[Failures and visibility](learn/schedules.md#failures-and-visibility)
    - <a id="bulk-sizes"></a>[Bulk sizes](learn/schedules.md#bulk-sizes)
    - <a id="the-database-clock"></a>[The database clock](learn/schedules.md#the-database-clock)
    - <a id="guarantees"></a>[Guarantees](learn/schedules.md#guarantees)
    - <a id="limits"></a>[Limits](learn/schedules.md#limits)
    - <a id="recipes"></a>Recipes: [the guides for schedules](learn/schedules.md#guides)
- <a id="replies-and-progress"></a>[Replies and progress](learn/replies_and_progress.md): reply lanes, pipelines and
  progress.

## Types

### `EnqueueResult`

What [`enqueue`](#sqlaneenqueue) returns, and [`enqueueMany`](#sqlaneenqueuemany) for each job, and
[`schedules.runNow`](#sqlaneschedulesrunnow). Exported from `@sqlane/core`.

<!-- check: signature -->

```ts
type EnqueueResult = { id: string; created: boolean };
```

| Field     | Type      | Description                                                                                                                |
| --------- | --------- | -------------------------------------------------------------------------------------------------------------------------- |
| `id`      | `string`  | The job id: `<lane>:<dedupeKey>`, a new ULID without a dedupe key, or `<lane>:schedule:<key>:run_now:<ULID>` for `runNow`. |
| `created` | `boolean` | `true` only when this call added the job.                                                                                  |

**A dedupe hit.** When a job with the id exists, in any status, nothing is added and `created` is `false`; the call's
settings, payload and `replyTo` are ignored, and the existing job keeps its own. The id is free again once the job is
removed or cleaned up (see [Retention](learn/job_lifecycle.md#retention)). In `enqueueMany`, the first job with a dedupe
key adds the job; later jobs with the same key get `created: false`. A `runNow` id has a new ULID, so its `created` is
always `true`.

### `JobRecord` and `JobError`

A `JobRecord` is a job as [`sqlane.jobs.get`](#sqlanejobsget) and [`sqlane.jobs.list`](#sqlanejobslist) read it. A
`JobError` is an error that sqlane wrote to a job. Both are exported from `@sqlane/core`.

**`JobRecord<P>`.** Every field is always present, except `payload`.

| Field                     | Type                                            | Description                                                             |
| ------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------- |
| `id`                      | `string`                                        | The full job id.                                                        |
| `lane`                    | `string`                                        | The name of the job's lane.                                             |
| `status`                  | `JobStatus`                                     | See [Job lifecycle](learn/job_lifecycle.md#job-states).                 |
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

- **`status`.** `blocked`: a limit of the job is full now. `pending`: it waits for its run time or for a worker; see
  [`blocked` or `pending`](learn/limits_and_fair_share.md#blocked-jobs). A cancelled job is `failed`. `JobStatus` gains
  members only in a major version.
- **`attemptsMade`.** A stall, a release by `runner.close` and a wait for rate limit quota add none. See
  [Attempts and retries](learn/job_lifecycle.md#retry-with-backoff).
- **`runAt`.** A `blocked` job, or one waiting after a global `RateLimitedError`, keeps its `runAt`.
- **`stuck`.** Its handler may still run; see [Timeout](learn/job_lifecycle.md#timeout).
- **`expiresAt`.** The job stays readable until cleanup deletes it; see [Retention](learn/job_lifecycle.md#retention).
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

<!-- check: fields of JobRecord -->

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

<!-- check: signature -->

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
const { jobs } = await sqlane.jobs.list({
    filter: { lane: sendEmail, status: ['blocked', 'pending'] },
});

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

<!-- check: signature -->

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
- See [Replies and progress](learn/replies_and_progress.md) for when a job replies and an example.

### `FailedJobPayload`

The payload of a failure job: when a job fails for good and its lane has a `failureLane`, sqlane adds a job with this
payload to that lane.

<!-- check: signature -->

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

- **When.** See [Attempts and retries](learn/job_lifecycle.md#retry-with-backoff). [`jobs.cancel`](#sqlanejobscancel)
  adds no failure job. A failure lane with its own `failureLane` makes [`defineLane`](#definelane) throw `ConfigError`.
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
export const buildReport = defineLane<{ reportId: string }>({
    name: 'build_report',
    failureLane: buildReportFailed,
});

export const reportFailure = defineHandler({
    lane: buildReportFailed,
    handler: async ({ payload: { job, error } }) => {
        const { reportId } = job.payload as { reportId: string };
        const failure = `failed at attempt ${job.attempt}: ${error.message}`;
        console.error(`report ${reportId} (job ${job.id}) ${failure}`);
    },
});
```

### `Hint`

A `Hint` lets sqlane wake the other processes as soon as a lane has work, not at their next poll (`pollInterval`,
default `'5s'`). Write it over a pub/sub service such as Redis, and pass it as the optional `createSqlane({ hint })`.

<!-- check: signature -->

```ts
type Hint = {
    publish(channel: string, message: string): Promise<void>;
    subscribe(channel: string, onMessage: (message: string) => void): Promise<() => Promise<void>>;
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
Each class below has its cause and what to do. [Troubleshooting](guides/troubleshooting.md) has the checks for the
errors whose cause takes a diagnosis.

Each method lists the errors it throws. Other database and driver errors pass through unchanged.

### `SqlaneError`

The base class of all the classes below; it extends `Error`.

| Field     | Type              | Description                                                                                                            |
| --------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `code`    | `SqlaneErrorCode` | Such as `'CONFIG'`. Each class has its literal code, such as `ConfigError`'s `'CONFIG'`.                               |
| `docsUrl` | `string`          | The entry of its class below, by its code: `'https://sqlane.com/api#lease_lost'` for `LEASE_LOST`. Not in the message. |
| `name`    | `string`          | Such as `'ConfigError'`.                                                                                               |
| `cause`   | `unknown`         | The cause passed to the constructor, if any.                                                                           |

`SqlaneErrorCode`, exported from `@sqlane/core`, is the union of the codes of the classes below. It may grow in a
minor release: keep a `default` branch when you switch on it. The constructor of `SqlaneError` takes a
`SqlaneErrorCode` too.

The options of the constructors are exported as `<Class>Options`: `SchemaNotReadyErrorOptions`,
`RateLimitedErrorOptions`, `IgnoredJobsErrorOptions`, `FatalJobErrorOptions`, `RetryJobErrorOptions`,
`InvalidScheduleErrorOptions`, `ScheduleAlreadyExistsErrorOptions`, `ScheduleNotFoundErrorOptions` and
`ScheduleDefinedInCodeErrorOptions`.

**Notes**

- **Checking an error.** Use `instanceof` with the exported class, or compare `code`; both work for every class. A
  `ClosedError` is also an `InvalidStateError`.
- **An unknown key** has one message form: `<call>: unknown <what>: <keys>`, such as `drain(): unknown params:
  deadline`, `pgAdapter: unknown options: prepared` or `schedules.create: unknown fields of a schedule: bogus`. In a
  field of `invalidFields`, the form is `has unknown fields: <keys>`. [`close`](#runnerclose) logs a warning instead:
  `sqlane: close(): unknown params: <keys>`.
- **Errors of a job.** `JobTimeoutError`, `ShutdownError` and `LeaseLostError` reach your handler as `signal.reason`.
  A job's `lastError` is a plain [`JobError`](#jobrecord-and-joberror): check its `name`.
- **In a reply.** A reply's `error` is a `JobError`: its `name` tells `JobCancelledError`, `JobRemovedError` and
  `InvalidResultError` apart from a handler's error.

**Example.** Map errors to HTTP statuses:

```ts
app.post('/exports', async (req, res) => {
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
    res.status(202).end();
});
```

### `ConfigError`

<a id="config"></a>Code `CONFIG`. A configuration to fix in code, or a database server that fails its check:

- an option of [`createSqlane`](#createsqlane), [`createRunner`](#createrunner), a definition,
  [`runner.mount`](#runnermount) or an adapter is invalid, or `createSqlane` or `unmount()` gets an argument that it
  does not take;
- a positional setup call (`createRunner(sqlane)`, `defineHandler(lane, fn)`, `defineSchedule(lane, options)`), whose
  message names the object form;
- a second runner for one sqlane instance;
- the database server fails its [check](adapters.md#the-dialect-and-the-server-check): dialect, version or `sql_mode`;
- tables under the prefix that sqlane did not create, in [`schema.drop`](#sqlaneschemadrop).

It is also the `error` of an `error` [event](#events) when a [backoff function](#a-backoff-function) returns an
invalid value, or when a database-defined schedule shadows a code-defined one.

**What to do.** Fix the option or the call that the message names. For the server check, see
[`ConfigError` at migrate or start](guides/troubleshooting.md#configerror-at-migrate-or-start-the-server-check).

### `InvalidParamsError`

<a id="invalid_params"></a>Code `INVALID_PARAMS`. An argument of a call that is not a setup call is invalid:
`enqueue`, `enqueueMany`, `forwardReply`, a method of `sqlane.jobs`, `.lanes`, `.schedules` or `.schema`, a runner's
`start`, `drain`, `pauseLocally`, `resumeLocally`, `getLaneStatus` or `getScheduleStatus`,
[`nextScheduledTimes`](#nextscheduledtimes) or [`backoffDelay`](#backoffdelay). This includes:

- a `connection` of the wrong kind, such as one that is not an EntityManager for
  [`mikroOrmAdapter`](adapters.md#mikroorm);
- an unknown key of the params, also one set to `undefined`;
- an argument after the params object, or any argument of a call that takes none, such as `lanes.stats()`.

`close` never throws for its params: it logs a warning.

**What to do.** Fix the argument that the message names. The method's Errors table lists each case.

### `PayloadTooLargeError`

<a id="payload_too_large"></a>Code `PAYLOAD_TOO_LARGE`. An enqueued payload's JSON exceeds `maxPayloadBytes`.

**What to do.** Store the large data in a table of yours and pass its id, or raise `maxPayloadBytes` of
[`createSqlane`](#createsqlane).

### `InvalidConcurrencyLimitError`

<a id="invalid_concurrency_limit"></a>Code `INVALID_CONCURRENCY_LIMIT`. A global concurrency limit or limit key is
invalid, or a job has more than 10 concurrency limit keys.

**What to do.** Fix the definition or the key that the message names; see
[`defineConcurrencyLimit`](#defineconcurrencylimit).

### `InvalidRateLimitError`

<a id="invalid_rate_limit"></a>Code `INVALID_RATE_LIMIT`. A global rate limit is invalid, a job has more than 10 limit
keys in all, or `new RateLimitedError()` gets invalid options or a message that is not a string.

**What to do.** Fix the definition or the options that the message names; see [`defineRateLimit`](#defineratelimit)
and [`RateLimitedError`](#ratelimitederror).

### `InvalidStateError`

<a id="invalid_state"></a>Code `INVALID_STATE`. A call that the lifecycle state of the sqlane instance or the runner
does not allow. The closed state is its subclass [`ClosedError`](#closederror). The cases:

- `start()`, `mount()` or `unmount()` during [`runner.drain`](#runnerdrain);
- `drain()` after `start()`, or during another drain;
- [`schema.rollback`](#sqlaneschemarollback) or [`drop`](#sqlaneschemadrop) while this instance's runner is started,
  starting or draining.

**What to do.** Change the order of the calls: a runner either drains (tests, scripts) or starts (workers).

### `ClosedError`

<a id="closed"></a>Code `CLOSED`. `start`, `drain` or `mount` after [`runner.close`](#runnerclose), or `createRunner`
or a schema change after [`sqlane.close`](#sqlaneclose). An `InvalidStateError`.

**What to do.** Close at shutdown only. To run jobs again, create a new sqlane instance and its runner.

### `SchemaNotReadyError`

<a id="schema_not_ready"></a>Code `SCHEMA_NOT_READY`. sqlane's own tables or recorded migrations are not what the call
needs. Its `reason` (`SchemaNotReadyReason`) tells which; it may grow in a minor release.

- `'missing_migrations'`: a table, column, index or required migration is missing.
  [`runner.start`](#runnerstart), [`drain`](#runnerdrain) and every call that reads or writes sqlane's tables throw
  it, with the driver's error as `cause`.
- `'unknown_migrations'`: a newer version migrated the database, and [`schema.rollback`](#sqlaneschemarollback) or
  [`drop`](#sqlaneschemadrop) cannot proceed without that version.

A table or column that a newer major dropped is `'missing_migrations'` too: the driver's error cannot tell "behind"
from "ahead". [`getMigrationStatus().unknownApplied`](#a-database-that-a-newer-version-migrated) can.

**What to do.** `'missing_migrations'`: run [`schema.migrate`](#sqlaneschemamigrate) at deploy, with the
`tablePrefix` of the app. `'unknown_migrations'`: run the call with the newer version. See
[`SchemaNotReadyError` at start or in a call](guides/troubleshooting.md#schemanotreadyerror-at-start-or-in-a-call).

### `DrainTimeoutError`

<a id="drain_timeout"></a>Code `DRAIN_TIMEOUT`. [`runner.drain`](#runnerdrain) passes its `timeout`.

**What to do.** Look for a handler that does not settle, or for handlers that keep adding due jobs. Raise `timeout`
if the jobs need longer.

### `MigrationLockTimeoutError`

<a id="migration_lock_timeout"></a>Code `MIGRATION_LOCK_TIMEOUT`. [`schema.migrate`](#sqlaneschemamigrate),
[`rollback`](#sqlaneschemarollback) or [`drop`](#sqlaneschemadrop) waits past `lockTimeout` for its lock.

**What to do.** Find the process that holds the lock; see
[`MigrationLockTimeoutError` at migrate, rollback or drop](guides/troubleshooting.md#migrationlocktimeouterror-at-migrate-rollback-or-drop).

### `IgnoredJobsError`

<a id="ignored_jobs"></a>Code `IGNORED_JOBS`. A [bulk `sqlane.jobs` method](#sqlanejobsretry-rerun-cancel-and-remove)
with `ifIgnored: 'throw'` would ignore some ids; nothing changes. `ignoredJobs` holds the jobs the call would have
ignored, as its result lists them.

**What to do.** Read `ignoredJobs`, then call again without those ids, or with `ifIgnored: 'report'`.

### `JobTimeoutError`

<a id="job_timeout"></a>Code `JOB_TIMEOUT`. An attempt passes the lane's `timeout`: sqlane aborts the
[`signal`](#the-handler-context) with it and fails the attempt.

**What to do.** Pass `signal` to the handler's I/O, so the handler ends at the timeout. Raise the lane's `timeout` if
the work needs longer. See
[Jobs are stuck past their timeout](guides/troubleshooting.md#jobs-are-stuck-past-their-timeout).

### `ShutdownError`

<a id="shutdown"></a>Code `SHUTDOWN`. [`runner.close`](#runnerclose) reaches its deadline with the handler running:
sqlane aborts its `signal` with it.

**What to do.** Pass `signal` to the handler's I/O. Set `deadline` and `exitsBy` to fit your platform's grace period.

### `LeaseLostError`

<a id="lease_lost"></a>Code `LEASE_LOST`. The runner cannot renew the lease in time: sqlane aborts the handler's
`signal` with it. [`forwardReply()`](#forwardreply) rejects with it when the run no longer owns its job.

**What to do.** See
[`LeaseLostError` or `StalledError` in the logs](guides/troubleshooting.md#leaselosterror-or-stallederror-in-the-logs).

### `MissingPayloadError`

<a id="missing_payload"></a>Code `MISSING_PAYLOAD`. The job's payload is missing, such as after a manual change of the
tables: the job fails for good.

**What to do.** Enqueue the job again. Delete sqlane's rows only through [`jobs.remove`](#sqlanejobsremove).

### `JobCancelledError`

<a id="job_cancelled"></a>Code `JOB_CANCELLED`. The `lastError` of a job that [`jobs.cancel`](#sqlanejobscancel)
cancelled.

**What to do.** Nothing: it marks a cancelled job. Throwing it in a handler is an ordinary failure: the job is retried
or fails as usual.

### `JobRemovedError`

<a id="job_removed"></a>Code `JOB_REMOVED`. The reply error of a waiting job that [`jobs.remove`](#sqlanejobsremove)
deleted.

**What to do.** Nothing: it marks a removed job in a reply. Throwing it in a handler is an ordinary failure.

### `InvalidResultError`

<a id="invalid_result"></a>Code `INVALID_RESULT`. For a job with a reply address: a handler's return value is not
JSON, or is larger than `maxPayloadBytes`, or is a `ForwardedReply` that this run did not make. The job completes, and
replies this error. See [How a handler ends](#how-a-handler-ends).

**What to do.** Return a JSON value within `maxPayloadBytes`. Throwing it in a handler is an ordinary failure.

### `FatalJobError`

<a id="fatal_job"></a>Code `FATAL_JOB`. Thrown by your handler to fail the job at once. `details` holds the structured
data, as given. See [How a handler ends](#how-a-handler-ends).

**What to do.** Read the job's `lastError`. Once you fixed the cause, [`jobs.retry`](#sqlanejobsretry) runs it again.

### `RetryJobError`

<a id="retry_job"></a>Code `RETRY_JOB`. Thrown by your handler to retry after its own `delay` instead of the backoff.
`delay` is the wait before the next attempt. See [How a handler ends](#how-a-handler-ends).

**What to do.** Nothing: the job retries while attempts are left.

### `InvalidScheduleError`

<a id="invalid_schedule"></a>Code `INVALID_SCHEDULE`. A schedule item of a
[`sqlane.schedules` write](#sqlaneschedulescreate-and-createmany) is invalid, or a timing of
[`nextScheduledTimes`](#nextscheduledtimes). `invalidFields` lists each problem: `{ itemIndex, key, field, message }[]`.

**What to do.** Fix the fields that `invalidFields` names.

### `ScheduleAlreadyExistsError`

<a id="schedule_already_exists"></a>Code `SCHEDULE_ALREADY_EXISTS`.
[`schedules.create`](#sqlaneschedulescreate-and-createmany) with `ifExists: 'throw'` found keys. Nothing written.
`schedules` lists them: `{ lane, key, definedIn }[]`.

**What to do.** Use [`schedules.upsert`](#sqlaneschedulesupsert-and-upsertmany) to write them anyway, or
`ifExists: 'keep'` to keep the stored ones.

### `ScheduleNotFoundError`

<a id="schedule_not_found"></a>Code `SCHEDULE_NOT_FOUND`.
[`schedules.update`](#sqlaneschedulesupdate-and-updatemany), `pause`, `resume` or `remove` with
`ifNotFound: 'throw'`, or `runNow`, found no schedule with a key. Nothing written. `schedules` lists the keys:
`{ lane, key }[]`.

**What to do.** Check the lane and key, or pass `ifNotFound: 'report'`.

### `ScheduleDefinedInCodeError`

<a id="schedule_defined_in_code"></a>Code `SCHEDULE_DEFINED_IN_CODE`. `schedules.upsert` or `update` of a key of a
code-defined schedule, or `remove` of one without `allowCodeDefined`. Nothing written. `schedules` lists the keys:
`{ lane, key }[]`.

**What to do.** Change a code-defined schedule in its [`defineSchedule`](#defineschedule). To remove its row, pass
`allowCodeDefined`.

### `RateLimitedError`

<a id="rate_limited"></a>Code `RATE_LIMITED`. Thrown by your handler when the other side limits the rate: the job
waits for its rate limit, using no attempt. `new RateLimitedError(message, { retryAfter, limit?, cause? })`, or
without the `message`. `limit` and `retryAfter` are the rate limit the handler named, if any, and the wait it asked
for. See [How a handler ends](#how-a-handler-ends).

**What to do.** Nothing: the job runs again once its rate limit allows it. If it waits long, see
[Jobs stay blocked](guides/troubleshooting.md#jobs-stay-blocked).

## Events

sqlane reports what happens to jobs and schedules through the `onEvent` option of [`createSqlane`](#createsqlane).

<!-- check: fields of SqlaneOptions<C> -->

```ts
onEvent?: (event: SqlaneEvent) => void
```

`onEvent` gets the events of the instance (`cancelled`, `error`, also without a runner) and of its runners. Switch on
`type`. `SqlaneEvent` is exported from `@sqlane/core`, and so is `JobEvent`: the events of a job, with the common fields
below.

**Common fields.** Every event but `error`, `schedule_fired` and `schedule_job_not_added` has these fields; those
have only their own.

| Field       | Type                  | Description                                                                                  |
| ----------- | --------------------- | -------------------------------------------------------------------------------------------- |
| `jobId`     | `string`              | The job id.                                                                                  |
| `lane`      | `string`              | The job's lane.                                                                              |
| `attempt`   | `number`              | From 1; after a stall, that of the stalled run.                                              |
| `fairGroup` | `string \| null`      | The [fair group](learn/limits_and_fair_share.md#fair-groups), or `null`; not on `cancelled`. |
| `schedule`  | `JobSchedule \| null` | The schedule that added the job, as `job.schedule`, or `null`.                               |

**Event types**

| `type`                   | Other fields                                                       | When                                                                            |
| ------------------------ | ------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| `claimed`                | `runAt`, `enqueuedAt`, `startedAt` (`Date`)                        | The handler starts.                                                             |
| `completed`              | `durationMs`                                                       | The handler returned.                                                           |
| `retried`                | `durationMs`, `delayMs`, `error`                                   | The attempt failed; the job runs again after `delayMs`.                         |
| `failed`                 | `durationMs`, `error`, `failedJobsInARow`                          | The job failed for good.                                                        |
| `rate_limited`           | `durationMs`, `limit`, `key`, `scope`, `retryAt`, `error`          | The handler threw a `RateLimitedError`; the job waits.                          |
| `timed_out`              | `durationMs`                                                       | The attempt passed `timeout`; `signal` aborted.                                 |
| `stalled`                | `delayMs`                                                          | The job's lease ran out, and this instance's runner made the job pending again. |
| `released`               | none                                                               | [`runner.close`](#runnerclose) in `'release'` mode gave the job back.           |
| `lease_lost`             | none                                                               | The lease was not renewed; `signal` aborted.                                    |
| `failure_job_not_added`  | `failureLane`, `error`                                             | The database refused the job's failure job.                                     |
| `reply_not_added`        | `replyLane`, `error`                                               | The database refused the job's [reply job](learn/replies_and_progress.md).      |
| `cancelled`              | none                                                               | [`jobs.cancel`](#sqlanejobscancel) committed its own transaction.               |
| `schedule_fired`         | `lane`, `scheduleKey`, `scheduledAt`, `late`, `jobId`              | This process handled a due scheduled time.                                      |
| `schedule_job_not_added` | `lane`, `scheduleKey`, `scheduledAt`, `failedTriesInARow`, `error` | sqlane refused the job of a scheduled time; this process tries again.           |
| `error`                  | `operation`, `error`                                               | An internal operation failed.                                                   |

**Fields**

- `durationMs` and `delayMs` (`number`, ms): the handler's run time; the wait from the event until the job is due.
  For `retried`, the wait for the next attempt. For `stalled`, the wait for the next run, which uses no attempt; `0`
  for a job past its `maxStalls`, which fails at its next claim.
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

sqlane also logs each `error` event through its `logger`, at the level of the Log column. Most of these messages read
`sqlane: <operation> failed`. An operation that runs again on its own needs you only when it keeps failing.

| `operation`                    | Log     | When                                                                                                                                                                                                                                                            | What to do                                                                                                                  |
| ------------------------------ | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `after_commit`                 | `warn`  | The work after the commit of a write failed: the wake, the hint or the unblock after an enqueue, a bulk jobs call, a schedules write, or a global pause or resume.                                                                                              | Nothing: runners find the jobs at their next poll. If it repeats, check the `hint`.                                         |
| `backoff`                      | `warn`  | A [backoff function](#a-backoff-function) threw or returned a value that is not a duration; the job retries after the default backoff.                                                                                                                          | Fix the function: the `error` names the lane, the job and the value.                                                        |
| `delete_expired_jobs`          | `error` | The deletion of [expired jobs](learn/job_lifecycle.md#retention) failed; it runs again at its next interval.                                                                                                                                                    | If it repeats, check the database: finished jobs stay until a deletion succeeds.                                            |
| `dispatch`                     | `error` | A claim turn of the runner failed; the next turn tries again.                                                                                                                                                                                                   | If it repeats, check the database and the queue's pool: this process starts no job.                                         |
| `drain`                        | `error` | A claim round of [`drain()`](#runnerdrain) lost a race (a deadlock); the next round does the work again.                                                                                                                                                        | Nothing.                                                                                                                    |
| `error_details`                | `warn`  | A `FatalJobError`'s `details` is not JSON or larger than 16 KiB; dropped.                                                                                                                                                                                       | Pass JSON details of at most 16 KiB.                                                                                        |
| `failure_job`                  | `error` | The database refused the failure job of a failed job; a `failure_job_not_added` event comes too.                                                                                                                                                                | Read the `error`. The failed job keeps its `lastError`: add the failure job yourself if you need it.                        |
| `fold_schedule_ends`           | `error` | Recording the ends of the jobs of schedules failed; it is tried again soon.                                                                                                                                                                                     | If it repeats, check the database: `lastJob` and `failedJobsInARow` lag.                                                    |
| `hint_listen`                  | `error` | `Hint.subscribe` rejected at `start()`; the runner starts and polls.                                                                                                                                                                                            | Fix the hint service, then restart the process: until then, it finds jobs at each poll.                                     |
| `hint_message`                 | `warn`  | Code that ran on a message of the [`hint`](#hint) threw.                                                                                                                                                                                                        | Report it as a bug, with the `error`.                                                                                       |
| `hint_publish`                 | `warn`  | `Hint.publish` rejected.                                                                                                                                                                                                                                        | Check the hint service: other processes find the jobs at their next poll.                                                   |
| `hint_unsubscribe`             | `warn`  | The unsubscribe function of the hint rejected.                                                                                                                                                                                                                  | Check your `Hint.subscribe`'s unsubscribe function.                                                                         |
| `mark_timed_out`               | `error` | Writing the timeout of an attempt failed.                                                                                                                                                                                                                       | Nothing: the attempt still fails, but `stuck` does not count it.                                                            |
| `progress_value`               | `warn`  | `setProgress()` got a value that is not JSON or too large; dropped.                                                                                                                                                                                             | Pass JSON within `maxProgressBytes`.                                                                                        |
| `progress_write`               | `error` | A runner failed to write progress; it tries again at the next interval.                                                                                                                                                                                         | If it repeats, check the database.                                                                                          |
| `read_payloads`                | `error` | Reading the payloads of claimed jobs failed; the jobs are released.                                                                                                                                                                                             | If it repeats, check the database.                                                                                          |
| `recover_stale_jobs`           | `error` | The recovery of [stalled](learn/job_lifecycle.md#leases-and-stalls) jobs failed; it runs again at its next interval.                                                                                                                                            | If it repeats, check the database: stalled jobs stay `running` until a recovery succeeds.                                   |
| `release`                      | `error` | Releasing claimed jobs failed: after `read_payloads`, or at [`runner.close`](#runnerclose).                                                                                                                                                                     | Nothing: the jobs stall, and run again after their lease.                                                                   |
| `renew_leases`                 | `error` | Renewing the leases of running jobs failed or took too long.                                                                                                                                                                                                    | See [`LeaseLostError` or `StalledError` in the logs](guides/troubleshooting.md#leaselosterror-or-stallederror-in-the-logs). |
| `reply_job`                    | `warn`  | The database refused a reply job; a `reply_not_added` event comes too.                                                                                                                                                                                          | Read the `error`; the client gets no reply for this end.                                                                    |
| `resume`                       | `warn`  | The unblock or the wake after [`lanes.resumeGlobally`](#sqlanelanespauseglobally-and-resumeglobally) failed.                                                                                                                                                    | Nothing: the stall recovery of a runner unblocks the jobs.                                                                  |
| `run_job`                      | `error` | An unexpected error while running a job, outside the handler's own result.                                                                                                                                                                                      | Report it as a bug, with the `error`.                                                                                       |
| `schedule_defined_in_database` | `error` | A mounted schedule's lane and key belong to a database-defined schedule: the runner does not fire it.                                                                                                                                                           | Remove one of the two: the `defineSchedule` from the mount, or the row with [`schedules.remove`](#sqlaneschedulesremove).   |
| `schedule_fire`                | `error` | A runner failed to register or fire its schedules (a database error); it retries with a backoff. A job that sqlane refuses is a `schedule_job_not_added` event instead.                                                                                         | If it repeats, check the database. See [Schedules do not fire](guides/troubleshooting.md#schedules-do-not-fire).            |
| `server_check`                 | `error` | The [server check](adapters.md#the-dialect-and-the-server-check) of `start()` could not run (the database is down) and runs again before the first claim; or it failed then, with a `ConfigError` or a `SchemaNotReadyError` (once; the runner claims nothing). | Page on it. See [Jobs stay pending and never run](guides/troubleshooting.md#jobs-stay-pending-and-never-run).               |
| `start_job`                    | `error` | Internal invariant: one claim returned a job twice; it runs once.                                                                                                                                                                                               | Report it as a bug, with the `error`.                                                                                       |
| `unblock`                      | `error` | Unblocking the jobs that waited on a key of a global limit failed.                                                                                                                                                                                              | Nothing: the stall recovery of a runner unblocks them. If it repeats, check the database.                                   |
| `write_result`                 | `error` | A runner failed to write a run's end (it retries for 10 minutes), or a `forwardReply` did not settle in time.                                                                                                                                                   | Check the database. If the write never succeeds, the job stalls and runs again.                                             |

**Notes**

- **Keep `onEvent` fast.** sqlane calls it synchronously; if it throws, sqlane logs the error and goes on.
- **Stalls.** A job past its `maxStalls` emits `claimed`, then `failed` with `durationMs` `0` and an `error` named
  `'StalledError'`. See [Stalls](learn/job_lifecycle.md#leases-and-stalls).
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
        if (event.type === 'completed' && event.durationMs > 10_000) {
            console.warn(`slow job ${event.jobId}`);
        }
        if (event.type === 'lease_lost') console.error(`lost the lease of job ${event.jobId}`);
    },
});
```

## Adapters

An adapter connects sqlane to your database library. Create one over the queue's own pool and pass it as
`createSqlane({ adapter })`. [`adapters.md`](adapters.md) has the details and an example for each library.

| Library     | Import                             | Factory                                                     | Takes                                              |
| ----------- | ---------------------------------- | ----------------------------------------------------------- | -------------------------------------------------- |
| mysql2      | `@sqlane/core/adapter-mysql2`      | [`mysql2Adapter(pool, options)`](#mysql2adapter)            | A `mysql2/promise` `Pool` (MySQL, MariaDB).        |
| pg          | `@sqlane/core/adapter-pg`          | [`pgAdapter(pool, options)`](#pgadapter)                    | A `pg` `Pool`.                                     |
| postgres.js | `@sqlane/core/adapter-postgres-js` | [`postgresJsAdapter(sql, options)`](#postgresjsadapter)     | The `sql` from `postgres(…)`.                      |
| Knex        | `@sqlane/core/adapter-knex`        | [`knexAdapter(knex, options)`](#knexadapter)                | Knex with the `mysql2`, `mariadb` or `pg` client.  |
| Kysely      | `@sqlane/core/adapter-kysely`      | [`kyselyAdapter(db, options)`](#kyselyadapter)              | A `Kysely` instance.                               |
| Drizzle     | `@sqlane/core/adapter-drizzle`     | [`drizzleAdapter(db, options)`](#drizzleadapter)            | Drizzle over mysql2, node-postgres or postgres.js. |
| Prisma      | `@sqlane/core/adapter-prisma`      | [`prismaAdapter(prisma, options)`](#prismaadapter)          | A Prisma client.                                   |
| Sequelize   | `@sqlane/core/adapter-sequelize`   | [`sequelizeAdapter(sequelize, options)`](#sequelizeadapter) | A Sequelize instance.                              |
| TypeORM     | `@sqlane/core/adapter-typeorm`     | [`typeOrmAdapter(dataSource, options)`](#typeormadapter)    | An initialized `DataSource`.                       |
| MikroORM    | `@sqlane/core/adapter-mikro-orm`   | [`mikroOrmAdapter(em, options)`](#mikroormadapter)          | The `EntityManager` of a MikroORM instance.        |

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
  [Two pools](learn/lanes_enqueue_and_runners.md#two-pools).
- **What `enqueue` takes.** See [`sqlane.enqueue`](#sqlaneenqueue) and
  [What `enqueue` accepts](learn/lanes_enqueue_and_runners.md#what-enqueue-accepts).
- **`notify`.** Not together with a [`hint`](#hint): `createSqlane` throws `ConfigError`.
- **`prepare`.** Set it to `false` behind a transaction-mode pooler without prepared statements, such as PgBouncer
  before 1.21.
- **postgres.js.** The factory throws `ConfigError` when the queue's `sql` transforms results.

**Example**

```ts
import { Pool } from 'pg';
import { createSqlane } from '@sqlane/core';
import { pgAdapter } from '@sqlane/core/adapter-pg';

// The queue's own pool
const queuePool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
const sqlane = createSqlane({
    adapter: pgAdapter(queuePool, { dialect: 'postgres', notify: true }),
});
```

### `mysql2Adapter`

<!-- check: signature -->

```ts
import type { Pool } from 'mysql2/promise';
import type { Mysql2AdapterOptions, Mysql2Connection } from '@sqlane/core/adapter-mysql2';

mysql2Adapter(pool: Pool, options: Mysql2AdapterOptions): Adapter<Mysql2Connection>
```

A `mysql2/promise` pool, on MySQL or MariaDB. `enqueue` takes a pool or a connection. See [mysql2](adapters.md#mysql2).

### `pgAdapter`

<!-- check: signature -->

```ts
import type { Pool } from 'pg';
import type { PgAdapterOptions, PgConnection } from '@sqlane/core/adapter-pg';

pgAdapter(pool: Pool, options: PgAdapterOptions): Adapter<PgConnection>
```

A `pg` pool. `enqueue` takes a pool, a pool client or a client. See [pg](adapters.md#pg).

### `postgresJsAdapter`

<!-- check: signature -->

```ts
import type {
    PostgresJsAdapterOptions,
    PostgresJsConnection,
    PostgresJsSql,
} from '@sqlane/core/adapter-postgres-js';

postgresJsAdapter(
    sql: PostgresJsSql,
    options: PostgresJsAdapterOptions,
): Adapter<PostgresJsConnection>
```

The `sql` of `postgres(…)`. `enqueue` takes it, or the `sql` of `sql.begin`. See [postgres.js](adapters.md#postgresjs).

### `knexAdapter`

<!-- check: signature -->

```ts
import type { Knex, KnexAdapterOptions, KnexConnection } from '@sqlane/core/adapter-knex';

knexAdapter(knex: Knex, options: KnexAdapterOptions): Adapter<KnexConnection>
```

Knex with the `mysql2`, `mariadb` or `pg` client. `enqueue` takes it, or a transaction. See [Knex](adapters.md#knex).

### `kyselyAdapter`

<!-- check: signature -->

```ts
import type { Kysely, KyselyAdapterOptions, KyselyConnection } from '@sqlane/core/adapter-kysely';

kyselyAdapter(db: Kysely, options: KyselyAdapterOptions): Adapter<KyselyConnection>
```

A `Kysely` instance. `enqueue` takes it, or a transaction. See [Kysely](adapters.md#kysely).

### `drizzleAdapter`

<!-- check: signature -->

```ts
import type {
    DrizzleAdapterOptions,
    DrizzleConnection,
    DrizzleDatabase,
} from '@sqlane/core/adapter-drizzle';

drizzleAdapter(db: DrizzleDatabase, options: DrizzleAdapterOptions): Adapter<DrizzleConnection>
```

Drizzle over mysql2, node-postgres or postgres.js. `enqueue` takes the database, or a transaction. See [Drizzle](adapters.md#drizzle).

### `prismaAdapter`

<!-- check: signature -->

```ts
import type {
    PrismaAdapterOptions,
    PrismaClientLike,
    PrismaConnection,
} from '@sqlane/core/adapter-prisma';

prismaAdapter(prisma: PrismaClientLike, options: PrismaAdapterOptions): Adapter<PrismaConnection>
```

A Prisma client. `enqueue` takes a client, or the client of an interactive transaction. See [Prisma](adapters.md#prisma).

### `sequelizeAdapter`

<!-- check: signature -->

```ts
import type {
    SequelizeAdapterOptions,
    SequelizeConnection,
    SequelizeLike,
} from '@sqlane/core/adapter-sequelize';

sequelizeAdapter(
    sequelize: SequelizeLike,
    options: SequelizeAdapterOptions,
): Adapter<SequelizeConnection>
```

A Sequelize instance. `enqueue` takes it, or a transaction. See [Sequelize](adapters.md#sequelize).

### `typeOrmAdapter`

<!-- check: signature -->

```ts
import type { DataSource } from 'typeorm';
import type { TypeOrmAdapterOptions, TypeOrmConnection } from '@sqlane/core/adapter-typeorm';

typeOrmAdapter(dataSource: DataSource, options: TypeOrmAdapterOptions): Adapter<TypeOrmConnection>
```

An initialized `DataSource`. `enqueue` takes it, or the `EntityManager` of a transaction. See [TypeORM](adapters.md#typeorm).

### `mikroOrmAdapter`

<!-- check: signature -->

```ts
import type {
    EntityManagerLike,
    MikroOrmAdapterOptions,
    MikroOrmConnection,
} from '@sqlane/core/adapter-mikro-orm';

mikroOrmAdapter(em: EntityManagerLike, options: MikroOrmAdapterOptions): Adapter<MikroOrmConnection>
```

The `EntityManager` of a MikroORM instance. `enqueue` takes it, or the one of a transaction. See [MikroORM](adapters.md#mikroorm).
