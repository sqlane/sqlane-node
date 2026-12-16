// The comparison of docs/features_vs_other_libs.md and docs/performance_vs_other_libs.md: the feature checks, the
// performance workloads of jobs, the throughput and the schedules, on PostgreSQL (BullMQ also on Redis) of this host:
// Linux in the container of linux.dockerfile (bench/run_linux.sh vs-other-libs: the published numbers, with 0.5 ms
// each way on the loopback), or macOS with Homebrew.
//
//   pnpm bench:vs-other-libs                    # checks, perf and throughput
//   pnpm bench:vs-other-libs --only checks      # or: perf (the jobs), throughput, cron (the schedules), load, names,
//                                               # resilience, workers, soak, lanes
//   pnpm bench:vs-other-libs --only cron --libs sqlane,river
//   pnpm bench:vs-other-libs --parallel 4       # at most 4 runs at once: a machine with fewer cores than 8
//   pnpm bench:vs-other-libs --repeats 1        # each run once, for a quick look (default 3)
//
// Options: --pg-bin, --redis-bin (the directories of the server binaries; defaults: the PG_BIN and REDIS_BIN
// variables, else Homebrew's). Writes results.json next to this file and prints Markdown tables. See README.md.
/* oxlint-disable no-await-in-loop -- the runs go one after the other: they share the machine */
import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readdir, readFile, readlink } from 'node:fs/promises';
import { cpus, release as kernelRelease, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs, promisify } from 'node:util';
import { Client } from 'pg';
import { countersAsync, countsKernel, difference, startCounters, stopCounters } from '../lib/counters.mjs';
import { postgresTemplate, startPgbouncer, startPostgres, startRedis } from '../lib/servers.mjs';

const execFileAsync = promisify(execFile);
const HERE = import.meta.dirname;
const LINUX = process.platform === 'linux';
// oxlint-disable-next-line node/no-process-env -- the server binaries (linux.dockerfile)
const { PG_BIN: PG_ENV, REDIS_BIN: REDIS_ENV } = process.env;
const { values: args } = parseArgs({
    options: {
        'only': { type: 'string' },
        'libs': { type: 'string' },
        'pg-bin': { type: 'string', default: PG_ENV ?? '/opt/homebrew/opt/postgresql@17/bin' },
        'redis-bin': { type: 'string', default: REDIS_ENV ?? '/opt/homebrew/bin' },
        'parallel': { type: 'string' },
        'repeats': { type: 'string' },
        'timing-repeats': { type: 'string' },
        'cron-repeats': { type: 'string' },
        'throughput-repeats': { type: 'string' },
        'load-repeats': { type: 'string' },
        // The soak's length: an hour by default, shorter for a quick look
        'soak-seconds': { type: 'string', default: '3600' },
        'names-repeats': { type: 'string' },
        // The lanes, shorter for a quick look: the backlogs per lane, and the run's length
        'lanes-backlogs': { type: 'string', default: '100,1000,10000' },
        'lanes-seconds': { type: 'string', default: '300' },
    },
});
const PG_BIN = args['pg-bin'];
const REDIS_BIN = args['redis-bin'];
/**
 * The most runs at once: the lanes of phase A, and the schedule runs, go in batches of this size, each batch with its
 * windows started together. Unlimited by default (8 cores): on fewer cores, the runs fall behind the load.
 */
const PARALLEL = args.parallel ? Number(args.parallel) : Number.POSITIVE_INFINITY;

if (!(PARALLEL >= 1)) {
    throw new Error(`--parallel ${args.parallel}: a number of 1 or more`);
}

/**
 * @param {'repeats' | 'timing-repeats' | 'cron-repeats' | 'throughput-repeats' | 'load-repeats' | 'names-repeats'} flag
 * @param {number} fallback
 * @returns {number} the runs that the flag asks for: a whole number of 1 or more
 */
function repeatsOf(flag, fallback) {
    const value = args[flag] ? Number(args[flag]) : fallback;

    if (!(Number.isInteger(value) && value >= 1)) {
        throw new Error(`--${flag} ${args[flag]}: a whole number of 1 or more`);
    }

    return value;
}

/**
 * The runs of phase A of the jobs (instructions and statements; `--repeats`): a row has the median of each number, and
 * each run in `samples` (medianRow()). Repeated by default: the periodic work of the database server falls in some
 * windows and not in others. 1 for a quick look.
 */
const REPEATS = repeatsOf('repeats', 3);
/** The runs of phase B (`--timing-repeats`): one by default, the latencies of a library barely differ between runs */
const TIMING_REPEATS = repeatsOf('timing-repeats', 1);
/** The runs of the schedules (`--cron-repeats`): one by default, 3 minutes each */
const CRON_REPEATS = repeatsOf('cron-repeats', 1);
/** The runs of the throughput (`--throughput-repeats`): one by default, each lane in turn */
const THROUGHPUT_REPEATS = repeatsOf('throughput-repeats', 1);
/** The runs of each rate of the load (`--load-repeats`): one by default, each lane in turn */
const LOAD_REPEATS = repeatsOf('load-repeats', 1);
/** The runs of the names part (`--names-repeats`): one by default */
const NAMES_REPEATS = repeatsOf('names-repeats', 1);

/**
 * @template T
 * @param {T[]} items
 * @param {number} size
 * @returns {T[][]} the items in batches of at most size
 */
function batches(items, size) {
    const out = [];

    for (let first = 0; first < items.length; first += size) {
        out.push(items.slice(first, first + size));
    }

    return out;
}
/**
 * The libraries of the performance runs. Each adapter uses the settings that its library's documentation offers for
 * throughput (libs/common.mjs); a library whose enqueue cannot take the caller's transaction enqueues after the COMMIT.
 */
const PERF_LIBRARIES = [
    'sqlane', 'pg-boss', 'graphile-worker', 'river', 'bullmq', 'sidequest', 'boring-node-queue', 'izi-queue',
];
/**
 * The databases of the performance and schedule runs: of those that an adapter lists, PostgreSQL, and Redis (BullMQ).
 * The feature checks run on PostgreSQL.
 */
const PERF_DATABASES = new Set(['postgres', 'redis']);
const ALL_PARTS = [
    'checks', 'perf', 'throughput', 'cron', 'load', 'work', 'names', 'resilience', 'workers', 'soak', 'lanes',
    'sweep',
];
/**
 * The parts after the throughput are parts of their own, outside the default; `work`: the realistic job alone, of the
 * load
 */
const PARTS = new Set(args.only ? [args.only] : ['checks', 'perf', 'throughput']);

if (!ALL_PARTS.includes(args.only ?? 'checks')) {
    throw new Error(`--only ${args.only}: one of ${ALL_PARTS.join(', ')}`);
}

const LIBRARIES = args.libs ? args.libs.split(',') : PERF_LIBRARIES;
const UNKNOWN = LIBRARIES.filter(library => !PERF_LIBRARIES.includes(library));

if (UNKNOWN.length) {
    throw new Error(`--libs ${UNKNOWN.join(',')}: unknown; one or more of ${PERF_LIBRARIES.join(', ')}`);
}

const WARMUP_S = 5;
/**
 * The window of a steady or idle run: a multiple of 30 s, the period of sqlane's stall recovery and of the periodic
 * work of other libraries, so that each run sees the same share of it
 */
const MEASURE_S = 60;
/** The window of phase B, for the latencies: 300 jobs at the steady rate; no periodic work to cover */
const TIMING_MEASURE_S = 15;
const NAMES = 1000;
const RATE = 20;
const SCHEDULES = 1000;
const FIRE_CRON = '* * * * *';
/** The worker processes of a schedule run */
const CRON_PROCESSES = 3;
/** The schedule runs start together: the first slot comes at least this long after the last worker is ready */
const CRON_WARMUP_S = 10;
/** The CPU window of the firing schedules: one period, from 30 s after the first slot to 30 s after the second */
const CRON_FIRE_S = 60;
/**
 * After the second slot, the time that the slots' jobs have to start: pg-boss files an occurrence up to 30 s late,
 * then 3 workers forward 1000 in about 33 s
 */
const CRON_LATE_S = 70;
const MINUTE_MS = 60_000;
/** The port of the checks' PostgreSQL */
const CHECKS_PG_PORT = 55_442;
/**
 * The first ports of the servers of the schedule runs, one per lane: PostgreSQL (each run counts the backends of its
 * database), and Redis, whose lane has a PostgreSQL for the business table too
 */
const CRON_PG_PORT = 55_450;
const CRON_REDIS_PORT = 56_450;
/** The first ports of the servers of the performance lanes, one per lane */
const PERF_PG_PORT = 55_500;
const PERF_REDIS_PORT = 56_380;
/** The ports of the throughput's server, one lane at a time: the jobs' servers stay up in a default run */
const THROUGHPUT_PG_PORT = 55_550;
const THROUGHPUT_REDIS_PORT = 56_550;
/**
 * The throughput: a backlog of this many jobs of one name (one name: pg-boss's queue is its job name), filled before
 * the window, outside it. Enough for 20 s of 2,500 jobs/s; a faster lane empties it sooner, and its row says so
 * (`drained`). A larger backlog takes longer to fill: River's insertMany and Sidequest's single enqueues the longest
 */
const THROUGHPUT_BACKLOG = 50_000;
/** Its window, from the first completion, unless the backlog empties first */
const THROUGHPUT_WINDOW_S = 20;
/** The slots of the worker (perf.mjs), as at steady load */
const CONCURRENCY = 8;
/** A worker that completes no job of its backlog within this long fails the run */
const FIRST_JOB_TIMEOUT_MS = 60_000;
/** The workloads of a lane in phase A, one after the other */
const JOB_WORKLOADS = /** @type {const} */ ([
    ['steady', NAMES], ['idle', NAMES], ['payload-1k', NAMES], ['payload-100k', NAMES],
]);
/** The payload workloads: steady, each job with a random string of this many bytes, which the producer sends */
const PAYLOAD_BYTES = /** @type {Record<string, number>} */ ({ 'payload-1k': 1000, 'payload-100k': 100_000 });
/**
 * The load: each lane in turn, at each rate, with each handler: empty, or the realistic job (perf.mjs work(): 512 KiB
 * hashed, an upsert, a wait of 20 ms), on 8 slots, as the throughput, or 50: the realistic job waits most of its time
 */
const LOAD_RATES = [50, 200, 800];
const LOAD_HANDLERS = /** @type {const} */ ([['empty', 8], ['realistic', 50]]);
/** Its window: shorter than the steady's, as for the throughput, with a run per rate and handler */
const LOAD_MEASURE_S = 20;
/**
 * The load's warm-up: long enough for the tables to hold rows of the rate, then a VACUUM ANALYZE of the run's database,
 * LOAD_ANALYZE_LEAD_S before the window. A fresh database has no statistics: a plan made on its empty tables lasts
 * until autovacuum's first ANALYZE, about a minute in (sqlane's batched completion read its whole jobs table until
 * then). As after minutes of running, the window starts with statistics of the tables, alike for each library.
 */
const LOAD_WARMUP_S = 90;
const LOAD_ANALYZE_LEAD_S = 20;
/** The names part: idle with these many names too, next to phase A's 1000 */
const NAME_COUNTS = [10, 100, 10_000];
/**
 * The noisy neighbor: the burst of one name, jobs of BURST_WAIT_MS each, more than its 4 slots run in the window, while
 * the producer sends RATE jobs per second to the other names; and the same run without the burst (`quiet`)
 */
const BURST = 10_000;
const BURST_WAIT_MS = 50;
/** Their window: as phase B's, the latencies */
const NOISY_MEASURE_S = 30;
/**
 * The resilience runs: the steady load (RATE on the 1000 names, 8 slots), with an event RESILIENCE_EVENT_S after the
 * warm-up: the database server restarts, or the worker is killed (kill -9) while its jobs of KILL_JOB_MS run, and
 * starts again at once, as a supervisor would start it. Or no event, through PgBouncer in transaction mode. The
 * producer sends for RESILIENCE_S, then the jobs have DRAIN_S to finish.
 */
const RESILIENCE_EVENT_S = 10;
const RESILIENCE_S = 40;
const DRAIN_S = 60;
/** The kill: the jobs that the killed worker ran wait for their lease (sqlane's: 240 s by default) */
const KILL_DRAIN_S = 300;
const KILL_JOB_MS = 300;
/** A worker that exits on its own starts again after this long, at most WORKER_RESTARTS times */
const RESTART_DELAY_MS = 1000;
const WORKER_RESTARTS = 20;
const PGBOUNCER_PORT = 56_600;
/**
 * The workers: WORKER_COUNTS worker processes of 8 slots each on a backlog of SCALE_BACKLOG jobs of one name, one lane
 * at a time; the window of SCALE_WINDOW_S starts SCALE_WARM_S after the last worker is ready
 */
const WORKER_COUNTS = [1, 2, 4, 8];
const SCALE_BACKLOG = 300_000;
const SCALE_WINDOW_S = 10;
const SCALE_WARM_S = 1;
/** The soak: the steady load at SOAK_RATE for SOAK_S, the lanes at once; a reading of each lane every SOAK_EVERY_S */
const SOAK_S = Number(args['soak-seconds']);
const SOAK_RATE = 100;
/** 12 readings: every 5 minutes of the hour */
const SOAK_EVERY_S = Math.max(5, Math.round(SOAK_S / 12));
/**
 * The lanes: LANE_COUNT names, each with a backlog of each of LANE_BACKLOGS jobs to start with; then LANE_PRODUCERS
 * producers send LANE_RATE jobs per second in all, the names in turn, while LANE_WORKERS workers run the realistic job,
 * each name at most IDLE_NAME_CONCURRENCY at once and each worker at most IDLE_CONCURRENCY. LANE_S seconds, a reading
 * every LANE_EVERY_S. No ANALYZE or VACUUM by the run: autovacuum's own, as in production.
 */
const LANE_COUNT = 100;
const LANE_BACKLOGS = args['lanes-backlogs'].split(',').map(Number);
const LANE_S = Number(args['lanes-seconds']);
const LANE_EVERY_S = 10;

if (!(LANE_S > 0 && LANE_S % LANE_EVERY_S === 0)) {
    throw new Error(`--lanes-seconds ${args['lanes-seconds']}: a multiple of ${LANE_EVERY_S}`);
}

const LANE_WORKERS = 4;
const LANE_PRODUCERS = 2;
const LANE_RATE = 1000;
/**
 * The throughput by lanes: SWEEP_BACKLOG jobs per worker, spread over each of SWEEP_LANES lanes in turn, empty
 * handlers; each of SWEEP_WORKERS workers in turn with IDLE_CONCURRENCY slots, and a lane's limit as high (it never
 * binds): what the number of lanes alone does. SWEEP_S, a reading every SWEEP_EVERY_S; the rate: sweepRate().
 */
const SWEEP_LANES = [1, 10, 100, 1000];
const SWEEP_WORKERS = [1, 4];
const SWEEP_BACKLOG = 200_000;
const SWEEP_S = 30;
const SWEEP_EVERY_S = 2;
/** The most time for a worker of the lanes to start, and for each process to write its numbers after the run */
const LANE_START_MS = 120_000;
/**
 * The most that the lanes' processes take to exit after `stop`; past it they are killed and the run fails. A library
 * may only write its result after its start returns: Graphile Worker starts its runners one after another, at the
 * sweep's 1000 lanes in about 45 minutes, while its jobs run
 */
const LANE_EXIT_MS = 3_600_000;
/** Redis's maxclients, by default */
const REDIS_CONNECTIONS = 10_000;
/** The workloads whose worker limits each name (IDLE_NAME_CONCURRENCY or its own) and the process (IDLE_CONCURRENCY) */
const NAMED_WORKLOADS = new Set(['idle', 'noisy', 'quiet', 'lanes', 'sweep']);
/** A producer loop keeps about this rate (a transaction of 4 round trips per job): the load runs enough of them */
const LOOP_RATE = 100;
/** The realistic job alone, no queue: this many, one after the other */
const WORK_JOBS = 500;
/**
 * The worker of the idle workload: each name runs its jobs on its own, at most IDLE_NAME_CONCURRENCY at once, and at
 * most IDLE_CONCURRENCY in the process, as an app with many kinds of jobs sets them. Each adapter maps it as its
 * library allows (`nameConcurrency`, libs/common.mjs).
 */
const IDLE_CONCURRENCY = 100;
const IDLE_NAME_CONCURRENCY = 4;
/**
 * @typedef {{ workload: 'lanes' | 'sweep', lanes: number, workers: number, producers: number, rate: number,
 *     everyS: number, handler: string, concurrency: number, nameConcurrency: number }} LanesShape
 */
/** @type {LanesShape} The lanes' run (runLanes()) */
const LANES_SHAPE = {
    workload: 'lanes', lanes: LANE_COUNT, workers: LANE_WORKERS, producers: LANE_PRODUCERS, rate: LANE_RATE,
    everyS: LANE_EVERY_S, handler: 'realistic', concurrency: IDLE_CONCURRENCY, nameConcurrency: IDLE_NAME_CONCURRENCY,
};
/**
 * The PostgreSQL servers' max_connections: the checks run the libraries in parallel on one, and BullMQ's idle processes
 * on PostgreSQL hold 3 connections per name: the worker 2 (a worker per name, its pool of 1 and its LISTEN connection),
 * the producer 1 (a queue per name, its pool of 1)
 */
const PG_CONNECTIONS = 4000;
const tmp = mkdtempSync(join(tmpdir(), 'sqlane-compare-'));
/** @type {(() => void)[]} */
const cleanups = [];

/**
 * The environment of the processes that run the libraries: PATH and NODE_*, and HOME in the temporary directory of the
 * run. The libraries get their servers as arguments, so no other variable reaches them (no PG*, no DBOS__*, no
 * credentials of this shell), and no default credential path of the user (~/.npmrc, ~/.aws).
 * @returns {Record<string, string>}
 */
function minimalEnv() {
    // oxlint-disable-next-line node/no-process-env -- the one place that reads it, to pass on a part
    const env = /** @type {Record<string, string>} */ (process.env);

    return {
        ...Object.fromEntries(Object.entries(env).filter(([key]) => key === 'PATH' || key.startsWith('NODE_'))),
        HOME: tmp,
    };
}

