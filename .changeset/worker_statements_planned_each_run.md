---
'@sqlane/core': patch
---

On PostgreSQL, a runner no longer slows down to a crawl when a backlog builds up on a queue that was small or empty
when it started. With prepared statements (the default of `pgAdapter` and postgres.js, `prepare: true` elsewhere), each
connection kept the plans that PostgreSQL made for the table as it was then: on a small table, a sequential scan of
the jobs for each claim and completion, and for each step of the probe of all lanes. Once the table held a backlog,
claims took tens of milliseconds, a probe could take seconds, and the backlog kept growing until the next analyze of
the table. The statements of a runner on the jobs (probes, claims, lease renewals, results, recovery) now run unnamed,
planned at each run. Enqueues and the other statements stay prepared.

On 1,000 lanes with 4 runners of 200 slots, a local limit of 4 per lane, 1 ms jobs and 10,000 jobs/s enqueued in
batches of 100, from an empty table: 6,700 → 11,400 jobs/s, p99 latency 23 s → 0.8 s. Draining a backlog of 200,000
jobs: 15,300 → 33,300 jobs/s.
