// One process of a stage, in a container of its own (stage.mjs starts them): `--role setup`, `worker` or `producer`.
//
//   node proc.mjs --role worker --name worker-1 --shared /shared
//
// It reads the stage from <shared>/stage.json and follows <shared>/control.json, which the runner rewrites for each
// step: { seq, rate, goAt (epoch ms), durationMs, producers, halt }: halt stops the producers early (a backlog over its
// cap, or a failure). It reports each 5 s window of a step, counted from goAt, as a
// line of <shared>/out/<name>.ndjson, and the ids of the jobs that it committed or ran to
// <shared>/ids/<name>-<seq>.bin (float64, appended), for the count of lost and duplicate jobs. Every 250 ms it also
// rewrites <shared>/totals/<name>-<seq>.json, the step's running totals ({ count, errors, done }: done, a producer that
// sent its jobs and has none in flight), so that the runner sees the end of a drain without waiting for a window to
// close. It exits when
// <shared>/stop appears; on an error, it writes <shared>/error/<name> and exits 1.
//
// A drain stage (stage.json `mode: 'drain'`, drain.mjs) has two steps. Step 0, `kind: 'fill'`: each producer adds its
// share of the backlog (`jobs`, job k on lane k mod lanes, in batches of `batch` with `inFlight` batches at once) with
// the library's enqueueMany on the library's own connections, and stops early on `halt`. Step 1, `kind: 'drain'`: a
// worker, ready since its open() but not started, starts its queue at goAt and writes <shared>/started/<name> ({
// startMs }: from goAt to its start's end).
/* oxlint-disable no-await-in-loop -- a producer's loop */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, watch, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { Client, Pool } from 'pg';
import { Histogram, nowUs, payload, work } from './job.mjs';
import { LIBS } from './libs/index.mjs';

const { values: args } = parseArgs({
    options: {
        role: { type: 'string' },
        name: { type: 'string' },
        index: { type: 'string', default: '0' },
        shared: { type: 'string', default: '/shared' },
    },
});
const role = /** @type {'setup' | 'worker' | 'producer'} */ (args.role);
const name = String(args.name);
const index = Number(args.index);
const shared = String(args.shared);
const stage = JSON.parse(readFileSync(join(shared, 'stage.json'), 'utf8'));
const lanes = Array.from({ length: stage.lanes }, (_, lane) => `lane_${String(lane).padStart(5, '0')}`);
/** The business transactions of a producer: as many at once */
const BUSINESS_POOL = 64;
/** A producer takes no more jobs while this many of its jobs are in open transactions: later jobs wait, and their
 *  latency shows it */
const MAX_IN_FLIGHT = 512;
/** A producer commits the jobs that became due once per tick, in one transaction */
const TICK_MS = 10;
const CONTROL_POLL_MS = 100;
/** The control and stop files are re-read on a change of the shared directory (inotify), and at the latest this often,
 *  for a change the watch misses */
const CONTROL_FALLBACK_MS = 1000;
/** The id of a drain's job k: apart from the producers' ids of a step ((index + 1) × 1e12 + seq × 1e9 + n) */
const FILL_ID_BASE = 9e12;

for (const dir of ['out', 'ids', 'error', 'ready', 'totals', 'started']) {
    mkdirSync(join(shared, dir), { recursive: true });
}

process.on('uncaughtException', fail);
process.on('unhandledRejection', fail);

/** @param {unknown} error */
function fail(error) {
    writeFileSync(join(shared, 'error', name), String(error instanceof Error ? error.stack : error));
    // oxlint-disable-next-line unicorn/no-process-exit -- the runner sees the error file
    process.exit(1);
}

/**
 * @typedef {object} Step
 * @property {number} seq
 * @property {number} goAt
 * @property {'fill' | 'drain'} [kind] A step of a drain stage.
 * @property {number} rate
 * @property {number} durationMs
 * @property {number} producers
 * @property {boolean} [halt]
 * @property {number} [jobs] Fill: the backlog, all producers together.
 * @property {number} [batch] Fill: the jobs of one enqueueMany.
 * @property {number} [inFlight] Fill: a producer's batches at once.
 */

/**
 * The control and stop files, kept in memory: re-read on a change of the shared directory, and every
 * CONTROL_FALLBACK_MS. An idle process makes no file system call between them: a poll of the files (10 a second) was
 * most of an idle process's CPU, the same for every library.
 */
