# Queue comparison

The harness behind [docs/features_vs_other_libs.md](../../docs/features_vs_other_libs.md) (features) and
[docs/performance_vs_other_libs.md](../../docs/performance_vs_other_libs.md) (performance). It runs the libraries; the
documents report what they did.

```sh
pnpm bench:vs-other-libs                                # checks, performance of jobs, and throughput
pnpm bench:vs-other-libs --only checks                  # the feature checks, about 1.5 minutes
pnpm bench:vs-other-libs --only perf                    # the jobs
pnpm bench:vs-other-libs --only perf --libs sqlane,river
pnpm bench:vs-other-libs --only throughput              # the highest rate of one worker, about 3 minutes
pnpm bench:vs-other-libs --only cron                    # the schedules
pnpm bench:vs-other-libs --only load                    # each library at 3 rates, two handlers, one at a time
pnpm bench:vs-other-libs --only work                    # the load's realistic job alone, without a queue
pnpm bench:vs-other-libs --only names                   # idle at 10 to 10,000 names; the noisy neighbor
pnpm bench:vs-other-libs --only resilience              # database restart, kill -9, PgBouncer
pnpm bench:vs-other-libs --only workers                 # 1, 2, 4 and 8 worker processes on one backlog
pnpm bench:vs-other-libs --only soak                    # an hour at 100 jobs per second, the lanes at once
pnpm bench:vs-other-libs --only soak --soak-seconds 120 # the same for 2 minutes: a quick look
pnpm bench:vs-other-libs --only lanes                   # 100 lanes with a backlog, 1,000 new jobs/s, about 3 hours
pnpm bench:vs-other-libs --only lanes --libs sqlane --lanes-backlogs 100 --lanes-seconds 30 # a quick look
pnpm bench:vs-other-libs --only sweep                   # jobs/s over 1, 10, 100 and 1000 lanes, about 3 hours
pnpm bench:vs-other-libs --parallel 9                   # at most 9 runs at once
pnpm bench:vs-other-libs --only perf --repeats 1        # phase A once: a quick look
pnpm bench:vs-other-libs --only perf --libs sqlane      # sqlane's rows only, after a change of sqlane
```

`--only` and `--libs` select runs: the other rows of `results.json` stay. `--parallel` caps the runs that share the
machine: phase A of the jobs and the schedule runs go in batches of that size (unlimited by default); phase B and the
throughput run one track at a time. With too many runs per core, the libraries fall behind the load and the numbers are
wrong: on 4 cores, unlimited runs missed slots. `--repeats` (3 by default) runs phase A of the jobs that many times,
`--timing-repeats` phase B (1 by default), `--throughput-repeats` the throughput (1 by default), `--load-repeats` the
load (1 by default) and `--cron-repeats` the schedules (1 by default): a row has the median of each number, and each run in `samples`.
The run starts private servers (`bench/lib/servers.mjs`) on ports from 55442 (PostgreSQL) and 56380 (Redis), with data
in a temporary directory, and stops them at the end. It writes `results.json` here, with the machine of each part
(`machines`: also the loopback's delay, `latency`, whether the counters count the kernel, `kernelCounted`, the
part's `seconds`, and the runs: `repeats` and `timingRepeats` for the jobs, `repeats` for the schedules and the
throughput, with its `backlog`, `windowSeconds` and `concurrency`), and prints
Markdown tables. `pnpm bench:generate-docs` ([generate_docs.mjs](../generate_docs.mjs)) then
draws the documents' charts from it into `docs/images` and rewrites the generated blocks of the documents (between
`<!-- generated:NAME -->` markers); the prose around them is written by hand.

### Linux: the published numbers

