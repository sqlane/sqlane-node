// One stage of a pass: one library, one count of lanes and of worker processes, on a fresh database. It starts a
// container per role (PostgreSQL, Redis for BullMQ on Redis, the setup, the workers, the producers) on a network of
// their own, each with a 1 ms round trip and 1 Gbit/s (netem on its eth0), its CPUs (taskset) and 4 GB, then runs the
// rates in turn, lowest first: a step of 1 minute each, then a drain. After a step that overloads, the higher rates are
// skipped. Each step writes `<lib>/<lanes>-<workers>-<rate>.json` (its status and end-of-step numbers) and `.csv` (its
// 5 s windows) to the pass directory: a step that has them is done, and a rerun skips it. 10 s into the warm-up of each
// step with a rate above 0, an ANALYZE of the whole database gives the planner statistics of that step's own load
// (best-effort; the step's `analyzedAtMs`, ms after its start, is null when it failed or did not run).
//
// A step's status (stepStatus()): overloaded (halted, not drained, or a backlog at its end over END_BACKLOG_S seconds
// of the rate) and failed skip the higher rates; producer-bound (under 95% of the target committed) does not. A step
// that keeps the rate by that rule but lags is saturated, and does not skip the higher rates either: the median p50
// latency of its measured windows (after WARMUP_MS) over SATURATED_P50_MS, their median p99 over SATURATED_P99_MS,
// or a backlog that grows over them (its last measured window's over its first's by more than SATURATED_GROWTH_S
// seconds of the rate). A step that did not
// drain records `undrained`, the jobs no worker ran at its end (DRAIN_MS after the step, or at the halt), and a null
// `lost`: `lost` counts only the committed jobs that no worker ran after a full drain.
//
// A step fails with `postgres out of memory (N connections)` when the kernel killed a process of PostgreSQL's container
// for its 4 GB (its cgroup's memory.events), N the most client connections its counters saw: the backends a library
// opens fill the server's memory. The backends' oom_score_adj is the highest of the container, so that the kernel kills
// one of them, not the postmaster or the counter daemon (whose exit would hide the cause).
//
// The numbers of a window:
//   enqueued, processed: the jobs that the producers committed and that the workers completed in it;
//   backlog: enqueued minus processed since the step's start;
//   lat_p50_ms, lat_p99_ms: from the time a job was due to be sent to the start of its handler, all workers merged;
//   cpu_ms_<role>: the cgroup's CPU time of the role's containers, less the counter daemon's own;
//   instr_<role>: instructions retired, user and kernel, of every process of the role's containers (perf_event_open);
//   net_bytes_<role>: bytes received and sent on the containers' eth0, headers included;
//   mem_bytes_<role>: the cgroup's memory at the end of the window (page cache included);
//   host_other_cpu_ms: the host's CPU time outside the stage's containers: other work that may have disturbed it.
/* oxlint-disable no-await-in-loop -- the steps, the samples and the polls go one after the other */
import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Histogram } from './job.mjs';
import { LIBS } from './libs/index.mjs';

const execFileAsync = promisify(execFile);
// oxlint-disable-next-line node/no-process-env -- the container engine of the host
const ENGINE = process.env.ENGINE ?? 'podman';

export const WINDOW_MS = 5000;
export const STEP_MS = 60_000;
export const WARMUP_MS = 15_000;
export const PER_LANE = 4;
/** The most jobs at once in one worker process, for a library with a process-wide limit (Adapter.processCap): in a real
 * app a process runs no more jobs at once than its database pool can serve */
export const PROCESS_CAP = 200;
export const BACKLOG_CAP = 1_000_000;
export const DRAIN_MS = 60_000;
export const SETUP_MS = 5 * 60_000;
/** Below this rate one producer process; above, four */
const ONE_PRODUCER_UP_TO = 1000;
const PRODUCERS = 4;
const BUSINESS_POOL = 64;
export const PG_CONNECTIONS = 4000;
export const REDIS_CLIENTS = 50_000;
const MEMORY = '4g';
/** The oom_score_adj of a container's processes (the counter daemon keeps the engine's 200), and of PostgreSQL's
 * backends (PG_OOM_ADJUST_VALUE): out of memory, the kernel kills a backend, not the postmaster or the daemon */
const OOM_SCORE_ADJ = 500;
const PG_BACKEND_OOM_SCORE_ADJ = 1000;
const NODE_HEAP_MB = 3584;
/** The logical CPUs of each role on a 6-core, 12-thread host (CPU n and n + 6 share a core) */
const CPUS = {
    db: '0,1,6,7',
    producers: '2,8',
    workers: ['3', '4', '9', '10'],
    counters: '5,11',
};
const ROLES = ['db', 'redis', 'workers', 'producer'];

export const WINDOW_COLUMNS = [
    'lib', 'lanes', 'workers', 'rate', 'run', 't_s',
    'enqueued', 'processed', 'backlog', 'lat_p50_ms', 'lat_p99_ms',
    ...['cpu_ms', 'instr', 'net_bytes', 'mem_bytes'].flatMap(metric => ROLES.map(role => `${metric}_${role}`)),
    'host_other_cpu_ms',
];