const controlFiles = {
    /** @type {Step | null} The last control file that parsed: a read in the middle of its write keeps the previous */
    step: null,
    stopped: false,
    /** @type {(() => void)[]} */
    waiters: [],
    refresh() {
        try {
            this.step = JSON.parse(readFileSync(join(shared, 'control.json'), 'utf8'));
        } catch {
            // Not written yet, or in the middle of a write: the watch sees the end of the write
        }

        this.stopped = existsSync(join(shared, 'stop'));

        for (const resolve of this.waiters.splice(0)) {
            resolve();
        }
    },
};

controlFiles.refresh();
watch(shared, (_, file) => {
    if (file === 'control.json' || file === 'stop') {
        controlFiles.refresh();
    }
});
setInterval(() => controlFiles.refresh(), CONTROL_FALLBACK_MS);

/** @returns {Step | null} */
const control = () => controlFiles.step;
const stopped = () => controlFiles.stopped;
/** @returns {Promise<void>} When the control or stop file may have changed */
const changed = () => new Promise((/** @type {(value?: unknown) => void} */ resolve) => {
    controlFiles.waiters.push(resolve);
});

/**
 * The windows of the current step, written at each boundary (and a little after, for the jobs that end on it).
 */
class Windows {
    /** @type {Map<number, Record<string, any>>} */
    open = new Map();
    seq = -1;
    goAt = 0;
    /** @type {number[]} */
    ids = [];
    /** The running totals of the current step, windows still open included; doneAt: when done (epoch ms) */
    totals = { count: 0, errors: 0, done: false, doneAt: 0 };
    /** @type {ReturnType<typeof setInterval> | undefined} */
    timer;
    /** The totals last written: they are written only when they change */
    written = '';

    /** @param {{ seq: number, goAt: number }} step */
    start({ seq, goAt }) {
        this.flush(Number.POSITIVE_INFINITY);
        this.seq = seq;
        this.goAt = goAt;
        this.totals = { count: 0, errors: 0, done: false, doneAt: 0 };
        this.written = '';
        clearInterval(this.timer);
        this.timer = setInterval(() => this.flush(this.index(Date.now() - 500)), 250);
    }

    /**
     * @param {number} atMs
     * @returns {number} The window of a time: negative before goAt.
     */
    index(atMs) {
        return Math.floor((atMs - this.goAt) / stage.windowMs);
    }

    /**
     * Counts jobs in the window of now and, but for `started`, in the step's totals.
     * @param {'count' | 'errors' | 'started'} key
     * @param {number} [n]
     */
    add(key, n = 1) {
        this.at()[key] += n;

        if (key !== 'started') {
            this.totals[/** @type {'count' | 'errors'} */ (key)] += n;
        }
    }

    /**
     * @param {number} [atMs]
     * @returns {Record<string, any>} The window of now (or atMs) of the current step.
     */
    at(atMs = Date.now()) {
        const w = this.index(atMs);
        let window = this.open.get(w);

        if (!window) {
            window = { seq: this.seq, w, count: 0, started: 0, errors: 0, hist: new Histogram() };
            this.open.set(w, window);
        }

        return window;
    }

    /** @param {number} before Writes the windows before this one. */
    flush(before) {
        const lines = [];

        for (const [w, window] of [...this.open].toSorted(([a], [b]) => a - b)) {
            if (w >= before) {
                break;
            }

            lines.push(JSON.stringify({ ...window, hist: window.hist.toJSON(), rss: process.memoryUsage.rss() }));
            this.open.delete(w);
        }

        if (lines.length) {
            appendFileSync(join(shared, 'out', `${name}.ndjson`), `${lines.join('\n')}\n`);
        }

        // The ids before the totals: a runner that sees a total sees the ids it counts
        if (this.ids.length && this.seq >= 0) {
            appendFileSync(join(shared, 'ids', `${name}-${this.seq}.bin`), Buffer.from(new Float64Array(this.ids).buffer));
            this.ids = [];
        }

        const json = JSON.stringify(this.totals);

        if (this.seq >= 0 && json !== this.written) {
            const file = join(shared, 'totals', `${name}-${this.seq}.json`);

            // Renamed into place: a reader never sees half a file
            writeFileSync(`${file}.tmp`, json);
            renameSync(`${file}.tmp`, file);
            this.written = json;
        }
    }
}

