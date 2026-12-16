# sqlane vs BullMQ, pg-boss, Graphile Worker and other queues: performance

The cost of the queue itself: sqlane and seven other job queues for Node.js do the same work with empty handlers, on
PostgreSQL 17 (BullMQ also on Redis), with a 1 ms round trip between each process and its database, as inside one
cloud availability zone. For features, see [features vs other libraries](features_vs_other_libs.md).

- **Measured:** CPU and SQL statements per job, the idle cost of 1000 names, the time from enqueue to start, the
  highest rate of one worker with a backlog (throughput), the time an enqueue adds to the caller's transaction, the
  connections and memory of a worker, and the cost of cron schedules.
- **Not measured:** failover, and handlers that do real work. Apart from the throughput, the load is a steady 20 jobs
  per second: those numbers show what each job costs, not how many jobs a machine can run.

\* BullMQ and Sidequest enqueue after the `COMMIT`, not in the caller's transaction.

<a id="conditions"></a>

<!-- generated:conditions -->

- **Measured** on 15 December 2026, 14 December 2026 and 8 December 2026, on an AMD Ryzen 5 3600 (6 cores, 12 threads),
  64 GB, Linux 7.3. The databases and the libraries run in one container
  ([linux.dockerfile](../bench/compare/linux.dockerfile)): Debian 13, Node.js 26.13.0, PostgreSQL 17.11 and Redis
  8.10.3.
- **Versions:** sqlane (measured on 15 December 2026, 14 December 2026 and 8 December 2026), BullMQ 6.7.4, pg-boss
  12.38.2, Graphile Worker 0.18.0, Boring Node Queue 0.10.0, River for JavaScript 0.3.2, Sidequest 1.17.0, Izi Queue
  0.10.0.
- **sqlane's schedules rows** come from a later run than those of the other libraries, the same day, on the same
  machine, with the same procedure.
- **Izi Queue's throughput and schedules rows** come from a later run than those of the other libraries, on 14 December
  2026, on the same machine, with the same procedure.
- **Network:** 0.5 ms each way on the container's loopback (netem), so each round trip between a process and its
  database takes 1 ms.
- **Workers:** one worker process with 8 concurrent jobs; pg-boss has its slots per queue, so up to 8 per job name.
- **Instructions** are user and kernel instructions of every process of a library and of its database. They come from up
  to 9 runs at once (the schedules: 1); times come from one library at a time.
- **Runs:** 3 of each workload for the instructions and statements, one for the latencies, 3 for the throughput, 3 for
  the schedules; the numbers of several runs are medians. The runs of a library differ by at most 95% in instructions
  per job (sqlane), 16% in idle instructions per second (sqlane), 3% in jobs per second (River) and 26% in instructions
  per schedule slot (BullMQ on PostgreSQL).
- **BullMQ on Redis** syncs its append-only file every second (`appendfsync everysec`), so a crash can lose up to a
  second of jobs.

<!-- /generated:conditions -->

The largest differences between the runs of a library are in the database's instructions alone, with the same
statements and the same CPU in the library's processes: periodic work of the PostgreSQL server falls in some windows
and not in others. It hits sqlane and BullMQ on PostgreSQL the most; the medians keep the typical run.

Settings changed from each library's defaults, sqlane's included, as its documentation offers for throughput. A faster
poll cuts the latency, but raises the idle cost:

