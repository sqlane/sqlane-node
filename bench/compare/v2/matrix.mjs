// The matrix of the v2 comparison, run on the host (stage.mjs starts a container per role):
//
//   node bench/compare/v2/matrix.mjs plan  --pass <id> [filters]
//   node bench/compare/v2/matrix.mjs run   --pass <id> [filters] [--redo] [--force] [--dry]
//   node bench/compare/v2/matrix.mjs merge --pass <id>
//
// Filters: --lib a,b --lanes 10,100 --workers 1,4 --rate 1,10 select the stages and steps; --from
// <lib>/<lanes>/<workers> starts at a stage, so that a pass splits into runs of a few stages each. A step with its
// files is done: a rerun skips it, and --redo deletes the selected steps' files first. The stages run sqlane first,
// then the other libraries in the order of libs/index.mjs, lanes ascending, then workers; with --given-order, lanes
// and workers in the order of their filters (--lanes 1000,10000,10 --workers 4,1: the most telling stages first).
//
// The first run of a pass writes <passDir>/meta.json: the libraries' versions and settings, the host, sqlane's commit
// and the hash of its src/, the image, the hash of the harness (bench/compare/v2 and bench/lib/proc_usage_linux.py).
// A later run refuses to add steps measured with other code, unless --force.
//
// merge writes <passDir>/windows.csv (every 5 s window) and steps.csv (a step per row); with --out <dir>, there
// instead, with a copy of meta.json. The pass directory defaults to bench/compare/v2/results/<pass> (--dir).
/* oxlint-disable no-await-in-loop -- one stage after the other */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { LIBS } from './libs/index.mjs';
import {
    BACKLOG_CAP, DRAIN_MS, END_BACKLOG_S, PER_LANE, PROCESS_CAP, REPO, runStage, SATURATED_GROWTH_S, SATURATED_P50_MS,
    SATURATED_P99_MS,
    SETUP_MS, STEP_MS, stepPath, statusWindows, stepStatus, WARMUP_MS, WINDOW_MS,
} from './stage.mjs';

// oxlint-disable-next-line node/no-process-env -- the container engine of the host
const ENGINE = process.env.ENGINE ?? 'podman';
const LANES = [10, 100, 500, 1000, 10_000];
/** 0: an idle step, the producers send nothing: what the libraries cost with no job */
const RATES = [0, 1, 10, 100, 1000, 10_000, 50_000];
const WORKERS = [1, 4];
/** A step's time beyond its minute, drain and sampling included, and a stage's setup and teardown, for the plan */
const STEP_OVERHEAD_S = 12;
const STAGE_OVERHEAD_S = 45;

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
        'image': { type: 'string', default: 'localhost/sqlane-bench:v2' },
        'redo': { type: 'boolean', default: false },
        'force': { type: 'boolean', default: false },
        'dry': { type: 'boolean', default: false },
        'given-order': { type: 'boolean', default: false },
    },
});
const command = positionals[0];

if (!['plan', 'run', 'merge'].includes(command) || !args.pass) {
    console.error('usage: matrix.mjs plan|run|merge --pass <id> [--lib a,b] [--lanes ..] [--workers ..] [--rate ..] '
        + '[--from lib/lanes/workers] [--given-order] [--redo] [--force] [--dry] [--dir <passDir>] [--out <dir>] [--image <image>]');
    // oxlint-disable-next-line unicorn/no-process-exit -- a script
    process.exit(64);
}

