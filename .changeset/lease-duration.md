---
'@sqlane/core': minor
---

The crash-recovery time can be set: `createSqlane({ leaseDuration })`, from `'10s'` to `'1d'`, default `'4m'` (as
before). The jobs of a process that died (killed, out of memory, a lost machine) are due again at most
`leaseDuration + 2.1 × C` after it died, with `C` the smaller of 30 s and `leaseDuration / 4`: about 15 s at `'10s'`,
46 s at `'30s'`, 5 minutes at the default. The default changes nothing, and the option needs no migration.

- A runner renews the leases of its jobs every `C`, and sooner after a renewal that failed. Every started runner looks
  for jobs whose lease ended every `C`, and now also once at `start()`.
- A stalled job is due after `C × 2^stalls` (at most 1 hour): 30 s at the default, as before. The `stalled` event has
  this delay, `delayMs`.
- The keys of the global limits of a stalled job stay held one `leaseDuration`. A timed-out handler that does not
  settle keeps its job for `leaseDuration` or 4 minutes, whichever is longer. The default `exitsBy` of `close()` is
  `deadline` plus `leaseDuration`.
- Processes with different values, such as 12.1 processes during a rollout, never take each other's live jobs.
- `close()` waits, until its deadline, for a recovery that runs. TypeScript code that builds `stalled` events itself,
  such as a fake in a test, adds `delayMs`.
- A shorter lease costs more statements (an idle runner on PostgreSQL: 0.44 per second at `'4m'`, 0.54 at `'30s'`)
  and rides out shorter database outages: set it to at least 2.2 × your database's failover time.

See [`createSqlane`](https://node.sqlane.com/api#createsqlane), `leaseDuration`.