/**
 * @param {string} command
 * @param {string[]} commandArgs
 * @param {{ log?: string }} [options] log: the output goes to this file.
 * @returns {import('node:child_process').ChildProcess}
 */
function start(command, commandArgs, { log } = {}) {
    const child = spawn(command, commandArgs, {
        stdio: log ? ['ignore', 'pipe', 'pipe'] : 'inherit',
        env: minimalEnv(),
    });

    if (log) {
        /** @type {Buffer[]} */
        const chunks = [];

        child.stdout?.on('data', chunk => chunks.push(chunk));
        child.stderr?.on('data', chunk => chunks.push(chunk));
        child.on('exit', () => writeFileSync(log, Buffer.concat(chunks)));
    }

    return child;
}

/**
 * @param {import('node:child_process').ChildProcess} child
 * @returns {Promise<number | null>}
 */
function exited(child) {
    // Killed by a signal: no exit code, and its `exit` already came
    if (child.exitCode !== null || child.signalCode !== null) {
        return Promise.resolve(child.exitCode);
    }

    return new Promise((resolve) => {
        child.on('exit', resolve);
    });
}

/**
 * The delay that netem adds on the loopback interface (bench/run_linux.sh vs-other-libs: `tc qdisc add dev lo root
 * netem delay 0.5ms`), from `tc qdisc show dev lo`. A packet goes through the loopback's queue once, so a round trip
 * between a client and its database costs twice the delay.
 * @returns {{ oneWayMs: number, roundTripMs: number, qdisc: string } | null} null: macOS (no netem), or no delay.
 */
function loopbackDelay() {
    if (!LINUX) {
        return null;
    }

    for (const tc of ['tc', '/usr/sbin/tc', '/sbin/tc']) {
        let qdisc;

        try {
            qdisc = execFileSync(tc, ['qdisc', 'show', 'dev', 'lo'], { encoding: 'utf8' }).trim();
        } catch {
            continue;
        }

        const match = /\bnetem\b.*?\bdelay ([\d.]+)(us|ms|s)\b/u.exec(qdisc);

        if (!match) {
            return null;
        }

        const oneWayMs = Number(match[1]) * { us: 0.001, ms: 1, s: 1000 }[/** @type {'us' | 'ms' | 's'} */ (match[2])];

        return { oneWayMs, roundTripMs: 2 * oneWayMs, qdisc };
    }

    return null;
}

/** @type {string | null} An initialized data directory that each PostgreSQL server clones */
let template = null;

/**
 * Starts PostgreSQL with pg_stat_statements (bench/lib/servers.mjs), stopped at the end of the run.
 * @param {number} port
 * @returns {Promise<Server>}
 */
async function postgresServer(port) {
    template ??= postgresTemplate({ bin: PG_BIN, dir: tmp });

    const server = await startPostgres({ bin: PG_BIN, port, dir: tmp, template, connections: PG_CONNECTIONS });

    cleanups.push(() => server.kill());

    // A new database is a copy of template1
    for (const database of ['template1', 'postgres']) {
        const url = new URL(server.url);

        url.pathname = `/${database}`;
        await settleCatalogs(String(url));
    }

    return {
        url: server.url, pid: server.pid, restart: () => /** @type {() => Promise<void>} */ (server.restart)(),
        stop: () => server.stop(),
    };
}

/**
 * Starts Redis for BullMQ (bench/lib/servers.mjs): the append-only file synced every second, no snapshots; and a
 * PostgreSQL for the business table.
 * @param {number} port
 * @param {number} businessPort
 * @returns {Promise<Server>}
 */
async function redisServer(port, businessPort) {
    const redis = startRedis({ bin: REDIS_BIN, port, dir: tmp });
    /** @type {Promise<{ stop: () => Promise<void> }>[]} */
    const starts = [redis, postgresServer(businessPort)];
    const [server, business] = /** @type {[Awaited<typeof redis>, Server]} */ (await allStarted(starts));

    cleanups.push(() => server.kill());

    return {
        url: server.url,
        pid: server.pid,
        business,
        restart: () => /** @type {() => Promise<void>} */ (server.restart)(),
        stop: async () => {
            await server.stop();
            await business.stop();
        },
    };
}

/**
 * Analyzes, then vacuums and freezes, the system catalogs of a database, so that autovacuum finds little to do in them
 * in a window: else it analyzes the catalogs that a new database or a migration changed, then vacuums the dead rows of
 * that analysis, and after the window's CHECKPOINT each page it changes writes a full page to the WAL: about 260 KB a
 * minute on an idle server. About 50 KB stay in the first window of a new server: autovacuum analyzes pg_statistic of
 * template1 once. The queue's tables are left as they are.
 * @param {string} url the database's
 * @returns {Promise<void>}
 */
async function settleCatalogs(url) {
    const client = new Client({ connectionString: url });

    await client.connect();

    try {
        const { rows } = await client.query(`
            SELECT format('%I.%I', n.nspname, c.relname) AS name
            FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'pg_catalog' AND c.relkind = 'r'`);
        const catalogs = rows.map(row => row.name).join(', ');

        await client.query(`ANALYZE ${catalogs}`);
        await client.query(`VACUUM (FREEZE) ${catalogs}`);
    } finally {
        await client.end();
    }
}

/**
 * @param {string} adminUrl
 * @param {string} database
 * @returns {Promise<string>} The URL of a new, empty database of the server.
 */
