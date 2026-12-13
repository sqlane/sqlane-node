// Izi Queue: one queue, a worker per job name, on PostgreSQL (a pg pool) or MySQL (a mysql2 pool); MariaDB is not
// supported (no SKIP LOCKED, says its README). Its insert takes the caller's pg client or mysql2 connection (`tx`).
//
// Settings: its default `pollInterval` of 1 s in every run, the steady load, idle and the throughput alike: a queue
// fetches up to its free slots once per poll, so it starts at most `concurrency` jobs a second when they queue up. A
// shorter poll would raise its throughput and its idle cost together. On PostgreSQL an insert also NOTIFYs the workers,
// but only from a started IziQueue: the producer starts one without queues, as an app that inserts would.
//
// Schedules: its CronPlugin in each worker, with a crontab entry per schedule. Only the leader (a lease in
// `izi_peers`) evaluates a minute, and each insert is unique on (entry, minute) over every state. Its `interval: 1 s`
// (default 60 s), a public option: the plugin evaluates a minute at its first tick in it, up to 60 s late by default.
import { readFileSync } from 'node:fs';
import {
    createMySQLAdapter, createPostgresAdapter, CronPlugin, defineWorker, IziQueue, LifelinePlugin, WorkerResults,
} from 'izi-queue';
import { createPool } from 'mysql2/promise';
import { Pool } from 'pg';
import { namesOnly, queryRows, scheduleKeys, UnsupportedError } from './common.mjs';

/** Its logs go nowhere: the checks report the outcome */
const SILENT = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const { version } = JSON.parse(readFileSync(new URL('../node_modules/izi-queue/package.json', import.meta.url), 'utf8'));

/** @type {Record<string, number>} Lower runs first */
const PRIORITIES = { high: 0, low: 10 };

/** @type {import('./common.mjs').Adapter} */
export const adapter = {
    version,
    transactional: true,
    databases: ['postgres', 'mysql'],
    // A cron job carries its minute in `meta.cronMinute`
    scheduledJobs: async url => ({
        jobs: (await queryRows(url, 'SELECT args, meta FROM izi_jobs WHERE worker = \'job_0000\''))
            .map(row => [row.args, row.meta].map(value => (typeof value === 'string' ? JSON.parse(value) : value)))
            .filter(([, meta]) => meta.cron)
            .map(([args, meta]) => [args.s, new Date(Date.parse(meta.cronMinute)).toISOString()]),
    }),
    async open({ url, names, handler, concurrency = 4, nameConcurrency, stall = false, role, schedules }) {
        /** @type {string[]} */
        const notes = [];
        /** @type {string[]} */
        const limits = [];

        // nameConcurrency: a queue per worker, with its limit; no cap across the queues, and each polls on its own
        if (nameConcurrency) {
            limits.push(`a queue per worker, limit ${nameConcurrency} each; no cap across the queues: `
                + `${Object.keys(names).length * nameConcurrency} slots`);
        }

        if (Object.values(names).some(spec => spec.exclusive)) {
            throw new UnsupportedError('no exclusion of jobs by resource');
        }

        if (nameConcurrency) {
            namesOnly({ names, stall, schedules });
        }

        const mysql = url.startsWith('mysql:');
        // No idle timeout: a closed connection takes its CPU counters with it
        // (see docs/contributing/benchmarks.md, pitfall 5)
        const mysqlPool = mysql ? createPool({ uri: url, connectionLimit: 5 }) : null;
        const pgPool = mysql ? null : new Pool({ connectionString: url, max: 5, idleTimeoutMillis: 0 });

        pgPool?.on('error', () => {});

        // The crontab in each worker: the leader evaluates it
        const [worker] = Object.keys(names);
        const crontab = schedules && role === 'worker'
            ? scheduleKeys(schedules.count).map(key => ({ expression: schedules.cron, worker, args: { s: key } }))
            : [];
        const plugins = [
            ...stall ? [new LifelinePlugin({ interval: 1000, rescueAfter: 10 })] : [],
            ...crontab.length ? [new CronPlugin({ interval: 1000, crontab })] : [],
        ];
        /** @type {Record<string, number>} A producer runs no jobs: no queue */
        let queues = {};

        if (role !== 'producer') {
            queues = nameConcurrency
                ? Object.fromEntries(Object.keys(names).map(name => [name, nameConcurrency]))
                : { default: concurrency };
        }

        const queue = new IziQueue({
            database: mysqlPool
                ? createMySQLAdapter(mysqlPool, SILENT)
                : createPostgresAdapter(/** @type {Pool} */ (pgPool), SILENT),
            logger: SILENT,
            queues,
            // A dead node is presumed after 4 missed heartbeats, 60 s at least
            ...stall && { heartbeatInterval: 1000 },
            plugins,
        });

        if (stall) {
            notes.push('`heartbeatInterval: 1 s`, Lifeline every 1 s, `rescueAfter: 10 s` (its minimum; a node is dead after 60 s at least)');
        }

        for (const [name, spec] of Object.entries(names)) {
            const { backoffMs } = spec;

            queue.register(defineWorker(name, async (job, context) => {
                // A cron job: its slot is its minute
                const slot = job.meta?.cron ? Date.parse(/** @type {string} */ (job.meta.cronMinute)) : undefined;

                await handler(name, job.args, context?.signal, slot);

                return WorkerResults.ok();
            }, {
                ...nameConcurrency && { queue: name },
                maxAttempts: spec.maxAttempts ?? 1,
                // Seconds
                ...backoffMs !== undefined && { backoff: () => backoffMs / 1000 },
                ...spec.timeoutMs && { timeout: spec.timeoutMs },
            }));
        }

        if (role === undefined || role === 'setup') {
            await queue.migrate();
        }

        let started = false;

        // A producer: started, so its inserts NOTIFY the workers
        if (role === 'producer') {
            await queue.start();
            started = true;
        }

        return {
            notes,
            limits,
            enqueue: async (name, payload, { delayMs, priority, client } = {}) => {
                await queue.insert(name, {
                    ...nameConcurrency && { queue: name },
                    args: payload,
                    maxAttempts: names[name].maxAttempts ?? 1,
                    ...delayMs && { scheduledAt: new Date(Date.now() + delayMs) },
                    ...priority && { priority: PRIORITIES[priority] },
                    ...client && { tx: client },
                });
            },
            // Multi-row inserts in one transaction
            enqueueMany: async (name, payloads) => {
                const maxAttempts = names[name].maxAttempts ?? 1;

                await queue.insertAll(name, payloads.map(args => ({
                    args, maxAttempts, ...nameConcurrency && { queue: name },
                })));
            },
            start: async () => {
                await queue.start();
                started = true;
            },
            stop: async () => {
                // Stops, and closes the adapter's connections: its listening client too, which pool.end() waits for
                if (started) {
                    await queue.shutdown();
                } else {
                    await pgPool?.end();
                    await mysqlPool?.end();
                }
            },
        };
    },
};
