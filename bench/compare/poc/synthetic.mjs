// POC only: synthetic results in the schema of the new comparison, to review the chart and the tables before the
// harness exists. The numbers are made up from a toy model of each library; nothing here is measured.
//
// node bench/compare/poc/synthetic.mjs → docs/public/bench/poc/{windows.csv,steps.csv,meta.json},
// docs/performance_poc.md
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '../../..');
const OUT = resolve(ROOT, 'docs/public/bench/poc');
const PAGE = resolve(ROOT, 'docs/performance_poc.md');

const LANES = [10, 100, 500, 1000, 10_000];
const RATES = [1, 10, 100, 1000, 10_000, 50_000];
const WORKERS = [1, 4];
const WINDOW_S = 5;
const STEP_S = 60;
const WARMUP_S = 15;
const JOB_S = 0.022; // 2 ms of CPU + 20 ms of sleep
const PER_LANE = 4;
const FALLBACK_SLOTS = 256;
const BACKLOG_CAP = 1_000_000;
/** As the harness (bench/compare/v2/stage.mjs): a step that keeps its rate but lags is saturated */
const SATURATED_P50_MS = 1000;
const SATURATED_P99_MS = 2000;
const SATURATED_GROWTH_S = 1;

/**
 * A toy model per library: max jobs/s of one worker process, CPU instructions per job (M), idle instructions per lane
 * per second (k), statements' network bytes per job, base memory (MB) and memory per lane (kB), latency floor (ms).
 */
const LIBS = [
    { id: 'sqlane', name: 'sqlane', max: 2700, instr: 3.3, idle: 0.3, net: 2600, mem: 90, memLane: 2, lat: 4, laneLimit: true },
    { id: 'bullmq-redis', name: 'BullMQ on Redis', max: 6800, instr: 3.9, idle: 2.8, net: 9000, mem: 110, memLane: 40, lat: 4, laneLimit: true, afterCommit: true, laneConnections: true },
    { id: 'bullmq-pg', name: 'BullMQ on PostgreSQL', max: 3000, instr: 9.4, idle: 0.8, net: 7000, mem: 110, memLane: 40, lat: 3, laneLimit: true, afterCommit: true },
    { id: 'pg-boss', name: 'pg-boss', max: 4000, instr: 29, idle: 346, net: 21_000, mem: 150, memLane: 12, lat: 5, laneLimit: true },
    { id: 'graphile-worker', name: 'Graphile Worker', max: 1700, instr: 9.5, idle: 1.2, net: 4000, mem: 105, memLane: 1, lat: 4, laneLimit: false },
    { id: 'river', name: 'River', max: 3600, instr: 13.5, idle: 1.4, net: 4500, mem: 125, memLane: 1, lat: 6, laneLimit: false },
    { id: 'sidequest', name: 'Sidequest', max: 140, instr: 16, idle: 1.5, net: 9500, mem: 155, memLane: 6, lat: 59, laneLimit: true, afterCommit: true },
    { id: 'boring-node-queue', name: 'Boring Node Queue', max: 90, instr: 14.6, idle: 0.07, net: 20_000, mem: 145, memLane: 1, lat: 14, laneLimit: false },
];

// A seeded generator, so that the POC data is the same on every run
let seed = 42;
const random = () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;

    return seed / 2_147_483_648;
};
const noise = (value, spread = 0.05) => value * (1 + ((random() - 0.5) * 2 * spread));

/** @type {string[]} */
const windows = [[
    'lib', 'lanes', 'workers', 'rate', 'run', 't_s',
    'enqueued', 'processed', 'backlog', 'lat_p50_ms', 'lat_p99_ms',
    'cpu_ms_db', 'cpu_ms_redis', 'cpu_ms_workers', 'cpu_ms_producer',
    'instr_db', 'instr_redis', 'instr_workers', 'instr_producer',
    'net_bytes_db', 'net_bytes_redis', 'net_bytes_workers', 'net_bytes_producer',
    'mem_bytes_db', 'mem_bytes_redis', 'mem_bytes_workers', 'mem_bytes_producer',
    'host_other_cpu_ms',
].join(',')];
/** @type {string[]} */
const steps = [[
    'lib', 'lanes', 'workers', 'rate', 'run', 'status', 'note', 'slots_per_worker', 'lane_limit',
    'lost', 'duplicated', 'table_bytes', 'dead_rows',
].join(',')];

// About 3 G instructions per second of one core
const ms = instr => instr / 3e6;

for (const lib of LIBS) {
    for (const lanes of LANES) {
        for (const workers of WORKERS) {
            stage(lib, lanes, workers);
        }
    }
}