const passDir = resolve(args.dir ?? join(import.meta.dirname, 'results', args.pass));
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
let stages = Object.keys(LIBS).filter(lib => libs.includes(lib)).flatMap(lib => numbers(args.lanes, LANES)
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
 * @returns {{ lib: string, lanes: number, workers: number, passDir: string }} The stage, in the pass.
 */
const spec = stage => ({ ...stage, passDir });
/**
 * @param {{ lib: string, lanes: number, workers: number }} stage
 * @returns {number[]} The rates of the stage without their files.
 */
const todoOf = stage => rates.filter(rate => !existsSync(`${stepPath(spec(stage), rate)}.json`));

if (command === 'plan') {
    plan();
} else if (command === 'run') {
    await run();
} else {
    await merge();
}

function plan() {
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

async function run() {
    if (args.redo) {
        const paths = stages.flatMap(stage => rates.flatMap(rate => ['json', 'csv']
            .map(ext => `${stepPath(spec(stage), rate)}.${ext}`)));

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

    await passMeta();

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
 * @returns {Promise<Record<string, any>>} The pass's meta.json: written by its first run;
 *     a later run checks that it measures the same code.
 */
async function passMeta() {
    const file = join(passDir, 'meta.json');
    const current = await describe();

    if (!existsSync(file)) {
        mkdirSync(passDir, { recursive: true });

        const meta = {
            pass: args.pass,
            created: new Date().toISOString(),
            ...current,
            host: host(),
            settings: {
                windowMs: WINDOW_MS, stepMs: STEP_MS, warmupMs: WARMUP_MS, drainMs: DRAIN_MS, setupMs: SETUP_MS,
                backlogCap: BACKLOG_CAP, perLane: PER_LANE, processCap: PROCESS_CAP, endBacklogS: END_BACKLOG_S,
                saturatedP50Ms: SATURATED_P50_MS, saturatedP99Ms: SATURATED_P99_MS,
                saturatedGrowthS: SATURATED_GROWTH_S,
            },
            // What the harness chose for every library, beyond each library's own settings (meta.libs.*.settings)
            notes: [
                'Each library\'s pool is the size its docs recommend, else its default (meta.libs.*.settings): sqlane 3 '
                + '(docs), pg-boss, River, Graphile Worker (per runner), BullMQ on PostgreSQL (per queue and worker), '
                + 'Sidequest and Boring Node Queue\'s workers 10 (defaults). Pools never close idle connections '
                + '(the counters of a closed backend are lost). A stage whose estimated connections exceed '
                + 'PostgreSQL\'s max_connections fails without running.',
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
                'The handler waits 1 ms; it does no CPU work, so a worker\'s CPU is the library\'s own. The payload is '
                + '1 kB of JSON.',
                'The first step of each stage runs at 0 jobs/s: 60 s with the producers sending nothing, for the '
                + 'libraries\' idle CPU, instructions, network and memory; its latency columns are empty, its status '
                + 'ok unless a process fails, and it never skips the higher rates.',
                'ANALYZE runs 10 s into each step\'s warm-up (every step but the 0 jobs/s one), which the medians '
                + `exclude (the first ${WARMUP_MS / 1000} s): each step's plans use statistics of its own load. `
                + 'Best-effort: the step\'s analyzedAtMs (ms after its start) is null when it failed.',
                `A worker process runs at most ${PROCESS_CAP} jobs at once (lanes × ${PER_LANE} below that) in every library `
                + 'with a process-wide limit: sqlane `localMaxConcurrency`, pg-boss `localConcurrency` × `batchSize`, '
                + 'Sidequest `maxConcurrentJobs`, Boring Node Queue `concurrency` (its only limit: none per lane). In a '
                + 'real app a process runs no more jobs at once than its database pool can serve. BullMQ, River and '
                + `Graphile Worker have no process-wide limit: lanes × ${PER_LANE} (meta.libs.*.processCap).`,
            ],
            runs: [],
        };

        writeFileSync(file, `${JSON.stringify(meta, null, 4)}\n`);
    }

    const meta = JSON.parse(readFileSync(file, 'utf8'));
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

    meta.runs.push({
        at: new Date().toISOString(),
        args: process.argv.slice(2),
        ...differ.length && { forced: Object.fromEntries(differ.map(key => [key, current[key]])) },
    });
    writeFileSync(file, `${JSON.stringify(meta, null, 4)}\n`);

    return meta;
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
            || (a.key[1] - b.key[1]) || (a.key[2] - b.key[2]));
    const first = ['lib', 'lanes', 'workers', 'rate', 'run', 'status', 'note', 'slots_per_worker', 'lane_limit', 'lost',
        'undrained', 'duplicated', 'table_bytes', 'dead_rows'];
    const records = files.map(({ lib, base }) => {
        const record = recomputed(JSON.parse(readFileSync(`${base}.json`, 'utf8')), base);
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
 *     harness, from its end-of-step numbers and its windows, when it ran (ok, overloaded, producer-bound or
 *     saturated); a status that changes keeps the old one as `recordedStatus`. A record of an earlier harness gets its
 *     `undrained` from its totals.
 */
function recomputed(record, base) {
    if (!['ok', 'overloaded', 'producer-bound', 'saturated'].includes(record.status)
        || typeof record.enqueued !== 'number') {
        return record;
    }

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

    return status === record.status
        ? { ...record, endBacklog, undrained }
        : { ...record, status, note, endBacklog, undrained, recordedStatus: record.status };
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
