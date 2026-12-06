// The fire of the database-defined schedules of the lanes that a runner mounts (a handler of the lane, or
// `defineScheduleFiring(lane)`). One read per poll: the soonest `fire_at` of each of its lanes that has rows (one
// index descent per lane; a lane without rows costs nothing more). Then the coverage of those lanes (scope `''`), and
// the fire of the lanes with due rows: their rows locked `SKIP LOCKED`, decided as the code-defined ones
// (fire_slots.js). Its timer wakes at each poll, at the soonest `fire_at` it read, and on a write of a lane (a hint
// `s:<lane>`, or this process). Only after start(): drain() fires nothing. See docs/design.md › Schedules.
import { DEFAULT_DECISION_LIMITS } from './schedule_decision.js';
import { buildNewJob } from './new_job.js';

/**
 * @typedef {object} FiringTimings
 * @property {number} batch The most rows of a lane per transaction.
 * @property {number} retryMs The first wait of a row whose job cannot be built, and of a failed pass; doubles.
 * @property {number} maxRetryMs
 * @property {number} recheckMs The wait after a pass that locked nothing: another runner holds the due rows.
 * @property {number[]} wakeAgainMs After a wake whose write may not have committed yet (a hint sent before the
 *     commit): the reads again, this long after it. A commit within the last one is seen.
 * @property {number} stampEveryMs The coverage of the lanes with rows: stamped at least this often.
 * @property {number} stampMinAgeMs Not more often than this; and before a fire, when older.
 * @property {number} gapMs
 * @property {number} lateMs
 * @property {number} futureMs
 * @property {number} catchUpMs
 * @property {() => number} now
 * @property {{ afterLock?: () => Promise<void>, afterInsert?: () => Promise<void> } | undefined} hooks For tests.
 * @property {(() => void) | null} onWake For the benchmarks: called at each read.
 */

/** @type {FiringTimings} */
export const DEFAULT_FIRING_TIMINGS = {
    batch: 100,
    retryMs: 5000,
    maxRetryMs: 60_000,
    recheckMs: 1000,
    wakeAgainMs: [250, 1000, 3000],
    stampEveryMs: 15_000,
    stampMinAgeMs: 5000,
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
 * @property {(event: import('./types.js').EmittedEvent) => void} emit
 * @property {import('./types.js').Logger | undefined} logger
 * @property {Partial<FiringTimings>} [timings] For tests.
 */

/**
 * @typedef {object} ScheduleFiring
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
 * @returns {ScheduleFiring}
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
    /** @type {Map<string, { definition: import('./types.js').LaneDefinition, count: number }>} By lane */
    const lanes = new Map();
    /** @type {Set<string>} The lanes whose coverage row this process inserted */
    const covered = new Set();
    /** @type {Map<string, number>} The wait of a row whose job could not be built, by id */
    const rowDelays = new Map();
    /** @type {Map<string, { at: number, delayMs: number }>} The local time before which a lane is not fired */
    const laneRetries = new Map();
    let started = false;
    let stopped = false;
    /** @type {NodeJS.Timeout | null} */
    let timer = null;
    /** The local time of the next read */
    let nextReadAt = Infinity;
    /** The local time of one more read after a write whose commit this process cannot see */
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
            logger?.debug({ error, lanes: where }, 'sqlane: database-defined schedules could not enqueue their slots');

            return;
        }

        failing = true;
        logger?.error({ error, lanes: where }, 'sqlane: database-defined schedules could not enqueue their slots');
        emit({ type: 'error', operation: 'schedule_fire', error });
    }

    /**
     * @param {string} lane
     */
    function backOffLane(lane) {
        const known = laneRetries.get(lane);
        const delayMs = known ? Math.min(known.delayMs * 2, t.maxRetryMs) : t.retryMs;

        laneRetries.set(lane, { at: now() + delayMs, delayMs });
    }

    /**
     * @param {string} id
     * @returns {number} The wait of the row's next try; doubles at each failure.
     */
    function rowDelayOf(id) {
        const known = rowDelays.get(id);
        const delayMs = known === undefined ? t.retryMs : Math.min(known * 2, t.maxRetryMs);

        rowDelays.set(id, delayMs);

        return delayMs;
    }

    /**
     * The job of a scheduled time: the lane's options, the payload of the locked row.
     * @param {import('./types.js').LaneDefinition} definition
     * @param {import('./store/fire_slots.js').SlotCandidate} candidate
     * @param {boolean} late
     * @returns {import('./new_job.js').NewJob}
     */
    function buildJob(definition, candidate, late) {
        /** @type {import('./types.js').EnqueueOptions} */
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

        try {
            result = await store.fireDatabaseSlots({
                lane,
                limit: t.batch,
                buildJob: (candidate, late) => buildJob(definition, candidate, late),
                retryDelayMs: rowDelayOf,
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
            rowDelays.delete(decided.id);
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
            logger?.error({ error: failed.error, lane, scheduleKey: failed.key },
                'sqlane: the job of a database-defined schedule could not be built');
            emit({ type: 'error', operation: 'schedule_fire', error: failed.error });
        }

        const { unreadable = [], locked = 0 } = result;

        if (unreadable.length) {
            // A row of a later version: this one leaves it to the runners that read it
            logger?.warn({ lane, ids: unreadable.slice(0, 10) },
                'sqlane: database-defined schedules whose timing this version cannot read');

            if (unreadable.length === locked) {
                backOffLane(lane);
            }
        }

        return locked - unreadable.length;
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
            read = await store.readDatabaseLanes(names);
        } catch (error) {
            logFailure(error, names);
            nextReadAt = now() + Math.min(pollIntervalMs, t.retryMs);

            return;
        }

        const localNow = now();
        const dbNowMs = read.dbNowMs ?? localNow;
        const withRows = read.lanes.filter(({ lane }) => lanes.has(lane));
        const due = withRows.filter(({ lane, fireAtMs }) => fireAtMs <= dbNowMs
            && (laneRetries.get(lane)?.at ?? 0) <= localNow);
        const insert = withRows.map(({ lane }) => lane).filter(lane => !covered.has(lane));
        const stampAgeMs = localNow - lastStampAt;
        const stamp = stampAgeMs >= (due.length ? t.stampMinAgeMs : t.stampEveryMs)
            ? withRows.map(({ lane }) => lane).filter(lane => !insert.includes(lane))
            : [];

        // Before the fires: a fire reads the coverage that this stamp may start
        if (insert.length || stamp.length) {
            try {
                await store.coverLanes({ insert, stamp }, { gapMs: t.gapMs, minAgeMs: t.stampMinAgeMs });

                for (const lane of insert) {
                    covered.add(lane);
                }

                lastStampAt = localNow;
            } catch (error) {
                // A fire without it reads a coverage whose last stamp is over gapMs old as starting now
                logFailure(error, [...insert, ...stamp]);
            }
        }

        let readAgainMs = pollIntervalMs;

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
            nextReadAt = now() + pollIntervalMs;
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
                logger?.error({ error }, 'sqlane: the fire of the database-defined schedules failed');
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