| Library           | Setting                                                                          | Default                         |
| ----------------- | -------------------------------------------------------------------------------- | ------------------------------- |
| sqlane            | `notify: true` on the pg adapter: NOTIFY wakes the other processes               | off: a hint, or the poll        |
| pg-boss           | `batchSize: 8`, `burstWhenBatchFull: true`                                       | 1, off                          |
| pg-boss           | `useListenNotify`, `notify` on each queue                                        | off                             |
| pg-boss           | Steady: a queue per job name, its usual setup; each `work()` polls its own queue | —                               |
| pg-boss           | `cronWorkerIntervalSeconds: 1`                                                   | 5 s                             |
| Boring Node Queue | `notifications: true` on its Knex adapter: LISTEN/NOTIFY wakes the workers       | off: a poll every 2 s when idle |
| River             | `fetchCooldown: 1 ms`                                                            | 100 ms                          |
| Sidequest         | Schedules registered in one worker only ([cron](features_vs_other_libs.md#cron)) | every worker registers them     |
| Izi Queue         | CronPlugin `interval: 1 s`                                                       | 60 s                            |

## CPU per job

A producer enqueues 20 jobs per second, each in a transaction with an `INSERT` into a business table, over 1000 job
names. CPU instructions per job, in the worker, the producer and the database:

<!-- generated:cpu -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_cpu_per_job_dark.svg">
  <img alt="CPU instructions per job at steady load on PostgreSQL with a 1 ms round trip: sqlane 3.3 M, BullMQ on Redis 3.9 M (after the commit), BullMQ on PostgreSQL 9.4 M (after the commit), pg-boss 29.4 M, Graphile Worker 9.4 M, Boring Node Queue 15.1 M, River 13.2 M, Sidequest 16.2 M (after the commit), Izi Queue 5.7 M" width="752" height="498" src="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_cpu_per_job_light.svg">
</picture>

On PostgreSQL, the other libraries use 1.8–9.0× as many instructions per job as sqlane (3.3 M). BullMQ on Redis uses
3.9 M (1.2×), after the commit.

<!-- /generated:cpu -->

## Statements per job

The SQL statements per job of the same steady load, without the business `INSERT` and its transaction. Each one is a
round trip to the database. BullMQ on Redis: Redis commands per job, most of them inside Lua scripts, so fewer
round trips.

<!-- generated:statements -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_statements_dark.svg">
  <img alt="SQL statements per job at steady load on PostgreSQL, each statement a 1 ms round trip, without the business INSERT: sqlane 3.0, BullMQ on Redis 60 Redis commands, most inside 5 Lua script calls (EVALSHA) (after the commit), BullMQ on PostgreSQL 8.0 (after the commit), pg-boss 25.4, Graphile Worker 4.1, Boring Node Queue 27.0, River 3.7, Sidequest 9.4 (after the commit), Izi Queue 5.1" width="752" height="476" src="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_statements_light.svg">
</picture>

sqlane runs 3.0 statements per job, the others 3.7–27.0; BullMQ on Redis, per job: 60 Redis commands, most inside 5 Lua
script calls (EVALSHA).

<!-- /generated:statements -->

## Idle names

No jobs, 1000 names added to the worker (sqlane lanes, pg-boss groups, BullMQ queues…). The names must not block
each other: with 100 one-hour jobs of one name, the others' short jobs still start. So each name runs at most 4 jobs
at once, and the worker at most 100, as each library allows ([the setup](../bench/compare/README.md#performance)).
BullMQ, Graphile Worker, River and Izi Queue have no cap across names; a library without a limit per name is left
out. Next to the
worker, a producer holds the library's enqueue side for the 1000 names and sends no jobs, as a web server between
requests. CPU instructions per second of the worker, the producer and the database (BullMQ on Redis: of Redis and of
the business table's PostgreSQL), and the connections of each process. Next to the instructions, their CPU time as a
share of one core, as `top` shows it, from the same counters: it depends on the processor's speed, which the
instructions hardly do, and it comes from runs of several libraries at once, which share the machine's cores and caches:

<!-- generated:idle -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_idle_dark.svg">
  <img alt="Worker, producer and database instructions per second while idle with 1000 names on PostgreSQL: sqlane 1.9 M/s (0.1% of one core): worker 1.7, producer 0.09, database 0.2, BullMQ on Redis 203 M/s (5.9% of one core): worker 160, producer 0.2, database 43.4 (after the commit), BullMQ on PostgreSQL 843 M/s (33% of one core): worker 154, producer 0.2, database 688 (after the commit), pg-boss 37.3 M/s (1.3% of one core): worker 8.5, producer 0.9, database 27.9, Graphile Worker 386 M/s (15% of one core): worker 186, producer 0.2, database 200, Boring Node Queue disqualified, River 529 M/s (17% of one core): worker 153, producer 0.09, database 376, Sidequest 5.3 M/s (0.5% of one core): worker 3.6, producer 0.2, database 1.5 (after the commit), Izi Queue 1,362 M/s (35% of one core): worker 175, producer 0.3, database 1,187" width="752" height="498" src="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_idle_light.svg">
</picture>

sqlane's worker, producer and database use 1.9 M instructions per second together, 0.1% of one core (worker 1.7 M,
producer 0.09 M, database 0.2 M); the other libraries' 5.3–1,362 M (2.8–710×). BullMQ on Redis: 203 M, its worker,
producer and Redis. Disqualified, as one name's jobs can take every slot: Boring Node Queue (its worker's `concurrency`
is shared by all job classes and queues, and a process runs one worker: a limit per name would take a process per name).
So 100 long jobs of one name would keep the short jobs of all the others waiting. BullMQ on PostgreSQL (843 M) gives
each of the 1000 names a worker of its own, with its own LISTEN connection and poll: 2000 connections; pg-boss (37.3 M)
runs its 100 slots as 100 workers on its one queue (`localConcurrency`), each polling on its own; Graphile Worker
(386 M) gives each of the 1000 tasks a runner of its own, with its own LISTEN connection and poll: 2000 connections;
River (529 M) gives each of the 1000 kinds a queue of its own, each with its own poll; Izi Queue (1,362 M) gives each of
the 1000 workers a queue of its own, each polling every 1 s (its default).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_idle_connections_dark.svg">
  <img alt="Connections of the worker and the producer while idle with 1000 names: sqlane 4 (3 + 1), BullMQ on Redis 3,000 (2,000 + 1,000) to Redis, BullMQ on PostgreSQL 3,000 (2,000 + 1,000), pg-boss 8 (6 + 2), Graphile Worker 2,002 (2,001 + 1), Boring Node Queue disqualified, River 6 (5 + 1), Sidequest 4 (3 + 1), Izi Queue 7 (5 + 2)" width="752" height="454" src="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_idle_connections_light.svg">
</picture>

| Library              | Idle worker connections | Idle producer connections |
| -------------------- | ----------------------- | ------------------------- |
| sqlane               | 3                       | 1                         |
| BullMQ on Redis      | 2,000 to Redis          | 1,000 to Redis            |
| BullMQ on PostgreSQL | 2,000                   | 1,000                     |
| pg-boss              | 6                       | 2                         |
| Graphile Worker      | 2,001                   | 1                         |
| River                | 5                       | 1                         |
| Sidequest            | 3                       | 1                         |
| Izi Queue            | 5                       | 2                         |

<!-- /generated:idle -->

## Idle, from 10 to 10,000 names

The idle run of the section above, with 10, 100 and 10,000 names too: what a library costs as an application adds
kinds of jobs. A library that opens connections for each name sits out a count whose connections would pass its
server's limit (4,000 on PostgreSQL, Redis's 10,000).

<!-- generated:names -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_idle_names_dark.svg">
  <img alt="Instructions per second while idle with 10, 100, 1,000, 10,000 names: sqlane 0.8 → 1.1 → 1.9 → 5.2 M (0.2% of one core at 10,000 names), BullMQ on Redis 5.1 → 24.8 → 203 → — M (5.9% of one core at 1,000 names), BullMQ on PostgreSQL 10.1 → 88.1 → 843 → — M (33% of one core at 1,000 names), pg-boss 38.1 → 38.2 → 37.3 → 37.6 M (1.3% of one core at 10,000 names), Graphile Worker 7.4 → 46.2 → 386 → — M (15% of one core at 1,000 names), River 11.6 → 66.1 → 529 → 3,852 M (115% of one core at 10,000 names), Sidequest 7.4 → 6.4 → 5.3 → 5.6 M (0.5% of one core at 10,000 names), Izi Queue 18.9 → 143 → 1,362 → 4,143 M (107% of one core at 10,000 names). %: CPU time of one core of an AMD Ryzen 5 3600; above 100%, more than one core. Not run at 10,000 names (too many connections): BullMQ on Redis, BullMQ on PostgreSQL, Graphile Worker. Disqualified: Boring Node Queue." width="752" height="518" src="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_idle_names_light.svg">
</picture>

| Library              | 10 names            | 100 names            | 1,000 names          | 10,000 names         |
| -------------------- | ------------------- | -------------------- | -------------------- | -------------------- |
| sqlane               | 0.8 M/s (0.1%), 4   | 1.1 M/s (0.1%), 4    | 1.9 M/s (0.1%), 4    | 5.2 M/s (0.2%), 4    |
| BullMQ on Redis      | 5.1 M/s (0.2%), 30  | 24.8 M/s (0.7%), 300 | 203 M/s (5.9%), 3000 | too many connections |
| BullMQ on PostgreSQL | 10.1 M/s (0.4%), 30 | 88.1 M/s (3.1%), 300 | 843 M/s (33%), 3000  | too many connections |
| pg-boss              | 38.1 M/s (1.3%), 9  | 38.2 M/s (1.1%), 9   | 37.3 M/s (1.3%), 8   | 37.6 M/s (1.3%), 9   |
| Graphile Worker      | 7.4 M/s (0.3%), 22  | 46.2 M/s (1.7%), 202 | 386 M/s (15%), 2002  | too many connections |
| Boring Node Queue    | disqualified        | disqualified         | disqualified         | disqualified         |
| River                | 11.6 M/s (0.6%), 6  | 66.1 M/s (2.0%), 6   | 529 M/s (17%), 6     | 3,852 M/s (115%), 6  |
| Sidequest            | 7.4 M/s (0.7%), 4   | 6.4 M/s (0.4%), 4    | 5.3 M/s (0.5%), 4    | 5.6 M/s (0.5%), 4    |
| Izi Queue            | 18.9 M/s (0.7%), 7  | 143 M/s (3.6%), 7    | 1,362 M/s (35%), 7   | 4,143 M/s (107%), 7  |

Each cell: the CPU instructions per second of the worker, the producer and the database, their CPU time in % of one core
of an AMD Ryzen 5 3600, and the connections of the worker and the producer.

Not run at 10,000 names: BullMQ on Redis: about 30,000 connections (1000 names: 2000 + 1000), over the server's 10,000;
BullMQ on PostgreSQL: about 30,000 connections (1000 names: 2000 + 1000), over the server's 4,000; Graphile Worker:
about 20,020 connections (1000 names: 2001 + 1), over the server's 4,000.

<!-- /generated:names -->

## Noisy neighbor

The setup of the idle run (at most 4 jobs of a name at once, 100 in the worker), with 10,000 jobs of one name waiting,
each taking 50 ms, while the producer sends 20 jobs per second to the 999 other names. A library that runs each name on
its own keeps the other names' latencies as without the burst.

<!-- generated:noisy -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_noisy_neighbor_dark.svg">
  <img alt="p99 of the other names, quiet and with a burst on one name: sqlane 5 → 6 ms, BullMQ on Redis 18 → 20 ms, BullMQ on PostgreSQL 53 → 168 ms, pg-boss 6 → 44 ms, Graphile Worker 176 → 6,379 ms (behind), Boring Node Queue disqualified, River 7 → 7 ms, Sidequest 501 → 600 ms, Izi Queue 11 → 14 ms" width="752" height="480" src="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_noisy_neighbor_light.svg">
</picture>

| Library              | Other names, quiet: p50 / p99 | With the burst: p50 / p99 | Burst jobs run per second |
| -------------------- | ----------------------------- | ------------------------- | ------------------------- |
| sqlane               | 4 / 5 ms                      | 4 / 6 ms                  | 75                        |
| BullMQ on Redis      | 4 / 18 ms                     | 3 / 20 ms                 | 78                        |
| BullMQ on PostgreSQL | 18 / 53 ms                    | 24 / 168 ms               | 63                        |
| pg-boss              | 5 / 6 ms                      | 7 / 44 ms                 | 20                        |
| Graphile Worker      | 109 / 176 ms                  | 4167 / 6379 ms (behind)   | 5                         |
| Boring Node Queue    | disqualified                  | disqualified              |                           |
| River                | 6 / 7 ms                      | 6 / 7 ms                  | 73                        |
| Sidequest            | 119 / 501 ms                  | 126 / 600 ms              | 18                        |
| Izi Queue            | 6 / 11 ms                     | 6 / 14 ms                 | 4                         |

Enqueue to handler start of the 20 jobs per second of the other names, in a window of 30 s. At most 4 jobs of a name run
at once: the burst's 10,000 jobs of 50 ms each can run at most 80 per second.

<!-- /generated:noisy -->

## Latency

From the enqueue to the start of the handler, at the steady load, one library at a time. For BullMQ and Sidequest,
the enqueue comes after the `COMMIT`.

<!-- generated:latency -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_latency_dark.svg">
  <img alt="Time from enqueue to handler start on PostgreSQL with a 1 ms round trip, one library at a time, p50 and p99: sqlane 4 ms, p99 5 ms, BullMQ on Redis 4 ms, p99 4 ms (after the commit), BullMQ on PostgreSQL 3 ms, p99 3 ms (after the commit), pg-boss 4 ms, p99 238 ms, Graphile Worker 4 ms, p99 5 ms, Boring Node Queue 14 ms, p99 16 ms, River 6 ms, p99 7 ms, Sidequest 59 ms, p99 113 ms (after the commit), Izi Queue 6 ms, p99 7 ms" width="752" height="476" src="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_latency_light.svg">
</picture>

sqlane: p50 4 ms, p99 5 ms. Against it at p50: BullMQ on PostgreSQL is 1 ms faster (3 ms, p99 3 ms); BullMQ on Redis
ties (p99 4 ms); Graphile Worker ties (p99 5 ms); pg-boss ties (p99 238 ms); River and Izi Queue are 2 ms slower (6 ms,
p99 7 ms); Boring Node Queue is 10 ms slower (14 ms, p99 16 ms). Sidequest only polls, every 100 ms (p50 59 ms, p99 113
ms).

<!-- /generated:latency -->

## Throughput

A backlog of jobs of one name waits, enqueued before the measurement, outside any transaction (with the library's bulk
enqueue where it has one), so enqueueing after the `COMMIT` does not matter here. Then one worker process with 8 slots
runs them with empty handlers, one library at a time: the jobs that it completes per second, from its first completion,
for 20 s or until the backlog runs out. Higher is better. With one job name, pg-boss has one queue, with the 8 slots.

<!-- generated:throughput -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_throughput_dark.svg">
  <img alt="Jobs per second of one worker with 8 slots, empty handlers, a backlog of 50,000 jobs of one name, on PostgreSQL, 1 ms round trip: sqlane at least 2,720, BullMQ on Redis at least 6,840 (after the commit), BullMQ on PostgreSQL at least 3,060 (after the commit), pg-boss at least 4,070, Graphile Worker 1,720, Boring Node Queue 87, River at least 3,660, Sidequest 134 (after the commit), Izi Queue 8" width="752" height="476" src="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_throughput_light.svg">
</picture>

sqlane runs 2,720 jobs per second. It is not the fastest: BullMQ on Redis runs 6,840 (2.5× as many), pg-boss 4,070
(1.5×), River 3,660 (1.3×) and BullMQ on PostgreSQL 3,060 (1.1×). The others run fewer: Graphile Worker 1,720, Sidequest
134, Boring Node Queue 87 and Izi Queue 8, so sqlane runs 1.6–340× as many. Izi Queue fetches at most its free slots per
poll, every 1 s (its default). The backlog of 50,000 jobs ran out before the end of the 20 s window for sqlane (18.4 s),
BullMQ on Redis (7.3 s), BullMQ on PostgreSQL (16.4 s), pg-boss (12.3 s) and River (13.7 s): their numbers are lower
bounds.

<!-- /generated:throughput -->

## Inside your transaction

A transactional enqueue runs inside the caller's transaction, which holds its locks and its connection until the
`COMMIT`: each round trip of the enqueue makes the transaction longer. The wall time of one enqueue call, at the steady
load, one library at a time. With a 1 ms round trip, it is about the enqueue's round trips. BullMQ and Sidequest enqueue
after the `COMMIT`, on their own connection: their time is not inside the caller's transaction.

<!-- generated:enqueue -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_enqueue_dark.svg">
  <img alt="Time of one enqueue call in the caller's transaction on PostgreSQL with a 1 ms round trip, one library at a time, p50 and p99: sqlane 1.3 ms, p99 1.7 ms, BullMQ on Redis 1.2 ms, p99 1.4 ms (after the commit), BullMQ on PostgreSQL 1.4 ms, p99 1.5 ms (after the commit), pg-boss 1.7 ms, p99 2.0 ms, Graphile Worker 1.5 ms, p99 1.7 ms, Boring Node Queue 1.2 ms, p99 1.4 ms, River 3.0 ms, p99 3.4 ms, Sidequest 1.8 ms, p99 2.3 ms (after the commit), Izi Queue 2.4 ms, p99 2.6 ms" width="752" height="476" src="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_enqueue_light.svg">
</picture>

In the caller's transaction, sqlane's enqueue takes 1.3 ms at p50, p99 1.7 ms. It is not the lowest: Boring Node Queue
(1.2 ms, p99 1.4 ms) takes less. The others take longer: Graphile Worker 1.5 ms, p99 1.7 ms (0.2 ms more); pg-boss
1.7 ms, p99 2.0 ms (0.4 ms more); Izi Queue 2.4 ms, p99 2.6 ms (1.1 ms more); River 3.0 ms, p99 3.4 ms (1.7 ms more).
After the `COMMIT`, on their own connection, so not inside the caller's transaction, nor atomic with it: BullMQ on Redis
1.2 ms, p99 1.4 ms; BullMQ on PostgreSQL 1.4 ms, p99 1.5 ms; Sidequest 1.8 ms, p99 2.3 ms.

<!-- /generated:enqueue -->

## Footprint

What a library holds at the steady load: the connections of the worker and of the producer to the queue's database
(BullMQ on Redis: to Redis), and the peak memory (RSS) of the worker process. The producer's connections leave out the
one of the business transactions, which a transactional enqueue shares; they count what the library opened at its start
and keeps, not only what its enqueue needs. The adapters give most libraries a pool of at most 5 connections, without
an idle timeout; Sidequest keeps its own pool.

<!-- generated:footprint -->

| Library              | Worker connections | Producer connections | Worker peak memory (MB) |
| -------------------- | ------------------ | -------------------- | ----------------------- |
| sqlane               | 3                  | 1                    | 94                      |
| BullMQ on Redis      | 3 to Redis         | 1 to Redis           | 112                     |
| BullMQ on PostgreSQL | 6                  | 1                    | 110                     |
| pg-boss              | 6                  | 3                    | 150                     |
| Graphile Worker      | 5                  | 1                    | 106                     |
| Boring Node Queue    | 3                  | 1                    | 144                     |
| River                | 5                  | 1                    | 126                     |
| Sidequest            | 7                  | 1                    | 154                     |
| Izi Queue            | 3                  | 2                    | 79                      |

sqlane's worker holds 3 connections to PostgreSQL, the other libraries' 3–7; sqlane's producer 1 besides the business
transactions', theirs 1–3; sqlane's worker peaks at 94 MB of memory, the others' at 79–154 MB.

<!-- /generated:footprint -->

## Network and disk

What a library costs the network and the disk, per job at the steady load and per second idle with 1000 names:

- **Network:** the bytes that the worker and the producer send to the queue's server and receive from it, TCP's payload
  without its headers, from the kernel's count for each connection (`ss`). On a 100 Mbit/s or 1 Gbit/s link to the
  database, they share it with the application's own queries. BullMQ on Redis: with the producer's business
  transactions to PostgreSQL, which on PostgreSQL share the queue's server.
- **Write log:** the bytes that the window added to the server's write-ahead log (WAL): what each replica receives and
  each backup keeps. BullMQ on Redis: Redis's append-only file, and the WAL of the business table. In the first run on
  a new server, the server adds about 50 kB of its own (autovacuum analyzes a system catalog of `template1`); the
  median of 3 runs leaves it out.
- **Dead rows:** the rows of the queue's tables that the window updated or deleted, from PostgreSQL's table statistics.
  Each leaves an old row version that vacuum must clean up.
- **Storage:** what the backlog of 50,000 waiting jobs of the throughput took: the database's files on PostgreSQL,
  Redis's memory.

1 kB is 1,000 bytes.

<!-- generated:network_and_disk -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_network_per_job_dark.svg">
  <img alt="Network bytes per job of the worker and the producer at steady load on PostgreSQL with a 1 ms round trip: sqlane 1.6 kB: worker 0.9, producer 0.7, BullMQ on Redis 3.2 kB: worker 2.6, producer 0.6 (after the commit), BullMQ on PostgreSQL 7.3 kB: worker 6.6, producer 0.7 (after the commit), pg-boss 25.6 kB: worker 21.3, producer 4.2, Graphile Worker 15.0 kB: worker 14.1, producer 0.9, Boring Node Queue 6.4 kB: worker 5.6, producer 0.7, River 9.9 kB: worker 5.8, producer 4.2, Sidequest 10.2 kB: worker 8.3, producer 1.8 (after the commit), Izi Queue 5.6 kB: worker 4.0, producer 1.7" width="752" height="498" src="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_network_per_job_light.svg">
</picture>

| Library              | Network per job (kB) | Write log per job (kB) | Dead rows per job | Storage per waiting job (B) |
| -------------------- | -------------------- | ---------------------- | ----------------- | --------------------------- |
| sqlane               | 1.6                  | 2.7                    | 2.0               | 615                         |
| BullMQ on Redis      | 3.2                  | 2.0                    | —                 | 185 of memory               |
| BullMQ on PostgreSQL | 7.3                  | 2.8                    | 2.0               | 546                         |
| pg-boss              | 25.6                 | 3.1                    | 4.0               | 279                         |
| Graphile Worker      | 15.0                 | 1.2                    | 2.0               | 247                         |
| Boring Node Queue    | 6.4                  | 1.9                    | 2.0               | 360                         |
| River                | 9.9                  | 3.1                    | 2.0               | 289                         |
| Sidequest            | 10.2                 | 1.7                    | 3.0               | 238                         |
| Izi Queue            | 5.6                  | 1.8                    | 2.0               | 194                         |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_idle_network_dark.svg">
  <img alt="Network of the worker and the producer while idle with 1000 names: sqlane 0.1 kB/s, BullMQ on Redis 126 kB/s (1.0 Mbit/s), BullMQ on PostgreSQL 538 kB/s (4.3 Mbit/s), pg-boss 29.0 kB/s, Graphile Worker 591 kB/s (4.7 Mbit/s), Boring Node Queue disqualified, River 574 kB/s (4.6 Mbit/s), Sidequest 1.0 kB/s, Izi Queue 1,128 kB/s (9.0 Mbit/s). For scale, a 100 Mbit/s link carries 12,500 kB/s" width="752" height="480" src="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_idle_network_light.svg">
</picture>

| Library              | Idle network (kB/s) | Idle write log (kB/s) |
| -------------------- | ------------------- | --------------------- |
| sqlane               | 0.1                 | 0.00                  |
| BullMQ on Redis      | 126                 | 5.3                   |
| BullMQ on PostgreSQL | 538                 | 7.2                   |
| pg-boss              | 29.0                | 0.2                   |
| Graphile Worker      | 591                 | 0.5                   |
| Boring Node Queue    | disqualified        |                       |
| River                | 574                 | 8.4                   |
| Sidequest            | 1.0                 | 0.3                   |
| Izi Queue            | 1,128               | 0.1                   |

Per job, sqlane's worker and producer exchange 1.6 kB with the database, the other libraries' 3.2–25.6 kB; sqlane writes
2.7 kB to the write log, the others 1.2–3.1 kB; sqlane leaves 2.0 dead rows, the others on PostgreSQL 2.0–4.0. Idle with
1000 names, Izi Queue's processes exchange 9.0 Mbit/s with their database, sqlane's 0.1 kB/s.

<!-- /generated:network_and_disk -->

## Payload size

The steady load again, each job with a payload: a random string of 1 kB, then of 100 kB, which the producer enqueues
and the worker receives. The network and the write log grow with the copies of the payload that a library sends and
stores; the CPU, with the work of encoding, copying and parsing them.

<!-- generated:payload -->

| Library              | Network per job (kB) | Write log per job (kB) | CPU instructions per job (M) |
| -------------------- | -------------------- | ---------------------- | ---------------------------- |
| sqlane               | 1.6 / 3.6 / 202      | 2.7 / 3.7 / 111        | 3.3 / 4.5 / 23.4             |
| BullMQ on Redis      | 3.2 / 5.2 / 204      | 2.0 / 3.0 / —          | 3.9 / 4.0 / 9.8              |
| BullMQ on PostgreSQL | 7.3 / 9.3 / 208      | 2.8 / 6.0 / 111        | 9.4 / 9.5 / 28.0             |
| pg-boss              | 25.6 / 27.6 / 226    | 3.1 / 4.2 / 111        | 29.4 / 29.8 / 49.6           |
| Graphile Worker      | 15.0 / 18.1 / 316    | 1.2 / 2.3 / 114        | 9.4 / 11.2 / 29.4            |
| Boring Node Queue    | 6.4 / 8.4 / 207      | 1.9 / 4.0 / 115        | 15.1 / 15.3 / 31.8           |
| River                | 9.9 / 14.0 / 411     | 3.1 / 6.4 / 112        | 13.2 / 14.1 / 74.2           |
| Sidequest            | 10.2 / 19.3 / 913    | 1.7 / 6.0 / 332        | 16.2 / 17.0 / 85.8           |
| Izi Queue            | 5.6 / 10.7 / 507     | 1.8 / 4.9 / 110        | 5.7 / 6.1 / 33.9             |

Each cell: no payload / 1 kB / 100 kB. —: Redis rewrote its append-only file in the window, which leaves its growth
unknown. With sqlane, each 100 kB payload crosses the network 2.0 times, with the other libraries 2.0–9.0 times; it
reaches the write log 1.1 times, 1.1–3.3 times with the others.

<!-- /generated:payload -->

## Under load

Each library alone on the machine, at 50, 200 and 800 jobs per second on the 1000 names, for 20 s at each rate after
90 s at that rate. The producer runs enough loops to keep the rate. 20 s before the window, a `VACUUM ANALYZE` of the
database: the window starts with statistics of the tables, as after minutes of running, the same for every library.
A fresh database has none until autovacuum's first pass, about a minute in, and plans made on its empty tables can read
whole tables until then. Two jobs:

- **Empty:** returns at once, on 8 slots, as in the throughput.
- **Realistic:** hashes 512 KiB of fresh random bytes (SHA-256), writes the digest to the job's row of a business table,
  then waits 20 ms, as for an HTTP call; on 50 slots, as most of its time is the wait.

A library behind the load ran fewer than 95% of its jobs in the window: its cell says how many per second it ran.

<!-- generated:load -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_load_p99_dark.svg">
  <img alt="p99 from enqueue to handler start of a realistic job at 50, 200, 800 jobs per second: sqlane 4 ms → 4 ms → 9 ms, BullMQ on Redis 3 ms → 4 ms → 33 ms, BullMQ on PostgreSQL 4 ms → 5 ms → 49 ms, pg-boss 85 ms → 6 ms → 30 ms, Graphile Worker 5 ms → 5 ms → 5 ms, Boring Node Queue 20 ms → behind → behind, River 6 ms → 6 ms → 9 ms, Sidequest 116 ms → 29 ms → behind, Izi Queue 6 ms → 6 ms → 8 ms." width="752" height="482" src="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_load_p99_light.svg">
</picture>

Empty jobs, 8 slots:

| Library              | 50 jobs/s            | 200 jobs/s         | 800 jobs/s       |
| -------------------- | -------------------- | ------------------ | ---------------- |
| sqlane               | 4 / 4 ms, 2.7 M      | 4 / 4 ms, 2.5 M    | 6 / 8 ms, 1.8 M  |
| BullMQ on Redis      | 3 / 4 ms, 3.1 M      | 3 / 4 ms, 2.6 M    | 4 / 11 ms, 1.7 M |
| BullMQ on PostgreSQL | 3 / 3 ms, 9.0 M      | 3 / 5 ms, 8.8 M    | 4 / 12 ms, 4.9 M |
| pg-boss              | 4 / 78 ms, 14.0 M    | 4 / 5 ms, 8.9 M    | 5 / 7 ms, 7.6 M  |
| Graphile Worker      | 4 / 5 ms, 8.9 M      | 4 / 5 ms, 9.0 M    | 4 / 5 ms, 14.3 M |
| Boring Node Queue    | 765 / 1979 ms, 7.9 M | behind: 88/s       | behind: 87/s     |
| River                | 6 / 6 ms, 10.8 M     | 6 / 6 ms, 9.2 M    | 5 / 9 ms, 7.5 M  |
| Sidequest            | 57 / 116 ms, 17.4 M  | 19 / 28 ms, 27.6 M | behind: 104/s    |
| Izi Queue            | 6 / 6 ms, 5.0 M      | 6 / 6 ms, 4.9 M    | 6 / 7 ms, 4.0 M  |

Realistic jobs, 50 slots:

| Library              | 50 jobs/s           | 200 jobs/s         | 800 jobs/s        |
| -------------------- | ------------------- | ------------------ | ----------------- |
| sqlane               | 4 / 4 ms, 5.2 M     | 4 / 4 ms, 5.2 M    | 6 / 9 ms, 4.3 M   |
| BullMQ on Redis      | 2 / 3 ms, 5.7 M     | 2 / 4 ms, 5.1 M    | 14 / 33 ms, 4.2 M |
| BullMQ on PostgreSQL | 3 / 4 ms, 11.5 M    | 3 / 5 ms, 10.6 M   | 17 / 49 ms, 7.3 M |
| pg-boss              | 4 / 85 ms, 16.6 M   | 4 / 6 ms, 11.5 M   | 15 / 30 ms, 9.0 M |
| Graphile Worker      | 4 / 5 ms, 11.9 M    | 4 / 5 ms, 11.5 M   | 4 / 5 ms, 17.0 M  |
| Boring Node Queue    | 9 / 20 ms, 12.6 M   | behind: 85/s       | behind: 85/s      |
| River                | 6 / 6 ms, 13.6 M    | 6 / 6 ms, 11.8 M   | 6 / 9 ms, 10.0 M  |
| Sidequest            | 56 / 116 ms, 19.6 M | 20 / 29 ms, 30.9 M | behind: 312/s     |
| Izi Queue            | 6 / 6 ms, 7.6 M     | 6 / 6 ms, 7.4 M    | 6 / 8 ms, 6.0 M   |

Each cell: enqueue to handler start, p50 / p99, and the CPU instructions per job of the worker, the producer and the
database, the medians of 3 runs. The realistic job alone, without a queue, takes 21.9 ms, 2.8 M instructions in its
process and 0.2 M in the database: its rows count those too.

<!-- /generated:load -->

## Several workers

One to eight worker processes on one backlog, as an application scales out: how far the jobs per second grow, and what
each job costs the workers and the database as they compete for the same jobs. Each library alone on the machine.

<!-- generated:workers -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_workers_dark.svg">
  <img alt="Jobs per second of 1, 2, 4, 8 worker processes on one backlog: sqlane 2,620 → 5,170 → 9,010 → 12,900, BullMQ on Redis 6,840 → 11,200 → 16,000 → 16,900, BullMQ on PostgreSQL 2,760 → 4,610 → 7,150 → 6,790, pg-boss 11,500 → 15,500 → 17,700 → 14,600, Graphile Worker 1,730 → 3,380 → 6,200 → 9,600, Boring Node Queue 87 → 173 → 340 → 647, River 3,720 → 6,720 → 11,000 → 15,200, Sidequest 24 → 46 → 81 → 113, Izi Queue 8 → 16 → 29 → 59" width="752" height="464" src="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_workers_light.svg">
</picture>

| Library              | 1 worker        | 2 workers       | 4 workers       | 8 workers       |
| -------------------- | --------------- | --------------- | --------------- | --------------- |
| sqlane               | 2,620/s, 0.7 M  | 5,170/s, 0.9 M  | 9,010/s, 1.1 M  | 12,900/s, 1.3 M |
| BullMQ on Redis      | 6,840/s, 0.8 M  | 11,200/s, 0.8 M | 16,000/s, 0.8 M | 16,900/s, 0.8 M |
| BullMQ on PostgreSQL | 2,760/s, 5.2 M  | 4,610/s, 4.3 M  | 7,150/s, 4.4 M  | 6,790/s, 4.9 M  |
| pg-boss              | 11,500/s, 1.0 M | 15,500/s, 1.6 M | 17,700/s, 2.4 M | 14,600/s, 2.5 M |
| Graphile Worker      | 1,730/s, 1.2 M  | 3,380/s, 1.5 M  | 6,200/s, 2.0 M  | 9,600/s, 2.7 M  |
| Boring Node Queue    | 87/s, 6.2 M     | 173/s, 6.2 M    | 340/s, 6.3 M    | 647/s, 6.4 M    |
| River                | 3,720/s, 1.4 M  | 6,720/s, 1.5 M  | 11,000/s, 1.6 M | 15,200/s, 1.7 M |
| Sidequest            | 24/s, 313 M     | 46/s, 313 M     | 81/s, 303 M     | 113/s, 305 M    |
| Izi Queue            | 8/s, 112 M      | 16/s, 114 M     | 29/s, 124 M     | 59/s, 118 M     |

Each cell: the jobs per second of all the workers, 8 slots each, on a backlog of 300,000 jobs, and the CPU instructions
per job of the workers and the database. +: the backlog ran out in the window, a lower bound. On an AMD Ryzen 5 3600 (6
cores, 12 threads).

<!-- /generated:workers -->

## Throughput by lanes

One backlog spread over 1, 10, 100 and 1000 lanes: whether a library's jobs per second hold as an application adds
kinds of jobs, each run as a lane (a queue, a group, a task…) of its own. Each library alone on the machine.

<!-- generated:sweep -->

| Library              | 1 lane              | 10 lanes            | 100 lanes           | 1,000 lanes                     |
| -------------------- | ------------------- | ------------------- | ------------------- | ------------------------------- |
| sqlane               | 12,900/s / 22,900/s | 12,200/s / 27,400/s | 10,700/s / 25,200/s | 8,220/s / 22,100/s              |
| BullMQ on Redis      | 18,700/s / 18,700/s | 18,600/s / 18,300/s | 17,800/s / 17,300/s | 18,800/s / 12,800/s             |
| BullMQ on PostgreSQL | 689/s / 2,350/s     | 5,020/s / 8,070/s   | 8,300/s / 8,790/s   | 12,300/s / too many connections |
| pg-boss              | 1,690/s / 2,300/s   | 1,700/s / 2,280/s   | 1,690/s / 2,230/s   | 1,680/s / 4,090/s               |
| Graphile Worker      | 438/s / 1,680/s     | 3,810/s / 8,790/s   | 7,440/s / 4,670/s   | 534/s / too many connections    |
| Boring Node Queue    | disqualified        | disqualified        | disqualified        | disqualified                    |
| River                | 11,600/s / 25,200/s | 12,100/s / 30,600/s | 8,850/s / 15,000/s  | 4,700/s / 9,470/s               |
| Sidequest            | 396/s / 346/s       | 733/s / 1,790/s     | 872/s / 3,170/s     | 1,190/s / 3,650/s               |
| Izi Queue            | 87/s / 266/s        | 967/s / 3,730/s     | 1,610/s / 5,530/s   | 3,130/s / 10,800/s              |

Each cell: the jobs per second of 1 and 4 workers, empty jobs, on a backlog of 200,000 jobs per worker spread over the
lanes, enqueued to the lanes in turn; each worker 100 slots, and a lane's limit as high, so that only the number of
lanes changes. Read every 2 s of a 30 s window: from the first reading at half the median or more (before, the library
starts) to the end of the backlog. +: the backlog ran out within a reading or two: the rate of them all, the start
included, a lower bound. Too many connections: the library's connections at that many lanes would pass the server's
limit. Graphile Worker starts its runners, one per lane, one after another: at 1000 lanes, it took about 45 minutes, and
most of them started after the window. On an AMD Ryzen 5 3600 (6 cores, 12 threads).

Disqualified: Boring Node Queue: its worker's `concurrency` is shared by all job classes and queues, and a process runs
one worker: a limit per name would take a process per name.

<!-- /generated:sweep -->

## One hour

The steady load at 100 jobs per second for an hour: whether the queue's tables grow, how many dead rows wait for vacuum,
and whether the latencies drift.

<!-- generated:soak -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_soak_storage_dark.svg">
  <img alt="Storage every 5 min of a 60-minute soak: sqlane 31 → 50 → 72 → 91 → 112 → 132 → 153 → 173 → 193 → 213 → 234 → 255 MB, BullMQ on Redis 13 → 23 → 34 → 43 → 56 → 65 → 75 → 84 → 99 → 109 → 119 → 128 MB, BullMQ on PostgreSQL 27 → 39 → 51 → 64 → 76 → 88 → 100 → 112 → 124 → 137 → 149 → 161 MB, pg-boss 27 → 44 → 61 → 79 → 95 → 112 → 129 → 145 → 163 → 179 → 196 → 214 MB, Graphile Worker 12 → 14 → 16 → 17 → 19 → 21 → 23 → 24 → 26 → 28 → 30 → 31 MB, Boring Node Queue 16 → 21 → 25 → 30 → 35 → 39 → 44 → 51 → 56 → 61 → 65 → 70 MB, behind, River 31 → 51 → 71 → 92 → 112 → 132 → 153 → 174 → 195 → 214 → 233 → 255 MB, Sidequest 21 → 34 → 45 → 58 → 71 → 85 → 97 → 106 → 120 → 128 → 139 → 152 MB, behind, Izi Queue 19 → 29 → 39 → 49 → 59 → 68 → 79 → 88 → 98 → 108 → 118 → 128 MB" width="752" height="496" src="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_soak_storage_light.svg">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_soak_p99_dark.svg">
  <img alt="p99 latency every 5 min of a 60-minute soak: sqlane 6 → 6 → 6 → 6 → 6 → 6 → 6 → 6 → 6 → 6 → 6 → 6 ms, BullMQ on Redis 6 → 5 → 5 → 5 → 6 → 6 → 6 → 6 → 6 → 5 → 6 → 5 ms, BullMQ on PostgreSQL 7 → 6 → 6 → 6 → 6 → 7 → 7 → 7 → 7 → 7 → 7 → 6 ms, pg-boss 16 → 9 → 9 → 9 → 9 → 9 → 9 → 9 → 9 → 9 → 9 → 9 ms, Graphile Worker 7 → 7 → 7 → 7 → 7 → 7 → 7 → 7 → 7 → 7 → 7 → 7 ms, Boring Node Queue 71,773 → 139,612 → 206,619 → 273,060 → 339,576 → 407,321 → 475,062 → 542,539 → 610,202 → 677,313 → 744,289 → 810,843 ms, behind, River 9 → 9 → 9 → 9 → 9 → 10 → 10 → 10 → 10 → 9 → 9 → 9 ms, Sidequest 38 → 59 → 78 → 99 → 120 → 1,192 → 29,529 → 91,753 → 190,311 → 314,732 → 462,777 → 628,529 ms, behind, Izi Queue 9 → 9 → 9 → 9 → 9 → 9 → 9 → 9 → 9 → 9 → 9 → 9 ms" width="752" height="496" src="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_soak_p99_light.svg">
</picture>

| Library                    | Storage, after 5 min → end | Dead rows, most | Autovacuum runs | p99, first → last 5 min | Worker memory, first → last |
| -------------------------- | -------------------------- | --------------- | --------------- | ----------------------- | --------------------------- |
| sqlane                     | 30.6 MB → 254.5 MB         | 33,696          | 38              | 6 → 6 ms                | 97 → 148 MB                 |
| BullMQ on Redis            | 12.9 MB → 128.1 MB         | —               | —               | 6 → 5 ms                | 142 → 143 MB                |
| BullMQ on PostgreSQL       | 27.1 MB → 160.8 MB         | 57,633          | 85              | 7 → 6 ms                | 113 → 145 MB                |
| pg-boss                    | 26.5 MB → 213.9 MB         | 34,866          | 95              | 16 → 9 ms               | 155 → 157 MB                |
| Graphile Worker            | 11.6 MB → 31.4 MB          | 9,849           | 59              | 7 → 7 ms                | 135 → 136 MB                |
| Boring Node Queue (behind) | 16.2 MB → 69.7 MB          | 16,826          | 47              | 71,773 → 810,843 ms     | 150 → 179 MB                |
| River                      | 31.0 MB → 254.6 MB         | 33,633          | 38              | 9 → 9 ms                | 156 → 162 MB                |
| Sidequest (behind)         | 20.8 MB → 151.9 MB         | 35,122          | 14              | 38 → 628,529 ms         | 158 → 162 MB                |
| Izi Queue                  | 18.7 MB → 127.9 MB         | 45,659          | 38              | 9 → 9 ms                | 85 → 133 MB                 |

100 jobs per second on the 1000 names for 60 min, all the libraries at once, each with a server of its own. Read every 5
min: the storage (PostgreSQL's files of the database, Redis's memory), the dead rows and the autovacuum runs of the
queue's tables; the worker's latencies and memory of each 5 min.

<!-- /generated:soak -->

## Many lanes

A hundred lanes, each with a backlog, while new jobs keep coming: how soon the backlog is gone, and how long the new jobs
wait behind it. Each library alone on the machine, for each backlog on a new server; the tables' statistics are
autovacuum's own, as in production.

<!-- generated:lanes -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_lanes_waiting_dark.svg">
  <img alt="Waiting jobs every 10 s of 5 minutes, 10,000 jobs per lane to start with: sqlane 1M → 945.605k → 891.463k → 838.191k → 785.944k → 734.669k → 685.384k → 633.438k → 588.538k → 544.82k → 501.151k → 458.862k → 415.669k → 370.198k → 324.964k → 281.027k → 237.915k → 195.49k → 153.544k → 109.25k → 66.088k → 24.87k → 33 → 34 → 37 → 34 → 34 → 36 → 34 → 33 → 39, BullMQ on Redis 1M → 935.994k → 868.585k → 800.546k → 732.677k → 665.542k → 597.258k → 529.013k → 461.799k → 393.481k → 325.345k → 258.278k → 190.408k → 122.411k → 54.959k → 31 → 35 → 35 → 36 → 35 → 35 → 34 → 35 → 34 → 35 → 33 → 36 → 35 → 33 → 34 → 42, BullMQ on PostgreSQL 1M → 955.189k → 904.648k → 854.515k → 804.421k → 753.398k → 703.063k → 652.916k → 602.844k → 551.902k → 501.863k → 450.863k → 400.146k → 350.674k → 300.415k → 250.215k → 200.249k → 149.505k → 98.565k → 48.959k → 56 → 21 → 27 → 34 → 27 → 25 → 27 → 26 → 23 → 25 → 40, pg-boss 1M → 1.007772M → 1.015682M → 1.023744M → 1.031518M → 1.039376M → 1.047157M → 1.055245M → 1.06256M → 1.069261M → 1.075574M → 1.081329M → 1.088358M → 1.095028M → 1.101286M → 1.108439M → 1.115341M → 1.122021M → 1.128168M → 1.134824M → 1.14108M → 1.1479M → 1.154704M → 1.161083M → 1.16789M → 1.17475M → 1.181213M → 1.187799M → 1.194523M → 1.200807M → 1.207787M, Graphile Worker 1M → 1.000062M → 1.002161M → 1.003182M → 1.005772M → 1.00798M → 1.010299M → 1.012411M → 1.014843M → 1.017037M → 1.01884M → 1.020169M → 1.021932M → 1.024603M → 1.027019M → 1.028217M → 1.029825M → 1.030252M → 1.030152M → 1.029683M → 1.030052M → 1.030589M → 1.03113M → 1.032007M → 1.033665M → 1.034541M → 1.035883M → 1.037647M → 1.039229M → 1.040664M → 1.041851M, River 1M → 958.095k → 913.707k → 868.727k → 823.958k → 779.088k → 767.249k → 759.448k → 751.521k → 743.637k → 735.682k → 727.809k → 719.873k → 712.028k → 704.027k → 695.958k → 687.761k → 679.582k → 671.266k → 662.981k → 654.734k → 646.564k → 638.263k → 629.941k → 621.346k → 612.826k → 604.134k → 595.423k → 586.861k → 578.179k → 569.337k, Sidequest 1M → 1.002861M → 1.004999M → 1.007197M → 1.00942M → 1.011637M → 1.013831M → 1.016248M → 1.018703M → 1.021213M → 1.02366M → 1.02632M → 1.029024M → 1.031712M → 1.034558M → 1.037245M → 1.040176M → 1.042938M → 1.04592M → 1.048765M → 1.051648M → 1.054784M → 1.057764M → 1.060824M → 1.063984M → 1.067125M → 1.070381M → 1.073708M → 1.077208M → 1.080725M → 1.084309M, Izi Queue 1M → 986.385k → 972.897k → 958.245k → 944.294k → 930.024k → 918.488k → 908.399k → 898.722k → 890.183k → 882.781k → 876.159k → 869.858k → 863.703k → 857.6k → 851.813k → 846.475k → 842.091k → 837.976k → 834.517k → 831.364k → 828.365k → 825.347k → 822.688k → 820.134k → 817.975k → 815.53k → 813.54k → 811.395k → 809.718k → 808.032k" width="752" height="496" src="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_lanes_waiting_light.svg">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_lanes_p99_dark.svg">
  <img alt="p99 latency of the new jobs every 10 s of 5 minutes, 10,000 jobs per lane to start with: sqlane 175,040 → 155,296 → 110,557 → 67,330 → 26,278 → 8 → 10 → 8 → 7 → 7 → 7 → 7 → 7 ms, BullMQ on Redis 128,720 → 120,418 → 53,114 → 5 → 5 → 5 → 5 → 5 → 5 → 5 → 5 → 5 → 5 → 5 → 5 → 5 → 5 → 5 ms, BullMQ on PostgreSQL 180,891 → 122,230 → 3,184 → 193 → 194 → 173 → 200 → 160 → 167 → 170 → 163 → 161 ms" width="752" height="240" src="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_lanes_p99_light.svg">
</picture>

| Library              | 100 per lane                       | 1,000 per lane                     | 10,000 per lane                           |
| -------------------- | ---------------------------------- | ---------------------------------- | ----------------------------------------- |
| sqlane               | **10 s**, 5 / 7 ms                 | **20 s**, 5 / 7 ms                 | **220 s**, 5 / 7 ms                       |
| BullMQ on Redis      | **10 s**, 4 / 5 ms                 | **20 s**, 4 / 5 ms                 | **150 s**, 3 / 5 ms                       |
| BullMQ on PostgreSQL | **10 s**, 104 / 173 ms, sent 175/s | **30 s**, 104 / 183 ms, sent 193/s | **200 s**, 104 / 171 ms, sent 318/s       |
| pg-boss              | **20 s**, 4 / 7 ms                 | **270 s**, 13,745 / 46,596 ms      | not empty, no new job started             |
| Graphile Worker      | **20 s**, 85 / 158 ms, sent 388/s  | **160 s**, 82 / 153 ms, sent 299/s | not empty, no new job started, sent 209/s |
| Boring Node Queue    | disqualified                       | disqualified                       | disqualified                              |
| River                | **10 s**, 7 / 10 ms                | **30 s**, 7 / 10 ms                | not empty, no new job started, sent 767/s |
| Sidequest            | **40 s**, 705 / 1,401 ms           | not empty, 53,873 / 56,879 ms      | not empty, no new job started             |
| Izi Queue            | **10 s**, 7 / 9 ms                 | **40 s**, 7 / 8 ms                 | not empty, no new job started             |

Each cell: the time until the backlog ran out (not empty: jobs of it still waited at the end), and the p50 / p99 of the
new jobs, enqueue to start, in the last minute. 100 lanes, each with its backlog to start with; 2 producers send 1,000
new jobs per second to the lanes in turn, each in a transaction with a business row, for 5 min; 4 workers run the
realistic job, at most 4 jobs of a lane and 100 in all in each worker (BullMQ, Graphile Worker, River and Izi Queue have
no cap across lanes: up to 400 in each worker). No ANALYZE or VACUUM but autovacuum's. Sent: the producers fell behind
the rate. On an AMD Ryzen 5 3600 (6 cores, 12 threads).

Disqualified: Boring Node Queue: its worker's `concurrency` is shared by all job classes and queues, and a process runs
one worker: a limit per name would take a process per name.

<!-- /generated:lanes -->

## Resilience

The steady load (20 jobs per second on the 1000 names, one worker with 8 slots), with something going wrong 15 s in.
The producer goes on past a failed transaction or enqueue, as an application would, and the jobs then have 60 s to
finish; after the kill, 300 s, as the killed worker's jobs wait for their lease to end. Each library keeps its default
settings for connections, retries, leases and stalled jobs.

- **Lost:** enqueued (the producer's call returned), never completed; apart from the jobs in flight in a worker that
  exited (killed, or on its own), which have a column of their own: they wait for their lease.
- **Ran twice:** completions of a job after its first.
- **Rows without their job:** the business row committed, its enqueue failed: a library that enqueues after the
  `COMMIT` loses the job, though the order exists.
- **Longest pause:** the longest time without a completion, from the event until the jobs ran out.
- **Worker restarts:** times the worker process exited on its own; a supervisor starts it again after 1 s.

<!-- generated:resilience -->

The database server restarts 15 s into the load:

| Library              | Lost | Ran twice | Rows without their job | Longest pause | Worker restarts | Their jobs in flight, not run again | Failed sends |
| -------------------- | ---- | --------- | ---------------------- | ------------- | --------------- | ----------------------------------- | ------------ |
| sqlane               | 0    | 0         | 0                      | 1.1 s         | 0               | 0                                   | 4            |
| BullMQ on Redis      | 0    | 0         | 0                      | 1.0 s         | 0               | 0                                   | 0            |
| BullMQ on PostgreSQL | 0    | 0         | 0                      | 0.3 s         | 0               | 0                                   | 4            |
| pg-boss              | 0    | 0         | 0                      | 0.8 s         | 0               | 0                                   | 4            |
| Graphile Worker      | 0    | 0         | 0                      | 0.5 s         | 0               | 0                                   | 4            |
| Boring Node Queue    | 0    | 0         | 0                      | 5.0 s         | 0               | 0                                   | 4            |
| River                | 0    | 0         | 0                      | 0.3 s         | 0               | 0                                   | 4            |
| Sidequest            | 0    | 0         | 0                      | 0.3 s         | 0               | 0                                   | 4            |
| Izi Queue            | 0    | 0         | 0                      | 1.0 s         | 0               | 0                                   | 4            |

The worker is killed (kill -9) 15 s into the load, while jobs of 300 ms run, and starts again at once:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_kill_rerun_dark.svg">
  <img alt="Seconds until the jobs of a worker killed with kill -9 ran again: sqlane 274 s, BullMQ on Redis 61 s, BullMQ on PostgreSQL 61 s, pg-boss not run again in 300 s, Graphile Worker not run again in 300 s, Boring Node Queue 31 s, River not run again in 300 s, Sidequest not run again in 300 s, Izi Queue not run again in 300 s" width="752" height="454" src="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_kill_rerun_light.svg">
</picture>

| Library              | Jobs in flight | Ran again after | Not run again in 300 s | Lost | Ran twice |
| -------------------- | -------------- | --------------- | ---------------------- | ---- | --------- |
| sqlane               | 6              | 273.7 s         | 0                      | 0    | 0         |
| BullMQ on Redis      | 6              | 60.5 s          | 0                      | 0    | 0         |
| BullMQ on PostgreSQL | 6              | 60.5 s          | 0                      | 0    | 0         |
| pg-boss              | 5              | —               | 5                      | 0    | 0         |
| Graphile Worker      | 6              | —               | 6                      | 0    | 0         |
| Boring Node Queue    | 6              | 30.7 s          | 0                      | 0    | 0         |
| River                | 6              | —               | 6                      | 0    | 0         |
| Sidequest            | 7              | —               | 7                      | 0    | 0         |
| Izi Queue            | 6              | —               | 6                      | 0    | 0         |

Through PgBouncer in transaction mode, which gives a connection to a client for one transaction only: a LISTEN does not
stay, so a library that wakes on NOTIFY waits for its poll instead (every 5 s here, or its own default):

| Library              | Lost | p50 / p99        | Worker restarts | Failed sends |
| -------------------- | ---- | ---------------- | --------------- | ------------ |
| sqlane               | 0    | 2450 / 4907 ms   | 0               | 0            |
| BullMQ on PostgreSQL | 0    | 2493 / 4958 ms   | 0               | 0            |
| pg-boss              | 0    | 2389 / 4975 ms   | 0               | 0            |
| Graphile Worker      | 0    | 2464 / 4940 ms   | 0               | 0            |
| Boring Node Queue    | 0    | 885 / 2025 ms    | 0               | 0            |
| River                | 0    | 2653 / 5283 ms   | 0               | 0            |
| Sidequest            | 0    | 53 / 125 ms      | 0               | 0            |
| Izi Queue            | 61   | 15206 / 26681 ms | 0               | 0            |

<!-- /generated:resilience -->

## Schedules

1000 cron schedules due every minute (`* * * * *`), with 3 worker processes. CPU instructions per fired job, in the
workers and the database. In every run, every library added each of the 2000 slots of the window exactly once.

<!-- generated:schedules -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_cron_dark.svg">
  <img alt="CPU instructions per fired slot of 1000 schedules due every minute, 3 worker processes, on PostgreSQL with a 1 ms round trip: sqlane 3.2 M, BullMQ on Redis 3.3 M (after the commit), BullMQ on PostgreSQL 5.9 M (after the commit), pg-boss 9.6 M, Graphile Worker 8.4 M, Boring Node Queue 13.8 M, River 5.5 M, Sidequest 23.7 M (after the commit), Izi Queue 20.4 M" width="752" height="498" src="https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images/perf_cron_light.svg">
</picture>

With 3 workers, the other libraries use 1.7–7.5× as many instructions per fired slot as sqlane (3.2 M); BullMQ on Redis
uses 3.3 M (1.1×).

<!-- /generated:schedules -->

## sqlane on each backend

sqlane's hot paths on PostgreSQL, MySQL and MariaDB, under steady load: SQL statements and CPU instructions per
operation ([pnpm bench](../bench/regression/ab.mjs)). CI also checks the statement counts of each supported version
([bench:statements](../bench/regression/snapshot.json)).

<!-- generated:backends -->

| Per operation: statements · instructions                                                               | PostgreSQL 17.11 | MySQL 8.4.13   | MariaDB 11.8.9 |
| ------------------------------------------------------------------------------------------------------ | ---------------- | -------------- | -------------- |
| `enqueue`, in a transaction of its own                                                                 | 1.00 · 1.00 M    | 5.00 · 2.12 M  | 5.00 · 1.61 M  |
| `enqueueMany` of 100 jobs                                                                              | 1.00 · 25.4 M    | 5.00 · 35.6 M  | 5.00 · 30.1 M  |
| A job: its enqueue, claim, run and completion, over 1000 lanes                                         | 3.01 · 3.16 M    | 18.33 · 10.5 M | 18.36 · 8.64 M |
| A second of a worker with 1000 lanes and no job                                                        | 0.200 · 0.64 M   | 0.200 · 2.21 M | 0.200 · 0.67 M |
| A job with one of 100 keys of a global limit of 1: its enqueue, claim, run and completion              | 11.01 · 5.87 M   | 25.81 · 17.2 M | 26.20 · 19.5 M |
| A job with one of 100 keys of a global rate limit of 1/s: its enqueue, claim, run and completion       | 9.01 · 5.74 M    | 23.97 · 19.3 M | 23.86 · 22.5 M |
| A schedule firing, one of 1000 `every: '10s'` schedules                                                | 0.051 · 0.40 M   | 0.081 · 0.82 M | 0.081 · 0.72 M |
| A job enqueued with `replyTo` and its reply job: the enqueue, the claims, runs and completions of both | —                | —              | —              |

Statements and CPU instructions of the sqlane processes and the database server, under steady load (`pnpm
bench:regression`), without network delay, 26 November 2026, on an AMD Ryzen 5 3600 (6 cores, 12 threads), 64 GB, Linux
7.2; —: not measured yet.

<!-- /generated:backends -->

## Method

How each number is measured, the runs, and how to reproduce them: [bench/compare](../bench/compare/README.md). The raw
numbers of every run are in [results.json](../bench/compare/results.json).

Each library runs through a small adapter in [bench/compare/libs](../bench/compare/libs). If you maintain one of these
libraries and a setting or a number looks wrong, please [open an issue](https://github.com/sqlane/sqlane-node/issues):
we fix the adapter and run the benchmark again.
