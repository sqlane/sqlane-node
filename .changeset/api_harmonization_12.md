---
'@sqlane/core': major
---

One call shape, one type-naming rule and one error rule for the whole API. Every call takes one object of named
parameters, as the writes of `sqlane.jobs`, `sqlane.lanes` and `sqlane.schedules` already did. A few keep their
positional arguments: `runner.mount`, a limit's `key` and `cost`, the handler's `setProgress`, the adapter factories
and the error constructors. No table changes: 11.x and 12.0 processes can share a database, so the upgrade can roll.

```ts
const runner = createRunner({ sqlane, localMaxConcurrency: 10 });
runner.mount([defineHandler({ lane: sendEmail, handler: ({ payload }) => mailer.send(payload.to) })]);
await sqlane.enqueue({ connection: tx, lane: sendEmail, payload: { to }, delay: '10m' });
await sqlane.enqueueMany({ connection: tx, lane: sendEmail, jobs: users.map(user => ({ payload: { to: user.email } })) });
const job = await sqlane.jobs.get({ jobId });
```

What breaks:

- `enqueue`, `enqueueMany`, `forwardReply`, `createRunner`, `defineHandler`, `defineSchedule`, `jobs.get`,
  `jobs.list`, `runner.pauseLocally` and `resumeLocally` take one object. A job's settings sit beside `payload`; an
  `enqueueMany` job has no `options`.
- `connection` is required in `enqueue` and `enqueueMany`: `undefined` no longer means sqlane's own pool. `payload` is
  required everywhere, `defineSchedule` included: pass `{}` for none.
- Renames: `defineScheduleFiring` → `defineDatabaseScheduleFiring({ lane })`; `runner.getStatus` →
  `getLaneStatus({ lane })` and `getScheduleStatus({ schedule })`; `lanes.groupStats` → `fairGroupStats({ lane })`;
  `strict` → `ifIgnored`; a page size `limit` → `pageSize` (`jobs.list`, `schedules.list`) or `top`
  (`jobs.keyStats`, `fairGroupStats`); `JobRecord.attempts` → `attemptsMade`; `LaneStats.name` → `lane`; the runner
  status's `fairGroups` → `claimsByFairGroup`.
- Outputs: a concurrency limit key is `{ limit, key }` (`key: '42'`, not `'order:42'`) in `KeyStats`, `BlockedOn` and
  `globalConcurrencyLimits`; `lanes.stats()` returns `{ lanes }`; `schedules.runNow` returns an `EnqueueResult`.
- Errors: `InvalidOptionsError` (`INVALID_OPTIONS`) → `InvalidParamsError` (`INVALID_PARAMS`). `ConfigError` now
  means configuration only: missing tables and migrations are `SchemaNotReadyError` (also from `jobs.*`, `enqueue*`
  and `forwardReply`, which threw the driver's error), and calls at the wrong time are `InvalidStateError`.
- An unknown key throws where 11.x ignored it: `drain`, `schema.migrate`, `rollback`, `drop`, an `enqueueMany` job, a
  schedule item or `timing` key set to `undefined`, `forwardReply`'s `dedupeKey` or `replyTo` set to `undefined`, and an
  adapter factory option.
- Types follow one rule (`…Options`, `…Params`, `…Settings`, `…Result`): `EnqueueOptions` → `EnqueueSettings`,
  `ScheduleItem` → `ScheduleOptions`, `ListJobsOptions` → `JobListParams`, and more. `HandlerOptions`,
  `ScheduleOptions` and `RunnerOptions` keep their names with a new meaning. Adapter internals (`knexDriverOf`, …) are
  no longer exported by the subpaths.

Also: `jobs.keyStats({ limit })` returns the keys of one limit; literal error codes and `SqlaneErrorCode`;
`new RateLimitedError(message, options)`; names for every argument and result type. See the
[migration guide](https://github.com/sqlane/sqlane-node/blob/main/docs/migrations/12.md), which lists the changes that
JavaScript does not report, each with a grep.
