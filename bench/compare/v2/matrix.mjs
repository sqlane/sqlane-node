// The matrix of the v2 comparison, run on the host (stage.mjs starts a container per role):
//
//   node bench/compare/v2/matrix.mjs plan  --pass <id> [filters]
//   node bench/compare/v2/matrix.mjs run   --pass <id> [filters] [--redo] [--force] [--reason <text>] [--dry]
//   node bench/compare/v2/matrix.mjs merge --pass <id>
//   node bench/compare/v2/matrix.mjs notes --pass <id> [the flags of its runs]
//
// Filters: --lib a,b --lanes 10,100 --workers 1,4 --rate 1,10 select the stages and steps; --from
// <lib>/<lanes>/<workers> starts at a stage, so that a pass splits into runs of a few stages each. A step with its
// files is done: a rerun skips it, and --redo deletes the selected steps' files first. The stages run sqlane first,
// then the other libraries in the order of libs/index.mjs, lanes ascending, then workers; with --given-order, lanes
// and workers in the order of their filters (--lanes 1000,10000,10 --workers 4,1: the most telling stages first).
//
// The first run of a pass writes <passDir>/meta.json: the libraries' versions and settings, the host, sqlane's commit
// and the hash of its src/, the image, the hash of the harness (bench/compare/v2 and bench/lib/proc_usage_linux.py).
// A later run refuses to add steps measured with other code, unless --force; a forced run takes the current notes and
// the selected libraries' descriptions into meta.json, and records its --reason in meta.runs.
//
// On Linux, a run pins itself, and so every process it spawns on the host (the engine's CLI), to the counters' CPUs
// (stage.mjs CPUS.counters): the harness's own work stays off the CPUs of the roles.
//
// notes rewrites meta.json's notes with the current code's, for a pass whose notes an older harness wrote; the flags
// that change a drain's settings (--jobs, --warmup-s, --profile's options …) must be its runs', and its notes that
// begin with "Side check:" (added by hand: a measurement outside the pass's runs) stay, after the others.
//
// merge writes <passDir>/windows.csv (every 5 s window) and steps.csv (a step per row); with --out <dir>, there
// instead, with a copy of meta.json. The pass directory defaults to bench/compare/v2/results/<pass> (--dir).
//
// --drain: a pass of drain runs (drain.mjs), one per stage, no rates: the most jobs a library runs from a backlog with
// no producer at work. Lanes 10, 100, 1000, 10000 by default. --jobs <n> sets the backlog (default max(1M, 1000 ×
// lanes)), --warmup-s and --measure-s the windows (default 30 and 120), for a smoke run. A pass is of one kind
// (meta.json `kind`). A drain run stops at the first error of the harness (an error, not a failed run). --run <n>
// (n > 1): a repeat of every selected shape whose first run is ok; merge adds each shape's median, min and max rate
// over its runs to each of its rows.
//
// --pgdata-root <dir>: the root of the stages' PostgreSQL data directories and Redis AOF directories (default
// stage.mjs DATA_ROOT, ~/sqlane-bench/pgdata), one fresh directory per stage, deleted after it. On btrfs a run makes
// the root NOCOW (chattr +C: no copy-on-write, no compression for its new files) and refuses to start when it cannot;
// meta.json `storage` (and each run's in meta.runs) records the filesystem, its mount options and the attribute.
/* oxlint-disable no-await-in-loop -- one stage after the other */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
    DEGRADING_SHARE, DEGRADING_WINDOWS, DRAIN_JOBS_PER_LANE, DRAIN_MEASURE_MS, DRAIN_MIN_JOBS, DRAIN_WARMUP_MS,
    drainJobs, drainPath, drainRate, FILL_BATCH, FILL_CAP_LARGE_MS, FILL_CAP_MS, FILL_IN_FLIGHT, FILLERS, runDrain,
    SHORT_WINDOWS_MIN,
} from './drain.mjs';
import { IO_MS, PAYLOAD_BYTES } from './job.mjs';
import { LIBS } from './libs/index.mjs';
import {
    BACKLOG_CAP, CPUS, DATA_ROOT, PG_MAX_WAL_SIZE, DB_SATURATED_CPU, DRAIN_MS, END_BACKLOG_S, PER_LANE, prepareDataRoot,
    PRODUCER_SATURATED_CPU, PROCESS_CAP, medianOf, REDIS_SATURATED_CPU, REPO, runStage,
    SATURATED_GROWTH_S, SATURATED_P50_MS, SATURATED_P99_MS,
    SETUP_MS, STEP_MS, stepPath, statusWindows, stepStatus, WARMUP_MS, WINDOW_MS,
} from './stage.mjs';

// oxlint-disable-next-line node/no-process-env -- the container engine of the host
const ENGINE = process.env.ENGINE ?? 'podman';
const LANES = [10, 100, 500, 1000, 10_000];
const DRAIN_LANES = [10, 100, 1000, 10_000];
/** The notes added by hand to a pass's meta.json, which `notes` keeps: a measurement outside its runs */
const SIDE_CHECK = 'Side check:';
/** 0: an idle step, the producers send nothing: what the libraries cost with no job */
const RATES = [0, 1, 10, 100, 1000, 10_000, 50_000];
const WORKERS = [1, 4];
/** A step's time beyond its minute, drain and sampling included, and a stage's setup and teardown, for the plan */
const STEP_OVERHEAD_S = 12;
const STAGE_OVERHEAD_S = 45;
/** A drain's fill rate for the plan: the slowest measured (jobs/s) */
const PLAN_FILL_RATE = 20_000;

const { positionals, values: args } = parseArgs({
    allowPositionals: true,
    options: {
        'pass': { type: 'string' },
        'dir': { type: 'string' },
        'out': { type: 'string' },
        'lib': { type: 'string' },
        'lanes': { type: 'string' },
        'workers': { type: 'string' },
        'rate': { type: 'string' },
        'from': { type: 'string' },
        'image': { type: 'string', default: 'localhost/sqlane-bench:v3' },
        'redo': { type: 'boolean', default: false },
        'force': { type: 'boolean', default: false },
        'reason': { type: 'string' },
        'dry': { type: 'boolean', default: false },
        'given-order': { type: 'boolean', default: false },
        'drain': { type: 'boolean', default: false },
        'jobs': { type: 'string' },
        'warmup-s': { type: 'string' },
        'measure-s': { type: 'string' },
        'run': { type: 'string', default: '1' },
        'pgdata-root': { type: 'string', default: DATA_ROOT },
        'profile': { type: 'string' },
        'no-latency': { type: 'boolean', default: false },
        'no-mem-limit': { type: 'boolean', default: false },
        'empty-job': { type: 'boolean', default: false },
        'payload-bytes': { type: 'string' },
        'process-cap': { type: 'string' },
        'no-lane-limit': { type: 'boolean', default: false },
    },
});
const command = positionals[0];

