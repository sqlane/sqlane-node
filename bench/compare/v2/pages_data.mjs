// The data of the benchmark pages (pages.mjs): the passes' CSVs and meta.json, read here and nowhere else, the
// numbers of each chart cell, and the formats of the pages. No dependencies.
//
// A cell of a chart is a value, a failure (the setup could not run: its plain reason) or a step that did not keep up
// (its status in words). The medians of a fixed-rate step are of its measured windows, those after the warm-up
// (meta.json settings.warmupMs), as stage.mjs measures them.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const ROOT = resolve(import.meta.dirname, '../../..');
export const RESULTS = resolve(import.meta.dirname, 'results');
/** The results' folder from the root of the repository, for the pages' links and commands */
export const RESULTS_PATH = 'bench/compare/v2/results';

/** The passes of the pages */
export const DRAIN = 'drain_2';
export const FIXED = 'full_5';
/** The best case: not realistic, an upper bound (its meta.json's first note) */
export const CEILING = 'drain_ceiling';
/** The idle cost of both pages, by lanes and worker processes, measured after the harness stopped polling */
export const IDLE = 'idle_2';
/** The first pass with that harness, 100 lanes × 1 only: in the history, replaced by IDLE */
export const IDLE_OLD = 'idle_1';
/** The passes of the history: the ones that the pages above replaced */
export const HISTORY = ['drain_1', 'drain_io_check'];

// ---- CSV and meta.json ----

/**
 * @param {string} text A CSV file with a header; a field may be quoted.
 * @returns {Record<string, string>[]}
 */
export function parseCsv(text) {
    const [head, ...lines] = text.trim().split('\n');
    const cols = head.split(',');

    return lines.map((line) => {
        const fields = [];
        let field = '';
        let quoted = false;

        for (let i = 0; i < line.length; i++) {
            const ch = line[i];

            if (ch === '"' && quoted && line[i + 1] === '"') {
                field += '"';
                i++;
            } else if (ch === '"') {
                quoted = !quoted;
            } else if (ch === ',' && !quoted) {
                fields.push(field);
                field = '';
            } else {
                field += ch;
            }
        }

        fields.push(field);
        return Object.fromEntries(cols.map((c, i) => [c, fields[i] ?? '']));
    });
}

/**
 * @param {string} id A pass.
 * @param {string} file
 * @returns {string} The text of a file of a pass.
 */
const text = (id, file) => readFileSync(resolve(RESULTS, id, file), 'utf8');

/**
 * @param {string} id A pass.
 * @param {string} file
 * @returns {string[]} The columns of a CSV of a pass, in order.
 */
export const columnsOf = (id, file) => text(id, file).split('\n', 1)[0].split(',');

export const num = (/** @type {string | undefined} */ x) => (x === '' || x === undefined ? 0 : Number(x));

/**
 * @param {number[]} xs
 * @returns {number} The median.
 */