async function freshDatabase(adminUrl, database) {
    const url = new URL(adminUrl);

    await adminQuery(adminUrl, `DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await adminQuery(adminUrl, `CREATE DATABASE ${database}`);
    url.pathname = `/${database}`;

    return url.toString();
}

/**
 * The statements of the queue: those of the window, without the benchmark's own business work. Each job of the
 * producer (perf.mjs) is a business transaction on the queue's database: BEGIN, INSERT INTO orders, the library's
 * enqueue (or none: then the library enqueues after the COMMIT), COMMIT. The INSERT statements are those that name the
 * business table `orders`, which no library touches; each came with one BEGIN and one COMMIT of the producer, so the
 * business work is 3 statements per INSERT (pg_stat_statements counts BEGIN and COMMIT: track_utility is on by
 * default). Any other statement is the queue's: its enqueue in the transaction, its own transactions, its worker. On
 * BullMQ's Redis lane, the PostgreSQL holds the business table only, and its queue statements come out at 0.
 * @param {{ query: string, calls: number }[]} byStatement the statements of the window
 * @returns {{ statements: number, businessStatements: number, queueStatements: number }}
 */
function queueStatements(byStatement) {
    const callsOf = (/** @type {RegExp} */ pattern) => sum(
        byStatement.filter(({ query }) => pattern.test(query)).map(({ calls }) => calls),
    );
    const statements = sum(byStatement.map(({ calls }) => calls));
    const inserts = callsOf(/\borders\b/iu);

    // A transaction that straddles the reset loses its BEGIN: 1 at most
    if (callsOf(/^\s*(?:begin|start transaction)\b/iu) < inserts - 1 || callsOf(/^\s*commit\b/iu) < inserts - 1) {
        process.stderr.write(`warning: fewer BEGINs or COMMITs than business INSERT statements (${inserts}): queueStatements `
            + 'subtracts statements that did not run\n');
    }

    return { statements, businessStatements: 3 * inserts, queueStatements: statements - (3 * inserts) };
}

/**
 * The statements of a PostgreSQL database since the last reset (queueStatements()), and its connections: the
 * backends of the database at the reading, of every process (a worker, a producer and its business transactions) and
 * any autovacuum worker on it. measureWorkload() counts the worker's and the producer's apart (connectionsOf()).
 * @param {string} adminUrl
 * @param {string} database
 * @param {{ reset?: boolean }} [options] reset: then clear the statements of this database.
 * @returns {Promise<{ statements: number, businessStatements: number, queueStatements: number, connections: number }>}
 */
async function postgresStats(adminUrl, database, { reset = false } = {}) {
    const admin = new Client({ connectionString: adminUrl });

    await admin.connect();

    try {
        const { rows } = await admin.query(`
            SELECT s.query, sum(s.calls)::bigint AS calls
            FROM pg_stat_statements s JOIN pg_database d ON d.oid = s.dbid
            WHERE d.datname = $1
            GROUP BY s.query`, [database]);
        const { rows: [{ connections }] } = await admin.query(
            'SELECT count(*)::integer AS connections FROM pg_stat_activity WHERE datname = $1', [database],
        );

        if (reset) {
            // Only this database's: the admin connection works from another one
            await admin.query(`
                SELECT pg_stat_statements_reset(0, (SELECT oid FROM pg_database WHERE datname = $1), 0)
            `, [database]);
        }

        return {
            ...queueStatements(rows.map(row => ({ query: String(row.query), calls: Number(row.calls) }))),
            connections,
        };
    } finally {
        await admin.end();
    }
}

/**
 * @param {string} url
 * @returns {Promise<Record<string, number>>} The calls of each command since the start of the Redis server
 *     (`INFO commandstats`), those that its Lua scripts call included.
 */
async function redisCommandStats(url) {
    const { stdout } = await execFileAsync(join(REDIS_BIN, 'redis-cli'), ['-u', url, 'INFO', 'commandstats'], {
        encoding: 'utf8',
    });

    return Object.fromEntries([...stdout.matchAll(/^cmdstat_(\S+):calls=(\d+)/gmu)].map(match => [
        match[1], Number(match[2]),
    ]));
}

/**
 * The Redis commands of a window: those of the queue. The reading counts a command once it has run, so the first
 * reading's INFO is in the second, and the second's is in neither: the measuring costs 1 INFO.
 * @param {Record<string, number>} before
 * @param {Record<string, number>} after
 * @returns {{ redisCommands: number, redisByCommand: Record<string, number> }} redisByCommand: the calls of each
 *     command, those of the Lua scripts (EVALSHA) included.
 */
function redisDelta(before, after) {
    /** @type {Record<string, number>} */
    const redisByCommand = {};

    for (const [command, calls] of Object.entries(after)) {
        const count = calls - (before[command] ?? 0) - (command === 'info' ? 1 : 0);

        if (count > 0) {
            redisByCommand[command] = count;
        }
    }

    return { redisCommands: sum(Object.values(redisByCommand)), redisByCommand };
}

/**
 * The TCP connections of a process to a server port, from the process's side: its sockets, not the server's view, so a
 * worker's and a producer's connections to one database count apart, and Redis's too. Linux: the socket inodes of
 * /proc/<pid>/fd in the established entries of /proc/<pid>/net/tcp and tcp6; macOS: lsof.
 * @param {number} pid
 * @param {number} port the server's
 * @returns {Promise<number>} 0 for a process that exited
 */
async function connectionsOf(pid, port) {
    if (!LINUX) {
        try {
            const { stdout } = await execFileAsync('lsof', [
                '-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:ESTABLISHED', '-Fn',
            ], { encoding: 'utf8' });

            // n127.0.0.1:61234->127.0.0.1:55500
            return stdout.split('\n').filter(line => /^n.*->.*:(\d+)$/u.exec(line)?.[1] === String(port)).length;
        } catch {
            // lsof exits with 1 when it finds none
            return 0;
        }
    }

    const inodes = await socketInodes(pid);

    if (!inodes) {
        return 0;
    }

    let count = 0;

    for (const table of ['tcp', 'tcp6']) {
        const text = await readFile(`/proc/${pid}/net/${table}`, 'utf8').catch(() => '');

        // sl local_address rem_address st … inode: the remote port in hex, 01 ESTABLISHED
        for (const fields of text.split('\n').slice(1).map(line => line.trim().split(/\s+/u))) {
            if (fields[3] === '01' && Number.parseInt(fields[2]?.split(':')[1] ?? '', 16) === port
                && inodes.has(fields[9])) {
                count++;
            }
        }
    }

    return count;
}

/**
 * @param {number} pid
 * @returns {Promise<Set<string> | null>} the inodes of the process's sockets (Linux: /proc/<pid>/fd); null for a
 *     process that exited
 */
async function socketInodes(pid) {
    /** @type {Set<string>} */
    const inodes = new Set();

    try {
        for (const fd of await readdir(`/proc/${pid}/fd`)) {
            const inode = /^socket:\[(\d+)\]$/u.exec(await readlink(`/proc/${pid}/fd/${fd}`).catch(() => ''))?.[1];

            if (inode) {
                inodes.add(inode);
            }
        }
    } catch {
        return null;
    }

    return inodes;
}

/** @typedef {{ sent: number, received: number }} Bytes */

/**
 * The bytes of each established TCP connection to the ports, by the inode of its socket: tcp_info's bytes_sent and
 * bytes_received (`ss -tie`), TCP's payload without its headers. Linux.
 * @param {number[]} ports
 * @returns {Promise<Map<string, Bytes> | null>} null without ss
 */
async function tcpBytes(ports) {
    const filter = ports.flatMap((port, index) => [...index ? ['or'] : [], 'dport', '=', `:${port}`]);
    const { stdout } = await execFileAsync('ss', ['-tinHe', 'state', 'established', '(', ...filter, ')'], {
        encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    }).catch(() => ({ stdout: null }));

    // No ss (iproute2): no network fields
    if (stdout === null) {
        return null;
    }

    /** @type {Map<string, Bytes>} */
    const sockets = new Map();

    // A socket per line, its tcp_info on the indented line after it
    for (const entry of stdout.split(/\n(?!\s)/u)) {
        const inode = /\bino:(\d+)/u.exec(entry)?.[1];

        if (inode) {
            sockets.set(inode, {
                sent: Number(/\bbytes_sent:(\d+)/u.exec(entry)?.[1] ?? 0),
                received: Number(/\bbytes_received:(\d+)/u.exec(entry)?.[1] ?? 0),
            });
        }
    }

    return sockets;
}

/**
 * @param {Record<string, number | undefined>} pids a process per role
 * @param {number[]} ports the servers'
 * @returns {Promise<Record<string, Map<string, Bytes> | null> | null>} the bytes of each connection of each process to
 *     the ports (tcpBytes()), null for a process that exited; null off Linux, or without ss
 */
async function networkReading(pids, ports) {
    if (!LINUX) {
        return null;
    }

    const roles = Object.keys(pids);
    const [sockets, ...inodes] = await Promise.all([
        tcpBytes(ports),
        ...roles.map(role => (pids[role] ? socketInodes(/** @type {number} */ (pids[role])) : null)),
    ]);

    if (!sockets) {
        return null;
    }

    /**
     * @param {Set<string> | null} own a process's socket inodes
     * @returns {Map<string, Bytes> | null} its connections to the ports; null for an exited process, not a reading of 0
     */
    const bytesOf = (own) => {
        if (!own) {
            return null;
        }

        return new Map([...own].flatMap((inode) => {
            const bytes = sockets.get(inode);

            return bytes ? [[inode, bytes]] : [];
        }));
    };

    return Object.fromEntries(roles.map((role, index) => [role, bytesOf(inodes[index])]));
}

/**
 * The bytes of a process's connections in a window: a connection opened in it counts from zero; one that closed in it
 * is lost, as a process's counters (see docs/contributing/benchmarks.md, pitfall 5).
 * @param {Record<string, Map<string, Bytes> | null> | null} before
 * @param {Record<string, Map<string, Bytes> | null> | null} after
 * @param {string} role
 * @returns {Record<string, number>} `<role>SentBytes` and `<role>ReceivedBytes`; none off Linux
 */
function networkDelta(before, after, role) {
    const first = before?.[role];
    const last = after?.[role];

    if (!first || !last) {
        return {};
    }

    let sent = 0;
    let received = 0;

    for (const [inode, bytes] of last) {
        sent += bytes.sent - (first.get(inode)?.sent ?? 0);
        received += bytes.received - (first.get(inode)?.received ?? 0);
    }

    return { [`${role}SentBytes`]: sent, [`${role}ReceivedBytes`]: received };
}

/**
 * @param {string} url
 * @param {string} sql
 * @param {unknown[]} [values]
 * @returns {Promise<any>} the first column of the first row
 */
async function queryValue(url, sql, values = []) {
    const client = new Client({ connectionString: url });

    await client.connect();

    try {
        const { rows: [row] } = await client.query(sql, values);

        return Object.values(row)[0];
    } finally {
        await client.end();
    }
}

/**
 * @param {string} url a Redis server's
 * @param {string} section of INFO
 * @returns {Promise<Record<string, string>>} its fields
 */
async function redisInfo(url, section) {
    const { stdout } = await execFileAsync(join(REDIS_BIN, 'redis-cli'), ['-u', url, 'INFO', section], {
        encoding: 'utf8',
    });

    return Object.fromEntries([...stdout.matchAll(/^(\w+):(.*?)\r?$/gmu)].map(match => [match[1], match[2]]));
}

/** @typedef {{ wal: number, aof?: { size: number, rewrites: string } }} WriteLog */

/**
 * The write log of a lane's servers: the WAL insert position of its PostgreSQL (of the business table, on a Redis
 * lane), and the append-only file of its Redis.
 * @param {string} sqlUrl
 * @param {string | null} redisUrl
 * @returns {Promise<WriteLog>}
 */
async function writeLogReading(sqlUrl, redisUrl) {
    const [lsn, persistence] = await Promise.all([
        queryValue(sqlUrl, 'SELECT pg_current_wal_insert_lsn()::text'),
        redisUrl ? redisInfo(redisUrl, 'persistence') : null,
    ]);
    const [high, low] = String(lsn).split('/').map(part => Number.parseInt(part, 16));

    return {
        wal: (high * 2 ** 32) + low,
        ...persistence && {
            aof: {
                size: Number(persistence.aof_current_size),
                // A rewrite in the window, or one going on: its size is not what the window appended
                rewrites: `${persistence.aof_rewrites}/${persistence.aof_rewrite_in_progress}`,
            },
        },
    };
}

/**
 * @param {WriteLog} before
 * @param {WriteLog} after
 * @returns {{ walBytes: number, aofBytes?: number | null }} the bytes the window wrote to the WAL, of every database
 *     of the server and autovacuum included, and appended to Redis's file: null after a rewrite
 */
function writeLogDelta(before, after) {
    return {
        walBytes: after.wal - before.wal,
        ...before.aof && after.aof && {
            aofBytes: before.aof.rewrites === after.aof.rewrites && before.aof.rewrites.endsWith('/0')
                ? after.aof.size - before.aof.size
                : null,
        },
    };
}

/**
 * The rows that the queue's tables updated or deleted: each leaves a dead row version for vacuum; the business table
 * left out. PostgreSQL's statistics: a busy backend reports its counts at most once a second, an idle one up to 10 s
 * later. At the steady load, both readings of a window miss about as many, and the difference holds; at the end of the
 * throughput's backlog, the last second would be missing: that run does not count them.
 * @param {string} databaseUrl
 * @returns {Promise<number>}
 */
async function rowChanges(databaseUrl) {
    return Number(await queryValue(databaseUrl, `
        SELECT coalesce(sum(n_tup_upd + n_tup_del), 0)::bigint FROM pg_stat_user_tables WHERE relname <> 'orders'`));
}

/**
 * @param {Server} server the lane's
 * @param {string} database
 * @returns {Promise<number>} the bytes of the queue's storage: on PostgreSQL, the files of the database; on Redis,
 *     its memory (`used_memory`)
 */
async function storageOf(server, database) {
    return server.business
        ? Number((await redisInfo(server.url, 'memory')).used_memory)
        : Number(await queryValue(server.url, 'SELECT pg_database_size($1)', [database]));
}

/**
 * @param {string} adminUrl
 * @param {string} database
 * @returns {Promise<Record<string, string>>} The backends of the connections to the database: label: pid.
 */
async function backends(adminUrl, database) {
    const admin = new Client({ connectionString: adminUrl });

    await admin.connect();

    const { rows } = await admin.query('SELECT pid FROM pg_stat_activity WHERE datname = $1', [database]);

    await admin.end();

    return Object.fromEntries(rows.map(row => [`backend${row.pid}`, String(row.pid)]));
}

/**
 * The instructions of a database's backends in a window. A backend that started in it counts from zero; one that
 * ended in it is lost, as with a whole server (the pools keep their connections).
 * @param {Record<string, any>} before
 * @param {Record<string, any>} after
 * @param {string[]} labels the backends at the end
 * @returns {{ instructions: number, cycles: number, cpuSeconds: number }}
 */
function backendDelta(before, after, labels) {
    const zero = { instructions: 0, cycles: 0, cpuSeconds: 0 };
    const deltas = labels.filter(label => after[label]?.instructions > 0)
        .map(label => difference(before[label] ?? zero, after[label]));

    return {
        instructions: sum(deltas.map(entry => entry.instructions)),
        cycles: sum(deltas.map(entry => entry.cycles)),
        cpuSeconds: sum(deltas.map(entry => entry.cpuSeconds)),
    };
}

/**
 * @param {Record<string, any>} before
 * @param {Record<string, any>} after
 * @param {string} role
 * @returns {{ instructions: number, cycles: number, cpuSeconds: number }}
 */
function delta(before, after, role) {
    // PostgreSQL: the backends of the connections only, not autovacuum or the checkpointer, which earlier runs feed
    const backend = role === 'db' && after.db.byCommand?.backend;

    if (backend) {
        const [instructions, cycles, cpuSeconds] = backend;
        const [instructionsBefore, cyclesBefore, cpuBefore] = before.db.byCommand?.backend ?? [0, 0, 0];

        return {
            instructions: instructions - instructionsBefore,
            cycles: cycles - cyclesBefore,
            cpuSeconds: cpuSeconds - cpuBefore,
        };
    }

    return difference(before[role], after[role]);
}

/**
 * @typedef {{ url: string, pid: number, business?: Server, restart?: () => Promise<void>, stop: () => Promise<void> }}
 *     Server A database server. Redis: its PostgreSQL for the business table in `business`; stop() stops both,
 *     restart() restarts Redis only.
 */

/**
 * @typedef {{ library: string, database: 'postgres' | 'redis' }} Lane A library on one of its databases.
 */

/**
 * @param {string[]} libraries
 * @returns {Promise<Lane[]>} A lane per library and PostgreSQL or Redis among the databases that its adapter lists.
 */
async function lanesOf(libraries) {
    /** @type {Lane[]} */
    const lanes = [];

    for (const library of libraries) {
        const { adapter } = /** @type {{ adapter: import('./libs/common.mjs').Adapter }} */ (
            await import(`./libs/${library.replaceAll('-', '_')}.mjs`)
        );

        for (const database of adapter.databases) {
            if (PERF_DATABASES.has(database)) {
                lanes.push({ library, database: /** @type {Lane['database']} */ (database) });
            }
        }
    }

    return lanes;
}

/**
 * @param {Lane[]} lanes
 * @param {number} pgPort the first port of PostgreSQL
 * @param {number} redisPort the first port of Redis
 * @returns {Promise<Server[]>} A server per lane; Redis with a PostgreSQL for the business table.
 */
function laneServers(lanes, pgPort, redisPort) {
    return allStarted(lanes.map(({ database }, index) => (
        database === 'redis' ? redisServer(redisPort + index, pgPort + index) : postgresServer(pgPort + index)
    )));
}

/**
 * Waits for every start. On a failure, stops the servers that started, then throws its error: Promise.all would throw
 * at once, and the servers still starting would start after the run's cleanup, and run on.
 * @template {{ stop: () => Promise<void> }} T
 * @param {Promise<T>[]} starts
 * @returns {Promise<T[]>}
 */
async function allStarted(starts) {
    const settled = await Promise.allSettled(starts);
    const failed = settled.find(result => result.status === 'rejected');

    if (failed) {
        await Promise.allSettled(settled.flatMap(result => (result.status === 'fulfilled' ? [result.value.stop()] : [])));

        throw failed.reason;
    }

    return settled.map(result => /** @type {PromiseFulfilledResult<T>} */ (result).value);
}

/**
 * One workload of one library: prepareWorkload(), measure(), finishWorkload().
 * @param {Parameters<typeof prepareWorkload>[0]} workload
 * @returns {Promise<Record<string, any>>}
 */
async function runWorkload(workload) {
    const run = await prepareWorkload(workload);

    try {
        return await measure(run);
    } finally {
        await finishWorkload(run);
    }
}

/**
 * The database and the setup of one workload of one library.
 * @param {{ library: string, workload: string, names: number, server: Server, dialect?: string, schedules?: number,
 *     processes?: number, cron?: string, start?: Barrier, phase?: string, measureS?: number, backlog?: number,
 *     rate?: number, handler?: string, concurrency?: number, warmupS?: number, analyzeLeadS?: number,
 *     burst?: number, jobMs?: number, reportEvery?: number, backlogPerName?: number, nameConcurrency?: number }}
 *     args
 *     cron: the schedules' cron; start: the runs that start their windows together; phase: a suffix of its database;
 *     measureS: the window, MEASURE_S by default; backlog: the jobs that the setup enqueues (the throughput); rate:
 *     the producer's, RATE by default (0 idle); handler: what a job does (perf.mjs `--handler`); concurrency: the
 *     worker's slots; warmupS: the warm-up, WARMUP_S by default; analyzeLeadS: when set, a VACUUM ANALYZE of the
 *     database that long before the window; burst: the noisy neighbor's jobs, which the setup enqueues; jobMs: the
 *     resilience runs: the time of each job (0: none), and the journals of perf.mjs; reportEvery: the worker's
 *     reports, in seconds; backlogPerName: the lanes' jobs on every name, which the setup enqueues; nameConcurrency:
 *     the most jobs of a name at once in a worker, of the named workloads.
 * @returns {Promise<Record<string, any>>} What measure() takes.
 */
async function prepareWorkload({
    library, workload, names, server, dialect, schedules = 0, processes = 1, cron: spec, start: barrier, phase = '',
    measureS = MEASURE_S, backlog = 0, rate = workload === 'idle' ? 0 : RATE, handler = 'empty',
    concurrency = NAMED_WORKLOADS.has(workload) ? IDLE_CONCURRENCY : CONCURRENCY, warmupS = WARMUP_S, analyzeLeadS = 0,
    burst = 0, jobMs, reportEvery = 0, backlogPerName = 0,
    nameConcurrency = NAMED_WORKLOADS.has(workload) ? IDLE_NAME_CONCURRENCY : 0,
}) {
    const cron = workload.startsWith('cron-');
    // A name, and an output directory, per database server too: a stale `ready` would start a window early
    const size = cron ? `${schedules}x${processes}` : names;
    const database = `perf_${library}_${dialect ?? 'postgres'}_${workload}_${size}${phase}`.replaceAll(/[-:]/gu, '_');
    // Redis: the queue there, the business table in PostgreSQL
    const sql = server.business ?? server;
    const businessUrl = await freshDatabase(sql.url, database);

    if (server.business) {
        execFileSync(join(REDIS_BIN, 'redis-cli'), ['-u', server.url, 'FLUSHALL'], { stdio: 'ignore' });
    }

    const url = server.business ? server.url : businessUrl;
    const out = join(tmp, database);
    const common = [
        join(HERE, 'perf.mjs'), '--library', library, '--url', url, '--business-url', businessUrl,
        '--names', String(names), '--out', out,
        // Idle: a producer that sends no jobs (rate 0)
        '--warmup', String(warmupS), '--measure', String(measureS), '--rate', String(rate),
        ...dialect ? ['--dialect', dialect] : [],
        ...cron ? ['--schedules', String(schedules), '--cron', String(spec)] : [],
        ...backlog ? ['--backlog', String(backlog)] : [],
        '--concurrency', String(concurrency),
        ...nameConcurrency ? ['--name-concurrency', String(nameConcurrency)] : [],
        ...burst ? ['--burst', String(burst), '--burst-wait-ms', String(BURST_WAIT_MS)] : [],
        // The run without the burst sends to the same names as the run with it
        ...workload === 'noisy' || workload === 'quiet' ? ['--leave-out-burst-name'] : [],
        ...jobMs === undefined ? [] : ['--journal', '--job-ms', String(jobMs)],
        ...reportEvery ? ['--report-every', String(reportEvery)] : [],
        ...backlogPerName ? ['--backlog-per-name', String(backlogPerName)] : [],
        ...workload === 'lanes' ? ['--even'] : [],
        // The sweep: the backlog of the lanes in turn, as producers would send it
        ...workload === 'sweep' ? ['--interleave'] : [],
        ...PAYLOAD_BYTES[workload] ? ['--payload-bytes', String(PAYLOAD_BYTES[workload])] : [],
        '--handler', handler, '--producers', String(Math.max(1, Math.ceil(rate / LOOP_RATE))),
    ];

    // A repeat reuses the name: no `ready` or report of the run before it
    rmSync(out, { recursive: true, force: true });
    execFileSync('mkdir', ['-p', out]);

    const setup = start(process.execPath, [...common, '--role', 'setup'], { log: join(out, 'setup.log') });
    // The throughput: the storage of the queue before and after the setup fills the backlog
    let empty = 0;

    if (backlog) {
        await untilFile(join(out, 'filling'), setup);

        try {
            empty = await storageOf(server, database);
        } finally {
            // The setup fills, and exits, whether the reading worked or not
            writeFileSync(join(out, 'fill'), '');
        }
    }

    if (await exited(setup) !== 0) {
        throw new Error(`${database}: setup failed: ${readFileSync(join(out, 'setup.log'), 'utf8').slice(-2000)}`);
    }

    return {
        library, workload, names, dialect, url, businessUrl, out, common, db: `${sql.pid}+`, server, database,
        schedules, processes, spec, barrier, backlog, measureS, rate, handler, concurrency, warmupS, analyzeLeadS,
        burst, backlogPerName,
        ...backlog && { queueBytes: await storageOf(server, database) - empty },
    };
}

/**
 * @param {Record<string, any>} run from prepareWorkload()
 * @returns {Promise<Record<string, any>>} The row of the workload.
 */
async function measure(run) {
    const { adapter } = /** @type {{ adapter: import('./libs/common.mjs').Adapter }} */ (
        await import(`./libs/${run.library.replaceAll('-', '_')}.mjs`)
    );

    /** @type {Record<string, (run: Record<string, any>) => Promise<Record<string, any>>>} */
    const measures = { 'cron-fire': measureSchedules, 'throughput': measureThroughput };

    return {
        ...await (measures[run.workload] ?? measureWorkload)(run),
        // Without it, the producer enqueues after the COMMIT: not atomic
        transactional: adapter.transactional,
    };
}

/**
 * @param {Record<string, any>} run from prepareWorkload()
 * @returns {Promise<void>}
 */
async function finishWorkload({ server, database }) {
    // No autovacuum of its tables in the next runs
    await adminQuery((server.business ?? server).url, `DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
}

/**
 * @param {string} adminUrl
 * @param {string} sql
 * @returns {Promise<void>}
 */
async function adminQuery(adminUrl, sql) {
    const admin = new Client({ connectionString: adminUrl });

    await admin.connect();
    await admin.query(sql);
    await admin.end();
}

/**
 * @param {string} file
 * @param {import('node:child_process').ChildProcess} child
 * @param {{ intervalMs?: number, timeoutMs?: number }} [options] how often to look, and for how long at most
 * @returns {Promise<boolean>} the file exists
 */
async function untilFile(file, child, { intervalMs = 50, timeoutMs = Number.POSITIVE_INFINITY } = {}) {
    const deadline = Date.now() + timeoutMs;

    while (!existsSync(file) && child.exitCode === null && Date.now() < deadline) {
        await sleep(intervalMs);
    }

    return existsSync(file);
}

/**
 * Stops the processes of a run, and throws with the log of the one that exited before it was ready.
 * @param {string} database
 * @param {string} out
 * @param {'worker' | 'producer'} role
 * @param {import('node:child_process').ChildProcess[]} children
 * @returns {Promise<never>}
 */
async function notReady(database, out, role, children) {
    for (const child of children) {
        child.kill('SIGKILL');
    }

    // A log is written at its process's exit
    await Promise.all(children.map(child => exited(child)));
    throw new Error(`${database}: the ${role} exited before it was ready: `
        + `${readFileSync(join(out, `${role}.log`), 'utf8').slice(-2000)}`);
}

/**
 * Steady load or idle: a worker, and for steady a producer, with a window of `measureS` after `warmupS`.
 * @param {Record<string, any>} run
 * @returns {Promise<Record<string, any>>}
 */
async function measureWorkload({
    library, workload, names, dialect, out, common, db, server, database, barrier, businessUrl, measureS = MEASURE_S,
    rate = RATE, handler = 'empty', concurrency = CONCURRENCY, warmupS = WARMUP_S, analyzeLeadS = 0, burst = 0,
}) {
    const sql = server.business ?? server;
    const redis = server.business ? server.url : null;
    // The queue's tables: PostgreSQL's, not the business table of a lane on Redis
    const queueTables = redis ? null : businessUrl;
    // The database of a library on Redis: Redis and the PostgreSQL of the business table
    const servers = { db, ...redis && { redis: String(server.pid) } };

    await settleCatalogs(businessUrl);
    await adminQuery(sql.url, 'CHECKPOINT');

    const worker = start(process.execPath, [...common, '--role', 'worker'], { log: join(out, 'worker.log') });

    if (!await untilFile(join(out, 'ready'), worker)) {
        await notReady(database, out, 'worker', [worker]);
    }

    // Idle: the producer holds the library's enqueue side for the names through the window, ready before it starts.
    // It opens after the worker: BullMQ on PostgreSQL opens 1000 connections in each
    const idleProducer = workload === 'idle'
        ? start(process.execPath, [...common, '--role', 'producer'], { log: join(out, 'producer.log') })
        : null;

    if (idleProducer && !await untilFile(join(out, 'producer_ready'), idleProducer)) {
        await notReady(database, out, 'producer', [worker, idleProducer]);
    }

    // The windows of a phase start together; the worker and the idle producer time their warm-up and window from `go`
    await barrier?.arrive();
    writeFileSync(join(out, 'go'), '');

    const goAt = Date.now();

    const producer = idleProducer
        ?? start(process.execPath, [...common, '--role', 'producer'], { log: join(out, 'producer.log') });
    const pids = { ...servers, worker: String(worker.pid), ...producer && { producer: String(producer.pid) } };
    // The connections of the queue: to Redis on its lane, else to the PostgreSQL of the window's database
    const port = Number(new URL(server.url).port);
    /** @returns {Promise<[number, number]>} the connections of the worker and the producer to the queue's server */
    const connections = () => Promise.all([
        connectionsOf(/** @type {number} */ (worker.pid), port),
        producer ? connectionsOf(/** @type {number} */ (producer.pid), port) : 0,
    ]);
    // The traffic of each process to the lane's servers: on Redis, the producer's business transactions too, as on
    // PostgreSQL, where they share the queue's server
    const ports = [port, ...redis ? [Number(new URL(sql.url).port)] : []];
    const network = () => networkReading({ worker: worker.pid, producer: producer?.pid }, ports);

    /** @type {number | null} The VACUUM ANALYZE's time, before the window */
    let analyzeSeconds = null;

    if (analyzeLeadS) {
        await sleep((warmupS - analyzeLeadS) * 1000);

        const analyzeAt = Date.now();

        // On PostgreSQL the queue's tables and the business table; on Redis the business table
        await adminQuery(businessUrl, 'VACUUM ANALYZE');
        analyzeSeconds = (Date.now() - analyzeAt) / 1000;

        if (analyzeSeconds > analyzeLeadS) {
            throw new Error(`${database}: VACUUM ANALYZE took ${analyzeSeconds.toFixed(1)} s, into the window`);
        }
    }

    // The worker's and the producer's windows start warmupS after `go`
    await sleep(Math.max(0, goAt + (warmupS * 1000) - Date.now()));

    // Without blocking the other lanes; the window is the time between the two readings
    // Before the counters: these readings open connections to the database, whose backends it would count
    const [networkBefore, logBefore, changesBefore] = await Promise.all([
        network(), writeLogReading(sql.url, redis), queueTables ? rowChanges(queueTables) : null,
    ]);
    const before = await countersAsync(pids);
    const startedAt = Date.now();

    await postgresStats(sql.url, database, { reset: true });

    const redisBefore = redis ? await redisCommandStats(redis) : null;
    const connectedFirst = await connections();

    await sleep((measureS * 1000) - (Date.now() - startedAt));

    const after = await countersAsync(pids);
    const seconds = (Date.now() - startedAt) / 1000;
    // With the counters: the processes exit after the window
    const networkAfter = await network();
    const stats = await postgresStats(sql.url, database);
    const commands = redis && redisDelta(/** @type {Record<string, number>} */ (redisBefore),
        await redisCommandStats(redis));
    // After the statements and the commands: these readings query the window's database and Redis
    const [logAfter, changesAfter] = await Promise.all([
        writeLogReading(sql.url, redis), queueTables ? rowChanges(queueTables) : null,
    ]);
    const connectedLast = await connections();

    // The last reading: the worker and the producer stop
    writeFileSync(join(out, 'stop'), '');
    await Promise.all([exited(worker), producer && exited(producer)]);

    const result = readJson(join(out, 'worker.json'));
    const produced = producer ? readJson(join(out, 'producer.json')) : null;

    // A process that died in the window counts nothing: its row would look cheap
    for (const [role, written] of /** @type {const} */ ([['worker', result], ['producer', producer ? produced : true]])) {
        if (!written) {
            throw new Error(`${database}: the ${role} wrote no result: ${readFileSync(join(out, `${role}.log`), 'utf8')
                .slice(-2000)}`);
        }
    }

    return {
        library, workload, names, dialect: dialect ?? 'postgres', seconds,
        ...NAMED_WORKLOADS.has(workload) && { concurrency, nameConcurrency: IDLE_NAME_CONCURRENCY },
        ...burst && { burst, burstWaitMs: BURST_WAIT_MS },
        ...workload.startsWith('load-') && { rate, handler, concurrency, warmupSeconds: warmupS, analyzeSeconds },
        ...PAYLOAD_BYTES[workload] && { payloadBytes: PAYLOAD_BYTES[workload] },
        ...result,
        // With a load: the worker ran the jobs of its window, 95% at least; else its cost per job is not a cost per job
        ...workload !== 'idle' && { keptUp: (result?.completed ?? 0) >= 0.95 * rate * measureS },
        // Redis: the statements of the business table's PostgreSQL
        ...stats,
        ...commands,
        // The most of two readings, at the start and the end of the window; the producer's without the connections
        // of its business transactions
        // The worker's without those of the realistic job's queries
        workerConnections: Math.max(connectedFirst[0], connectedLast[0])
            - (redis ? 0 : result?.businessConnections ?? 0),
        ...producer && {
            producerConnections: Math.max(connectedFirst[1], connectedLast[1])
                - (redis ? 0 : produced?.businessConnections ?? 0),
            // The time of each enqueue call: in the caller's transaction, or after its COMMIT (transactional: false)
            ...workload !== 'idle' && {
                enqueued: produced?.enqueued ?? null,
                enqueueP50Ms: produced?.enqueueP50Ms ?? null,
                enqueueP99Ms: produced?.enqueueP99Ms ?? null,
            },
        },
        ...networkDelta(networkBefore, networkAfter, 'worker'),
        ...producer && networkDelta(networkBefore, networkAfter, 'producer'),
        ...writeLogDelta(logBefore, logAfter),
        ...changesBefore !== null && { rowChanges: Number(changesAfter) - changesBefore },
        worker: delta(before, after, 'worker'),
        ...producer && { producer: delta(before, after, 'producer') },
        db: databaseDelta(before, after, Boolean(redis)),
    };
}

/**
 * @param {Record<string, any>} before
 * @param {Record<string, any>} after
 * @param {boolean} redis the library is on Redis: its database is Redis and the PostgreSQL of the business table
 * @returns {{ instructions: number, cycles: number, cpuSeconds: number }}
 */
function databaseDelta(before, after, redis) {
    const relational = delta(before, after, 'db');
    const memory = redis ? delta(before, after, 'redis') : { instructions: 0, cycles: 0, cpuSeconds: 0 };

    return {
        instructions: relational.instructions + memory.instructions,
        cycles: relational.cycles + memory.cycles,
        cpuSeconds: relational.cpuSeconds + memory.cpuSeconds,
    };
}

/**
 * The throughput of one lane: the setup filled a backlog of jobs of one name (prepareWorkload()); one worker runs
 * them, alone on the machine. The window starts at its first completion and lasts THROUGHPUT_WINDOW_S, or until the
 * backlog is empty: then `drained`, and the rate is a lower bound. The counters, the statements and the Redis
 * commands cover the same window, read as the worker reports its start and its end.
 * @param {Record<string, any>} run
 * @returns {Promise<Record<string, any>>}
 */
async function measureThroughput({
    library, workload, names, dialect, out, common, db, server, database, backlog, businessUrl, queueBytes,
}) {
    const sql = server.business ?? server;
    const redis = server.business ? server.url : null;
    const fill = readJson(join(out, 'setup.json'));

    await settleCatalogs(businessUrl);
    await adminQuery(sql.url, 'CHECKPOINT');

    const worker = start(process.execPath, [...common, '--role', 'worker'], { log: join(out, 'worker.log') });
    const pids = { db, ...redis && { redis: String(server.pid) }, worker: String(worker.pid) };

    // Polled often: the window is the worker's, and the counters should start with it
    if (!await untilFile(join(out, 'first'), worker, { intervalMs: 5, timeoutMs: FIRST_JOB_TIMEOUT_MS })) {
        worker.kill('SIGKILL');
        // Its log is written at its exit
        await exited(worker);
        throw new Error(`${database}: no job completed within ${FIRST_JOB_TIMEOUT_MS / 1000} s: `
            + `${readFileSync(join(out, 'worker.log'), 'utf8').slice(-2000)}`);
    }

    // The counters first: the window starts at the first completion. The write log's reading after them opens one
    // connection, a cost next to nothing over the backlog's jobs
    const before = await countersAsync(pids);
    const network = () => networkReading({ worker: worker.pid }, [Number(new URL(server.url).port)]);
    const [networkBefore, logBefore] = await Promise.all([network(), writeLogReading(sql.url, redis)]);

    await postgresStats(sql.url, database, { reset: true });

    const redisBefore = redis ? await redisCommandStats(redis) : null;

    await untilFile(join(out, 'worker.json'), worker, { intervalMs: 5 });

    const after = await countersAsync(pids);
    const networkAfter = await network();
    const stats = await postgresStats(sql.url, database);
    const commands = redis && redisDelta(/** @type {Record<string, number>} */ (redisBefore),
        await redisCommandStats(redis));
    // After the commands: this reading queries Redis
    const logAfter = await writeLogReading(sql.url, redis);

    worker.kill('SIGUSR2');
    await exited(worker);

    const result = readJson(join(out, 'worker.json'));

    if (!result) {
        throw new Error(`${database}: the worker wrote no result: ${readFileSync(join(out, 'worker.log'), 'utf8')
            .slice(-2000)}`);
    }

    return {
        library, workload, names, dialect: dialect ?? 'postgres', backlog, concurrency: CONCURRENCY,
        ...result,
        jobsPerSecond: result.completed / result.seconds,
        // How the setup filled the backlog: bulk, the library's bulk enqueue
        fillSeconds: fill?.fillSeconds, bulk: fill?.bulk,
        // The storage that the backlog took: PostgreSQL's files, or Redis's memory
        queueBytes,
        ...stats,
        ...commands,
        ...networkDelta(networkBefore, networkAfter, 'worker'),
        ...writeLogDelta(logBefore, logAfter),
        worker: delta(before, after, 'worker'),
        db: databaseDelta(before, after, Boolean(redis)),
    };
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
const sleepUntil = ms => sleep(Math.max(0, ms - Date.now()));

/**
 * @typedef {{ arrive: () => Promise<number>, leave: () => void }} Barrier Each run arrives once its workers are ready,
 *     or leaves when it fails before. arrive() resolves to the time when the last one arrived.
 */

/**
 * @param {number} count
 * @returns {() => Barrier} a barrier for each of count runs
 */
function barrierOf(count) {
    let waiting = count;
    /** @type {PromiseWithResolvers<number>} */
    const { promise: all, resolve: release } = Promise.withResolvers();

    return () => {
        let done = false;
        const leave = () => {
            if (!done) {
                done = true;
                waiting--;

                if (waiting === 0) {
                    release(Date.now());
                }
            }
        };

        return {
            arrive: () => {
                leave();

                return all;
            },
            leave,
        };
    };
}

/**
 * The schedules: `processes` workers with the schedules of one job name, in a database of its own. The runs start
 * together: the first slot comes CRON_WARMUP_S or more after the start; the CPU window is one period, from 30 s after
 * the first slot to 30 s after the second; the jobs of both slots get CRON_LATE_S after the second to start. Each
 * worker notes the scheduled jobs that it started; after they stop, the library's tables give the jobs that it stored.
 * @param {Record<string, any>} run
 * @returns {Promise<Record<string, any>>}
 */
async function measureSchedules({
    library, workload, names, dialect, url, out, common, server, database, schedules, processes, spec, barrier,
}) {
    // PostgreSQL: the backends of the run's database; Redis: the server, which is the run's
    const redis = server.business ? server.url : null;
    /** @returns {Promise<Record<string, string>>} The processes of the database. */
    const databasePids = async () => (redis ? { db: String(server.pid) } : backends(server.url, database));
    const workers = Array.from({ length: processes }, (_, index) => start(process.execPath, [
        ...common, '--role', 'worker', '--index', String(index),
    ], { log: join(out, `worker-${index}.log`) }));

    for (const [index, worker] of workers.entries()) {
        await untilFile(join(out, `ready-${index}`), worker);
    }

    const ready = await barrier.arrive();
    const pids = Object.fromEntries(workers.map((worker, index) => [`worker${index}`, String(worker.pid)]));
    const firstSlot = Math.ceil((ready + (CRON_WARMUP_S * 1000)) / MINUTE_MS) * MINUTE_MS;
    const windowStart = firstSlot + 30_000;
    const seconds = CRON_FIRE_S;
    const windowEnd = windowStart + (seconds * 1000);

    await sleepUntil(windowStart);

    const before = await countersAsync({ ...pids, ...await databasePids() });

    if (!redis) {
        await postgresStats(server.url, database, { reset: true });
    }

    const redisBefore = redis ? await redisCommandStats(redis) : null;

    await sleepUntil(windowEnd);

    const ended = await databasePids();
    const after = await countersAsync({ ...pids, ...ended });
    // Statements and connections: PostgreSQL; commands: Redis
    const stats = redis ? {} : await postgresStats(server.url, database);
    const commands = redis && redisDelta(/** @type {Record<string, number>} */ (redisBefore),
        await redisCommandStats(redis));
    const slots = [firstSlot, firstSlot + MINUTE_MS];

    await sleepUntil(slots[1] + (CRON_LATE_S * 1000));

    for (const worker of workers) {
        worker.kill('SIGUSR2');
    }

    await Promise.all(workers.map(worker => exited(worker)));

    const reports = workers.map((_, index) => (
        /** @type {{ scheduled: [string, number | null, number][] }} */
        (readJson(join(out, `worker-${index}.json`)) ?? { scheduled: [] })
    ));
    const roles = workers.map((_, index) => delta(before, after, `worker${index}`));
    const worker = {
        instructions: sum(roles.map(role => role.instructions)),
        cycles: sum(roles.map(role => role.cycles)),
        cpuSeconds: sum(roles.map(role => role.cpuSeconds)),
    };
    const { adapter } = /** @type {{ adapter: import('./libs/common.mjs').Adapter }} */ (
        await import(`./libs/${library.replaceAll('-', '_')}.mjs`)
    );
    const stored = adapter.scheduledJobs ? await adapter.scheduledJobs(url) : null;

    return {
        library, workload, names, dialect: dialect ?? 'postgres', schedules, processes, cron: spec, seconds, ...stats,
        ...commands,
        ...stored && slotCounts({
            scheduled: reports.flatMap(report => report.scheduled), stored, schedules, slots, windowStart, windowEnd,
        }),
        worker, db: redis ? delta(before, after, 'db') : backendDelta(before, after, Object.keys(ended)),
    };
}

/**
 * @param {number} ms
 * @returns {string}
 */
const iso = ms => new Date(ms).toISOString();

/**
 * @param {(number | null | undefined)[]} values
 * @returns {number | null} The median of the numbers among them.
 */
function median(values) {
    const numbers = /** @type {number[]} */ (values.filter(value => typeof value === 'number'));

    return numbers.length ? percentile(numbers, 0.5) : null;
}

/**
 * Counts the scheduled jobs of the slots: those that the library stored or ran, the duplicates, those that started,
 * and their lag from the slot to the handler start.
 * @param {{ scheduled: [string, number | null, number][], stored: import('./libs/common.mjs').ScheduledJobs,
 *     schedules: number, slots: number[], windowStart: number, windowEnd: number }} run scheduled: key, slot and
 *     start of each job that a handler started.
 * @returns {Record<string, any>}
 */
function slotCounts({ scheduled, stored, schedules, slots, windowStart, windowEnd }) {
    /** @type {Map<string, number>} jobs per key and slot */
    const counts = new Map();
    const add = (/** @type {string} */ key, /** @type {string} */ slot) => {
        counts.set(`${key} ${slot}`, (counts.get(`${key} ${slot}`) ?? 0) + 1);
    };
    let duplicates = 0;

    if (stored.forwarded && stored.filed) {
        // pg-boss: its jobs do not carry the slot. Each key's jobs pair, in order, with the slots whose forwarding job
        // ran: the send-it queue and the job's queue are both first in, first out
        const forwarded = stored.forwarded;
        /** @type {Map<string, [string, number | null, number][]>} */
        const byKey = new Map();

        for (const entry of scheduled.toSorted((a, b) => a[2] - b[2])) {
            const list = byKey.get(entry[0]) ?? [];

            list.push(entry);
            byKey.set(entry[0], list);
        }

        for (const [key, entries] of byKey) {
            for (const [index, entry] of entries.entries()) {
                const slot = forwarded[key]?.[index];

                entry[1] = slot ? Date.parse(slot) : null;
            }
        }

        // A slot filed twice, or more jobs of a key than forwarding jobs that ran
        for (const list of Object.values(stored.filed)) {
            duplicates += list.length - new Set(list).size;
        }

        /** @type {Map<string, number>} */
        const jobsPerKey = new Map();

        for (const [key] of stored.jobs) {
            jobsPerKey.set(key, (jobsPerKey.get(key) ?? 0) + 1);
        }

        for (const [key, count] of jobsPerKey) {
            duplicates += Math.max(0, count - (forwarded[key]?.length ?? 0));
        }

        for (const [key, list] of Object.entries(stored.filed)) {
            for (const slot of new Set(list)) {
                add(key, slot);
            }
        }
    } else {
        // The jobs in the library's tables; Graphile Worker deletes a completed job, so its handler saw it
        for (const [key, slot] of stored.jobs) {
            add(key, String(slot));
        }

        if (stored.deletesCompleted) {
            for (const [key, slot] of scheduled) {
                add(key, iso(/** @type {number} */ (slot)));
            }
        }

        duplicates = sum([...counts.values()].map(count => count - 1));
    }

    const inSlots = scheduled.filter(([, slot]) => slot !== null && slots.includes(slot));
    const lags = inSlots.map(([, slot, startedAt]) => startedAt - /** @type {number} */ (slot));

    return {
        slots: slots.map(iso),
        // Each schedule should add 1 job for each slot
        expected: schedules * slots.length,
        // The slots that the library decided: a job stored or run (pg-boss: an occurrence filed)
        decided: sum(slots.map(slot => [...counts.keys()].filter(id => id.endsWith(` ${iso(slot)}`)).length)),
        // Over all the slots of the run, also those before and after the two
        duplicates,
        started: inSlots.length,
        // The scheduled jobs that started in the CPU window, of any slot: 1000 when the library keeps up
        startedInWindow: scheduled.filter(entry => entry[2] >= windowStart && entry[2] < windowEnd).length,
        // pg-boss: the occurrences that it forwarded as jobs in the CPU window
        ...stored.forwardedAt && {
            forwardedInWindow: stored.forwardedAt.filter(time => time >= windowStart && time < windowEnd).length,
        },
        lagP50Ms: percentile(lags, 0.5),
        lagP99Ms: percentile(lags, 0.99),
        lagMaxMs: lags.length ? Math.max(...lags) : null,
    };
}

/**
 * @param {number[]} values
 * @param {number} fraction
 * @returns {number | null}
 */
function percentile(values, fraction) {
    const sorted = values.toSorted((a, b) => a - b);

    return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))] : null;
}

