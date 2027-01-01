// The runner of a process: the handlers and schedules that it mounts, and start(), drain() and close(). It runs over a
// sqlane: its database, its hint and its events. See docs/design.md.
import { isScheduleDefinition } from './define_schedule.js';
import { parseDuration } from './duration.js';
import { ClosedError, ConfigError, InvalidParamsError, InvalidStateError, SchemaNotReadyError } from './errors.js';
import { scheduleOf } from './global_pauses.js';
import { isLaneDefinition } from './local_settings.js';
import { createMounts } from './mounts.js';
import { createRegistry } from './registry.js';
import { createRunner as createWorker } from './runner.js';
import { createScheduleFiring } from './schedule_firing.js';
import { createScheduler } from './scheduler.js';
import { internalsOf, isSqlane } from './sqlane_internals.js';
import { leaseTimings } from './lease_timings.js';
import { takesTurns } from './limit_turns.js';
import { LIMIT_TURNS, NEEDS_LIMIT_TURNS } from './schema_error.js';
import { recordedIds } from './store/schema_reads.js';
import { isMissingTableError } from './transient_error.js';
import { checkedLaneName } from './lane_names.js';
import {
    checkInteger,
    checkNoExtraArguments,
    checkObject,
    isPlainObject,
    NAME_REGEXP,
    warnCloseParams,
} from './validate.js';

/** @typedef {import('./sqlane.js').Runner} Runner */
/** @typedef {import('./sqlane.js').Mount} Mount */
/** @typedef {import('./types.js').RunnerOptions} RunnerOptions */

const RUNNER_OPTION_NAMES = ['sqlane', 'localMaxConcurrency', 'logger'];
// The one-object form of each method of the runner that takes params, for the error of another form
const ONE_OBJECT = {
    pauseLocally: 'takes one object: pauseLocally({ lane })',
    resumeLocally: 'takes one object: resumeLocally({ lane })',
    getLaneStatus: 'takes one object: getLaneStatus({ lane })',
    getScheduleStatus: 'takes one object: getScheduleStatus({ schedule })',
};

/**
 * The params of a method of the runner: one object with the allowed keys. Not an object, a lane or schedule definition
 * passed bare (`pauseLocally(lane)`), an object with a `name` and none of the keys (a lane-like object passed bare), or
 * more arguments: an `InvalidParamsError` that names the one-object form.
 * @param {keyof typeof ONE_OBJECT} method
 * @param {unknown} params
 * @param {number} extra The count of the arguments after the params.
 * @param {readonly string[]} names The keys of the params.
 * @returns {Record<string, unknown>}
 */
function runnerParamsOf(method, params, extra, names) {
    const where = `${method}()`;

    if (extra > 0 || !isPlainObject(params) || isLaneDefinition(params) || isScheduleDefinition(params)
        || (typeof params.name === 'string' && !names.some(name => name in params))) {
        throw new InvalidParamsError(`${where}: ${ONE_OBJECT[method]}`);
    }

    return checkObject(params, names, 'params', { where, ErrorClass: InvalidParamsError });
}

/**
 * The migrations that the runner needs, in order: the claims and the scheduler read the table and column of
 * `0010_pause`; the claims read `jobs.reply_lane` (`0012_replies`); the runs write their replies and progress
 * (`0012_replies`, `0013_progress`). The claims, the failure jobs and the slots of the schedules read and write
 * `jobs.fair_group` (`0011_fair_groups`): the migrations apply in order, so `0012_replies` implies it
 */
const REQUIRED_MIGRATIONS = ['0010_pause', '0012_replies', '0013_progress', '0014_schedules_as_data'];

/**
 * Reads the records of the migrations: the required ones must be there.
 * @param {import('./sqlane_internals.js').SqlaneInternals} core
 * @param {string} where The caller, for the errors.
 * @param {readonly import('./types.js').LaneDefinition[]} lanes The handled ones.
 * @returns {Promise<{ hasLimitTurns: boolean }>} Whether `0015_limit_turns` is applied: only a lane with fair groups
 *     and global limits needs it. Rejects with a `SchemaNotReadyError` (`missing_migrations`) that names the missing
 *     table or the first missing migration, or with the error of the read.
 */
