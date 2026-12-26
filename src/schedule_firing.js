// The fire of the database-defined schedules of the lanes that a runner mounts (a handler of the lane, or
// `defineDatabaseScheduleFiring({ lane })`). One read per poll: the soonest `fire_at` of each of its lanes that has
// rows. From 16 lanes, the read skips over the lanes that have rows, the runner's or not, one index descent each: a
// lane without rows costs nothing. When they are more than a cap of its lanes, the read lists its lanes instead (one
// descent per lane) until readEveryMs passes. Then the coverage of the lanes with rows (scope `''`), and the fire of
// the lanes with due rows: their rows locked `SKIP LOCKED`, decided as the code-defined ones (fire_slots.js). Its timer
// wakes at each poll, at the soonest `fire_at` it read, and on a write of a lane (a hint `s:<lane>`, or this process).
// Only after start(): drain() fires nothing. See docs/design.md › Schedules.
import { DEFAULT_DECISION_LIMITS } from './schedule_decision.js';
import { toErrorJson } from './error_json.js';
import { buildNewJob } from './new_job.js';

/**
 * @typedef {object} FiringTimings
 * @property {number} batch The most rows of a lane per transaction.
 * @property {number} retryMs The first wait of a row whose job cannot be built here, and of a failed pass; doubles.
 * @property {number} maxRetryMs
 * @property {number} recheckMs The wait after a pass that locked nothing: another runner holds the due rows.
 * @property {number[]} wakeAgainMs After a wake whose write may not have committed yet (a hint sent before the
 *     commit): the reads again, this long after it. A commit within the last one is seen.
 * @property {number} stampEveryMs The coverage of the lanes with rows: stamped at least this often.
 * @property {number} readEveryMs The lanes are read at least this often, whatever the poll interval: their coverage
 *     stays younger than the 2 minutes after which a schedule shows `no_runner`. And the reads list the lanes this
 *     long after a skip over the lanes with rows found more than its cap.
 * @property {number} stampMinAgeMs Not more often than this; and before a fire, when older.
 * @property {number} gapMs
 * @property {number} lateMs
 * @property {number} futureMs
 * @property {number} catchUpMs
 * @property {() => number} now
 * @property {{ afterLock?: () => Promise<void>, afterInsert?: () => Promise<void> } | undefined} hooks For tests.
 * @property {(() => void) | null} onWake For the benchmarks: called at each read.
 */

/** From this many lanes, a read skips over the lanes with rows (readAllDatabaseLanes); below it, it lists them */
const SKIP_READ_MIN_LANES = 16;

/** @type {FiringTimings} */
export const DEFAULT_FIRING_TIMINGS = {
    batch: 100,
    retryMs: 5000,
    maxRetryMs: 60_000,
    recheckMs: 1000,
    wakeAgainMs: [250, 1000, 3000],
    stampEveryMs: 15_000,
    stampMinAgeMs: 5000,
    readEveryMs: 60_000,
    ...DEFAULT_DECISION_LIMITS,
    now: () => Date.now(),
    hooks: undefined,
    onWake: null,
};

/**
 * @typedef {object} ScheduleFiringParams
 * @property {import('./store/store.js').Store} store
 * @property {import('./defaults.js').ResolvedDefaults} defaults
 * @property {number} maxPayloadBytes
 * @property {string | null} notifyChannel
 * @property {number} pollIntervalMs
 * @property {(lane: string) => void} onCreated Jobs of the lane were added: wakes the runners.
 * @property {(event: import('./internal_types.js').EmittedEvent) => void} emit
 * @property {import('./types.js').Logger | undefined} logger
 * @property {Partial<FiringTimings>} [timings] For tests.
 */

/**
 * @typedef {object} DatabaseFirings
 * @property {(definition: import('./types.js').LaneDefinition) => void} add A mount fires the lane from now on.
 * @property {(definition: import('./types.js').LaneDefinition) => void} remove Its unmount.
 * @property {(lane: string) => boolean} firesLane
 * @property {(lane: string, committed: boolean) => void} wake A write of the lane's schedules: committed, or its commit
 *     is to come.
 * @property {() => void} start
 * @property {() => Promise<void>} stop
 */

/**
 * @param {ScheduleFiringParams} params
 * @returns {DatabaseFirings}
 */
