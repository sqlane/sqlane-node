---
'@sqlane/core': major
---

Jobs can reply and report progress: a job enqueued with `replyTo` adds a reply job on a lane of your choice when it
ends, in the transaction that ends it, and a handler reports its progress with `setProgress`.

- `sqlane.enqueue` and `enqueueMany` take `replyTo: { lane, correlation }`. When the job completes, fails for good,
  or is cancelled, or removed while `pending` or `blocked`, a job on the reply lane gets its result or error and the
  `correlation`.
- `defineLane<P, R>` types the result too: the reply handler receives a typed `ReplyPayload`.
- `forwardReply` hands the reply on to the next step of a pipeline: it enqueues the next job and moves the address to
  it in one transaction, so only the last step replies.
- `setProgress(value)` stores a JSON value that `jobs.get` and `jobs.list` return as `progress`.
- `jobs.list` and the bulk methods filter by `replyLane`. `JobRecord` has `replyTo` and `progress`; `JobError` has
  `details` (from `FatalJobError.details`).
- New errors: `InvalidResultError`, `JobRemovedError`; new event `reply_not_added`.

What breaks:

- **No rolling deploy from 10.x.** Stop every 10.x process, run `schema.migrate()`, then deploy 11.0. The migrations
  `0012_replies`, `0013_progress` and `0014_schedules_as_data` are required, as is `0011_fair_groups` (10.1.0): without
  them `runner.start()` rejects with `ConfigError`, `schema.getMigrationStatus().ok` and `findSchemaProblems().ok` are
  `false`; an enqueue with `replyTo` and `sqlane.jobs` fail with a database error.
- **Connections.** A `connection` passed to any call (`enqueue`, `enqueueMany`, the writes of `sqlane.jobs`,
  `sqlane.lanes` and `sqlane.schedules`) must be a pool, an ORM instance, or a client in a transaction. A raw driver
  client outside a transaction is no longer supported: pass the pool, or begin a transaction first.
- **A claimed job without its payload** fails at once with `MissingPayloadError`, without the 60 s wait of 10.x.
- **TypeScript.** The handler context has `setProgress` and `forwardReply`, so a context built by hand (as in a test)
  needs both. A generic wrapper that defines its own handler over a generic lane type no longer compiles: type the
  wrapped function as `Handler<HandlerPayload<J>>`.

See [Replies and progress](https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#replies-and-progress) and the
[migration guide](https://github.com/sqlane/sqlane-node/blob/main/docs/migrations/11.md).