export function median(xs) {
    const v = xs.filter(Number.isFinite).toSorted((a, b) => a - b);
    const m = v.length >> 1;

    return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

/**
 * @param {number[]} xs
 * @returns {number} The sum, in order.
 */
export function sum(xs) {
    let s = 0;

    for (const x of xs) {
        s += x;
    }

    return s;
}

/**
 * @typedef {object} Pass
 * @property {string} id
 * @property {any} meta Its meta.json.
 * @property {Record<string, string>[]} steps Its steps.csv: a row per step (fixed rate) or run (drain).
 * @property {Record<string, string>[]} windows Its windows.csv.
 * @property {Map<string, Record<string, string>[]>} measured A fixed-rate pass's windows after the warm-up, by
 *     `lib|lanes|workers|rate`.
 */

/** @type {Map<string, Pass>} */
const passes = new Map();

/**
 * @param {string} id
 * @returns {Pass} A pass, read once.
 */
export function pass(id) {
    const known = passes.get(id);

    if (known) {
        return known;
    }

    const meta = JSON.parse(text(id, 'meta.json'));
    const windows = parseCsv(text(id, 'windows.csv'));
    /** @type {Map<string, Record<string, string>[]>} */
    const measured = new Map();

    if (meta.kind !== 'drain') {
        for (const w of windows.filter(x => num(x.t_s) * 1000 > meta.settings.warmupMs)) {
            const key = `${w.lib}|${w.lanes}|${w.workers}|${w.rate}`;

            measured.set(key, [...(measured.get(key) ?? []), w]);
        }
    }

    const p = { id, meta, steps: parseCsv(text(id, 'steps.csv')), windows, measured };

    passes.set(id, p);
    return p;
}

/**
 * @param {string} id A fixed-rate pass.
 * @param {{ lib: string, lanes: number, workers: number, rate: number }} at
 * @returns {Record<string, string>[]} The measured windows of the step.
 */
export function windowsOf(id, { lib, lanes, workers, rate }) {
    const ws = pass(id).measured.get(`${lib}|${lanes}|${workers}|${rate}`);

    if (!ws?.length) {
        throw new Error(`${id}: no measured windows of ${lib} ${lanes} × ${workers} at ${rate}/s`);
    }

    return ws;
}

// ---- the libraries ----

/**
 * The libraries in the order of every chart and table, whatever their numbers: sqlane, then by the GitHub stars of
 * their repository on 2026-12-22 (BullMQ on PostgreSQL is BullMQ's project, right after BullMQ on Redis).
 *
 * @type {{ id: string, name: string, stars: number | null }[]}
 */
export const LIBS = [
    { id: 'sqlane', name: 'sqlane', stars: null },
    { id: 'bullmq-redis', name: 'BullMQ on Redis', stars: 9693 }, // taskforcesh/bullmq
    { id: 'bullmq-pg', name: 'BullMQ on PostgreSQL', stars: 9693 }, // taskforcesh/bullmq
    { id: 'river', name: 'River', stars: 6030 }, // riverqueue/river
    { id: 'pg-boss', name: 'pg-boss', stars: 4230 }, // timgit/pg-boss
    { id: 'graphile-worker', name: 'Graphile Worker', stars: 2467 }, // graphile/worker
    { id: 'sidequest', name: 'Sidequest', stars: 1025 }, // sidequestjs/sidequest
    { id: 'boring-node-queue', name: 'Boring Node Queue', stars: 168 }, // boringnode/queue
];
export const IDS = LIBS.map(l => l.id);
export const STARS_DATE = 'December 22, 2026';
export const NAME = Object.fromEntries(LIBS.map(l => [l.id, l.name]));

for (const id of [DRAIN, FIXED, CEILING, IDLE, IDLE_OLD, ...HISTORY]) {
    const { meta } = pass(id);

    if (IDS.toSorted().join(',') !== Object.keys(meta.libs).toSorted().join(',')) {
        throw new Error(`LIBS does not list the libraries of ${id}`);
    }

    for (const l of LIBS) {
        if (meta.libs[l.id].name !== l.name) {
            throw new Error(`${id}: ${l.id} is named ${meta.libs[l.id].name}, LIBS says ${l.name}`);
        }
    }
}

/** The libraries on PostgreSQL, sqlane among them */
export const POSTGRES = IDS.filter(id => pass(DRAIN).meta.libs[id].backend === 'postgres');

// ---- the environment: the limits of the containers, from the harness's source ----

const stageSource = readFileSync(resolve(import.meta.dirname, 'stage.mjs'), 'utf8');
const jobSource = readFileSync(resolve(import.meta.dirname, 'job.mjs'), 'utf8');
const procSource = readFileSync(resolve(import.meta.dirname, 'proc.mjs'), 'utf8');

/**
 * @param {string} source
 * @param {RegExp} re
 * @returns {string} The first group of its match.
 */
function constant(source, re) {
    const m = re.exec(source);

    if (!m) {
        throw new Error(`the harness has no ${re} any more`);
    }

    return m[1];
}

const cpuList = (/** @type {string} */ key) => constant(stageSource, new RegExp(`${key}: '([\\d,]+)'`, 'u'));
const integer = (/** @type {string} */ s) => Number(s.replaceAll('_', ''));

export const env = {
    memoryGb: Number(constant(stageSource, /const MEMORY = '(\d+)g'/u)),
    rttMs: 2 * Number(constant(stageSource, /netem\$\{[^}]*' delay ([\d.]+)ms'/u)),
    gbit: Number(constant(stageSource, /netem\$\{[^}]*\} rate (\d+)gbit/u)),
    pgConnections: integer(constant(stageSource, /PG_CONNECTIONS = ([\d_]+)/u)),
    redisClients: integer(constant(stageSource, /REDIS_CLIENTS = ([\d_]+)/u)),
    setupMinutes: Number(constant(stageSource, /SETUP_MS = (\d+) \* 60_000/u)),
    maxWalSize: constant(stageSource, /PG_MAX_WAL_SIZE = '(\d+)GB'/u),
    sharedBuffers: constant(stageSource, /shared_buffers=(\d+)GB/u),
    appendfsync: constant(stageSource, /--appendfsync (\w+)/u),
    businessPool: integer(constant(stageSource, /BUSINESS_POOL = ([\d_]+)/u)),
    oneProducerUpTo: integer(constant(stageSource, /ONE_PRODUCER_UP_TO = ([\d_]+)/u)),
    producers: integer(constant(stageSource, /const PRODUCERS = (\d+)/u)),
    cpus: {
        db: cpuList('db'),
        producers: cpuList('producers'),
        workers: constant(stageSource, /workers: \[([^\]]+)\]/u).replaceAll(/[' ]/gu, ''),
        counters: cpuList('counters'),
    },
    payloadBytes: integer(constant(jobSource, /PAYLOAD_BYTES = ([\d_]+)/u)),
    ioMs: Number(constant(jobSource, /IO_MS = (\d+)/u)),
    tickMs: Number(constant(procSource, /TICK_MS = (\d+)/u)),
};

/** The CPU columns of a window, in the parts of the charts: the database or Redis, the workers, the app adding jobs */
export const CPU_PARTS = ['Database or Redis', 'Workers', 'App adding jobs'];

// ---- failures in words ----

/**
 * @param {string} note The note of a failed run or step.
 * @returns {string} Its cause in plain words, for a chart's cell.
 */
export function reason(note) {
    const conn = /connections: needs (\d+) of PostgreSQL's (\d+)(?:, (\d+) of Redis's (\d+))?/u.exec(note);

    if (conn) {
        return conn[3] && Number(conn[3]) > Number(conn[4]) ? 'Redis client limit' : 'connection limit';
    }

    if (/redis out of memory/iu.test(note)) {
        return 'Redis out of memory';
    }

    if (/postgres out of memory/iu.test(note)) {
        return 'out of memory';
    }

    if (/start timeout|setup timeout/u.test(note)) {
        return 'did not start';
    }

    if (/fill over cap/u.test(note)) {
        return 'slow to add jobs';
    }

    throw new Error(`no plain reason for: ${note}`);
}