export function createScheduleFiring({
    store,
    defaults,
    maxPayloadBytes,
    notifyChannel,
    pollIntervalMs,
    onCreated,
    emit,
    logger,
    timings = {},
}) {
    const t = { ...DEFAULT_FIRING_TIMINGS, ...timings };
    const { now } = t;
    // The wait between two reads with nothing to fire
    const readIntervalMs = Math.min(pollIntervalMs, t.readEveryMs);
    /** @type {Map<string, { definition: import('./types.js').LaneDefinition, count: number }>} By lane */
    const lanes = new Map();
    /** @type {Set<string>} The lanes whose coverage row this process inserted */
    const covered = new Set();
    /**
     * The rows whose job this process could not build, by id: it does not lock them before `at` (local time). Their
     * `fire_at` stays: the runners that can build the job (another release) add it on time.
     * @type {Map<string, { lane: string, at: number, delayMs: number }>}
     */
    const notAdded = new Map();
    /** @type {Map<string, { at: number, delayMs: number }>} The local time before which a lane is not fired */
    const laneRetries = new Map();
    /**
     * The local time from which this process read each lane at every poll, with no gap over `gapMs`: a firing pass
     * of its schedules, also while it had none. A coverage row that it inserts or starts again starts there.
     * @type {Map<string, number>}
     */
    const pollingSince = new Map();
    /** The local time of the last read that succeeded */
    let lastReadAt = -Infinity;
    /** The local time until which the reads list the lanes: a skip found more lanes with rows than its cap */
    let listUntil = -Infinity;
    let started = false;
    let stopped = false;
    /** @type {NodeJS.Timeout | null} */
    let timer = null;
    /** The local time of the next read */
    let nextReadAt = Infinity;
    /** @type {number[]} The times of the reads again after uncommitted wakes, soonest first */
    let wakeAgainAt = [];
    /** A wake came during the read that runs: one more read after it */
    let readAgain = false;
    /** @type {Promise<void>} The reads run one after the other: the last one */
    let current = Promise.resolve();
    let queued = 0;
    let lastStampAt = -Infinity;
    /** The fires fail: the first failure is an error, the next ones debug, until a pass succeeds */
    let failing = false;

    /**
     * @param {unknown} error
     * @param {string[]} where The lanes.
     */
    function logFailure(error, where) {
        if (failing) {
            logger?.debug({ err: error, lanes: where },
                'sqlane: database-defined schedules could not enqueue their slots');

            return;
        }

        failing = true;
        logger?.error({ err: error, lanes: where }, 'sqlane: database-defined schedules could not enqueue their slots');
        emit({ type: 'error', operation: 'schedule_fire', error });
    }

    /**
     * @param {string} lane
     */
    function backOffLane(lane) {
        const known = laneRetries.get(lane);
        const delayMs = known?.delayMs ? Math.min(known.delayMs * 2, t.maxRetryMs) : t.retryMs;

        laneRetries.set(lane, { at: now() + delayMs, delayMs });
    }

    /**
     * The rows of a lane that this process does not try now. Forgets the waits that ended long ago.
     * @param {string} lane
     * @param {number} localNow
     * @returns {string[]}
     */
    function excludedOf(lane, localNow) {
        /** @type {string[]} */
        const ids = [];

        for (const [id, wait] of notAdded) {
            if (wait.at + (2 * t.maxRetryMs) < localNow) {
                notAdded.delete(id);
            } else if (wait.lane === lane && wait.at > localNow) {
                ids.push(id);
            }
        }

        return ids.toSorted();
    }

    /**
     * The job of a scheduled time: the lane's options, the payload of the locked row.
     * @param {import('./types.js').LaneDefinition} definition
     * @param {import('./store/fire_slots.js').SlotCandidate} candidate
     * @param {boolean} late
     * @returns {import('./new_job.js').NewJob}
     */
    function buildJob(definition, candidate, late) {
        /** @type {import('./types.js').EnqueueSettings} */
        let options = late ? {} : { runAt: new Date(candidate.due) };

        // A late catch-up keeps its jitter: the schedules do not all run in the same second after an outage
        if (late && candidate.due > candidate.slot) {
            options = { delay: candidate.due - candidate.slot };
        }

        return buildNewJob({
            lane: candidate.lane,
            definition,
            defaults,
            payload: JSON.parse(/** @type {string} */ (candidate.payloadJson)),
            options,
            maxPayloadBytes,
            slot: { at: candidate.slot, key: candidate.key },
        });
    }

    /**
     * Fires the due rows of a lane, one batch.
     * @param {string} lane
     * @returns {Promise<number>} The rows that it locked.
     */
    async function fireLane(lane) {
        const definition = lanes.get(lane)?.definition;

        if (!definition) {
            return 0;
        }

        /** @type {import('./store/fire_slots.js').FireResult} */
        let result;
        const exclude = excludedOf(lane, now());

        try {
            result = await store.fireDatabaseSlots({
                lane,
                limit: t.batch,
                buildJob: (candidate, late) => buildJob(definition, candidate, late),
                exclude,
                notifyChannel,
                now,
                limits: t,
                hooks: t.hooks,
            });
        } catch (error) {
            logFailure(error, [lane]);
            backOffLane(lane);

            return 0;
        }

        if (failing) {
            failing = false;
            logger?.info({ lane }, 'sqlane: database-defined schedules enqueue their slots again');
        }

        laneRetries.delete(lane);

        let created = false;

        for (const decided of result.decided) {
            notAdded.delete(decided.id);
            created ||= decided.created;

            if (decided.outcome === 'add' || decided.outcome === 'overlap_dropped') {
                emit({
                    type: 'schedule_fired',
                    lane: decided.lane,
                    scheduleKey: decided.key,
                    scheduledAt: new Date(decided.slot),
                    late: decided.late,
                    jobId: decided.jobId,
                });
            }
        }

        if (created) {
            onCreated(lane);
        }

        for (const failed of result.failed ?? []) {
            const known = notAdded.get(failed.id);
            const delayMs = known ? Math.min(known.delayMs * 2, t.maxRetryMs) : t.retryMs;

            notAdded.set(failed.id, { lane, at: now() + delayMs, delayMs });
            // One warning per row and process, until a time of it is handled: the event comes at each try
            (known ? logger?.debug : logger?.warn)?.call(logger, { err: failed.error, lane, scheduleKey: failed.key,
                failedTriesInARow: failed.failedTriesInARow }, 'sqlane: sqlane refused the job of a schedule');
            emit({
                type: 'schedule_job_not_added',
                lane,
                scheduleKey: failed.key,
                scheduledAt: new Date(failed.slot),
                failedTriesInARow: failed.failedTriesInARow,
                error: /** @type {import('./types.js').JobError} */ (toErrorJson(failed.error)),
            });
        }

        const { unreadable = [], locked = 0 } = result;

        if (!locked && exclude.length) {
            // Its due rows are those that this process waits for: the next try of one, or the next poll for the others
            let at = now() + readIntervalMs;

            for (const id of exclude) {
                at = Math.min(at, notAdded.get(id)?.at ?? Infinity);
            }

            laneRetries.set(lane, { at, delayMs: 0 });
        }

        // A row of a later version's timing form: this process leaves it out of its locks (as a job that it cannot
        // build), 5 s doubling to 60 s, so that it neither delays nor starves the rows after it; the runners of the
        // later version fire it
        const fresh = unreadable.filter(id => !notAdded.has(id));

        for (const id of unreadable) {
            const known = notAdded.get(id);
            const delayMs = known ? Math.min(known.delayMs * 2, t.maxRetryMs) : t.retryMs;

            notAdded.set(id, { lane, at: now() + delayMs, delayMs });
        }

        if (fresh.length) {
            logger?.warn({ lane, ids: fresh.slice(0, 10) },
                'sqlane: database-defined schedules whose timing this version cannot read');
        }

        return locked;
    }

    /**
     * The soonest `fire_at` of the lanes with rows: of every lane, filtered by the caller, from SKIP_READ_MIN_LANES
     * lanes; else, or over the cap, of the lanes listed.
     * @param {string[]} names
     * @returns {ReturnType<import('./store/store.js').Store['readDatabaseLanes']>}
     */
    async function readLanes(names) {
        if (names.length >= SKIP_READ_MIN_LANES && now() >= listUntil) {
            const all = await store.readAllDatabaseLanes(names.length);

            if (all) {
                return all;
            }

            listUntil = now() + t.readEveryMs;
        }

        return store.readDatabaseLanes(names);
    }

    /**
     * One read of the lanes; their coverage; the fire of the due ones. Arms the next read.
     * @returns {Promise<void>}
     */
    async function tick() {
        nextReadAt = Infinity;

        const startedAt = now();

        wakeAgainAt = wakeAgainAt.filter(at => at > startedAt);
        readAgain = false;

        const names = [...lanes.keys()];

        if (!names.length || stopped) {
            return;
        }

        t.onWake?.();

        /** @type {Awaited<ReturnType<import('./store/store.js').Store['readDatabaseLanes']>>} */
        let read;

        try {
            read = await readLanes(names);
        } catch (error) {
            logFailure(error, names);
            nextReadAt = now() + Math.min(readIntervalMs, t.retryMs);

            return;
        }

        const localNow = now();
        const dbNowMs = read.dbNowMs ?? localNow;

        // A read after a gap over gapMs (the database could not be reached): the coverage of every lane starts again
        if (localNow - lastReadAt > t.gapMs) {
            pollingSince.clear();
        }

        lastReadAt = localNow;

        // Not of a lane unmounted during the read: a remount of it starts a since of its own
        for (const lane of names) {
            if (lanes.has(lane) && !pollingSince.has(lane)) {
                pollingSince.set(lane, localNow);
            }
        }
        // A skip reads the lanes of the other runners too, and of a lane added during the read (it has no pollingSince
        // yet: the read that its add arms covers it); and a lane may have gone during the read
        const named = new Set(names);
        const withRows = read.lanes.filter(({ lane }) => named.has(lane) && lanes.has(lane));
        const due = withRows.filter(({ lane, fireAtMs }) => fireAtMs <= dbNowMs
            && (laneRetries.get(lane)?.at ?? 0) <= localNow);
        const insert = withRows.map(({ lane }) => lane).filter(lane => !covered.has(lane));
        const stampAgeMs = localNow - lastStampAt;
        // A lane inserted here is stamped too: its row may be there already, from a runner gone
        const stamp = stampAgeMs >= (due.length ? t.stampMinAgeMs : t.stampEveryMs)
            ? withRows.map(({ lane }) => lane)
            : insert;

        // Before the fires: a fire reads the coverage that this stamp may start
        if (insert.length || stamp.length) {
            try {
                // The coverage of a lane starts when this process began to read it at every poll (database time): a
                // lane's first schedule, committed long after its first time, is not taken for one with no runner
                const since = new Map([...insert, ...stamp].map(lane => [lane,
                    /** @type {number} */ (pollingSince.get(lane)) + (dbNowMs - localNow)]));

                await store.coverLanes({ insert, stamp, since }, { gapMs: t.gapMs, minAgeMs: t.stampMinAgeMs });

                for (const lane of insert) {
                    covered.add(lane);
                }

                lastStampAt = localNow;
            } catch (error) {
                // A fire without it reads a coverage whose last stamp is over gapMs old as starting now
                logFailure(error, [...insert, ...stamp]);
            }
        }

        let readAgainMs = readIntervalMs;

        for (const { lane } of due) {
            if (stopped) {
                return;
            }

            // oxlint-disable-next-line no-await-in-loop -- one transaction at a time
            const locked = await fireLane(lane);

            // Its next fire_at is to read again; none locked: another runner holds them
            readAgainMs = Math.min(readAgainMs, locked ? 0 : t.recheckMs);
        }

        for (const { lane, fireAtMs } of withRows) {
            const retry = laneRetries.get(lane)?.at;

            readAgainMs = Math.min(readAgainMs, retry !== undefined && retry > localNow
                ? retry - localNow
                : Math.max(fireAtMs - dbNowMs, 0) || readAgainMs);
        }

        nextReadAt = Math.min(nextReadAt, localNow + readAgainMs);
    }

    function arm() {
        if (!started || stopped || !lanes.size) {
            return;
        }

        clearTimer();

        if (nextReadAt === Infinity) {
            nextReadAt = now() + readIntervalMs;
        }

        timer = setTimeout(() => {
            timer = null;
            enqueue();
        }, Math.max(Math.min(nextReadAt, wakeAgainAt[0] ?? Infinity) - now(), 0));
        timer.unref();
    }

    function clearTimer() {
        if (timer) {
            clearTimeout(timer);
            timer = null;
        }
    }

    /** Runs a read after the one before it; the last one arms the timer. Never rejects. */
    function enqueue() {
        const previous = current;

        clearTimer();
        queued++;
        current = (async () => {
            await previous;

            try {
                if (!stopped) {
                    await tick();
                }
            } catch (error) {
                logger?.error({ err: error }, 'sqlane: the fire of the database-defined schedules failed');
            } finally {
                queued--;
            }

            if (queued === 0 && readAgain && !stopped) {
                enqueue();
            } else if (queued === 0) {
                arm();
            }
        })();
    }

    return {
        add: (definition) => {
            const held = lanes.get(definition.name) ?? { definition, count: 0 };

            held.count++;
            lanes.set(definition.name, held);

            if (started && !stopped && held.count === 1) {
                enqueue();
            }
        },
        remove: (definition) => {
            const held = lanes.get(definition.name);

            if (!held) {
                return;
            }

            held.count--;

            if (held.count <= 0) {
                lanes.delete(definition.name);
                laneRetries.delete(definition.name);
                pollingSince.delete(definition.name);
            }
        },
        firesLane: lane => lanes.has(lane),
        wake: (lane, committed) => {
            if (!started || stopped || !lanes.has(lane)) {
                return;
            }

            if (!committed) {
                // Its commit may be to come: reads again after it can have happened
                const at = now();

                wakeAgainAt = [...new Set([...wakeAgainAt, ...t.wakeAgainMs.map(delay => at + delay)])]
                    .toSorted((a, b) => a - b);
            }

            // At once when idle; else once more after the read that runs: it may have read before the write
            if (queued === 0) {
                enqueue();
            } else {
                readAgain = true;
            }
        },
        start: () => {
            if (started || stopped) {
                return;
            }

            started = true;
            enqueue();
        },
        stop: async () => {
            stopped = true;
            clearTimer();
            await current;
        },
    };
}
