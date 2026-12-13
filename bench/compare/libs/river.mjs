// River for JavaScript: one client, the default queue, a job kind per job name.
import { readFileSync } from 'node:fs';
import { PgDriver } from '@riverqueue/driver-pg';
import { createMigrator } from '@riverqueue/migrate';
import { Pool } from 'pg';
import { Client, cron, defineJob, periodicJob, Workers } from 'riverqueue';
import { namesOnly, queryRows, scheduleKeys, UnsupportedError } from './common.mjs';

const { version } = JSON.parse(readFileSync(new URL('../node_modules/riverqueue/package.json', import.meta.url), 'utf8'));

/** @type {import('./common.mjs').Adapter} */
export const adapter = {
    version,
    transactional: true,
    databases: ['postgres'],
    // A periodic job's scheduled_at is its occurrence; completed jobs stay for 24 hours
    scheduledJobs: async url => ({
        jobs: (await queryRows(url, `SELECT args->>'s' AS key, scheduled_at FROM river_job WHERE args ? 's'`))
            .map(row => [row.key, row.scheduled_at.toISOString()]),
    }),
    async open({
        url, names, handler, concurrency = 4, nameConcurrency, stall = false, pollIntervalMs = 500, role, schedules,
    }) {
        /** @type {string[]} */
        const notes = [];
        /** @type {string[]} */
        const limits = [];

        if (Object.values(names).some(spec => spec.exclusive)) {
            throw new UnsupportedError('no exclusion of jobs by resource (concurrency limits by argument are River Pro, Go only)');
        }

        if (nameConcurrency) {
            namesOnly({ names, stall, schedules });
        }

        // No idle timeout: a closed connection takes its CPU counters with it
        // (see docs/contributing/benchmarks.md, pitfall 5)
        const pool = new Pool({ connectionString: url, max: 5, idleTimeoutMillis: 0 });

        pool.on('error', () => {});

        const driver = new PgDriver(pool);

        await createMigrator(driver).migrateUp();

        const workers = new Workers();
        const definitions = new Map();

        for (const [name, spec] of Object.entries(names)) {
            const definition = defineJob()({ kind: name });

            definitions.set(name, definition);
            workers.add(definition, ({ job, signal }) => handler(
                name,
                job.args,
                signal,
                // A periodic job's scheduled time is its occurrence
                job.metadata.periodic ? Number(job.scheduledAt.epochMilliseconds) : undefined,
            ), {
                ...spec.timeoutMs && { timeout: { milliseconds: spec.timeoutMs } },
                ...spec.backoffMs !== undefined && {
                    retryPolicy: (_job, now) => now.add({ milliseconds: spec.backoffMs }),
                },
            });
        }

        if (stall) {
            notes.push('job timeout 2 s, `rescueAfter: 3 s`, rescuer every 1 s (default: rescue after 1 hour)');
        }

        // Periodic jobs in code: the elected leader inserts them; the other clients only work them
        const [cronName] = Object.keys(names);
        const periodicJobs = schedules && role === 'worker'
            ? scheduleKeys(schedules.count).map(key => periodicJob({
                    id: key,
                    job: definitions.get(cronName),
                    args: { s: key },
                    schedule: cron(schedules.cron, { timeZone: 'UTC' }),
                }))
            : [];
        // nameConcurrency: a queue per kind, with its `maxWorkers`; no cap across the queues of a client
        const queues = nameConcurrency
            ? Object.fromEntries(Object.keys(names).map(name => [
                    name, { maxWorkers: nameConcurrency, pollInterval: { milliseconds: pollIntervalMs } },
                ]))
            : { default: { maxWorkers: concurrency, pollInterval: { milliseconds: pollIntervalMs } } };

        if (nameConcurrency) {
            limits.push(`a queue per kind, \`maxWorkers: ${nameConcurrency}\` each; no cap across the queues of a `
                + `client: ${Object.keys(names).length * nameConcurrency} slots`);
        }

        const workerOptions = {
            queues,
            workers,
            ...periodicJobs.length && { periodicJobs },
        };
        // A producer: an insert-only client, without queues and workers
        const client = new Client(driver, {
            ...role !== 'producer' && workerOptions,
            logger: false,
            // Throughput: the shortest time between two claims that River allows, which also spaces the insert
            // notifications of a producer (default: 100 ms, so a worker claims at most its maxWorkers per 100 ms)
            fetchCooldown: { milliseconds: 1 },
            ...stall && { jobTimeout: { seconds: 2 } },
            maintenance: {
                // The checks: scheduled jobs and retries become available within 0.5 s (default: 1 s)
                ...role === undefined && { schedulerInterval: { milliseconds: 500 } },
                ...stall && { rescueAfter: { seconds: 3 }, rescuerInterval: { seconds: 1 } },
            },
        });
        /** @type {{ stop: (options?: object) => Promise<void> } | null} */
        let run = null;

        return {
            notes,
            limits,
            enqueue: async (name, payload, { delayMs, priority, client: tx } = {}) => {
                await client.insert(definitions.get(name), payload, {
                    maxAttempts: names[name].maxAttempts ?? 1,
                    ...nameConcurrency && { queue: name },
                    ...delayMs && { delay: { milliseconds: delayMs } },
                    // 1 is the highest
                    ...priority && { priority: priority === 'high' ? 1 : 4 },
                    ...tx && { tx },
                });
            },
            enqueueMany: async (name, payloads) => {
                const options = { maxAttempts: names[name].maxAttempts ?? 1, ...nameConcurrency && { queue: name } };

                await client.insertMany(payloads.map(args => ({ job: definitions.get(name), args, options })));
            },
            start: async () => {
                run = await client.start();
            },
            stop: async () => {
                await run?.stop({ mode: 'cancel', timeout: { seconds: 1 } });
                await pool.end();
            },
        };
    },
};