/**
 * @typedef {object} StageSpec
 * @property {string} lib
 * @property {number} lanes
 * @property {number} workers
 * @property {number[]} rates
 * @property {string} passDir
 * @property {string} repo The repository on the host, mounted at /work.
 * @property {string} image
 * @property {(line: string) => void} [log]
 */

/**
 * @param {StageSpec} spec
 * @param {number} rate
 * @returns {string} The base path of a step's files.
 */
export function stepPath({ passDir, lib, lanes, workers }, rate) {
    return join(passDir, lib, `${lanes}-${workers}-${rate}`);
}

/**
 * The instruction counter of one container: bench/lib/proc_usage_linux.py, run in it as its root (CAP_PERFMON,
 * CAP_SYS_PTRACE), on the counters' CPUs, over every process of the container but itself.
 */
class Counters {
    /** @type {import('node:child_process').ChildProcessWithoutNullStreams} */
    child;
    kernel = false;
    next = 0;
    /** @type {Map<number, (reply: any) => void>} */
    waiting = new Map();
    exited = '';
    /** The most processes of a PostgreSQL client connection ("backend") that a read saw: the connections at the
     * server's busiest, for a failure note */
    peakBackends = 0;

    /**
     * @param {string} container
     * @returns {Promise<Counters>}
     */
    static async open(container) {
        const counters = new Counters();

        counters.child = spawn(ENGINE, ['exec', '-i', '--user', '0', container, 'taskset', '-c', CPUS.counters,
            'python3', '/work/bench/lib/proc_usage_linux.py']);

        const lines = createInterface({ input: counters.child.stdout });
        /** @type {PromiseWithResolvers<void>} */
        const ready = Promise.withResolvers();

        lines.on('line', (line) => {
            const message = JSON.parse(line);

            if (message.ready) {
                counters.kernel = message.kernel;
                ready.resolve();

                return;
            }

            counters.waiting.get(message.id)?.(message);
            counters.waiting.delete(message.id);
        });
        counters.child.once('exit', (code) => {
            // A read that waits would wait forever: it gets the error instead
            counters.exited = `the counters of ${container} exited: ${code}`;
            ready.reject(new Error(counters.exited));

            for (const reply of counters.waiting.values()) {
                reply({ error: counters.exited });
            }

            counters.waiting.clear();
        });
        await ready.promise;

        return counters;
    }

    /** @returns {Promise<{ instructions: number, selfSeconds: number }>} */
    read() {
        const id = this.next++;

        if (this.exited) {
            return Promise.reject(new Error(this.exited));
        }

        /** @type {PromiseWithResolvers<{ instructions: number, selfSeconds: number }>} */
        const result = Promise.withResolvers();

        this.waiting.set(id, (reply) => {
            if (reply.error) {
                result.reject(new Error(reply.error));

                return;
            }

            this.peakBackends = Math.max(this.peakBackends, reply.result.all.byCommand.backend?.[3] ?? 0);
            result.resolve({ instructions: reply.result.all.instructions, selfSeconds: reply.self });
        });
        this.child.stdin.write(`${JSON.stringify({ id, processes: { all: '*' } })}\n`);

        return result.promise;
    }

    close() {
        this.child.kill();
    }
}

/**
 * @param {StageSpec} spec
 * @returns {Promise<void>}
 */
