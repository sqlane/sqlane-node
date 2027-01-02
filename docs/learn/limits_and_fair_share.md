# Limits and fair share

One busy lane, one large customer or one strict API can hold up the rest of your jobs. sqlane has three tools against
it: concurrency and rate limits, the share of a runner between lanes, and fair groups inside a lane. The last section
helps you choose between fair groups and keyed limits.

**Conventions.** The examples use names that they do not define: `db` is your app's Drizzle database, `tx` a
transaction of it, `sqlane` your sqlane instance and `queuePool` its own pool.
[The examples' vocabulary](../check/global.d.ts) declares each of them.

## Local or global limits

A concurrency limit caps how many jobs run at once; a rate limit, how many start per period. See
[`defineConcurrencyLimit`](../api.md#defineconcurrencylimit) and [`defineRateLimit`](../api.md#defineratelimit).

A limit counts in one runner or in all processes:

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

> [!IMPORTANT]
> A lane with `globalConcurrencyLimits` needs a `timeout`, in its definition or in `createSqlane({ defaults })`.
> Without one, `runner.mount()` throws `ConfigError`.

## Limit keys

**Settings fixed at enqueue.** sqlane copies each global limit key with its `max` (and `per`, `burst` and `cost` for a
rate limit) into the job, so a changed limit applies only to later enqueues. A local limit comes from the running
runner's handler.

**At most 10 limit keys per job**, global concurrency and rate together. The same limit key twice counts once. More
than 10 concurrency limit keys reject the enqueue with `InvalidConcurrencyLimitError`; more than 10 in all, with
`InvalidRateLimitError`.

**Example.** One sync per customer at a time, and at most 5000 GitHub calls per hour per token:

```ts [sync_customer.ts]
const perCustomer = defineConcurrencyLimit({ name: 'sync_per_customer', max: 1 });
export const githubApi = defineRateLimit({ name: 'github_api', max: 5000, per: '1h' });

export const syncCustomer = defineLane<{ customerId: number, tokenId: string }>({
    name: 'sync_customer',
    timeout: '10m',
    globalConcurrencyLimits: ({ payload }) => [perCustomer.key(payload.customerId)],
    globalRateLimits: ({ payload }) => [githubApi.key(payload.tokenId)],
});
```

## Blocked jobs

A due job becomes `blocked` when one of its global limit keys has no room or quota left. `JobRecord.blockedOn` names
that limit key: its `limit` and `key`, `{ type: 'concurrency', limit: 'order', key: '42' }` for `order.key(42)`.

- Waiting uses no attempt. The job becomes `pending` when its limit key has room again.
- It keeps its `runAt`: blocked jobs of one limit key leave in `runAt` order, and on a rate limit key a new job waits
  behind an older blocked one. In a lane with a `fairGroup`, the groups take turns instead: see
  [Fair groups with global limits](#fair-groups-with-global-limits).
- [`sqlane.jobs.keyStats`](../api.md#sqlanejobskeystats) shows the limit keys with blocked jobs.

**After a stall or a close.** A stalled run keeps its concurrency slot for one more
[`leaseDuration`](../api.md#createsqlane) after its recovery; after
`runner.close({ mode: 'release' })`, until `exitsBy`. The next job of that limit key may wait. `jobs.keyStats` shows
these slots as `lingering`.

## Rate limits: the spacing of starts

A rate limit starts one job every `per / max`. After a quiet time, up to `burst` jobs may start at once. Any period of
length `per` sees at most `max + burst − 1` starts.

| Limit                               | Starts                                                                                |
| ----------------------------------- | ------------------------------------------------------------------------------------- |
| `{ max: 10, per: '1s' }`            | One every 100 ms.                                                                     |
| `{ max: 10, per: '1s', burst: 10 }` | Up to 10 at once after a quiet time, then one every 100 ms; at most 19 in one second. |

A job with cost `n` takes the quota of `n` starts. Every start takes quota, also a retry or a run after a stall, and a
run that fails at once gets nothing back.

**A worked timeline.** `{ max: 10, per: '1s', burst: 3 }`, after a quiet time, with 20 due jobs at 0 ms:

| Time            | Starts | Why                                       |
| --------------- | ------ | ----------------------------------------- |
| 0 ms            | 3      | The burst.                                |
| 100 ms          | 1      | Then one every `per / max`: 100 ms.       |
| 200 ms – 900 ms | 1 each |                                           |
| 0 ms – 999 ms   | 12     | `max + burst − 1`: the most in one `per`. |
| 1000 ms         | 1      | One every 100 ms, until the jobs run out. |

The jobs that wait meanwhile are `blocked` on a global limit, and `pending` on a local one.

## When the other side limits the rate

A handler throws `RateLimitedError` when the other side limits the rate, such as on HTTP 429:

```ts
import { githubApi, syncCustomer } from './sync_customer.js';

export const syncCustomerHandler = defineHandler({
    lane: syncCustomer,
    handler: async ({ payload, signal }) => {
        const url = `https://api.github.com/user?customer=${payload.customerId}`;
        const response = await fetch(url, { signal });
        if (response.status === 429) {
            const limit = githubApi.key(payload.tokenId);
            throw new RateLimitedError({ limit, retryAfter: '30s' });
        }
    },
});
```

On a global limit key the job becomes `blocked`; on a local limit, `pending`. Neither uses an attempt. See
[How a handler ends](../api.md#how-a-handler-ends) for the options and other cases.

## How a runner shares `localMaxConcurrency`

A runner runs at most `localMaxConcurrency` handlers at once (default 10), shared between lanes by each handler's
`fairShareWeight`, so a busy lane cannot starve the others.

**Rules**

- **The lowest share first.** The next job to start comes from the lane with the lowest
  `running / fairShareWeight`, where `running` counts the lane's jobs that run in this runner.
- **`fairShareWeight`.** A [`defineHandler`](../api.md#definehandler) option: an integer from 1 to 1000, default 1.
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
[`runner.getLaneStatus({ lane })`](../api.md#runnergetlanestatus-and-getschedulestatus) shows `running`.

**Example.** Payments get five times the capacity of reports, and reports still progress:

```ts
const runner = createRunner({ sqlane, localMaxConcurrency: 12 });

runner.mount([
    defineHandler({ lane: chargeCard, handler: chargeCardHandler, fairShareWeight: 5 }),
    defineHandler({ lane: buildReport, handler: buildReportHandler }),
]);
```

With both lanes busy, 10 payments and 2 reports run.

## Fair groups

A fair group splits one lane between its users, such as customers, so one large backlog does not delay the others.

**Rules**

- **Setting the group.** The lane's [`fairGroup`](../api.md#definelane) function returns each job's group at enqueue.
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
- **With global limits,** the groups take turns across all processes. See
  [Fair groups with global limits](#fair-groups-with-global-limits).
- **Dedupe keys** are unique per lane, not per group: include the group when two groups may share a value.

`job.fairGroup` in a [handler](../api.md#the-handler-context) and the [events](../api.md#events) carry the group.
[`runner.getLaneStatus({ lane })`](../api.md#runnergetlanestatus-and-getschedulestatus) shows
`claimsByFairGroup: true`; [`lanes.fairGroupStats`](../api.md#sqlanelanesfairgroupstats) shows each group's backlog.

**Example.** A customer with 100,000 due emails does not hold back a customer with 2:

```ts
export const sendEmail = defineLane<{ customerId: string, to: string }>({
    name: 'send_email',
    fairGroup: ({ payload }) => payload.customerId,
});
```

## Fair groups with global limits

A lane can use both. The global limits decide how many jobs run at once, or start per period. The fair groups decide
whose job starts next.

**Example.** An email provider accepts 10 sends at once. Each customer may use at most 3 of them:

```ts
const provider = defineConcurrencyLimit({ name: 'email_provider', max: 10 });
const perCustomer = defineConcurrencyLimit({ name: 'emails_per_customer', max: 3 });

export const sendCampaignEmail = defineLane<{ customerId: string, to: string }>({
    name: 'send_campaign_email',
    timeout: '1m',
    fairGroup: ({ payload }) => payload.customerId,
    globalConcurrencyLimits: ({ payload }) => [provider, perCustomer.key(payload.customerId)],
});
```

A customer with 100,000 emails does not hold back a customer with 2.

- **Turns.** Groups that wait for the same limit key, such as `provider`, take turns across all processes.
- **Order.** Within a group, jobs start in order of their run time. A later job may start first when the earlier one
  waits for a limit key that the later one does not need.
- **Several lanes.** Lanes that share a limit key take turns too, if each has a `fairGroup`.
- **Several busy limits.** A job starts only when all its limits have room at the same time. If they are almost always
  full, it can wait for minutes. Split the work into two jobs with one limit each.

## Fair groups or keyed limits?

Both keep one customer from holding back the others. A fair group takes turns; a keyed global limit sets a cap.

| Aspect             | Fair group                                      | Keyed global limit                                                               |
| ------------------ | ----------------------------------------------- | -------------------------------------------------------------------------------- |
| Declared with      | `fairGroup` on the lane                         | `perCustomer.key(customerId)` in `globalConcurrencyLimits` or `globalRateLimits` |
| What it does       | Takes turns between the due groups of the lane. | Caps the running jobs, or the starts per period, of each limit key.              |
| Counted by         | each runner, in memory                          | all processes, in the database                                                   |
| One customer alone | Uses the lane's whole share.                    | Stays at its cap, even with free runners.                                        |
| A job that waits   | stays `pending`                                 | becomes `blocked`                                                                |
| Needs              | nothing more                                    | a `timeout` on the lane, for a concurrency limit                                 |

- **Choose a fair group** when customers must not wait behind each other's backlogs, and a customer alone may use all
  the capacity.
- **Choose a keyed limit** when a customer or an API token must stay under a number, across all processes.
- **Choose both** when customers must take turns and a limit must hold, such as the limit of a provider that all
  customers share. See [Fair groups with global limits](#fair-groups-with-global-limits).
