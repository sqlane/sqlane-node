---
'@sqlane/core': major
---

The writes of `sqlane.jobs` and `sqlane.lanes` take one object of named parameters, with a required `connection`:
`jobs.retry`, `rerun`, `cancel`, `remove`, and `lanes.pauseGlobally`, `resumeGlobally`.

```ts
await sqlane.jobs.retry({ connection: pool, jobIds: [id], budget: 'one_more' });
await sqlane.jobs.cancel({ connection: tx, matching: { lane: sendEmail, status: 'blocked' } });
await sqlane.jobs.remove({ mode: 'batches', matching: { replyLane: invoiceRendered } });
await sqlane.lanes.pauseGlobally({ connection: pool, lane: sendEmail });
```

What breaks:

- `jobs.<method>(selector, options)` is now `jobs.<method>({ connection, jobIds | matching, ...options })`. A filter
  (`lane`, `replyLane`, `status`) moves into `matching`.
- `lanes.pauseGlobally(lane, options)` and `resumeGlobally` are now `({ connection, lane })`.
- `connection` is required: sqlane no longer falls back to its own pool. Pass your pool where you passed none: with
  the bundled adapters, that runs as the default did. An adapter of your own needs `poolTransaction` and
  `afterCommit` for that; without them, a pool runs as a caller's connection (no `READ COMMITTED` set, no run again
  after a deadlock, no `cancelled` events, and re-probes instead of wakes after the commit).
- `mode: 'batches'` is the one write without a `connection`: it runs on sqlane's own pool, with `matching`.
- A filter at the top level (`jobs.cancel({ lane })`) rejects with a hint to move it into `matching`.
- The old forms, a missing `connection`, and an unknown parameter reject with `InvalidOptionsError` before any query.
- Types: `JobSelector`, `BulkOptions` and `RetryOptions` are removed; new `JobScope`, `JobTargets`, `BulkParams`,
  `RetryParams` and `LanePauseParams`. `PauseGloballyOptions` is removed too (see the schedule pauses).

`enqueue`, `enqueueMany` and the reads do not change; the writes of `sqlane.schedules` change on their own (see the
schedule changesets). See the
[migration guide](https://github.com/sqlane/sqlane-node/blob/main/docs/migrations/11.md#jobs-and-lanes-writes).
