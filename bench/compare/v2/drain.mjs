// One drain run: the most jobs a library runs from a backlog, with no producer at work. One library, one count of
// lanes and of worker processes, on a fresh database, in the containers of stage.mjs (same CPUs, memory, network,
// pools, limits and job):
//   1. setup, then the workers open their queues (not started: they run no job yet) and the producers start;
//   2. fill: the producers add the backlog, `jobs` = max(DRAIN_MIN_JOBS, DRAIN_JOBS_PER_LANE × lanes) spread evenly
//      over the lanes, with the library's enqueueMany on its own connections (Sidequest: one enqueue per job, at
//      once), FILLERS processes (one when four would exceed a server's connections) of FILL_IN_FLIGHT batches of
//      FILL_BATCH at once; over fillCapMs() it fails ("fill over cap"); a server killed for its memory fails it as
//      "<server> out of memory at N jobs". Then the producers' containers go;
//   3. ANALYZE (a library on PostgreSQL), then the workers start at once; warm-up then measured windows of 5 s,
//      with the windows' numbers of stage.mjs and the tables' (and Redis's) size; an ANALYZE 10 s into the warm-up
//      (half of it, when shorter), as in a step of stage.mjs.
// Its rate is the median of its measured windows' rates (drainRate()). Flags: degrading, when the mean of its last
// DEGRADING_WINDOWS measured windows is under DEGRADING_SHARE of its first's; when the backlog emptied before the end,
// the windows from the one it emptied in are left out, and the rate is of the full windows before it: "short window
// (n)" with n >= SHORT_WINDOWS_MIN of them, else "lower bound". It writes `<lib>/<lanes>-<workers>.json` (its status
// and numbers; `-<run>` for a run after the first) and `.csv` (its windows) to the pass directory: a run that has them
// is done.
/* oxlint-disable no-await-in-loop -- the polls and the samples go one after the other */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Histogram } from './job.mjs';
import { LIBS } from './libs/index.mjs';
import {
    analyze, connectionsNote, connectionsOver, countIds, CPUS, engine, IO_COLUMNS, ioCells, ioSummary, medianOf,
    oomKilled, oomNote, PER_LANE, PROCESS_CAP, processError, psql, readLines, readTotals, rolesCpuUs, round, sample,
    SETUP_MS, Stage, total, WINDOW_MS,
} from './stage.mjs';

export const DRAIN_MIN_JOBS = 1_000_000;
export const DRAIN_JOBS_PER_LANE = 1000;
export const DRAIN_WARMUP_MS = 30_000;
export const DRAIN_MEASURE_MS = 120_000;
/** The producer processes of a fill, when their connections fit; else one */
export const FILLERS = 4;
export const FILL_BATCH = 1000;
/** A producer's batches at once */
export const FILL_IN_FLIGHT = 4;
/** A fill of up to DRAIN_MIN_JOBS jobs must end within FILL_CAP_MS, a larger one within FILL_CAP_LARGE_MS */
export const FILL_CAP_MS = 10 * 60_000;
export const FILL_CAP_LARGE_MS = 30 * 60_000;
export const DEGRADING_WINDOWS = 3;
export const DEGRADING_SHARE = 0.7;
/** A backlog that emptied early: this many full measured windows before it emptied give a rate ("short window"),
 * fewer a lower bound */
export const SHORT_WINDOWS_MIN = 4;
/** The ANALYZE of the drain, this far into its warm-up at most (half of a shorter warm-up) */
const ANALYZE_AT_MS = 10_000;
const PROGRESS_EVERY_MS = 30_000;
const FILL_SEQ = 0;
const DRAIN_SEQ = 1;
/** The roles of a drain's windows: its producers are gone */
const DRAIN_ROLES = ['db', 'redis', 'workers'];

export const DRAIN_WINDOW_COLUMNS = [
    'lib', 'lanes', 'workers', 'run', 't_s',
    'processed', 'remaining', 'lat_p50_ms', 'lat_p99_ms',
    ...['cpu_ms', 'instr', 'net_bytes', 'mem_bytes'].flatMap(metric => DRAIN_ROLES.map(role => `${metric}_${role}`)),
    'host_other_cpu_ms', 'table_bytes', 'redis_bytes', ...IO_COLUMNS,
];

/**
 * @param {number} lanes
 * @returns {number} The backlog of a drain: DRAIN_JOBS_PER_LANE a lane, at least DRAIN_MIN_JOBS.
 */