if (!['plan', 'run', 'merge', 'notes'].includes(command) || !args.pass) {
    console.error('usage: matrix.mjs plan|run|merge|notes --pass <id> [--lib a,b] [--lanes ..] [--workers ..] [--rate ..] '
        + '[--from lib/lanes/workers] [--given-order] [--redo] [--force] [--reason <text>] [--dry] [--dir <passDir>] [--out <dir>] [--image <image>] '
        + '[--pgdata-root <dir>] [--drain [--jobs <n>] [--warmup-s <s>] [--measure-s <s>] [--run <n>] '
        + '[--profile <name>] [--no-latency] [--no-mem-limit] [--empty-job] [--payload-bytes <n>] [--process-cap <n>] '
        + '[--no-lane-limit (sqlane)]]');
    // oxlint-disable-next-line unicorn/no-process-exit -- a script
    process.exit(64);
}

const passDir = resolve(args.dir ?? join(import.meta.dirname, 'results', args.pass));
const dataRoot = resolve(args['pgdata-root']);
/**
 * @param {string | undefined} text
 * @param {number[]} all
 * @returns {number[]} The numbers of a filter, else all.
 */
const numbers = (text, all) => (text ? text.split(',').map(Number) : all);
const libs = args.lib ? args.lib.split(',') : Object.keys(LIBS);
const unknown = libs.filter(lib => !LIBS[lib]);

if (unknown.length) {
    console.error(`unknown libraries: ${unknown.join(', ')}; known: ${Object.keys(LIBS).join(', ')}`);
    // oxlint-disable-next-line unicorn/no-process-exit -- a script
    process.exit(64);
}

const rates = numbers(args.rate, RATES).toSorted((a, b) => a - b);
/** The stages in their order: the libraries as libs/index.mjs lists them (sqlane first), lanes ascending */
const drain = args.drain;
/** A drain run's settings beyond its defaults (drain.mjs), for a smoke run or a ceiling pass */
const drainOverrides = {
    ...args.jobs && { jobs: Number(args.jobs) },
    ...args['warmup-s'] && { warmupMs: Number(args['warmup-s']) * 1000 },
    ...args['measure-s'] && { measureMs: Number(args['measure-s']) * 1000 },
    ...args['no-latency'] && { latency: false },
    ...args['no-mem-limit'] && { memLimit: false },
    ...args['empty-job'] && { ioMs: 0 },
    ...args['payload-bytes'] !== undefined && { payloadBytes: Number(args['payload-bytes']) },
    ...args['process-cap'] && { processCap: Number(args['process-cap']) },
    ...args['no-lane-limit'] && { laneLimit: false },
};
const payloadBytes = drainOverrides.payloadBytes ?? PAYLOAD_BYTES;

if (!drain && (args.profile || args['no-latency'] || args['no-mem-limit'] || args['empty-job']
    || args['payload-bytes'] !== undefined || args['process-cap'] || args['no-lane-limit'])) {
    console.error('--profile, --no-latency, --no-mem-limit, --empty-job, --payload-bytes, --process-cap and '
        + '--no-lane-limit are of a drain pass');
    // oxlint-disable-next-line unicorn/no-process-exit -- a script
    process.exit(64);
}

// Only sqlane's adapter drops its per-lane limit: another library would run with its limit and a note saying not
if (args['no-lane-limit'] && libs.some(lib => lib !== 'sqlane')) {
    console.error('--no-lane-limit: sqlane only (--lib sqlane)');
    // oxlint-disable-next-line unicorn/no-process-exit -- a script
    process.exit(64);
}

if (!Number.isInteger(payloadBytes) || payloadBytes < 0 || payloadBytes > PAYLOAD_BYTES) {
    console.error(`--payload-bytes: 0 to ${PAYLOAD_BYTES}`);
    // oxlint-disable-next-line unicorn/no-process-exit -- a script
    process.exit(64);
}
let stages = Object.keys(LIBS).filter(lib => libs.includes(lib)).flatMap(lib => numbers(args.lanes,
    drain ? DRAIN_LANES : LANES)
    .toSorted((a, b) => (args['given-order'] ? 0 : a - b))
    .flatMap(lanes => numbers(args.workers, WORKERS).map(workers => ({ lib, lanes, workers }))));

if (args.from) {
    const at = stages.findIndex(({ lib, lanes, workers }) => `${lib}/${lanes}/${workers}` === args.from);

    if (at === -1) {
        console.error(`--from ${args.from}: no such stage among the selected ones`);
        // oxlint-disable-next-line unicorn/no-process-exit -- a script
        process.exit(64);
    }

    stages = stages.slice(at);
}

/**
 * @param {{ lib: string, lanes: number, workers: number }} stage
 * @returns {{ lib: string, lanes: number, workers: number, passDir: string, dataRoot: string }} The stage, in the pass.
 */
const spec = stage => ({ ...stage, passDir, dataRoot });
/** A drain pass's run of each shape (--run) */
const drainRun = Number(args.run);
/**
 * @param {{ lib: string, lanes: number, workers: number }} stage
 * @returns {string[]} The base paths of the stage's selected steps' files: its drain run's in a drain pass.
 */
const pathsOf = stage => (drain
    ? [drainPath({ ...spec(stage), run: drainRun })]
    : rates.map(rate => stepPath(spec(stage), rate)));
/**
 * @param {{ lib: string, lanes: number, workers: number }} stage
 * @returns {boolean} A drain's repeat runs only for a shape whose first run is ok.
 */
const repeatable = (stage) => {
    if (drainRun === 1) {
        return true;
    }

    const first = `${drainPath(spec(stage))}.json`;

    return existsSync(first) && JSON.parse(readFileSync(first, 'utf8')).status === 'ok';
};
/**
 * @param {{ lib: string, lanes: number, workers: number }} stage
 * @returns {number[]} The rates of the stage without their files (a drain pass: [0] for its run, when it has none and
 *     is to run).
 */
const todoOf = stage => (drain
    ? [0].filter(() => repeatable(stage) && !existsSync(`${drainPath({ ...spec(stage), run: drainRun })}.json`))
    : rates.filter(rate => !existsSync(`${stepPath(spec(stage), rate)}.json`)));

if (command === 'plan') {
    plan();
} else if (command === 'run') {
    await run();
} else if (command === 'notes') {
    rewriteNotes();
} else {
    await merge();
}

function plan() {
    if (drain) {
        planDrain();

        return;
    }

    const todo = stages.map(stage => ({ stage, rates: todoOf(stage) })).filter(each => each.rates.length);
    let steps = 0;

    for (const each of todo) {
        steps += each.rates.length;
    }

    const seconds = steps * ((STEP_MS / 1000) + STEP_OVERHEAD_S) + (todo.length * STAGE_OVERHEAD_S);

    console.log(`pass ${args.pass} (${relative(process.cwd(), passDir) || '.'})`);
    console.log(`stages: ${stages.length} selected, ${todo.length} with steps to run`);
    console.log(`steps: ${stages.length * rates.length} selected, ${steps} to run`);
    console.log(`time: at most ${hours(seconds)} (every step runs; an overload skips the higher rates, a drain can `
        + `take up to ${DRAIN_MS / 1000} s more)`);

    for (const { stage, rates: left } of todo) {
        console.log(`  ${stage.lib}/${stage.lanes}/${stage.workers}: ${left.join(', ')}`);
    }
}