/**
 * @param {string} file
 * @returns {Record<string, any> | null}
 */
function readJson(file) {
    try {
        return JSON.parse(readFileSync(file, 'utf8'));
    } catch {
        return null;
    }
}

/**
 * @param {number} value
 * @returns {string}
 */
const millions = value => (value / 1e6).toFixed(1);

/**
 * @param {Record<string, any>} row
 * @param {string} role
 * @returns {number} The instructions of the role per job.
 */
const perJob = (row, role) => (row[role] ? row[role].instructions / row.completed : 0);

/**
 * @param {number[]} values
 * @returns {number}
 */
function sum(values) {
    let total = 0;

    for (const value of values) {
        total += value;
    }

    return total;
}

/**
 * @param {Record<string, any>} row
 * @param {number} count the jobs or slots
 * @returns {string} The queue's statements (PostgreSQL) or commands (Redis) per job or slot.
 */
function queueWork(row, count) {
    if (row.dialect === 'redis') {
        return row.redisCommands === undefined ? '—' : `${(row.redisCommands / count).toFixed(2)} Redis commands`;
    }

    return row.queueStatements === undefined ? '—' : (row.queueStatements / count).toFixed(2);
}

/**
 * @param {Record<string, any>[]} runs
 * @returns {string}
 */
function tables(runs) {
    const lines = [];

    lines.push(`Steady load: 20 jobs/s over 1000 job names, each with an INSERT in a transaction. Per job; (timing): phase B, ${TIMING_REPEATS} run(s). Median of ${REPEATS} run(s).\n`);
    lines.push('| Library | Database | Jobs | Instructions (M), worker / producer / db = total | Queue statements | CPU ms | Latency p50 / p99 ms | Enqueue p50 / p99 ms | Connections, worker / producer | Worker peak RSS MB |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');

    for (const row of runs.filter(entry => entry.workload === 'steady')) {
        const roles = ['worker', 'producer', 'db'];
        const instructions = roles.map(role => perJob(row, role));
        const cpu = sum(roles.map(role => row[role]?.cpuSeconds ?? 0)) / row.completed * 1000;
        const total = millions(sum(instructions));
        const library = `${row.library}${row.transactional === false ? ' (enqueue after commit, not atomic)' : ''}${row.timing ? ' (timing)' : ''}`;
        // Behind the load: its cost per job that ran is not a cost per job
        const cost = row.keptUp === false ? `— (${row.completed} of ${Math.round(RATE * row.seconds)} ran)` : `${instructions.map(millions).join(' / ')} = **${total}**`;

        const enqueue = [row.enqueueP50Ms, row.enqueueP99Ms].map(ms => ms?.toFixed(2) ?? '—').join(' / ');
        const rss = row.workerPeakRssMB?.toFixed(0) ?? '—';

        lines.push(`| ${library} | ${row.dialect} | ${row.completed} | ${cost} | ${queueWork(row, row.completed)} | ${cpu.toFixed(1)} | ${row.latencyP50Ms} / ${row.latencyP99Ms} | ${enqueue} | ${row.workerConnections ?? '—'} / ${row.producerConnections ?? '—'} | ${rss} |`);
    }

    lines.push(`\nIdle: no jobs. Per second of the window. Median of ${REPEATS} run(s).\n`);
    lines.push('| Library | Database | Job names | Database instructions (M) | Worker instructions (M) | Producer instructions (M) | Queue statements | Connections, worker / producer |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');

    for (const row of runs.filter(entry => entry.workload === 'idle')) {
        if (row.disqualified || row.skipped) {
            const why = row.disqualified ? `disqualified: ${row.disqualified}` : `skipped: ${row.skipped}`;

            lines.push(`| ${row.library} | ${row.dialect} | ${row.names} | ${why} | | | | |`);
            continue;
        }

        lines.push(`| ${row.library} | ${row.dialect} | ${row.names} | ${millions(row.db.instructions / row.seconds)} | ${millions(row.worker.instructions / row.seconds)} | ${row.producer ? millions(row.producer.instructions / row.seconds) : '—'} | ${queueWork(row, row.seconds)} | ${row.workerConnections ?? '—'} / ${row.producerConnections ?? '—'} |`);
    }

    lines.push(`\nThroughput: a backlog of ${THROUGHPUT_BACKLOG} jobs of one name, one worker with ${CONCURRENCY} `
        + `slots, a window of ${THROUGHPUT_WINDOW_S} s from the first completion. Median of ${THROUGHPUT_REPEATS} `
        + 'run(s).\n');
    lines.push('| Library | Database | Jobs/s | Jobs | Seconds | Drained | Instructions per job (M), worker / db = total | Queue statements per job | Fill s (bulk) |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');

    for (const row of runs.filter(entry => entry.workload === 'throughput')) {
        const instructions = ['worker', 'db'].map(role => perJob(row, role));

        lines.push(`| ${row.library} | ${row.dialect} | **${Math.round(row.jobsPerSecond)}** | ${row.completed} | ${row.seconds.toFixed(1)} | ${row.drained ? 'yes: a lower bound' : 'no'} | ${instructions.map(millions).join(' / ')} = **${millions(sum(instructions))}** | ${queueWork(row, row.completed)} | ${row.fillSeconds?.toFixed(1)} (${row.bulk ? 'yes' : 'no'}) |`);
    }

    lines.push(`\nSchedules, firing: ${SCHEDULES} schedules of \`${FIRE_CRON}\`. Per due slot over one minute; jobs and lag of 2 slots. Median of ${CRON_REPEATS} run(s).\n`);
    lines.push('| Library | Database | Processes | Instructions per slot (M), workers / db = total | Queue statements | Started per minute | Decided / started / expected | Duplicates | Lag p50 / p99 ms |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');

    for (const row of runs.filter(entry => entry.workload === 'cron-fire')) {
        // The slots due in the CPU window: the schedules fire once a minute
        const slots = row.schedules * row.seconds / 60;
        const worker = row.worker.instructions / slots;
        const db = row.db.instructions / slots;

        lines.push(`| ${row.library}${row.transactional === false ? ' (not transactional)' : ''} | ${row.dialect} | ${row.processes} | ${millions(worker)} / ${millions(db)} = **${millions(worker + db)}** | ${queueWork(row, slots)} | ${row.startedInWindow}${row.forwardedInWindow === undefined ? '' : ` (forwarded ${row.forwardedInWindow})`} | ${row.decided} / ${row.started} / ${row.expected} | ${row.duplicates} | ${row.lagP50Ms} / ${row.lagP99Ms} |`);
    }

    return lines.join('\n');
}