export const drainJobs = lanes => Math.max(DRAIN_MIN_JOBS, DRAIN_JOBS_PER_LANE * lanes);

/**
 * @param {number} jobs
 * @returns {number} The most a fill of that backlog may take.
 */
export const fillCapMs = jobs => (jobs > DRAIN_MIN_JOBS ? FILL_CAP_LARGE_MS : FILL_CAP_MS);

/**
 * @typedef {object} DrainSpec
 * @property {string} lib
 * @property {number} lanes
 * @property {number} workers
 * @property {string} passDir
 * @property {string} repo The repository on the host, mounted at /work.
 * @property {string} image
 * @property {string} [dataRoot] The root of PostgreSQL's data directory (stage.mjs DATA_ROOT by default).
 * @property {number} [jobs] The backlog: drainJobs(lanes) by default.
 * @property {number} [warmupMs]
 * @property {number} [measureMs]
 * @property {number} [run] The run of the shape: 1 by default.
 * @property {boolean} [latency] The netem delay (stage.mjs Stage): true by default.
 * @property {boolean} [memLimit] The containers' memory limit: true by default.
 * @property {number} [ioMs] The handler's wait (job.mjs work()): IO_MS by default, 0 an empty handler.
 * @property {number} [payloadBytes] The payload's size (job.mjs payload()): PAYLOAD_BYTES by default.
 * @property {number} [processCap] A worker process's cap (stage.mjs PROCESS_CAP by default).
 * @property {boolean} [laneLimit] false: no per-lane limit, where the adapter honours it (sqlane); true by default.
 * @property {(line: string) => void} [log]
 */

/**
 * @param {{ passDir: string, lib: string, lanes: number, workers: number, run?: number }} run
 * @returns {string} The base path of a run's files: `<lanes>-<workers>`, `-<run>` after the first run.
 */
export function drainPath({ passDir, lib, lanes, workers, run = 1 }) {
    return join(passDir, lib, `${lanes}-${workers}${run > 1 ? `-${run}` : ''}`);
}

/**
 * The rate of a drain and its flags, from its windows: the one rule, which merge could apply again.
 * @param {{ windows: { tS: number, processed: number }[], warmupMs: number, emptiedAtS: number | null }} drain
 *     emptiedAtS: the end of the window in which the backlog emptied, or null.
 * @returns {{ rate: number | null, meanRate: number | null, measuredWindows: number, flags: string[] }} rate: the
 *     median rate of the measured windows (jobs/s), the full windows before the one the backlog emptied in ("short
 *     window (n)" from SHORT_WINDOWS_MIN of them, else "lower bound"); when it emptied before any, the jobs run over
 *     the time it took (a lower bound).
 */
export function drainRate({ windows, warmupMs, emptiedAtS }) {
    const measured = windows.filter(window => window.tS > warmupMs / 1000
        && (emptiedAtS === null || window.tS < emptiedAtS));
    const rates = measured.map(window => window.processed / (WINDOW_MS / 1000));
    /** @type {string[]} */
    const flags = [];

    if (emptiedAtS !== null) {
        flags.push(rates.length >= SHORT_WINDOWS_MIN ? `short window (${rates.length})` : 'lower bound');
    }

    if (!rates.length) {
        const processed = total(windows.map(window => window.processed));

        return {
            rate: emptiedAtS ? Math.round(processed / emptiedAtS) : null, meanRate: null, measuredWindows: 0, flags,
        };
    }

    if (rates.length >= 2 * DEGRADING_WINDOWS
        && mean(rates.slice(-DEGRADING_WINDOWS)) < DEGRADING_SHARE * mean(rates.slice(0, DEGRADING_WINDOWS))) {
        flags.push('degrading');
    }

    return {
        rate: Math.round(medianOf(rates) ?? 0),
        meanRate: Math.round(mean(rates)),
        measuredWindows: rates.length,
        flags,
    };
}

/**
 * @param {DrainSpec} spec
 * @returns {Promise<void>}
 */
