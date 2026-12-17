// pg-boss: a queue per job name, with the queue's retry and expiry options.
/* oxlint-disable no-await-in-loop -- queues and workers are created one after the other */
import { readFileSync } from 'node:fs';
import { PgBoss } from 'pg-boss';
import { namesOnly, queryRows, scheduleKeys } from './common.mjs';

const { version } = JSON.parse(readFileSync(new URL('../node_modules/pg-boss/package.json', import.meta.url), 'utf8'));
/** All the job names of an exclusion check share it: pg-boss groups jobs within a queue */
const SHARED_QUEUE = 'shared';
/**
 * With `nameConcurrency` (the idle workload), all the names share it, a group per name: `localGroupConcurrency` limits
 * each name and `localConcurrency` the process, its two options for this. A queue per name has no cap across its
 * workers, and each of its `localConcurrency` units polls on its own
 */
const NAMES_QUEUE = 'names';

/**
 * @param {string} slot pg-boss's slot: UTC wall time, `YYYY-MM-DD HH:MM:SS`
 * @returns {string}
 */
const isoOf = slot => new Date(`${slot.replace(' ', 'T')}Z`).toISOString();

/** @type {import('./common.mjs').Adapter} */
export const adapter = {
    version,
    transactional: true,
    databases: ['postgres'],
    // Its jobs do not carry the slot. The cron pass files each occurrence as a job of its send-it queue, with the slot
    // in the data; that job's handler sends the job. Completed jobs stay for days
    scheduledJobs: async (url) => {
        const jobs = await queryRows(url, `
            SELECT data->>'s' AS key FROM pgboss.job WHERE name <> '__pgboss__send-it' AND data->>'s' IS NOT NULL
        `);
        const sendIts = await queryRows(url, `
            SELECT data->>'key' AS key, data->>'slot' AS slot, state,
                (extract(EPOCH FROM completed_on) * 1000)::float8 AS completed FROM pgboss.job
            WHERE name = '__pgboss__send-it' ORDER BY data->>'slot'
        `);
        /** @type {Record<string, string[]>} */
        const filed = {};
        /** @type {Record<string, string[]>} */
        const forwarded = {};

        /** @type {number[]} */
        const forwardedAt = [];

        for (const { key, slot, state, completed } of sendIts) {
            if (completed !== null) {
                forwardedAt.push(completed);
            }

            (filed[key] ??= []).push(isoOf(slot));

            // Active: its handler may have sent the job already
            if (state === 'completed' || state === 'active') {
                (forwarded[key] ??= []).push(isoOf(slot));
            }
        }

        return { jobs: jobs.map(row => [row.key, null]), filed, forwarded, forwardedAt };
    },
    async open({
        url, names, handler, concurrency = 4, nameConcurrency, stall = false, pollIntervalMs = 500, role, schedules,
        backlogged = false,
    }) {
        /** @type {string[]} */
        const notes = [];
        /** @type {string[]} */
        const limits = [];
        // pg-boss passes its options to pg.Pool: no idle timeout, as the other adapters (CPU counters of closed
        // connections are lost)
        const poolOptions = { idleTimeoutMillis: 0 };
        if (nameConcurrency) {
            namesOnly({ names, stall, schedules });
        }

        /** The groups' units fetch again while jobs are ready: the lanes and the sweep, in the workers */
        const burst = Boolean(nameConcurrency) && backlogged && role !== 'producer' && role !== 'setup';
        const boss = new PgBoss({
            connectionString: url,
            max: 5,
            ...poolOptions,
            // Its wakes, as the other libraries': off by default
            useListenNotify: true,
            // A producer, and the setup: no maintenance, no cron
            ...(role === 'producer' || role === 'setup') && { supervise: false, schedule: false },
            ...stall && { monitorIntervalSeconds: 1, superviseIntervalSeconds: 1, maintenanceIntervalSeconds: 1 },
            // A backlog (the lanes, the sweep): the queue's ready count, which `burstWhenReadyExceeds` reads, every
            // 2 s, not every 60 s: it runs at once, not a job per unit per poll. Its stats scan the queue's table each
            // time; the counters count it. The idle and noisy runs keep the defaults
            ...burst && {
                monitorIntervalSeconds: 2, superviseIntervalSeconds: 2, queueCacheIntervalSeconds: 2,
            },
            // Schedules: the worker that forwards the cron pass's occurrences as jobs, 50 per poll, polls every 1 s,
            // the shortest that its scheduling documentation allows (default 5 s: at most 600 a minute per instance)
            cronWorkerIntervalSeconds: 1,
        });

        boss.on('error', () => {});
        await boss.start();

        const exclusive = Object.values(names).some(spec => spec.exclusive);
        /**
         * @param {string} name
         * @returns {string}
         */
        const queueOf = (name) => {
            if (exclusive) {
                return SHARED_QUEUE;
            }

            return nameConcurrency ? NAMES_QUEUE : name;
        };

        const createQueues = role === undefined || role === 'setup';

        if (exclusive) {
            limits.push('both job names in one queue, the handler dispatches by name; `groupConcurrency: 1`');
            await boss.createQueue(SHARED_QUEUE, { notify: true });
        }

        if (nameConcurrency) {
            limits.push(`one queue, a group per job name: \`localGroupConcurrency: ${nameConcurrency}\`, `
                + `\`localConcurrency: ${concurrency}\``
                + `${backlogged ? ', `burstWhenReadyExceeds: 1` with the queue\'s stats every 2 s' : ''}`);

            if (createQueues) {
                await boss.createQueue(NAMES_QUEUE, { notify: true });
            }
        }

        for (const [name, spec] of Object.entries(names)) {
            if (exclusive || nameConcurrency || !createQueues) {
                continue;
            }

            const expireInSeconds = spec.timeoutMs ? Math.max(1, Math.round(spec.timeoutMs / 1000)) : undefined;

            await boss.createQueue(name, {
                // Its wakes: NOTIFY of the inserts to the workers of the queue
                notify: true,
                retryLimit: (spec.maxAttempts ?? 1) - 1,
                ...spec.backoffMs !== undefined && { retryDelay: spec.backoffMs / 1000 },
                ...expireInSeconds && { expireInSeconds },
            });

            if (stall) {
                notes.push(`expireInSeconds: ${expireInSeconds}, monitor and maintenance every 1 s`);
            }
        }

        // Schedules live in its tables: the setup stores them, as it creates the queues
        if (schedules && createQueues) {
            const [name] = Object.keys(names);

            for (const key of scheduleKeys(schedules.count)) {
                await boss.schedule(name, schedules.cron, { s: key }, { key, tz: 'UTC' });
            }
        }

        /** @type {string[]} */
        const workers = [];
        const queueNames = [...new Set(Object.keys(names).map(queueOf))];
        // A worker per queue: the process concurrency shared among them, at least 1 each
        const localConcurrency = Math.max(1, Math.floor(concurrency / queueNames.length));
        // Throughput: a fetch takes up to `concurrency` jobs, and a full batch fetches again at once (defaults:
        // `batchSize: 1`, `burstWhenBatchFull: false`: a worker takes one job, then waits for the next poll or NOTIFY).
        // A group per name: a job at a time per unit, so that one name's slow job never holds the others' slots; a
        // unit fetches again at once while the queue's cached count has jobs ready (`burstWhenReadyExceeds`), not
        // after the poll: as a backlog needs (the idle and noisy runs keep the defaults)
        const batch = nameConcurrency
            ? backlogged && { burstWhenReadyExceeds: 1 }
            : { batchSize: concurrency, burstWhenBatchFull: true };

        return {
            notes,
            limits,
            enqueue: async (name, payload, { delayMs, priority, client } = {}) => {
                const groupId = payload.resources?.[0];

                if (payload.resources?.length > 1 && !limits.some(limit => limit.startsWith('a job has one group'))) {
                    limits.push('a job has one group: the first of its resources');
                }

                await boss.send(queueOf(name), { ...payload, name }, {
                    ...delayMs && { startAfter: delayMs / 1000 },
                    ...priority && { priority: priority === 'high' ? 10 : 0 },
                    ...groupId && { group: { id: groupId } },
                    ...nameConcurrency && { group: { id: name } },
                    // The caller's transaction: pg-boss runs its INSERT through this
                    ...client && { db: { executeSql: (text, values) => client.query(text, values) } },
                });
            },
            // One INSERT of all the jobs, with the queue's options
            enqueueMany: async (name, payloads) => {
                await boss.insert(queueOf(name), payloads.map(payload => ({
                    data: { ...payload, name },
                    ...nameConcurrency && { group: { id: name } },
                })));
            },
            start: async () => {
                for (const queue of queueNames) {
                    workers.push(await boss.work(queue, {
                        localConcurrency,
                        pollingIntervalSeconds: pollIntervalMs / 1000,
                        notifyPollingIntervalSeconds: pollIntervalMs / 1000,
                        ...exclusive && { groupConcurrency: 1 },
                        ...nameConcurrency && { localGroupConcurrency: nameConcurrency },
                        ...batch,
                    }, async (jobs) => {
                        // A scheduled job's data is the schedule's: no name
                        await Promise.all(jobs.map(job => handler(job.data.name ?? job.name, job.data, job.signal)));
                    }));
                }
            },
            stop: () => boss.stop({ graceful: false, close: true, timeout: 1000 }),
        };
    },
};
