---
'@sqlane/core': patch
---

A lost database connection no longer ends your process. With the pg adapter, and with Drizzle over node-postgres, the
process exited with an uncaught exception when PostgreSQL ended a connection that sqlane was using: a restart, a
failover, `pg_terminate_backend` or `idle_in_transaction_session_timeout`. The same happened with postgres.js 3.4. Now
the workers go on: sqlane's own work on that connection fails with an `error` event, and it tries that again on a new one.
A call of your app, such as `enqueue`, rejects.

Also fixed for lost connections:

- pg, mysql2 and Drizzle: you now get the first error, not the error of the `ROLLBACK` that failed after it.
- pg and Drizzle with `notify: true`: a server that refused LISTEN, such as a standby during a failover, used up one
  connection of the pool each second. A stopped worker could also leave a listener on a connection of the pool.

**Check your own pools.** pg asks every app to listen for errors: without `pool.on('error')`, a lost idle connection
still ends the process. With Kysely, or Knex with `connectionPool`, sqlane cannot listen for you, so the queue's pool
needs a second listener. postgres.js 3.4 can still end the process during `schema.migrate()` or while it connects: update
to postgres.js 4. See [Lost connections](https://node.sqlane.com/adapters#lost-connections).
