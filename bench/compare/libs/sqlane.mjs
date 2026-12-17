// sqlane, from this checkout: the pg adapter, LISTEN/NOTIFY wakes.
import { createSocket } from 'node:dgram';
import { readFileSync } from 'node:fs';
import { createPool } from 'mysql2/promise';
import { Pool } from 'pg';
import { mysql2Adapter } from '../../../src/adapters/mysql2.js';
import { pgAdapter } from '../../../src/adapters/pg.js';
import {
    createRunner,
    createSqlane,
    defineConcurrencyLimit, defineHandler, defineLane, defineSchedule } from '../../../src/index.js';
import { queryRows, scheduleKeys, UnsupportedError } from './common.mjs';

/**
 * Hints over UDP on localhost: they stand in for the Redis pub/sub that sqlane recommends on MySQL and MariaDB, which
 * have no NOTIFY (as bench/regression/app.mjs). One port per database server, 10000 below its own: the lanes run in
 * parallel.
 * @param {number} port
 * @returns {import('../../../src/types.js').Hint}
 */
function udpHint(port) {
    return {
        publish: async (channel, message) => {
            const socket = createSocket('udp4');

            await new Promise((resolve) => {
                socket.send(`${channel}\n${message}`, port, '127.0.0.1', () => resolve(undefined));
            });
            socket.close();
        },
        subscribe: async (channel, onMessage) => {
            const socket = createSocket('udp4');

            socket.on('message', (buffer) => {
                const [messageChannel, message] = buffer.toString().split('\n');

                if (messageChannel === channel) {
                    onMessage(message);
                }
            });
            await new Promise((resolve) => {
                socket.bind(port, '127.0.0.1', () => resolve(undefined));
            });

            return async () => {
                socket.close();
            };
        },
    };
}

const { version } = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'));

/** @type {import('./common.mjs').Adapter} */
export const adapter = {
    version,
    transactional: true,
    databases: ['postgres', 'mysql', 'mariadb'],
    // The id of a slot's job: `<lane>:schedule:<key>:<ISO>`
    scheduledJobs: async url => ({
        jobs: (await queryRows(url, 'SELECT id FROM sqlane_jobs WHERE id LIKE \'%:schedule:%\''))
            .map(row => /** @type {RegExpExecArray} */ (/^[^:]*:schedule:([^:]*):(.*)$/u.exec(row.id)))
            .map(([, key, slot]) => [key, slot]),
    }),
    async open({
        url, names, handler, concurrency = 4, nameConcurrency, stall = false, pollIntervalMs = 500, dialect = 'mysql',
        role, schedules,
    }) {
        const mysql = url.startsWith('mysql:');
        // MySQL and MariaDB: the pool of mysql2 (from the root package). No idle timeout: a closed connection takes its
        // CPU counters with it (see docs/contributing/benchmarks.md, pitfall 5)
        const pool = mysql
            ? createPool({ uri: url, connectionLimit: 5 })
            : new Pool({ connectionString: url, max: 5, idleTimeoutMillis: 0 });

        // As an application does: an idle connection that the server closes (a restart) emits `error` on the pool
        if (!mysql) {
            /** @type {import('pg').Pool} */ (pool).on('error', () => {});
        }

        /** @type {string[]} */
        const notes = [];
        const sqlane = createSqlane({
            // One adapter type for both: the connections are the caller's (any)
            adapter: /** @type {import('../../../src/types.js').Adapter<any>} */ (mysql
                ? mysql2Adapter(/** @type {import('mysql2/promise').Pool} */ (pool), { dialect })
                : pgAdapter(/** @type {Pool} */ (pool), { dialect: 'postgres', notify: true })),
            ...mysql && { hint: udpHint(Number(new URL(url).port) - 10_000) },
            pollInterval: pollIntervalMs,
            // The shortest public lease: due again at most 15 s after a crash (default: 4 minutes, at most 5)
            ...stall && { leaseDuration: '10s' },
        });

        if (stall) {
            notes.push('`leaseDuration: \'10s\'`, its minimum (default: 4 min)');
        }

        const runner = createRunner({ sqlane, localMaxConcurrency: concurrency });

        await sqlane.schema.migrate();

        /** @type {Map<string, import('../../../src/types.js').LaneDefinition>} */
        const definitions = new Map();
        // The exclusion checks: one job at a time per resource, in the whole cluster, across lanes
        const resource = defineConcurrencyLimit({ name: 'resource', max: 1 });

        for (const [name, spec] of Object.entries(names)) {
            const definition = defineLane({
                name,
                maxAttempts: spec.maxAttempts ?? 1,
                ...spec.backoffMs !== undefined && {
                    backoff: { type: 'fixed', delay: Math.max(spec.backoffMs, 1), jitter: 0 },
                },
                ...spec.exclusive && {
                    globalConcurrencyLimits: (/** @type {{ payload: { resources: string[] } }} */ { payload }) => (
                        payload.resources.map(id => resource.key(id))
                    ),
                },
                ...(spec.timeoutMs || spec.exclusive) && { timeout: spec.timeoutMs ?? '1m' },
            });

            definitions.set(name, definition);
            runner.mount([defineHandler({
                lane: definition,
                // nameConcurrency: a local limit per lane; `localMaxConcurrency` caps the runner
                ...nameConcurrency && {
                    localConcurrencyLimits: [defineConcurrencyLimit({ name: `${name}_slots`, max: nameConcurrency })],
                },
                handler: ({ job, payload, signal }) => (
                    handler(job.lane, payload, signal, job.schedule?.scheduledAt.getTime())
                ),
            })]);
        }

        // Schedules in code, in each worker: no jitter, `catchUp: 'latest'` (the defaults), UTC
        if (schedules && role !== 'setup') {
            const [definition] = definitions.values();

            runner.mount(scheduleKeys(schedules.count).map(key => defineSchedule({
                lane: definition,
                timing: { cron: schedules.cron },
                key,
                payload: { s: key },
            })));
        }

        return {
            notes,
            enqueue: async (name, payload, { delayMs, priority, client } = {}) => {
                if (priority) {
                    throw new UnsupportedError('no priority option');
                }

                const definition = definitions.get(name);

                if (!definition) {
                    throw new Error(`no definition ${name}`);
                }

                await sqlane.enqueue({
                    connection: client ?? pool,
                    lane: definition,
                    payload,
                    ...(delayMs ? { delay: delayMs } : {}),
                });
            },
            // One INSERT of all the jobs
            enqueueMany: async (name, payloads) => {
                await sqlane.enqueueMany({
                    connection: pool,
                    lane: /** @type {import('../../../src/types.js').LaneDefinition} */ (definitions.get(name)),
                    jobs: payloads.map(payload => ({ payload })),
                });
            },
            start: () => runner.start(),
            stop: async () => {
                await sqlane.close({ deadline: 0 });
                await pool.end();
            },
        };
    },
};