/** The reasons of reason() in a word or two, for a chart's cell too narrow for them: the table under it has them all */
export const SHORT_REASON = /** @type {Record<string, string>} */ ({
    'connection limit': 'connections', 'Redis client limit': 'Redis clients', 'out of memory': 'memory',
    'Redis out of memory': 'memory', 'did not start': 'no start', 'slow to add jobs': 'slow to add',
});

/**
 * @param {string} note The note of a failed run or step.
 * @returns {string} What happened, with its numbers: `needed 4,562 of PostgreSQL's 4,000 connections`.
 */
export function detail(note) {
    const CONN = /connections: needs (\d+) of PostgreSQL's (\d+)(?:, (\d+) of Redis's (\d+))?( with \d+ producers)?/u;
    let m = CONN.exec(note);

    if (m) {
        const tail = m[5] ? `, with ${/\d+/u.exec(m[5])?.[0]} processes adding jobs` : '';

        return m[3] && Number(m[3]) > Number(m[4])
            ? `needed ${int(Number(m[3]))} of Redis's ${int(Number(m[4]))} clients${tail}; it did not run`
            : `needed ${int(Number(m[1]))} of PostgreSQL's ${int(Number(m[2]))} connections${tail}; it did not run`;
    }

    m = /(postgres|redis) out of memory at (\d+) jobs/u.exec(note);

    if (m) {
        return `${m[1] === 'redis' ? 'Redis' : 'PostgreSQL'} ran out of its ${env.memoryGb} GB at ${int(Number(m[2]))} jobs `
            + 'added';
    }

    m = /postgres out of memory \((\d+) connections\)/u.exec(note);

    if (m) {
        return `PostgreSQL ran out of its ${env.memoryGb} GB with ${int(Number(m[1]))} connections open`;
    }

    m = /fill over cap: (\d+) of (\d+) jobs in (\d+) min/u.exec(note);

    if (m) {
        return `added ${int(Number(m[1]))} of ${int(Number(m[2]))} jobs in the ${m[3]} minutes allowed`;
    }

    m = /start timeout: .*\((\d+) s,/u.exec(note);

    if (m) {
        return `its workers had not started after ${m[1]} s`;
    }

    m = /setup timeout: over (\d+) minutes/u.exec(note);

    if (m) {
        return `it took over ${m[1]} minutes to start`;
    }

    throw new Error(`no detail for: ${note}`);
}

// ---- cells ----

