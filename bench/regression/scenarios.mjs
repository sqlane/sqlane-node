// The hot paths of sqlane, as deterministic scenarios: each runs a fixed sequence of public calls on an empty
// database, and the database's statement statistics count what it cost. No timers decide the work, so the counts are
// the same on every run; bench:statements keeps them in snapshot.json. A scenario gets sqlane's module, so a run can
// load another source tree.
/* oxlint-disable no-await-in-loop -- the steps of a scenario go one after the other */
import { setTimeout as sleep } from 'node:timers/promises';

/** @typedef {import('../lib/db_stats.mjs').StatementStats} StatementStats */

/**
 * @typedef {object} Context
 * @property {any} lib The module of sqlane: `createSqlane`, `createRunner`, `defineLane`, `defineHandler`,
 *     `defineSchedule`, `defineDatabaseScheduleFiring` (`defineScheduleFiring` before 12.0).
 * @property {(options?: Record<string, unknown>) => any} create A sqlane instance on the scenario's database, with
 *     these options on top of its adapter.
 * @property {(sqlane: any, options?: Record<string, unknown>) => any} createRunner The runner of an instance:
 *     `createRunner` of the same source tree, called through {@link runnerOf}.
 * @property {any} pool The pool of the scenario's database, for `enqueue`.
 * @property {(func: () => Promise<void>) => Promise<StatementStats>} measure Clears the statistics, runs `func`, and
 *     reads them.
 */

/**
 * @typedef {object} Scenario
 * @property {string} name
 * @property {string} unit What one operation is: the counts are per operation.
 * @property {RegExp} [timing] The statements whose count depends on timing, left out of the counts: the rounds of a
 *     drain that look for due jobs. The faster the machine, the fewer rounds; `idle` counts them exactly.
 * @property {(context: Context) => Promise<{ operations: number, stats: StatementStats }>} run
 */

const NAMES = 1000;
/** The stall recovery and the cleanup: off, so that a window holds the work of the scenario only */
const QUIET = { recoveryIntervalMs: 2_000_000_000, cleanupIntervalMs: 2_000_000_000 };
/** The reads of the idle scenario */
const IDLE_READS = 10;
/** The statement that looks for the lanes with due jobs: the same `delay_ms` column in every dialect */
const ROUNDS = /\bdelay_ms\b/;
const JOBS = 200;

/**
 * @param {any} lib
 * @param {number} count
 * @param {Record<string, unknown>} [options]
 * @returns {any[]} Definitions `job_0000`…, with these options.
 */
function definitions(lib, count, options = {}) {
    return Array.from({ length: count }, (_, index) => lib.defineLane({
        name: `job_${String(index).padStart(4, '0')}`,
        ...options,
    }));
}

/**
 * Enqueues one job: one object since 12.0, `(connection, lane, payload, options)` in a baseline ref before it. 12.0's
 * enqueue declares one parameter, 11.x's four.
 * @param {any} sqlane
 * @param {{ connection: any, lane: any, payload: unknown } & Record<string, unknown>} params
 * @returns {Promise<any>}
 */
function enqueue(sqlane, params) {
    if (sqlane.enqueue.length <= 1) {
        return sqlane.enqueue(params);
    }

    const { connection, lane, payload, ...options } = params;

    return sqlane.enqueue(connection, lane, payload, options);
}

/**
 * Enqueues jobs of one lane: one object with `jobs` since 12.0, `(connection, lane, items)` with
 * `{ payload, options }` items in a baseline ref before it.
 * @param {any} sqlane
 * @param {{ connection: any, lane: any, jobs: ({ payload: unknown } & Record<string, unknown>)[] }} params
 * @returns {Promise<any[]>}
 */
function enqueueMany(sqlane, { connection, lane, jobs }) {
    if (sqlane.enqueueMany.length <= 1) {
        return sqlane.enqueueMany({ connection, lane, jobs });
    }

    return sqlane.enqueueMany(connection, lane, jobs.map(({ payload, ...options }) => ({ payload, options })));
}

/**
 * Pauses a lane in every process, on the pool: one object with the connection since 11.0, `(lane, options)` in a
 * baseline ref before it, which rejects the object with an `InvalidOptionsError`.
 * @param {any} sqlane
 * @param {any} pool
 * @param {any} lane
 * @returns {Promise<void>}
 */
async function pauseGlobally(sqlane, pool, lane) {
    try {
        await sqlane.lanes.pauseGlobally({ connection: pool, lane });
    } catch (error) {
        if (/** @type {any} */ (error)?.name !== 'InvalidOptionsError') {
            throw error;
        }

        await sqlane.lanes.pauseGlobally(lane, { connection: pool });
    }
}

