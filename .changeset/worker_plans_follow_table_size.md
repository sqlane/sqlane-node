---
'@sqlane/core': patch
---

On PostgreSQL, a runner no longer slows down to a crawl when a backlog builds up on a queue that was small or empty
when it started. With prepared statements (the default of `pgAdapter` and postgres.js, `prepare: true` elsewhere), each
connection kept the plans that PostgreSQL made for the table as it was then: on a small table, a sequential scan of
the jobs for each claim and completion, and for each step of the probe of all lanes. Once the table held a backlog,
claims took tens of milliseconds, a probe could take seconds, and the backlog kept growing until the next analyze of
the table. The statements of a runner on the jobs (probes, claims, lease renewals, results, recovery) are now prepared
again each time the jobs table grows or shrinks 4×, so their plans fit the table as it is. sqlane reads the table's
size at most once a second while it works on jobs, without reading the table; an idle runner never reads it.

On 1,000 lanes with 4 runners of 200 slots, a local limit of 4 per lane, 1 ms jobs and 10,000 jobs/s enqueued in
batches of 100, from an empty table: 2,800 → 10,500 jobs/s (all that was enqueued), p99 latency 40 s → 0.07 s.