/**
 * @typedef {{ kind: 'value', value: number, parts?: number[] } | { kind: 'failed', text: string }
 *     | { kind: 'behind', text: string }} Cell
 */

/**
 * @param {Cell} c
 * @returns {number}
 */
export function value(c) {
    if (c.kind !== 'value') {
        throw new Error(`not a value: ${JSON.stringify(c)}`);
    }

    return c.value;
}

/**
 * @param {string} id A drain pass.
 * @param {{ lib: string, lanes: number, workers: number }} at
 * @returns {Record<string, string>} The first run of a shape: it holds the shape's median, min and max.
 */
export function drainRun(id, { lib, lanes, workers }) {
    const run = pass(id).steps.find(r => r.lib === lib && num(r.lanes) === lanes && num(r.workers) === workers);

    if (!run) {
        throw new Error(`${id} has no ${lib} ${lanes} × ${workers}`);
    }

    return run;
}

/**
 * @param {string} lib
 * @param {number} lanes
 * @param {number} workers
 * @param {string} [id] The drain pass.
 * @returns {Cell} The backlog rate, jobs/s: the median over the shape's runs.
 */
export function drainCell(lib, lanes, workers, id = DRAIN) {
    const run = drainRun(id, { lib, lanes, workers });

    return run.status === 'ok' ? { kind: 'value', value: num(run.shape_rate_median) } : { kind: 'failed', text: reason(run.note) };
}

/**
 * @param {{ lib: string, lanes: number, workers: number }} at
 * @param {string} [id] A fixed-rate pass.
 * @returns {Record<string, string>[]} The steps of a stage, by rate.
 */
export const stageSteps = ({ lib, lanes, workers }, id = FIXED) => pass(id).steps
    .filter(r => r.lib === lib && num(r.lanes) === lanes && num(r.workers) === workers)
    .toSorted((a, b) => num(a.rate) - num(b.rate));

/**
 * @param {{ lib: string, lanes: number, workers: number, rate: number }} at
 * @param {string} [id] A fixed-rate pass.
 * @returns {Record<string, string>} The step.
 */
export function stepAt({ rate, ...at }, id = FIXED) {
    const step = stageSteps(at, id).find(r => num(r.rate) === rate);

    if (!step) {
        throw new Error(`${id} has no ${at.lib} ${at.lanes} × ${at.workers} at ${rate}/s`);
    }

    return step;
}

/**
 * @param {{ lib: string, lanes: number, workers: number }} at
 * @param {string} [id] A fixed-rate pass.
 * @returns {string | undefined} The plain reason why the stage could not run: its idle step failed.
 */
export function stageFailure(at, id = FIXED) {
    const failed = stageSteps(at, id).find(r => r.status === 'failed' && num(r.rate) === 0);

    return failed && reason(failed.note);
}

/**
 * @param {string} lib
 * @param {number} lanes
 * @param {number} workers
 * @returns {Cell} The highest rate of new jobs whose step is ok, jobs/s.
 */
export function keptUpCell(lib, lanes, workers) {
    const failure = stageFailure({ lib, lanes, workers });

    if (failure) {
        return { kind: 'failed', text: failure };
    }

    const ok = stageSteps({ lib, lanes, workers }).filter(r => num(r.rate) > 0 && r.status === 'ok').map(r => num(r.rate));

    return ok.length ? { kind: 'value', value: Math.max(...ok) } : { kind: 'behind', text: 'none' };
}

/** The words of a step that did not keep up, for a chart's cell */
const BEHIND = {
    'overloaded': 'fell behind',
    'saturated': 'too slow',
    'enqueue-bound': 'could not add',
    'skipped': 'not run',
};

/**
 * @typedef {object} Metric
 * @property {(ws: Record<string, string>[], lib: string) => number} value Of a step's measured windows.
 * @property {(ws: Record<string, string>[], lib: string) => number[]} [parts] Its parts, for a stacked bar.
 */

/**
 * @param {{ lib: string, lanes: number, workers: number, rate: number }} at
 * @param {Metric} metric
 * @param {{ words?: boolean }} [options] words: a step that is not ok in words of its status; else `fell behind`, as
 *     on the short page.
 * @returns {Cell} The metric of a step of the fixed-rate pass, if it kept up.
 */