/**
 * 12.0's setup calls take one object; the same release renamed `defineScheduleFiring`, which tells the versions apart.
 * @param {any} lib
 * @returns {boolean}
 */
function v12Setup(lib) {
    return 'defineDatabaseScheduleFiring' in lib;
}

/**
 * The runner of an instance: `createRunner({ sqlane, ...options })` since 12.0, `(sqlane, options)` before.
 * @param {any} lib
 * @param {any} sqlane
 * @param {Record<string, unknown>} [options]
 * @returns {any}
 */
export function runnerOf(lib, sqlane, options = {}) {
    return v12Setup(lib) ? lib.createRunner({ sqlane, ...options }) : lib.createRunner(sqlane, options);
}

/**
 * A handler of a lane: `defineHandler({ lane, handler, ...settings })` since 12.0, `(lane, fn, settings)` before.
 * @param {any} lib
 * @param {any} lane
 * @param {(context: any) => unknown} handler
 * @param {Record<string, unknown>} [settings]
 * @returns {any}
 */
function handlerOf(lib, lane, handler, settings) {
    return v12Setup(lib)
        ? lib.defineHandler({ lane, handler, ...settings })
        : lib.defineHandler(lane, handler, settings);
}

/**
 * A code-defined schedule: `defineSchedule({ lane, payload, ...options })` since 12.0 (`payload` required: `{}` when
 * the options have none), `(lane, options)` before.
 * @param {any} lib
 * @param {any} lane
 * @param {Record<string, unknown>} options
 * @returns {any}
 */
function scheduleOf(lib, lane, options) {
    return v12Setup(lib) ? lib.defineSchedule({ lane, payload: {}, ...options }) : lib.defineSchedule(lane, options);
}

/**
 * The firing of a lane's database-defined schedules: `defineDatabaseScheduleFiring({ lane })` since 12.0,
 * `defineScheduleFiring(lane)` before.
 * @param {any} lib
 * @param {any} lane
 * @returns {any}
 */
function firingOf(lib, lane) {
    return v12Setup(lib) ? lib.defineDatabaseScheduleFiring({ lane }) : lib.defineScheduleFiring(lane);
}

/**
 * @param {any} lib
 * @param {any} runner
 * @param {any[]} jobs
 */
function handleAll(lib, runner, jobs) {
    runner.mount(jobs.map(job => handlerOf(lib, job, async () => {})));
}

/**
 * @param {() => boolean} done
 * @param {number} timeoutMs
 * @param {() => string} message
 */
async function waitUntil(done, timeoutMs, message) {
    const deadline = Date.now() + timeoutMs;

    while (!done()) {
        if (Date.now() > deadline) {
            throw new Error(message());
        }

        await sleep(50);
    }
}