async function checkMigrations(core, where, lanes) {
    const p = core.tablePrefix;
    let recorded;

    try {
        recorded = await recordedIds(core.adapter.queue, p);
    } catch (error) {
        if (isMissingTableError(error)) {
            throw new SchemaNotReadyError(`${where}: the table ${p}migrations is missing: run schema.migrate()`, {
                reason: 'missing_migrations',
                cause: error,
            });
        }

        throw error;
    }

    const missing = REQUIRED_MIGRATIONS.find(id => !recorded.has(id));

    if (missing) {
        throw new SchemaNotReadyError(`${where}: the migration ${missing} is not applied: run schema.migrate()`, {
            reason: 'missing_migrations',
        });
    }

    // A failed job adds one of its failure lane, which this process need not handle
    const inTurns = lanes.flatMap(lane => [lane, ...lane.failureLane ? [lane.failureLane] : []]).find(takesTurns);

    if (inTurns && !recorded.has(LIMIT_TURNS)) {
        throw new SchemaNotReadyError(`${where}: the lane "${inTurns.name}": ${NEEDS_LIMIT_TURNS}`, {
            reason: 'missing_migrations',
        });
    }

    return { hasLimitTurns: recorded.has(LIMIT_TURNS) };
}

/**
 * Builds the runner of a sqlane, and attaches it.
 * @param {import('./sqlane_internals.js').SqlaneInternals} core
 * @param {{ localMaxConcurrency: number, logger: import('./types.js').Logger | undefined }} options
 * @returns {{ mounts: import('./mounts.js').Mounts, worker: ReturnType<typeof createWorker>,
 *     registry: import('./registry.js').Registry, scheduler: import('./scheduler.js').Scheduler,
 *     scheduleFiring: import('./schedule_firing.js').DatabaseFirings,
 *     start: () => Promise<void>, close: (options?: import('./types.js').CloseParams, extra?: number) => Promise<void>,
 *     checkDrain: () => Promise<void>, isStarting: () => boolean, isDraining: () => boolean }} `isStarting`: a
 *     start() runs, its check of the server or its registration. `checkDrain`: the check of the migrations of
 *     drain(), during which `isDraining`.
 */