/**
 * The performance of jobs: a lane per library on PostgreSQL, and BullMQ's on Redis, each with a server of its own.
 * Phase A, for instructions and statements: the lanes in parallel (in batches of PARALLEL), one workload at a time, the
 * windows started together (steady, idle with 1000 names); instructions do not depend on the load of the machine
 * (see docs/contributing/benchmarks.md).
 * Phase B, for times: one lane at a time, the steady load, for the latencies and the CPU time. Its rows have
 * `timing: true`.
 * Phase A goes REPEATS times, whole: its workloads and batches, again and again. So each run shares the machine with
 * the same runs as the others, and a slow minute of the machine falls on every lane of a pass, not on the runs of one.
 * Then phase B, TIMING_REPEATS times, with windows of TIMING_MEASURE_S. A row has the median of each number, and
 * each run in `samples` (medianRow()).
 * @param {string[]} libraries
 * @returns {Promise<Record<string, any>[]>}
 */
async function runJobs(libraries) {
    const lanes = await lanesOf(libraries);
    const servers = await laneServers(lanes, PERF_PG_PORT, PERF_REDIS_PORT);
    /**
     * @param {number} index
     * @param {string} workload
     * @param {number} names
     * @param {string} [phase]
     * @returns {Promise<Record<string, any>>}
     */
    const prepare = (index, workload, names, phase) => {
        const { library, database } = lanes[index];

        return prepareWorkload({
            library, workload, names, server: servers[index], ...database !== 'postgres' && { dialect: database }, phase,
            ...phase === '_b' && { measureS: TIMING_MEASURE_S },
        });
    };
    /** @type {Record<string, any>[][][]} phase A: the runs of each workload and lane */
    const phaseA = JOB_WORKLOADS.map(() => lanes.map(() => []));
    /** @type {Record<string, any>[][]} phase B: the runs of each lane */
    const phaseB = lanes.map(() => []);
    let startedAt = Date.now();

    for (let repeat = 1; repeat <= REPEATS; repeat++) {
        for (const [step, [workload, names]] of JOB_WORKLOADS.entries()) {
            // Idle: a library whose names share their slots is out, its row says why (`sharedSlots` of its adapter)
            const out = workload === 'idle' ? await disqualified(lanes) : new Map();

            for (const [index, reason] of out) {
                const { library, database } = lanes[index];

                phaseA[step][index].push({ library, workload, names, dialect: database, disqualified: reason });
            }

            for (const batch of batches(lanes.map((_, index) => index).filter(index => !out.has(index)), PARALLEL)) {
                process.stderr.write(`jobs, phase A ${repeat}/${REPEATS}: ${workload} ${names}, ${batch.length} of `
                    + `${lanes.length} lanes in parallel\n`);

                const runs = await Promise.all(batch.map(index => prepare(index, workload, names)));
                const barrier = barrierOf(runs.length);
                const settled = await Promise.allSettled(runs.map(async (run) => {
                    const own = barrier();

                    try {
                        return await measure({ ...run, barrier: own });
                    } finally {
                        own.leave();
                        await finishWorkload(run);
                    }
                }));
                const failed = settled.find(result => result.status === 'rejected');

                if (failed) {
                    throw failed.reason;
                }

                for (const [position, result] of settled.entries()) {
                    phaseA[step][batch[position]].push(result.status === 'fulfilled' ? result.value : {});
                }
            }
        }
    }

    process.stderr.write(`jobs, phase A: ${Math.round((Date.now() - startedAt) / 1000)} s\n`);
    startedAt = Date.now();

    for (let repeat = 1; repeat <= TIMING_REPEATS; repeat++) {
        // The setups at once (their processes exit before any window), then the windows one lane at a time
        const prepared = await Promise.all(lanes.map((_, index) => prepare(index, 'steady', NAMES, '_b')));

        for (const [index, { library, database }] of lanes.entries()) {
            process.stderr.write(`jobs, phase B ${repeat}/${TIMING_REPEATS}: steady ${library} on ${database}\n`);

            const run = prepared[index];

            try {
                phaseB[index].push(await measure(run));
            } finally {
                await finishWorkload(run);
            }
        }
    }

    process.stderr.write(`jobs, phase B: ${Math.round((Date.now() - startedAt) / 1000)} s\n`);

    return [
        ...phaseA.flatMap(byLane => byLane.map(medianRow)),
        ...phaseB.map(runs => Object.assign(medianRow(runs), { timing: true })),
    ];
}

/**
 * @param {Lane[]} lanes
 * @returns {Promise<Map<number, string>>} the lanes whose library cannot keep one name from taking every slot, by
 *     index: why (its adapter's `sharedSlots`)
 */
async function disqualified(lanes) {
    /** @type {Map<number, string>} */
    const out = new Map();

    for (const [index, { library }] of lanes.entries()) {
        const { adapter } = /** @type {{ adapter: import('./libs/common.mjs').Adapter }} */ (
            await import(`./libs/${library.replaceAll('-', '_')}.mjs`)
        );

        if (adapter.sharedSlots) {
            out.set(index, adapter.sharedSlots);
        }
    }

    return out;
}

/**
 * The throughput: a lane per library on PostgreSQL, and BullMQ's on Redis, one at a time (a time, as phase B), each
 * run with a new server of its own, stopped after it: no other server runs. Each run fills a fresh database with
 * THROUGHPUT_BACKLOG jobs, then one worker runs them (measureThroughput()). THROUGHPUT_REPEATS times, each lane in
 * turn; a row has the median of each number, and each run in `samples`.
 * @param {string[]} libraries
 * @returns {Promise<Record<string, any>[]>}
 */
async function runThroughput(libraries) {
    const lanes = await lanesOf(libraries);
    /** @type {Record<string, any>[][]} the runs of each lane */
    const samples = lanes.map(() => []);

    for (let repeat = 1; repeat <= THROUGHPUT_REPEATS; repeat++) {
        for (const [index, lane] of lanes.entries()) {
            const { library, database } = lane;
            const startedAt = Date.now();

            process.stderr.write(`throughput ${repeat}/${THROUGHPUT_REPEATS}: ${library} on ${database}`);

            const [server] = await laneServers([lane], THROUGHPUT_PG_PORT, THROUGHPUT_REDIS_PORT);
            /** @type {Record<string, any>} */
            let row;

            try {
                row = await runWorkload({
                    library, workload: 'throughput', names: 1, server,
                    ...database !== 'postgres' && { dialect: database }, measureS: THROUGHPUT_WINDOW_S,
                    backlog: THROUGHPUT_BACKLOG,
                });
            } finally {
                await server.stop();
            }

            samples[index].push(row);
            process.stderr.write(`: ${Math.round(row.jobsPerSecond)} jobs/s${row.drained ? ' (drained)' : ''}, `
                + `filled in ${row.fillSeconds?.toFixed(1)} s, ${Math.round((Date.now() - startedAt) / 1000)} s\n`);
        }
    }

    return samples.map(medianRow);
}

/**
 * The workers: each lane in turn, each count of WORKER_COUNTS on a new server, with a backlog of its own.
 * @param {string[]} libraries
 * @returns {Promise<Record<string, any>[]>}
 */
async function runWorkers(libraries) {
    const lanes = await lanesOf(libraries);
    /** @type {Record<string, any>[]} */
    const rows = [];

    for (const lane of lanes) {
        const { library, database } = lane;

        for (const count of WORKER_COUNTS) {
            const [server] = await laneServers([lane], THROUGHPUT_PG_PORT, THROUGHPUT_REDIS_PORT);

            try {
                const run = await prepareWorkload({
                    library, workload: `workers-${count}`, names: 1, server,
                    ...database !== 'postgres' && { dialect: database }, backlog: SCALE_BACKLOG,
                    measureS: SCALE_WINDOW_S,
                });
                const row = await measureWorkers(run, count).finally(() => finishWorkload(run));

                rows.push(row);
                process.stderr.write(`workers: ${library} on ${database}, ${count}: ${Math.round(row.jobsPerSecond)} `
                    + `jobs/s${row.drained ? ' (drained)' : ''}\n`);
            } finally {
                await server.stop();
            }
        }
    }

    return rows;
}

/**
 * @param {Record<string, any>} run from prepareWorkload(), with a backlog
 * @param {number} count the worker processes
 * @returns {Promise<Record<string, any>>} the completions of the window, the instructions of the workers and of the
 *     database
 */
async function measureWorkers(run, count) {
    const { library, dialect, out, common, db, server, database, businessUrl } = run;
    const sql = server.business ?? server;
    const redis = server.business ? server.url : null;

    await settleCatalogs(businessUrl);
    await adminQuery(sql.url, 'CHECKPOINT');

    const workers = Array.from({ length: count }, (_, index) => start(process.execPath, [
        ...common, '--role', 'worker', '--stamps', '--index', String(index),
    ], { log: join(out, `worker-${index}.log`) }));

    try {
        for (const [index, worker] of workers.entries()) {
            if (!await untilFile(join(out, `ready-${index}`), worker, { timeoutMs: 120_000 })) {
                throw new Error(`${database}: worker ${index} did not start: `
                    + `${readFileSync(join(out, `worker-${index}.log`), 'utf8').slice(-2000)}`);
            }
        }

        await sleep(SCALE_WARM_S * 1000);

        const pids = {
            db, ...redis && { redis: String(server.pid) },
            ...Object.fromEntries(workers.map((worker, index) => [`worker${index}`, String(worker.pid)])),
        };
        const before = await countersAsync(pids);
        const startedAt = Date.now();

        await postgresStats(sql.url, database, { reset: true });
        await sleep(SCALE_WINDOW_S * 1000);

        const after = await countersAsync(pids);
        const endedAt = Date.now();
        const stats = await postgresStats(sql.url, database);

        for (const worker of workers) {
            worker.kill('SIGUSR2');
        }

        await Promise.all(workers.map(worker => exited(worker)));

        const written = workers.map((_, index) => readJson(join(out, `worker-${index}.json`)));
        const missing = written.findIndex(file => !file);

        // A worker that died counts nothing: the row would look like poor scaling
        if (missing !== -1) {
            throw new Error(`${database}: worker ${missing} wrote no result: ${readFileSync(join(out,
                `worker-${missing}.log`), 'utf8').slice(-1000)}`);
        }

        /** @type {number[]} */
        const stamps = written.flatMap(file => file.stamps);
        // A loop: a spread of 300,000 arguments passes the stack's limit
        let last = 0;

        for (const ms of stamps) {
            last = Math.max(last, ms);
        }

        const completed = stamps.filter(ms => ms >= startedAt && ms <= endedAt).length;
        const seconds = (endedAt - startedAt) / 1000;
        const roles = workers.map((_, index) => delta(before, after, `worker${index}`));

        return {
            library, workload: 'workers', processes: count, names: 1, dialect: dialect ?? 'postgres',
            backlog: SCALE_BACKLOG, concurrency: CONCURRENCY, seconds, completed, jobsPerSecond: completed / seconds,
            // The backlog ran out before the window's end: its rate is a lower bound
            drained: stamps.length >= SCALE_BACKLOG && last < endedAt - 500,
            ...stats,
            worker: {
                instructions: sum(roles.map(role => role.instructions)),
                cycles: sum(roles.map(role => role.cycles)),
                cpuSeconds: sum(roles.map(role => role.cpuSeconds)),
            },
            db: databaseDelta(before, after, Boolean(redis)),
        };
    } finally {
        for (const worker of workers) {
            worker.kill('SIGKILL');
        }
    }
}

/**
 * The lanes: each lane in turn, alone on the machine, each backlog of LANE_BACKLOGS on a new server (measureLanes()).
 * A library that cannot limit a name sits out, as in the idle run.
 * @param {string[]} libraries
 * @returns {Promise<Record<string, any>[]>}
 */
async function runLanes(libraries) {
    const lanes = await lanesOf(libraries);
    const out = await disqualified(lanes);
    /** @type {Record<string, any>[]} */
    const rows = [];

    for (const [index, lane] of lanes.entries()) {
        const { library, database } = lane;
        const reason = out.get(index);

        if (reason) {
            rows.push(...LANE_BACKLOGS.map(backlogPerName => ({
                library, workload: 'lanes', names: LANE_COUNT, dialect: database, backlogPerName, disqualified: reason,
            })));
            continue;
        }

        for (const backlogPerName of LANE_BACKLOGS) {
            /** @type {Server | undefined} */
            let server;

            try {
                [server] = await laneServers([lane], THROUGHPUT_PG_PORT, THROUGHPUT_REDIS_PORT);

                const run = await prepareWorkload({
                    library, workload: 'lanes', names: LANE_COUNT, server,
                    ...database !== 'postgres' && { dialect: database }, phase: `_b${backlogPerName}`, measureS: LANE_S,
                    rate: LANE_RATE / LANE_PRODUCERS, handler: 'realistic', warmupS: 0, reportEvery: LANE_EVERY_S,
                    backlogPerName,
                });
                const row = await measureLanes(run).finally(() => finishWorkload(run));
                const last = row.intervals.at(-1);

                rows.push(row);
                process.stderr.write(`lanes: ${library} on ${database}, ${backlogPerName} per lane: drained at `
                    + `${row.drainedAtSeconds ?? '—'} s; last ${LANE_EVERY_S} s: ${last?.jobsPerSecond ?? '—'} jobs/s, `
                    + `p99 ${last?.latencyP99Ms ?? '—'} ms, ${last?.waiting ?? '—'} waiting\n`);
            } catch (error) {
                // One failed run, not the hours of the others
                rows.push({
                    library, workload: 'lanes', names: LANE_COUNT, dialect: database, backlogPerName,
                    error: String(error).slice(0, 4000),
                });
                process.stderr.write(`lanes: ${library} on ${database}, ${backlogPerName} per lane: failed: `
                    + `${String(error).slice(0, 2000)}\n`);
            } finally {
                await server?.stop().catch((/** @type {unknown} */ error) => {
                    process.stderr.write(`lanes: ${library} on ${database}: the server did not stop: ${error}\n`);
                });
            }
        }
    }

    return rows;
}