export function atRateCell(at, metric, { words = false } = {}) {
    const failure = stageFailure(at);

    if (failure) {
        return { kind: 'failed', text: failure };
    }

    const step = stepAt(at);

    if (step.status === 'failed') {
        return { kind: 'failed', text: reason(step.note) };
    }

    if (step.status !== 'ok') {
        return { kind: 'behind', text: words ? BEHIND[/** @type {keyof typeof BEHIND} */ (step.status)] : 'fell behind' };
    }

    const ws = windowsOf(FIXED, at);

    return { kind: 'value', value: metric.value(ws, at.lib), ...(metric.parts ? { parts: metric.parts(ws, at.lib) } : {}) };
}

/**
 * @param {string} id A fixed-rate pass.
 * @returns {number} The ms of a window.
 */
const windowMs = id => pass(id).meta.settings.windowMs;

/**
 * The CPU rule of the pages: the median over the measured windows of the window's total CPU, the database (and
 * Redis), the worker processes and the producers, in cores.
 *
 * @type {Metric}
 */
export const CORES = {
    value: ws => median(ws.map(w => num(w.cpu_ms_db) + num(w.cpu_ms_redis) + num(w.cpu_ms_workers)
        + num(w.cpu_ms_producer))) / windowMs(FIXED),
    parts: ws => [
        median(ws.map(w => num(w.cpu_ms_db) + num(w.cpu_ms_redis))) / windowMs(FIXED),
        median(ws.map(w => num(w.cpu_ms_workers))) / windowMs(FIXED),
        median(ws.map(w => num(w.cpu_ms_producer))) / windowMs(FIXED),
    ],
};
/** @type {Metric} The traffic at the database's and Redis's end, bytes/s: the workers' and the producers' */
export const NETWORK = {
    value: ws => median(ws.map(w => num(w.net_bytes_db) + num(w.net_bytes_redis))) / (windowMs(FIXED) / 1000),
};
/**
 * @type {Metric} The peak memory of the measured windows, MB: the worker processes', the producers' and Redis's
 *     containers; not PostgreSQL's, whose cgroup memory includes its page cache
 */
export const MEMORY = {
    value: ws => Math.max(...ws.map(w => num(w.mem_bytes_workers) + num(w.mem_bytes_producer) + num(w.mem_bytes_redis)))
        / 1e6,
};
/** @type {Metric} */
export const WAIT_TYPICAL = { value: ws => median(ws.map(w => num(w.lat_p50_ms))) };
/** @type {Metric} */
export const WAIT_SLOWEST = { value: ws => median(ws.map(w => num(w.lat_p99_ms))) };

// ---- the idle cost ----

/**
 * The parts of the idle CPU, ms of a window. BullMQ on Redis counts only Redis: its PostgreSQL container runs, unused.
 *
 * @type {[string, (w: Record<string, string>, lib: string) => number][]}
 */
export const IDLE_PARTS = [
    [CPU_PARTS[0], (w, lib) => (lib === 'bullmq-redis' ? 0 : num(w.cpu_ms_db)) + num(w.cpu_ms_redis)],
    [CPU_PARTS[1], w => num(w.cpu_ms_workers)],
    [CPU_PARTS[2], w => num(w.cpu_ms_producer)],
];

/**
 * @typedef {{ kind: 'value', parts: number[], total: number, net: number } | { kind: 'failed', text: string }} IdleCell
 * parts and total in % of one core, net in bytes/s.
 */

/**
 * The idle cost of a library. Each part is the median over the measured windows of that part. The total is the median
 * of the per-window sum of the parts, not the sum of the parts' medians: the segments of a bar may not add up to it
 * exactly. The network is the traffic between the workers and the database or Redis, counted at the database's and
 * Redis's end only (bytes are counted at both ends, so adding the workers' would count them twice).
 *
 * @param {string} id A fixed-rate pass with 0 jobs/s steps.
 * @param {{ lib: string, lanes: number, workers: number }} at
 * @returns {IdleCell}
 */
export function idleCell(id, { lib, lanes, workers }) {
    const step = pass(id).steps.find(r => r.lib === lib && num(r.lanes) === lanes && num(r.workers) === workers
        && num(r.rate) === 0);

    if (!step) {
        throw new Error(`${id} has no idle ${lib} ${lanes} × ${workers}`);
    }

    if (step.status !== 'ok') {
        return { kind: 'failed', text: reason(step.note) };
    }

    const ws = windowsOf(id, { lib, lanes, workers, rate: 0 });
    const ms = windowMs(id);
    const pct = (/** @type {number} */ x) => (x / ms) * 100;
    const total = (/** @type {Record<string, string>} */ w) => sum(IDLE_PARTS.map(([, part]) => part(w, lib)));

    return {
        kind: 'value',
        parts: IDLE_PARTS.map(([, part]) => pct(median(ws.map(w => part(w, lib))))),
        total: pct(median(ws.map(total))),
        // BullMQ on Redis: Redis only, as its CPU: its PostgreSQL is not used
        net: median(ws.map(w => (lib === 'bullmq-redis' ? 0 : num(w.net_bytes_db)) + num(w.net_bytes_redis))) / (ms / 1000),
    };
}