function buildRunner(core, { localMaxConcurrency, logger }) {
    const { store, defaults, hintChannel, testTimings } = core;
    const registry = createRegistry({ defaultTimeoutMs: defaults.timeoutMs });
    /** @type {import('./schedule_firing.js').DatabaseFirings | null} Set below: the worker routes its hints to it */
    let firing = null;
    const worker = createWorker({
        store,
        registry,
        localMaxConcurrency,
        defaults,
        maxPayloadBytes: core.maxPayloadBytes,
        maxProgressBytes: core.maxProgressBytes,
        cleanup: core.cleanup,
        // oxlint-disable-next-line no-use-before-define -- called after start()
        hasLimitTurns: () => hasLimitTurns,
        logger,
        onEvent: core.onEvent,
        hintChannel,
        hintsAfterCommit: Boolean(core.adapter.notify),
        // A hint may come before the commit of its write, unless by NOTIFY: then the firing reads again after it
        onScheduleHint: lane => firing?.wake(lane, Boolean(core.adapter.notify)),
        timings: {
            pollIntervalMs: core.pollIntervalMs,
            progressIntervalMs: core.progressIntervalMs,
            // Test timings that set the lease keep the runner's defaults for the rest, as before leaseDuration
            ...testTimings.leaseMs === undefined && leaseTimings(core.leaseMs),
            ...testTimings,
        },
        // Undocumented, for the tests of sqlane: the random start of the tie pointer
        random: testTimings.random ?? Math.random,
    });
    const scheduler = createScheduler({
        store,
        defaults,
        maxPayloadBytes: core.maxPayloadBytes,
        notifyChannel: core.notifyChannel,
        onCreated: lane => core.wakeFor(lane, true),
        emit: worker.emit,
        logger,
        timings: testTimings.schedules,
    });
    const scheduleFiring = createScheduleFiring({
        store,
        defaults,
        maxPayloadBytes: core.maxPayloadBytes,
        notifyChannel: core.notifyChannel,
        pollIntervalMs: core.pollIntervalMs,
        onCreated: lane => core.wakeFor(lane, true),
        emit: worker.emit,
        logger,
        timings: testTimings.scheduleFiring,
    });

    firing = scheduleFiring;

    const mounts = createMounts({ registry, scheduler, runner: worker, firing: scheduleFiring });
    /** @type {Promise<void> | null} */
    let startPromise = null;
    /** start() runs: its registration of the schedules writes */
    let starting = false;
    /** @type {Promise<void> | null} */
    let closePromise = null;
    /** @type {Promise<void> | null} The check of the migrations: once per runner, again after a failure */
    let migrationsChecked = null;
    let hasLimitTurns = false;
    /** drain() checks the migrations: it counts as draining already */
    let drainChecking = false;
    /**
     * Checks that the required migration is applied, once: then the calls share the result.
     * @param {string} where The caller, for the errors.
     * @returns {Promise<void>}
     */
    function checkMigrationsOnce(where) {
        migrationsChecked ??= (async () => {
            try {
                // Those that get jobs from here: of their own, or of schedules
                const lanes = [...registry.entries(), ...scheduler.entries().values()].map(
                    ({ definition }) => definition);

                ({ hasLimitTurns } = await checkMigrations(core, where, lanes));
            } catch (error) {
                migrationsChecked = null;
                throw error;
            }
        })();

        return migrationsChecked;
    }

    /**
     * The check of start(): the server (shared with `schema.migrate()`), then the migrations (start only).
     * @returns {Promise<void>}
     */
    async function checkStart() {
        await core.checkServerOnce('start()');
        await checkMigrationsOnce('start()');
    }

    /**
     * Registers the schedules, then starts the worker and the scheduler. Nothing runs before the worker starts: a
     * rejected start leaves no half-started runner.
     * @returns {Promise<void>}
     */
    async function startOnce() {
        /** @type {(() => Promise<void>) | null} */
        let serverCheck = null;

        try {
            await checkStart();
        } catch (error) {
            if (error instanceof ConfigError || error instanceof SchemaNotReadyError) {
                throw error;
            }

            // The database is down: start anyway. The dispatcher checks again before its first turn, and claims
            // nothing before the check passes; the schedules register once it passes
            core.reportError('server_check', error);
            serverCheck = checkStart;
        }

        /** @type {import('./store/store.js').ScheduleRead | null} */
        let read = null;

        // After a failed check, the schedules wait for it: their registration and their fires write too, and a wrong
        // server gets none of them
        if (scheduler.size() > 0 && !serverCheck) {
            try {
                read = await scheduler.register();
            } catch (error) {
                // The database is down: start anyway, the registration retries
                scheduler.reportFailure(error);
            }
        }

        // close() ran during the registration
        if (worker.isClosed()) {
            return;
        }

        if (serverCheck) {
            const check = serverCheck;

            // The dispatcher runs it before its first turn, again until it passes; never after a ConfigError or a
            // SchemaNotReadyError
            await worker.start({
                serverCheck: async () => {
                    await check();

                    if (!worker.isClosed()) {
                        scheduler.startRegistering();
                        scheduleFiring.start();
                    }
                },
            });

            return;
        }

        await worker.start();

        // close() ran during worker.start()
        if (!worker.isClosed()) {
            scheduler.start(read);
            scheduleFiring.start();
        }
    }

    /** @returns {Promise<void>} */
    function start() {
        if (worker.isClosed()) {
            return Promise.reject(new ClosedError('start() after close()'));
        }

        if (!startPromise && !worker.isIdle()) {
            return worker.start();
        }

        startPromise ??= (async () => {
            starting = true;

            try {
                await startOnce();
            } catch (error) {
                startPromise = null;
                throw error;
            } finally {
                starting = false;
            }
        })();

        return startPromise;
    }

    /**
     * The worker closes at once: mounts and start() then throw, and the deadline counts from the call. The scheduler
     * stops in parallel, and a pending registration of start() ends first.
     * @param {import('./types.js').CloseParams} [closeOptions]
     * @param {number} [extra] The count of the arguments after the options. They, unknown keys and options that are
     *     not an object get a warning on each call, as an invalid option gets; close() never rejects because
     *     of its params.
     * @returns {Promise<void>}
     */
    function close(closeOptions, extra = 0) {
        warnCloseParams(logger, closeOptions, extra);

        closePromise ??= (async () => {
            const workerClosed = worker.close(closeOptions);

            await Promise.all([
                scheduler.stop(),
                scheduleFiring.stop(),
                startPromise?.catch(() => {}),
                workerClosed,
            ]);
        })();

        return closePromise;
    }

    /**
     * The check of drain(), before the worker drains: meanwhile, it counts as draining.
     * @returns {Promise<void>}
     */
    async function checkDrain() {
        if (drainChecking) {
            throw new InvalidStateError('drain() runs without start(), and one at a time');
        }

        drainChecking = true;

        try {
            await checkMigrationsOnce('drain()');
        } finally {
            drainChecking = false;
        }
    }

    /** @type {import('./sqlane_internals.js').AttachedRunner} */
    const attached = {
        onEnqueued: worker.onEnqueued,
        onCommitted: worker.onCommitted,
        canStartNow: worker.canStartNow,
        wake: worker.wakeLanes,
        armRateWake: worker.armRateWake,
        isBusy: () => starting || drainChecking || worker.isBusy(),
        close,
        schedules: scheduler.entries,
        onScheduleWrite: (lane, committed) => scheduleFiring.wake(lane, committed),
    };

    core.attach(attached);

    return {
        mounts,
        worker,
        registry,
        scheduler,
        scheduleFiring,
        start,
        close,
        checkDrain,
        isStarting: () => starting,
        isDraining: () => drainChecking || worker.isDraining(),
    };
}