export async function runStage(spec) {
    const { lib, lanes, workers, rates, passDir, repo, image } = spec;
    const log = spec.log ?? (line => console.log(`[${lib} ${lanes}×${workers}] ${line}`));
    const adapter = await LIBS[lib]();
    const id = `bench-${lib}-${lanes}-${workers}`.replaceAll(/[^\w-]/gu, '');
    const work = join(passDir, '.work', id);
    const shared = join(work, 'shared');
    const pgdata = join(work, 'pgdata');
    let todo = rates.filter(rate => !existsSync(`${stepPath(spec, rate)}.json`));

    if (!todo.length) {
        log('done already');

        return;
    }

    mkdirSync(join(passDir, lib), { recursive: true });

    /**
     * @param {number} rate
     * @param {Record<string, any>} record
     * @param {string[]} [rows]
     */
    const writeStep = (rate, record, rows = []) => {
        writeFileSync(`${stepPath(spec, rate)}.csv`, `${[WINDOW_COLUMNS.join(','), ...rows].join('\n')}\n`);
        writeFileSync(`${stepPath(spec, rate)}.json`, `${JSON.stringify({
            lib, lanes, workers, rate, run: 1, ...record,
        }, null, 4)}\n`);
    };
    /**
     * @param {number} from
     * @param {string} note
     */
    const skipFrom = (from, note) => {
        for (const rate of todo.filter(each => each >= from)) {
            writeStep(rate, { status: 'skipped', note });
        }
    };

    // The connections of the stage at its busiest: over a server's limit, it cannot run. With one producer over it, no
    // step runs; with the four producers of the rates above ONE_PRODUCER_UP_TO over it, those rates fail and the lower
    // ones run
    /**
     * @param {number} producers
     * @returns {string} Why the connections do not fit, or ''.
     */
    const overLimit = (producers) => {
        const need = adapter.connections({ lanes, workers, producers });
        const postgresNeed = need.postgres + (producers * BUSINESS_POOL) + 10;

        return postgresNeed > PG_CONNECTIONS || (need.redis ?? 0) > REDIS_CLIENTS
            ? `connections: needs ${postgresNeed} of PostgreSQL's ${PG_CONNECTIONS}`
            + `${need.redis ? `, ${need.redis} of Redis's ${REDIS_CLIENTS}` : ''}${producers > 1 ? ` with ${producers} producers` : ''}`
            : '';
    };
    const overOne = overLimit(1);

    if (overOne) {
        log(`failed: ${overOne}`);
        writeStep(todo[0], { status: 'failed', note: overOne });
        skipFrom(todo[0] + 1, 'the stage failed');

        return;
    }

    const overFour = todo.some(rate => rate > ONE_PRODUCER_UP_TO) ? overLimit(PRODUCERS) : '';

    if (overFour) {
        log(`failed above ${ONE_PRODUCER_UP_TO}/s: ${overFour}`);

        for (const rate of todo.filter(each => each > ONE_PRODUCER_UP_TO)) {
            writeStep(rate, { status: 'failed', note: overFour });
        }

        todo = todo.filter(rate => rate <= ONE_PRODUCER_UP_TO);

        if (!todo.length) {
            return;
        }
    }

    rmSync(work, { recursive: true, force: true });
    mkdirSync(shared, { recursive: true });
    mkdirSync(pgdata, { recursive: true });
    writeFileSync(join(shared, 'stage.json'), JSON.stringify({
        lib, lanes, workers, perLane: PER_LANE, processCap: PROCESS_CAP, windowMs: WINDOW_MS,
        postgresUrl: 'postgresql://postgres@postgres:5432/postgres',
        ...adapter.backend === 'redis' && { redisUrl: 'redis://redis:6379' },
    }));

    /** @type {Map<string, { role: string, pid: number, cgroup: string, counters: Counters }>} */
    const containers = new Map();
    const network = id;

    /**
     * @param {string} name
     * @param {string} role
     * @param {object} options
     * @param {string} options.cpus
     * @param {string} options.command Runs as the image's bench user (uid 1000), after netem.
     * @param {string[]} [options.extra] More options of `run`.
     */
    const start = async (name, role, { cpus, command, extra = [] }) => {
        const container = `${id}-${name}`;

        // nofile: rootless, no higher than the host user's hard limit (524288 on the bench host)
        await engine('run', '-d', '--name', container, '--network', network, '--network-alias', name,
            '--memory', MEMORY, '--memory-swap', MEMORY, '--pids-limit', '-1', '--ulimit', 'nofile=524288:524288',
            '--cap-add', 'NET_ADMIN', '--cap-add', 'PERFMON', '--cap-add', 'SYS_PTRACE',
            '--user', '0', '--userns', 'keep-id:uid=1000,gid=1000',
            '-v', `${repo}:/work:ro`, '-v', `${shared}:/shared`, ...extra,
            image, 'bash', '-c', [
                'set -e',
                'tc qdisc add dev eth0 root netem delay 0.5ms rate 1gbit limit 100000',
                // Out of its 4 GB, a container's processes go before its counter daemon: the daemon (podman exec, 200
                // as conmon) cannot lower its score without CAP_SYS_RESOURCE on the host, these can raise theirs
                `echo ${OOM_SCORE_ADJ} > /proc/self/oom_score_adj`,
                `exec setpriv --reuid=1000 --regid=1000 --init-groups taskset -c ${cpus} bash -c ${quote(command)}`,
            ].join('\n'));

        if (role === 'setup') {
            return;
        }

        const pid = Number((await engine('inspect', '-f', '{{.State.Pid}}', container)).trim());

        // A container that exited at once has no pid: its log says why
        if (!pid) {
            const logs = await execFileAsync(ENGINE, ['logs', '--tail', '20', container])
                .then(({ stdout, stderr }) => stdout + stderr, () => '');

            throw new Error(`${container} exited at start: ${logs.trim()}`);
        }
        const cgroup = `/sys/fs/cgroup${readFileSync(`/proc/${pid}/cgroup`, 'utf8').trim().split(':').pop()}`;

        containers.set(container, { role, pid, cgroup, counters: await Counters.open(container) });
    };

    const stopAll = async () => {
        writeFileSync(join(shared, 'stop'), '');
        await sleep(3000);

        for (const { counters } of containers.values()) {
            counters.close();
        }

        await engine('rm', '-f', '-t', '2', ...containers.keys(), `${id}-setup`).catch(() => {});
        await engine('network', 'rm', '-f', network).catch(() => {});
        rmSync(pgdata, { recursive: true, force: true });
    };

    log(`start: ${todo.length} steps`);

    try {
        await engine('network', 'rm', '-f', network).catch(() => {});
        await engine('rm', '-f', ...['postgres', 'redis', 'setup', 'worker-1', 'worker-2', 'worker-3', 'worker-4',
            'producer-1', 'producer-2', 'producer-3', 'producer-4'].map(name => `${id}-${name}`)).catch(() => {});
        await engine('network', 'create', network);

        // PostgreSQL 18: one configuration for every library
        await start('postgres', 'db', { cpus: CPUS.db, command: [
            'if [ ! -s /pgdata/PG_VERSION ]; then initdb -D /pgdata -U postgres --auth=trust >/dev/null;',
            'echo "host all all 0.0.0.0/0 trust" >> /pgdata/pg_hba.conf; fi;',
            // The packaging's socket directory belongs to its postgres user, not to bench: the socket goes to /tmp
            'exec postgres -D /pgdata -c "listen_addresses=*" -c unix_socket_directories=/tmp',
            `-c max_connections=${PG_CONNECTIONS}`,
            '-c shared_buffers=1GB -c shared_preload_libraries=pg_stat_statements -c pg_stat_statements.track=top',
        ].join(' '), extra: [
            '-v', `${pgdata}:/pgdata`, '--shm-size', '1g', '-e', 'PATH=/usr/lib/postgresql/18/bin:/usr/sbin:/usr/bin:/sbin:/bin',
            '-e', 'PG_OOM_ADJUST_FILE=/proc/self/oom_score_adj', '-e', `PG_OOM_ADJUST_VALUE=${PG_BACKEND_OOM_SCORE_ADJ}`,
        ] });
        await waitFor(() => psql(`${id}-postgres`, 'SELECT 1').then(() => true, () => false), 60_000, 'PostgreSQL');
        await psql(`${id}-postgres`, 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements');

        if (adapter.backend === 'redis') {
            await start('redis', 'redis', { cpus: CPUS.db, command: `exec redis-server --bind 0.0.0.0 --protected-mode no --appendonly yes --appendfsync everysec --maxclients ${REDIS_CLIENTS} --save '' --dir /tmp` });
        }

        const node = `exec node --max-old-space-size=${NODE_HEAP_MB} /work/bench/compare/v2/proc.mjs`;
        const setupStarted = Date.now();

        await start('setup', 'setup', { cpus: CPUS.workers.join(','), command: `${node} --role setup --name setup` });

        const ready = async (/** @type {string[]} */ names, /** @type {number} */ timeoutMs) => {
            await waitFor(async () => {
                // The connections as the processes open them, for the note of a server out of memory
                await containers.get(`${id}-postgres`)?.counters.read().catch(() => {});

                const failed = readdirSync(join(shared, 'error'), { withFileTypes: true }).map(each => each.name);

                if (failed.length) {
                    throw new Error(`${failed[0]}: ${readFileSync(join(shared, 'error', failed[0]), 'utf8').split('\n')[0]}`);
                }

                return names.every(name => existsSync(join(shared, 'ready', name)));
            }, timeoutMs, 'setup timeout');
        };

        mkdirSync(join(shared, 'error'), { recursive: true });

        let setupMs = 0;

        try {
            await ready(['setup'], SETUP_MS);

            for (let index = 0; index < workers; index++) {
                await start(`worker-${index + 1}`, 'workers', {
                    cpus: workers === 1 ? CPUS.workers.join(',') : CPUS.workers[index],
                    command: `${node} --role worker --name worker-${index + 1}`,
                });
            }

            await start('producer-1', 'producer', {
                cpus: CPUS.producers,
                command: `${node} --role producer --name producer-1 --index 0`,
            });
            await ready([...Array.from({ length: workers }, (_, index) => `worker-${index + 1}`), 'producer-1'],
                Math.max(10_000, SETUP_MS - (Date.now() - setupStarted)));
            setupMs = Date.now() - setupStarted;
        } catch (error) {
            const note = oomNote(containers) || String(/** @type {Error} */ (error).message);

            log(`failed: ${note}`);
            writeStep(todo[0], { status: 'failed', note: note.startsWith('setup timeout') ? 'setup timeout: over 5 minutes' : connectionsNote(note) });
            skipFrom(todo[0] + 1, 'the stage failed');

            return;
        }

        log(`ready in ${Math.round(setupMs / 1000)} s`);

        let producers = 1;

        for (const [seq, rate] of todo.entries()) {
            if (rate > ONE_PRODUCER_UP_TO && producers < PRODUCERS) {
                for (let index = producers; index < PRODUCERS; index++) {
                    await start(`producer-${index + 1}`, 'producer', {
                        cpus: CPUS.producers,
                        command: `${node} --role producer --name producer-${index + 1} --index ${index}`,
                    });
                }

                await ready(Array.from({ length: PRODUCERS }, (_, index) => `producer-${index + 1}`), 120_000);
                producers = PRODUCERS;
            }

            // An error of the harness (a counter daemon that died) fails the step, as a worker's would
            const result = await runStep({
                seq, rate, producers, shared, containers, setupMs,
                key: [lib, lanes, workers, rate, 1],
                db: `${id}-postgres`, log,
            }).catch(error => ({
                record: { status: 'failed', note: oomNote(containers) || String(error.message) }, rows: [],
            }));

            result.record.note &&= connectionsNote(result.record.note);

            writeStep(rate, result.record, result.rows);
            log(`${rate}/s: ${result.record.status}${result.record.note ? ` (${result.record.note})` : ''}`);

            if (!['ok', 'producer-bound', 'saturated'].includes(result.record.status)) {
                skipFrom(rate + 1, result.record.status === 'failed' ? 'the stage failed' : 'a lower rate overloaded');
                break;
            }
        }
    } finally {
        await stopAll();
    }
}

/** A step whose backlog at its end exceeds this many seconds of its target rate is overloaded, drained or not */
export const END_BACKLOG_S = 5;
/** A step that keeps its rate but whose median p50 latency of the measured windows exceeds this is saturated */
export const SATURATED_P50_MS = 1000;
/** A step that keeps its rate but whose median p99 latency of the measured windows exceeds this is saturated */
export const SATURATED_P99_MS = 2000;
/** A step that keeps its rate but whose backlog grows over the measured windows by more than this many seconds of its
 * target rate (the last window's over the first's) is saturated */
export const SATURATED_GROWTH_S = 1;

/**
 * The status of a step, from its end-of-step numbers: the one rule, which merge also applies to recompute the statuses.
 *   ok: at rate 0, an idle step (only a failure, which is not a status of this rule, makes it otherwise);
 *   overloaded: halted (a backlog over BACKLOG_CAP), not drained within DRAIN_MS, or a backlog at the step's end
 *       (t = 60 s) over END_BACKLOG_S seconds of the target rate;
 *   producer-bound: the producers committed under 95% of the target;
 *   saturated: the rate kept, but the median p50 latency of the measured windows (t > WARMUP_MS) over
 *       SATURATED_P50_MS, their median p99 over SATURATED_P99_MS, or their backlog grown from the first to the
 *       last by over SATURATED_GROWTH_S seconds of the target rate;
 *   ok: otherwise.
 * @param {{ rate: number, target: number, enqueued: number, processed: number, drained: boolean,
 *     producersDone: boolean, halted: string, endBacklog: number,
 *     windows: { tS: number, backlog: number, latP50Ms: number | null, latP99Ms: number | null }[] }} step
 * @returns {{ status: 'ok' | 'overloaded' | 'producer-bound' | 'saturated', note: string }}
 */
export function stepStatus({ rate, target, enqueued, processed, drained, producersDone, halted, endBacklog, windows }) {
    // An idle step: no job, nothing to overload or to fall short of
    if (rate === 0) {
        return { status: 'ok', note: 'idle: no job sent' };
    }

    if (halted) {
        return { status: 'overloaded', note: halted };
    }

    if (!drained) {
        return {
            status: 'overloaded',
            note: producersDone
                ? `${(enqueued - processed).toLocaleString('en-US')} jobs left ${DRAIN_MS / 1000} s after the step`
                : `the producers' transactions still open ${DRAIN_MS / 1000} s after the step`,
        };
    }

    if (endBacklog > rate * END_BACKLOG_S) {
        return {
            status: 'overloaded',
            note: `backlog ${endBacklog.toLocaleString('en-US')} at the step's end: over ${END_BACKLOG_S} s of the rate`,
        };
    }

    if (enqueued < target * 0.95) {
        return { status: 'producer-bound', note: `enqueued ${Math.round(100 * enqueued / target)}% of the target` };
    }

    const measured = windows.filter(window => window.tS > WARMUP_MS / 1000);
    const p50 = medianOf(measured.map(window => window.latP50Ms));
    const p99 = medianOf(measured.map(window => window.latP99Ms));

    if (p50 !== null && p50 > SATURATED_P50_MS) {
        return {
            status: 'saturated',
            note: `median p50 ${Math.round(p50).toLocaleString('en-US')} ms after the warm-up: over ${SATURATED_P50_MS} ms`,
        };
    }

    if (p99 !== null && p99 > SATURATED_P99_MS) {
        return {
            status: 'saturated',
            note: `median p99 ${Math.round(p99).toLocaleString('en-US')} ms after the warm-up: over ${SATURATED_P99_MS} ms`,
        };
    }

    if (measured.length > 1 && measured.at(-1).backlog > measured[0].backlog + (rate * SATURATED_GROWTH_S)) {
        return {
            status: 'saturated',
            note: `backlog ${measured[0].backlog.toLocaleString('en-US')} → ${measured.at(-1).backlog.toLocaleString('en-US')} `
                + `after the warm-up: grew over ${SATURATED_GROWTH_S} s of the rate`,
        };
    }

    return { status: 'ok', note: '' };
}

/**
 * @param {(number | null)[]} values Values, some missing.
 * @returns {number | null} The median of the finite ones, or null when there is none.
 */
function medianOf(values) {
    const sorted = values.filter(value => typeof value === 'number' && Number.isFinite(value)).toSorted((a, b) => a - b);

    if (sorted.length === 0) {
        return null;
    }

    const middle = sorted.length / 2;

    return sorted.length % 2 === 1 ? sorted[(sorted.length - 1) / 2] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/**
 * @param {string[]} columns A step's window columns (WINDOW_COLUMNS).
 * @param {(string | number)[][]} rows Its windows, as rows of those columns.
 * @returns {{ tS: number, backlog: number, latP50Ms: number | null, latP99Ms: number | null }[]} What stepStatus()
 *     takes of them.
 */
export function statusWindows(columns, rows) {
    const at = (/** @type {string} */ name) => columns.indexOf(name);

    return rows.map(row => ({
        tS: Number(row[at('t_s')]),
        backlog: Number(row[at('backlog')]),
        latP50Ms: row[at('lat_p50_ms')] === '' ? null : Number(row[at('lat_p50_ms')]),
        latP99Ms: row[at('lat_p99_ms')] === '' ? null : Number(row[at('lat_p99_ms')]),
    }));
}

/**
 * @param {{ seq: number, rate: number, producers: number, shared: string, key: (string | number)[],
 *     setupMs: number, db: string, log: (line: string) => void,
 *     containers: Map<string, { role: string, pid: number, cgroup: string, counters: Counters }> }} options
 * @returns {Promise<{ record: Record<string, any>, rows: string[] }>}
 */
async function runStep({ seq, rate, producers, shared, containers, key, setupMs, db, log }) {
    const goAt = Date.now() + 3000;
    const control = { seq, rate, goAt, durationMs: STEP_MS, producers, halt: false };
    const writeControl = () => writeFileSync(join(shared, 'control.json'), JSON.stringify(control));
    const windowsCount = STEP_MS / WINDOW_MS;
    /** @type {Sample[]} */
    const samples = [];
    let halted = '';
    /** @type {Promise<number | null>} */
    let analyzing = Promise.resolve(null);

    writeControl();
    await sleep(goAt - Date.now());
    samples.push(await sample(containers));

    for (let w = 0; w < windowsCount; w++) {
        if (rate > 0 && w === 2) {
            // Statistics of this step's own load, before its measured windows: else the plans would follow what
            // autovacuum last saw (the empty tables of the 0 jobs/s step, or a lower rate)
            // Not awaited: a slow ANALYZE must not delay the samples that close the windows
            analyzing = analyze(db, Date.now() - goAt);
        }

        await sleep(Math.max(0, goAt + ((w + 1) * WINDOW_MS) - Date.now()));
        samples.push(await sample(containers));

        // Out of memory first: the processes' errors and exits that follow are its effects
        const oom = oomNote(containers);

        if (oom) {
            control.halt = true;
            writeControl();

            return { record: { status: 'failed', note: oom }, rows: [] };
        }

        const failed = readdirSync(join(shared, 'error'));

        if (failed.length) {
            control.halt = true;
            writeControl();

            return {
                record: { status: 'failed', note: `${failed[0]}: ${readFileSync(join(shared, 'error', failed[0]), 'utf8').split('\n')[0]}` },
                rows: [],
            };
        }

        const dead = [...containers.keys()].filter(name => !existsSync(`/proc/${containers.get(name)?.pid}`));

        if (dead.length) {
            control.halt = true;
            writeControl();

            return { record: { status: 'failed', note: `${dead[0]} exited` }, rows: [] };
        }

        const totals = readTotals(shared, seq);

        if (totals.enqueued - totals.processed > BACKLOG_CAP) {
            halted = `backlog over ${BACKLOG_CAP.toLocaleString('en-US')} at ${(w + 1) * WINDOW_MS / 1000} s`;
            control.halt = true;
            writeControl();
            break;
        }
    }

    // An ANALYZE still running is done before the drain and the end-of-step queries
    const analyzedAtMs = await analyzing;

    // The drain: until the producers have no transaction in flight and the workers ran every committed job, or
    // DRAIN_MS. The processes' running totals lag by at most their 250 ms tick
    const drainStarted = Date.now();
    const drained = (/** @type {ReturnType<typeof readTotals>} */ each) => each.producersDone >= producers
        && each.processed >= each.enqueued;
    let totals = readTotals(shared, seq);

    if (!halted) {
        while (!drained(totals) && Date.now() - drainStarted < DRAIN_MS) {
            await sleep(100);
            totals = readTotals(shared, seq);
        }
    }

    const drainMs = Date.now() - drainStarted;

    // The step's last windows close 500 ms after their end (proc.mjs), then the end-of-step numbers
    await sleep(Math.max(0, goAt + STEP_MS + 1000 - Date.now()));
    totals = readTotals(shared, seq);

    const lines = readLines(shared, seq);
    const rows = [];
    let enqueuedSum = 0;
    let processedSum = 0;

    for (let w = 0; w < samples.length - 1; w++) {
        const of = (/** @type {string} */ prefix) => lines.filter(line => line.name.startsWith(prefix) && line.w === w);
        const enqueued = total(of('producer').map(line => line.count));
        const processed = total(of('worker').map(line => line.count));
        const hists = of('worker').map(line => line.hist);
        const [before, after] = [samples[w], samples[w + 1]];

        enqueuedSum += enqueued;
        processedSum += processed;
        rows.push([
            ...key, (w + 1) * WINDOW_MS / 1000,
            enqueued, processed, Math.max(0, enqueuedSum - processedSum),
            round(Histogram.percentile(hists, 0.5)), round(Histogram.percentile(hists, 0.99)),
            ...ROLES.map(role => round((after.roles[role].cpuUs - before.roles[role].cpuUs) / 1000)),
            ...ROLES.map(role => after.roles[role].instructions - before.roles[role].instructions),
            ...ROLES.map(role => after.roles[role].netBytes - before.roles[role].netBytes),
            ...ROLES.map(role => after.roles[role].memBytes),
            round(Math.max(0, (after.hostCpuMs - before.hostCpuMs) - (rolesCpuUs(before, after) / 1000))),
        ]);
    }

    // A kill during the drain fails the step too
    const oom = oomNote(containers);

    if (oom) {
        return { record: { status: 'failed', note: oom }, rows: [] };
    }

    const ids = countIds(shared, seq);
    const dbStats = await psql(db, [
        'SELECT coalesce(sum(pg_total_relation_size(relid)), 0) || \',\' || coalesce(sum(n_dead_tup), 0)',
        '|| \',\' || (SELECT count(*) FROM pg_stat_activity WHERE backend_type = \'client backend\')',
        'FROM pg_stat_user_tables',
    ].join(' ')).catch(() => ',,');
    const [tableBytes, deadRows, connections] = dbStats.trim().split(',').map(Number);
    const target = Math.floor(rate * STEP_MS / 1000);
    const isDrained = drained(totals);
    const producersDone = totals.producersDone >= producers;
    // The backlog at the step's end (t = 60 s): of its last window, from the windows' counts
    const endBacklog = Math.max(0, enqueuedSum - processedSum);
    const { status, note } = stepStatus({
        rate, target, enqueued: totals.enqueued, processed: totals.processed, drained: isDrained, producersDone,
        halted, endBacklog, windows: statusWindows(WINDOW_COLUMNS, rows),
    });

    log(`${rate}/s: enqueued ${totals.enqueued}, processed ${totals.processed}, lost ${ids.lost}, duplicated ${ids.duplicated}`);

    return {
        record: {
            status, note,
            target, enqueued: totals.enqueued, processed: totals.processed, errors: totals.errors,
            // A step that did not drain left jobs that no worker ran yet: they are not lost
            drainMs, lost: isDrained ? ids.lost : null, duplicated: ids.duplicated,
            // The jobs that no worker ran at the end of a step that did not drain: DRAIN_MS after it, or at the halt
            undrained: isDrained ? null : Math.max(0, totals.enqueued - totals.processed),
            // What stepStatus() takes, for merge to recompute the status
            drained: isDrained, producersDone, halted, endBacklog,
            tableBytes, deadRows, connections, setupMs, analyzedAtMs,
            kernelCounted: [...containers.values()].every(({ counters }) => counters.kernel),
        },
        rows,
    };
}

/**
 * @param {string} db
 * @param {number} atMs When the ANALYZE starts, in ms after the step's start.
 * @returns {Promise<number | null>} `atMs`, or null when the ANALYZE failed.
 */
async function analyze(db, atMs) {
    try {
        await psql(db, 'ANALYZE');

        return atMs;
    } catch {
        return null;
    }
}

/**
 * @param {number[]} values
 * @returns {number} Their sum, in their order.
 */
function total(values) {
    let sum = 0;

    for (const value of values) {
        sum += value;
    }

    return sum;
}

/**
 * @param {Sample} before
 * @param {Sample} after
 * @returns {number} The CPU time of the roles' containers between the samples, in µs.
 */
function rolesCpuUs(before, after) {
    let sum = 0;

    for (const role of ROLES) {
        sum = sum + after.roles[role].cpuUs - before.roles[role].cpuUs;
    }

    return sum;
}

/**
 * @typedef {object} Sample
 * @property {Record<string, { cpuUs: number, instructions: number, netBytes: number, memBytes: number }>} roles
 * @property {number} hostCpuMs
 */

/**
 * @param {Map<string, { role: string, pid: number, cgroup: string, counters: Counters }>} containers
 * @returns {Promise<Sample>}
 */
async function sample(containers) {
    /** @type {Sample['roles']} */
    const roles = Object.fromEntries(ROLES
        .map(role => [role, { cpuUs: 0, instructions: 0, netBytes: 0, memBytes: 0 }]));
    const readings = await Promise.all([...containers.values()].map(async ({ role, pid, cgroup, counters }) => {
        const perf = await counters.read();

        return {
            role,
            cpuUs: Number(/usage_usec (\d+)/u.exec(readFileSync(join(cgroup, 'cpu.stat'), 'utf8'))?.[1] ?? 0)
                - (perf.selfSeconds * 1e6),
            instructions: perf.instructions,
            netBytes: netBytes(pid),
            memBytes: Number(readFileSync(join(cgroup, 'memory.current'), 'utf8')),
        };
    }));

    for (const reading of readings) {
        const into = roles[reading.role];

        into.cpuUs += reading.cpuUs;
        into.instructions += reading.instructions;
        into.netBytes += reading.netBytes;
        into.memBytes += reading.memBytes;
    }

    const [, ...fields] = readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/u).map(Number);
    // user, nice, system, irq, softirq, steal: busy jiffies of 10 ms
    const busy = fields[0] + fields[1] + fields[2] + fields[5] + fields[6] + fields[7];

    return { roles, hostCpuMs: busy * 10 };
}

/**
 * @param {number} pid
 * @returns {number} Bytes received and sent on the eth0 of the process's network namespace.
 */
function netBytes(pid) {
    const line = readFileSync(`/proc/${pid}/net/dev`, 'utf8').split('\n').find(each => each.trim().startsWith('eth0:'));
    const fields = (line ?? '').split(':')[1]?.trim().split(/\s+/u).map(Number) ?? [];

    return (fields[0] ?? 0) + (fields[8] ?? 0);
}

/**
 * @param {string} shared
 * @param {number} seq
 * @returns {{ name: string, w: number, count: number, started: number, errors: number,
 *     hist: Record<string, number> }[]}
 */
function readLines(shared, seq) {
    const dir = join(shared, 'out');

    const lines = [];

    for (const file of readdirSync(dir)) {
        const name = file.replace('.ndjson', '');

        for (const text of readFileSync(join(dir, file), 'utf8').split('\n').filter(Boolean)) {
            const line = { name, ...JSON.parse(text) };

            if (line.seq === seq) {
                lines.push(line);
            }
        }
    }

    return lines;
}

/**
 * @param {string} shared
 * @param {number} seq
 * @returns {{ enqueued: number, processed: number, errors: number, producersDone: number }} Since the step's start,
 *     drain included: the processes' running totals (proc.mjs), at most 250 ms old.
 */
function readTotals(shared, seq) {
    const dir = join(shared, 'totals');
    const totals = { enqueued: 0, processed: 0, errors: 0, producersDone: 0 };

    for (const file of existsSync(dir) ? readdirSync(dir) : []) {
        if (!file.endsWith(`-${seq}.json`)) {
            continue;
        }

        const { count, errors, done } = JSON.parse(readFileSync(join(dir, file), 'utf8'));

        if (file.startsWith('producer')) {
            totals.enqueued += count;
            totals.errors += errors;
            totals.producersDone += done ? 1 : 0;
        } else if (file.startsWith('worker')) {
            totals.processed += count;
        }
    }

    return totals;
}

/**
 * @param {string} shared
 * @param {number} seq
 * @returns {{ lost: number, duplicated: number }} Committed jobs that no worker ran, and runs beyond one per job.
 */
function countIds(shared, seq) {
    const dir = join(shared, 'ids');
    const read = (/** @type {string} */ prefix) => {
        const parts = readdirSync(dir).filter(file => file.startsWith(prefix) && file.endsWith(`-${seq}.bin`))
            .map(file => readFileSync(join(dir, file)));
        let length = 0;

        for (const part of parts) {
            length += part.length / 8;
        }

        const all = new Float64Array(length);
        let offset = 0;

        for (const part of parts) {
            all.set(new Float64Array(part.buffer, part.byteOffset, part.length / 8), offset);
            offset += part.length / 8;
        }

        return all.toSorted();
    };
    const committed = read('producer');
    const ran = read('worker');
    let duplicated = 0;
    let lost = 0;
    let j = 0;

    for (let i = 0; i < committed.length; i++) {
        let runs = 0;

        while (j < ran.length && ran[j] < committed[i]) {
            j++;
        }

        while (j < ran.length && ran[j] === committed[i]) {
            runs++;
            j++;
        }

        if (runs === 0) {
            lost++;
        } else {
            duplicated += runs - 1;
        }
    }

    return { lost, duplicated };
}

/**
 * @param {string[]} args
 * @returns {Promise<string>}
 */
async function engine(...args) {
    return (await execFileAsync(ENGINE, args, { maxBuffer: 16 * 2 ** 20 })).stdout;
}

/**
 * @param {string} container
 * @param {string} sql
 * @returns {Promise<string>}
 */
function psql(container, sql) {
    return engine('exec', '--user', '1000', container, 'psql', '-h', '127.0.0.1', '-U', 'postgres', '-tAc', sql);
}

/**
 * @param {() => boolean | Promise<boolean>} done
 * @param {number} timeoutMs
 * @param {string} what
 * @returns {Promise<void>}
 */
async function waitFor(done, timeoutMs, what) {
    const until = Date.now() + timeoutMs;

    while (!await done()) {
        if (Date.now() > until) {
            throw new Error(`${what}: not after ${Math.round(timeoutMs / 1000)} s`);
        }

        await sleep(500);
    }
}

/**
 * @param {Map<string, { role: string, cgroup: string, counters: Counters }>} containers
 * @returns {string} Why the stage failed when the kernel killed a process of one of its containers for its memory
 *     limit (its cgroup's memory.events, oom_kill), else ''. The connections of PostgreSQL are the most its counters
 *     saw: a library's connection count is what fills a server's memory, each backend with its own memory and page
 *     tables.
 */
function oomNote(containers) {
    for (const [name, { role, cgroup, counters }] of containers) {
        let kills = 0;

        try {
            kills = Number(/^oom_kill (\d+)$/mu.exec(readFileSync(join(cgroup, 'memory.events'), 'utf8'))?.[1] ?? 0);
        } catch {
            // The container is gone, its cgroup with it
        }

        if (kills > 0) {
            return role === 'db'
                ? `postgres out of memory (${counters.peakBackends} connections)`
                : `${name} out of memory`;
        }
    }

    return '';
}

/**
 * @param {string} note
 * @returns {string} The note, marked as a failure of connections when PostgreSQL refused one for its limit.
 */
function connectionsNote(note) {
    return /too many clients|remaining connection slots/iu.test(note) && !note.startsWith('connections')
        ? `connections: PostgreSQL refused one (${note})`
        : note;
}

/**
 * @param {string} text
 * @returns {string} The text as one word of bash.
 */
function quote(text) {
    return `'${text.replaceAll('\'', '\'\\\'\'')}'`;
}

/**
 * @param {number} value
 * @returns {number | ''} The value to 2 decimals, or '' when not finite.
 */
function round(value) {
    return Number.isFinite(value) ? Math.round(value * 100) / 100 : '';
}

export const REPO = resolve(import.meta.dirname, '../../..');
