# @sqlane/core

## 12.5.0

### Minor Changes

- [#243](https://github.com/sqlane/sqlane-node/pull/243) [`95a80e7`](https://github.com/sqlane/sqlane-node/commit/95a80e750ad8d988d2fb196f02ba2012a49fc085) - A lane can now have a `fairGroup` and global limits together, for concurrency and for rate. Customers take turns, and the
  limits hold in all processes:

    ```ts
    const provider = defineConcurrencyLimit({ name: 'email_provider', max: 10 });

    const sendEmail = defineLane<{ customerId: string, to: string }>({
        name: 'send_email',
        timeout: '1m',
        fairGroup: ({ payload }) => payload.customerId,
        globalConcurrencyLimits: () => [provider],
    });
    ```

    At most 10 emails go out at once. A customer with 100,000 emails does not hold back a customer with 2. Until now,
    `defineLane` refused the two options together. See
    [Fair groups with global limits](https://sqlane.com/learn/limits-and-fair-share#fair-groups-with-global-limits).

    - **Migration `0015_limit_turns`.** Only such a lane needs it; all other lanes run with or without it. On PostgreSQL, it
      blocks writes to the jobs table while it builds its two indexes.
    - **Deploy order:** run `schema.migrate()`, then start the new workers, then deploy the code that enqueues. See
      [the steps, and the way back](https://github.com/sqlane/sqlane-node/blob/main/docs/migrations/12.md#upgrade-to-use-fair-groups-with-global-limits).
    - **Status.** A waiting job of such a lane is `blocked` while one of its limits is full, and `pending` while it waits for a
      worker. In your own SQL on sqlane's tables, its `status` column does not say this: use `sqlane.jobs` and `sqlane.lanes`.
    - **A job that needs two busy limits** can wait for minutes. Better split it into two jobs with one limit each.
    - On MySQL, the new index makes bulk enqueues about 9 % slower, for all lanes.

## 12.4.2

### Patch Changes

- [#239](https://github.com/sqlane/sqlane-node/pull/239) [`466a8bf`](https://github.com/sqlane/sqlane-node/commit/466a8bf3970b3390ab5c91436fe60fbbe6b2cca8) - A lost database connection no longer ends your process. With the pg adapter, and with Drizzle over node-postgres, the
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

- [#240](https://github.com/sqlane/sqlane-node/pull/240) [`48ca10e`](https://github.com/sqlane/sqlane-node/commit/48ca10e70a87fc5d13a7ddfdc24f396dd226e062) - The README, the quick start and the examples with node-postgres now add the `error` listeners that every pg `Pool` needs.
  Without them, a lost connection ends the process. Did you copy your pools from an older version? Add the listeners there
  too.

## 12.4.1

### Patch Changes

- [#232](https://github.com/sqlane/sqlane-node/pull/232) [`bf17159`](https://github.com/sqlane/sqlane-node/commit/bf17159163adfe3f8199720ae91fea25ebb3c8d1) - PostgreSQL: lanes with global limits stay fast behind a deep backlog. With 100,000 waiting jobs, 4 workers with 10 slots
  each now run about 4 times as many jobs per second with a concurrency limit, and about 45 times as many with a shared
  rate limit. With 100,000 jobs blocked on one key, the end of a job read the whole jobs table (about 300 ms); it now reads
  the jobs that it unblocks (1 ms). Which jobs start, and in which order, does not change. MySQL and MariaDB did not have
  the problem.

- [#235](https://github.com/sqlane/sqlane-node/pull/235) [`20e60a9`](https://github.com/sqlane/sqlane-node/commit/20e60a938c5026e09e0ccf0e13001e5a585b8ef8) - Lanes with `fairGroup` stay fast with many groups. A claim read every group with pending jobs; it now reads only the next
  ones that it needs. Jobs per second of a lane with 100,000 waiting jobs, with 4 workers of 10 slots each and empty
  handlers:

    | Groups | PostgreSQL 18 | MySQL 8.4     | MariaDB 11.8  |
    | ------ | ------------- | ------------- | ------------- |
    | 10     | 4,750 → 4,850 | 2,110 → 2,210 | 2,740 → 3,070 |
    | 1,000  | 1,350 → 4,250 | 1,680 → 1,790 | 2,840 → 3,560 |
    | 10,000 | 270 → 4,950   | 660 → 1,740   | 1,160 → 3,700 |

    On PostgreSQL, a job added to a lane where 10,000 groups wait for later jobs starts after about 4 ms instead of 180 ms.

    One case hardly gains on MySQL and MariaDB: a backlog of due jobs in a few groups, next to thousands of groups with only
    delayed jobs. With 5 and 10,000 such groups, MySQL runs 830 jobs per second instead of 780, MariaDB 1,250 instead of
    1,180, and PostgreSQL 1,900 instead of 280.

    The order in which the groups take turns does not change. No migration.

- [#236](https://github.com/sqlane/sqlane-node/pull/236) [`100849f`](https://github.com/sqlane/sqlane-node/commit/100849fbdb8c284a3b2cefd8eb7ce027a2626546) - Due jobs of a lane with global limits no longer wait for the next poll (5 seconds by default) after a job that shares
  their key. A claim that found several due jobs of one key started one, and forgot the others when no blocked job was
  left on the key. They now start as soon as the key has room.

- [#237](https://github.com/sqlane/sqlane-node/pull/237) [`1c9ea00`](https://github.com/sqlane/sqlane-node/commit/1c9ea00576f08ee932b5ef2b16951d46ac4ee024) - MySQL and MariaDB: far fewer lock conflicts between workers that run jobs with global limits. Rate limits gain the most:
  with 12 worker processes, MySQL had 127 to 237 deadlocks per test run, and now has 0 or 1; MariaDB 11.8 had 58 to 182,
  and had none in the same test. With 3 concurrency keys per job, MySQL had about 100 deadlocks in 12 seconds, and now has
  fewer than 10. "Record has changed since last read" on MariaDB is much rarer too. No job was lost by these errors: you
  saw most of them in the debug log and in the metrics of the database, and some as `error` events. A few can still come.
  Which jobs start, and in which order, does not change. PostgreSQL did not have the problem.

    During a rolling deploy on MySQL, while old and new workers run together, jobs with both rate limits and concurrency
    limits can cause more deadlocks than before: sqlane tries them again, and it ends when the last old worker stops.

- [#233](https://github.com/sqlane/sqlane-node/pull/233) [`c0a8514`](https://github.com/sqlane/sqlane-node/commit/c0a851496687eec83a47a740c2f79f9b418b5088) - Two long waits of jobs with global limits are gone:

    - A flood of due jobs on one full key no longer holds up the other jobs of its lane. A runner went through 500 of these
      jobs per poll interval: with 3,000 of them, a job of another key waited 25 seconds. It now goes on at once.
    - A job with several keys can get its turn on one key, and then still have to wait for another. The next job of the first
      key started up to 30 seconds later: it now starts at once. Behind many such jobs, it waits about 0.1 seconds for each
      of them.

- [#235](https://github.com/sqlane/sqlane-node/pull/235) [`20e60a9`](https://github.com/sqlane/sqlane-node/commit/20e60a938c5026e09e0ccf0e13001e5a585b8ef8) - In a lane with `fairGroup`, the jobs without a group now get as many slots as a named group. A claim started at most 2 of
  them, however many slots were free: with 10 free slots, jobs of a group `a` and jobs without a group got 8 and 2 slots,
  now 5 and 5. A lane with only jobs without a group fills its free slots in one claim, not in several.

## 12.4.0

### Minor Changes

- [#230](https://github.com/sqlane/sqlane-node/pull/230) [`ea54292`](https://github.com/sqlane/sqlane-node/commit/ea542929d0258b80bf1cb109992936079077bfd1) - sqlane logs errors under the field `err`, not `error`. pino serializes an `Error` only under `err` by default, so with
  `logger: pino()` each entry about an error had `"error":{}`: it now has the type, the message and the stack. If you read
  `error` from the log entries of sqlane, read `err`; a pino serializer for `error` that you set for sqlane can go. The
  `error` field of the events that `onEvent` gets does not change.

## 12.3.3

### Patch Changes

- [#228](https://github.com/sqlane/sqlane-node/pull/228) [`4dfff3d`](https://github.com/sqlane/sqlane-node/commit/4dfff3d3a0ed85676aa59734134a914eb7fefe11) - The docs moved from node.sqlane.com to [sqlane.com](https://sqlane.com). The links of the README, the `homepage` of the
  package and the `docsUrl` of errors name the new address: `https://sqlane.com/api#lease_lost`. Links to
  node.sqlane.com, such as the `docsUrl` of older versions, no longer work: use the same path on sqlane.com.

## 12.3.2

### Patch Changes

- [#226](https://github.com/sqlane/sqlane-node/pull/226) [`635d090`](https://github.com/sqlane/sqlane-node/commit/635d090b939191faf91e4ade74b24a0247a5a3a1) - The README links a new benchmark of 8 Node.js job queue setups from 10 to 10,000 lanes: a short page,
  [node.sqlane.com/benchmark](https://node.sqlane.com/benchmark), and a full report. The old performance page sends there.
  The code does not change.

## 12.3.1

### Patch Changes

- [#223](https://github.com/sqlane/sqlane-node/pull/223) [`14582c1`](https://github.com/sqlane/sqlane-node/commit/14582c12786c171fbde00a256c56b4c1f1556799) - On PostgreSQL, a claim of several lanes with deep backlogs is faster. The planner estimated the rows that a claim
  locks in each lane at a tenth of the lane's pending jobs, so with about 35,000 pending jobs a lane the claim's cost
  passed `jit_above_cost` and PostgreSQL JIT compiled each claim: about 35 ms for a few jobs. A drain of 1M jobs over 10
  lanes ran 1.8k jobs/s; it now runs 8k–13k jobs/s, as with JIT off. The estimate is now the free slots of the claim.

## 12.3.0

### Minor Changes

- [#222](https://github.com/sqlane/sqlane-node/pull/222) [`acedab5`](https://github.com/sqlane/sqlane-node/commit/acedab5381bfe97b9626559572a5ced7e1477760) - `enqueueMany` adds jobs of several lanes in one call: put a `lane` on each job, and none at the top,
  `enqueueMany({ connection, jobs: [{ lane, payload, ...settings }] })`. A transaction that enqueued over 50 lanes made 50
  round trips; it now makes one: one statement on PostgreSQL, one transaction on MySQL and MariaDB. Each job takes the
  settings of its own lane and is typed by it, the results keep the order of the jobs, and all jobs commit or roll back
  together. Each lane that gets a job wakes its runners once: one hint, or one PostgreSQL `NOTIFY`, per lane. A `lane` at
  the top and on a job is an `InvalidParamsError`. The form with one `lane` at the top is unchanged. New types:
  `EnqueueManyLaneJob`, `EnqueueManyLanesParams`.

### Patch Changes

- [#222](https://github.com/sqlane/sqlane-node/pull/222) [`acedab5`](https://github.com/sqlane/sqlane-node/commit/acedab5381bfe97b9626559572a5ced7e1477760) - On PostgreSQL, a claim of many lanes with a local concurrency limit each (`localConcurrencyLimits`) is faster: it took
  its rows one at a time, each step sorting all the locked rows again, so a claim of 1,000 busy lanes with 200 free slots
  took about 0.7 s. When no lane has more than one local limit, the claim now takes its rows in one window function and
  one sort: about 15 ms for the same claim. The jobs it starts do not change. Lanes with several local limits keep the
  row-by-row walk.

- [#222](https://github.com/sqlane/sqlane-node/pull/222) [`acedab5`](https://github.com/sqlane/sqlane-node/commit/acedab5381bfe97b9626559572a5ced7e1477760) - On PostgreSQL, a runner no longer slows down to a crawl when a backlog builds up on a queue that was small or empty
  when it started. With prepared statements (the default of `pgAdapter` and postgres.js, `prepare: true` elsewhere), each
  connection kept the plans that PostgreSQL made for the table as it was then: on a small table, a sequential scan of
  the jobs for each claim and completion, and for each step of the probe of all lanes. Once the table held a backlog,
  claims took tens of milliseconds, a probe could take seconds, and the backlog kept growing until the next analyze of
  the table. The statements of a runner on the jobs (probes, claims, lease renewals, results, recovery) are now prepared
  again each time the jobs table grows or shrinks 4×, so their plans fit the table as it is. sqlane reads the table's
  size at most once a second while it works on jobs, without reading the table; an idle runner never reads it.

    On 1,000 lanes with 4 runners of 200 slots, a local limit of 4 per lane, 1 ms jobs and 10,000 jobs/s enqueued in
    batches of 100, from an empty table: 2,800 → 10,500 jobs/s (all that was enqueued), p99 latency 40 s → 0.07 s.

## 12.2.3

### Patch Changes

- [#218](https://github.com/sqlane/sqlane-node/pull/218) [`4d01e39`](https://github.com/sqlane/sqlane-node/commit/4d01e39977553f7c208f7778051e7f5b2ed98a04) - A runner with many busy lanes claims faster. A claim of several lanes locked up to all the free slots of each lane, to
  start at most that many jobs: with 100 free slots, 100 rows in each of 100 lanes (10,000) to start 100. Each lane now
  locks at most twice its share of the free slots, and at least one row. The lanes and the jobs a claim starts do not
  change, except when a lane has fewer due jobs than its cap, other processes hold them, or lanes share a local limit: the
  slots that it leaves go to the others' next rows, up to their own share again, then, in the same turn, to the lanes that
  used up their caps.

    Local concurrency limits with room for all the free slots are left out of a claim, as they cannot bind in it: on
    PostgreSQL its rows are then taken in one order, not one at a time.

## 12.2.2

### Patch Changes

- [#207](https://github.com/sqlane/sqlane-node/pull/207) [`cc0dc86`](https://github.com/sqlane/sqlane-node/commit/cc0dc864def5e7db908785ba8a12935bb230d929) - The README shows one logo that reads on light and dark pages: the pair of logos followed the system's theme, not
  GitHub's, so a dark system with GitHub's light theme showed the dark logo on a light page. The website,
  [node.sqlane.com](https://node.sqlane.com), serves the newest docs at URLs that stay when the next major comes out
  (`/api`, not `/v12/api`); the old URLs send there, with their `#anchor`. Its page titles say what sqlane is, and the
  comparison pages name the libraries they compare. The code does not change.

## 12.2.1

### Patch Changes

- [#202](https://github.com/sqlane/sqlane-node/pull/202) [`eb58bf1`](https://github.com/sqlane/sqlane-node/commit/eb58bf16c3ac17885031a153f1427e6d117fbd92) - A new logo: the tail of the `q` runs on as a lane under `lane`, where jobs of different sizes wait, the one being
  served in amber. It is in the README and on the website, [node.sqlane.com](https://node.sqlane.com), with a new favicon
  and link preview. The website also serves `/favicon.ico`, gives its 404 page the look of the docs with links into the
  newest major, shows more of the home page's code on phones, and colours the browser's bar with the page's background.
  The upgrade guides read on GitHub, from one [Upgrading](https://node.sqlane.com/upgrading) page that lists each major
  with what changes and the schema migrations it needs; the old URLs of the guides send to their files on GitHub.
  The description of the package on npm becomes the website's: "Background jobs that commit with your data: a job queue
  for Node.js in PostgreSQL, MySQL or MariaDB". The code does not change.

## 12.2.0

### Minor Changes

- [#200](https://github.com/sqlane/sqlane-node/pull/200) [`18edd19`](https://github.com/sqlane/sqlane-node/commit/18edd194638de0cb041cab90dc85dfd7aed723d9) - The crash-recovery time can be set: `createSqlane({ leaseDuration })`, from `'10s'` to `'1d'`, default `'4m'` (as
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

## 12.1.1

### Patch Changes

- [#198](https://github.com/sqlane/sqlane-node/pull/198) [`ad2e36e`](https://github.com/sqlane/sqlane-node/commit/ad2e36e7e6be5c1cbd673164e081f854ff0b3d39) - The home page of the website, [node.sqlane.com](https://node.sqlane.com), shows the API instead of feature cards: six
  features, each a commented code block that type-checks, beside a few lines of text. They are several limits on one job,
  fair share between tenants, the outcomes of a job, typed replies between services, schedules in code or in the
  database, and running it from your code. Each page of the website also names its page in the newest major as canonical,
  for search engines. The package does not change.

## 12.1.0

### Minor Changes

- [#194](https://github.com/sqlane/sqlane-node/pull/194) [`bb10d3c`](https://github.com/sqlane/sqlane-node/commit/bb10d3ce1d516033ab46cd58af92627e386f2336) - Each sqlane error has a `docsUrl`: the entry of its class in the API docs, with its cause and what to do, such as
  `https://node.sqlane.com/api#lease_lost`. Node prints it with the error. The messages do not change.

### Patch Changes

- [#194](https://github.com/sqlane/sqlane-node/pull/194) [`8f3f9b0`](https://github.com/sqlane/sqlane-node/commit/8f3f9b076d43e3e39fc4b690a8c87d1ceaadf5e3) - The README points to the new docs instead of repeating them:

    - Its example adds the order and its job first, then mounts the worker, with lines that fit the npm page. It is a copy
      of `examples/hello_world.ts`, which CI type-checks, like every code block of the docs.
    - "Getting started" gives way to a link to the [quick start](https://node.sqlane.com/quick-start), which builds a
      complete app that CI runs.
    - The Node.js badge links to the requirements of the quick start.
    - The design document is linked on GitHub: it left the docs website, whose old links to it now go there.
    - The status line is gone.

## 12.0.2

### Patch Changes

- [#191](https://github.com/sqlane/sqlane-node/pull/191) [`d281034`](https://github.com/sqlane/sqlane-node/commit/d281034623b513fdf785e2b74ab21a8d3949557d) - The package's homepage on npm is the docs website, https://node.sqlane.com.

## 12.0.1

### Patch Changes

- [#188](https://github.com/sqlane/sqlane-node/pull/188) [`536d697`](https://github.com/sqlane/sqlane-node/commit/536d6971ae84e485974bb5b0269eff734bc8d495) - The docs have a website: [node.sqlane.com](https://node.sqlane.com), with a version switcher for each major. The
  README links to it, and the README of each published version links to the docs of its own major, such as
  `https://node.sqlane.com/v12/api`.

## 12.0.0

### Major Changes

- [#183](https://github.com/sqlane/sqlane-node/pull/183) [`8ae0669`](https://github.com/sqlane/sqlane-node/commit/8ae066948c255f45fdc6c101f8323fa5682fbb2f) - One call shape, one type-naming rule and one error rule for the whole API. Every call takes one object of named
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

### Patch Changes

- [#183](https://github.com/sqlane/sqlane-node/pull/183) [`9bbc1a6`](https://github.com/sqlane/sqlane-node/commit/9bbc1a619d7558c3a2254872c72953515e1d786d) - Perf: a runner's read of the database-defined schedules no longer costs one index lookup per handled lane at every
  poll. From 16 handled lanes, the read skips from one lane that has database-defined schedules to the next, without a
  list of lanes, so the lanes without them cost nothing: with 1000 handled lanes and no database-defined schedule, the
  database does a few index reads per poll instead of 1000. When the table has more such lanes than a cap (about a
  quarter of the handled lanes on PostgreSQL, 4 times them on MySQL and MariaDB, rounded down to a power of two, 16 or
  more: with 1000 handled lanes, 128 on PostgreSQL), the runner reads the soonest time of each of its lanes, as before,
  and tries the skip again a minute later. No schema change.

## 11.0.0

### Major Changes

- [#170](https://github.com/sqlane/sqlane-node/pull/170) [`f3ff51d`](https://github.com/sqlane/sqlane-node/commit/f3ff51d23a2aa13b2bfa639e3634f1617f8dced6) - Completed jobs keep their payload until cleanup or `jobs.remove`: `jobs.get` and
  `jobs.list(filter, { includePayload: true })` return it.

    What breaks:

    - An absent `payload` no longer means that the job completed: read `status`.
    - The payloads of the completed jobs are stored for `retention.completed` (default `'1h'`); lower it if your payloads
      are large.
    - With `createSqlane({ cleanup: false })`, or your own SQL that deletes job rows, the payloads stay until you delete
      them.
    - `0011_fair_groups` (10.1.0) is now required: on a database that lacks it, run `schema.migrate()` before the
      deploy. `schema.getMigrationStatus().ok` and `findSchemaProblems().ok` are `false` until it runs.

    New: [`jobs.rerun`](https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#sqlanejobsrerun) runs completed jobs
    again: each becomes `pending` in place, with the same id, payload and dedupe key, and attempts back to 0. A job
    completed before 11.0 has no payload, so `jobs.rerun` ignores it. `jobs.retry` does not change: it retries failed jobs
    only.

    On MySQL and MariaDB, a completion write (a batch of up to 100 jobs) runs one statement fewer. See the
    [migration guide](https://github.com/sqlane/sqlane-node/blob/main/docs/migrations/11.md).

- [#175](https://github.com/sqlane/sqlane-node/pull/175) [`e10eab7`](https://github.com/sqlane/sqlane-node/commit/e10eab7f5d8b3c9fd21cc85578146838c067baee) - The writes of `sqlane.jobs` and `sqlane.lanes` take one object of named parameters, with a required `connection`:
  `jobs.retry`, `rerun`, `cancel`, `remove`, and `lanes.pauseGlobally`, `resumeGlobally`.

    ```ts
    await sqlane.jobs.retry({ connection: pool, jobIds: [id], budget: 'one_more' });
    await sqlane.jobs.cancel({ connection: tx, matching: { lane: sendEmail, status: 'blocked' } });
    await sqlane.jobs.remove({ mode: 'batches', matching: { replyLane: invoiceRendered } });
    await sqlane.lanes.pauseGlobally({ connection: pool, lane: sendEmail });
    ```

    What breaks:

    - `jobs.<method>(selector, options)` is now `jobs.<method>({ connection, jobIds | matching, ...options })`. A filter
      (`lane`, `replyLane`, `status`) moves into `matching`.
    - `lanes.pauseGlobally(lane, options)` and `resumeGlobally` are now `({ connection, lane })`.
    - `connection` is required: sqlane no longer falls back to its own pool. Pass your pool where you passed none: with
      the bundled adapters, that runs as the default did. An adapter of your own needs `poolTransaction` and
      `afterCommit` for that; without them, a pool runs as a caller's connection (no `READ COMMITTED` set, no run again
      after a deadlock, no `cancelled` events, and re-probes instead of wakes after the commit).
    - `mode: 'batches'` is the one write without a `connection`: it runs on sqlane's own pool, with `matching`.
    - A filter at the top level (`jobs.cancel({ lane })`) rejects with a hint to move it into `matching`.
    - The old forms, a missing `connection`, and an unknown parameter reject with `InvalidOptionsError` before any query.
    - Types: `JobSelector`, `BulkOptions` and `RetryOptions` are removed; new `JobScope`, `JobTargets`, `BulkParams`,
      `RetryParams` and `LanePauseParams`.

    `enqueue`, `enqueueMany` and the reads do not change; `sqlane.schedules` has its own changes (schedules stored as
    data). See the
    [migration guide](https://github.com/sqlane/sqlane-node/blob/main/docs/migrations/11.md#jobs-and-lanes-writes).

- [#173](https://github.com/sqlane/sqlane-node/pull/173) [`f29c154`](https://github.com/sqlane/sqlane-node/commit/f29c1549edb421644c6d5ad04ee25f06cd4ec0be) - Jobs can reply and report progress: a job enqueued with `replyTo` adds a reply job on a lane of your choice when it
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

- [#175](https://github.com/sqlane/sqlane-node/pull/175) [`908e712`](https://github.com/sqlane/sqlane-node/commit/908e7123efea4f1acf8ee35ee55fdd73786f223d) - Schedules are stored as data: your app creates, changes, pauses and removes schedules at run time, in its own
  transactions, next to the schedules defined in code, and reads how their jobs went.

    ```ts
    await sqlane.schedules.create({
        connection: tx,
        schedule: {
            lane: sendDigest,
            key: `user-${userId}`,
            timing: { cron: '0 8 * * *', timeZone: 'Asia/Kolkata' },
            payload: { userId },
            labels: { tenant: '812' },
        },
    });
    await sqlane.schedules.pause({ connection: tx, matching: { labels: { tenant: '812' } }, reason: 'billing' });
    ```

    - **Two kinds, one model.** `defineSchedule(lane, { key, timing, payload, labels, catchUp, overlap, jitter })` defines
      a code-defined schedule, fired by the runners that mount it. `sqlane.schedules.create`, `createMany`, `upsert`,
      `upsertMany`, `update` and `updateMany` write database-defined ones, fired by the runners that mount a handler of
      their lane, or `defineScheduleFiring(lane)`, without a restart. A lane has one schedule per key, of either kind.
    - **Writes** take one object with a required `connection` (your transaction, or a pool), 1 to 1000 items of one lane.
      The first time is the first after the write, by the database clock; an `every` counts from the write. Upsert and
      update keep the fields you omit; an identical write changes nothing (`'unchanged'`). Each result has its `outcome`,
      `changedFields` and `nextScheduledAt`; `ifExists: 'keep'`, `ifNotFound: 'report'`, `ifInvalid: 'report'`. A
      refused call writes nothing and leaves your transaction usable.
    - **Selecting schedules.** `pause`, `resume` and `remove` take `schedule`, `schedules` or
      `matching: { lane, labels, definedIn }`, in your transaction or with `mode: 'batches'`. Pauses are a set of reasons;
      a resume adds no backlog. `remove` has `allowCodeDefined` and `cancelWaitingJobs`. `runNow` adds an extra job now;
      `moveToLane` moves the database-defined schedules of a lane with their state.
    - **Reads.** `schedules.get({ schedule })` and a paged `schedules.list({ filter, orderBy, limit, cursor })` return
      `ScheduleRecord`s of both kinds: timing, payload, labels, pauses, `nextScheduledAt`, `lastScheduledAt`, `lastJob`
      (its status, `finishedAt` and `error`, kept after the job's cleanup), `failedJobsInARow`, `firingProblem`
      (`no_runner` or `job_not_added`) and `overdueMs`. `list` filters by lane, labels, kind, pause, failures, lateness and
      firing problem, and orders by lane and key or by next time, reading about `limit` rows at a million schedules.
    - **Jobs.** `job.schedule` (`{ key, scheduledAt, addedBy }`) on the handler's job, `jobs.get`, `jobs.list` and the job
      events; `jobs.list({ lane, scheduleKey })`. The `failed` event has `failedJobsInARow`.
    - **Events.** `schedule_fired` has `lane`, `scheduleKey`, `late` and `jobId`; `schedule_job_not_added` comes when
      sqlane refuses a scheduled job (the schedule's due time stays, so a runner that can add it adds it on time). The
      `error` event operations are `schedule_fire` and `schedule_defined_in_database`.
    - **Catch-up.** `catchUp: 'latest' | 'none'` decides the times that passed while no runner fired the schedule: the
      latest runs, late, while at most 1 day old. A backlog never drops a time: its job is added, `late: true`.
    - **New exports**: `defineScheduleFiring`, `nextScheduledTimes`, `InvalidScheduleError`, `ScheduleAlreadyExistsError`,
      `ScheduleNotFoundError`, `ScheduleDefinedInCodeError`, and their types.
    - The `Hint` message is an opaque string: a schedule write publishes `s:<lane>`. Pass messages on unchanged.

    What breaks (the [migration guide](https://github.com/sqlane/sqlane-node/blob/main/docs/migrations/11.md#schedules)
    has a table and a codemod):

    - **Migration `0014_schedules_as_data`** is required, with no rolling deploy from 10.x: stop every 10.x process, run
      `schema.migrate()`, then deploy. It converts the 10.x rows in place: their last time and last job stay, and a global
      pause becomes the reason `'paused_globally'`. Keyless 9.x rows are deleted. A rollback to 10.x deletes the
      database-defined schedules: 10.x cannot represent them.
    - **`defineSchedule`**: `cron`, `timezone`, `every` and `missed` are now `timing` and `catchUp`; `overlap: 'skip'` is
      `'prevent'` and checks every unfinished job of the schedule; `ScheduleDefinition.id` is gone; the jitter offset is
      fixed per key.
    - **A schedule is `{ lane, key }`** (or its definition), never a `'<lane>:<key>'` string. `runner.getStatus` takes a
      schedule definition; a string is a lane.
    - **`schedules.pauseGlobally` and `resumeGlobally` are gone**: `schedules.pause` and `resume` with a `reason`. A pause
      finds no code-defined schedule that no runner mounted yet. `schedules.remove` takes one object; a code-defined
      schedule needs `allowCodeDefined: true`, and a missing one throws `ScheduleNotFoundError` unless
      `ifNotFound: 'report'`. The `(schedule, options)` forms reject with `InvalidOptionsError`.
    - **`schedules.runSlot` is removed**; `schedules.list()` returns a page of `ScheduleRecord` instead of
      `ScheduleInfo[]`, and rejects with `ConfigError` on a schema without `0014`.
    - **Types.** `PauseGloballyOptions` and `RunSlotOptions` are removed; `ScheduleInfo` is `ScheduleRecord`.
      `ScheduleOptions<P>` is `ScheduleOptions<J, P>` (an old `ScheduleOptions<MyPayload>` still compiles, with the payload
      as `J`); `ScheduleTiming` is `{ cron, timeZone? } | { every }`; `ScheduleSettings` has `labels` and `catchUp`, no
      `key` or `missed`.
    - **`job.scheduledAt` and `JobRecord.scheduledAt`** are `job.schedule?.scheduledAt`. A `JobInfo` or a job event built
      by hand needs `schedule`.
    - **`schedule_fired`** has `lane` and `scheduleKey` instead of `scheduleId`. The `error` operation `schedule` is
      `schedule_fire`, for database errors only: a refused job is `schedule_job_not_added`.
    - **The end of a job of a scheduled time** updates its schedule in the completion's transaction, without waiting for
      the schedule's row: PostgreSQL in the same statement, MySQL and MariaDB with one more locking read and update per
      batch with such jobs. Other jobs pay nothing. A runner with handlers reads its lanes' database-defined schedules at
      each poll, and at least every minute: one statement.

### Minor Changes

- [#179](https://github.com/sqlane/sqlane-node/pull/179) [`52e4480`](https://github.com/sqlane/sqlane-node/commit/52e448065cc43fb76ae9c24b058eab1db708897f) - Two new backoffs. A list of waits: `backoff: { type: 'list', delays: ['10s', '1m', '10m', '1h'] }` waits each entry in
  turn, then repeats the last one. A function: `backoff: ({ payload, job, error }) => '2m'` returns the wait of each
  retry, used as is, without jitter; if it throws or returns no duration, the job retries after the default backoff, with
  an `error` event (operation `backoff`). The new `backoffDelay({ rule, attempt })` gives the wait of a rule, for a
  function that keeps a built-in curve for some errors.

### Patch Changes

- [#178](https://github.com/sqlane/sqlane-node/pull/178) [`0787ef5`](https://github.com/sqlane/sqlane-node/commit/0787ef5042f8ab2077e892c15e04432523009fea) - A lane over a local rate limit no longer waits for the next poll when its quota frees while the runner reads it: the
  check of the room and the timer of the next start now read the clock once. Before, the job waited up to `pollInterval`.

## 10.1.2

### Patch Changes

- [#167](https://github.com/sqlane/sqlane-node/pull/167) [`0689069`](https://github.com/sqlane/sqlane-node/commit/068906934217ef0ad9ebe750a9d3529dcde54e9f) - Docs: the README's performance table and the performance comparison are measured again with sqlane 10.1.1, where they
  showed 7.0.0: 3.3 M instructions per job (was 3.1 M), 2,700 jobs per second for one worker (was 2,810), the same 3.0
  statements per job and 4 / 5 ms from enqueue to start. The throughput and the schedules are now the medians of 3 runs.

## 10.1.1

### Patch Changes

- [#165](https://github.com/sqlane/sqlane-node/pull/165) [`e65e08f`](https://github.com/sqlane/sqlane-node/commit/e65e08f629ff0b4b907dc97ac2b59b03b3db6bf7) - Docs: the API reference (`docs/api.md`) is rewritten: one template per method, a job lifecycle section, and where job
  options come from. Its methods are headed by their full name (`sqlane.enqueue`, `runner.start`, …): the links in the
  README and in the JSDoc of the types point to the new sections.

## 10.1.0

### Minor Changes

- [#162](https://github.com/sqlane/sqlane-node/pull/162) [`e6aab6d`](https://github.com/sqlane/sqlane-node/commit/e6aab6db4ae45f0ff6d72a20970a60ab9dcf8bdc) - Fair groups: one group of a lane (a tenant) with a big backlog no longer starves the other groups of the lane.
  `defineLane({ fairGroup: ({ payload }) => string | null })` gives each job a group at enqueue; a runner whose
  definition of the lane has `fairGroup` gives the lane's slots to its due groups in turn: the fewest jobs running in
  this runner first, ties round-robin. The lane's share against the other lanes is unchanged. See
  [fair groups](https://github.com/sqlane/sqlane-node/blob/main/docs/api.md#fair-groups).

    ```js
    const convertVideo = defineLane({
        name: 'convert_video',
        timeout: '2h',
        fairGroup: ({ payload }) => payload.outputQueueName,
    });
    ```

    - New migration `0011_fair_groups` (tagged 10.1.0): the column `fair_group` and an index of the claim by group, which
      covers the pending rows of every lane. Optional: 10.1 runs on the 10.0 schema. Without it, the lanes with
      `fairGroup` are claimed FIFO (with a warning), and an enqueue with a group rejects with a `ConfigError`; a runner
      switches to groups after `schema.migrate()`, without a restart. On a large PostgreSQL table, build the index
      `CONCURRENTLY` first.
    - New: `sqlane.lanes.groupStats(lane, { limit, orderBy })`: the groups of a lane with unfinished jobs, worst first.
    - New fields: `JobInfo.fairGroup`, `fairGroup` on the job events of a runner, `runner.getStatus(lane).fairGroups`.
      Types `GroupStatsOptions`, `GroupStats`, `GroupStatsPage`.
    - `fairGroup` does not combine with `globalConcurrencyLimits` or `globalRateLimits`. Every process that imports a
      definition with `fairGroup` needs 10.1: a 10.0 `defineLane` rejects the unknown option.

### Patch Changes

- [#164](https://github.com/sqlane/sqlane-node/pull/164) [`5c72ed0`](https://github.com/sqlane/sqlane-node/commit/5c72ed014e6db59b25ed1acd363fc2d3b0fb6d22) - Fix: in a turn with both lanes with global limits and plain lanes, equal shares no longer go the same way every turn.
  The plan and both claims break their ties from one pointer, and the pointer moves once per turn. Before, with
  `localMaxConcurrency: 1`, a lane with global limits and a plain lane, both backlogged, did not alternate: one of them
  starved.

## 10.0.0

### Major Changes

- [#156](https://github.com/sqlane/sqlane-node/pull/156) [`25aa957`](https://github.com/sqlane/sqlane-node/commit/25aa957b985a609d74948f4363c18787616ccee0) - The worker of a process is a **runner** of its own: `createRunner(sqlane)` mounts handlers (`defineHandler`) and
  schedules (`defineSchedule`), at any time, and `sqlane` acts on the database for every process. A producer creates no
  runner. The failure job of a job comes from the definition of its lane in the process that fails it, and a job past its
  `maxStalls` fails at its next claim, in a process that handles its lane. A lane or a schedule can be paused in every
  process, in the database: `sqlane.lanes.pauseGlobally()`, `sqlane.schedules.pauseGlobally()`. To upgrade, stop the 9.x
  processes, run `schema.migrate()` (it applies `0010_pause`), then deploy: see the
  [guide](https://github.com/sqlane/sqlane-node/blob/main/docs/migrations/10.md).

    ```js
    import { createRunner, createSqlane, defineHandler, defineLane, defineSchedule } from '@sqlane/core';

    const report = defineLane({ name: 'report', maxAttempts: 3 }); // what a job is: producers import it
    const nightly = defineSchedule(report, { key: 'nightly', cron: '0 3 * * *' }); // next to its lane

    const sqlane = createSqlane({ adapter }); // the database, every process
    const runner = createRunner(sqlane, { localMaxConcurrency: 10 }); // this process
    const mount = runner.mount([defineHandler(report, ({ payload }) => build(payload)), nightly]);
    await runner.start();
    ```

    Breaking changes:

    - A new migration, `0010_pause` (tagged 10.0.0): run `schema.migrate()` before the first `runner.start()` of 10.0.
      `runner.start()` and `runner.drain()` reject with a `ConfigError` until it is applied (a database that is down at
      `start()`: it resolves, emits `error`, and claims nothing until the check passes). `schema.migrate()` is unaffected.
      A rollback to 9.0.0 drops the global pauses.
    - `sqlane.lanes.add(lane, handler)` is now `runner.mount([defineHandler(lane, handler)])`, and
      `sqlane.schedule(lane, options)` is `runner.mount([defineSchedule(lane, { key, ...options })])`. A mount works before
      `start()` and after it (it claims and fires at once); `mount.unmount()` removes it. `sqlane.start()`, `drain()` and
      the worker part of `close()` are `runner.start()`, `drain()` and `close()`; `sqlane.close()` closes the runner, then
      stops publishing hints. `sqlane.wake()` is gone: the enqueues and the hints wake the runner.
    - `createSqlane({ localMaxConcurrency })` is now `createRunner(sqlane, { localMaxConcurrency, logger })`. The options
      `lanes` and `unknownLanes`, and `UnknownLaneError` (code `UNKNOWN_LANE`), are gone: `enqueue` and `enqueueMany` take a
      lane definition only, and a `failureLane` is a definition only. The reads and the admin methods (`jobs.list`,
      `retry`, `cancel`, `remove`) still take a name.
    - The local settings of a lane (`localConcurrencyLimits`, `localRateLimits`, `fairShareWeight`) move from `defineLane` to
      `defineHandler`: they are per process. `defineLane` rejects them, and a failure lane with a failure lane of its own.
    - A schedule needs a `key`: its id is `<lane>:<key>`, and the job id of a slot `<lane>:schedule:<key>:<ISO>`. The rows of
      the keyless schedules of 9.x stay in `<prefix>schedules`: delete them with `sqlane.schedules.remove('<lane>')`. The
      enqueue option `slot` is now
      `sqlane.schedules.runSlot(schedule, { at, connection })`: the slot of the spec (by default the latest one up to now),
      with the payload of the schedule; no runner needed.
    - `schedules.list()` lists the rows of the table only: a schedule is listed once a started runner has mounted it, or a
      pause has created its row. `nextAt` comes from the stored spec; `nextRunAt` has the jitter only for a schedule mounted
      in this process with the stored spec. `ScheduleInfo.registered` is gone: `runner.getStatus(schedule)`; `lastSlotAt`
      is never null.
    - New: the global pauses, stored in the database, for every process. `sqlane.lanes.pauseGlobally(lane, { connection })`
      / `resumeGlobally(...)`: no runner claims the jobs of the lane (a definition or a name, with or without jobs); its
      enqueues and schedules go on, its running jobs finish, and its blocked jobs take no room of a key that other lanes
      share; the resume unblocks them and sends the hint. `sqlane.schedules.pauseGlobally(schedule, { connection })` /
      `resumeGlobally(...)`: no runner fires the schedule (a definition or an id `<lane>:<key>`; no row yet: a paused one);
      its slots during the pause are skipped, without an event; the resume moves its cursor to now.
      `sqlane.schedules.remove(schedule)` deletes its row → `{ removed }`. `LaneStats.pausedGlobally` (a paused lane with no
      job is listed too; it still counts in `due` and `oldestDueAgeMs`), `ScheduleInfo.pausedGlobally` (`nextAt` null
      while paused). Type `PauseGloballyOptions`. `runner.pauseLocally()` and `resumeLocally()` reject a name that no lane
      can have (`InvalidOptionsError`).
    - New: `runner.pauseLocally(lane)` / `resumeLocally(lane)` (this process claims none of its jobs, for the life of the
      runner), `runner.getStatus(lane | schedule)`. Types `LaneHandler`, `HandlerOptions`, `ScheduleDefinition`,
      `ScheduleOptions` (now with a required `key`), `ScheduleSettings`, `Runner`, `RunnerOptions`, `Mount`,
      `LaneRunStatus`, `ScheduleRunStatus`, `RunSlotOptions`; `EnqueueOptions` loses `slot`, `SlotOptions` and
      `ScheduleBaseOptions` are gone.
    - The failure lane is read from the definition of the runner when the job fails for good, no longer from the job row.
      A job enqueued under a definition with another `failureLane`, or with none, gets the failure job of the runner's
      definition, or none; a job that fails after the unmount of its handler uses the definition of that handler.
    - `JobRecord.failureLane` is removed, and the enqueue no longer writes the column `failure_lane` (it stays in the
      schema; the rows of 9.x keep their value, which nothing reads). The enqueue option `failureLane` is removed: it
      rejects as an unknown option.
    - After `maxStalls` stalls, the next stall releases the job as any stall (its slots linger for one lease), with `stalls`
      one above `maxStalls`, and keeps its due time: it is due at once, in its place in line. Its next claim fails it at
      once, without running its handler and without an attempt used, with a `StalledError` and the failure job of the
      claiming runner's definition. That claim ignores the global limits and rate limits of the job: it is never blocked,
      takes no global slot and no global quota, and no quota of the local rate limits. The events of the failure are
      `claimed`, then `failed` (`durationMs` 0), from the claiming process; the stall recovery emits only `stalled`.
      `drain()` counts the failure. A job of a lane that no process handles stays pending until a process handles the lane.

## 9.0.0

### Major Changes

- [#153](https://github.com/sqlane/sqlane-node/pull/153) [`a69e3e3`](https://github.com/sqlane/sqlane-node/commit/a69e3e3f40c48dddd84588ef6adf98ebf763a5a0) - The "job name" is now the **lane**: the jobs that share a name, with the default options of its definition. A rename
  through the API, the code and the database, with no new behavior. Migration `0009_lanes` (9.0.0) renames the columns;
  see the [guide](https://github.com/sqlane/sqlane-node/blob/main/docs/migrations/9.md).

    Breaking changes:

    - `defineJob()` is now `defineLane()`, `JobDefinition` is `LaneDefinition`, and `JobOptions` is `LaneOptions`
      (unrelated to the 4.x type of that name, removed in 5.0, as a lane is to the `lanes` option of 4.x).
    - `sqlane.handle(job, handler)` is now `sqlane.lanes.add(lane, handler)`, and `sqlane.jobs.stats()` is
      `sqlane.lanes.stats()` (`JobStats` is `LaneStats`; the new type `SqlaneLanes` is that of `sqlane.lanes`).
    - `createSqlane({ jobs, unknownJobs })` is now `createSqlane({ lanes, unknownLanes })`; `UnknownJobError` (code
      `UNKNOWN_JOB`) is `UnknownLaneError` (code `UNKNOWN_LANE`).
    - `failureJob` is now `failureLane`: in a definition, in the enqueue options, in `JobRecord` and in the event
      `failure_job_not_added`.
    - `jobName` is now `lane` in `JobFilter`, `JobSelector`, the events and the log fields; `name` is now `lane` in
      `JobInfo`, `JobRecord`, `ScheduleInfo` and the `job` of `FailedJobPayload`.
    - The columns `job_name` and `failure_job` are now `lane` and `failure_lane`; on MySQL and MariaDB, the index
      `<prefix>jobs_status_name_run_at` is `<prefix>jobs_status_lane_run_at`. Stop the 8.x processes, run
      `schema.migrate()`, then deploy. 9.x requires `0009_lanes`.
    - The errors that named the options of older majors are gone: `concurrency`, `maxConcurrency` and the `lanes` object of
      4.x, `mutexKeys` of 5.x, and the enqueue option `jobId` of 7.x, now reject as unknown or bad options.

## 8.0.0

### Major Changes

- [#150](https://github.com/sqlane/sqlane-node/pull/150) [`311471e`](https://github.com/sqlane/sqlane-node/commit/311471edf2b2777c0a4bde41f67ca983a6e4b4b7) - `sqlane.jobs.stats()` counts the blocked jobs apart from the pending ones, and the completed jobs that sqlane keeps.
  `sqlane.schedules.list()` lists the schedules. The enqueue option that deduplicates is `dedupeKey`.

    Breaking changes:

    - `sqlane.getStats()` is now `sqlane.jobs.stats()`. `pending` no longer counts the blocked jobs: add the new `blocked`
      for the number of 7.x. The new `completed` counts the completed jobs until cleanup deletes them, and a name with only
      completed jobs now has an entry. `stats()` reads every row kept, on every dialect, as
      7.x did.
    - `sqlane.getSchedules()` is now `sqlane.schedules.list()`, with the same result.
    - The enqueue option `jobId` is now `dedupeKey`, with the same rules, in `enqueue` and in the items of `enqueueMany`.
      The job id is still `<job name>:<dedupeKey>`. `jobId` rejects with an `InvalidOptionsError` that names `dedupeKey`.
    - Types: `JobStats` gains `blocked` and `completed`; `EnqueueOptions.jobId` is now `dedupeKey`; the new
      `SqlaneSchedules`. See
      [Migrating from 7.x to 8.0](https://github.com/sqlane/sqlane-node/blob/main/docs/migrations/8.md).

- [#145](https://github.com/sqlane/sqlane-node/pull/145) [`744b771`](https://github.com/sqlane/sqlane-node/commit/744b77122233717568c817ac9cc20a4d4d2612b8) - The schema moves to `sqlane.schema`, and each migration is tagged with the version of sqlane that ships it.
  `schema.migrate({ targetVersion })` applies the migrations up to a version, so an app's own migration tool can pin one
  per file. `schema.rollback({ targetVersion })` reverts the migrations tagged above a version, and `schema.drop()` drops
  the tables of sqlane. `schema.getMigrationStatus()` reads the recorded migrations, and `schema.findSchemaProblems()`
  compares the tables, columns and indexes with what this version needs: check both before `start()` or in a readiness
  probe. 8.0 adds no migration; a database below 7.1 runs `schema.migrate()` for `0008_job_list`, which 8.0
  requires.

    Breaking changes:

    - `sqlane.migrate()` is now `sqlane.schema.migrate()`. Its error messages start with `schema.migrate():`.
    - `getMigrations()` and the `Migration` type are removed. If your migration tool applied their SQL, call
      `schema.migrate({ targetVersion })` from a migration file instead. A schema built from `getMigrations()` makes
      `schema.migrate()` fail: drop its tables and migrate again, or record the ids in `sqlane_migrations` by hand. See
      [Migrating from 7.x to 8.0](https://github.com/sqlane/sqlane-node/blob/main/docs/migrations/8.md).

### Patch Changes

- [#147](https://github.com/sqlane/sqlane-node/pull/147) [`a9ba4b4`](https://github.com/sqlane/sqlane-node/commit/a9ba4b43e96f5bca8cb12a0b4fb3f69a08806989) - When the database is down at `start()`, the stall recovery and the cleanup of finished jobs now wait for the server
  check, as the claims do. Before, they ran on their timers before the check, and kept running when the server turned out
  to be the wrong database, an unsupported version or a `sql_mode` that sqlane rejects: they could lock and delete rows on
  that server. Now such a server gets no recovery and no cleanup.

- [#151](https://github.com/sqlane/sqlane-node/pull/151) [`a49845b`](https://github.com/sqlane/sqlane-node/commit/a49845ba46c7b22a7df6946467ff9e83e3e048a2) - When the database is down at `start()`, the schedules now wait for the server check, as the claims, the stall recovery
  and the cleanup do. Before, the scheduler registered and fired them as soon as the database came back, even when the
  server turned out to be the wrong database, an unsupported version or a `sql_mode` that sqlane rejects: it wrote the
  schedules table and enqueued slot jobs on that server. Now such a server gets no schedule writes. A start with the
  database up is unchanged.

## 7.1.0

### Minor Changes

- [#139](https://github.com/sqlane/sqlane-node/pull/139) [`f46c32c`](https://github.com/sqlane/sqlane-node/commit/f46c32c1cd29aee93cc48d0d22b5f3f224d056db) - The migration `0008_job_list` adds an index on `(job_name, created_at, id)` of the jobs, for the lists of
  `sqlane.jobs`, which require it. Run `migrate()`, or apply its statement with your own migration tool. The build waits
  for the open transactions that wrote the jobs, and the writes wait for the build. On PostgreSQL it blocks the writes of
  the table while it builds. On a large table, build it first, with the name and the columns of the migration, where
  `<prefix>` is your `tablePrefix` (`sqlane_` by default):

    ```sql
    CREATE INDEX CONCURRENTLY IF NOT EXISTS <prefix>jobs_list ON <prefix>jobs (job_name, created_at, id);
    ```

    The migration then skips it. A failed or cancelled concurrent build leaves an invalid index that the migration would
    also skip: check `SELECT indisvalid FROM pg_index WHERE indexrelid = '<prefix>jobs_list'::regclass`, and if it is
    `false`, drop the index and build it again.

- [#140](https://github.com/sqlane/sqlane-node/pull/140) [`df781a7`](https://github.com/sqlane/sqlane-node/commit/df781a7fe9c615f969b0cc06ef66be9525a55c95) - `sqlane.jobs` retries, cancels and removes jobs in bulk.

    - `jobs.retry(selector, options)` runs failed jobs again: pending, with the same id and enqueue time, due now or when
      the lingering slots of their earlier runs end. `budget: 'reset'` (the default) sets `attempts` and `stalls` back to
      0; `budget: 'one_more'` gives exactly one more attempt and changes the stored maxes. A job without a payload is not
      retried.
    - `jobs.cancel(selector, options)` fails pending and blocked jobs at once, with a `JobCancelledError` as `lastError` and
      no failure job, and emits a `cancelled` event after the commit.
    - `jobs.remove(selector, options)` deletes jobs in any status but running, with their payloads.

    A selector is `{ jobIds }`, up to 1000 full ids, or a filter as `jobs.list` takes it. A call runs in one transaction by
    default: sqlane's own, one of its own on a pool given as `connection`, or the caller's transaction. `mode: 'batches'`
    walks a large filter in short transactions. `strict: true` rejects with an `IgnoredJobsError` when an id would be
    ignored. The result has the count of the changed jobs, their ids with `includeAffectedJobIds`, and the ignored ids with
    a reason. A running job is never changed.

    New exports: `JobCancelledError`, `IgnoredJobsError`, and the types `JobSelector`, `BulkOptions`, `RetryOptions` and
    `BulkResult`. `SqlaneJobs` gains a type parameter for the connection, with a default, and three methods: code that
    implements it, such as a mock, needs them. The `SqlaneEvent` union gains `cancelled`: a `switch` over its types needs a
    `default`. Adapters gain an optional member, `poolTransaction`; an adapter of your own without it runs a pool given as
    `connection` as a caller's connection.

- [#139](https://github.com/sqlane/sqlane-node/pull/139) [`f46c32c`](https://github.com/sqlane/sqlane-node/commit/f46c32c1cd29aee93cc48d0d22b5f3f224d056db) - `sqlane.jobs` reads the jobs in the database. `jobs.get(jobId)` returns one job with its payload, or `null`.
  `jobs.list({ jobName, status }, { limit, cursor, includePayload })` lists the jobs of a name, newest first, a page at a
  time, with an opaque cursor bound to its filter. A job is a `JobRecord`: its status, attempts, times, last error, keys,
  what it is blocked on, and its payload. The reads require the migration `0008_job_list`.

    The new types are `SqlaneJobs`, `JobRecord`, `JobStatus`, `JobError`, `JobFilter`, `ListJobsOptions` and `JobPage`, and
    `HandlerPayload` is exported. `FailedJobPayload.error` is a `JobError`, the same shape as before.

- [#141](https://github.com/sqlane/sqlane-node/pull/141) [`a648a30`](https://github.com/sqlane/sqlane-node/commit/a648a302b01294aa29095eb104ffc82ade27682f) - `sqlane.jobs.keyStats({ limit, type, orderBy })` lists the keys of the global limits that have blocked jobs, or held or
  lingering slots, worst first: for alerts on a blocked chain (`orderBy: 'blocked'`) or on a key held too long
  (`orderBy: 'held'`). A concurrency key shows its max, its held and lingering slots, its blocked jobs (up to 1000), and
  the ages of its oldest blocked job and of its oldest slot. A rate key shows its blocked jobs, the age of the oldest, and
  when it may start its next job. One statement on the queue's pool, with no new index or migration. New types:
  `KeyStats`, `KeyStatsOptions`, `KeyStatsPage`.

    Type change, none at run time: code that implements `SqlaneJobs` (a mock) needs `keyStats`.

- [#141](https://github.com/sqlane/sqlane-node/pull/141) [`a648a30`](https://github.com/sqlane/sqlane-node/commit/a648a302b01294aa29095eb104ffc82ade27682f) - `JobInfo` and the `claimed` event carry the due time and the start time of a run. `JobInfo` gains `runAt` and
  `startedAt`; the `claimed` event gains `runAt`, `enqueuedAt` and `startedAt`. `startedAt` is the database time of the
  claim, the same as `JobRecord.startedAt`, so `startedAt − runAt` (the start delay) and `startedAt − enqueuedAt` (the
  time since the enqueue) come from one clock. `runAt` is the job's due time as stored, its place in line: a block on a
  key keeps it, and so does a `RateLimitedError` on a global rate key. The slots of global limits that a run takes get
  its start time too.

    Type changes, none at run time: a `JobInfo` or `HandlerContext` built by hand (in tests) needs `runAt` and
    `startedAt`, and a `claimed` event built by hand needs `runAt`, `enqueuedAt` and `startedAt`.

### Patch Changes

- [#144](https://github.com/sqlane/sqlane-node/pull/144) [`d2f99f0`](https://github.com/sqlane/sqlane-node/commit/d2f99f04852da0a350a866b8acb7c43c73485206) - On MySQL and MariaDB, the reads of the jobs blocked on a key no longer grow with the number of blocked jobs. On MySQL
  8.4, the unblock of a concurrency key and the search of candidates with global rate limits sorted every job blocked on
  the key to find the oldest one, at each claim and completion; and the recovery sweep read every blocked job, on MySQL
  and MariaDB, to list the blocked keys. Each now reads a few index entries: about 4,000 → under 50 with 2,000 jobs
  blocked on a key.

- [#137](https://github.com/sqlane/sqlane-node/pull/137) [`f8a67bc`](https://github.com/sqlane/sqlane-node/commit/f8a67bc2c118fb02e03fdc4697def09f8dd6a88c) - The `attempts` column of a completed job counts its last attempt too, as it does for a failed job. A job that completed
  at its first attempt kept `attempts = 0`, as if it had never run; it now has 1. `attempts` counts the finished attempts:
  a completion, a retry and a failure each add one, a stall, a release and a wait on a rate limit none. `JobInfo.attempt`
  does not change.

    The docs now state that a handler runs in the async context of `start()` or `drain()`, never in the context of the code
    that woke the worker, such as an enqueue in a request, the commit of a transaction or a hint. Tests check it for each of
    these paths.

- [#143](https://github.com/sqlane/sqlane-node/pull/143) [`b8f2170`](https://github.com/sqlane/sqlane-node/commit/b8f217063362bb18da58f4a06e8f5560b2f24b2c) - A job whose error has a NUL character or a lone surrogate in its name, message, stack or code is failed or retried as
  any other: the write of its error was refused by the database (a NUL by PostgreSQL, a lone surrogate by all of them),
  and the job hung until its lease ran out. Each such character is now stored as U+FFFD, in `lastError` and in the
  payload of the failure job. The cut of a long stack no longer splits a surrogate pair.

- [#142](https://github.com/sqlane/sqlane-node/pull/142) [`2f32cdb`](https://github.com/sqlane/sqlane-node/commit/2f32cdb8e340e85af2d39089ac0613cab5a4ddf7) - On PostgreSQL, a job with a JSON `null` payload is enqueued: the enqueue, and the job of a schedule, failed with a
  NOT NULL violation of the payload. A `null` payload is stored as JSON `null`, as on MySQL and MariaDB, and the handler
  gets `null`.

## 7.0.4

### Patch Changes

- [#135](https://github.com/sqlane/sqlane-node/pull/135) [`b5fd0f3`](https://github.com/sqlane/sqlane-node/commit/b5fd0f309eef36af18558aef08f83cbdaa35c9fc) - TypeScript: the editor shows docs for every method of a sqlane instance, and for each of its parameters. `handle`,
  `close` and `getStats` had none, and no parameter had any: hovering `sqlane.handle` now explains it, and the signature
  help explains `job` and `handler`. The fields of the public types that had no description have one, such as those of
  `JobStats`, `JobDefaults` and `SqlaneOptions`.

## 7.0.3

### Patch Changes

- [#132](https://github.com/sqlane/sqlane-node/pull/132) [`47b74d8`](https://github.com/sqlane/sqlane-node/commit/47b74d8b861dbb6f9d88441e6e92afc883062f9c) - Docs: the README's code lines fit the width of GitHub and npm, at most 79 characters, so no line is cut off.

- [#134](https://github.com/sqlane/sqlane-node/pull/134) [`cb1cb50`](https://github.com/sqlane/sqlane-node/commit/cb1cb50f0dc220b57c5bbad02eb9a67fbd7f9f80) - Docs: the README's feature list names three features that the other queues lack: schedule jitter, which spreads the
  runs of many schedules; several concurrency and rate limits on one job, each with its own settings; and a rate-limit
  cost, for APIs that charge points.

## 7.0.2

### Patch Changes

- [#130](https://github.com/sqlane/sqlane-node/pull/130) [`745bc07`](https://github.com/sqlane/sqlane-node/commit/745bc071f685ee6737db1c845faade73c47193b1) - TypeScript: the Drizzle, postgres.js and Sequelize adapters accept the objects of their libraries without a cast. A
  Drizzle database or transaction no longer fails on a `session` property that Drizzle's types don't declare; a
  postgres.js `sql` or transaction no longer fails on the parameters of `unsafe`; a Sequelize instance or transaction no
  longer fails on `connectionManager.getConnection`, `connection` or `afterCommit`. A new type test checks every adapter,
  except Prisma, against its library's own types.

- [#130](https://github.com/sqlane/sqlane-node/pull/130) [`f81935e`](https://github.com/sqlane/sqlane-node/commit/f81935eb129975af4834a0d63573f279ae104cf8) - npm keywords: fewer and more specific (`job-queue`, `background-jobs`, `transactional`, `outbox` and the databases),
  without the names of the drivers and ORMs.

- [#130](https://github.com/sqlane/sqlane-node/pull/130) [`4295203`](https://github.com/sqlane/sqlane-node/commit/4295203f9a38c3604ebc86ced531e85f79657640) - Docs: the README shows sqlane in TypeScript with Drizzle on PostgreSQL, and the same enqueue with each of the other 9
  drivers and ORMs in a folded block. One list ranks the features, from the databases, the atomic enqueue, schedules and
  rate and concurrency limits to the basics. Getting started builds the example into an app in five steps. The tables of
  other libraries, the driver table and the database table move out of the README: the comparison pages and the
  adapters page keep them.

    The README opens with the sqlane wordmark, in light and dark.

- [#130](https://github.com/sqlane/sqlane-node/pull/130) [`778a5e9`](https://github.com/sqlane/sqlane-node/commit/778a5e99f0244878af6b7086258ed6fdf09c408a) - Docs: the README sums up the performance comparison in one table, sqlane next to the range of the 7 other queues, in
  place of six charts. The charts stay on the performance page, which now lists the libraries in one fixed order: sqlane,
  then the others by npm downloads.

## 7.0.1

### Patch Changes

- [#128](https://github.com/sqlane/sqlane-node/pull/128) [`611884e`](https://github.com/sqlane/sqlane-node/commit/611884eeba1579ccc3bc3fc7ddc7f8d3ee2e7c52) - Docs: the README opens with what sqlane is, how to install it and what it needs, compares it more fairly, and links the
  [migration guide from 6.x to 7.0](https://github.com/sqlane/sqlane-node/blob/main/docs/migrations/7.md): the
  `dialect` of each adapter, the server check, and `sql_mode` on Amazon RDS and Aurora.

## 7.0.0

### Major Changes

- [#125](https://github.com/sqlane/sqlane-node/pull/125) [`bc10ffa`](https://github.com/sqlane/sqlane-node/commit/bc10ffa567fac824e58515f5a8b2db2f82ef15f0) - Every adapter requires `dialect`: `'mysql'`, `'mariadb'` or `'postgres'`. There is no default any more, so a MariaDB
  server can no longer run the SQL of MySQL by mistake. Where the library tells its database (Knex, Drizzle, Sequelize,
  TypeORM, MikroORM), a mismatch throws a `ConfigError`. The first `start()` or `migrate()` of an instance checks the
  server: another database, or a version below MySQL 8.4, MariaDB 10.11 or PostgreSQL 15, rejects with a `ConfigError`.
  On MySQL and MariaDB, it also reads the `sql_mode` of the session. A mode without strict mode or another flag of the
  database's default mode, or with `ALLOW_INVALID_DATES` or `NO_BACKSLASH_ESCAPES`, rejects with a `ConfigError`. The
  default mode of each database passes; the default parameter group of Amazon RDS MySQL does not.

    To migrate, add `dialect` to your adapter call, for example `pgAdapter(pool, { dialect: 'postgres' })`,
    `mysql2Adapter(pool, { dialect: 'mysql' })` or `typeOrmAdapter(dataSource, { dialect: 'mariadb' })`. The options
    argument is now required on every adapter. To run on an older server, pass `allowUnsupportedDbVersion: true` to the
    adapter: sqlane then logs a warning through the `logger` of `createSqlane` instead of throwing. On MySQL and MariaDB,
    make `sql_mode` strict (on RDS and Aurora, in the DB parameter group), or pass `allowUnsupportedDbConfiguration: true`
    for a warning instead. `NO_BACKSLASH_ESCAPES` has no option: remove it. See
    [Migrating from 6.x to 7.0](https://github.com/sqlane/sqlane-node/blob/main/docs/migrations/7.md).

## 6.1.0

### Minor Changes

- [#123](https://github.com/sqlane/sqlane-node/pull/123) [`dc8be37`](https://github.com/sqlane/sqlane-node/commit/dc8be376f5afb244735fb8c75ec45441a1e8a701) - PostgreSQL: the Knex, Sequelize and MikroORM adapters take `{ prepare: true }`, to run sqlane's SQL as named prepared
  statements, as the pg adapter does by default: each connection parses and plans a statement once. It is off by default,
  for poolers in transaction mode without prepared statement support. In MikroORM 7 (7.2 and later), it covers the
  queue's own SQL; an enqueue still runs through Kysely, unnamed. On MySQL and MariaDB, `prepare` throws a `ConfigError`.

### Patch Changes

- [#121](https://github.com/sqlane/sqlane-node/pull/121) [`a078aa2`](https://github.com/sqlane/sqlane-node/commit/a078aa200232e2788a386c319ad63e62f4ee1f9a) - MySQL and MariaDB: a worker that handles more than 100 job names no longer runs a job twice. A turn that probed more
  than 100 names could request a name twice, and the claim then locked and started its due jobs twice, in the same
  process. The worker now requests each name once, the store ignores a repeated name, and a job given twice by one claim
  runs once, with an `error` event.

- [#124](https://github.com/sqlane/sqlane-node/pull/124) [`e214916`](https://github.com/sqlane/sqlane-node/commit/e21491689fb6dacfc13e6cb8594bc72548db180f) - The stall recovery, about every 30 s, starts with one read of its work: the stale jobs, and whether there are ended
  lingers, orphan slots, blocked jobs or expired rate rows. Only the parts with work run, so an idle recovery is one
  statement instead of 9 (PostgreSQL) or 11 (MySQL, MariaDB), with their two transactions.

- [#123](https://github.com/sqlane/sqlane-node/pull/123) [`dc8be37`](https://github.com/sqlane/sqlane-node/commit/dc8be376f5afb244735fb8c75ec45441a1e8a701) - PostgreSQL: `migrate({ lockTimeout })` sets the timeout of its lock with one SQL text and a parameter
  (`set_config('lock_timeout', $1, true)`), no longer with the value in the SQL. Each distinct timeout made a new named
  prepared statement on the connection.

- [#121](https://github.com/sqlane/sqlane-node/pull/121) [`a078aa2`](https://github.com/sqlane/sqlane-node/commit/a078aa200232e2788a386c319ad63e62f4ee1f9a) - The stall recovery no longer reports deadlocks of its sweep of the concurrency slots as `error` events under load. On
  MySQL the sweep skips the slots that claims and releases hold instead of waiting for them, and on all databases a
  deadlock of the sweep runs it again at once, up to 3 times, as the dispatcher does for its claims.

## 6.0.0

### Major Changes

- [#112](https://github.com/sqlane/sqlane-node/pull/112) [`eeefafc`](https://github.com/sqlane/sqlane-node/commit/eeefafc5911240ac418720fadf5254459cc835d5) - Concurrency limits replace mutex keys and concurrency groups. `defineConcurrencyLimit({ name, max })` declares a limit
  once; a job definition lists it in `localConcurrencyLimits` (per process, in memory) or returns it, or its keys, from
  `globalConcurrencyLimits({ payload })` (per key, in the whole cluster). A key of a global limit runs at most `max` jobs
  at once; a job whose key is full is blocked out of the due jobs until a job of the key ends, so a flood on one key no
  longer holds back the others. All the options of a job name move to its definition: `handle()` takes none, and
  `createSqlane`'s `maxConcurrency` is now `localMaxConcurrency`. The migrations `0005_concurrency_limits` and
  `0006_concurrency_slots` convert the mutex keys of existing jobs to limits with max 1. See
  [Migrating from 5.x to 6.0](https://github.com/sqlane/sqlane-node/blob/main/docs/migrations/6.md).

### Minor Changes

- [#116](https://github.com/sqlane/sqlane-node/pull/116) [`2c08deb`](https://github.com/sqlane/sqlane-node/commit/2c08debbd087036390ca7e0186ef2b264082f378) - Rate limits. `defineRateLimit({ name, max, per, burst })` declares a limit of job starts: `max` per `per`, spread
  evenly, with bursts of up to `burst`. A job definition lists it in `localRateLimits` (per process, in memory) or returns
  it, its keys or a cost of it from `globalRateLimits({ payload })` (per key, in the whole cluster, with GCRA in one row
  per key). A job over the quota of a key is blocked out of the due jobs, without using an attempt, until the key allows
  its start, so a flood on one key does not hold back the others. A handler that gets a 429 throws
  `new RateLimitedError({ limit, retryAfter })`: the key starts no job before `retryAfter`, and the job waits without
  using an attempt; each wait emits a `rate_limited` event. The migration `0007_rate_limits` adds the table
  `sqlane_rate_limits` and a column of `sqlane_jobs`.

### Patch Changes

- [#117](https://github.com/sqlane/sqlane-node/pull/117) [`0be7c02`](https://github.com/sqlane/sqlane-node/commit/0be7c02f5359bb281114935529faef84186644e8) - PostgreSQL keeps one plan per connection for the statements of the claim, the unblock and the rate keys: their array
  parameters no longer make it plan each call again. With `pg` and `postgres.js` (whose adapter now sends named prepared
  statements, unless the pool was created with `prepare: false`), a job with global limits costs the database about 40%
  fewer instructions. An idle worker of many job names polls with fewer instructions.

- [#118](https://github.com/sqlane/sqlane-node/pull/118) [`33ad612`](https://github.com/sqlane/sqlane-node/commit/33ad61289e4a22a02f5a519dcaa5b822fb325b7b) - The unblock of a rate key reads as many blocked jobs as its quota lets start, not up to 501: with a large backlog on a
  key, it takes about 1 ms instead of tens of milliseconds.

- [#119](https://github.com/sqlane/sqlane-node/pull/119) [`dff589a`](https://github.com/sqlane/sqlane-node/commit/dff589ab7c1f308df018399ddadb4c7197255b15) - Internal: the runner is split into modules (the dispatcher, the job runs, the unblocks of keys, the leases, the
  maintenance and the local limits). No change of behaviour or API.

## 5.0.2

### Patch Changes

- [#110](https://github.com/sqlane/sqlane-node/pull/110) [`aa71aab`](https://github.com/sqlane/sqlane-node/commit/aa71aab6717883c485e69483fa985649d2174031) - README: performance charts from the redesigned benchmarks, with 1 ms of network round trip and SQL statements per job.

- [#108](https://github.com/sqlane/sqlane-node/pull/108) [`f9bbafe`](https://github.com/sqlane/sqlane-node/commit/f9bbafe772bb63d1f1785d9515e3c98fe4b3372f) - Fix the drain chart of the README: its description no longer ends the image tag early.

## 5.0.1

### Patch Changes

- [#106](https://github.com/sqlane/sqlane-node/pull/106) [`6267e5e`](https://github.com/sqlane/sqlane-node/commit/6267e5e7c16b9364410c131727002e014a8df370) - Rewrite the README as a short landing page, with tables of supported databases and of drivers and ORMs, and charts
  from the Linux benchmark run.

## 5.0.0

### Major Changes

- [#101](https://github.com/sqlane/sqlane-node/pull/101) [`efcaa89`](https://github.com/sqlane/sqlane-node/commit/efcaa890ce240a0e6623e40c23788d298b00179e) - Fair sharing of slots across job names, and concurrency groups. See the
  [migration guide](https://github.com/sqlane/sqlane-node/blob/main/docs/migrations/5.md).

    Breaking:

    - `createSqlane({ concurrency })` and `handle()`'s `concurrency` are now `maxConcurrency`.
    - `lanes` and `lane` are removed: define a group with `defineConcurrencyGroup({ name, maxConcurrency })`, and pass it
      to `handle()` as `concurrencyGroup`.
    - A free slot goes to the due job name with the lowest `running / fairShareWeight` (new `handle()` option, 1–1000,
      default 1), no longer to the oldest due job across names. FIFO within a name and per mutex key is kept.
    - A handler or group `maxConcurrency` above the instance's throws a `ConfigError` at `start()` and `drain()`. 4.x
      capped it silently.
    - Types: `Sqlane`, `SqlaneOptions` and `HandleOptions` lose their lane parameter, and `LaneOptions` is removed.
    - The errors of `drain()` begin with `drain():`.

### Patch Changes

- [#103](https://github.com/sqlane/sqlane-node/pull/103) [`b2701c0`](https://github.com/sqlane/sqlane-node/commit/b2701c0c41eb56441aa7e2346235a61b1096eee7) - Claims on MariaDB 11.8 (and any MariaDB with `innodb_snapshot_isolation=ON`) no longer fail with `ER_CHECKREAD`
  (errno 1020) while jobs are enqueued concurrently: the claim statement turns snapshot isolation off for itself, and
  reads again the payloads that it did not see, as on MariaDB 10.11 and MySQL. A deadlock, serialization failure or
  `ER_CHECKREAD` (1020) of a claim is now retried at once, up to 3 times, without an `error` event; only an error that
  persists is reported and backed off. A lock wait timeout is still reported and backed off at once.

## 4.0.3

### Patch Changes

- [#99](https://github.com/sqlane/sqlane-node/pull/99) [`8a22cf0`](https://github.com/sqlane/sqlane-node/commit/8a22cf02809c58d105795a31ced5ce95e7bde270) - On MySQL and MariaDB, a job enqueued while a worker was claiming could be claimed without its payload: the worker
  released it for 1 s and claimed it again (an extra `claimed` event), or, with the worker's clock more than 60 s ahead of
  the database's, failed it with `MissingPayloadError`. The claim now reads such payloads again in the same transaction.
  On MariaDB 11.8 and later (`innodb_snapshot_isolation`), the same race could fail the claim with "Record has changed
  since last read" (errno 1020); that error is now transient: `drain()` retries its round instead of rejecting.

## 4.0.2

### Patch Changes

- [#95](https://github.com/sqlane/sqlane-node/pull/95) [`8d50376`](https://github.com/sqlane/sqlane-node/commit/8d50376f99424c34731c20daad9af54956b7d9d9) - README: the performance chart and the comparison table include Boring Node Queue and Izi Queue, and the chart BullMQ
  and Sidequest too. The other queues that enqueue in your transaction use about 1.7–6.2× as many CPU instructions per job
  as sqlane on PostgreSQL. Two exceptions: BullMQ on Redis uses 1.3×, but enqueues outside your transaction; on MySQL,
  Izi Queue uses about a third fewer than sqlane. pg-boss's 1000 idle queues take about 4% of a core, not a quarter.

## 4.0.1

### Patch Changes

- [#93](https://github.com/sqlane/sqlane-node/pull/93) [`9fb7a41`](https://github.com/sqlane/sqlane-node/commit/9fb7a41f86ca0685d005d2b44387b0d2b02445f7) - README: the performance chart and its bullet compare sqlane with River and pg-boss at the throughput settings of their
  documentation; Graphile Worker, River and pg-boss use 2.3–5.8× as many CPU instructions per job.

## 4.0.0

### Major Changes

- [#91](https://github.com/sqlane/sqlane-node/pull/91) [`848154d`](https://github.com/sqlane/sqlane-node/commit/848154d81681ee731b5f39e40af7586fd5e8f816) - Cron and repeatable jobs, with three small breaking changes.

    Breaking:

    - `enqueue` and `enqueueMany` reject a `jobId` that starts with `schedule:`. This prefix now marks the slots of
      schedules. To run a slot by hand, use the new option `slot: { at, key? }`.
    - `JobInfo.scheduledAt: Date | null` is a new required field. A `HandlerContext` that you build by hand in tests
      needs `scheduledAt: null`.
    - `SqlaneEvent` has a new type, `schedule_fired`. An exhaustive `switch` on `event.type` needs a case for it. From now
      on, new event types may come in minor versions: handle unknown types in a `default` branch.

    New:

    - `sqlane.schedule(job, { cron, timezone })` or `{ every }` adds a job at each slot. Each slot adds at most one job
      in the cluster, without a leader, and the database clock decides. A slot missed during a short downtime runs once
      (`missed: 'once' | 'skip'`), and `overlap: 'skip'` skips a slot while the previous run is not done. `jitter`
      spreads the runs of many schedules over a window.
    - Handlers get `job.scheduledAt`, `getSchedules()` gives the next and the last slot, and the event `schedule_fired`
      reports each slot.

    Migration: if you use schedules, run `migrate()` after the upgrade. It adds the table `sqlane_schedules` (migration
    `0004_schedules`). Apps without schedules need nothing: they run no new query.

### Patch Changes

- [#91](https://github.com/sqlane/sqlane-node/pull/91) [`006e717`](https://github.com/sqlane/sqlane-node/commit/006e7171ad90a457c003e9b9d30aec8d8e7f7011) - Deadlocks and serialization failures wrapped by Sequelize (`original`, `parent`), TypeORM (`driverError`) and Prisma
  raw queries (`meta.code`) are now recognized as transient: `drain()` retries its round, and the failure-job insert on
  MySQL and MariaDB takes its retry path, as with the plain driver errors.

## 3.0.1

### Patch Changes

- [#89](https://github.com/sqlane/sqlane-node/pull/89) [`4f6cf53`](https://github.com/sqlane/sqlane-node/commit/4f6cf535ed098afef833268a11bedad808305b39) - README and package description: lead with MySQL and MariaDB.

## 3.0.0

### Major Changes

- [#83](https://github.com/sqlane/sqlane-node/pull/83) [`3d918e5`](https://github.com/sqlane/sqlane-node/commit/3d918e5f2325973b474557d328cc6ec4f2ec0e25) - Lower the CPU cost of each job: about 70% less on PostgreSQL, 35–40% less on MySQL and MariaDB.

    - A wake checks only the job names it concerns: a NOTIFY, a commit or a completion no longer probes every job name.
      The poll interval still checks all names.
    - On PostgreSQL, a wake for job names without mutex keys claims their jobs at once: the claim also reports when the
      next job of each name is due, so no separate probe runs.
    - The pg adapter uses named prepared statements (new option `prepare`, default `true`; set `false` behind PgBouncer
      before 1.21 in transaction mode). A claim of one name and a completion of one job use scalar parameters, so
      PostgreSQL reuses a cached plan.
    - An enqueue on PostgreSQL is one statement that also sends its NOTIFY; on a pool it runs without `BEGIN`/`COMMIT`.
    - New PostgreSQL migration `0002_pending_order`: the pending-jobs index becomes `(job_name, run_at, id)`, so claims read
      jobs in order without a sort. Run `migrate()` after the upgrade.
    - MySQL and MariaDB: the checks that follow a hint probe only the names enqueued within their steps, and claim only
      names with due jobs. Under a steady load they no longer probe every job name.
    - Mutex keys: a release wakes the jobs that wait for its keys (a NOTIFY or hint `#<key>`), not every job name. The
      FIFO of a key reads a new table, `sqlane_job_keys`: a row per key of each pending job, in the order of `run_at`
      (migrations `0003_job_keys` on PostgreSQL, `0002_job_keys` on MySQL and MariaDB). It no longer reads the due jobs of
      every name with mutex keys. Per job with mutex keys: about 25% fewer instructions on PostgreSQL, 85–90% fewer on
      MySQL and MariaDB; with a long queue on one key, 80–97% fewer. MariaDB no longer stalls with thousands of due jobs
      that wait for a held key. Processes of an older version ignore `#<key>` hints: during a rolling upgrade, their jobs
      with mutex keys can wait for the poll.

### Patch Changes

- [#87](https://github.com/sqlane/sqlane-node/pull/87) [`3ece593`](https://github.com/sqlane/sqlane-node/commit/3ece593ada68402695bc44025b93c3b150fc774f) - README: a "How it compares" section with a table of the checked capabilities, a chart of the CPU cost per job next to
  pg-boss, Graphile Worker and River, and the headline numbers of the performance comparison. The performance section
  is shorter, with ranges across the databases.

- [#85](https://github.com/sqlane/sqlane-node/pull/85) [`6a6bdad`](https://github.com/sqlane/sqlane-node/commit/6a6bdad13970e805b8d1aaad03be0bc65cd5a58c) - Drain a backlog over many job names much faster: 10,000 due jobs over 1000 names, 8 slots and empty handlers, from
  18.6 s to 1.4 s on PostgreSQL, 258 s to about 5 s on MySQL and 175 s to 16 s on MariaDB, with 90 to 98% less CPU per
  job.

    - A claim requested every due job name and locked up to the free slots of each: with 1000 due names, thousands of rows
      to start a few jobs. It now requests at most 4 names per free slot, the next names at the next turn, and a full claim
      no longer reads the next due time of each name.
    - The first completion write waits for one turn of the event loop: the jobs whose handlers finish in it, such as those
      whose I/O completes in the same poll, are completed in one write, and their slots free together for one claim. In a
      drain on MariaDB with handlers that hash and read a file: a third fewer commits per job and about 20% less time,
      which matters where a commit waits for the disk.

- [#86](https://github.com/sqlane/sqlane-node/pull/86) [`d5791f2`](https://github.com/sqlane/sqlane-node/commit/d5791f24706e52fdee5081303682f8271f3fd7f1) - README: link the rebuilt comparison with other job queues. Its features are now checked by running each library
  (`pnpm bench:compare`), and a new page compares the CPU cost, latency and idle cost of the queues that enqueue in
  your transaction.

- [#88](https://github.com/sqlane/sqlane-node/pull/88) [`ea879fc`](https://github.com/sqlane/sqlane-node/commit/ea879fc16c79b56c5d53761d326bc200c429506a) - README: the performance comparison also measures pg-boss and River with the throughput settings of their
  documentation. sqlane uses 2.4–6× fewer CPU instructions per job than the others, with their defaults or tuned.

## 2.0.1

### Patch Changes

- [#81](https://github.com/sqlane/sqlane-node/pull/81) [`3a5bb78`](https://github.com/sqlane/sqlane-node/commit/3a5bb78f078e2fdb64233d584390757d2ec31881) - Clarify when to choose sqlane, compare queue features and licenses, document measured idle-queue overhead, and add scheduling to the roadmap.

## 2.0.0

### Major Changes

- [#80](https://github.com/sqlane/sqlane-node/pull/80) [`39e4011`](https://github.com/sqlane/sqlane-node/commit/39e4011fdd437343474b6044600ee4ce8d1c726c) - Remove all runtime npm dependencies by internalizing monotonic ULID generation and duration parsing.

    Duration strings now require explicit lowercase short units in descending order (`w`, `d`, `h`, `m`, `s`, `ms`), each at most once. Spaces may separate components: `1h 1m 1s` and `1d1h1ms` are valid. Full names (`2 days`), reversed or repeated units (`1ms 1d`, `1s 2s`), inferred units, clock notation, signs, exponents and extraneous text are rejected. Replace full names with short units and reorder components before upgrading. Numeric safe integer milliseconds and fractional string quantities remain supported.

    Generated job IDs and internal tokens retain the 26-character ULID format; no database migration is required.

### Minor Changes

- [#77](https://github.com/sqlane/sqlane-node/pull/77) [`0dab45a`](https://github.com/sqlane/sqlane-node/commit/0dab45ac362192d3715de81db11153805b1c4889) - Support MariaDB 10.11 and later. Over mysql2, tell the adapter: `mysql2Adapter(pool, { dialect: 'mariadb' })`, the same `dialect` option on the Knex, Drizzle and Sequelize adapters, `dialect: 'mariadb'` on the Kysely, Prisma and MikroORM adapters, and `type: 'mariadb'` in a TypeORM DataSource. The mariadb driver works too: the `mariadb` client of Knex, the `mariadb` dialect of Sequelize and `@mikro-orm/mariadb` (MikroORM 6 and 7). `getMigrations({ dialect: 'mariadb' })` gives its schema. MySQL is unchanged.

### Patch Changes

- [#79](https://github.com/sqlane/sqlane-node/pull/79) [`894fac9`](https://github.com/sqlane/sqlane-node/commit/894fac9a1c53dcea5774b51d350d66bf6755b96f) - README: the performance numbers of a new benchmark run, with MariaDB.

## 1.0.0

### Major Changes

- [#75](https://github.com/sqlane/sqlane-node/pull/75) [`72e2c61`](https://github.com/sqlane/sqlane-node/commit/72e2c616b0160e01589e307f657743b758f0fd00) - sqlane 1.0: the API and the database schema are stable, and sqlane now follows semantic versioning. Only a major version breaks the API or the schema. Nothing changed in the code since 0.9.0, so no migration or code change is needed.

## 0.9.0

### Minor Changes

- [#74](https://github.com/sqlane/sqlane-node/pull/74) [`a11a898`](https://github.com/sqlane/sqlane-node/commit/a11a89828bf80772c03197c0d73d9376e3edd8d9) - Breaking: `wake()` takes no job name. It always checked all the names that the process handles, so a name had no effect.
  JavaScript calls that still pass a name keep working; TypeScript reports them.

    The `stalled` and `failed` events of stall recovery now have the attempt of the run that stalled, instead of `0`. The
    `failed` event also has the time since that run started as `durationMs`.

    `FailedJobPayload.error` now lists `code`: the string `code` of the thrown error, if it had one.

    `close()` now logs a warning for every invalid option, including an unknown one, and uses its default. Before, an invalid
    `deadline` or `mode` silently became the default. `close()` still never rejects because of its options.

- [#72](https://github.com/sqlane/sqlane-node/pull/72) [`4ed7412`](https://github.com/sqlane/sqlane-node/commit/4ed741275ca99367aad2996471eb034062c4b7e1) - Breaking: the import paths from before 0.4 are gone. Use `@sqlane/core/adapter-mysql2` instead of `@sqlane/core/mysql2`,
  `@sqlane/core/adapter-pg` instead of `@sqlane/core/pg`, and `@sqlane/core/adapter-knex` instead of `@sqlane/core/knex`.

### Patch Changes

- [#69](https://github.com/sqlane/sqlane-node/pull/69) [`f7a8423`](https://github.com/sqlane/sqlane-node/commit/f7a8423a429118a33bd0aba95536ce9819cf69a1) - A handler is now aborted with a `LeaseLostError` (and `lease_lost` is emitted) before its lease ends when the lease renewal fails or hangs, for example when the database is unreachable or the pool has no free connection. Before, a renewal that threw or never returned skipped this check, so the handler kept running after another process could take its job.

- [#73](https://github.com/sqlane/sqlane-node/pull/73) [`4436868`](https://github.com/sqlane/sqlane-node/commit/443686844efab6c1b98597f632614e4774d0d246) - The leases of running jobs are now also renewed while `close()` waits for the handlers and during `drain()`. Before, a
  handler that ran longer than a lease (4 minutes) during a long `close()` deadline or a `drain()` could lose its job to
  another process without being aborted.

- [#71](https://github.com/sqlane/sqlane-node/pull/71) [`27ea7c3`](https://github.com/sqlane/sqlane-node/commit/27ea7c3b398768c434607f24531981782a4e7b15) - A new README: what sqlane is and when to use it, a short example, getting started, and links to the new API reference,
  adapter guide and comparison with other queues.

## 0.8.1

### Patch Changes

- [#66](https://github.com/sqlane/sqlane-node/pull/66) [`29da43c`](https://github.com/sqlane/sqlane-node/commit/29da43ce792e761b8c4037be1164c60e53a86148) - README: badges, the versioning policy until 1.0 (a minor can break, a patch cannot, schema changes are migrations), and
  where to get support or report a vulnerability.

## 0.8.0

### Minor Changes

- [#64](https://github.com/sqlane/sqlane-node/pull/64) [`1a02e09`](https://github.com/sqlane/sqlane-node/commit/1a02e09772937659802f549fa9832020f80bc24a) - Typed payloads, optional: `defineJob<{ reportId: string }>(…)` (or the JSDoc type `JobDefinition<{ reportId: string }>`)
  declares the payload of a job. `enqueue` and `enqueueMany` then check the payload against it, and the handler's
  `payload` and the argument of `mutexKeys` have its type. A definition without one, and a job by name, work as before:
  any JSON payload, `any` in the handler. `JobOptions`, `JobDefinition`, `Handler` and `HandlerContext` take the payload
  as an optional type parameter.

### Patch Changes

- [#61](https://github.com/sqlane/sqlane-node/pull/61) [`0d4c222`](https://github.com/sqlane/sqlane-node/commit/0d4c222aa0e7a89ccad5af18728613939a422855) - README: sqlane is not ready for production yet (0.x, in active development). The latency and mutex key claims now say
  when they hold.

- [#63](https://github.com/sqlane/sqlane-node/pull/63) [`03f8bc9`](https://github.com/sqlane/sqlane-node/commit/03f8bc9cdbb4af35ae5009cce88a4752a778bf65) - README: a link to the runnable quickstart, and a usage example that defines all it uses.

- [#65](https://github.com/sqlane/sqlane-node/pull/65) [`bb1dee8`](https://github.com/sqlane/sqlane-node/commit/bb1dee856e917c3f95cb69803c6d443dddd811e9) - The repository is a single package now, at its root: the npm page links to the repository root, and the README is the
  one of the repository. No change of the code.

## 0.7.0

### Minor Changes

- [#59](https://github.com/sqlane/sqlane-node/pull/59) [`60d8ddb`](https://github.com/sqlane/sqlane-node/commit/60d8ddb1700ee8aa05156ef50cd48b3a8a8998b9) - The postgres.js adapter: `import { postgresJsAdapter } from '@sqlane/core/adapter-postgres-js'`, then
  `postgresJsAdapter(sql)`. `enqueue` takes the `sql` of postgres.js (a transaction of its own) or the `sql` of a
  transaction (`sql.begin`, also a savepoint). `{ notify: true }` sends the hints by NOTIFY. postgres.js 3.4 and 4.

    The Drizzle adapter takes Drizzle over postgres.js too (`drizzle-orm/postgres-js`). Kysely over postgres.js
    (`kysely-postgres-js`) works with the Kysely adapter.

    On PostgreSQL, the JSON parameters of sqlane's SQL are sent as text (`$1::text::jsonb`): a driver that serializes a
    `jsonb` parameter itself (postgres.js) gets the JSON string as it is.

## 0.6.0

### Minor Changes

- [#56](https://github.com/sqlane/sqlane-node/pull/56) [`4b85db2`](https://github.com/sqlane/sqlane-node/commit/4b85db23811a34b518b30b21f7c321b632fc64f5) - Faster claims of job names without mutex keys: the due jobs are found, claimed and read at once. On PostgreSQL, one
  statement replaces four statements and a transaction; on MySQL, one locking read replaces two queries. Throughput with
  an empty handler: +30–90% on PostgreSQL, +10–25% on MySQL (docs/benchmarks.md).

    The keys in the rows of a name whose definition (in the claiming process) has no mutex keys are no longer taken: the
    definition decides. This matters only while a deploy removes the mutex keys of a definition.

## 0.5.0

### Minor Changes

- [#39](https://github.com/sqlane/sqlane-node/pull/39) [`d69da6c`](https://github.com/sqlane/sqlane-node/commit/d69da6c7926087b3ef4681156d45566d9acfb8eb) - The Drizzle adapter: `import { drizzleAdapter } from '@sqlane/core/adapter-drizzle'`, then `drizzleAdapter(db)`.
  `enqueue` takes a Drizzle database (a transaction of its own) or a Drizzle transaction, also nested. drizzle-orm 0.45
  and 1.0 (beta), with mysql2 or node-postgres; with node-postgres, `{ notify: true }` sends the hints by NOTIFY.

- [#47](https://github.com/sqlane/sqlane-node/pull/47) [`856f710`](https://github.com/sqlane/sqlane-node/commit/856f710932ba4c39f82ea35c03df5b7589097686) - The MikroORM adapter: `import { mikroOrmAdapter } from '@sqlane/core/adapter-mikro-orm'`, then
  `mikroOrmAdapter(orm.em, { dialect })`. `enqueue` takes an EntityManager: of a transaction (also the global one inside
  `em.transactional()`), or outside one (a transaction of its own). The workers wake at once after the commit of the
  outermost transaction. MikroORM 6 and 7, with `@mikro-orm/mysql` or `@mikro-orm/postgresql`.

- [#41](https://github.com/sqlane/sqlane-node/pull/41) [`d3ab433`](https://github.com/sqlane/sqlane-node/commit/d3ab433e99ae73560dbaebd340fe6b95f7074b83) - The Prisma adapter: `import { prismaAdapter } from '@sqlane/core/adapter-prisma'`, then
  `prismaAdapter(prisma, { dialect })`. `enqueue` takes a Prisma client (a transaction of its own) or the client of an
  interactive transaction. `sqlane.migrate()` works through Prisma too. Prisma 7, with MySQL or PostgreSQL.

    On MySQL, the failure job of a failed job is inserted without a savepoint: some drivers (Prisma) cannot run
    `SAVEPOINT`. A partial insert is undone; the job still fails without it, as before.

- [#42](https://github.com/sqlane/sqlane-node/pull/42) [`1fef51e`](https://github.com/sqlane/sqlane-node/commit/1fef51e911723fa8e2b8d91cfc5249146bc2729f) - The Sequelize adapter: `import { sequelizeAdapter } from '@sqlane/core/adapter-sequelize'`, then
  `sequelizeAdapter(sequelize)`. `enqueue` takes a Sequelize instance (a transaction of its own) or a Sequelize
  transaction, also nested: the workers wake at once after the commit of the outermost one. Sequelize 6, with MySQL or
  PostgreSQL.

- [#44](https://github.com/sqlane/sqlane-node/pull/44) [`4a08c26`](https://github.com/sqlane/sqlane-node/commit/4a08c26be1eaaac240d2a20129eeef4d7fb7f308) - Sequelize with CLS: `enqueue(sequelize, …)` inside a CLS transaction joins it, as the queries of Sequelize do. Before,
  it ran in a transaction of its own: the job committed even when the app's transaction rolled back.

- [#46](https://github.com/sqlane/sqlane-node/pull/46) [`5b5d2df`](https://github.com/sqlane/sqlane-node/commit/5b5d2df96b0b7d992d0e75b0ede5bcc31cef07d6) - The TypeORM adapter: `import { typeOrmAdapter } from '@sqlane/core/adapter-typeorm'`, then
  `typeOrmAdapter(dataSource)`. `enqueue` takes a DataSource (a transaction of its own), or the EntityManager or
  QueryRunner of a transaction, also with savepoints: the workers wake at once after the commit of the outermost one.
  TypeORM 0.3 and 1.x, with MySQL (mysql2) or PostgreSQL.

### Patch Changes

- [#43](https://github.com/sqlane/sqlane-node/pull/43) [`b5d8d84`](https://github.com/sqlane/sqlane-node/commit/b5d8d840ecd5504946e0153639798d77328259a5) - Retry the deadlocks and write conflicts that Prisma reports (`P2034`, or `P2010` with the database code in its driver
  adapter error), as those of the drivers: `drain()` failed on one with the Prisma adapter.

## 0.4.0

### Minor Changes

- [#36](https://github.com/sqlane/sqlane-node/pull/36) [`3581140`](https://github.com/sqlane/sqlane-node/commit/3581140e69703d81ca8039c8afd53fd15e990d98) - The adapters are imported from `@sqlane/core/adapter-<name>`: `adapter-mysql2`, `adapter-pg`, `adapter-knex`,
  `adapter-kysely`. The paths before (`@sqlane/core/mysql2`, `/pg`, `/knex`) still work, until 1.0.

- [#36](https://github.com/sqlane/sqlane-node/pull/36) [`3581140`](https://github.com/sqlane/sqlane-node/commit/3581140e69703d81ca8039c8afd53fd15e990d98) - The Kysely adapter: `import { kyselyAdapter } from '@sqlane/core/adapter-kysely'`, then `kyselyAdapter(db, { dialect })`.
  `enqueue` takes a Kysely instance (a transaction of its own) or a Kysely transaction, also a controlled one. The SQL of
  sqlane runs without the plugins of the instance (a `CamelCasePlugin` does not rename its columns). Kysely 0.28 and
  0.29, with its MySQL or PostgreSQL dialect.

## 0.3.0

### Minor Changes

- [#34](https://github.com/sqlane/sqlane-node/pull/34) [`733cda4`](https://github.com/sqlane/sqlane-node/commit/733cda476c2f44e875a6b0501d32d8abbdd100aa) - The knex adapter is now part of the core: `import { knexAdapter } from '@sqlane/core/knex'`. It replaces
  `@sqlane/adapter-knex` (deprecated): same API, and no other package to install. No ORM is a peer dependency of the
  core: the adapter checks the knex instance that it gets.

## 0.2.0

### Minor Changes

- [#32](https://github.com/sqlane/sqlane-node/pull/32) [`746ecac`](https://github.com/sqlane/sqlane-node/commit/746ecaceb73fef34f2f80aef4072d0469524e3bc) - An adapter can tell when the transaction of an enqueue commits (`afterCommit`): the processes wake at once after the
  commit, and still re-probe after it. With `mysql2Adapter` and `pgAdapter`, an enqueue on a pool wakes at once. The
  hint of an enqueue in a transaction of an ORM adapter is sent after the commit.

## 0.1.3

### Patch Changes

- [#30](https://github.com/sqlane/sqlane-node/pull/30) [`47db15c`](https://github.com/sqlane/sqlane-node/commit/47db15cbee74d696e9b6674e6fb1b67918fa8c3b) - The repository is now a monorepo: the package is in `packages/core`. No change of the code.

## 0.1.2

### Patch Changes

- [#29](https://github.com/sqlane/sqlane-node/pull/29) [`c465aa1`](https://github.com/sqlane/sqlane-node/commit/c465aa1bede1edf6703e66ad90a69c85039f895a) - Complete the finished jobs of a process in batches: one transaction for the jobs that finish during the previous
  write. 2–3× the jobs per second for short jobs.

- [#29](https://github.com/sqlane/sqlane-node/pull/29) [`c465aa1`](https://github.com/sqlane/sqlane-node/commit/c465aa1bede1edf6703e66ad90a69c85039f895a) - `close()` no longer keeps the process alive until its deadline: its timers end with it.

- [#27](https://github.com/sqlane/sqlane-node/pull/27) [`8408a0c`](https://github.com/sqlane/sqlane-node/commit/8408a0cd8c949fa8e808ad48b9def7852269142e) - Start a job within milliseconds of its commit under steady traffic too. An enqueue made while the re-probes of an
  earlier one were running waited for their late steps (up to 1 s); now each enqueue restarts the re-probes. A
  PostgreSQL NOTIFY now wakes the workers at once, with no re-probe.

## 0.1.1

### Patch Changes

- [#24](https://github.com/sqlane/sqlane-node/pull/24) [`cc72758`](https://github.com/sqlane/sqlane-node/commit/cc7275887261b61ff817d70ecda94f56c2748704) - TypeScript declarations: the package ships `types/*.d.ts`, generated from its JSDoc, with a `types` condition for `.`,
  `./mysql2` and `./pg`. A strict TypeScript project no longer needs `allowJs`. The `pg` adapter types come from
  `@types/pg`.

## 0.1.0

The first usable version: jobs are enqueued in the caller's transaction and run by the workers, on MySQL 8.4+ and
PostgreSQL 15+. It includes the versions 0.0.3 and 0.0.4, which were not published.

### Minor Changes

- [#19](https://github.com/sqlane/sqlane-node/pull/19) [`5a71cf7`](https://github.com/sqlane/sqlane-node/commit/5a71cf7bd81bb0db0ed171a4f2e83f60f3962a8b) - `getStats()` gives the pending, due, running, stuck and failed counts and the oldest due age of each job name. Hints wake
  the other processes: a `hint: { publish, subscribe }` over any pub/sub, or `pgAdapter(pool, { notify: true })` for
  PostgreSQL LISTEN/NOTIFY (delivered on commit). The README shows the usage.

### Patch Changes

- [#22](https://github.com/sqlane/sqlane-node/pull/22) - `drain()` retries a round after a deadlock or a lock wait timeout instead of rejecting, and
  `drain({ includeDelayed })` updates the due times in a `READ COMMITTED` transaction (no gap locks on MySQL).

- [#15](https://github.com/sqlane/sqlane-node/pull/15) [`37221b6`](https://github.com/sqlane/sqlane-node/commit/37221b61d2bb6d6e47a515fe75d1f17aac8111be) - Internal: the worker side of the store (probe, candidates, claim with mutex keys). The lock and enqueue tokens are
  `varchar(26)` in the schema.

- [#17](https://github.com/sqlane/sqlane-node/pull/17) [`2946241`](https://github.com/sqlane/sqlane-node/commit/2946241dbac858276663a4c9c309f79d799e2e38) - Internal: the final writes of the store (lease renewal, complete, retry, fail with the failure job, release, stall
  recovery, mutex sweeps, cleanup).

- [#18](https://github.com/sqlane/sqlane-node/pull/18) [`f290097`](https://github.com/sqlane/sqlane-node/commit/f29009721aa7da35bae23220ad0094a404ba5e7e) - Jobs run: `handle()`, `start()`, `drain()`, `close()` and `wake()` work. Handlers get `{ payload, job, signal }`; jobs
  retry by their backoff, fail into their failure job, respect the lanes, the process `concurrency` and the mutex keys,
  and time out with an aborted `signal`. `close()` releases or abandons the unfinished jobs; `drain()` runs the due jobs
  for tests.

- [#9](https://github.com/sqlane/sqlane-node/pull/9) [`555bb6c`](https://github.com/sqlane/sqlane-node/commit/555bb6ce6e2c7cd48c11f589fdb9385d7b84bffa) - `defineJob()` checks its options and throws a `ConfigError` for a bad name, an unknown option, or a bad
  `maxAttempts`, `maxStalls`, `backoff`, `retention`, `timeout`, `mutexKeys` or `failureJob`.

- [#12](https://github.com/sqlane/sqlane-node/pull/12) [`27473e5`](https://github.com/sqlane/sqlane-node/commit/27473e5439a926e5f544d451cb77373c47dc56d1) - `enqueue()` and `enqueueMany()` add jobs with the caller's connection, in its transaction (or a transaction of their own
  with a pool). A `jobId` adds one job while its row exists: a duplicate resolves to `{ created: false }` and changes
  nothing. `createSqlane` checks its options: unknown options, `jobs`, `unknownJobs`, `maxPayloadBytes`, `defaults`.

- [#11](https://github.com/sqlane/sqlane-node/pull/11) [`6dc3637`](https://github.com/sqlane/sqlane-node/commit/6dc3637de28a0ca725d5c0700ab67f7997a0e05c) - Add the schema for MySQL and PostgreSQL: `sqlane.migrate({ lockTimeout })` applies the missing migrations under a DB
  lock and resolves to `{ applied }`; `getMigrations({ dialect, tablePrefix })` gives the SQL for your own migration tool.
  `createSqlane` checks `tablePrefix`. New error: `MigrationLockTimeoutError`.

## 0.0.2

### Patch Changes

- [#7](https://github.com/sqlane/sqlane-node/pull/7) [`46010b7`](https://github.com/sqlane/sqlane-node/commit/46010b7d6471d2fba61774185d6de6562c0a0327) - Add the public API as typed stubs: `createSqlane`, `defineJob`, `getMigrations`, the error classes, and the
  `@sqlane/core/mysql2` and `@sqlane/core/pg` adapters. The methods throw "not implemented" until the implementation lands.

## 0.0.1

### Patch Changes

- [#2](https://github.com/sqlane/sqlane-node/pull/2) [`bd16a88`](https://github.com/sqlane/sqlane-node/commit/bd16a889b6f8c5abe0e8e928adadd32f88af1cca) - First release, published by the release workflow: it checks the release pipeline (changesets, trusted publishing with
  provenance, GitHub release). The package has no API yet; [the design](https://github.com/sqlane/sqlane-node/blob/main/docs/design.md)
  describes the planned v0.1.