function planDrain() {
    const todo = stages.filter(stage => todoOf(stage).length);
    let seconds = 0;

    for (const stage of todo) {
        const jobs = drainOverrides.jobs ?? drainJobs(stage.lanes);
        const windowsMs = (drainOverrides.warmupMs ?? DRAIN_WARMUP_MS) + (drainOverrides.measureMs ?? DRAIN_MEASURE_MS);

        seconds += STAGE_OVERHEAD_S + (jobs / PLAN_FILL_RATE) + (windowsMs / 1000) + STEP_OVERHEAD_S;
    }

    console.log(`drain pass ${args.pass} (${relative(process.cwd(), passDir) || '.'})`);
    console.log(`runs: ${stages.length} selected, ${todo.length} to run`);
    console.log(`time: about ${hours(seconds)} (fills at ${PLAN_FILL_RATE} jobs/s; a fill may take up to `
        + `${FILL_CAP_MS / 60_000} min for 1M jobs, ${FILL_CAP_LARGE_MS / 60_000} min above)`);

    for (const stage of todo) {
        console.log(`  ${stage.lib}/${stage.lanes}/${stage.workers}: `
            + `${(drainOverrides.jobs ?? drainJobs(stage.lanes)).toLocaleString('en-US')} jobs`);
    }
}

async function run() {
    if (args.redo) {
        const paths = stages.flatMap(stage => pathsOf(stage).flatMap(base => ['json', 'csv']
            .map(ext => `${base}.${ext}`)));

        for (const path of paths) {
            if (!args.dry) {
                rmSync(path, { force: true });
            } else if (existsSync(path)) {
                console.log(`would delete ${path}`);
            }
        }
    }

    if (args.dry) {
        plan();

        return;
    }

    pinToCounters();

    const storage = prepareDataRoot(dataRoot);

    if (storage.fsType === 'btrfs' && !storage.nocow) {
        console.error(`${dataRoot}: on btrfs but not NOCOW (chattr +C failed): PostgreSQL's WAL would go through `
            + 'copy-on-write and compression');
        // oxlint-disable-next-line unicorn/no-process-exit -- a script
        process.exit(1);
    }

    await passMeta(storage);

    // A Ctrl-C between the polls of a stage leaves its containers: they go with the process
    process.once('SIGINT', () => {
        console.error('interrupted: removing the stage\'s containers');
        cleanup();
        process.exit(130);
    });

    for (const stage of stages) {
        const left = todoOf(stage);

        if (!left.length) {
            continue;
        }

        const started = Date.now();

        if (drain) {
            await runDrainOrExit(stage);
            console.log(`[drain ${stage.lib} ${stage.lanes}×${stage.workers}] ${Math.round((Date.now() - started) / 1000)} s`);
            continue;
        }

        try {
            await runStage({ ...spec(stage), rates: left, repo: REPO, image: args.image });
        } catch (error) {
            // The steps without files run again on the next run
            console.error(`[${stage.lib} ${stage.lanes}×${stage.workers}] error: ${/** @type {Error} */ (error).stack}`);
            cleanup();
        }

        console.log(`[${stage.lib} ${stage.lanes}×${stage.workers}] ${Math.round((Date.now() - started) / 1000)} s`);
    }
}

/**
 * A drain run; an error of the harness ends the pass: the next runs would likely meet it too, after their fills.
 * @param {{ lib: string, lanes: number, workers: number }} stage
 */
async function runDrainOrExit(stage) {
    try {
        await runDrain({ ...spec(stage), ...drainOverrides, run: drainRun, repo: REPO, image: args.image });
    } catch (error) {
        console.error(`[drain ${stage.lib} ${stage.lanes}×${stage.workers}] error: ${/** @type {Error} */ (error).stack}`);
        cleanup();
        // oxlint-disable-next-line unicorn/no-process-exit -- a script: the pass stops at the harness's error
        process.exit(1);
    }
}

/**
 * Pins the run, every thread of it, to the counters' CPUs, and so the processes it spawns on the host (the engine's
 * CLI): they inherit it. The containers' processes set their own CPUs (stage.mjs). Linux only.
 */
function pinToCounters() {
    if (process.platform !== 'linux') {
        return;
    }

    execFileSync('taskset', ['-a', '-cp', CPUS.counters, String(process.pid)], { stdio: 'ignore' });
}

/** Removes the containers and networks of the stages (named bench-…), as stage.mjs names them. */
function cleanup() {
    const names = execFileSync(ENGINE, ['ps', '-a', '--format', '{{.Names}}'], { encoding: 'utf8' })
        .split('\n').filter(name => name.startsWith('bench-'));
    const networks = execFileSync(ENGINE, ['network', 'ls', '--format', '{{.Name}}'], { encoding: 'utf8' })
        .split('\n').filter(name => name.startsWith('bench-'));

    if (names.length) {
        execFileSync(ENGINE, ['rm', '-f', '-t', '2', ...names], { stdio: 'ignore' });
    }

    if (networks.length) {
        execFileSync(ENGINE, ['network', 'rm', '-f', ...networks], { stdio: 'ignore' });
    }
}

/**
 * @param {Record<string, any>} storage Where PostgreSQL's data lies (prepareDataRoot()).
 * @returns {Promise<Record<string, any>>} The pass's meta.json: written by its first run;
 *     a later run checks that it measures the same code.
 */