// The steps of one library, lane count and worker count, rates ascending
function stage(lib, lanes, workers) {
    // BullMQ on Redis opens a blocking connection per queue and worker: 10,000 of them fail in this toy model
    const startFails = lib.id === 'bullmq-redis' && lanes * workers >= 10_000;
    const slots = lib.laneLimit ? lanes * PER_LANE : Math.min(lanes * PER_LANE, FALLBACK_SLOTS);
    const capacity = Math.min(lib.max * (workers === 1 ? 1 : 3.2), (slots * workers) / JOB_S);
    let overloaded = false;

    for (const rate of RATES) {
        const key = [lib.id, lanes, workers, rate, 1];

        if (startFails) {
            steps.push([
                ...key, 'failed', 'connections: one blocking Redis connection per queue', slots, lib.laneLimit,
                '', '', '', '',
            ].join(','));
            continue;
        }

        if (overloaded) {
            steps.push([...key, 'skipped', 'a lower rate overloaded', slots, lib.laneLimit, '', '', '', ''].join(','));
            continue;
        }

        overloaded ||= step({ lib, lanes, workers, rate, key, slots, capacity }) === 'overloaded';
    }
}

// One step: its windows and its row; returns its status
function step({ lib, lanes, workers, rate, key, slots, capacity }) {
    const producerBound = rate >= 50_000 && lib.instr > 20;
    const offered = producerBound ? rate * 0.8 : rate;
    let backlog = 0;
    let status = 'ok';
    let note = '';
    /** @type {{ p50: number, p99: number, backlog: number }[]} */
    const measured = [];

    for (let t = WINDOW_S; t <= STEP_S; t += WINDOW_S) {
        const enqueued = Math.round(noise(offered * WINDOW_S, 0.01));
        const processed = Math.round(Math.min(enqueued + backlog, noise(capacity * WINDOW_S, 0.03)));

        backlog = Math.max(0, backlog + enqueued - processed);
        const perJobMs = backlog > 0 ? (backlog / capacity) * 1000 : 0;
        const p50 = noise(lib.lat + perJobMs, 0.08);
        const p99 = noise((lib.lat * (lib.id === 'pg-boss' ? 30 : 1.5)) + (perJobMs * 1.2), 0.15);

        if (t > WARMUP_S) {
            measured.push({ p50, p99, backlog });
        }
        const idleInstr = lib.idle * 1000 * lanes * WINDOW_S;
        const jobInstr = lib.instr * 1e6 * processed;
        const dbShare = lib.id === 'bullmq-redis' ? 0.05 : 0.45;
        const redisShare = lib.id === 'bullmq-redis' ? 0.4 : 0;
        const instrDb = noise((jobInstr * dbShare) + (idleInstr * 0.9), 0.07);
        const instrRedis = noise(jobInstr * redisShare, 0.07);
        const instrWorkers = noise(
            (jobInstr * (0.95 - dbShare - redisShare)) + (idleInstr * 0.1) + (processed * 6e6),
            0.05,
        );
        const instrProducer = noise(enqueued * 1.2e6, 0.05);
        const net = noise(lib.net * processed, 0.03);

        windows.push([
            ...key, t,
            enqueued, processed, backlog, p50.toFixed(2), p99.toFixed(2),
            ms(instrDb).toFixed(1), ms(instrRedis).toFixed(1), ms(instrWorkers).toFixed(1),
            ms(instrProducer).toFixed(1),
            Math.round(instrDb), Math.round(instrRedis), Math.round(instrWorkers), Math.round(instrProducer),
            Math.round(net * 0.6), lib.id === 'bullmq-redis' ? Math.round(net * 0.4) : 0, Math.round(net * 0.3),
            Math.round(net * 0.1),
            Math.round(noise(1.1e9 + (backlog * 400), 0.01)),
            lib.id === 'bullmq-redis' ? Math.round(noise(20e6 + (backlog * 1500), 0.01)) : 0,
            Math.round(noise(((lib.mem * 1e6) + (lanes * lib.memLane * 1e3)) * workers, 0.02)),
            Math.round(noise(80e6, 0.02)),
            Math.round(random() * 40),
        ].join(','));

        if (backlog > BACKLOG_CAP) {
            status = 'overloaded';
            note = `backlog over ${BACKLOG_CAP} at ${t} s`;
            break;
        }
    }

    if (status === 'ok' && backlog > capacity * 5) {
        status = 'overloaded';
        note = `backlog ${backlog} at the end of the step`;
    }

    if (status === 'ok' && producerBound) {
        status = 'producer-bound';
        note = 'enqueued 20% below the target rate';
    }

    const p50 = measured.map(each => each.p50).toSorted((a, b) => a - b)[Math.floor(measured.length / 2)];
    const p99 = measured.map(each => each.p99).toSorted((a, b) => a - b)[Math.floor(measured.length / 2)];

    if (status === 'ok' && measured.length > 0 && (p50 > SATURATED_P50_MS || p99 > SATURATED_P99_MS
        || measured.at(-1).backlog > measured[0].backlog + (rate * SATURATED_GROWTH_S))) {
        status = 'saturated';
        note = 'lags: median p50 over 1 s, median p99 over 2 s or a growing backlog';
    }

    steps.push([
        ...key, status, note, slots, lib.laneLimit, 0, 0,
        Math.round(noise(rate * STEP_S * 900, 0.1)), Math.round(noise(rate * STEP_S * 0.3, 0.3)),
    ].join(','));

    return status;
}