const windows = new Windows();
const adapter = await LIBS[stage.lib]();
const setupStarted = Date.now();
const queue = await adapter.open({
    url: stage.postgresUrl,
    redisUrl: stage.redisUrl,
    lanes,
    perLane: stage.perLane,
    workers: stage.workers,
    processCap: stage.processCap,
    laneLimit: stage.laneLimit ?? true,
    role,
    handler: async (_lane, job) => {
        // Only a worker runs jobs: an adapter that runs them elsewhere would count them as enqueued
        if (role !== 'worker') {
            fail(new Error(`a job ran in the ${role}: the adapter must run jobs in workers only`));
        }

        windows.at().started++;
        windows.at().hist.add(nowUs() - job.at);
        await work(stage.ioMs);
        windows.add('count');
        windows.ids.push(job.id);
    },
});

if (role === 'setup') {
    const business = new Client({ connectionString: stage.postgresUrl });

    await business.connect();
    await business.query('CREATE TABLE IF NOT EXISTS orders (id bigint PRIMARY KEY)');
    await business.end();
    await queue.stop();
    writeFileSync(join(shared, 'ready', name), JSON.stringify({ setupMs: Date.now() - setupStarted }));
    // oxlint-disable-next-line unicorn/no-process-exit -- the libraries can leave timers and sockets behind
    process.exit(0);
}

const drain = stage.mode === 'drain';
let seq = -1;

if (drain && role === 'worker') {
    // Ready with its queue open but not started: it starts at the drain's goAt
    writeFileSync(join(shared, 'ready', name), JSON.stringify({ setupMs: Date.now() - setupStarted }));
    seq = await startDrain();
} else {
    await queue.start();
    writeFileSync(join(shared, 'ready', name), JSON.stringify({ setupMs: Date.now() - setupStarted }));
}

// A drain's producers only fill, on the library's own connections
const business = role === 'producer' && !drain
    ? new Pool({ connectionString: stage.postgresUrl, max: BUSINESS_POOL, idleTimeoutMillis: 0 })
    : null;

business?.on('error', () => {});

while (!stopped()) {
    const step = control();

    if (step && step.seq !== seq) {
        seq = step.seq;
        windows.start(step);

        if (role === 'producer' && step.kind === 'fill') {
            await fillBacklog(step).catch(fail);
            windows.totals.done = true;
            windows.totals.doneAt = Date.now();
            windows.flush(windows.index(Date.now() - 500));
        } else if (role === 'producer' && index < step.producers) {
            await produce(step);
            windows.totals.done = true;
            windows.flush(windows.index(Date.now() - 500));
        }
    }

    await changed();
}

windows.flush(Number.POSITIVE_INFINITY);
await queue.stop();
await business?.end();
// oxlint-disable-next-line unicorn/no-process-exit -- the libraries can leave timers and sockets behind
process.exit(0);

/**
 * A drain's worker: waits for the drain step, then starts its queue at its goAt.
 * @returns {Promise<number>} The drain step's seq, or -1 when the stage stopped first.
 */
async function startDrain() {
    let step = control();

    while (step?.kind !== 'drain') {
        if (stopped()) {
            return -1;
        }

        await changed();
        step = control();
    }

    windows.start(step);
    await sleep(Math.max(0, step.goAt - Date.now()));
    await queue.start();
    writeFileSync(join(shared, 'started', name), JSON.stringify({ startMs: Date.now() - step.goAt }));

    return step.seq;
}

/**
 * A drain's fill: this producer's share of the backlog, the batches i ≡ index (mod producers), `inFlight` at once.
 * Job k goes to lane k mod lanes: every batch spreads over the lanes, and so does the backlog. Its id is
 * FILL_ID_BASE + k; its latency counts from its enqueue. It stops early on the step's halt.
 * @param {Step} step
 * @returns {Promise<void>}
 */
async function fillBacklog({ seq: stepSeq, goAt, jobs = 0, batch = 1000, inFlight = 1, producers }) {
    const batches = Math.ceil(jobs / batch);
    let next = index;
    const loop = async () => {
        while (next < batches) {
            const step = control();

            if (stopped() || step?.seq !== stepSeq || step.halt) {
                return;
            }

            const from = next * batch;
            const to = Math.min(jobs, from + batch);
            /** @type {{ lane: string, payload: Record<string, any> }[]} */
            const list = [];

            next += producers;

            for (let k = from; k < to; k++) {
                const lane = lanes[k % lanes.length];

                list.push({ lane, payload: payload(FILL_ID_BASE + k, lane, nowUs(), stage.payloadBytes) });
            }

            await queue.enqueueMany(list);
            windows.add('count', list.length);

            for (let k = from; k < to; k++) {
                windows.ids.push(FILL_ID_BASE + k);
            }
        }
    };

    // All producers at once, from goAt: the fill's time counts from it
    await sleep(Math.max(0, goAt - Date.now()));
    await Promise.all(Array.from({ length: inFlight }, loop));
}