async function passMeta(storage) {
    const file = join(passDir, 'meta.json');
    const current = await describe();

    if (!existsSync(file)) {
        mkdirSync(passDir, { recursive: true });

        const meta = {
            pass: args.pass,
            ...drain && { kind: 'drain' },
            ...args.profile && { profile: args.profile },
            created: new Date().toISOString(),
            ...current,
            host: host(),
            storage,
            settings: drain
                ? {
                        windowMs: WINDOW_MS, warmupMs: DRAIN_WARMUP_MS, measureMs: DRAIN_MEASURE_MS, setupMs: SETUP_MS,
                        perLane: PER_LANE, processCap: PROCESS_CAP, minJobs: DRAIN_MIN_JOBS,
                        jobsPerLane: DRAIN_JOBS_PER_LANE, fillers: FILLERS, fillBatch: FILL_BATCH,
                        fillInFlight: FILL_IN_FLIGHT, fillCapMs: FILL_CAP_MS, fillCapLargeMs: FILL_CAP_LARGE_MS,
                        degradingWindows: DEGRADING_WINDOWS, degradingShare: DEGRADING_SHARE,
                        // A smoke run's
                        ...drainOverrides,
                    }
                : {
                        windowMs: WINDOW_MS, stepMs: STEP_MS, warmupMs: WARMUP_MS, drainMs: DRAIN_MS, setupMs: SETUP_MS,
                        backlogCap: BACKLOG_CAP, perLane: PER_LANE, processCap: PROCESS_CAP, endBacklogS: END_BACKLOG_S,
                        saturatedP50Ms: SATURATED_P50_MS, saturatedP99Ms: SATURATED_P99_MS,
                        saturatedGrowthS: SATURATED_GROWTH_S,
                    },
            // What the harness chose for every library, beyond each library's own settings (meta.libs.*.settings)
            notes: notes(),
            runs: [],
        };

        writeFileSync(file, `${JSON.stringify(meta, null, 4)}\n`);
    }

    const meta = JSON.parse(readFileSync(file, 'utf8'));

    if ((meta.kind === 'drain') !== drain) {
        console.error(`the pass is ${meta.kind === 'drain' ? 'a drain pass: add --drain' : 'of steps: no --drain'}`);
        // oxlint-disable-next-line unicorn/no-process-exit -- a script
        process.exit(64);
    }

    const differ = ['sqlane', 'harness', 'versions', 'image'].filter(key => JSON.stringify(meta[key]) !== JSON.stringify(current[key]));

    if (differ.length) {
        const text = differ.map(key => `${key}: ${JSON.stringify(meta[key])} → ${JSON.stringify(current[key])}`).join('\n  ');

        if (!args.force) {
            console.error(`the pass was measured with other code (--force to add to it anyway):\n  ${text}`);
            // oxlint-disable-next-line unicorn/no-process-exit -- a script
            process.exit(1);
        }

        console.error(`--force: adding to a pass measured with other code:\n  ${text}`);
    }

    if (differ.length) {
        // The descriptions and the notes are the current code's: a forced run is for changes that leave what the
        // other libraries' steps measured as it was
        meta.notes = notes();
        meta.libs = current.libs;
    }

    meta.runs.push({
        at: new Date().toISOString(),
        args: process.argv.slice(2),
        ...args.reason && { reason: args.reason },
        storage,
        ...differ.length && { forced: Object.fromEntries(differ.map(key => [key, current[key]])) },
    });
    writeFileSync(file, `${JSON.stringify(meta, null, 4)}\n`);

    return meta;
}

/**
 * @returns {string[]} What the harness chose for every library, beyond each library's own settings
 *     (meta.libs.*.settings): of a pass of steps, or of a drain pass.
 */
function notes() {
    if (!drain) {
        return stepNotes();
    }

    const { pools, hostOther, storage, io, handler, processCap, graphilePool } = sharedNotes();
    const { jobs, memLimit, ioMs, payloadBytes: bytes, processCap: cap, laneLimit } = drainOverrides;
    const warmupMs = drainOverrides.warmupMs ?? DRAIN_WARMUP_MS;
    const measureMs = drainOverrides.measureMs ?? DRAIN_MEASURE_MS;
    // A pass with the ceiling's options: its notes say only what holds for it, none of drain_2's history
    const ceiling = profileNotes().length > 0;
    const backlog = jobs
        ? `${jobs.toLocaleString('en-US')} jobs (--jobs)`
        : `max(${DRAIN_MIN_JOBS.toLocaleString('en-US')}, ${DRAIN_JOBS_PER_LANE} × lanes) jobs`;
    const payload = bytes === 0 ? '{ id, lane, at }, about 50 bytes' : `${bytes} bytes of JSON`;
    const repeatsCeiling = 'Repeats: --run 2, 3 … of the shapes whose first run is ok, as meta.runs lists. shape_rate_min and '
        + 'shape_rate_max are empty for a single run.';
    const repeatsDrain2 = 'Repeats (from drain_2): run 2 only for the libraries whose rate varies between runs, at each shape whose '
        + 'run 1 is ok: sqlane (all shapes), pg-boss (10 to 1000 lanes), River, Graphile Worker and BullMQ on '
        + 'PostgreSQL; run 3 only where runs 1 and 2 differ by over 15% (of the lower). Single-run shapes: BullMQ on '
        + 'Redis (stable within about 1% over drain_1\'s three runs), Boring Node Queue (a flat rate per process), '
        + 'Sidequest (far below the others), pg-boss at 10000 lanes (fills of 10M jobs, about 10 min each) and the '
        + 'failed shapes. shape_rate_min and shape_rate_max are empty for a single run.';
    const timeoutCeiling = 'A run whose workers\' start() has not ended by the end of the windows fails as "start timeout" (its '
        + 'numbers kept). A fill over its cap fails as "fill over cap" with the jobs added.';
    const timeoutDrain2 = 'A run whose workers\' start() has not ended by the end of the windows fails as "start timeout" (its numbers '
        + 'kept): River at 10000 lanes, whose client starts its queues one after the other (in full-5, a setup '
        + 'timeout over 5 minutes). BullMQ on Redis at 10000 lanes × 4 workers needs more Redis clients than its '
        + 'limit and fails without running; at × 1 Redis runs out of its 4 GB during the fill (the jobs added are '
        + 'in the note). A fill over its cap fails as "fill over cap" with the jobs added (Sidequest at 10000 lanes: '
        + 'one enqueue per job).';

    return [
        ...profileNotes(),
        pools,
        `The backlog: ${backlog}, job k on `
        + 'lane k mod lanes, added before any worker starts by the library\'s bulk enqueue on its own connections '
        + '(BullMQ: addBulk per lane queue; Sidequest: one enqueue per job, at once), in batches of '
        + `${FILL_BATCH}, ${FILL_IN_FLIGHT} at once in each of ${FILLERS} producer processes (one when ${FILLERS} `
        + 'would exceed a server\'s connections; meta.json `fillers` per run). No business transaction. A fill '
        + `over ${FILL_CAP_MS / 60_000} min (${FILL_CAP_LARGE_MS / 60_000} min above `
        + `${DRAIN_MIN_JOBS.toLocaleString('en-US')} jobs) fails the run as "fill over cap"`
        + `${memLimit === false
            ? ' (no memory limit here: no server is killed for one).'
            : '; a server that the kernel kills for its 4 GB during it fails the run as "<server> out of memory at N jobs".'}`,
        'After the fill, the producers\' containers go, ANALYZE runs (libraries on PostgreSQL), and the workers, '
        + 'whose queues were open but not started, start at once. ANALYZE runs again 10 s into the warm-up. '
        + `The rate is the median of the measured windows' rates (${measureMs / 1000} s after a `
        + `${warmupMs / 1000} s warm-up, windows of ${WINDOW_MS / 1000} s). Flags: "degrading" when the mean `
        + `of the last ${DEGRADING_WINDOWS} measured windows is under ${100 * DEGRADING_SHARE}% of the first `
        + `${DEGRADING_WINDOWS}'s; "lower bound" when the backlog emptied before the end (the windows from the one `
        + 'it emptied in are left out). Latency counts from each job\'s enqueue: the time it waited in the backlog.',
        'When the backlog empties before the measured windows end, the rate is the median of the full measured '
        + `windows before the one it emptied in: flagged "short window (n)" with n >= ${SHORT_WINDOWS_MIN} of them, `
        + '"lower bound" with fewer (none: the jobs over the time to empty). merge recomputes every ok run\'s rate '
        + 'and flags with this rule (drain.mjs drainRate()), and adds each shape\'s median, min and max rate over '
        + 'its ok runs (repeats: --run 2, 3 of the shapes whose first run is ok).',
        ceiling ? repeatsCeiling : repeatsDrain2,
        ceiling ? timeoutCeiling : timeoutDrain2,
        hostOther, storage, io,
        ioMs === 0 || bytes !== undefined
            ? `The handler ${ioMs === 0 ? 'is empty: no wait, no timer' : `waits ${ioMs ?? IO_MS} ms`}; it does no CPU `
            + `work, so a worker's CPU is the library's own. The payload is ${payload}.`
            : handler,
        cap === undefined && laneLimit === undefined
            ? processCap
            : processCap.replace(`at most ${PROCESS_CAP} jobs`, `at most ${cap ?? PROCESS_CAP} jobs`)
                    .replace(`(lanes × ${PER_LANE} below that)`, laneLimit === false
                        ? `(sqlane: no per-lane limit, --no-lane-limit)`
                        : `(lanes × ${PER_LANE} below that)`),
        graphilePool,
    ];
}