/** @type {Scenario[]} */
export const SCENARIOS = [
    {
        name: 'enqueue',
        unit: 'enqueue, in a transaction of its own',
        async run({ lib, create, pool, measure }) {
            const [job] = definitions(lib, 1);
            const sqlane = create();

            await sqlane.schema.migrate();

            const stats = await measure(async () => {
                for (let index = 0; index < 100; index++) {
                    await enqueue(sqlane, { connection: pool, lane: job, payload: { index } });
                }
            });

            await sqlane.close();

            return { operations: 100, stats };
        },
    },
    {
        name: 'enqueue_many',
        unit: '`enqueueMany` of 100 jobs',
        async run({ lib, create, pool, measure }) {
            const [job] = definitions(lib, 1);
            const sqlane = create();

            await sqlane.schema.migrate();

            const stats = await measure(async () => {
                for (let batch = 0; batch < 10; batch++) {
                    const items = Array.from({ length: 100 }, (_, index) => ({ payload: { batch, index } }));

                    await enqueueMany(sqlane, { connection: pool, lane: job, jobs: items });
                }
            });

            await sqlane.close();

            return { operations: 10, stats };
        },
    },
    {
        name: 'run',
        unit: 'job claimed, run and completed, over 1000 added lanes',
        timing: ROUNDS,
        async run({ lib, create, createRunner, pool, measure }) {
            const jobs = definitions(lib, NAMES);
            const sqlane = create();
            const runner = createRunner(sqlane, { localMaxConcurrency: 1 });

            handleAll(lib, runner, jobs);
            await sqlane.schema.migrate();

            for (let index = 0; index < JOBS; index++) {
                await enqueue(sqlane, { connection: pool, lane: jobs[(index * 7) % NAMES], payload: { index } });
            }

            const stats = await measure(async () => {
                const { completed } = await runner.drain({ timeout: '60s' });

                if (completed !== JOBS) {
                    throw new Error(`run: ${completed} of ${JOBS} jobs completed`);
                }
            });

            await sqlane.close();

            return { operations: JOBS, stats };
        },
    },
    {
        name: 'fair_groups_run',
        unit: 'job claimed, run and completed, of one lane with 100 fair groups, one with half the jobs',
        // The probes of the lanes and of the groups: both read `delay_ms`
        timing: ROUNDS,
        async run({ lib, create, createRunner, pool, measure }) {
            const convert = lib.defineLane({ name: 'convert', fairGroup: (/** @type {any} */ { payload }) => payload.group });
            const sqlane = create();
            const runner = createRunner(sqlane, { localMaxConcurrency: 1 });

            runner.mount([handlerOf(lib, convert, async () => {})]);
            await sqlane.schema.migrate();

            for (let index = 0; index < JOBS; index++) {
                const group = index % 2 ? 'big' : `g${String(index % 99).padStart(2, '0')}`;

                await enqueue(sqlane, { connection: pool, lane: convert, payload: { group } });
            }

            const stats = await measure(async () => {
                const { completed } = await runner.drain({ timeout: '60s' });

                if (completed !== JOBS) {
                    throw new Error(`fair_groups_run: ${completed} of ${JOBS} jobs completed`);
                }
            });

            await sqlane.close();

            return { operations: JOBS, stats };
        },
    },
    {
        name: 'reply',
        unit: 'job enqueued with `replyTo`, claimed, run and completed, and its reply job claimed, run and completed',
        timing: ROUNDS,
        async run({ lib, create, createRunner, pool, measure }) {
            const convert = lib.defineLane({ name: 'convert' });
            const converted = lib.defineLane({ name: 'converted' });
            const sqlane = create();
            const runner = createRunner(sqlane, { localMaxConcurrency: 1 });

            handleAll(lib, runner, [convert, converted]);
            await sqlane.schema.migrate();

            const stats = await measure(async () => {
                for (let index = 0; index < 100; index++) {
                    await enqueue(sqlane, {
                        connection: pool,
                        lane: convert,
                        payload: { index },
                        replyTo: { lane: converted, correlation: { index } },
                    });
                }

                // The 100 jobs, then their 100 reply jobs
                const { completed } = await runner.drain({ timeout: '60s' });

                if (completed !== 200) {
                    throw new Error(`reply: ${completed} of 200 jobs completed`);
                }
            });

            await sqlane.close();

            return { operations: 100, stats };
        },
    },
    {
        name: 'idle',
        unit: '`drain()` of 1000 added lanes with no job: its rounds until it finds none',
        async run({ lib, create, createRunner, measure }) {
            const jobs = definitions(lib, NAMES);
            const sqlane = create();
            const runner = createRunner(sqlane);

            handleAll(lib, runner, jobs);
            await sqlane.schema.migrate();

            const stats = await measure(async () => {
                await runner.drain();
            });

            await sqlane.close();

            return { operations: 1, stats };
        },
    },
    {
        name: 'global_limits',
        unit: 'job with 2 global limits (a key of 1 of 10, and one shared of 5), 100 jobs of 2 lanes',
        timing: ROUNDS,
        async run({ lib, create, createRunner, pool, measure }) {
            const account = lib.defineConcurrencyLimit({ name: 'account', max: 1 });
            const accounts = lib.defineConcurrencyLimit({ name: 'accounts', max: 5 });
            const jobs = definitions(lib, 2, {
                globalConcurrencyLimits: (/** @type {{ payload: { key: number } }} */ { payload }) => [
                    accounts,
                    account.key(payload.key),
                ],
                timeout: '1m',
            });
            const sqlane = create();
            const runner = createRunner(sqlane, { localMaxConcurrency: 1 });

            handleAll(lib, runner, jobs);
            await sqlane.schema.migrate();

            for (let index = 0; index < 100; index++) {
                await enqueue(sqlane, { connection: pool, lane: jobs[index % 2], payload: { key: index % 10 } });
            }

            const stats = await measure(async () => {
                const { completed } = await runner.drain({ timeout: '60s' });

                if (completed !== 100) {
                    throw new Error(`global_limits: ${completed} of 100 jobs completed`);
                }
            });

            await sqlane.close();

            return { operations: 100, stats };
        },
    },
    {
        name: 'global_rate_limits',
        unit: 'job with a key of 1 of 10 of a global rate limit that none reaches, 100 jobs of 2 lanes',
        timing: ROUNDS,
        async run({ lib, create, createRunner, pool, measure }) {
            // A burst of 1000 per key: the 10 starts of each key fit at once, so no job blocks and the counts are
            // the statements of the rate limit on each job, not of a timer
            const api = lib.defineRateLimit({ name: 'api', max: 1000, per: '1s', burst: 1000 });
            const jobs = definitions(lib, 2, {
                globalRateLimits: (/** @type {{ payload: { key: number } }} */ { payload }) => [api.key(payload.key)],
                timeout: '1m',
            });
            const sqlane = create();
            const runner = createRunner(sqlane, { localMaxConcurrency: 1 });

            handleAll(lib, runner, jobs);
            await sqlane.schema.migrate();

            for (let index = 0; index < 100; index++) {
                await enqueue(sqlane, { connection: pool, lane: jobs[index % 2], payload: { key: index % 10 } });
            }

            const stats = await measure(async () => {
                const { completed } = await runner.drain({ timeout: '60s' });

                if (completed !== 100) {
                    throw new Error(`global_rate_limits: ${completed} of 100 jobs completed`);
                }
            });

            await sqlane.close();

            return { operations: 100, stats };
        },
    },
    {
        name: 'paused_lane_blocked',
        unit: 'job of a lane that shares a global limit of 1 with a paused lane of 1000 blocked jobs, 100 jobs',
        timing: ROUNDS,
        async run({ lib, create, createRunner, pool, measure }) {
            const shared = lib.defineConcurrencyLimit({ name: 'shared', max: 1 });
            const [running, paused] = definitions(lib, 2, {
                globalConcurrencyLimits: () => [shared],
                timeout: '1m',
            });
            const sqlane = create();
            const runner = createRunner(sqlane, { localMaxConcurrency: 1 });

            handleAll(lib, runner, [running, paused]);
            await sqlane.schema.migrate();
            await pauseGlobally(sqlane, pool, paused);
            const items = Array.from({ length: 1000 }, (_, index) => ({ payload: { index } }));

            await enqueueMany(sqlane, { connection: pool, lane: paused, jobs: items });
            // Blocked on the key, as the claims left them before the pause: each unblock of the key reads past them.
            // The same SQL on every dialect, on the default prefix
            await pool.query(`UPDATE sqlane_jobs SET status = 'blocked', blocked_on = 'shared' WHERE lane = '${
                paused.name}'`);

            for (let index = 0; index < 100; index++) {
                await enqueue(sqlane, { connection: pool, lane: running, payload: { index } });
            }

            const stats = await measure(async () => {
                const { completed } = await runner.drain({ timeout: '60s' });

                if (completed !== 100) {
                    throw new Error(`paused_lane_blocked: ${completed} of 100 jobs completed`);
                }
            });

            await sqlane.close();

            return { operations: 100, stats };
        },
    },
    {
        name: 'schedule',
        unit: 'slot of 1000 `every: \'10s\'` schedules, in one process that adds none of their lanes',
        async run({ lib, create, createRunner, measure }) {
            const jobs = definitions(lib, NAMES);
            let fired = 0;
            const sqlane = create({
                // The stall recovery and the cleanup run every 30 s and 5 minutes: off, so the window holds the
                // scheduler's work only (`timings` is undocumented, for the tests of sqlane). Their first run comes
                // at a random time within the interval: 3 weeks, not 1 h, where it fell in the window of 20 s about
                // once in 200 runs (under the 2^31 ms of setTimeout)
                timings: { recoveryIntervalMs: 2_000_000_000, cleanupIntervalMs: 2_000_000_000 },
                onEvent: (/** @type {{ type: string }} */ event) => {
                    if (event.type === 'schedule_fired') {
                        fired++;
                    }
                },
            });

            const runner = createRunner(sqlane);

            // 11.0 (with nextScheduledTimes): a timing; before, `every` at the top
            const options = lib.nextScheduledTimes ? { key: 's', timing: { every: '10s' } } : { key: 's', every: '10s' };

            runner.mount(jobs.map(job => scheduleOf(lib, job, options)));
            await sqlane.schema.migrate();
            await runner.start();

            // The first slot may come during the registration: measure the next one, from 2 s before it
            const slot = (Math.floor(Date.now() / 10_000) + 2) * 10_000;

            await sleep(slot - 2000 - Date.now());

            const stats = await measure(async () => {
                fired = 0;
                await waitUntil(() => fired >= NAMES, 20_000, () => `schedule: ${fired} of ${NAMES} slots fired`);

                // The statements of the last chunk have committed: its events come after the commit
            });

            await sqlane.close();

            return { operations: NAMES, stats };
        },
    },
    {
        name: 'schedule_database',
        unit: 'time of 1000 database-defined `every: \'10s\'` schedules of one lane, fired by a defineDatabaseScheduleFiring',
        async run({ lib, create, createRunner, pool, measure }) {
            const lane = lib.defineLane({ name: 'digest' });
            let fired = 0;
            const sqlane = create({
                timings: QUIET,
                onEvent: (/** @type {{ type: string }} */ event) => {
                    if (event.type === 'schedule_fired') {
                        fired++;
                    }
                },
            });
            const runner = createRunner(sqlane);

            await sqlane.schema.migrate();

            // One write: their times are the same, 10 s apart from the write on
            const [first] = await sqlane.schedules.createMany({
                connection: pool,
                schedules: Array.from({ length: NAMES }, (_, index) => ({
                    lane,
                    key: `user:${String(index).padStart(4, '0')}`,
                    timing: { every: '10s' },
                    payload: { user: index },
                })),
            });

            runner.mount([firingOf(lib, lane)]);
            await runner.start();

            // The second time, from 2 s before it: the first one covers the lane
            const time = first.nextScheduledAt.getTime() + 10_000;

            await sleep(time - 2000 - Date.now());

            const stats = await measure(async () => {
                fired = 0;
                await waitUntil(() => fired >= NAMES, 20_000,
                    () => `schedule_database: ${fired} of ${NAMES} times fired`);
            });

            await sqlane.close();

            return { operations: NAMES, stats };
        },
    },
    {
        name: 'schedule_end',
        unit: 'job of a scheduled time claimed, run and completed: 200 database-defined schedules of one lane, paused '
            + 'after their first time',
        timing: ROUNDS,
        async run({ lib, create, createRunner, pool, measure }) {
            const lane = lib.defineLane({ name: 'digest' });
            let fired = 0;
            const firing = create({
                timings: QUIET,
                onEvent: (/** @type {{ type: string }} */ event) => {
                    if (event.type === 'schedule_fired') {
                        fired++;
                    }
                },
            });

            await firing.schema.migrate();

            // Before 11.0: no database-defined schedules
            if (!firing.schedules?.createMany) {
                await firing.close();

                return { operations: JOBS, stats: await measure(async () => {}) };
            }

            await firing.schedules.createMany({
                connection: pool,
                schedules: Array.from({ length: JOBS }, (_, index) => ({
                    lane,
                    key: `user:${String(index).padStart(4, '0')}`,
                    timing: { every: '10s' },
                    payload: { user: index },
                })),
            });
            const firingRunner = createRunner(firing);

            firingRunner.mount([firingOf(lib, lane)]);
            await firingRunner.start();
            await waitUntil(() => fired >= JOBS, 20_000, () => `schedule_end: ${fired} of ${JOBS} times fired`);
            // Their next times add no job: the window holds the jobs of the first one only
            await firing.schedules.pause({ mode: 'batches', matching: { lane: 'digest' }, reason: 'bench' });
            await firing.close();

            const sqlane = create({ timings: QUIET });
            const runner = createRunner(sqlane, { localMaxConcurrency: 1 });

            runner.mount([handlerOf(lib, lane, async () => {})]);

            const stats = await measure(async () => {
                const { completed } = await runner.drain({ timeout: '60s' });

                if (completed !== JOBS) {
                    throw new Error(`schedule_end: ${completed} of ${JOBS} jobs completed`);
                }
            });

            await sqlane.close();

            return { operations: JOBS, stats };
        },
    },
    {
        name: 'idle_poll',
        unit: 'read of a started runner with handlers of 1000 lanes and no database-defined schedule: one per poll',
        // The polls for due jobs: their count depends on timing
        timing: ROUNDS,
        async run({ lib, create, createRunner, measure }) {
            const jobs = definitions(lib, NAMES);
            let reads = 0;
            const sqlane = create({
                pollInterval: '200ms',
                timings: { ...QUIET, scheduleFiring: { onWake: () => {
                    reads++;
                } } },
            });
            const runner = createRunner(sqlane);

            handleAll(lib, runner, jobs);
            await sqlane.schema.migrate();
            await runner.start();
            // After a read and its statement: the window starts and ends between two reads, 200 ms apart
            reads = 0;
            await waitUntil(() => reads > 0, 5000, () => 'idle_poll: no read');
            await sleep(50);

            const stats = await measure(async () => {
                reads = 0;
                await waitUntil(() => reads >= IDLE_READS, 10_000, () => `idle_poll: ${reads} reads`);
                await sleep(50);
            });

            await sqlane.close();

            return { operations: IDLE_READS, stats };
        },
    },
];