The documents' numbers come from Linux, in the container of `linux.dockerfile`: Node.js, pnpm, PostgreSQL and Redis at
pinned versions (MySQL and MariaDB too, which the comparison doesn't use), every download checked against its SHA-256.
`bench/run_linux.sh vs-other-libs` runs the whole comparison there (`bench/run_linux.sh regression …`: the A/B regression run of
`bench/regression/ab.mjs` in the same container, without the delay):

```sh
podman build -f bench/compare/linux.dockerfile -t sqlane-bench:linux bench/compare
bench/run_linux.sh vs-other-libs        # ENGINE=docker for Docker
```

- **Network latency.** The servers listen on the loopback, where a round trip takes microseconds; a database is
  usually across a network. The script adds 0.5 ms each way on the container's loopback
  (`tc qdisc add dev lo root netem delay 0.5ms`), so each round trip between a client and its database costs about
  1 ms. `tc` needs root in the container (`--cap-add NET_ADMIN`) and PostgreSQL refuses root, so the container starts
  as root, adds the delay, and runs the comparison as the image's `bench` user (`setpriv`). `run.mjs` reads the delay
  from `tc qdisc show dev lo` into `machines.<part>.latency`, and warns on Linux without one.
- **Counters.** `bench/lib/counters.mjs` runs `bench/lib/proc_usage_linux.py`, which opens a hardware counter on
  every thread of the container (`perf_event_open`). It counts the kernel too with `CAP_PERFMON` in the host's user
  namespace, or with `kernel.perf_event_paranoid` of 1 or less on the host: a rootless container's `CAP_PERFMON` is
  not enough (`sudo sysctl kernel.perf_event_paranoid=1`). Without it, the run warns, counts user space only, and
  records `kernelCounted: false`; the CPU time counts the kernel's time either way.

On a Ryzen 5 3600 (6 cores, 12 threads), the whole run took 19 minutes on 26 November 2026: the checks 1.4, the jobs
10.8 (phases A and B), the throughput 3.2, the schedules 2.8. `--only perf --libs sqlane` takes about 5
(estimated).

### macOS: for development

Node.js 24 or later and the servers from Homebrew: `postgresql@17` and `redis` (`--pg-bin`, `--redis-bin` for
others). The counters come from `bench/lib/proc_usage.py` (`proc_pid_rusage`). No netem: `latency` is null, and the
latencies are those of a bare loopback. Good for comparing two versions of sqlane on one machine; the documents don't
use these numbers.

BullMQ on PostgreSQL's idle run holds about 3000 connections: a process each on the server, and 2000 sockets in its
worker. macOS's defaults are lower: raise the open files (`ulimit -n 10000`) and the processes per user
(`sudo sysctl kern.maxproc=10000 kern.maxprocperuid=8000`) in the shell that runs it, or leave that library out
(`--libs`).

The libraries are installed apart from sqlane, from this directory's `package.json` and lockfile: the script installs
them. sqlane runs from this checkout. The root type check skips this directory, which has its own dependencies:
`pnpm --dir bench/compare install && pnpm exec tsc -p bench/compare` checks it.

## Adding or updating a library

The libraries run code on this machine, so each one goes through the same checks, in `pnpm-workspace.yaml` and by
hand. Record the output of each check with the change.

- **Guardrails** (`pnpm-workspace.yaml`): exact pins (`saveExact`), no build script unless `allowBuilds` lists it
  (`strictDepBuilds`), releases at least 7 days old (`minimumReleaseAge`), no package that lost its trusted publishing
  or provenance (`trustPolicy: no-downgrade`), and no dependency of a dependency from git or a URL
  (`blockExoticSubdeps`). An exception names one version and says why.
- **Who publishes it:** `npm view <package>@<version> dist.attestations maintainers repository license`: provenance,
  the maintainers, a repository that matches the package, and a license.
- **Signatures and advisories:** `npm audit signatures` and `pnpm audit` in this directory: no high or critical
  finding.
- **Install scripts:** the diff of `pnpm-lock.yaml` shows no new `requiresBuild` or lifecycle script that
  `allowBuilds` does not deny.
- **Pins:** an exact version in `package.json` for the library and for each optional peer that it uses (a driver, a
  Redis client).
- **Age:** the release is at least 7 days old.
- **Processes:** `run.mjs` starts the library's processes with PATH, HOME and NODE_* only: pass what the library needs
  as arguments.

## Files

| File                 | What                                                                                                                                                 |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `libs/<library>.mjs` | An adapter per library: the same small interface (`libs/common.mjs`), each in its library's own way. Its notes and limits say how it maps an option. |
| `checks.mjs`         | The feature checks: each library in a database of its own per check, the libraries in parallel.                                                      |
| `check_child.mjs`    | The worker that the stall check kills.                                                                                                               |
| `perf.mjs`           | One process of a performance workload: setup, worker or producer. With schedules, one of several workers. With a backlog, the throughput.            |
| `run.mjs`            | Starts the servers, runs the checks and the workloads, reads the counters, prints the tables.                                                        |
| `../run_linux.sh`    | The published run (`vs-other-libs`): the whole comparison in the container of `linux.dockerfile`, with 0.5 ms each way on its loopback.              |

## Checks

Each check runs a scenario and reports what happened: **Yes**, **Partial** (it works with a workaround or a fixed
setting, given in the note) or **No** (with the reason, or what happened instead).

| Check                               | Scenario                                                                                                                                                                                                                             |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Enqueue in the caller's transaction | Two transactions each insert an order and enqueue a job; the first rolls back. Only the job of the committed order may run. A library without such an API enqueues on its own connection, and the job of the rolled-back order runs. |
| Delayed job                         | A job with a delay of 2 s must not start sooner.                                                                                                                                                                                     |
| Retry after a configured backoff    | The first attempt throws; the second must start 2 s later.                                                                                                                                                                           |
| Timeout aborts the handler          | A job with a timeout of 1 s: its handler's abort signal must fire.                                                                                                                                                                   |
| Job of a killed worker runs again   | A worker process takes a job and gets `SIGKILL`. Another worker must run the job again within 70 s, with the shortest recovery settings that the library allows (in the note).                                                       |
| Mutex key across job names          | Jobs of two names; two share a resource. They must not overlap, while the others run in parallel.                                                                                                                                    |
| Multiple mutex keys per job         | Each job has two resources: a job with `alice` and `bob` must not overlap one with `bob` and `carol`.                                                                                                                                |
| Priority                            | Three low and one high priority jobs wait for a worker with one slot: the high one must run first.                                                                                                                                   |

## Performance

On PostgreSQL, and BullMQ also on Redis: a track per library and database among those that its adapter lists
(`databases`), PostgreSQL or Redis; the adapters' MySQL and MariaDB tracks don't run here. sqlane, pg-boss, Graphile
Worker, River, Izi Queue and Boring Node Queue enqueue in the caller's transaction; BullMQ and Sidequest enqueue after
the `COMMIT`.

Oxen Queue: not compared (it pins mysql2 3.16.3, which has a known high-severity flaw).

- **Setup.** 1000 job names, as each library models them: sqlane lanes, pg-boss queues (a `work()` each), Graphile
  Worker tasks, River kinds in one queue, BullMQ job names in one queue, Sidequest job classes (`sidequest_jobs.mjs`),
  Boring Node Queue job classes (`Locator.register`), Izi Queue workers. A worker process with 8 slots (idle: see
  below), empty handlers, and each library's wakes: LISTEN/NOTIFY with a poll of 5 s as a fallback where the library
  has them. A library that only polls keeps its default poll.
- **Settings.** Each adapter uses the settings that its library's documentation offers for throughput, and says in a
  comment which, why and the default. pg-boss: `batchSize` of the 8 slots and `burstWhenBatchFull`, so a full fetch
  fetches again at once instead of after the next poll (defaults 1 and off). River: `fetchCooldown` of 1 ms, its
  minimum (default 100 ms), with the same 8 `maxWorkers`. The others: their defaults. A new library is one adapter in
  `libs/`.
- **Redis.** BullMQ's Redis runs with the append-only file synced every second (`appendfsync everysec`) and no
  snapshots. Its database is Redis plus the PostgreSQL of the business table.
- **Steady load.** A producer process enqueues 20 jobs/s, each in a transaction with an `INSERT` into a business
  table. 9 of 10 jobs go to 10 hot names. 5 s warm-up, 60 s window. A library whose enqueue cannot take the caller's
  transaction (`transactional: false` in its adapter) enqueues after the `COMMIT`, on its own connection: not atomic,
  and its rows say so. `keptUp`: the worker ran at least 95% of the window's jobs.
- **Idle.** 1000 job names, no jobs, a 60 s window. The names must not block each other: with 100 one-hour jobs of
  one name, the short jobs of the others still start. So the worker runs at most 4 jobs of a name at once, and at most
  100 in the process (`nameConcurrency` and `concurrency` in `libs/common.mjs`), as an app with many kinds of jobs
  sets them. Each adapter maps this as its library allows, and its row's `limits` say how:
    - **Both limits:** sqlane (a local concurrency limit per lane, `localMaxConcurrency`), pg-boss (one queue, a group
      per name: `localGroupConcurrency`, `localConcurrency`), Sidequest (a queue per name, `maxConcurrentJobs`).
    - **No cap across the names:** BullMQ (a queue and a worker per name), Graphile Worker (a runner per name, with
      only its task), River (a queue per kind, `maxWorkers`), Izi Queue (a queue per worker, with its limit): 4000
      slots.
    - **Disqualified:** a library without a limit per name (`sharedSlots` in its adapter): Boring Node Queue (the
      worker's `concurrency`, and one worker per process). Its idle row has the reason, `disqualified`, and no numbers.
    - BullMQ on PostgreSQL: each worker holds a LISTEN connection and a pool, of 1 here, the least that BullMQ allows (5
      in the other runs), and the producer a pool of 1 per queue: 3000 connections. Graphile Worker: each runner a
      pool of 2, one for its LISTEN: 2000. The servers allow 4000 (`max_connections`).
- **Two phases.** Phase A, for instructions and statements: the tracks at once (in batches of `--parallel`), one
  workload at a time (steady, then idle), their windows started together; instructions barely depend on the load of
  the machine. Phase B, for times: one track at a time, the steady load, for the latency (enqueue to handler start, p50
  and p99) and the CPU time. Its rows have `timing: true`.
- **Repeats.** Phase A runs whole `--repeats` times (both workloads, the same batches): each run shares the machine
  with the same runs as before, and a slow stretch of the machine falls on a whole pass, not on one library's runs.
  Then phase B, `--timing-repeats` times (each track in turn), with 15 s windows: the latencies don't need longer ones. A row has the median of each number (the latency's p50 and p99 too), `keptUp` only
  if every run kept up, and each run in `samples`: its numbers, the instructions of each process, and their CPU time.
- **Counters.** Instructions retired, cycles and CPU time of each process, the database with all its processes. The
  CPU time is each thread's task clock (`perf_event_open`, in ns), not `/proc/<pid>/stat`'s 10 ms ticks, which round
  the few ms of each of a server's thousands of backends down to zero (the parts measured before 15 December 2026 have
  those ticks; the documents use the CPU time of the idle runs only). Compare instructions: see [the three numbers](../../docs/contributing/benchmarks.md#the-three-numbers).
- **Statements per job.** `pg_stat_statements` counts the statements of the window's database (`statements`).
  `queueStatements` leaves out the benchmark's own business work: each job of the
  producer is `BEGIN`, `INSERT INTO orders`, the library's enqueue, `COMMIT`. The statements that name the business
  table `orders`, which no library touches, are the business `INSERT`s; each came with one `BEGIN` and one `COMMIT`, so
  `businessStatements` is 3 per `INSERT`, and `queueStatements` the rest: the library's enqueue, its own transactions,
  its worker. On BullMQ's Redis track, whose PostgreSQL holds the business table only, `queueStatements` comes out at 0:
  the check of the method.
- **Redis commands per job.** `INFO commandstats` before and after the window: `redisCommands` is the difference, less
  the 1 `INFO` of the first reading, and `redisByCommand` the same per command. Redis counts the commands that its Lua
  scripts call too: `evalsha` is the number of script calls.
- **Connections.** `connections`: the backends of the window's database in `pg_stat_activity` at the end of the
  window: the worker's, the producer's with its business transactions, and any autovacuum worker on it (on BullMQ's
  Redis track, only the business transactions'). `workerConnections` and `producerConnections` count from the
  process's side: its established TCP connections to the queue's server port (Redis on its track), from the socket
  inodes of `/proc/<pid>/fd` in `/proc/<pid>/net/tcp{,6}` on Linux, `lsof` on macOS; the most of two readings, at the
  start and the end of the window. `producerConnections` leaves out the producer's pool of business transactions
  (its `totalCount`, 1: one transaction at a time), which a transactional enqueue shares. A library's child processes
  would not count (none forks here). Pool sizes are the adapters' (5 at most for most; Sidequest its default), with
  no idle timeout: a producer keeps what its library opened at the start (its migration check), not only what its
  enqueue needs.
- **Worker memory.** `workerPeakRssMB`: the worker reads its own RSS (`process.memoryUsage.rss()`) every 200 ms of
  the window and reports the most, in MB of 2^20 bytes. A spike shorter than 200 ms can fall between readings.
- **Enqueue time.** `enqueueP50Ms`, `enqueueP99Ms`: the producer times each enqueue call (`performance.now()`) after
  its warm-up: inside the business transaction for a transactional library, the time that it adds to the caller's
  transaction; after the `COMMIT`, on the library's own connection, for the others. With a 1 ms round trip, about
  the enqueue's round trips. The documents take phase B's rows (one library at a time): the time depends on the load
  of the machine.
- **Network.** `workerSentBytes`, `workerReceivedBytes`, `producerSentBytes`, `producerReceivedBytes`: the bytes of
  each process's TCP connections to the lane's servers in the window, from tcp_info's `bytes_sent` and
  `bytes_received` (`ss -tie`), TCP's payload without its headers; the producer's business transactions included (on
  Redis, its connections to the business table's PostgreSQL too). A connection that closes in the window takes its
  bytes with it, as a process its counters. Linux only.
- **Write log.** `walBytes`: how far the window moved the server's WAL insert position, every database of the server
  and autovacuum included (on Redis, the business table's PostgreSQL); `aofBytes`: how much Redis's append-only file
  grew, null when Redis rewrote it in the window. Before each window, `run.mjs` analyzes and freezes the system catalogs
  (`settleCatalogs()`): else autovacuum's work on them after the window's `CHECKPOINT` writes about 260 KB a minute
  of full pages to the WAL. About 50 KB stay in the first window of a new server; the median of the repeats leaves
  them out.
- **Dead rows.** `rowChanges`: the rows that the queue's tables updated or deleted in the window
  (`pg_stat_user_tables`, the business table left out), each an old row version for vacuum. PostgreSQL's statistics:
  a busy backend reports its changes at most once a second, an idle one up to 10 s later; at the steady load, both
  readings of a window miss about as many. Not counted in the throughput, whose window ends as the backlog drains.

### Throughput

In the default run, after the jobs; alone with `--only throughput`. The highest rate of one worker: the jobs that it
completes per second while they wait for it.

- **Tracks.** As for the jobs: each library on PostgreSQL, BullMQ also on Redis. One track at a time, each run with a new
  server (PostgreSQL on port 55550; Redis on 56550, with a PostgreSQL on 55550 for the setup's business table), stopped
  after it: no other run shares the machine.
- **Backlog.** A fresh database, then the setup process migrates and enqueues 50,000 jobs of one name. One name: a
  pg-boss queue is a job name, so its one queue gets the 8 slots. The jobs go in with the library's bulk enqueue (the
  adapter's `enqueueMany`), 1000 per call: sqlane `enqueueMany`, pg-boss `insert`, Graphile Worker `addJobs`, River
  `insertMany`, BullMQ `addBulk`, Boring Node Queue `dispatchMany`, Izi Queue `insertAll`. Sidequest has none: single
  enqueues, 50 at a time. Not in a caller's transaction, so enqueueing after the `COMMIT` changes nothing here. The row
  keeps how long it took (`fillSeconds`) and how (`bulk`), outside the window.
- **Storage.** `queueBytes`: what the backlog took. The setup writes `filling` once it has migrated, and waits for
  `run.mjs`'s `fill` before it enqueues; `run.mjs` reads the storage at both points: on PostgreSQL the database's files
  (`pg_database_size`), on Redis its memory (`used_memory`).
- **Worker.** One worker process with 8 slots, empty handlers, and the settings of the jobs (above).
- **Window.** From the worker's first completion, 20 s, or until the backlog is empty: then `drained` is true, and the
  rate is a lower bound. `jobsPerSecond` is `completed` (the jobs after the first) over `seconds` (to the end of the
  window, or to the last job). The counters (the worker, and the database as for the jobs), the statements and the
  Redis commands cover the same window: `run.mjs` reads them when the worker reports its first completion and its end.
- **Repeats.** `--throughput-repeats` runs each track again, in turn: a row has the median of each number, `drained` if
  any run drained, and each run in `samples`.
- **Time.** 3.1 minutes on the Ryzen 5 3600: up to 20 s per track, plus its fill and its start. River's
  `insertMany` and Sidequest's single enqueues fill the slowest.

### Payload size

In phase A, after idle: `payload-1k` and `payload-100k`, the steady load with each job's payload carrying a random hex
string of 1,000 or 100,000 bytes (perf.mjs `--payload-bytes`; one string for all jobs, made before the window). The rows
have `payloadBytes`, and the numbers of the steady rows: the network, the write log and the CPU per job.

### Load

`--only load`, apart from the default run. Each track in turn, on a server of its own (the throughput's ports), runs at
each rate of `LOAD_RATES` (50, 200 and 800 jobs per second) with each handler, a window of 20 s after a warm-up of 90 s
(`LOAD_WARMUP_S`). 20 s before the window (`LOAD_ANALYZE_LEAD_S`), run.mjs runs `VACUUM ANALYZE` on the run's database
(on Redis tracks, the business table's): plans made on a fresh database's empty tables last until autovacuum's first
`ANALYZE`, about a minute in, so a short run would measure that minute. A row's `analyzeSeconds` is how long it took.
Each run:

- **Handlers.** `empty` on 8 slots; `realistic` on 50 (perf.mjs `--handler realistic`, `work()`): SHA-256 of 512 KiB of
  random bytes, fresh for each job (the same bytes would stay in the CPU's caches); an upsert of the digest into the
  job's row of `orders` (a business table, the backlog's jobs have no row), on a pool of 10 connections of its own,
  which `workerConnections` leaves out; then a wait of 20 ms, for an HTTP call.
- **Producer.** `--producers` loops in one process, each at its share of the rate: one per 100 jobs per second, as a
  loop keeps about that many transactions of 4 round trips. `enqueued` is how many it sent, warm-up included.
- **Rows.** `load-empty` and `load-realistic`, with `rate`, `handler` and `concurrency`, and the steady rows' numbers.
  `keptUp` is false when the worker completed fewer than 95% of the window's jobs.
- **Alone.** First, `perf.mjs --role work` runs the realistic job 500 times one after the other, without a queue, on a
  server of its own: `work` in `results.json`, its time and the instructions of its process and of the server.

### Names

`--only names`, apart from the default run, after a run of `perf` (it reads the idle rows' connections from
`results.json`). The lanes' servers of the jobs, as phase A:

- **Counts.** Idle as in phase A, with 10, 100 and 10,000 names (`NAME_COUNTS`), the lanes of a count in parallel. A
  lane whose idle connections at 1000 names, times the count over 1000, would pass its server's limit
  (`PG_CONNECTIONS`, or Redis's 10,000) sits out that count: its row has `skipped` and why.
- **Noisy neighbor.** One lane at a time, the idle setup (`nameConcurrency` 4, 100 slots): the setup enqueues 10,000
  jobs of the first name (perf.mjs `--burst`), each waiting 50 ms in the worker, then the producer sends 20 jobs per
  second to the other names for a window of 30 s (`noisy`). The same without the burst (`quiet`). The latencies are the
  other names' jobs'; `burstCompleted` the burst's jobs that the window ran.
- **Repeats.** `--names-repeats` (1 by default). The libraries that cannot limit a name are disqualified, as in phase A.

### Workers

`--only workers`, apart from the default run. Each lane in turn, for each of 1, 2, 4 and 8 worker processes
(`WORKER_COUNTS`), a new server and a backlog of 300,000 jobs of one name. The workers start
(perf.mjs `--stamps`), each writes `ready-<index>`; 1 s after the last, the counters and a window of 10 s. On SIGUSR2
each writes the time of each of its completions; the row counts those in the window (`completed`, `jobsPerSecond`), with
`drained` if the backlog ran out in it. `worker`: the instructions of all the workers.

### Soak

`--only soak`, apart from the default run: an hour. The lanes at once on the jobs' servers, the steady load at 100 jobs
per second on the 1000 names (`SOAK_RATE`), a window of 3600 s. Every 5 minutes `run.mjs` reads each lane's storage
(`pg_database_size`, Redis's `used_memory`), and the dead rows (`n_dead_tup`) and autovacuum runs of the queue's tables
(`storage`); the worker appends its completions, latencies and memory of each 5 minutes (perf.mjs `--report-every`,
`progress`). The row has the steady rows' numbers over the hour.

### Lanes

`--only lanes`, apart from the default run. Each lane in turn, for each backlog of 100, 1000 and 10,000 jobs per name
(`--lanes-backlogs`), a new server: the setup enqueues the backlog on each of 100 names (`LANE_COUNT`), each job with a
row of `orders` of its own. 4 workers (`LANE_WORKERS`) with the realistic job, 100 slots each and at most 4 jobs of a
name in each (as idle), and 2 producers (`LANE_PRODUCERS`) at 500 jobs per second each, the names in turn, each job in a
business transaction (perf.mjs `--instance`, `--backlog-per-name`, `--even`). All open and write `ready-<id>`; at `go`
the workers start their queues and the producers send, for 300 s (`--lanes-seconds`, a multiple of 10). Each process
reports every 10 s on the clock from `go` (`progress-<id>.jsonl`): the workers their completions, failures and the
latencies of the producers' jobs, the producers their enqueues; `run.mjs` adds the n-th reports up into `intervals`,
with `waiting` = the backlog + enqueued − completed − failed. `drainedAtSeconds`: the first part that ends with at most
1000 waiting; the latencies and `steadyJobsPerSecond` of the last minute; `keptUp`: drained, and the last minute at 95%
of the rate. No ANALYZE or VACUUM but autovacuum's. A failed run has `error` in its row; the libraries that cannot limit
a name are disqualified. Processes that have not exited an hour after `stop` (`LANE_EXIT_MS`) are killed, and the run
fails: a library may write its result only once its start returns (Graphile Worker starts its runners one after another:
at the sweep's 1000 lanes, in about 45 minutes).

pg-boss: in the lanes and the sweep (`backlogged`), a group per name in one queue, and `burstWhenReadyExceeds: 1`, so a
poller fetches again at once while jobs are ready, not after its polling interval; the queue's stats, which that reads,
every 2 s (`monitorIntervalSeconds`, `superviseIntervalSeconds`, `queueCacheIntervalSeconds`; 60 s by default, which
never bursts in a short window) in the workers. With one job per fetch and no burst, a worker ran 20 jobs per second.

### Sweep

`--only sweep`: the jobs per second as the lanes grow. For 1, 10, 100 and 1000 names (`SWEEP_LANES`) and 1 and 4 workers
(`SWEEP_WORKERS`), a new server: the setup enqueues 200,000 jobs per worker (`SWEEP_BACKLOG`) to the names in turn
(perf.mjs `--interleave`); each worker has 100 slots and a name's limit as high, so it never binds, and runs empty jobs
for 30 s (`SWEEP_S`), reporting every 2 s (`SWEEP_EVERY_S`), as the lanes do. The rate (`sweepRate()`): from the first
part at half the median of the parts or more (before, the library starts) to the part before the one where the backlog
ran out; with fewer than two parts before it, of all of them, and `drained`: a lower bound. A count whose connections,
from the idle run's, would pass the server's limit is skipped; without an idle row, the run fails.

### Resilience

`--only resilience`, apart from the default run. Each lane in turn, each scenario on new servers (the throughput's
ports), the steady load (20 jobs per second on the 1000 names, 8 slots) with perf.mjs `--journal`: the worker appends
each start and end of a job to a file of its own, the producer each `COMMIT` and each enqueue that returned, and goes on
past a failure (`failed`). A supervisor in `run.mjs` starts the worker again 1 s after it exits on its own
(`workerRestarts`, at most 20). 10 s after the warm-up:

- **`resilience-restart`.** The queue's server restarts (PostgreSQL `pg_ctl restart -m fast`; Redis SIGTERM, which
  writes its append-only file out, then a start on the same data).
- **`resilience-kill`.** Each job waits 300 ms (`--job-ms`); the worker gets SIGKILL and starts again at once. `inFlight`:
  the jobs that it started and did not finish; `rerunSeconds`: until the last of them completed, with the library's
  default settings for stalled jobs (the feature check `stall` sets them short); `notRerun`: not within the drain.
- **`resilience-pgbouncer`.** No event: the worker and the producer connect through PgBouncer 1.26 in transaction mode
  (`bench/lib/servers.mjs`, `startPgbouncer`), the setup's migrations go to the server. PostgreSQL lanes only.

The producer sends for 45 s (the warm-up of 5 s and 40 s), the event 15 s in; then the jobs have 60 s to complete,
and after the kill until 300 s after it (`KILL_DRAIN_S`). The row counts from the journals (`journal-<pid>.log`):
`lost`, `duplicates`, `orphans` (committed rows whose enqueue failed and whose job never ran: enqueue after the
`COMMIT`), `ranUnsent` (completed jobs whose producer saw a failure), `pauseSeconds` (the longest time without a
completion from the event until the jobs ran out, the drain included, the reruns of an exited worker's jobs left out).
The jobs in flight in a worker that exited before the end, the killed one or one that exited on its own, are
`inFlight`, not `lost`. A run that fails has `error` in its row.

### Schedules

`--only cron`, apart from the default run. The schedules belong to one job name and differ by a key
(`s0000`…`s0999`), so the numbers are the cost of the schedules, not of 1000 job names. Each library schedules in its
own way: sqlane `schedule()`, pg-boss `schedule()` (stored by the setup), Graphile Worker crontab items, River periodic
jobs, BullMQ job schedulers (`upsertJobScheduler`, stored by the setup), Sidequest `schedule()` in worker 0, Boring
Node Queue `schedule().id()` (stored by the setup), Izi Queue CronPlugin entries in each worker, with the settings
above. pg-boss also forwards its cron occurrences every 1 s (`cronWorkerIntervalSeconds`, default 5 s), the shortest
that its scheduling documentation allows. Sidequest registers its schedules in worker 0 only, its documentation's
"restrict scheduling to a single node": its other option, uniqueness per period, rejects every run after the first
with `schedule()`. Izi Queue's CronPlugin ticks every 1 s (`interval`, default 60 s). Each adapter's comment says how
its library keeps a slot to one job.

- **The runs.** 1000 schedules of `* * * * *`, empty handlers, 3 worker processes. A run per track, as for the jobs,
  each with a server of its own (PostgreSQL: ports from 55450, each run counts the backends of its database's
  connections; Redis: ports from 56450, with a PostgreSQL for the setup's business table), all at once (with
  `--parallel`, in batches). They start together, after all their workers are ready. `--cron-repeats` runs each (1
  by default), all the batches again each time: a row has the median of each number, the most duplicates of a run, and
  each run in `samples`.
- **Window.** Two slots: the first comes at least 10 s after the start. The CPU window is one period, from 30 s after
  the first slot to 30 s after the second, and is divided by the 1000 slots of a minute; so are `queueStatements`
  (no business work here) and BullMQ's `redisCommands`. The jobs of both slots get 70 s after the second to start.
- **Slots.** Each worker notes the slot and the start of each scheduled job, for the lag. After the workers stop, the
  library's tables give the jobs that it stored (`scheduledJobs` of each adapter; BullMQ on Redis: its keys); Graphile
  Worker and Boring Node Queue delete a completed job, so their handlers' notes count too. Per key and slot, 1 job is
  expected: `decided` and `started` of `expected` (2000), and `duplicates`. pg-boss's jobs do not carry the slot: its
  forwarding jobs do. Each key's jobs must not outnumber its forwarding jobs that ran, and they pair with them, in
  order, for the lag.
- **Time.** About 3 minutes per repeat.

## Limits

What the documents leave out: how far the numbers can be trusted.

- **One machine, a few runs.** 60 s windows for the instructions, a multiple of the 30 s period of sqlane's stall
  recovery, and 3 runs of each: the documents give the medians and the largest difference between the runs of a
  library, from `samples`. The latencies and the schedules come from one run (differences of about 10% are noise). The setups don't have the same capacity: pg-boss has its slots per queue, the others 8 in all.
- **The two phases agree.** On the PC run of 18 November 2026 (`--parallel 8`, 3 runs of each phase), the medians of
  phase B's instructions per job were within 4% of phase A's at steady load on all 9 tracks, and the outliers showed
  up in both: running the tracks together does not change the instructions.
- **The latency is a model.** netem delays every packet on the loopback by the same 0.5 ms, with no jitter, loss or
  bandwidth limit: it counts round trips, not a real network.
- **What the database counts.** On PostgreSQL, the processes of its connections only, not autovacuum or the
  checkpointer. On Linux, a counter opens up to 50 ms after a thread starts: the pools keep their connections, so a
  window loses next to nothing.
- **Statements and commands.** A statement or a command is not a unit of cost: one may scan a table, another touch a
  row. They count round trips and work items; the instructions give the cost.
- **Outliers come from the database server.** A run of a library can cost up to about twice its median per job, with
  the same statements and the same CPU in the library's processes: only the database's instructions grow. Periodic
  work of the PostgreSQL server falls in some windows and not in others; the median keeps the typical run.
- **Throughput: one backlog, one worker.** The rate depends on the size of the backlog (a larger table can cost a
  library more per claim) and on the slots: one size and 8 slots for every library. 50,000 jobs last 20 s at 2,500
  jobs/s: a faster track empties the backlog sooner, and its row says so (`drained`). The handlers do nothing, so the rate
  is the queue's own ceiling, not an application's, and no producer runs during the window.
- **Schedule lags aren't in the documents.** They depend on how many runs fire in the same second on the machine;
  `results.json` keeps them.
- **The slot of a scheduled job.** sqlane and River give the handler the slot (`scheduledAt`), Graphile Worker the
  payload's `_cron.ts`, BullMQ `prevMillis`, Izi Queue `meta.cronMinute`. Sidequest's slot is the minute of the job's
  insert, Boring Node Queue's the minute a worker took it: right while the lag stays under a minute.
- **One job per slot.** For sqlane it is enforced, not measured: the job id `<name>:schedule:<key>:<slot>` is the
  primary key. The runs cover a steady state only, not a leader change, a crash, a missed slot or clock skew.
