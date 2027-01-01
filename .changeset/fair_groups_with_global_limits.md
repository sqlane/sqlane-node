---
'@sqlane/core': minor
---

A lane can now have a `fairGroup` and global limits together. Customers take turns, and the limits hold in all processes:

```ts
const provider = defineConcurrencyLimit({ name: 'email_provider', max: 10 });

const sendEmail = defineLane<{ customerId: string, to: string }>({
    name: 'send_email',
    timeout: '1m',
    fairGroup: ({ payload }) => payload.customerId,
    globalConcurrencyLimits: () => [provider],
});
```

At most 10 emails go out at once. A customer with 100,000 emails does not hold back a customer with 2. Until now,
`defineLane` refused the two options together. See
[Fair groups with global limits](https://node.sqlane.com/learn/limits-and-fair-share#fair-groups-with-global-limits), also
for the known limits.

- **Migration `0015_limit_turns`.** Only such a lane needs it; all other lanes run with or without it. On a big PostgreSQL
  table, build its two indexes first: the migration blocks writes while it builds them.
- **Deploy order:** run `schema.migrate()`, then start the new workers, then deploy the code that enqueues. See
  [the steps, and the way back](https://node.sqlane.com/migrations/12#upgrade-to-use-fair-groups-with-global-limits).
- **Status.** A waiting job of such a lane is `blocked` while one of its limits is full, and `pending` while it waits for a
  worker. In your own SQL on sqlane's tables, its `status` column does not say this: use `sqlane.jobs` and `sqlane.lanes`.
- **Jobs that need several limits.** If they are all busy, sqlane keeps a place free in each for a short time, so that the
  job starts at some point. It still waits longer than a job with one limit. See
  [Jobs that need two busy limits](https://node.sqlane.com/learn/limits-and-fair-share#jobs-that-need-two-busy-limits).
- On MySQL, the new index makes bulk enqueues about 9 % slower, for all lanes.