/** Rewrites a pass's notes with the current code's, for its runs' flags, keeping its side checks */
function rewriteNotes() {
    const file = join(passDir, 'meta.json');
    const meta = JSON.parse(readFileSync(file, 'utf8'));
    const keys = [
        'jobs', 'warmupMs', 'measureMs', 'latency', 'memLimit', 'ioMs', 'payloadBytes', 'processCap', 'laneLimit',
    ];
    /** @type {Record<string, unknown>} */
    const expected = {
        warmupMs: DRAIN_WARMUP_MS, measureMs: DRAIN_MEASURE_MS, processCap: PROCESS_CAP, ...drainOverrides,
    };
    const differ = keys.filter(k => meta.kind === 'drain' && meta.settings[k] !== expected[k]);

    if ((meta.kind === 'drain') !== drain || differ.length > 0 || (meta.profile ?? undefined) !== args.profile) {
        console.error(`the flags are not the pass's: ${drain ? '' : 'no --drain; '}${differ.join(', ')}`
            + `${(meta.profile ?? undefined) === args.profile ? '' : `; --profile ${meta.profile}`}`);
        // oxlint-disable-next-line unicorn/no-process-exit -- a script
        process.exit(64);
    }

    meta.notes = [...notes(), ...meta.notes.filter((/** @type {string} */ n) => n.startsWith(SIDE_CHECK))];
    writeFileSync(file, `${JSON.stringify(meta, null, 4)}\n`);
    console.log(`${file}: ${meta.notes.length} notes`);
}

/**
 * @returns {string[]} A drain pass's departures from the realistic setup (the ceiling options), as one note first: none
 *     for a realistic pass.
 */
function profileNotes() {
    const { latency, memLimit, ioMs, payloadBytes: bytes, processCap, laneLimit } = drainOverrides;
    const smallest = `the smallest payload the harness can count, { id, lane, at } (about 50 bytes; ${PAYLOAD_BYTES} `
        + 'bytes in the realistic passes)';
    const noLatency = 'no network latency: netem keeps its 1 Gbit/s on each container\'s eth0, without its 0.5 ms '
        + 'delay (no 1 ms round trip)';
    const departures = [
        latency === false && noLatency,
        memLimit === false && 'no memory limit on any container (the realistic passes: 4 GB each)',
        ioMs === 0 && `an empty handler: no ${IO_MS} ms wait, no timer`,
        bytes !== undefined && bytes < PAYLOAD_BYTES
        && (bytes === 0 ? smallest : `a ${bytes}-byte payload (${PAYLOAD_BYTES} in the realistic passes)`),
        processCap !== undefined && `a process cap of ${processCap} jobs at once per worker process (${PROCESS_CAP} `
        + 'in the realistic passes)',
        laneLimit === false && `no per-lane limit (sqlane's localConcurrencyLimits of ${PER_LANE} per lane in the `
        + 'realistic passes)',
    ].filter(Boolean);

    if (!departures.length) {
        return [];
    }

    return [`NOT REALISTIC${args.profile ? ` (profile "${args.profile}")` : ''}: the most a library runs with nothing `
        + `around it, an upper bound, not a production number. It differs from a realistic drain pass (drain_2) in: `
        + `${departures.join('; ')}. The rest is drain_2's: CPUs, pools, `
        + `${laneLimit === false ? '' : `${PER_LANE} jobs per lane, `}`
        + `${processCap === undefined ? `the process cap of ${PROCESS_CAP}, ` : ''}`
        + 'PostgreSQL\'s configuration (max_wal_size, fsync and synchronous_commit on), Redis\'s AOF, the '
        + 'NOCOW data root, the fill, the rate and flag rules; the backlog and the windows are in meta.json '
        + '`settings` (jobs, warmupMs, measureMs).'];
}

/**
 * @returns {Record<'pools' | 'hostOther' | 'storage' | 'io' | 'handler' | 'processCap' | 'graphilePool', string>} The
 *     notes of every pass: of steps and of drains.
 */