/**
 * @param {string} file
 * @returns {Record<string, any>[]} its JSON lines; none without it
 */
function jsonLines(file) {
    return existsSync(file)
        ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
        : [];
}

/**
 * One run of the lanes: the setup filled every name's backlog (prepareWorkload()); LANE_WORKERS workers start, then at
 * `go` LANE_PRODUCERS producers, each at its share of LANE_RATE, for `measureS`. Each worker and producer reports every
 * LANE_EVERY_S, and the run's parts, from `go`, add the reports up. The counters cover the run.
 * @param {Record<string, any>} run
 * @param {LanesShape} [shape] the lanes' by default; the sweep's: other counts, no producers, empty jobs
 * @returns {Promise<Record<string, any>>} the row, with a reading per part in `intervals`
 */
async function measureLanes({
    library, dialect, out, common, db, server, database, businessUrl, backlogPerName, measureS,
}, shape = LANES_SHAPE) {
    const { workload, lanes, workers: workerCount, producers: producerCount, rate, everyS, handler, concurrency,
        nameConcurrency } = shape;
    const sql = server.business ?? server;
    const redis = server.business ? server.url : null;
    const workerIds = Array.from({ length: workerCount }, (_, index) => `w${index}`);
    const producerIds = Array.from({ length: producerCount }, (_, index) => `p${index}`);
    /** @type {(id: string) => string} */
    const log = id => join(out, `${id.startsWith('w') ? 'worker' : 'producer'}-${id}.log`);

    await settleCatalogs(businessUrl);
    await adminQuery(sql.url, 'CHECKPOINT');

    // All of them open first, then start together at `go`
    const workers = workerIds.map(id => start(process.execPath, [...common, '--role', 'worker', '--instance', id],
        { log: log(id) }));
    const producers = producerIds.map(id => start(process.execPath,
        [...common, '--role', 'producer', '--instance', id], { log: log(id) }));

    try {
        for (const [index, child] of [...workers, ...producers].entries()) {
            const id = [...workerIds, ...producerIds][index];

            if (!await untilFile(join(out, `ready-${id}`), child, { timeoutMs: LANE_START_MS })) {
                throw new Error(`${database}: ${id} did not start`);
            }
        }

        writeFileSync(join(out, 'go'), '');

        const goAt = Date.now();
        const pids = {
            db, ...redis && { redis: String(server.pid) },
            ...Object.fromEntries(workers.map((worker, index) => [`worker${index}`, String(worker.pid)])),
            ...Object.fromEntries(producers.map((producer, index) => [`producer${index}`, String(producer.pid)])),
        };
        const before = await countersAsync(pids);
        const startedAt = Date.now();

        await sleep(Math.max(0, goAt + (measureS * 1000) - Date.now()));

        const after = await countersAsync(pids);
        const seconds = (Date.now() - startedAt) / 1000;
        // Each process writes its file after its own window, then waits for `stop`
        const ids = [...workerIds, ...producerIds];
        const fileOf = (/** @type {string} */ id) => join(out, `${id.startsWith('w') ? 'worker' : 'producer'}-${id}.json`);
        const children = [...workers, ...producers];
        const deadline = Date.now() + LANE_START_MS;

        while (ids.some(id => !existsSync(fileOf(id))) && Date.now() < deadline
            && children.every(child => child.exitCode === null && child.signalCode === null)) {
            await sleep(100);
        }

        writeFileSync(join(out, 'stop'), '');

        // The timer is cleared once they exit: it would keep the run open
        const timer = new AbortController();
        const exitedAll = await Promise.race([
            Promise.all(children.map(child => exited(child))),
            sleep(LANE_EXIT_MS, 'late', { signal: timer.signal }),
        ]);

        timer.abort();

        if (exitedAll === 'late') {
            for (const child of children) {
                child.kill('SIGKILL');
            }

            await Promise.all(children.map(child => exited(child)));
            throw new Error(`${database}: its processes did not exit ${LANE_EXIT_MS / 60_000} minutes after the window`);
        }

        // A process that died in the run counts nothing: the row would look slow
        const missing = ids.find(id => !existsSync(fileOf(id)));

        if (missing) {
            throw new Error(`${database}: ${missing} wrote no result`);
        }

        const parts = measureS / everyS;
        /**
         * @param {string} id
         * @returns {Record<string, any>[][]} its reports by part: each process reports at the end of each part, on
         *     the clock from `go`; one after the last (a producer's last enqueue) counts in the last
         */
        const byPart = (id) => {
            /** @type {Record<string, any>[][]} */
            const parted = Array.from({ length: parts }, () => []);

            for (const [index, report] of jsonLines(join(out, `progress-${id}.jsonl`)).entries()) {
                parted[Math.min(index, parts - 1)].push(report);
            }

            return parted;
        };
        const reports = workerIds.map(byPart);
        const sent = producerIds.map(byPart);
        const backlog = backlogPerName * lanes;
        let waiting = backlog;
        /** The run's last minute: its steady part */
        const steadyParts = Math.min(parts, 60 / everyS);
        /** @type {number[]} */
        const steady = [];
        const intervals = Array.from({ length: parts }, (_, part) => {
            const own = reports.flatMap(each => each[part]);
            const completed = sum(own.map(report => report.completed));
            // A job whose handler threw: no longer waiting, and not completed
            const failed = sum(own.map(report => report.failed ?? 0));
            const enqueued = sum(sent.flatMap(each => each[part]).map(report => report.enqueued));
            /** @type {number[]} */
            const latencies = own.flatMap(report => report.latencies ?? []);

            waiting += enqueued - completed - failed;

            if (part >= parts - steadyParts) {
                steady.push(...latencies);
            }

            return {
                seconds: (part + 1) * everyS, jobsPerSecond: completed / everyS, enqueued, failed,
                waiting, started: latencies.length, latencyP50Ms: percentile(latencies, 0.5),
                latencyP99Ms: percentile(latencies, 0.99),
            };
        });
        const results = workerIds.map(id => readJson(fileOf(id)));
        const [firstWorker] = results;
        const produced = producerIds.map(id => readJson(fileOf(id)));
        const steadyRate = sum(intervals.slice(-steadyParts).map(part => part.jobsPerSecond)) / steadyParts;
        // The first part that ends with at most a second of the producers' jobs waiting: the backlog is gone
        // The sweep, without producers: the first part that ends with only the jobs in flight
        const drainedAtSeconds = intervals.find(part => part.waiting <= Math.max(rate, workerCount * concurrency))
            ?.seconds ?? null;
        /**
         * @param {'worker' | 'producer'} role
         * @param {number} count
         * @returns {{ instructions: number, cycles: number, cpuSeconds: number }} the counters of its processes
         */
        const summed = (role, count) => {
            const each = Array.from({ length: count }, (_, index) => delta(before, after, `${role}${index}`));

            return {
                instructions: sum(each.map(entry => entry.instructions)),
                cycles: sum(each.map(entry => entry.cycles)),
                cpuSeconds: sum(each.map(entry => entry.cpuSeconds)),
            };
        };

        return {
            library, workload, names: lanes, dialect: dialect ?? 'postgres', backlogPerName, backlog,
            seconds, rate, handler, concurrency, nameConcurrency, workers: workerCount, producers: producerCount,
            ...firstWorker?.limits && { limits: firstWorker.limits },
            fillSeconds: readJson(join(out, 'setup.json'))?.fillSeconds ?? null,
            completed: sum(intervals.map(part => part.jobsPerSecond * everyS)),
            enqueued: sum(produced.map(file => file?.enqueued ?? 0)),
            // The jobs whose handler threw: not in `completed`
            failed: sum(results.map(file => file?.failed ?? 0)),
            ...results.some(file => file?.firstError) && {
                firstError: results.find(file => file?.firstError)?.firstError,
            },
            drainedAtSeconds,
            // The last minute: the rate that the workers ran, and the latencies of the producers' jobs that started
            // in it (behind a backlog, few or none)
            steadyJobsPerSecond: steadyRate,
            steadyStarted: steady.length,
            latencyP50Ms: percentile(steady, 0.5),
            latencyP99Ms: percentile(steady, 0.99),
            // The backlog gone, and the new jobs run as they come
            keptUp: drainedAtSeconds !== null && steadyRate >= 0.95 * rate,
            // The sweep: the jobs per second once the library runs, up to the part where the backlog ran out
            ...workload === 'sweep' && sweepRate(intervals, drainedAtSeconds, everyS),
            intervals,
            worker: summed('worker', workerCount),
            ...producerCount && { producer: summed('producer', producerCount) },
            db: databaseDelta(before, after, Boolean(redis)),
        };
    } catch (error) {
        // With the end of each process's log, which it writes as it exits
        for (const child of [...workers, ...producers]) {
            child.kill('SIGKILL');
        }

        await Promise.all([...workers, ...producers].map(child => exited(child)));

        const logs = [...workerIds, ...producerIds].filter(id => existsSync(log(id)))
            .map(id => `${id}: ${readFileSync(log(id), 'utf8').slice(-1000)}`);

        throw new Error(`${String(error)}\n${logs.join('\n')}`, { cause: error });
    } finally {
        for (const child of [...workers, ...producers]) {
            child.kill('SIGKILL');
        }
    }
}

/**
 * The rate of a sweep run: from the first part at half the median of the parts or more (before, the library starts:
 * its workers, its runners, its first polls) up to the part before the one where the backlog ran out, which ran fewer
 * than the workers could. With fewer than two parts before it, of all the parts up to it, and `drained`.
 * @param {Record<string, any>[]} intervals of a sweep run
 * @param {number | null} drainedAtSeconds
 * @param {number} everyS
 * @returns {{ jobsPerSecond: number, drained: boolean }}
 */
function sweepRate(intervals, drainedAtSeconds, everyS) {
    const end = drainedAtSeconds === null ? intervals.length : drainedAtSeconds / everyS;
    const before = intervals.slice(0, drainedAtSeconds === null ? end : end - 1);
    const typical = percentile(before.map(part => part.jobsPerSecond), 0.5) ?? 0;
    const from = before.findIndex(part => part.jobsPerSecond >= typical / 2);
    // A reading or none before the drain: the start alone, not a steady rate
    const steady = from === -1 || before.length < 2 ? [] : before.slice(from);
    const counted = steady.length ? steady : intervals.slice(0, end);

    return {
        jobsPerSecond: sum(counted.map(part => part.jobsPerSecond)) / counted.length,
        drained: drainedAtSeconds !== null && !steady.length,
    };
}

/**
 * The throughput by lanes: each lane in turn, alone on the machine, for each count of SWEEP_LANES and of
 * SWEEP_WORKERS a new server and SWEEP_BACKLOG jobs per worker over the lanes (measureLanes(), without producers). A
 * count of lanes whose connections would pass the server's limit, estimated from the idle row at 1000 names, sits out;
 * without an idle row, the run fails.
 * @param {string[]} libraries
 * @returns {Promise<Record<string, any>[]>}
 */
async function runSweep(libraries) {
    const lanes = await lanesOf(libraries);
    const out = await disqualified(lanes);
    const saved = /** @type {Record<string, any>[]} */ (readJson(join(HERE, 'results.json'))?.perf ?? []);
    /** @type {Record<string, any>[]} */
    const rows = [];

    for (const [index, lane] of lanes.entries()) {
        const { library, database } = lane;
        const reason = out.get(index);
        const idle = saved.find(row => row.library === library && (row.dialect ?? 'postgres') === database
            && row.workload === 'idle' && row.names === NAMES && !row.disqualified);

        for (const count of SWEEP_LANES) {
            for (const workers of SWEEP_WORKERS) {
                const base = { library, workload: 'sweep', names: count, dialect: database, workers };

                if (reason) {
                    rows.push({ ...base, disqualified: reason });
                    continue;
                }

                if (!idle) {
                    rows.push({ ...base, error: 'no idle row to estimate its connections from: run --only perf first' });
                    continue;
                }

                const held = Math.round(idle.workerConnections * workers * count / NAMES);
                const limit = database === 'redis' ? REDIS_CONNECTIONS : PG_CONNECTIONS;

                if (held > limit) {
                    rows.push({ ...base, skipped: `about ${held.toLocaleString('en-US')} connections, over the `
                        + `server's ${limit.toLocaleString('en-US')}` });
                    continue;
                }

                /** @type {Server | undefined} */
                let server;

                try {
                    [server] = await laneServers([lane], THROUGHPUT_PG_PORT, THROUGHPUT_REDIS_PORT);

                    const backlogPerName = SWEEP_BACKLOG * workers / count;
                    /** @type {LanesShape} */
                    const shape = {
                        workload: 'sweep', lanes: count, workers, producers: 0, rate: 0, everyS: SWEEP_EVERY_S,
                        handler: 'empty', concurrency: IDLE_CONCURRENCY, nameConcurrency: IDLE_CONCURRENCY,
                    };
                    const run = await prepareWorkload({
                        library, workload: 'sweep', names: count, server,
                        ...database !== 'postgres' && { dialect: database }, phase: `_w${workers}`, measureS: SWEEP_S,
                        rate: 0, handler: 'empty', warmupS: 0, reportEvery: SWEEP_EVERY_S, backlogPerName,
                        concurrency: IDLE_CONCURRENCY, nameConcurrency: IDLE_CONCURRENCY,
                    });
                    const row = await measureLanes(run, shape).finally(() => finishWorkload(run));

                    rows.push(row);
                    process.stderr.write(`sweep: ${library} on ${database}, ${count} lanes, ${workers} workers: `
                        + `${Math.round(row.jobsPerSecond)}${row.drained ? '+' : ''} jobs/s\n`);
                } catch (error) {
                    rows.push({ ...base, error: String(error).slice(0, 4000) });
                    process.stderr.write(`sweep: ${library} on ${database}, ${count} lanes, ${workers} workers: `
                        + `failed: ${String(error).slice(0, 2000)}\n`);
                } finally {
                    await server?.stop().catch((/** @type {unknown} */ error) => {
                        process.stderr.write(`sweep: ${library} on ${database}: the server did not stop: ${error}\n`);
                    });
                }
            }
        }
    }

    return rows;
}

/**
 * The soak: the lanes at once on the jobs' servers, the steady load at SOAK_RATE for SOAK_S, with each lane's storage,
 * dead rows and autovacuum runs read every SOAK_EVERY_S (`storage`), and the worker's completions and latencies of each
 * part (`progress`).
 * @param {string[]} libraries
 * @returns {Promise<Record<string, any>[]>}
 */
async function runSoak(libraries) {
    const lanes = await lanesOf(libraries);
    const servers = await laneServers(lanes, PERF_PG_PORT, PERF_REDIS_PORT);

    try {
        const runs = await Promise.all(lanes.map(({ library, database }, index) => prepareWorkload({
            library, workload: 'soak', names: NAMES, server: servers[index],
            ...database !== 'postgres' && { dialect: database }, measureS: SOAK_S, rate: SOAK_RATE,
            reportEvery: SOAK_EVERY_S,
        })));
        const barrier = barrierOf(runs.length);

        process.stderr.write(`soak: ${runs.length} lanes for ${SOAK_S} s\n`);

        return await Promise.all(runs.map(async (run) => {
            const own = barrier();
            const stop = new AbortController();
            /** @type {Record<string, number | null>[]} */
            const storage = [];
            /** @type {{ startedAt: number }} The window's start, which soakReadings() sets */
            const clock = { startedAt: Date.now() };
            const reading = soakReadings(run, storage, stop.signal, clock);

            try {
                const row = await measure({ ...run, barrier: own });

                // The end: after the window, not at its last moment, when its processes stop
                stop.abort();
                await reading;
                storage.push(await storageReading(run, clock.startedAt));

                const file = join(run.out, 'progress.jsonl');
                const lines = existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];

                return Object.assign(row, { rate: SOAK_RATE, storage, progress: lines.map(line => JSON.parse(line)) });
            } finally {
                stop.abort();
                await reading;
                own.leave();
                await finishWorkload(run);
            }
        }));
    } finally {
        await Promise.all(servers.map(server => server.stop()));
    }
}

/**
 * Reads a soak run's storage every SOAK_EVERY_S until the signal: the database's files (Redis: its memory), and on
 * PostgreSQL the dead rows and the autovacuum runs of the queue's tables.
 * @param {Record<string, any>} run
 * @param {Record<string, number | null>[]} storage the readings, appended
 * @param {AbortSignal} signal
 * @param {{ startedAt: number }} clock set to the window's start
 * @returns {Promise<void>}
 */
async function soakReadings(run, storage, signal, clock) {
    // From the worker's window: `go`, then its warm-up
    while (!existsSync(join(run.out, 'go')) && !signal.aborted) {
        await sleep(100);
    }

    clock.startedAt = Date.now() + (WARMUP_S * 1000);

    // The readings in the window; the last one, at its end, runSoak() takes after the window
    for (let reading = 1; reading * SOAK_EVERY_S < SOAK_S && !signal.aborted; reading++) {
        try {
            // On the window's clock: the readings' own time does not add up
            await sleep(Math.max(0, clock.startedAt + (reading * SOAK_EVERY_S * 1000) - Date.now()), undefined,
                { signal });
        } catch {
            return;
        }

        storage.push(await storageReading(run, clock.startedAt));
    }
}