/**
 * @param {IdleCell} c
 * @returns {{ kind: 'value', parts: number[], total: number, net: number }}
 */
export function idleValue(c) {
    if (c.kind !== 'value') {
        throw new Error(`not a value: ${JSON.stringify(c)}`);
    }

    return c;
}

// ---- formats ----

/**
 * @param {number} v
 * @returns {string} Rounded, with thousands separators.
 */
export function int(v) {
    return Math.round(v).toLocaleString('en-US');
}

/**
 * @param {number} v
 * @param {number} [d] Decimals.
 * @returns {string} With d decimals and thousands separators.
 */
export function dec(v, d = 2) {
    return v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
}
export const times = (/** @type {number} */ v) => `${dec(v, 1)}×`;
export const lanesText = (/** @type {number} */ l) => `${int(l)} lane${l === 1 ? '' : 's'}`;
export const workersText = (/** @type {number} */ w) => `${w} worker process${w === 1 ? '' : 'es'}`;
export const shapeText = (/** @type {number} */ l, /** @type {number} */ w) => `${int(l)} lanes × ${w}`;
export const rateText = (/** @type {number} */ v) => `${int(v)}/s`;
export const ms = (/** @type {number} */ v) => `${int(v)} ms`;
export const coresText = (/** @type {number} */ v) => dec(v, 2);
export const esc = (/** @type {string} */ s) => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

/**
 * @param {string[]} items
 * @returns {string} `a`, `a and b`, `a, b and c`.
 */
export const list = items => (items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);

/**
 * @param {number[]} v
 * @param {(v: number) => string} f
 * @returns {string} `a`, or `a to b` from the least to the most.
 */
export const range = (v, f) => (f(Math.min(...v)) === f(Math.max(...v)) ? f(v[0]) : `${f(Math.min(...v))} to ${f(Math.max(...v))}`);

/**
 * @param {number} v % of one core.
 * @returns {string} 2 decimals: `0.34%`, `<0.01%` for a little, `0` for none; 1 from 10%, none from 100%.
 */
export function pctText(v) {
    if (v === 0) {
        return '0';
    }

    if (v >= 10) {
        return `${dec(v, v >= 100 ? 0 : 1)}%`;
    }

    return dec(v, 2) === '0.00' ? '<0.01%' : `${dec(v, 2)}%`;
}

/**
 * @param {number} v Bytes per second.
 * @returns {string} 3 significant digits in decimal units (1 kB = 1000 B): `172 B/s`, `1.43 kB/s`, `246 kB/s`; whole
 * bytes under 1 kB.
 */
export function bytesText(v) {
    if (v === 0) {
        return '0';
    }

    if (v < 1) {
        return '<1 B/s';
    }

    const units = ['B/s', 'kB/s', 'MB/s', 'GB/s'];
    let x = v;
    let i = 0;

    while (i < units.length - 1 && Number(x.toPrecision(3)) >= 1000) {
        x /= 1000;
        i++;
    }

    return `${i === 0 ? Math.round(x) : Number(x.toPrecision(3))} ${units[i]}`;
}

/**
 * @param {any} m The meta of a pass.
 * @returns {string} Its month, `December 2026`.
 */
export const month = m => new Date(m.created).toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });

/**
 * @param {string} iso
 * @returns {string} The day, `December 21, 2026`.
 */
export const day = iso => new Date(iso).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

/**
 * @param {string} s A text of meta.json.
 * @returns {string} Its numbers of 4 digits or more grouped: 10000 → 10,000.
 */
export const grouped = s => s.replaceAll(/(?<![\w./-])(\d{4,})(?![\w./-])/gu, (_, n) => int(Number(n)));

/**
 * @param {any} meta
 * @param {RegExp} re
 * @returns {string} The first group of the first note of a pass that matches.
 */
export function metaNote(meta, re) {
    const m = meta.notes.map((/** @type {string} */ n) => re.exec(n)).find(Boolean);

    if (!m) {
        throw new Error(`meta.json of ${meta.pass}: no note matches ${re}`);
    }

    return m[1];
}
