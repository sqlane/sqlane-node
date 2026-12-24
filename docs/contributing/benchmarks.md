# Benchmarks

The benchmarks have two jobs: to catch a performance regression of sqlane before it ships, on every supported
database, and to compare sqlane with other job queues for the [benchmark](../benchmark.md).

| Command                            | What it does                                                                                                                    | Time              |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| `pnpm bench:statements`            | Statements, rows and blocks of sqlane's hot paths on each supported version, against a snapshot                                 | 2 min (CI)        |
| `pnpm bench:regression`            | CPU instructions and statements per operation: the working tree against `main`                                                  | 7–8 min           |
| `pnpm bench:vs-other-libs`         | The feature checks of sqlane and seven other queues ([bench/compare](../../bench/compare/README.md))                            | 19 min            |
| `node bench/compare/v2/matrix.mjs` | The performance comparison: a container per role, drain and fixed-rate passes ([matrix.mjs](../../bench/compare/v2/matrix.mjs)) | hours             |
| `node bench/compare/v2/pages.mjs`  | The benchmark pages, their charts and data, and the README's summary, from the results of the passes                            | seconds           |
| `pnpm test:scale`                  | A million database-defined schedules on each database ([Scale](#scale))                                                         | 11 min a database |

## Regressions

The eight hot paths: `enqueue` in a transaction of its own, `enqueueMany` of 100, a job claimed, run and completed over
1000 lanes, idle with 1000 lanes, a schedule firing (1000 schedules), a job with keys of global concurrency
limits, a job with a key of a global rate limit (`global_rate_limits`), and a job enqueued with `replyTo` whose end adds
a reply job that runs too (`reply`, per job with its reply). The rate limit has quota to spare, so no job waits:
the counts are what each job with a rate limit key pays, not the timer that unblocks the jobs over the limit. Progress
has no scenario: how many writes `setProgress` makes depends on a timer (`progressInterval`); a job that does not call it
sends no statement more, which `run` checks.

**`pnpm bench:statements`** runs them as fixed sequences of public calls (`bench/regression/scenarios.mjs`) on each
supported version in a container, and counts the statements, the rows and the blocks from the database's own
statistics (`pg_stat_statements`, `performance_schema`). It runs one more: `paused_lane_blocked`, a lane that shares a
key with a globally paused lane of 1000 blocked jobs, so each unblock of the key reads past them (its setup blocks
them with one `UPDATE`). And two of the database-defined schedules: `schedule_database`, one time of 1000 of them
(`every: '10s'`, one lane, fired by a `defineDatabaseScheduleFiring`), and `idle_poll`, the read that a started runner with
handlers of 1000 lanes and no such schedule makes at each poll (one statement, a skip over the lanes that have such
schedules, which lists no lane; its polls for due jobs are left out).
CI fails when a count leaves the range of
`bench/regression/snapshot.json`, with a margin of 2% for statements and 20% for rows and blocks; one more statement
per operation leaves it in every scenario. A change of a hot path that adds or removes statements on purpose updates
the snapshot: `pnpm bench:statements:update` runs each scenario 10 times and keeps the range (about 20 minutes).
`--db mysql-8.4` and `--scenario run` narrow a run.

**`pnpm bench:regression`** runs the same hot paths under steady load in separate processes (`bench/regression/app.mjs`), on
PostgreSQL, MySQL and MariaDB from binaries, for the working tree and a baseline (`--ref main`, the default; `--ref .`:
the working tree itself; a ref is `v12.0.0` or later). Per operation it reports the CPU instructions of the sqlane processes and the database
server, and the statements. A difference beyond ±5% in instructions or ±3% in statements reruns that pair once, and only
a confirmed slowdown fails. A scenario that needs an export the baseline lacks (its `requires` in `ab.mjs`: a feature
newer than the ref) shows n/a and does not fail. Each run starts on a fresh database; after its setup, the server
restarts cleanly (InnoDB with a slow shutdown), so no background work of the migrations falls in the window.
Before the window, the sqlane processes run a minor GC, so a GC in the window comes from its own allocations, not from
a start-up that differs between the versions. `--db`, `--scenario` and `--window` narrow a run; `--save <file>` writes the numbers.

### Contention

Four more scenarios of `pnpm bench:regression` run only when named with `--scenario`: they are not in the default run
nor in the published numbers. They measure what concurrency and rate limits cost when jobs wait on them, against the
same work without limits.

| Scenario                  | Workload                                                                 |
| ------------------------- | ------------------------------------------------------------------------ |
| `contention`              | The realistic trace, with the limits of its lanes                        |
| `contention_plain`        | The same trace, without limits                                           |
| `contention_stress`       | The stress trace: every job with 2 to 5 concurrency limits of max 1 to 5 |
| `contention_stress_plain` | The same trace, without limits                                           |

A trace (`bench/regression/trace.mjs`) is generated ahead from a seed (`--seed`, default 1), the same in every process
and on both refs: per job, its time, name, payload, duration and outcome. A producer replays it from its start; 2
workers with `localMaxConcurrency: 10` each run its jobs, each for its duration. The jobs arrive at 100/s (Poisson),
and at 300/s in a burst of 2 s every 10 s, over 1000 lanes (Zipf). A job runs for about 20 ms (300 ms for the slow
lanes, which get 5% of the jobs; log-normal, σ = 1, at most 2 s: 56 ms on average), so the workers use about 6 of their
20 slots, and 17 in a burst. 1% of the jobs throw once and run again after 200 ms, and 0.2% of them throw a
`RateLimitedError` (retryAfter 1 s) once. A payload has a tenant (1000, Zipf), a user of the tenant and an integration,
which the keys of the limits come from. In the realistic profile, 70% of the lanes have no limit, 15% one, 10% two or
three, 5% four or five, out of 8: per tenant, per user, per integration (max 1 to 5), and shared (max 5 to 50); 10% of
the lanes with a limit also have a rate limit (per tenant 10/s, or shared 50/s). The generator fails, and names the
key, if a key has no steady state: on average, its work must stay under 80% of its max (the busiest key of the
realistic trace is at 16%, of the stress trace at 35%), and its starts under 80% of its rate (4%). So jobs wait on
their keys in the bursts, and the queue drains between them.

Their warm-up is 30 s and their window 60 s (unless `--warmup` or `--window`): a pair of runs takes about 3 minutes,
a rerun as long again; the four scenarios take 16 to 17 minutes on the Linux machine, the databases in parallel. The
verdict is per completed job, as in `run` (a job that ran twice counts once: its second attempt is its cost). When jobs
wait, the work per job depends on the timing, so the same tree spreads by more than the ±5% and ±3% of the other
scenarios: by up to 14% in instructions and 13% in statements (`contention`) over three runs on the Linux machine.
Each scenario has thresholds of its own (`CONTENTION_THRESHOLDS` in `ab.mjs`), its spread rounded up: `contention`
±14% / ±13%, `contention_plain` ±5% / ±5%, `contention_stress` ±9% / ±5%, `contention_stress_plain` ±7% / ±6%. The
report adds:

- **The penalty of the limits**: instructions and statements per job with limits against without, per tree.
- **The latency** from the enqueue to the first start, p50, p95 and p99, of the jobs that started in the window: each
  worker keeps a histogram in memory (buckets of 4.4%), read with its counts at the edges of the window.
- **The blocked share**: the jobs that started in the window and waited on a full key. sqlane does not say which jobs
  it blocked, so it is an estimate from the runs (each worker keeps the job, start and end of each run in memory, and
  sends them once, after the window): between its enqueue and its start, one of the job's concurrency limit keys had
  its max of runs, or one of its rate limit keys had no quota.
- **The guard**, from the same runs: no concurrency limit key ran more jobs at once than its max, and no rate limit key
  started more than `max + burst − 1` jobs in any window of its period (less 100 ms: a run starts a little after its
  claim). A violation fails the run.
- **The repeated runs**: the runs that the trace does not explain (a job runs once, twice if it throws once), in the
  whole run: a job that ran again after a stall, or twice at once. Reported, not a failure.
- **The internal errors**: the `error` events of sqlane in the window, such as a deadlock of a periodic sweep under
  contention. sqlane goes on after one, so these runs do too (the other scenarios fail on any error).

```sh
pnpm bench:regression --ref . --scenario contention --scenario contention_plain \
    --scenario contention_stress --scenario contention_stress_plain
```

### Backlog

One more scenario runs only when named: `backlog`, a deep backlog over many lanes, drained while enqueues go on. Its
setup analyzes the empty jobs table, as autovacuum leaves a queue that drained. Two workers of 200 slots each, with a
local concurrency limit of 4 per name and jobs of 1 ms, start on it, and the producer calls `enqueueMany` twice a
second for 10 s, so that the workers run their statements on a small table. Then it enqueues 200,000 jobs at once, and
goes on with 30 calls a second (about 9,000 jobs/s), each of 100 to 500 jobs, going round the 1000 names. Its warm-up
is 25 s and its window 20 s; the operation is a completed job. A plan that a worker kept from the empty table, or a
claim whose cost grows with the busy names, shows as instructions per job, several times as many: main before the
plans of the workers' statements followed the size of the table took 7.0 M per job on PostgreSQL on the Mac, and 0.9 M
after. The work per job depends on the timing (how many rows a claim finds), so its threshold is ±15% of the
instructions, not measured on the Linux machine; the statements per job do not decide, as they fall when the claims
grow, which they do when a worker slows down.

```sh
pnpm bench:regression --scenario backlog --db postgres
```

On macOS, the servers come from Homebrew (`postgresql@17`, `mysql@8.4`, `mariadb@11.8`; `PG_BIN`, `MYSQL_BIN`,
`MARIADB_BIN` for others), and the counters from `bench/lib/proc_usage.py`. On Linux, `bench/run_linux.sh regression` runs it
in the container of `bench/compare/linux.dockerfile`, with the counters of `bench/lib/proc_usage_linux.py`.

## Publishing

The benchmark pages' charts and the README's summary come from the passes of the v2 comparison on one Linux machine
with Podman (`bench/compare/v2/results/<pass>`); the commands of every pass of the pages are in
[the results' README](../../bench/compare/v2/results/README.md#rerun):

```sh
# a pass: its steps, then its CSVs
node bench/compare/v2/matrix.mjs run --pass <pass> --drain
node bench/compare/v2/matrix.mjs merge --pass <pass>
# the pages, their charts and data, and the README's summary
node bench/compare/v2/pages.mjs
```

The regression numbers of sqlane on each backend come from `bench/run_linux.sh regression --ref . --save
bench/regression/results.json`. It has no Linux numbers yet for `schedule_end` and `schedule_database`: the next run
adds them.

`kernel.perf_event_paranoid` must be 1 or less on the host, or the counters see user space only: the results say so
(`kernelCounted`), and the runs warn.

## Scale

**`pnpm test:scale`** (`test/scale/schedules_scale.test.js`) puts a million database-defined schedules in one table and
checks what a large user meets: the sync of
[Let users schedule their own jobs](../guides/let_users_schedule_their_own_jobs.md#sync-the-schedules-from-the-settings-table)
over a million settings rows (one page in memory, a few statements per 1000 rows, untouched rows keep their times and
pauses, two syncs at once and a user's edit end correct), 52,000 monitors in chunks of `upsertMany`, the rows each filter and order of
`schedules.list` reads, 200,000 schedules due at one time (every one gets its job, then the jobs run and their ends
reach the rows), the same 200,000 with `jitter: '10m'` fired over 10 minutes, and `no_runner` over a lane that no
runner fires. It is not part of `pnpm test`:
run it by hand before a release.

```sh
# each database of the containers, one after the other
pnpm test:scale
# one of them
SQLANE_SCALE_DATABASES=postgres-18 pnpm test:scale
# fewer rows (default 1,000,000; the cohorts are a fifth)
SQLANE_SCALE_SIZE=100000 pnpm test:scale
# also append the results as one JSON line per database
SQLANE_SCALE_OUT=scale.jsonl pnpm test:scale
```

A test fails after 30 minutes, so a hung statement fails instead of running for hours; each takes a few minutes at a
million rows, the jitter cohort about 11.

Results at a million rows, measured in December 2026 on an Apple M1 Pro with the databases in Docker Desktop:

| At a million rows                                     | PostgreSQL 18          | MySQL 8.4               | MariaDB 11.8            |
| ----------------------------------------------------- | ---------------------- | ----------------------- | ----------------------- |
| Sync that creates 998,000                             | 131 s, 8 statements    | 129 s, 7 statements     | 118 s, 7 statements     |
| Sync that changes nothing                             | 77 s, 3 statements     | 100 s, 3 statements     | 96 s, 3 statements      |
| Two syncs at once, with users' edits                  | 115 s                  | 142 s                   | 141 s                   |
| Heap of the syncing process                           | ≤ 254 MB               | ≤ 280 MB                | ≤ 279 MB                |
| 52,000 monitors: created, then unchanged              | 1.7 s, 0.5 s           | 2.5 s, 1.6 s            | 2.2 s, 1.6 s            |
| 200,000 due at one time: every job added              | 27 s (7447 jobs/s)     | 44 s (4581 jobs/s)      | 43 s (4624 jobs/s)      |
| Their jobs run, then the ends of held rows reach them | 895 jobs/s, then 2.2 s | 3279 jobs/s, then 3.4 s | 3233 jobs/s, then 2.9 s |
| The same 200,000 with `jitter: '10m'`: jobs a minute  | 19,806–20,128          | 19,806–20,128           | 19,806–20,128           |
| Their jobs after their due time: median, p99, max     | 64, 129, 190 ms        | 125, 282, 375 ms        | 152, 297, 353 ms        |

Statements are those of `upsertMany`, per 1000 rows. Two syncs at once end with the same rows as one; the MariaDB
syncs run some transactions again, after `ER_CHECKREAD` of its `innodb_snapshot_isolation` (884 of about 2000). No
job of either cohort was late or missing. The jobs a second of a run count the ends that the worker reports
(`localMaxConcurrency: 50`, one worker process). The jitter offsets come from a hash of the key, so all three databases
add the same number of jobs in each minute. The cohort rows come from a run of the cohort tests alone
(`-t cohort`), after the last change of the ends; the other rows, from a run of the whole file.

Rows that `schedules.list` reads for a page of 100 (the first page, then the next), counted by the database:
`pg_stat_user_tables` and `pg_stat_user_indexes` on PostgreSQL (the lower of two
runs), `Handler_read%` on MySQL and MariaDB (about four per row: the index entry, the row, and the steps between
them; compare a database with itself):

| `list` with                                   | PostgreSQL 18   | MySQL 8.4       | MariaDB 11.8    |
| --------------------------------------------- | --------------- | --------------- | --------------- |
| no filter                                     | 109 / 109       | 412 / 411       | 405 / 405       |
| `lane`                                        | 109 / 309       | 411 / 411       | 405 / 405       |
| `labels`                                      | 210 / 410       | 512 / 512       | 506 / 506       |
| `lane` + `labels`                             | 210 / 410       | 512 / 512       | 506 / 506       |
| `definedIn: 'code'`                           | 8               | 12              | 7               |
| `lane` + `definedIn: 'database'`              | 110 / 309       | 412 / 411       | 406 / 405       |
| `paused: true`                                | 126             | 168             | 162             |
| `lane` + `paused: false`                      | 111 / 310       | 413 / 412       | 407 / 406       |
| `minFailedJobsInARow: 1`                      | 53,082 / 1,120  | 20,412 / 20,412 | 20,407 / 20,407 |
| `lane` + `minFailedJobsInARow: 1`             | 20,109 / 20,109 | 20,412 / 20,412 | 20,407 / 20,407 |
| `minOverdue: '1s'`                            | 104,008 / 109   | 52,311 / 52,211 | 52,406 / 52,306 |
| `firingProblem: 'no_runner'`                  | 326 / 325       | 957 / 954       | 1,052 / 1,049   |
| `lane` + `firingProblem: 'no_runner'`         | 119 / 116       | 526 / 523       | 622 / 619       |
| `firingProblem: 'job_not_added'`              | 10              | 3               | 2               |
| `orderBy: 'nextScheduledAt'`                  | 109 / 111       | 411 / 411       | 405 / 405       |
| `lane` + `orderBy: 'nextScheduledAt'`         | 109 / 109       | 411 / 411       | 405 / 405       |
| `paused: true` + `orderBy: 'nextScheduledAt'` | 126             | 168             | 162             |

`minFailedJobsInARow` (20,000 match) and `minOverdue` (52,000 match) read every matching row of the page's index and
sort them, as [the API](../api.md) says; a page of the other filters reads about its 100 rows, next to a million.

## The three numbers

`bench/lib/proc_usage.py` (macOS) reads two hardware counters per process with `proc_pid_rusage`, and the CPU time from
`ps`; `bench/lib/proc_usage_linux.py` (Linux) opens them on every thread with `perf_event_open`, and reads the CPU time
from `/proc`.

- **Instructions retired**: how much work the code does. It does not depend on the core type, the clock or the load of
  the machine, so two runs agree within about 3%. Compare variants with it.
- **Cycles**: the time the CPU spent, without the clock speed. It still depends on the core type and on how warm the
  caches are.
- **CPU time**: what you pay for. It depends on everything above, and on the clock.

Instructions and cycles can move apart. In this example, `main` spent most of its work in one tight loop over 1000
lanes, at 3.5–5 instructions per cycle. The working tree removed that loop; the work left is a few statements per job,
each after an idle gap, on cold caches, with syscalls and wake-ups, at 0.7–1 instruction per cycle. So instructions
fell 97% and cycles 78%. Report both: instructions for the work removed, cycles or CPU time for the cost.

## Pitfalls

What made earlier measurements wrong:

1. **CPU time of a light process on Apple Silicon.** A process that wakes 20 times per second runs on an efficiency
   core or a slow clock when the machine is quiet, and on a fast core when it is busy. The same producer cost 1.1 ms
   per job next to a busy database and 3.8 ms next to an idle one. Running both variants side by side does not fix
   it: each process lands on its own mix of cores. Compare instructions instead.
2. **Profilers cost CPU.** The Node inspector at a 200 µs sampling interval adds about 2 ms of system time per job to
   the process. Use a profile for where the time goes, a run without profiler for how much.
3. **Docker Desktop.** The database runs in a Linux VM. About half of its CPU went to the bridge network and netfilter
   of Docker, which a production database does not pay. Docker is fine to profile the database with `perf`; take the
   numbers from the host.
4. **`perf record -a` in Docker** records every container of the VM, also the ones of a test run. Filter by the cgroup
   of the database container (below).
5. **Processes that exit lose their counters.** The pools of the benchmarks have no idle timeout, and the worker and
   producer live until the second reading, so their connections do too.
6. **Statement statistics are not CPU.** `pg_stat_statements` gives execution and planning time; the
   `performance_schema` of MySQL and MariaDB gives latency, so its `COMMIT` includes the wait for the disk.
7. **Unix sockets** in a long temporary path exceed the 104-byte limit of macOS: the benchmarks use TCP.

## Finding where the cost is

`pnpm bench:regression` says how much. These say where.

**Node.** A CPU profile of the worker or the producer, for the measured window only:

```js
import { Session } from 'node:inspector/promises';

const session = new Session();

session.connect();
await session.post('Profiler.enable');
await session.post('Profiler.start');
// … the window …
// Write it as a .cpuprofile: Chrome DevTools opens it
const { profile } = await session.post('Profiler.stop');
```

Sum the samples by function (self time) and by caller chain (inclusive time). `node --cpu-prof` also works, but covers
the start-up too.

**PostgreSQL statements.** Load `pg_stat_statements` with planning time:

```sh
postgres -c shared_preload_libraries=pg_stat_statements -c pg_stat_statements.track_planning=on
```

Reset it after the warm-up (`SELECT pg_stat_statements_reset()`), then read `calls`, `total_exec_time`,
`total_plan_time` and `shared_blks_hit` per job. Planning time above execution time means that a prepared statement
does not get a cached plan: check `generic_plans` and `custom_plans` in `pg_prepared_statements` after a few
`EXECUTE`s. `EXPLAIN (ANALYZE, BUFFERS)` compares rewrites of one statement.

**PostgreSQL internals with `perf`.** In Docker, on the database container, by its cgroup:

```sh
# An image with perf: FROM debian:bookworm-slim, apt-get install linux-perf
CID=$(docker inspect -f '{{.Id}}' <container>)
docker run --rm --privileged --cgroupns=host --pid=host -v "$PWD/out":/out perf-image \
    perf record -e cpu-clock -F 499 -a -G "docker/$CID" -g -o /out/perf.data -- sleep 30
```

For the symbols, copy the binaries out of the database container into a directory (`docker cp -L
<container>:/usr/lib/postgresql/15/bin/postgres symfs/usr/lib/postgresql/15/bin/`, and `libc.so.6`). Then
`perf report --symfs symfs --kallsyms kallsyms --comm postgres --children --sort sym`, where `kallsyms` is a copy of
`/proc/kallsyms` read in a privileged container after `echo 0 > /proc/sys/kernel/kptr_restrict`. The inclusive view
splits the time into planning (`pg_plan_queries`), parsing (`pg_parse_query`), execution (`standard_ExecutorRun`),
commits (`XLogFlush`) and the network (`secure_read`, `secure_write`). The binaries of the official image keep their
exported symbols; static functions show as addresses.

**MySQL and MariaDB statements.** `performance_schema.events_statements_summary_by_digest`, reset with `TRUNCATE`
after the warm-up. MariaDB needs `--performance-schema=ON`. Its times are latency (pitfall 6): use `COUNT_STAR` and
`SUM_ROWS_EXAMINED` per job to compare variants.

**On Linux,** `perf stat -e instructions,cycles -p <pid>` gives the same counters as `proc_usage.py`.