mkdirSync(OUT, { recursive: true });
writeFileSync(resolve(OUT, 'windows.csv'), `${windows.join('\n')}\n`);
writeFileSync(resolve(OUT, 'steps.csv'), `${steps.join('\n')}\n`);
writeFileSync(resolve(OUT, 'meta.json'), `${JSON.stringify({
    pass: 'poc-synthetic',
    synthetic: true,
    windowSeconds: WINDOW_S,
    stepSeconds: STEP_S,
    warmupSeconds: WARMUP_S,
    lanes: LANES,
    rates: RATES,
    workers: WORKERS,
    libs: LIBS.map(({ id, name, laneLimit, afterCommit }) => ({
        id, name, laneLimit, afterCommit: Boolean(afterCommit),
    })),
}, null, 4)}\n`);

// The GitHub fallback: per worker count and lane count, a table of libraries × rates with the steady-state medians
const median = (values) => {
    const sorted = values.toSorted((a, b) => a - b);

    return sorted.length === 0 ? Number.NaN : sorted[Math.floor(sorted.length / 2)];
};
const rows = windows.slice(1).map(line => line.split(','));
const header = windows[0].split(',');
const col = name => header.indexOf(name);
const stepStatus = new Map(steps.slice(1).map((line) => {
    const cells = line.split(',');

    return [cells.slice(0, 4).join('/'), cells[5]];
}));
const markOf = (status) => {
    if (status === 'overloaded') {
        return ' ⚠';
    }

    if (status === 'saturated') {
        return ' ⧗';
    }

    return status === 'producer-bound' ? ' ⓟ' : '';
};
const fmt = n => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : n.toFixed(n >= 10 ? 0 : 1));
/** @type {string[]} */
const tables = [];

for (const workers of WORKERS) {
    for (const lanes of LANES) {
        tables.push(`#### ${lanes} lanes, ${workers} worker${workers > 1 ? 's' : ''}`, '');
        tables.push(`| Library | ${RATES.map(r => `${fmt(r)}/s`).join(' | ')} |`);
        tables.push(`| --- | ${RATES.map(() => '---').join(' | ')} |`);

        for (const lib of LIBS) {
            const cells = RATES.map((rate) => {
                const status = stepStatus.get([lib.id, lanes, workers, rate].join('/'));

                if (status === 'skipped' || status === 'failed') {
                    return status === 'failed' ? 'failed' : '—';
                }

                const steady = rows.filter(r => r[col('lib')] === lib.id && Number(r[col('lanes')]) === lanes
                    && Number(r[col('workers')]) === workers && Number(r[col('rate')]) === rate
                    && Number(r[col('t_s')]) > WARMUP_S);
                const jobs = median(steady.map(r => Number(r[col('processed')]) / WINDOW_S));
                const p99 = median(steady.map(r => Number(r[col('lat_p99_ms')])));

                return `${fmt(jobs)} · ${fmt(p99)} ms${markOf(status)}`;
            });

            tables.push(`| ${lib.name}${lib.laneLimit ? '' : ' ¹'} | ${cells.join(' | ')} |`);
        }

        tables.push('');
    }
}

const page = readFileSync(PAGE, 'utf8');
const generated = [
    'Each cell: processed jobs/s · p99 latency, medians of the 5 s windows after the warm-up. ⚠ overloaded, ⧗',
    'saturated (the rate kept, but a median p50 over 1 s or a growing backlog), ⓟ producer-bound, — skipped after a lower rate overloaded, ¹ no per-lane limit: global concurrency, at most 256.',
    '',
    ...tables,
].join('\n');

writeFileSync(PAGE, page.replace(
    /<!-- generated:medians -->[\s\S]*<!-- \/generated:medians -->/u,
    `<!-- generated:medians -->\n\n${generated.trimEnd()}\n\n<!-- /generated:medians -->`,
));
console.log(`${windows.length - 1} windows, ${steps.length - 1} steps → ${OUT}`);