/**
 * Open loop: job k of this producer is due at goAt + k / rate. Every TICK_MS the producer takes the jobs that became
 * due, without waiting for the jobs before them, and commits them as one business transaction: BEGIN, one multi-row
 * INSERT into orders, the library's enqueueMany (in the transaction where the library can), COMMIT. It takes no more
 * jobs while MAX_IN_FLIGHT of its jobs are in open transactions (later jobs wait, and their latency shows it), and none
 * after the step's end. A job's latency counts from its own due time.
 * @param {{ seq: number, rate: number, goAt: number, durationMs: number, producers: number }} step
 * @returns {Promise<void>}
 */
async function produce({ seq: stepSeq, rate, goAt, durationMs, producers }) {
    const perMs = rate / producers / 1000;
    const total = Math.floor(perMs * durationMs);
    const base = ((index + 1) * 1e12) + (stepSeq * 1e9);
    let sent = 0;
    let inFlight = 0;
    let checkedAt = 0;
    let loggedErrors = 0;
    /**
     * Not awaited: the next tick does not wait for it.
     * @param {{ id: number, lane: string, payload: Record<string, any> }[]} batch
     * @returns {Promise<void>}
     */
    const commit = async (batch) => {
        const size = batch.length;

        try {
            await transaction(batch);
            windows.add('count', size);

            for (const job of batch) {
                windows.ids.push(job.id);
            }
        } catch (error) {
            // The first error of a step goes to the container's log: the windows only count them
            if (!loggedErrors++) {
                console.error(error);
            }

            windows.add('errors', size);
        } finally {
            inFlight -= size;
        }
    };

    await sleep(Math.max(0, goAt - Date.now()));

    while (sent < total) {
        // The control file, read at most every CONTROL_POLL_MS: a read each millisecond would cost the producer CPU
        if (Date.now() - checkedAt >= CONTROL_POLL_MS) {
            const step = control();

            checkedAt = Date.now();

            // A producer that lags sends no job after the step's end: the jobs it did not send make it enqueue-bound
            if (stopped() || step?.seq !== stepSeq || step.halt || checkedAt >= goAt + durationMs) {
                break;
            }
        }

        const due = Math.min(total, Math.floor((Date.now() - goAt) * perMs) + 1, sent + MAX_IN_FLIGHT - inFlight);

        if (due > sent) {
            /** @type {{ id: number, lane: string, payload: Record<string, any> }[]} */
            const batch = [];

            for (; sent < due; sent++) {
                const id = base + sent;
                const lane = lanes[((sent * producers) + index) % lanes.length];

                const dueUs = Math.round((goAt + (sent / perMs)) * 1000);

                batch.push({ id, lane, payload: payload(id, lane, dueUs, stage.payloadBytes) });
            }

            const size = batch.length;

            inFlight += size;
            windows.add('started', size);
            commit(batch);
        }

        // To the next tick, or later when the next job is due later, at most until the next read of the control file
        const next = Math.max(Date.now() + TICK_MS, goAt + (sent / perMs));

        await sleep(Math.max(1, Math.min(CONTROL_POLL_MS, next - Date.now())));
    }

    // oxlint-disable-next-line no-unmodified-loop-condition -- commit() decrements it
    while (inFlight > 0) {
        await sleep(10);
    }
}

/**
 * One business transaction for a tick's jobs: an order row per job, and the jobs.
 * @param {{ id: number, lane: string, payload: Record<string, any> }[]} batch
 * @returns {Promise<void>}
 */
async function transaction(batch) {
    const ids = batch.map(job => job.id);
    const jobs = batch.map(job => ({ lane: job.lane, payload: job.payload }));

    if (queue.transaction) {
        await queue.transaction(async (client, query) => {
            await query(`INSERT INTO orders (id) VALUES ${ids.map(() => '(?)').join(', ')}`, ids);
            await queue.enqueueMany(jobs, client);
        });

        return;
    }

    const client = await /** @type {Pool} */ (business).connect();

    try {
        await client.query('BEGIN');
        await client.query(`INSERT INTO orders (id) VALUES ${ids.map((_, at) => `($${at + 1})`).join(', ')}`, ids);

        if (adapter.transactional) {
            await queue.enqueueMany(jobs, client);
        }

        await client.query('COMMIT');
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
    } finally {
        client.release();
    }

    // Not transactional: after the COMMIT, on the library's own connection. A crash between the two loses the jobs
    if (!adapter.transactional) {
        await queue.enqueueMany(jobs);
    }
}