/**
 * @param {Record<string, any>} run
 * @param {number} startedAt the window's start
 * @returns {Promise<Record<string, number | null>>} the storage of the run's database (Redis: its memory), and on
 *     PostgreSQL the dead rows and the autovacuum runs of the queue's tables; nulls when the reading failed
 */
async function storageReading({ server, database, businessUrl }, startedAt) {
    const seconds = Math.round((Date.now() - startedAt) / 1000);

    try {
        const queueTables = server.business
            ? null
            : await queryValue(businessUrl, `
                SELECT json_build_object('dead', coalesce(sum(n_dead_tup), 0), 'autovacuums',
                    coalesce(sum(autovacuum_count), 0))
                FROM pg_stat_user_tables WHERE relname <> 'orders'`);

        return {
            seconds,
            bytes: await storageOf(server, database),
            deadRows: queueTables ? Number(queueTables.dead) : null,
            autovacuums: queueTables ? Number(queueTables.autovacuums) : null,
        };
    } catch (error) {
        // A failed reading is a gap, not the end of the hour's run
        process.stderr.write(`soak: ${database}: a reading failed: ${String(error).slice(0, 200)}\n`);

        return { seconds, bytes: null, deadRows: null, autovacuums: null };
    }
}

/**
 * The resilience: each lane in turn, each scenario on a new server: `restart` (the queue's server), `kill` (the worker,
 * kill -9), and on PostgreSQL `pgbouncer`. A run that fails has `error` in its row.
 * @param {string[]} libraries
 * @returns {Promise<Record<string, any>[]>}
 */
async function runResilience(libraries) {
    const lanes = await lanesOf(libraries);
    /** @type {Record<string, any>[]} */
    const rows = [];

    for (const lane of lanes) {
        const { library, database } = lane;

        for (const scenario of ['restart', 'kill', ...database === 'postgres' ? ['pgbouncer'] : []]) {
            const [server] = await laneServers([lane], THROUGHPUT_PG_PORT, THROUGHPUT_REDIS_PORT);
            const workload = `resilience-${scenario}`;

            try {
                const row = await resilienceRun(lane, server, scenario);

                rows.push(row);
                process.stderr.write(`resilience: ${scenario} ${library} on ${database}: lost ${row.lost}, `
                    + `duplicates ${row.duplicates}, pause ${row.pauseSeconds?.toFixed(1)} s, `
                    + `restarts ${row.workerRestarts}\n`);
            } catch (error) {
                const message = /** @type {Error} */ (error).message.slice(0, 600);

                rows.push({ library, workload, names: NAMES, dialect: database, error: message });
                process.stderr.write(`resilience: ${scenario} ${library} on ${database}: ${message}\n`);
            } finally {
                await server.stop();
            }
        }
    }

    return rows;
}

/** @typedef {{ event: string, id: number, ms: number }} Entry A line of a journal of perf.mjs (`--journal`) */

/** @typedef {{ pid: number, entries: Entry[] }} Journal The journal of one process: `journal-<pid>.log` */

/**
 * @param {string} out the run's directory
 * @returns {Promise<Journal[]>} the journal of each process
 */
async function journals(out) {
    const files = (await readdir(out)).filter(file => file.startsWith('journal-'));

    return Promise.all(files.map(async (file) => {
        const lines = (await readFile(join(out, file), 'utf8')).split('\n').filter(Boolean);

        return {
            pid: Number(file.slice('journal-'.length, -'.log'.length)),
            entries: lines.map((line) => {
                const [event, id, ms] = line.split(' ');

                return { event, id: Number(id), ms: Number(ms) };
            }),
        };
    }));
}

/**
 * @param {Entry[]} entries
 * @param {string} event
 * @returns {Set<number>} the ids of the event's entries
 */
const idsOf = (entries, event) => new Set(entries.filter(entry => entry.event === event).map(entry => entry.id));

/**
 * One resilience run (runResilience()): the worker under a supervisor that starts it again when it exits, the
 * producer that goes on past its failed jobs, and the event; then the journals of perf.mjs.
 * @param {Lane} lane
 * @param {Server} server
 * @param {string} scenario
 * @returns {Promise<Record<string, any>>} its row: `lost` (enqueued, never completed), `duplicates` (completions
 *     after the first), `orphans` (a committed business row, its enqueue failed: not atomic), `ranUnsent` (completed,
 *     its producer saw a failure), `pauseSeconds` (the longest time without a completion, from the event to the end of
 *     the sending), `rerunSeconds` (kill: until the killed worker's jobs ran again), `workerRestarts` (exits of the
 *     worker of its own)
 */
async function resilienceRun({ library, database }, server, scenario) {
    const bouncer = scenario === 'pgbouncer'
        ? await startPgbouncer({ port: PGBOUNCER_PORT, target: Number(new URL(server.url).port), dir: tmp })
        : null;

    try {
        const run = await prepareWorkload({
            library, workload: `resilience-${scenario}`, names: NAMES, server,
            ...database !== 'postgres' && { dialect: database }, measureS: RESILIENCE_S,
            jobMs: scenario === 'kill' ? KILL_JOB_MS : 0,
        });
        const { out, database: name } = run;
        // PgBouncer: the worker and the producer through it, the setup (the migrations) on the server
        /** @type {(arg: string) => string} */
        const through = arg => (bouncer && (arg === run.url || arg === run.businessUrl) ? bouncer.url(name) : arg);
        const common = run.common.map(through);
        let restarts = 0;
        let stopping = false;
        /** @type {import('node:child_process').ChildProcess | null} The worker that the kill hit */
        let killed = null;
        /** @type {import('node:child_process').ChildProcess} The supervisor's current worker */
        let worker;
        let launches = 0;
        /** @type {number[]} The workers that exited before the end, killed or on their own: their jobs in flight */
        const gone = [];
        /** @returns {import('node:child_process').ChildProcess} */
        const launch = () => {
            // A restart that was due when the run ended
            if (stopping) {
                return worker;
            }

            const log = join(out, `worker-${launches++}.log`);
            const child = start(process.execPath, [...common, '--role', 'worker'], { log });

            worker = child;
            child.once('exit', (code, signal) => {
                if (stopping) {
                    return;
                }

                gone.push(/** @type {number} */ (child.pid));

                if (restarts >= WORKER_RESTARTS) {
                    return;
                }

                if (child !== killed) {
                    const tail = existsSync(log) ? readFileSync(log, 'utf8').slice(-300).replaceAll('\n', ' ') : '';

                    process.stderr.write(`resilience: ${scenario} ${library}: the worker exited (${code ?? signal}): `
                        + `${tail}\n`);
                }

                if (child !== killed) {
                    restarts++;
                }

                setTimeout(launch, child === killed ? 0 : RESTART_DELAY_MS);
            });

            return child;
        };
        worker = launch();

        try {
            if (!await untilFile(join(out, 'ready'), worker, { timeoutMs: 60_000 })) {
                throw new Error(`the worker did not start: ${readFileSync(join(out, 'worker-0.log'), 'utf8')
                    .slice(-1000)}`);
            }

            writeFileSync(join(out, 'go'), '');

            const producer = start(process.execPath, [...common, '--role', 'producer'], {
                log: join(out, 'producer.log'),
            });

            await sleep((WARMUP_S + RESILIENCE_EVENT_S) * 1000);

            const eventAt = Date.now();

            if (scenario === 'restart') {
                await /** @type {() => Promise<void>} */ (server.restart)();
            } else if (scenario === 'kill') {
                killed = worker;
                killed.kill('SIGKILL');
            }

            // Its result, written when it stops sending; then it waits for `stop`, which would stop the worker too
            await untilFile(join(out, 'producer.json'), producer, { timeoutMs: (RESILIENCE_S + 60) * 1000 });
            producer.kill('SIGTERM');
            await exited(producer);

            const produced = readJson(join(out, 'producer.json'));

            if (!produced) {
                throw new Error(`the producer wrote no result: ${readFileSync(join(out, 'producer.log'), 'utf8')
                    .slice(-1000)}`);
            }

            /** @returns {Promise<{ files: Journal[], enqueued: Set<number>, done: Set<number> }>} */
            const read = async () => {
                const files = await journals(out);
                const lines = files.flatMap(file => file.entries);

                return { files, enqueued: idsOf(lines, 'e'), done: idsOf(lines, 'd') };
            };
            // The kill: its worker's jobs wait for their lease, KILL_DRAIN_S from the kill
            const drainEnd = Math.max(Date.now() + (DRAIN_S * 1000),
                scenario === 'kill' ? eventAt + (KILL_DRAIN_S * 1000) : 0);
            let state = await read();

            while ([...state.enqueued].some(id => !state.done.has(id)) && Date.now() < drainEnd) {
                await sleep(500);
                state = await read();
            }

            const all = state.files.flatMap(file => file.entries);
            const committed = idsOf(all, 'c');
            const completions = all.filter(entry => entry.event === 'd');
            // The jobs in flight in a worker that exited before the end (the kill's, or one that exited on its own):
            // started in its journal, not finished there; they wait for their lease, then run again
            const stuck = new Set(state.files.filter(file => gone.includes(file.pid)).flatMap((file) => {
                const finished = idsOf(file.entries, 'd');

                return [...idsOf(file.entries, 's')].filter(id => !finished.has(id));
            }));
            const rerunAt = [...stuck].map(id => Math.min(...completions.filter(entry => entry.id === id)
                .map(entry => entry.ms)));
            // The longest time without a completion, from the event until the jobs ran out (the drain's included):
            // the first completion of each job, the reruns after a lease left out; while jobs are left, until now
            /** @type {Map<number, number>} */
            const first = new Map();

            for (const entry of completions) {
                if (!stuck.has(entry.id) && !(first.get(entry.id) <= entry.ms)) {
                    first.set(entry.id, entry.ms);
                }
            }

            const times = [...first.values()].filter(ms => ms >= eventAt - 1000).toSorted((a, b) => a - b);
            const left = [...state.enqueued].some(id => !state.done.has(id) && !stuck.has(id));
            let pause = times.length ? Math.max(times[0] - eventAt, 0) : (Date.now() - eventAt);

            for (let index = 1; index < times.length; index++) {
                pause = Math.max(pause, times[index] - times[index - 1]);
            }

            if (left && times.length) {
                pause = Math.max(pause, Date.now() - /** @type {number} */ (times.at(-1)));
            }

            const worked = readJson(join(out, 'worker.json'));

            return {
                library, workload: `resilience-${scenario}`, names: NAMES, dialect: database,
                sent: committed.size, enqueued: state.enqueued.size, failed: produced.failed ?? 0,
                // The jobs of an exited worker that did not run again: `notRerun`, not lost
                lost: [...state.enqueued].filter(id => !state.done.has(id) && !stuck.has(id)).length,
                duplicates: completions.filter(entry => state.enqueued.has(entry.id)).length
                    - [...state.enqueued].filter(id => state.done.has(id)).length,
                // The business row without its job: the enqueue failed, and the job never ran
                orphans: [...committed].filter(id => !state.enqueued.has(id) && !state.done.has(id)).length,
                ranUnsent: [...state.done].filter(id => !state.enqueued.has(id)).length,
                pauseSeconds: pause / 1000,
                ...(killed || gone.length) && {
                    inFlight: stuck.size,
                    rerunSeconds: rerunAt.length && rerunAt.every(Number.isFinite)
                        ? (Math.max(...rerunAt) - eventAt) / 1000
                        : null,
                    notRerun: rerunAt.filter(ms => !Number.isFinite(ms)).length,
                },
                workerRestarts: restarts,
                latencyP50Ms: worked?.latencyP50Ms ?? null,
                latencyP99Ms: worked?.latencyP99Ms ?? null,
            };
        } finally {
            stopping = true;
            writeFileSync(join(out, 'stop'), '');
            worker.kill('SIGTERM');
            await exited(worker);
            await finishWorkload(run);
        }
    } finally {
        await bouncer?.stop();
    }
}

/**
 * Measures runs with their windows started together, and finishes each.
 * @param {Record<string, any>[]} runs from prepareWorkload()
 * @returns {Promise<Record<string, any>[]>} their rows; throws the first failure
 */
async function together(runs) {
    const barrier = barrierOf(runs.length);
    const settled = await Promise.allSettled(runs.map(async (run) => {
        const own = barrier();

        try {
            return await measure({ ...run, barrier: own });
        } finally {
            own.leave();
            await finishWorkload(run);
        }
    }));
    const failed = settled.find(result => result.status === 'rejected');

    if (failed) {
        throw failed.reason;
    }

    return settled.map(result => /** @type {PromiseFulfilledResult<Record<string, any>>} */ (result).value);
}

/**
 * The names: idle with each count of NAME_COUNTS, the lanes in batches of PARALLEL as phase A; then the noisy neighbor
 * and its quiet run, one lane at a time, as phase B. A library that cannot limit a name sits out, as in phase A; one
 * whose connections at 1000 names (results.json), times the count, pass its server's limit, sits out that count. Each
 * run NAMES_REPEATS times; a row has the median of each number.
 * @param {string[]} libraries
 * @returns {Promise<Record<string, any>[]>}
 */
async function runNames(libraries) {
    const lanes = await lanesOf(libraries);
    const servers = await laneServers(lanes, PERF_PG_PORT, PERF_REDIS_PORT);
    const out = await disqualified(lanes);
    const saved = /** @type {Record<string, any>[]} */ (readJson(join(HERE, 'results.json'))?.perf ?? []);
    /** @type {Map<string, Record<string, any>[]>} the runs of each lane and step */
    const samples = new Map();
    /** @type {Record<string, any>[]} the rows of the lanes that sit out */
    const rows = [];
    /**
     * @param {Lane} lane
     * @param {number} names
     * @returns {string | null} why it sits out the count: the connections that it would hold
     */
    const tooMany = ({ library, database }, names) => {
        const idle = saved.find(row => row.library === library && (row.dialect ?? 'postgres') === database
            && row.workload === 'idle' && row.names === NAMES && !row.disqualified);

        if (!idle) {
            throw new Error(`${library} on ${database}: no idle row at ${NAMES} names in results.json, for the `
                + 'estimate of its connections: run `--only perf` first');
        }

        const held = Math.round(((idle.workerConnections ?? 0) + (idle.producerConnections ?? 0)) * names / NAMES);
        const limit = database === 'redis' ? REDIS_CONNECTIONS : PG_CONNECTIONS;

        const reason = `about ${held.toLocaleString('en-US')} connections (${NAMES} names: `
            + `${idle.workerConnections} + ${idle.producerConnections}), over the server's `
            + `${limit.toLocaleString('en-US')}`;

        return held > limit ? reason : null;
    };
    /**
     * @param {number} index
     * @param {Record<string, any>} row
     * @param {string} key
     */
    const keep = (index, row, key) => {
        const name = `${lanes[index].library}/${lanes[index].database}/${key}`;

        samples.set(name, [...samples.get(name) ?? [], row]);
    };

    // Before any run: each qualified lane has the row of the estimate, or the part fails now, not after hours
    for (const lane of lanes.filter((_, index) => !out.has(index))) {
        tooMany(lane, NAMES);
    }

    try {
        for (const [index, reason] of out) {
            const { library, database } = lanes[index];

            for (const names of NAME_COUNTS) {
                rows.push({ library, workload: 'idle', names, dialect: database, disqualified: reason });
            }

            for (const workload of ['quiet', 'noisy']) {
                rows.push({ library, workload, names: NAMES, dialect: database, disqualified: reason });
            }
        }

        for (const names of NAME_COUNTS) {
            const fit = lanes.map((_, index) => index).filter(index => !out.has(index));

            for (const index of fit.filter(position => tooMany(lanes[position], names))) {
                const { library, database } = lanes[index];

                rows.push({ library, workload: 'idle', names, dialect: database, skipped: tooMany(lanes[index], names) });
            }

            const runnable = fit.filter(index => !tooMany(lanes[index], names));

            // Each repeat's batches, one after the other
            const rounds = Array.from({ length: NAMES_REPEATS }, () => batches(runnable, PARALLEL)).flat();

            for (const batch of rounds) {
                process.stderr.write(`names: idle ${names}, ${batch.length} lanes\n`);

                const runs = await Promise.all(batch.map(index => prepareWorkload({
                    library: lanes[index].library, workload: 'idle', names, server: servers[index],
                    ...lanes[index].database !== 'postgres' && { dialect: lanes[index].database },
                })));

                for (const [position, row] of (await together(runs)).entries()) {
                    keep(batch[position], row, `idle/${names}`);
                }
            }
        }

        for (let repeat = 1; repeat <= NAMES_REPEATS; repeat++) {
            for (const index of lanes.map((_, position) => position).filter(position => !out.has(position))) {
                for (const workload of ['quiet', 'noisy']) {
                    const { library, database } = lanes[index];
                    const run = await prepareWorkload({
                        library, workload, names: NAMES, server: servers[index],
                        ...database !== 'postgres' && { dialect: database }, measureS: NOISY_MEASURE_S,
                        ...workload === 'noisy' && { burst: BURST },
                    });
                    const row = await measure(run).finally(() => finishWorkload(run));

                    keep(index, row, workload);
                    process.stderr.write(`names ${repeat}/${NAMES_REPEATS}: ${workload} ${library} on ${database}: `
                        + `p50 ${row.latencyP50Ms} ms, p99 ${row.latencyP99Ms} ms${row.keptUp ? '' : ', behind'}\n`);
                }
            }
        }
    } finally {
        await Promise.all(servers.map(server => server.stop()));
    }

    return [...rows, ...[...samples.values()].map(medianRow)];
}

/** @type {Record<string, any> | null} The realistic job alone, of a load run: `work` in results.json */
let workAlone = null;

/**
 * The load: each lane in turn, on a server of its own, at each rate of LOAD_RATES with each handler of LOAD_HANDLERS,
 * the producer's jobs on the 1000 names as at steady load. LOAD_REPEATS times; a row has the median of each number.
 * First the realistic job alone, without a queue: what the rows' realistic jobs cost on their own.
 * @param {string[]} libraries
 * @returns {Promise<Record<string, any>[]>}
 */