function sharedNotes() {
    return {
        pools:
            'Each library\'s pool is the size its docs recommend, else its default (meta.libs.*.settings): sqlane 3 '
            + '(docs), pg-boss, River, Sidequest and Boring Node Queue\'s workers 10 (defaults); BullMQ on PostgreSQL '
            + 'and Graphile Worker one pool per process shared by its queues and workers or runners, as both document, '
            + 'of lanes + 10, but Graphile Worker\'s lanes × 6 up to 10 lanes (each worker or runner holds one of its '
            + 'connections for its LISTEN). Pools never close idle connections '
            + '(the counters of a closed backend are lost). A stage whose estimated connections exceed '
            + 'PostgreSQL\'s max_connections fails without running.',
        hostOther:
            'host_other_cpu_ms is the host\'s busy CPU time outside the stage\'s containers\' cgroups: mostly the '
            + 'stage\'s own kernel work there (the bridge, netem and rootless network softirqs, PostgreSQL\'s '
            + 'writeback), which grows with the containers\' CPU and network bytes, plus the host runner (matrix.mjs and '
            + `the engine CLI calls it spawns, pinned to the counters' CPUs ${CPUS.counters}) and any foreign work.`,
        storage:
            'PostgreSQL\'s data lives in a fresh directory per stage under the data root (meta.json `storage`: '
            + '--pgdata-root, ~/sqlane-bench/pgdata by default), bind-mounted, deleted after the stage. The bench '
            + 'host\'s disk is btrfs with zstd compression on dm-crypt (LUKS, kept): the root is NOCOW (chattr +C), '
            + 'so its files get neither copy-on-write nor compression; dm-crypt still encrypts every write. Before '
            + 'drain_io_check, the data lay in the pass\'s .work directory on that btrfs with CoW and compression, '
            + 'where WAL writes and fsyncs stalled under host I/O pressure (fills 4× slower, ~95 s stalls at 1000 '
            + 'lanes × 4, a wide spread between runs). PostgreSQL keeps its defaults for durability: fsync on, '
            + `synchronous_commit on, no tmpfs. max_wal_size is ${PG_MAX_WAL_SIZE} for every library (from drain_2): `
            + 'at its default 1 GB, which full_5, drain_1 and drain_io_check ran with, a fill of 1M jobs checkpointed '
            + 'every 4 to 13 s ("checkpoints are occurring too frequently"), each with its full-page writes. Redis\'s AOF (appendfsync everysec) lives in a fresh '
            + 'directory of its own under the same root (before: its container\'s /tmp, on the container storage on '
            + 'that btrfs).',
        io:
            'I/O per window: io_some_ms_host and io_full_ms_host, the host\'s I/O pressure stall time '
            + '(/proc/pressure/io: some task, or every non-idle task, waiting on I/O; ms of the 5000 of a window); '
            + 'io_some_ms_db, io_full_ms_db, the same of PostgreSQL\'s container (its cgroup\'s io.pressure); '
            + 'io_{read,write}_{bytes,ops}_host, the block I/O of the host\'s physical disks (/proc/diskstats, '
            + 'anyone\'s); io_{read,write}_{bytes,ops}_db, PostgreSQL\'s container\'s (io.stat, writeback '
            + 'included): empty on the bench host, whose rootless podman cgroups lack the io controller (systemd '
            + 'delegates cpu, memory, pids). Each step\'s and drain run\'s record sums them up over its measured '
            + 'windows (io_host_some_pct, io_host_full_pct, io_host_some_max_pct: the worst window, io_db_some_pct, '
            + 'io_db_full_pct: % of the time; io_host_*_per_s, io_db_*_per_s), a drain\'s fill too (fill_io_*).',
        handler:
            'The handler waits 1 ms; it does no CPU work, so a worker\'s CPU is the library\'s own. The payload is '
            + '1 kB of JSON.',
        processCap:
            `A worker process runs at most ${PROCESS_CAP} jobs at once (lanes × ${PER_LANE} below that) in every library `
            + 'with a process-wide limit: sqlane `localMaxConcurrency`, pg-boss `localConcurrency` × `batchSize`, '
            + 'Sidequest `maxConcurrentJobs`, Boring Node Queue `concurrency` (its only limit: none per lane). In a '
            + 'real app a process runs no more jobs at once than its database pool can serve. BullMQ, River and '
            + `Graphile Worker have no process-wide limit: lanes × ${PER_LANE} (meta.libs.*.processCap).`,
        graphilePool:
            'Graphile Worker\'s shared pool is, per shape, the better of the two sizes measured: its docs\' "10 or '
            + 'concurrentJobs + 2, whichever is larger" per runner (lanes × 6) at 10 lanes, where it left fewer jobs '
            + 'undrained at 10000 jobs/s; lanes + 10 from 100 lanes, where the docs\' pool (about 1000 connections over '
            + 'the worker processes) saturated PostgreSQL\'s CPUs and turned enqueue-bound at rates that lanes + 10 kept '
            + '(100 × 4 and 500 × 1 from 100 jobs/s, 100 × 1 from 1000). Those steps of the docs\' pool are kept aside '
            + '(results/full-5-graphile-docs-pool-trial on the bench host, meta.runs).',
    };
}

/**
 * @returns {string[]} The notes of a pass of steps.
 */
function stepNotes() {
    const shared = sharedNotes();

    return [
        shared.pools,
        'PostgreSQL has 4 GB, as every container (shared_buffers 1 GB): a step in which the kernel kills one of '
        + 'its processes for that limit fails as `postgres out of memory (N connections)`, N the most client '
        + 'connections seen, and skips the higher rates.',
        'The producer model: open loop, batched. Every 10 ms each producer process takes the jobs that became '
        + 'due and commits them as one business transaction: a multi-row INSERT into orders and the '
        + 'library\'s bulk enqueue in it (meta.libs.*.enqueue: "bulk in transaction"); a library whose '
        + 'enqueue cannot join the transaction enqueues after the COMMIT, in bulk ("bulk after commit", '
        + 'BullMQ\'s addBulk per lane queue) or one call per job, all at once ("single after commit", '
        + 'Sidequest: no bulk API). A job\'s latency counts from its own due time, not the tick\'s.',
        'Each producer process holds its business transactions on a pool of 64 (Boring Node Queue: its Knex '
        + 'pool of 64) and keeps at most 512 jobs in open transactions (later jobs wait); one producer up to '
        + '1000 jobs/s, four above.',
        `A step is overloaded when it is not drained ${DRAIN_MS / 1000} s after its end, or when its backlog at `
        + `its end (t = ${STEP_MS / 1000} s) exceeds ${END_BACKLOG_S} s of its target rate (stage.mjs `
        + 'stepStatus(); merge recomputes the statuses with it). It records `undrained`, the jobs no worker ran '
        + `${DRAIN_MS / 1000} s after its end (or at the halt), and a null \`lost\`: \`lost\` counts only the `
        + 'committed jobs no worker ran after a full drain. Overloaded and failed steps skip the higher rates.',
        'A step that keeps its rate by that rule is saturated, not ok, when the median p50 latency of its windows '
        + `after the warm-up exceeds ${SATURATED_P50_MS} ms, their median p99 exceeds ${SATURATED_P99_MS} ms, `
        + 'or when its backlog grows over them (the last '
        + `window's over the first's by more than ${SATURATED_GROWTH_S} s of the target rate). A saturated step `
        + 'does not skip the higher rates.',
        'A step whose producers committed under 95% of its target is enqueue-bound (formerly producer-bound) and '
        + 'does not skip the higher rates. Its note says what bounds the enqueue, by the median CPU over the windows '
        + 'after the warm-up (the first that applies): "database saturated" when PostgreSQL\'s container exceeds '
        + `${100 * DB_SATURATED_CPU}% of its ${CPUS.db.split(',').length} CPUs (its backends contend on locks and `
        + `WAL well before every CPU is busy); "Redis saturated" when Redis's exceeds ${100 * REDIS_SATURATED_CPU}% `
        + 'of one CPU (it shares PostgreSQL\'s CPUs, but runs its commands on one thread); "producer saturated" when '
        + `the producers' containers exceed ${100 * PRODUCER_SATURATED_CPU}% of their `
        + `${CPUS.producers.split(',').length} CPUs; else "neither saturated" (the library's enqueue path waits on `
        + 'something else: locks, round trips, its pool).',
        shared.hostOther,
        shared.storage,
        shared.io,
        shared.handler,
        'The first step of each stage runs at 0 jobs/s: 60 s with the producers sending nothing, for the '
        + 'libraries\' idle CPU, instructions, network and memory; its latency columns are empty, its status '
        + 'ok unless a process fails, and it never skips the higher rates.',
        'ANALYZE runs 10 s into each step\'s warm-up (every step but the 0 jobs/s one), which the medians '
        + `exclude (the first ${WARMUP_MS / 1000} s): each step's plans use statistics of its own load. `
        + 'Best-effort: the step\'s analyzedAtMs (ms after its start) is null when it failed.',
        shared.processCap,
        shared.graphilePool,
    ];
}

