---
'@sqlane/core': major
---

Completed jobs keep their payload until cleanup or `jobs.remove`: `jobs.get` and
`jobs.list(filter, { includePayload: true })` return it.

What breaks:

- An absent `payload` no longer means that the job completed: read `status`.
- The payloads of the completed jobs are stored for `retention.completed` (default `'1h'`); lower it if your payloads
  are large.
- With `createSqlane({ cleanup: false })`, or your own SQL that deletes job rows, the payloads stay until you delete
  them.
- `0011_fair_groups` (10.1.0) is now required: on a database that lacks it, run `schema.migrate()` before or during the
  upgrade. `schema.getMigrationStatus().ok` and `findSchemaProblems().ok` are `false` until it runs.

New: [`jobs.rerun`](https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlanejobsrerun) runs completed jobs
again: each becomes `pending` in place, with the same id, payload and dedupe key, and attempts back to 0. A job
completed before 11.0 has no payload, so `jobs.rerun` ignores it. `jobs.retry` does not change: it retries failed jobs
only.

On MySQL and MariaDB, a completion write (a batch of up to 100 jobs) runs one statement fewer. See the
[migration guide](https://github.com/sqlane/sqlane-node/blob/main/docs/migrations/11.md).