async function runLoad(libraries) {
    const lanes = await lanesOf(libraries);

    workAlone = await measureWork();
    process.stderr.write(`load: the realistic job alone: ${workAlone.msPerJob.toFixed(1)} ms, `
        + `${(workAlone.worker.instructions / WORK_JOBS / 1e6).toFixed(1)} M instructions\n`);

    /** @type {Map<string, Record<string, any>[]>} the runs of each lane, handler and rate */
    const samples = new Map();
    const steps = LOAD_HANDLERS.flatMap(([handler, concurrency]) => LOAD_RATES.map(rate => (
        /** @type {const} */ ([handler, concurrency, rate]))));

    for (let repeat = 1; repeat <= LOAD_REPEATS; repeat++) {
        for (const lane of lanes) {
            const { library, database } = lane;
            const [server] = await laneServers([lane], THROUGHPUT_PG_PORT, THROUGHPUT_REDIS_PORT);

            try {
                for (const [handler, concurrency, rate] of steps) {
                    const run = await prepareWorkload({
                        library, workload: `load-${handler}`, names: NAMES, server,
                        ...database !== 'postgres' && { dialect: database }, phase: `_r${rate}`,
                        measureS: LOAD_MEASURE_S, rate, handler, concurrency, warmupS: LOAD_WARMUP_S,
                        analyzeLeadS: LOAD_ANALYZE_LEAD_S,
                    });
                    const row = await measure(run).finally(() => finishWorkload(run));
                    const key = `${library}/${database}/${handler}/${rate}`;

                    samples.set(key, [...samples.get(key) ?? [], row]);
                    process.stderr.write(`load ${repeat}/${LOAD_REPEATS}: ${library} on ${database}, ${handler} at `
                        + `${rate}/s: ${(row.completed / row.seconds).toFixed(0)} jobs/s, p99 ${row.latencyP99Ms} ms`
                        + `${row.keptUp ? '' : ', behind'}\n`);
                }
            } finally {
                await server.stop();
            }
        }
    }

    return [...samples.values()].map(medianRow);
}

/**
 * The realistic job alone (perf.mjs `--role work`): WORK_JOBS one after the other on a server of its own, counted from
 * run.mjs's `go` to the process's `work.json`, after its warm-up jobs (perf.mjs WORK_WARM_JOBS).
 * @returns {Promise<Record<string, any>>} its time and its instructions per job, of the process and of the server
 */
async function measureWork() {
    const [server] = await laneServers([{ library: 'work', database: 'postgres' }], THROUGHPUT_PG_PORT,
        THROUGHPUT_REDIS_PORT);

    try {
        const url = await freshDatabase(server.url, 'work_alone');
        const out = join(tmp, 'work_alone');

        await adminQuery(url, 'CREATE TABLE orders (id bigint PRIMARY KEY, digest text)');
        rmSync(out, { recursive: true, force: true });
        execFileSync('mkdir', ['-p', out]);

        const child = start(process.execPath, [
            join(HERE, 'perf.mjs'), '--role', 'work', '--url', url, '--out', out, '--jobs', String(WORK_JOBS),
        ], { log: join(out, 'work.log') });
        const pids = { db: `${server.pid}+`, worker: String(child.pid) };

        // After its warm-up jobs: the start of Node.js, its imports and its connection are not the job's
        if (!await untilFile(join(out, 'ready'), child)) {
            throw new Error(`the realistic job alone failed: ${readFileSync(join(out, 'work.log'), 'utf8').slice(-2000)}`);
        }

        const before = await countersAsync(pids);

        writeFileSync(join(out, 'go'), '');

        if (!await untilFile(join(out, 'work.json'), child)) {
            throw new Error(`the realistic job alone failed: ${readFileSync(join(out, 'work.log'), 'utf8').slice(-2000)}`);
        }

        const after = await countersAsync(pids);
        const done = /** @type {Record<string, any>} */ (readJson(join(out, 'work.json')));

        writeFileSync(join(out, 'stop'), '');
        await exited(child);

        return {
            ...done, msPerJob: done.seconds * 1000 / done.jobs,
            worker: delta(before, after, 'worker'), db: databaseDelta(before, after, false),
        };
    } finally {
        await server.stop();
    }
}

/**
 * The firing schedules: a run per library on PostgreSQL, and BullMQ's on Redis, each with a server and a database of
 * its own and CRON_PROCESSES workers. The runs go in parallel (in batches of PARALLEL): instructions do not depend on
 * the load of the machine (see docs/contributing/benchmarks.md), and the runs wait for the same minutes.
 * CRON_REPEATS times; a row has the median of each number, and each run in `samples`.
 * @param {string[]} libraries
 * @returns {Promise<Record<string, any>[]>}
 */
async function runSchedules(libraries) {
    const step = { workload: 'cron-fire', names: 1, schedules: SCHEDULES, processes: CRON_PROCESSES, cron: FIRE_CRON };
    const lanes = await lanesOf(libraries);
    const servers = await laneServers(lanes, CRON_PG_PORT, CRON_REDIS_PORT);
    /** @type {Record<string, any>[][]} the runs of each lane */
    const samples = lanes.map(() => []);
    const groups = batches(lanes.map((_, index) => index), PARALLEL);

    for (let repeat = 1; repeat <= CRON_REPEATS; repeat++) {
        for (const group of groups) {
            const barrier = barrierOf(group.length);

            process.stderr.write(`schedules ${repeat}/${CRON_REPEATS}: ${group.length} of ${lanes.length} runs in parallel\n`);

            const settled = await Promise.allSettled(group.map(async (index) => {
                const { library, database } = lanes[index];
                const own = barrier();

                try {
                    return await runWorkload({
                        library, ...step, ...database !== 'postgres' && { dialect: database }, server: servers[index],
                        start: own,
                    });
                } finally {
                    own.leave();
                }
            }));
            const failed = settled.find(result => result.status === 'rejected');

            if (failed) {
                throw failed.reason;
            }

            for (const [position, result] of settled.entries()) {
                samples[group[position]].push(result.status === 'fulfilled' ? result.value : {});
            }
        }
    }

    return samples.map(medianRow);
}

/**
 * @param {Record<string, any>} row of `perf` in results.json
 * @returns {'perf' | 'throughput' | 'cron' | 'load' | 'names' | 'resilience' | 'workers' | 'soak'} the part that ran
 *     it
 */
function partOf({ workload, names }) {
    if (workload === 'workers' || workload === 'soak' || workload === 'lanes' || workload === 'sweep') {
        return workload;
    }

    if (workload.startsWith('resilience-')) {
        return 'resilience';
    }

    if (workload === 'noisy' || workload === 'quiet' || (workload === 'idle' && names !== NAMES)) {
        return 'names';
    }

    if (workload.startsWith('cron-')) {
        return 'cron';
    }

    if (workload.startsWith('load-')) {
        return 'load';
    }

    return workload === 'throughput' ? 'throughput' : 'perf';
}

/** The numbers of a row that its median takes: of the jobs and of the schedules, those that the row has */
const MEDIAN_FIELDS = [
    'seconds', 'completed', 'latencyP50Ms', 'latencyP99Ms', 'statements', 'businessStatements', 'queueStatements',
    'redisCommands', 'connections', 'workerConnections', 'producerConnections', 'workerPeakRssMB', 'enqueueP50Ms',
    'enqueueP99Ms', 'decided', 'started', 'startedInWindow', 'forwardedInWindow', 'lagP50Ms', 'lagP99Ms', 'lagMaxMs',
    'jobsPerSecond', 'fillSeconds', 'workerSentBytes', 'workerReceivedBytes', 'producerSentBytes',
    'producerReceivedBytes', 'walBytes', 'aofBytes', 'rowChanges', 'queueBytes', 'enqueued', 'burstCompleted',
];
/** The processes of a row, each with its counters */
const ROLES = ['worker', 'producer', 'db'];

/**
 * @param {Record<string, any>[]} rows the runs of one step
 * @returns {Record<string, any>} the median of each number (of each counter of each process, and of each Redis
 *     command), the most duplicates, whether every run kept up, and each run in `samples`: its numbers, the
 *     instructions of each process, and their CPU time.
 */
function medianRow(rows) {
    const row = { ...rows[0] };
    const roles = ROLES.filter(role => role in row);

    for (const field of MEDIAN_FIELDS) {
        if (field in row) {
            row[field] = median(rows.map(entry => entry[field]));
        }
    }

    for (const role of roles) {
        row[role] = {
            instructions: median(rows.map(entry => entry[role]?.instructions)),
            cycles: median(rows.map(entry => entry[role]?.cycles)),
            cpuSeconds: median(rows.map(entry => entry[role]?.cpuSeconds)),
        };
    }

    if (row.redisByCommand) {
        const commands = new Set(rows.flatMap(entry => Object.keys(entry.redisByCommand ?? {})));

        row.redisByCommand = Object.fromEntries([...commands].map(command => [
            command, median(rows.map(entry => entry.redisByCommand?.[command] ?? 0)),
        ]));
    }

    if ('duplicates' in row) {
        row.duplicates = Math.max(...rows.map(entry => entry.duplicates));
    }

    // Behind the load in one run: its cost per job is not a cost per job
    if ('keptUp' in row) {
        row.keptUp = rows.every(entry => entry.keptUp);
    }

    // The backlog ran out in one run: its rate is a lower bound
    if ('drained' in row) {
        row.drained = rows.some(entry => entry.drained);
    }

    row.samples = rows.map(entry => ({
        ...Object.fromEntries([...MEDIAN_FIELDS, 'duplicates', 'keptUp', 'drained', 'slots']
            .filter(field => field in entry).map(field => [field, entry[field]])),
        ...Object.fromEntries(roles.map(role => [role, entry[role]?.instructions])),
        cpuSeconds: sum(roles.map(role => entry[role]?.cpuSeconds ?? 0)),
    }));

    return row;
}

/**
 * The dates of the parts after this run. A run of every library dates the part. A run of some (`--libs`) keeps the
 * part's date, that of the other libraries' rows, and dates the part of these libraries in `libraries`: their rows
 * come from a later run, which the documents say.
 * @param {Record<string, any>} saved
 * @param {string} date
 * @returns {Record<string, any>}
 */
function datesOf(saved, date) {
    const { libraries: savedLibraries = {}, ...parts } = saved;
    /** @type {Record<string, Record<string, string>>} */
    const libraries = structuredClone(savedLibraries);

    for (const library of LIBRARIES) {
        const own = libraries[library] ?? {};

        for (const part of PARTS) {
            if (args.libs && parts[part]) {
                own[part] = date;
            } else {
                delete own[part];
            }
        }

        libraries[library] = own;
    }

    for (const part of PARTS) {
        parts[part] = args.libs && parts[part] ? parts[part] : date;
    }

    const dated = Object.entries(libraries).filter(([, own]) => Object.keys(own).length);

    return { ...parts, ...dated.length && { libraries: Object.fromEntries(dated) } };
}

process.once('SIGINT', () => {
    for (const cleanup of cleanups.splice(0).toReversed()) {
        try {
            cleanup();
        } catch {
            // Already stopped
        }
    }

    stopCounters();
    process.kill(process.pid, 'SIGINT');
});

try {
    const runStartedAt = Date.now();
    const latency = loopbackDelay();

    if (LINUX && !latency) {
        process.stderr.write('warning: no netem delay on the loopback: the latencies of the documents come with 0.5 ms '
            + 'each way (bench/run_linux.sh vs-other-libs)\n');
    }

    // Before the servers and the libraries start: the Linux daemon counts a process from its own start
    await startCounters();

    if (countsKernel() === false) {
        process.stderr.write('warning: the counters count user space only: the published numbers count the kernel '
            + 'too (on the host: sysctl kernel.perf_event_paranoid=1)\n');
    }

    // The checks have a server; the jobs and the schedules start servers of their own
    const postgres = PARTS.has('checks') ? await postgresServer(CHECKS_PG_PORT) : null;
    // A run of one part keeps the other parts' results. The date of each part, and of the last run
    const saved = readJson(join(HERE, 'results.json')) ?? {};
    const date = new Date().toISOString();
    /** @type {Record<string, any>} */
    const results = {
        ...saved,
        date,
        node: process.version,
        dates: datesOf(saved.dates ?? {}, date),
        // The machine of each part: its numbers compare with those of other parts only on the same one. latency: the
        // delay of the loopback (netem), null without one; kernelCounted: the instructions include the kernel's
        // (Linux); repeats: the runs of each workload of the jobs and the schedules, whose medians the rows have
        machines: {
            ...saved.machines,
            ...Object.fromEntries([...PARTS].map(part => [part, {
                platform: process.platform, kernel: kernelRelease(), cpu: cpus()[0]?.model.trim(), cores: cpus().length,
                memoryGiB: Math.round(totalmem() / 2 ** 30), parallel: Number.isFinite(PARALLEL) ? PARALLEL : null,
                latency, kernelCounted: countsKernel(),
                ...part === 'perf' && { repeats: REPEATS, timingRepeats: TIMING_REPEATS },
                ...part === 'cron' && { repeats: CRON_REPEATS },
                ...part === 'workers' && {
                    counts: WORKER_COUNTS, backlog: SCALE_BACKLOG, windowSeconds: SCALE_WINDOW_S,
                    concurrency: CONCURRENCY,
                },
                // `seconds` is the part's time, written after it
                ...part === 'soak' && { soakSeconds: SOAK_S, rate: SOAK_RATE, everySeconds: SOAK_EVERY_S, names: NAMES },
                ...part === 'lanes' && {
                    lanes: LANE_COUNT, backlogs: LANE_BACKLOGS, laneSeconds: LANE_S, everySeconds: LANE_EVERY_S,
                    workers: LANE_WORKERS, producers: LANE_PRODUCERS, rate: LANE_RATE, handler: 'realistic',
                    concurrency: IDLE_CONCURRENCY, nameConcurrency: IDLE_NAME_CONCURRENCY,
                },
                ...part === 'sweep' && {
                    lanes: SWEEP_LANES, workers: SWEEP_WORKERS, backlogPerWorker: SWEEP_BACKLOG, sweepSeconds: SWEEP_S,
                    everySeconds: SWEEP_EVERY_S, handler: 'empty', concurrency: IDLE_CONCURRENCY,
                    nameConcurrency: IDLE_CONCURRENCY,
                },
                ...part === 'resilience' && {
                    rate: RATE, eventSeconds: RESILIENCE_EVENT_S, sendSeconds: RESILIENCE_S, drainSeconds: DRAIN_S,
                    killJobMs: KILL_JOB_MS, restartDelayMs: RESTART_DELAY_MS, killDrainSeconds: KILL_DRAIN_S,
                    warmupSeconds: WARMUP_S,
                },
                ...part === 'names' && {
                    repeats: NAMES_REPEATS, counts: NAME_COUNTS, burst: BURST, burstWaitMs: BURST_WAIT_MS,
                    windowSeconds: NOISY_MEASURE_S, rate: RATE,
                },
                ...part === 'load' && {
                    repeats: LOAD_REPEATS, rates: LOAD_RATES, windowSeconds: LOAD_MEASURE_S,
                    warmupSeconds: LOAD_WARMUP_S, analyzeLeadSeconds: LOAD_ANALYZE_LEAD_S,
                    handlers: Object.fromEntries(LOAD_HANDLERS), names: NAMES,
                },
                ...part === 'throughput' && {
                    repeats: THROUGHPUT_REPEATS, backlog: THROUGHPUT_BACKLOG, windowSeconds: THROUGHPUT_WINDOW_S,
                    concurrency: CONCURRENCY,
                },
            }])),
        },
    };
    const libraries = LIBRARIES;
    /** @type {Record<string, number>} the seconds of each part */
    const partSeconds = {};

    if (PARTS.has('checks')) {
        const partStartedAt = Date.now();
        const log = join(tmp, 'checks.log');

        process.stderr.write(`checks (log: ${log})\n`);
        const { url } = /** @type {Server} */ (postgres);

        await exited(start(process.execPath, [join(HERE, 'checks.mjs'), url], { log }));
        results.checks = readJson(join(HERE, 'checks.json'));
        console.log(readFileSync(log, 'utf8').split('\n').filter(line => line.startsWith('|')).join('\n'));
        partSeconds.checks = Math.round((Date.now() - partStartedAt) / 1000);
    }

    /** @type {[string, (libraries: string[]) => Promise<Record<string, any>[]>][]} The parts with rows in `perf` */
    const perfParts = [['perf', runJobs], ['throughput', runThroughput], ['cron', runSchedules], ['load', runLoad],
        ['names', runNames], ['resilience', runResilience], ['workers', runWorkers], ['soak', runSoak],
        ['lanes', runLanes], ['sweep', runSweep]];

    for (const [part, runPart] of perfParts.filter(([name]) => PARTS.has(name))) {
        const partStartedAt = Date.now();
        const runs = await runPart(libraries);
        // A run of some libraries replaces their rows of the part only
        /** @type {Record<string, any>[]} */
        const previous = results.perf ?? [];
        const kept = previous.filter(row => partOf(row) !== part || !libraries.includes(row.library));

        results.perf = [...kept, ...runs];
        partSeconds[part] = Math.round((Date.now() - partStartedAt) / 1000);
    }

    if (PARTS.has('work')) {
        const partStartedAt = Date.now();

        workAlone = await measureWork();
        partSeconds.work = Math.round((Date.now() - partStartedAt) / 1000);
    }

    if (workAlone) {
        results.work = workAlone;
    }

    for (const [part, seconds] of Object.entries(partSeconds)) {
        results.machines[part].seconds = seconds;
    }

    // Saved first: the summary below reads every row
    writeFileSync(join(HERE, 'results.json'), `${JSON.stringify(results, null, 4)}\n`);

    if (results.perf) {
        console.log(`\n${tables(results.perf)}`);
    }

    process.stderr.write(`total: ${Math.round((Date.now() - runStartedAt) / 1000)} s (${Object.entries(partSeconds)
        .map(([part, seconds]) => `${part} ${seconds} s`).join(', ')})\n`);
} finally {
    stopCounters();

    for (const cleanup of cleanups.toReversed()) {
        try {
            cleanup();
        } catch {
            // Already stopped
        }
    }

    rmSync(tmp, { recursive: true, force: true });
}