/**
 * @returns {Promise<Record<string, any>>} What the numbers depend on: sqlane's code, the libraries, the image.
 */
async function describe() {
    const adapters = await Promise.all(Object.keys(LIBS).map(async lib => [lib, await LIBS[lib]()]));
    const image = execFileSync(ENGINE, ['image', 'inspect', '--format', '{{.Id}}', args.image], { encoding: 'utf8' })
        .trim();
    const inImage = execFileSync(ENGINE, ['run', '--rm', args.image, 'bash', '-c',
        'node -v; /usr/lib/postgresql/18/bin/postgres --version; redis-server --version'], { encoding: 'utf8' })
        .trim().split('\n');

    return {
        sqlane: { commit: commit(), srcSha256: hashTree(join(REPO, 'src')) },
        harness: { sha256: harnessHash() },
        versions: Object.fromEntries(adapters.map(([lib, adapter]) => [lib, adapter.version])),
        image: { id: image, name: args.image, node: inImage[0], postgres: inImage[1], redis: inImage[2] },
        libs: Object.fromEntries(adapters.map(([lib, adapter]) => [lib, {
            name: adapter.name, repo: adapter.repo, backend: adapter.backend, transactional: adapter.transactional,
            enqueue: adapter.enqueue,
            laneLimit: adapter.laneLimit, processCap: adapter.processCap, mapping: adapter.mapping,
            retention: adapter.retention,
            settings: adapter.settings,
        }])),
    };
}

/**
 * @returns {string} sqlane's commit: from git, or from bench/compare/v2/.commit, which the copy to the host writes
 *     (rsync leaves .git behind).
 */
function commit() {
    try {
        return execFileSync('git', ['-C', REPO, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: 'pipe' }).trim();
    } catch {
        const file = join(import.meta.dirname, '.commit');

        return existsSync(file) ? readFileSync(file, 'utf8').trim() : 'unknown';
    }
}

/**
 * @param {string} dir
 * @returns {string} The SHA-256 of the files of a tree, paths and contents: the code that ran, committed or not.
 */
function hashTree(dir) {
    const hash = createHash('sha256');
    const files = readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter(entry => entry.isFile() && !entry.name.endsWith('.test.js'))
        .map(entry => join(entry.parentPath, entry.name))
        .toSorted();

    for (const file of files) {
        hash.update(relative(dir, file)).update('\0').update(readFileSync(file)).update('\0');
    }

    return hash.digest('hex');
}

/**
 * @returns {string} The SHA-256 of the harness's code: bench/compare/v2 (its results, work files and .commit aside) and
 *     bench/lib/proc_usage_linux.py.
 */
function harnessHash() {
    const hash = createHash('sha256');
    const dir = import.meta.dirname;
    const files = readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter(entry => entry.isFile() && entry.name !== '.DS_Store')
        .map(entry => relative(dir, join(entry.parentPath, entry.name)))
        .filter(file => !file.startsWith('results') && !file.split('/').includes('.work') && file !== '.commit'
            && !file.split('/').includes('node_modules'))
        .toSorted();

    for (const file of files) {
        hash.update(file).update('\0').update(readFileSync(join(dir, file))).update('\0');
    }

    hash.update('proc_usage_linux.py').update('\0').update(readFileSync(join(REPO, 'bench/lib/proc_usage_linux.py')));

    return hash.digest('hex');
}

/**
 * @param {string} file
 * @returns {string} The file's text, trimmed, or '' when there is no such file.
 */
function readText(file) {
    return existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
}

/**
 * @param {string} file
 * @param {string[]} rest
 * @returns {string} The command's output, trimmed, or '' when it failed.
 */
function output(file, rest) {
    try {
        return execFileSync(file, rest, { encoding: 'utf8', stdio: 'pipe' }).trim();
    } catch {
        return '';
    }
}

/** @returns {Record<string, any>} */
function host() {
    return {
        cpu: cpus()[0]?.model,
        logicalCpus: cpus().length,
        memoryBytes: totalmem(),
        kernel: output('uname', ['-r']),
        engine: output(ENGINE, ['--version']),
        node: process.version,
        perfEventParanoid: readText('/proc/sys/kernel/perf_event_paranoid'),
        governor: readText('/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor'),
    };
}

/** The step files of the pass, merged into <passDir> or --out. */
async function merge() {
    const out = resolve(args.out ?? passDir);
    const meta = existsSync(join(passDir, 'meta.json'))
        ? JSON.parse(readFileSync(join(passDir, 'meta.json'), 'utf8'))
        : {};
    const adapters = Object.fromEntries(await Promise.all(Object.keys(LIBS)
        .map(async lib => [lib, await LIBS[lib]()])));
    const libDirs = readdirSync(passDir, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && LIBS[entry.name]).map(entry => entry.name);
    // The order of the matrix: libraries as listed, then lanes, workers and rate ascending
    const order = Object.keys(LIBS);
    const files = libDirs.flatMap(lib => readdirSync(join(passDir, lib)).filter(file => file.endsWith('.json'))
        .map(file => ({
            lib,
            base: join(passDir, lib, file.replace(/\.json$/u, '')),
            key: file.split('.')[0].split('-').map(Number),
        })))
        .toSorted((a, b) => (order.indexOf(a.lib) - order.indexOf(b.lib)) || (a.key[0] - b.key[0])
            || (a.key[1] - b.key[1]) || ((a.key[2] || 1) - (b.key[2] || 1)));
    const isDrain = meta.kind === 'drain';
    // A drain pass: a run per row (drain.mjs), its rate and flags recomputed by drainRate(), with its shape's median,
    // min and max rate over its ok runs
    const first = isDrain
        ? ['lib', 'lanes', 'workers', 'run', 'status', 'note', 'rate', 'shape_rate_median', 'shape_rate_min',
                'shape_rate_max', 'shape_runs', 'flags', 'jobs', 'loaded', 'fill_ms', 'fill_rate', 'slots_per_worker',
                'lane_limit', 'lost', 'duplicated', 'table_bytes', 'dead_rows']
        : ['lib', 'lanes', 'workers', 'rate', 'run', 'status', 'note', 'slots_per_worker', 'lane_limit', 'lost',
                'undrained', 'duplicated', 'table_bytes', 'dead_rows'];
    const records = files.map(({ lib, base }) => {
        const read = JSON.parse(readFileSync(`${base}.json`, 'utf8'));
        const record = isDrain ? drainRecomputed(read, base) : recomputed(read, base);
        const { laneLimit, processCap } = adapters[lib];
        const snake = Object.fromEntries(Object.entries(record).map(([key, value]) => [
            key.replaceAll(/[A-Z]/gu, letter => `_${letter.toLowerCase()}`), value,
        ]));

        return {
            ...snake,
            // A pass before the process cap: only the libraries without a limit per lane had one (fallbackSlots)
            slots_per_worker: slotsPerWorker(record.lanes, { laneLimit, processCap }, meta.settings?.fallbackSlots),
            lane_limit: laneLimit,
        };
    });
    if (isDrain) {
        addShapeRates(records);
    }

    const columns = [
        ...first,
        ...new Set(records.flatMap(record => Object.keys(record)).filter(key => !first.includes(key))),
    ];
    let header = '';
    const windows = [];

    for (const { base } of files) {
        if (!existsSync(`${base}.csv`)) {
            continue;
        }

        const [head, ...rows] = readFileSync(`${base}.csv`, 'utf8').split('\n').filter(Boolean);

        if (header && head !== header) {
            throw new Error(`${base}.csv: its columns differ from the other steps'`);
        }

        header = head;
        windows.push(...rows);
    }

    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'steps.csv'), `${[columns.join(','),
        ...records.map(record => columns.map(column => csv(record[column])).join(','))].join('\n')}\n`);
    writeFileSync(join(out, 'windows.csv'), `${[header, ...windows].join('\n')}\n`);

    if (out !== passDir && existsSync(join(passDir, 'meta.json'))) {
        cpSync(join(passDir, 'meta.json'), join(out, 'meta.json'));
    }

    console.log(`${relative(process.cwd(), out)}: ${records.length} steps, ${windows.length} windows`
        + `${meta.rounds ? `, ${meta.rounds} rounds (a pass with a hashing handler)` : ''}`);
}

