// One process of the performance comparison (see run.mjs): `--role setup`, `worker` or `producer`.
//
//   node perf.mjs --role worker --library sqlane --url <url> --names 1000 --out <dir> [--warmup 5 --measure 15]
//       [--schedules 1000 --cron '* * * * *' --index 0] [--backlog 20000]
//
// The worker and the producer write their numbers to `<out>/<role>.json`. The worker runs empty handlers, and notes the
// peak of its RSS in the window; the producer enqueues `--rate` jobs per second, each in a transaction with a business
// INSERT, and notes how long each enqueue call takes after the warm-up.
//
// With `--backlog`, the throughput: the setup also enqueues that many jobs of the first name, outside a business
// transaction, and writes how long it took to `<out>/setup.json`. The worker then counts its completions from the
// first one, for `--measure` seconds or until the backlog is empty, writes them to `<out>/worker.json`, and on SIGUSR2
// exits.
//
// With `--schedules`, the worker (one of several: `--index`) runs the schedules of the first job name, notes the
// slot and the start of each scheduled job, and on SIGUSR2 writes them to `<out>/worker-<index>.json` and exits.
//
// `--handler realistic`: each job does work() (below) instead of nothing: CPU, a query and a wait. `--role work` runs
// work() alone, without a queue, `--jobs` times one after the other, and writes how long it took to `<out>/work.json`.
// `--burst N --burst-wait-ms W`: the noisy neighbor. The setup enqueues N jobs of the first name, each of which waits
// W ms in the worker; the producer sends its jobs to the other names only, and the worker's latencies are theirs.
// `--journal`: the resilience runs. The worker appends each start (`s <id> <ms>`) and each end (`d <id> <ms>`) of the
// producer's jobs to `<out>/journal-<pid>.log`; the producer, each COMMIT of its business row (`c`) and each enqueue
// that returned (`e`; with the COMMIT for a transactional enqueue). The producer goes on past a failed job (counted in
// `failed`), as an application would. `--job-ms`: each of its jobs then waits that long in the worker.
// `--stamps`, with `--backlog` and `--index`: one of several workers on a backlog. It writes `<out>/ready-<index>` once
// started, and on SIGUSR2 the time of each of its completions to `<out>/worker-<index>.json`, then exits: run.mjs
// counts them in its window. `--report-every S`: the steady worker appends the completions and latencies of each S
// seconds of its window to `<out>/progress.jsonl`.
// `--payload-bytes`: each job of the producer carries a random hex string of that many bytes. `--producers`: the
// producer runs that many loops at once, each at `--rate` / `--producers`, for rates that one loop cannot keep.
// The lanes (`--instance`, `--backlog-per-name`, `--even`): several workers and producers on one database, each with
// its own files (`ready-<instance>`, `<role>-<instance>.json`, `progress-<instance>.jsonl`). The setup enqueues
// `--backlog-per-name` jobs to every name; the producers send to the names in turn, not to 10 hot ones; with
// `--report-every`, each worker's reports carry the latency of each of its jobs, and each producer reports its
// enqueues.
/* oxlint-disable no-await-in-loop -- a fixture, and a producer: one step after the other */
import { createHash, randomBytes, randomFillSync } from 'node:crypto';
import { appendFileSync, existsSync, openSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { createPool } from 'mysql2/promise';
import { Pool } from 'pg';

const { values: args } = parseArgs({
    options: {
        'role': { type: 'string' },
        'library': { type: 'string' },
        'url': { type: 'string' },
        // The database of the business table: the queue's, unless the queue is on Redis
        'business-url': { type: 'string' },
        'dialect': { type: 'string', default: 'mysql' },
        'names': { type: 'string', default: '1000' },
        'rate': { type: 'string', default: '20' },
        'warmup': { type: 'string', default: '5' },
        'measure': { type: 'string', default: '15' },
        'out': { type: 'string', default: '.' },
        'schedules': { type: 'string', default: '0' },
        'cron': { type: 'string', default: '* * * * *' },
        'index': { type: 'string', default: '0' },
        'backlog': { type: 'string', default: '0' },
        // The slots of the worker; and of each name, 0: no limit per name (libs/common.mjs, `nameConcurrency`)
        'concurrency': { type: 'string', default: '8' },
        'name-concurrency': { type: 'string', default: '0' },
        // What a job does: nothing, or work() (`realistic`)
        'handler': { type: 'string', default: 'empty' },
        'payload-bytes': { type: 'string', default: '0' },
        'producers': { type: 'string', default: '1' },
        'burst': { type: 'string', default: '0' },
        'burst-wait-ms': { type: 'string', default: '0' },
        // The producer leaves out the first name, the burst's: set for the noisy neighbor, with its burst or without
        'leave-out-burst-name': { type: 'boolean', default: false },
        'journal': { type: 'boolean', default: false },
        'job-ms': { type: 'string', default: '0' },
        'stamps': { type: 'boolean', default: false },
        'report-every': { type: 'string', default: '0' },
        'instance': { type: 'string', default: '' },
        'backlog-per-name': { type: 'string', default: '0' },
        'even': { type: 'boolean', default: false },
        // The sweep: the backlog of the names in turn, not name after name
        'interleave': { type: 'boolean', default: false },
        // `--role work`: how many times
        'jobs': { type: 'string', default: '500' },
    },
});
const url = String(args.url);
const businessUrl = args['business-url'] ?? url;
const mysql = businessUrl.startsWith('mysql:');
const role = /** @type {'setup' | 'worker' | 'producer' | 'work'} */ (args.role);
/** The realistic job: this many fresh random bytes hashed, a query, then a wait */
const WORK_BYTES = 2 ** 19;
/** An HTTP call's stand-in */
const WORK_WAIT_MS = 20;
/** The worker's connections to the business table for the realistic job's query */
const WORK_POOL = 10;
/** `--role work`: the jobs before `ready`, out of its counters, as the start of Node.js and the first connection */
const WORK_WARM_JOBS = 20;
/**
 * The worker and the producer outlive the window: run.mjs reads their counters at its end, then writes `stop`. At most
 * this long after its own window, a process stops anyway: a run.mjs that failed in the window writes none
 */
const STOP_TIMEOUT_MS = 120_000;
/** How often a ready worker looks for run.mjs's `go` */
const GO_POLL_MS = 20;
/** run.mjs: a wait for one of its files ends when it is gone */
const PARENT = process.ppid;
const realistic = args.handler === 'realistic' || role === 'work';
/** The files of one of several workers or producers (the lanes): `-<instance>` */
const suffix = args.instance ? `-${args.instance}` : '';
const scratch = realistic ? Buffer.alloc(WORK_BYTES) : null;
const workPg = realistic && (role === 'worker' || role === 'work') && !businessUrl.startsWith('mysql:')
    ? new Pool({ connectionString: businessUrl, max: WORK_POOL, idleTimeoutMillis: 0 })
    : null;
const workMysql = realistic && (role === 'worker' || role === 'work') && businessUrl.startsWith('mysql:')
    ? createPool({ uri: businessUrl, connectionLimit: WORK_POOL })
    : null;

workPg?.on('error', () => {});

/**
 * The realistic job: sha256 of fresh random bytes (the same bytes would be the same work, but warm in the CPU's
 * caches), its digest written to the job's row of the business table (an upsert: a backlog's jobs have no row), then a
 * wait, as for an HTTP call.
 * @param {number} id
 * @returns {Promise<void>}
 */
async function work(id) {
    const digest = createHash('sha256').update(randomFillSync(/** @type {Buffer} */ (scratch))).digest('hex');

    await (workPg
        ? workPg.query('INSERT INTO orders (id, digest) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET digest = '
            + 'EXCLUDED.digest', [id, digest])
        : workMysql?.query('INSERT INTO orders (id, digest) VALUES (?, ?) ON DUPLICATE KEY UPDATE digest = '
            + 'VALUES(digest)', [id, digest]));
    await sleep(WORK_WAIT_MS);
}

if (role === 'work') {
    // The job alone, no queue: one after the other, from run.mjs's `go` (its counters) to `work.json`. First a few, the
    // pool connected, before `ready`: run.mjs reads the counters after it, so the start of the process is not a job's
    for (let id = 1; id <= WORK_WARM_JOBS; id++) {
        await work(-id);
    }

    writeFileSync(join(String(args.out), 'ready'), '');
    await untilParentWrites('go');

    const jobs = Number(args.jobs);
    const startedAt = performance.now();

    for (let id = 1; id <= jobs; id++) {
        await work(id);
    }

    writeFileSync(join(String(args.out), 'work.json'), JSON.stringify({
        jobs, seconds: (performance.now() - startedAt) / 1000, waitMs: WORK_WAIT_MS, bytes: WORK_BYTES,
    }));

    await untilParentWrites('stop', STOP_TIMEOUT_MS);
    await workPg?.end();
    await workMysql?.end();
    // oxlint-disable-next-line unicorn/no-process-exit -- a script
    process.exit(0);
}

const names = Array.from({ length: Number(args.names) }, (_, index) => `job_${String(index).padStart(4, '0')}`);
const burst = Number(args.burst);
/** The journal of the resilience runs: a file per process, appended line by line, which a kill -9 keeps */
const journalFd = args.journal && (role === 'worker' || role === 'producer')
    ? openSync(join(String(args.out), `journal-${process.pid}.log`), 'a')
    : null;
const JOB_MS = Number(args['job-ms']);

/**
 * @param {'s' | 'd' | 'c' | 'e'} event
 * @param {number} id
 */
function journal(event, id) {
    if (journalFd !== null) {
        writeSync(journalFd, `${event} ${id} ${Date.now()}\n`);
    }
}

/** The names of the producer's jobs: with a burst, and in the run without it, all but its name */
const sent = burst || args['leave-out-burst-name'] ? names.slice(1) : names;
const { adapter } = await import(`./libs/${String(args.library).replaceAll('-', '_')}.mjs`);
/** Each library's own wakes run, plus a poll of 5 s */
const POLL_INTERVAL_MS = 5000;
const CONCURRENCY = Number(args.concurrency);
const NAME_CONCURRENCY = Number(args['name-concurrency']);
/** The worker reads its RSS this often in the window, for the peak: a few µs a reading */
const RSS_INTERVAL_MS = 200;
const MB = 2 ** 20;
/** The backlog of the throughput: in batches of the library's bulk enqueue, or single enqueues this many at once */
const FILL_BATCH = 1000;
const FILL_CONCURRENCY = 50;

/**
 * Most jobs go to 10 hot names, every 10th to one of the others: as `pnpm bench:regression`.
 * @param {number} index
 * @returns {string}
 */
function nameOf(index) {
    // The lanes: every name in turn
    if (args.even) {
        return sent[index % sent.length];
    }

    const hot = Math.min(10, sent.length);

    return index % 10 === 9 && sent.length > hot
        ? sent[hot + (Math.floor(index / 10) % (sent.length - hot))]
        : sent[(index - Math.floor(index / 10)) % hot];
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

/** @param {object} data */
function write(data) {
    writeFileSync(join(String(args.out), `${role}${suffix}.json`), JSON.stringify(data));
}

let completed = 0;
/** The lanes: the jobs whose handler threw, and the first error */
let handlerFailures = 0;
/** @type {string | null} */
let firstError = null;
/** @type {number[]} `--stamps`: the time of each completion, in ms since the epoch */
const stamps = [];
/** @type {number[]} `--report-every`: the latencies since the last report */
const recent = [];
/** The burst's jobs that the worker completed in the window */
let burstCompleted = 0;
/** @type {number[]} The time from enqueue to handler start of the jobs of the window */
const latencies = [];
let inWindow = false;
const scheduleCount = Number(args.schedules);
/** @type {[key: string, slotMs: number | null, startMs: number][]} The scheduled jobs that this worker started */
const scheduled = [];
const backlog = Number(args.backlog);
const backlogPerName = Number(args['backlog-per-name']);
/** @type {PromiseWithResolvers<void>} The throughput's window starts at the first completion */
const firstDone = Promise.withResolvers();
/** @type {PromiseWithResolvers<boolean>} and ends at the last of the backlog, if it comes before the end */
const drained = Promise.withResolvers();
let firstAt = 0;
let lastAt = 0;
const queue = await adapter.open({
    url,
    dialect: args.dialect,
    names: Object.fromEntries(names.map(name => [name, {}])),
    concurrency: CONCURRENCY,
    ...NAME_CONCURRENCY && { nameConcurrency: NAME_CONCURRENCY },
    // The lanes and the sweep (their processes have an instance): a backlog to start with
    ...args.instance && { backlogged: true },
    pollIntervalMs: POLL_INTERVAL_MS,
    role,
    ...scheduleCount && { schedules: { count: scheduleCount, cron: String(args.cron), index: Number(args.index) } },
    /**
     * @param {string} _name
     * @param {{ t?: number, s?: string, index?: number, w?: number, d?: number }} payload
     * @param {AbortSignal} [_signal]
     * @param {number} [slotMs]
     */
    handler: async (_name, payload, _signal, slotMs) => {
        if (payload.s) {
            scheduled.push([payload.s, slotMs ?? null, Date.now()]);
        }

        if (inWindow && payload.t) {
            latencies.push(Date.now() - payload.t);
            recent.push(Date.now() - payload.t);
        }

        if (payload.t) {
            journal('s', Number(payload.index));
        }

        if (payload.d) {
            await sleep(payload.d);
        }

        if (realistic) {
            try {
                await work(Number(payload.index ?? 0));
            } catch (error) {
                handlerFailures++;
                firstError ??= String(error).slice(0, 500);
                throw error;
            }
        }

        // A job of the burst: a slow one, apart from the others
        if (payload.w) {
            await sleep(payload.w);

            if (inWindow) {
                burstCompleted++;
            }

            return;
        }

        completed++;

        if (args.stamps) {
            stamps.push(performance.timeOrigin + performance.now());
        }

        if (payload.t) {
            journal('d', Number(payload.index));
        }

        if (backlog) {
            lastAt = performance.now();

            if (completed === 1) {
                firstAt = lastAt;
                firstDone.resolve();
            }

            if (completed === backlog) {
                drained.resolve(true);
            }
        }
    },
});

if (role === 'setup') {
    // A business table for the producer's transactions
    if (mysql) {
        const pool = createPool({ uri: businessUrl });

        await pool.query('CREATE TABLE IF NOT EXISTS orders (id BIGINT PRIMARY KEY, digest TEXT)');
        await pool.end();
    } else {
        const pool = new Pool({ connectionString: businessUrl });

        await pool.query('CREATE TABLE IF NOT EXISTS orders (id bigint PRIMARY KEY, digest text)');
        await pool.end();
    }

    if (backlog) {
        // run.mjs reads the queue's storage before the backlog, then writes `fill`
        writeFileSync(join(String(args.out), 'filling'), '');

        await untilParentWrites('fill');

        await fill(backlog, {});
    }

    if (burst) {
        await fill(burst, { w: Number(args['burst-wait-ms']) });
    }

    // The lanes: a backlog on every name, the names in turn, so that each holds jobs from the start of the run
    if (backlogPerName) {
        const startedAt = performance.now();

        if (args.interleave) {
            await fillInTurn(backlogPerName);
        } else {
            // Each job its own row of orders: ids below 0, apart from the producer's
            for (const [position, name] of names.entries()) {
                await fill(backlogPerName, {}, name, -(position * backlogPerName) - backlogPerName);
            }
        }

        write({
            enqueued: backlogPerName * names.length, fillSeconds: (performance.now() - startedAt) / 1000,
            // In turn, a call takes FILL_BATCH / names jobs: at 1000 names, one (fillInTurn())
            bulk: Boolean(queue.enqueueMany) && (!args.interleave || FILL_BATCH / names.length >= 2),
        });
    }

    await queue.stop();
} else if (role === 'worker' && args.stamps) {
    // One of several workers on the backlog: run.mjs keeps the window
    const done = new Promise((resolve) => {
        process.once('SIGUSR2', resolve);
    });

    await queue.start();
    writeFileSync(join(String(args.out), `ready-${args.index}`), '');
    await done;
    writeFileSync(join(String(args.out), `worker-${args.index}.json`), JSON.stringify({ stamps }));
    await queue.stop();
} else if (role === 'worker' && backlog) {
    const done = new Promise((resolve) => {
        process.once('SIGUSR2', resolve);
    });

    await queue.start();
    await firstDone.promise;
    // run.mjs reads the counters from here
    writeFileSync(join(String(args.out), 'first'), '');

    const emptied = await Promise.race([drained.promise, sleep(Number(args.measure) * 1000, false)]);
    // The jobs after the first: in the window, or all of them up to the last
    const count = (emptied ? backlog : completed) - 1;
    const endAt = emptied ? lastAt : performance.now();

    write({ completed: count, seconds: (endAt - firstAt) / 1000, drained: emptied });
    // run.mjs reads the counters, then signals
    await done;
    await queue.stop();
} else if (role === 'worker' && scheduleCount) {
    const index = String(args.index);
    const done = new Promise((resolve) => {
        process.once('SIGUSR2', resolve);
    });

    await queue.start();
    writeFileSync(join(String(args.out), `ready-${index}`), '');
    // run.mjs reads the counters of the window, waits for the late jobs, then signals
    await done;

    writeFileSync(join(String(args.out), `worker-${index}.json`), JSON.stringify({ scheduled }));
    await queue.stop();
} else if (role === 'worker') {
    const warmupMs = Number(args.warmup) * 1000;
    const measureMs = Number(args.measure) * 1000;

    // The lanes: open, not started, until `go`: a backlog's jobs that ran before it would be in no report
    if (!args.instance) {
        await queue.start();
    }

    // run.mjs starts the producer and the window once the worker is ready
    writeFileSync(join(String(args.out), `ready${suffix}`), '');

    // and says when: the windows of a phase start together, after the slowest worker is ready, so this one counts its
    // warm-up and window from then, not from its own ready
    await untilParentWrites('go');

    await sleep(warmupMs);

    const windowAt = Date.now();
    const before = completed;
    let peakRss = process.memoryUsage.rss();
    const rss = setInterval(() => {
        peakRss = Math.max(peakRss, process.memoryUsage.rss());
    }, RSS_INTERVAL_MS);

    inWindow = true;

    // The completions and the latencies of each part of the window
    const reportMs = Number(args['report-every']) * 1000;
    let reported = completed;
    let failedReported = 0;
    let lastReportAt = Date.now();
    const report = () => {
        appendFileSync(join(String(args.out), `progress${suffix}.jsonl`), `${JSON.stringify({
            at: Date.now(), completed: completed - reported, latencyP50Ms: percentile(recent, 0.5),
            latencyP99Ms: percentile(recent, 0.99), rssMB: process.memoryUsage.rss() / MB,
            // Several workers: run.mjs takes the percentiles of all of them, and the jobs that failed in the part
            ...args.instance && { latencies: recent.slice(), failed: handlerFailures - failedReported },
        })}\n`);
        reported = completed;
        failedReported = handlerFailures;
        recent.length = 0;
        lastReportAt = Date.now();
    };
    // The lanes: a report at each multiple of the part from `go`, on the clock, not after the last one (an interval
    // drifts on a busy event loop); the last at the window's end. run.mjs takes the reports in order
    const ticking = reportMs && args.instance ? reportOnTheClock(windowAt, reportMs, measureMs, report) : null;
    const progress = reportMs && !args.instance ? setInterval(report, reportMs) : null;

    // The lanes: the library starts in the window, which counts the jobs that it runs from its first
    if (args.instance) {
        await queue.start();
    }

    await sleep(Math.max(0, windowAt + measureMs - Date.now()));
    await ticking;
    clearInterval(progress ?? undefined);

    // The window's last part: its tick may come after the window; unless it came just now
    if (progress && Date.now() - lastReportAt > reportMs / 2) {
        report();
    }

    inWindow = false;
    clearInterval(rss);
    write({
        // How the adapter mapped the settings, where its library differs: `nameConcurrency` of the idle workload
        ...queue.limits?.length && { limits: queue.limits },
        completed: completed - before,
        ...burst && { burstCompleted },
        ...args.instance && { failed: handlerFailures, firstError },
        latencyP50Ms: percentile(latencies, 0.5),
        latencyP99Ms: percentile(latencies, 0.99),
        // The most of the readings in the window, and at its ends
        workerPeakRssMB: Math.max(peakRss, process.memoryUsage.rss()) / MB,
        // The realistic job's connections to the business table, not the library's: run.mjs leaves them out
        businessConnections: workPg?.totalCount ?? 0,
    });
    // The resilience runs (journals): the jobs drain after the window, as long as run.mjs waits for them
    await untilParentWrites('stop', args.journal ? Number.POSITIVE_INFINITY : STOP_TIMEOUT_MS);
    await queue.stop();
    await workPg?.end();
    await workMysql?.end();
} else if (Number(args.rate) === 0) {
    // The idle producer: the library's enqueue side for the names, open through the window, with no jobs to send
    writeFileSync(join(String(args.out), 'producer_ready'), '');

    // run.mjs starts the windows of a phase together (see the worker)
    await untilParentWrites('go');

    await sleep((Number(args.warmup) + Number(args.measure)) * 1000);
    write({ enqueued: 0, businessConnections: 0 });
    await untilParentWrites('stop', STOP_TIMEOUT_MS);
    await queue.stop();
} else {
    // The producer: each job in a transaction with an INSERT into orders, at a steady rate. The lanes' producers open
    // with the workers, and all start at run.mjs's `go`: their reports share its clock
    if (args.instance) {
        writeFileSync(join(String(args.out), `ready${suffix}`), '');
        await untilParentWrites('go');
    }

    const rate = Number(args.rate);
    const endAt = Date.now() + ((Number(args.warmup) + Number(args.measure)) * 1000);
    const measureFrom = Date.now() + (Number(args.warmup) * 1000);
    /** @type {number[]} The time of each enqueue call after the warm-up, in or after the transaction */
    const enqueueMs = [];
    /**
     * @param {() => Promise<void>} enqueue
     * @returns {Promise<void>} the enqueue, its time noted after the warm-up
     */
    const timed = async (enqueue) => {
        const startedAt = performance.now();

        await enqueue();

        if (Date.now() >= measureFrom) {
            enqueueMs.push(performance.now() - startedAt);
        }
    };
    const loops = Number(args.producers);
    const pgPool = mysql ? null : new Pool({ connectionString: businessUrl, max: Math.max(2, loops) });
    /** The jobs that threw, of the resilience runs: the producer goes on */
    let failed = 0;

    // A connection that the server closed, while idle in the pool
    pgPool?.on('error', () => {});
    const mysqlPool = mysql ? createPool({ uri: businessUrl, connectionLimit: Math.max(2, loops) }) : null;
    // One string for every job: its bytes, not its making, are what the run measures
    const pad = Number(args['payload-bytes']) ? randomBytes(Number(args['payload-bytes']) / 2).toString('hex') : null;
    let index = Number(process.pid) * 1_000_000;
    // The lanes: the enqueues of each part of the run
    const reportMs = Number(args['report-every']) * 1000;
    let reported = index;
    const reportEnqueues = () => {
        appendFileSync(join(String(args.out), `progress${suffix}.jsonl`),
            `${JSON.stringify({ at: Date.now(), enqueued: index - reported })}\n`);
        reported = index;
    };
    const ticking = reportMs && args.instance
        ? reportOnTheClock(measureFrom, reportMs, endAt - measureFrom, reportEnqueues)
        : null;

    // Each loop at rate / loops, staggered
    await Promise.all(Array.from({ length: loops }, async (_, loop) => {
        for (let next = Date.now() + (loop * 1000 / rate); Date.now() < endAt; next += loops * 1000 / rate) {
            await sleep(Math.max(0, next - Date.now()));
            index++;

            const name = nameOf(index);
            const id = index;
            // `t` at the call: the latency runs from the enqueue
            const payload = () => ({ index: id, t: Date.now(), ...pad && { pad }, ...JOB_MS && { d: JOB_MS } });
            /**
             * Enqueues in the business transaction, when the library can.
             * @param {any} client
             * @returns {Promise<void> | undefined}
             */
            const enqueueIn = client => (adapter.transactional
                ? timed(() => queue.enqueue(name, payload(), { client }))
                : undefined);

            try {
                await send(id, enqueueIn);
            } catch (error) {
                if (!args.journal) {
                    throw error;
                }

                failed++;
                continue;
            }

            // A library without transactional enqueue: after the COMMIT, on its own connection. A crash between the two
            // loses the job: not atomic
            if (!adapter.transactional) {
                try {
                    await timed(() => queue.enqueue(name, payload()));
                    journal('e', id);
                } catch (error) {
                    if (!args.journal) {
                        throw error;
                    }

                    failed++;
                }
            }
        }
    }));

    // The last report, at the end: after the last enqueue, which may end a little later
    await ticking;

    if (ticking && index > reported) {
        reportEnqueues();
    }

    /**
     * The business row of a job, and its enqueue when the library takes the transaction.
     * @param {number} id
     * @param {(client: any) => Promise<void> | undefined} enqueueIn
     * @returns {Promise<void>}
     */
    async function send(id, enqueueIn) {
        if (queue.transaction) {
            // The library's own client: a Knex transaction
            /** @type {(client: any, query: (sql: string, values: any[]) => Promise<unknown>) => Promise<void>} */
            const insertAndEnqueue = async (client, query) => {
                await query('INSERT INTO orders (id) VALUES (?)', [id]);
                await enqueueIn(client);
            };

            await queue.transaction(insertAndEnqueue);
        } else if (pgPool) {
            const client = await pgPool.connect();
            /** @type {Error | undefined} A broken connection leaves the pool */
            let broken;

            try {
                await client.query('BEGIN');
                await client.query('INSERT INTO orders (id) VALUES ($1)', [id]);
                await enqueueIn(client);
                await client.query('COMMIT');
            } catch (error) {
                broken = /** @type {Error} */ (error);
                throw error;
            } finally {
                client.release(broken);
            }
        } else if (mysqlPool) {
            const connection = await mysqlPool.getConnection();

            try {
                await connection.beginTransaction();
                await connection.query('INSERT INTO orders (id) VALUES (?)', [id]);
                await enqueueIn(connection);
                await connection.commit();
            } finally {
                connection.release();
            }
        }

        journal('c', id);

        if (adapter.transactional) {
            journal('e', id);
        }
    }

    write({
        enqueued: index - (Number(process.pid) * 1_000_000),
        enqueueP50Ms: percentile(enqueueMs, 0.5),
        enqueueP99Ms: percentile(enqueueMs, 0.99),
        // The connections of the business transactions (PostgreSQL), not the library's: run.mjs leaves them out
        businessConnections: pgPool?.totalCount ?? 0,
        ...args.journal && { failed },
    });
    await untilParentWrites('stop', STOP_TIMEOUT_MS);
    await queue.stop();
    await pgPool?.end();
    await mysqlPool?.end();
}

/**
 * The backlog of the throughput, or the burst: `count` jobs of the first name, with the library's bulk enqueue if it
 * has one, in batches; else single enqueues, FILL_CONCURRENCY at once. Not in a business transaction.
 * @param {number} count
 * @param {Record<string, number>} extra of each payload
 * @param {string} [name] the first name by default; the lanes, each name
 * @param {number | null} [firstId] the lanes: the id of the first job, and no `setup.json`
 * @returns {Promise<void>}
 */
async function fill(count, extra, name = names[0], firstId = null) {
    const payloads = Array.from({ length: count }, (_, index) => ({ index: (firstId ?? 0) + index, ...extra }));
    const startedAt = performance.now();

    if (queue.enqueueMany) {
        for (let first = 0; first < count; first += FILL_BATCH) {
            await queue.enqueueMany(name, payloads.slice(first, first + FILL_BATCH));
        }
    } else {
        let next = 0;

        await Promise.all(Array.from({ length: FILL_CONCURRENCY }, async () => {
            while (next < count) {
                await queue.enqueue(name, payloads[next++]);
            }
        }));
    }

    if (firstId === null) {
        write({
            enqueued: count, fillSeconds: (performance.now() - startedAt) / 1000, bulk: Boolean(queue.enqueueMany),
        });
    }
}

/**
 * The sweep's backlog: `perName` jobs on each name, the names in turn, FILL_CONCURRENCY calls at once. With the
 * library's bulk enqueue, a call takes FILL_BATCH / names jobs of a name (at least 1): the oldest jobs then come from
 * many names, as producers would send them.
 * @param {number} perName
 * @returns {Promise<void>}
 */
async function fillInTurn(perName) {
    const size = queue.enqueueMany ? Math.max(1, Math.floor(FILL_BATCH / names.length)) : 1;
    /** @type {[string, Record<string, number>[]][]} */
    const calls = [];

    for (let first = 0; first < perName; first += size) {
        for (const [position, name] of names.entries()) {
            const count = Math.min(size, perName - first);

            calls.push([name, Array.from({ length: count }, (_, offset) => ({
                index: -(position * perName) - first - offset - 1,
            }))]);
        }
    }

    let next = 0;

    await Promise.all(Array.from({ length: FILL_CONCURRENCY }, async () => {
        while (next < calls.length) {
            const [name, payloads] = calls[next++];

            await (queue.enqueueMany && payloads.length > 1
                ? queue.enqueueMany(name, payloads)
                : queue.enqueue(name, payloads[0]));
        }
    }));
}

/**
 * Calls `report` at each multiple of `everyMs` from `fromMs` up to `forMs`, on the clock.
 * @param {number} fromMs
 * @param {number} everyMs
 * @param {number} forMs
 * @param {() => void} report
 * @returns {Promise<void>} after the last
 */
async function reportOnTheClock(fromMs, everyMs, forMs, report) {
    for (let part = 1; part * everyMs <= forMs; part++) {
        await sleep(Math.max(0, fromMs + (part * everyMs) - Date.now()));
        report();
    }
}

/**
 * Waits for a file of run.mjs in the output directory. Exits when run.mjs is gone: its child would wait for ever.
 * @param {string} name
 * @param {number} [timeoutMs] then returns without it
 * @returns {Promise<void>}
 */
async function untilParentWrites(name, timeoutMs = Number.POSITIVE_INFINITY) {
    const deadline = Date.now() + timeoutMs;

    while (!existsSync(join(String(args.out), name)) && Date.now() < deadline) {
        if (process.ppid !== PARENT) {
            // oxlint-disable-next-line unicorn/no-process-exit -- a script whose parent is gone
            process.exit(1);
        }

        await sleep(GO_POLL_MS);
    }
}

// The libraries can leave timers and sockets behind
// oxlint-disable-next-line unicorn/no-process-exit -- a script
process.exit(0);