export async function runDrain(spec) {
    const {
        lib, lanes, workers, passDir, repo, image, dataRoot, latency, memLimit, ioMs, payloadBytes, laneLimit,
    } = spec;
    const processCap = spec.processCap ?? PROCESS_CAP;
    const jobs = spec.jobs ?? drainJobs(lanes);
    const warmupMs = spec.warmupMs ?? DRAIN_WARMUP_MS;
    const measureMs = spec.measureMs ?? DRAIN_MEASURE_MS;
    const run = spec.run ?? 1;
    const log = spec.log ?? (line => console.log(`[drain ${lib} ${lanes}×${workers}${run > 1 ? ` #${run}` : ''}] ${line}`));
    const adapter = await LIBS[lib]();
    const path = drainPath(spec);

    if (existsSync(`${path}.json`)) {
        log('done already');

        return;
    }

    mkdirSync(join(passDir, lib), { recursive: true });

    const base = {
        lib, lanes, workers, run, jobs, warmupMs, measureMs,
        // A ceiling pass's settings (matrix.mjs --profile ceiling)
        ...latency === false && { latency }, ...memLimit === false && { memLimit },
        ...ioMs !== undefined && { ioMs }, ...payloadBytes !== undefined && { payloadBytes },
        ...spec.processCap !== undefined && { processCap }, ...laneLimit === false && { laneLimit },
    };
    /**
     * @param {Record<string, any>} record
     * @param {string[]} [rows]
     */
    const write = (record, rows = []) => {
        writeFileSync(`${path}.csv`, `${[DRAIN_WINDOW_COLUMNS.join(','), ...rows].join('\n')}\n`);
        writeFileSync(`${path}.json`, `${JSON.stringify({ ...base, ...record }, null, 4)}\n`);
        log(`${record.status}${record.note ? ` (${record.note})` : ''}`);
    };
    // The producers of the fill: FILLERS when their connections fit, else one
    const over = (/** @type {number} */ producers) => connectionsOver(adapter, {
        lanes, workers, producers, business: 0,
    });
    const fillers = over(FILLERS) ? 1 : FILLERS;
    const overOne = over(fillers);

    if (overOne) {
        write({ status: 'failed', note: overOne });

        return;
    }

    const stage = new Stage({
        id: `bench-drain-${lib}-${lanes}-${workers}`.replaceAll(/[^\w-]/gu, ''), passDir, repo, image, dataRoot,
        latency, memLimit,
        backend: adapter.backend,
        stage: {
            lib, lanes, workers, perLane: PER_LANE, processCap, windowMs: WINDOW_MS, mode: 'drain',
            ioMs, payloadBytes, laneLimit,
        },
    });
    const fillerNames = Array.from({ length: fillers }, (_, index) => `producer-${index + 1}`);
    const workerNames = Array.from({ length: workers }, (_, index) => `worker-${index + 1}`);

    log(`start: ${jobs.toLocaleString('en-US')} jobs, ${fillers} producers`);

    try {
        await stage.boot();

        const setupStarted = Date.now();

        try {
            await stage.start('setup', 'setup', {
                cpus: CPUS.workers.join(','), command: `${stage.node} --role setup --name setup`,
            });
            await stage.ready(['setup'], SETUP_MS);

            for (const [index, name] of workerNames.entries()) {
                await stage.start(name, 'workers', {
                    cpus: workers === 1 ? CPUS.workers.join(',') : CPUS.workers[index],
                    command: `${stage.node} --role worker --name ${name}`,
                });
            }

            for (const [index, name] of fillerNames.entries()) {
                await stage.start(name, 'producer', {
                    cpus: CPUS.producers, command: `${stage.node} --role producer --name ${name} --index ${index}`,
                });
            }

            await stage.ready([...workerNames, ...fillerNames],
                Math.max(10_000, SETUP_MS - (Date.now() - setupStarted)));
        } catch (error) {
            const note = oomNote(stage.containers) || String(/** @type {Error} */ (error).message);

            write({ status: 'failed', note: note.startsWith('setup timeout') ? 'setup timeout: over 5 minutes' : connectionsNote(note) });

            return;
        }

        const setupMs = Date.now() - setupStarted;

        log(`ready in ${Math.round(setupMs / 1000)} s`);

        const fill = await fillBacklog({ stage, jobs, fillers, log });

        if (fill.failed) {
            write({ status: 'failed', note: fill.failed, fillers, setupMs, ...fill.record });

            return;
        }

        await stage.remove(fillerNames);

        const afterFill = await storeBytes(stage);
        const analyzeStarted = Date.now();
        const analyzedAfterFill = adapter.backend === 'postgres' ? await analyze(stage.db, 0) !== null : false;
        const analyzeMs = Date.now() - analyzeStarted;

        log(`filled ${fill.record.loaded.toLocaleString('en-US')} jobs in ${Math.round(fill.record.fillMs / 1000)} s `
            + `(${fill.record.fillRate}/s); tables ${mb(afterFill.tableBytes)} MB`
            + `${adapter.backend === 'redis' ? `, Redis ${mb(afterFill.redisBytes)} MB` : ''}; ANALYZE ${analyzeMs} ms`);

        const drained = await measure({
            stage, loaded: fill.record.loaded, warmupMs, measureMs, analyzeDuring: adapter.backend === 'postgres',
            key: [lib, lanes, workers, run],
        });
        const startMs = readdirSync(join(stage.shared, 'started')).map(file => JSON.parse(readFileSync(
            join(stage.shared, 'started', file), 'utf8')).startMs);
        // A worker whose start() had not ended by the end: its library's start outlasts the windows (River at 10000
        // lanes: over 5 minutes in full-5), the rate is not its own
        const unstarted = !drained.failed && startMs.length < workers
            ? `start timeout: ${startMs.length} of ${workers} workers' start() done at the end of the windows `
            + `(${Math.round((warmupMs + measureMs) / 1000)} s, the harness's most for a start)`
            : '';
        const record = {
            fillers, setupMs, ...fill.record,
            tableBytesAfterFill: afterFill.tableBytes, redisBytesAfterFill: afterFill.redisBytes,
            analyzeMs, analyzedAfterFill,
            // From the drain's start to the end of the slowest worker's start()
            startMs: startMs.length === workers ? Math.max(...startMs) : null,
            ...drained.record,
        };

        const failed = drained.failed ? connectionsNote(drained.failed) : unstarted;
        const outcome = failed
            ? { status: 'failed', note: failed }
            : { status: 'ok', note: drained.record.flags.join(', ') };

        write({ ...outcome, ...record }, drained.rows);
    } finally {
        await stage.close();
    }
}

/**
 * The fill: the producers add the backlog, the harness watches them every second.
 * @param {{ stage: Stage, jobs: number, fillers: number, log: (line: string) => void }} options
 * @returns {Promise<{ failed: string, record: Record<string, any> & { loaded: number, fillMs: number } }>}
 */
async function fillBacklog({ stage, jobs, fillers, log }) {
    const { shared, containers } = stage;
    const capMs = fillCapMs(jobs);
    const goAt = Date.now() + 500;
    const control = {
        seq: FILL_SEQ, kind: 'fill', goAt, rate: 0, durationMs: 0, producers: fillers,
        jobs, batch: FILL_BATCH, inFlight: FILL_IN_FLIGHT, halt: false,
    };
    const halt = () => {
        control.halt = true;
        writeFileSync(join(shared, 'control.json'), JSON.stringify(control));
    };
    const before = await sample(containers);
    let failed = '';
    let loggedAt = Date.now();
    let totals = readTotals(shared, FILL_SEQ);

    writeFileSync(join(shared, 'control.json'), JSON.stringify(control));

    while (totals.producersDone < fillers) {
        await sleep(1000);
        totals = readTotals(shared, FILL_SEQ);

        // Out of memory first: the processes' errors and exits that follow are its effects
        const killed = oomKilled(containers);
        const overCap = Date.now() - goAt > capMs;

        failed = (killed && outOfMemory(killed, totals.enqueued)) || processError(shared)
            || deadNote(containers)
            || (overCap && `fill over cap: ${totals.enqueued} of ${jobs} jobs in ${Math.round(capMs / 60_000)} min`)
            || '';

        if (failed) {
            halt();
            // A server killed for its memory may have exited before the poll saw its cgroup: its engine remembers
            const exited = killed ? null : await engineOomKilled(containers);

            if (exited) {
                failed = outOfMemory(exited, totals.enqueued);
            }

            break;
        }

        if (Date.now() - loggedAt >= PROGRESS_EVERY_MS) {
            loggedAt = Date.now();
            log(`fill: ${totals.enqueued.toLocaleString('en-US')} of ${jobs.toLocaleString('en-US')} in `
                + `${Math.round((Date.now() - goAt) / 1000)} s`);
        }
    }

    // To the last producer's end, when all ended: the poll's second aside
    const fillMs = (failed ? Date.now() : totals.doneAt) - goAt;
    // A server killed for its memory takes its counters with it: no CPU of the fill then
    const after = await sample(containers).catch(() => null);
    const loaded = totals.enqueued;

    if (!failed && loaded < jobs) {
        failed = `fill: ${loaded} of ${jobs} jobs added`;
    }

    return {
        failed,
        record: {
            loaded, fillMs, fillRate: Math.round(loaded / (fillMs / 1000)),
            // The CPU of each role over the fill, in ms, and the servers' memory at its end
            ...after && {
                fillCpuMsDb: cpuMs(before, after, 'db'),
                fillCpuMsRedis: cpuMs(before, after, 'redis'),
                fillCpuMsProducer: cpuMs(before, after, 'producer'),
                fillMemBytesDb: after.roles.db.memBytes,
                fillMemBytesRedis: after.roles.redis.memBytes,
                // The I/O over the fill
                ...ioSummary([before, after], 0, 'fillIo'),
            },
        },
    };
}

/**
 * The drain's windows: the workers start at its goAt; a window each WINDOW_MS until the warm-up and the measured
 * windows end, or the backlog empties.
 * @param {{ stage: Stage, loaded: number, warmupMs: number, measureMs: number, analyzeDuring: boolean,
 *     key: (string | number)[] }} options
 * @returns {Promise<{ failed: string, record: Record<string, any> & { flags: string[] }, rows: string[] }>}
 */
async function measure({ stage, loaded, warmupMs, measureMs, analyzeDuring, key }) {
    const { shared, containers } = stage;
    const goAt = Date.now() + 2000;
    const windowsCount = Math.round((warmupMs + measureMs) / WINDOW_MS);
    const analyzeWindow = Math.floor(Math.min(ANALYZE_AT_MS, warmupMs / 2) / WINDOW_MS);
    /** @type {import('./stage.mjs').Sample[]} */
    const samples = [];
    /** @type {Promise<{ tableBytes: number | null, redisBytes: number | null }>[]} */
    const sizes = [];
    /** @type {Promise<number | null>} */
    let analyzing = Promise.resolve(null);
    /** @type {number | null} */
    let emptiedAtS = null;
    let failed = '';

    writeFileSync(join(shared, 'control.json'), JSON.stringify({
        seq: DRAIN_SEQ, kind: 'drain', goAt, rate: 0, durationMs: warmupMs + measureMs, producers: 0,
    }));
    await sleep(goAt - Date.now());
    samples.push(await sample(containers));

    for (let w = 0; w < windowsCount; w++) {
        if (analyzeDuring && w === analyzeWindow) {
            // Not awaited: a slow ANALYZE must not delay the samples that close the windows
            analyzing = analyze(stage.db, Date.now() - goAt);
        }

        await sleep(Math.max(0, goAt + ((w + 1) * WINDOW_MS) - Date.now()));

        // A container that died takes its counters with it: the sample fails, and the run with it
        const next = await sample(containers).catch((/** @type {Error} */ error) => error);

        failed = oomNote(containers) || processError(shared) || deadNote(containers)
            || (next instanceof Error ? next.message : '');

        if (next instanceof Error) {
            break;
        }

        samples.push(next);
        // Not awaited either: read while the next window runs
        sizes.push(storeBytes(stage));

        if (failed) {
            break;
        }

        if (readTotals(shared, DRAIN_SEQ).processed >= loaded) {
            emptiedAtS = (w + 1) * WINDOW_MS / 1000;
            break;
        }
    }

    const analyzedAtMs = await analyzing;

    // The last window closes 500 ms after its end (proc.mjs)
    await sleep(Math.max(0, goAt + ((samples.length - 1) * WINDOW_MS) + 1000 - Date.now()));

    const totals = readTotals(shared, DRAIN_SEQ);
    const lines = readLines(shared, DRAIN_SEQ);
    const sized = await Promise.all(sizes);
    const rows = [];
    /** @type {{ tS: number, processed: number }[]} */
    const windows = [];
    let processedSum = 0;

    for (let w = 0; w < samples.length - 1; w++) {
        const of = lines.filter(line => line.name.startsWith('worker') && line.w === w);
        const processed = total(of.map(line => line.count));
        const hists = of.map(line => line.hist);
        const [before, after] = [samples[w], samples[w + 1]];
        const tS = (w + 1) * WINDOW_MS / 1000;

        processedSum += processed;
        windows.push({ tS, processed });
        rows.push([
            ...key, tS, processed, Math.max(0, loaded - processedSum),
            round(Histogram.percentile(hists, 0.5)), round(Histogram.percentile(hists, 0.99)),
            ...DRAIN_ROLES.map(role => round((after.roles[role].cpuUs - before.roles[role].cpuUs) / 1000)),
            ...DRAIN_ROLES.map(role => after.roles[role].instructions - before.roles[role].instructions),
            ...DRAIN_ROLES.map(role => after.roles[role].netBytes - before.roles[role].netBytes),
            ...DRAIN_ROLES.map(role => after.roles[role].memBytes),
            round(Math.max(0, (after.hostCpuMs - before.hostCpuMs) - (rolesCpuUs(before, after) / 1000))),
            sized[w]?.tableBytes ?? '', sized[w]?.redisBytes ?? '',
            ...ioCells(before, after),
        ].join(','));
    }

    const ids = countIds(shared, DRAIN_SEQ, FILL_SEQ);
    const dbStats = await psql(stage.db, [
        'SELECT coalesce(sum(n_dead_tup), 0) || \',\' || (SELECT count(*) FROM pg_stat_activity',
        'WHERE backend_type = \'client backend\') FROM pg_stat_user_tables',
    ].join(' ')).catch(() => ',');
    const [deadRows, connections] = dbStats.trim().split(',').map(Number);
    const result = drainRate({ windows, warmupMs, emptiedAtS });

    return {
        failed,
        record: {
            ...result,
            processed: totals.processed, errors: totals.errors, emptiedAtS,
            // Every job ran once at least: the lost ones count only when the backlog emptied
            lost: emptiedAtS === null ? null : ids.lost, duplicated: ids.duplicated,
            tableBytes: sized.at(-1)?.tableBytes ?? null, redisBytes: sized.at(-1)?.redisBytes ?? null,
            deadRows, connections, analyzedAtMs,
            // The I/O over the windows after the warm-up
            ...ioSummary(samples, Math.round(warmupMs / WINDOW_MS)),
            kernelCounted: [...containers.values()].every(({ counters }) => counters.kernel),
        },
        rows,
    };
}

/**
 * @param {Stage} stage
 * @returns {Promise<{ tableBytes: number | null, redisBytes: number | null }>} The size of the database's tables
 *     (indexes and TOAST included), and Redis's used_memory for a library on Redis; null where a read failed.
 */
async function storeBytes(stage) {
    const [tableBytes, redisBytes] = await Promise.all([
        psql(stage.db, 'SELECT coalesce(sum(pg_total_relation_size(relid)), 0) FROM pg_stat_user_tables')
            .then(text => Number(text.trim()), () => null),
        stage.backend === 'redis'
            ? engine('exec', `${stage.id}-redis`, 'redis-cli', 'info', 'memory').then(usedMemory, () => null)
            : Promise.resolve(null),
    ]);

    return { tableBytes, redisBytes };
}

/**
 * @param {{ name: string, role: string }} killed A container in which the kernel killed a process for its memory.
 * @param {number} jobs The jobs added by then.
 * @returns {string} The note of a fill that failed for it: "postgres", "redis" or the container's name.
 */
function outOfMemory({ name, role }, jobs) {
    return `${{ db: 'postgres', redis: 'redis' }[role] ?? name} out of memory at ${jobs} jobs`;
}

/**
 * @param {Map<string, { role: string }>} containers
 * @returns {Promise<{ name: string, role: string } | null>} The first container that the engine says exited killed for
 *     its memory (State.OOMKilled), else null.
 */
async function engineOomKilled(containers) {
    for (const [name, { role }] of containers) {
        const killed = await engine('inspect', '--format', '{{.State.OOMKilled}}', name).catch(() => '');

        if (killed.trim() === 'true') {
            return { name, role };
        }
    }

    return null;
}

/**
 * @param {string} info Redis's `INFO memory`.
 * @returns {number | null} Its used_memory, in bytes.
 */
function usedMemory(info) {
    const bytes = /^used_memory:(\d+)/mu.exec(info)?.[1];

    return bytes === undefined ? null : Number(bytes);
}

/**
 * @param {number[]} values
 * @returns {number} Their mean.
 */
function mean(values) {
    return total(values) / values.length;
}

/**
 * @param {import('./stage.mjs').Sample} before
 * @param {import('./stage.mjs').Sample} after
 * @param {string} role
 * @returns {number} The role's CPU time between the samples, in ms.
 */
function cpuMs(before, after, role) {
    return Math.round((after.roles[role].cpuUs - before.roles[role].cpuUs) / 1000);
}

/**
 * @param {Map<string, { pid: number }>} containers
 * @returns {string} The first container whose process is gone, as a note, or ''.
 */
function deadNote(containers) {
    const dead = [...containers.keys()].find(name => !existsSync(`/proc/${containers.get(name)?.pid}`));

    return dead ? `${dead} exited` : '';
}

/**
 * @param {number | null} bytes
 * @returns {number | string} In MB, or '?' when unknown.
 */
function mb(bytes) {
    return bytes === null ? '?' : Math.round(bytes / 2 ** 20);
}