/**
 * @param {number} lanes
 * @param {{ laneLimit: boolean, processCap: boolean }} adapter
 * @param {number | undefined} fallbackSlots The setting of a pass before the process cap: only the libraries without a
 *     limit per lane had one.
 * @returns {number} The slots of a worker process.
 */
function slotsPerWorker(lanes, { laneLimit, processCap }, fallbackSlots) {
    if (fallbackSlots) {
        return laneLimit ? lanes * PER_LANE : Math.min(lanes * PER_LANE, fallbackSlots);
    }

    return processCap ? Math.min(lanes * PER_LANE, PROCESS_CAP) : lanes * PER_LANE;
}

/**
 * @param {Record<string, any>} record A step's .json.
 * @param {string} base Its path without the extension: its .csv gives the windows (and the backlog at the step's end
 *     when the record lacks it: a step of an earlier harness).
 * @returns {Record<string, any>} The record with its status recomputed by stepStatus(), the rule of the current
 *     harness, from its end-of-step numbers and its windows, when it ran (ok, overloaded, enqueue-bound or
 *     saturated), and its note with it; a status that changes keeps the old one as `recordedStatus` (not the rename
 *     of producer-bound to enqueue-bound). A record of an earlier harness gets its
 *     `undrained` from its totals.
 */
function recomputed(record, base) {
    if (!['ok', 'overloaded', 'enqueue-bound', 'producer-bound', 'saturated'].includes(record.status)
        || typeof record.enqueued !== 'number') {
        return record;
    }

    // An earlier harness's name of enqueue-bound
    const recorded = record.status === 'producer-bound' ? 'enqueue-bound' : record.status;

    let { endBacklog } = record;
    let windows = [];

    if (existsSync(`${base}.csv`)) {
        const [head, ...rows] = readFileSync(`${base}.csv`, 'utf8').split('\n').filter(Boolean);

        windows = statusWindows(head.split(','), rows.map(row => row.split(',')));
        endBacklog ??= windows.find(window => window.tS === STEP_MS / 1000)?.backlog ?? 0;
    }

    // An earlier harness's record: drained when it counted the lost jobs, halted by its note
    const drained = record.drained ?? record.lost !== null;
    const halted = record.halted ?? (record.note?.startsWith('backlog over') ? record.note : '');
    const { status, note } = stepStatus({
        rate: record.rate, target: record.target, enqueued: record.enqueued, processed: record.processed, drained,
        producersDone: record.producersDone ?? !record.note?.startsWith('the producers'), halted,
        endBacklog: endBacklog ?? 0, windows,
    });
    const undrained = record.undrained !== undefined || drained
        ? record.undrained ?? null
        : Math.max(0, record.enqueued - record.processed);

    return status === recorded
        ? { ...record, status, note, endBacklog, undrained }
        : { ...record, status, note, endBacklog, undrained, recordedStatus: record.status };
}

/**
 * @param {Record<string, any>} record A drain run's .json.
 * @param {string} base Its path without the extension: its .csv gives the windows.
 * @returns {Record<string, any>} An ok run with its rate, flags and note recomputed by drainRate() from its windows
 *     (the rule of the current harness); its recorded rate as `recordedRate` when it changes.
 */
function drainRecomputed(record, base) {
    if (record.status !== 'ok' || !existsSync(`${base}.csv`)) {
        return record;
    }

    const [head, ...rows] = readFileSync(`${base}.csv`, 'utf8').split('\n').filter(Boolean);
    const at = (/** @type {string} */ name) => head.split(',').indexOf(name);
    const windows = rows.map(row => row.split(',')).map(cells => ({
        tS: Number(cells[at('t_s')]), processed: Number(cells[at('processed')]),
    }));
    const result = drainRate({ windows, warmupMs: record.warmupMs, emptiedAtS: record.emptiedAtS });

    return {
        ...record, ...result, note: result.flags.join(', '),
        ...result.rate !== record.rate && { recordedRate: record.rate },
    };
}

/**
 * @param {Record<string, any>} record
 * @returns {string} Its shape: lib/lanes/workers.
 */
function shapeOf(record) {
    return `${record.lib}/${record.lanes}/${record.workers}`;
}

/**
 * Adds to each drain run its shape's median rate over the shape's ok runs, their count, and their min and max when
 * there are two runs or more.
 * @param {Record<string, any>[]} records Snake-cased drain runs.
 */
function addShapeRates(records) {
    /** @type {Map<string, number[]>} */
    const shapes = new Map();
    for (const record of records.filter(each => each.status === 'ok' && typeof each.rate === 'number')) {
        shapes.set(shapeOf(record), [...shapes.get(shapeOf(record)) ?? [], record.rate]);
    }

    for (const record of records) {
        const shapeRates = shapes.get(shapeOf(record));

        if (shapeRates) {
            // A min and a max of one run would only repeat its rate
            const several = shapeRates.length >= 2;

            Object.assign(record, {
                shape_rate_median: Math.round(medianOf(shapeRates) ?? 0),
                shape_rate_min: several ? Math.min(...shapeRates) : null,
                shape_rate_max: several ? Math.max(...shapeRates) : null,
                shape_runs: shapeRates.length,
            });
        }
    }
}

/**
 * @param {unknown} value
 * @returns {string} The value as a CSV field.
 */
function csv(value) {
    if (value === null || value === undefined) {
        return '';
    }

    const text = String(value);

    return /[",\n]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/**
 * @param {number} seconds
 * @returns {string} The time in hours and minutes.
 */
function hours(seconds) {
    return `${Math.floor(seconds / 3600)} h ${Math.round((seconds % 3600) / 60)} min`;
}