/**
 * Creates the runner of this process over a sqlane: it runs the handlers and fires the schedules that it mounts, in
 * `start()` (production) or `drain()` (tests). One runner per sqlane. Its events go to the `onEvent` of the sqlane.
 * @param {RunnerOptions} options `sqlane` (required): the sqlane, from `createSqlane()`: its database, hint and events.
 *     `localMaxConcurrency` (default 10), `logger` (default: the sqlane's).
 * @returns {Runner}
 */
export function createRunner(options) {
    const where = 'createRunner()';

    // Not a rest parameter: it would show in the declared signature. A positional call, (sqlane, options?), throws; a
    // sqlane of another copy of the package is told apart by its enqueue
    if (arguments.length > 1 || !isPlainObject(options) || isSqlane(options)
        || (typeof (/** @type {Record<string, unknown>} */ (options)).enqueue === 'function' && !('sqlane' in options))) {
        throw new ConfigError(`${where}: takes one object: createRunner({ sqlane, … })`);
    }

    const scope = { where, ErrorClass: ConfigError };

    checkObject(options, RUNNER_OPTION_NAMES, 'options', scope);

    const core = internalsOf(options.sqlane, where);
    const { localMaxConcurrency = 10, logger = core.logger } = options;

    checkInteger(localMaxConcurrency, '"localMaxConcurrency"', scope);

    if (core.isClosed()) {
        throw new ClosedError(`${where} after sqlane.close()`);
    }

    const built = buildRunner(core, { localMaxConcurrency, logger });
    const { worker, mounts, registry, scheduler, scheduleFiring } = built;
    const { isDraining } = built;

    /**
     * @param {string} method
     */
    function checkMountable(method) {
        if (worker.isClosed()) {
            throw new ClosedError(`${method} after close()`);
        }

        if (isDraining()) {
            throw new InvalidStateError(`${method} during drain(): mount and unmount before drain() or after it`);
        }
    }

    /** @type {Runner} */
    const runner = {
        mount: (parts) => {
            checkMountable('mount()');

            const handle = mounts.mount(parts);

            return Object.freeze({
                // A setup call: ConfigError
                unmount: (/** @type {unknown[]} */ ...extra) => {
                    checkNoExtraArguments(extra.length, 'unmount(): takes no argument', ConfigError);

                    if (!worker.isClosed()) {
                        checkMountable('unmount()');
                    }

                    handle.unmount();
                },
            });
        },
        pauseLocally: (params, ...extra) => {
            const { lane } = runnerParamsOf('pauseLocally', params, extra.length, ['lane']);

            worker.pauseLocally(checkedLaneName(lane, 'pauseLocally()', '"lane"'));
        },
        resumeLocally: (params, ...extra) => {
            const { lane } = runnerParamsOf('resumeLocally', params, extra.length, ['lane']);

            worker.resumeLocally(checkedLaneName(lane, 'resumeLocally()', '"lane"'));
        },
        getLaneStatus: (params, ...extra) => {
            const { lane } = runnerParamsOf('getLaneStatus', params, extra.length, ['lane']);
            const name = isPlainObject(lane) ? lane.name : lane;

            if (typeof name !== 'string') {
                throw new InvalidParamsError('getLaneStatus(): "lane" must be a lane definition or a name');
            }

            // A name that no lane can have: not mounted (a typo)
            return {
                mounted: NAME_REGEXP.test(name) && registry.getEntry(name) !== undefined,
                pausedLocally: worker.isPausedLocally(name),
                running: registry.runningOf(name),
                // By claims, or in turns, if it has global limits too
                claimsByFairGroup: worker.claimsByGroup(name) || takesTurns(registry.getEntry(name)?.definition),
                firesDatabaseSchedules: scheduleFiring.firesLane(name),
            };
        },
        getScheduleStatus: (params, ...extra) => {
            const { schedule } = runnerParamsOf('getScheduleStatus', params, extra.length, ['schedule']);

            // A database-defined schedule is never mounted: getLaneStatus() shows its firing
            return { mounted: scheduler.has(scheduleOf(schedule, 'getScheduleStatus()').id) };
        },
        start: async (...extra) => {
            checkNoExtraArguments(extra.length, 'start(): takes no argument', InvalidParamsError);

            if (isDraining()) {
                throw new InvalidStateError('start() during drain(): start the runner after drain()');
            }

            return built.start();
        },
        drain: async (drainOptions = {}, ...extra) => {
            checkNoExtraArguments(extra.length, 'drain(): takes one object: drain({ timeout, includeDelayed })',
                InvalidParamsError);
            // One object: an unknown key throws, `undefined` too
            checkObject(drainOptions, ['timeout', 'includeDelayed'], 'params', {
                where: 'drain()',
                ErrorClass: InvalidParamsError,
            });

            if (worker.isStarted() || built.isStarting()) {
                throw new InvalidStateError('drain() after start(): drain() is for tests, without start()');
            }

            // The errors of drain() itself first: the read of the migrations comes after them
            if (worker.isClosed()) {
                throw new ClosedError('drain() after close()');
            }

            if (parseDuration(drainOptions.timeout ?? '10s') === null) {
                throw new InvalidParamsError('drain(): "timeout" must be a duration');
            }

            await built.checkDrain();

            return worker.drain(drainOptions);
        },
        close: (closeOptions, ...extra) => built.close(closeOptions, extra.length),
    };

    return Object.freeze(runner);
}
