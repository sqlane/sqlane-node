// The periodic work of a started process: the stall recovery with the sweep of the slots and of the rate keys, every
// `C` (lease_timings.js: 30 s by default), and the cleanup of the finished jobs, every 5 minutes. The ends of jobs of
// scheduled times stored for the sweep are folded into their schedules 5 s after this process stored some, and at a
// recovery that sees some (store/schedule_ends.js). See docs/design.md › Leases and stalls, Cleanup, Schedules.
import { ANY_LANE } from './hint_channel.js';

const BATCH = 1000;
/** The schedules of one fold of their stored ends */
const FOLD_BATCH = 100;

/**
 * @typedef {object} Maintenance
 * @property {() => void} start Arms the timers of the stall recovery and of the cleanup (with `cleanup`). Each runs
 *     again after it settles, while the runner is started: the recovery at once, the cleanup at a random time of its
 *     first interval.
 * @property {() => Promise<void>} settled Settles once the periodic work that runs now has settled: close() waits
 *     for it, so that no statement of it comes after the close.
 * @property {() => void} foldEndsSoon This process stored ends of jobs of scheduled times: their fold runs after
 *     `foldEndsMs`, once for all that come meanwhile.
 */

/**
 * @typedef {{ leaseMs: number, recoveryIntervalMs: number, stallDelayMs: number, cleanupIntervalMs: number,
 *     foldEndsMs: number }} MaintenanceTimings `stallDelayMs`: the delay of a first stall.
 */

/**
 * @param {object} params
 * @param {import('./store/store.js').Store} params.store
 * @param {ReadonlyMap<string, import('./job_runs.js').RunningJob>} params.running The jobs that run in this process:
 *     never recovered here.
 * @param {MaintenanceTimings} params.timings
 * @param {boolean} params.cleanup
 * @param {() => boolean} [params.hasLimitTurns] The migration `0015_limit_turns` is applied.
 * @param {() => import('./runner.js').RunnerState} params.state
 * @param {(func: () => void, delayMs: number) => NodeJS.Timeout} params.setTimer An unref'd timer.
 * @param {(event: import('./internal_types.js').EmittedEvent) => void} params.emit
 * @param {(operation: import('./types.js').ErrorOperation, error: unknown) => void} params.reportError
 * @param {(key: string, delayMs: number) => void} params.armRateWake The timer of a rate key with blocked jobs.
 * @param {() => void} params.wake A wake of all lanes of this process.
 * @param {import('./hint_channel.js').HintChannel} params.hintChannel
 * @returns {Maintenance}
 */
export function createMaintenance({
    store,
    running,
    timings: t,
    cleanup,
    hasLimitTurns = () => false,
    state,
    setTimer,
    emit,
    reportError,
    armRateWake,
    wake,
    hintChannel,
}) {
    /** @type {Set<Promise<unknown>>} The periodic work that runs now */
    const inFlight = new Set();

    /**
     * A timer that runs func again after it settles, while the runner is started.
     * @param {import('./types.js').ErrorOperation} operation
     * @param {() => Promise<unknown>} func
     * @param {number} intervalMs
     * @param {boolean} [atOnce] The first run at once, the second at a random time of the next interval (the processes
     *     that start together then spread). Default: the first at a random time of the first interval.
     */
    function every(operation, func, intervalMs, atOnce = false) {
        let spread = atOnce;
        const run = async () => {
            if (state() !== 'started') {
                return;
            }

            const work = func();

            inFlight.add(work);

            try {
                await work;
            } catch (error) {
                reportError(operation, error);
            } finally {
                inFlight.delete(work);
            }

            setTimer(run, intervalMs * (spread ? Math.random() : 0.9 + (Math.random() * 0.2)));
            spread = false;
        };

        setTimer(run, atOnce ? 0 : intervalMs * Math.random());
    }

    async function recoverStaleJobs() {
        const ownIds = new Set([...running.values()].map(job => job.claimed.id));
        // One read: the stale jobs, and the parts of the sweeps with work. An idle recovery ends with it
        const work = await store.findRecoveryWork(100);
        let freedKeys = false;

        for (const { id, lane, fairGroup } of work.stale) {
            if (state() !== 'started' || ownIds.has(id)) {
                continue;
            }

            // Past its maxStalls too: its next claim fails it, in a process that adds its lane
            // oxlint-disable-next-line no-await-in-loop -- small batches, one job per transaction
            const recovered = await store.recoverStaleJob(id, { leaseMs: t.leaseMs, stallDelayMs: t.stallDelayMs });

            if (recovered.result === 'released') {
                freedKeys = true;
                emit({ type: 'stalled', jobId: id, lane, attempt: recovered.attempt, delayMs: recovered.delayMs, fairGroup });
            }
        }

        // close() during the recovery: no more statements
        if (state() !== 'started') {
            return;
        }

        const { lingers, orphans, unblocked, rateWaits } = await store.sweepSlots(100, work);

        // The rate keys whose timer was lost: this process takes it over
        for (const { key, delayMs } of rateWaits) {
            armRateWake(key, delayMs);
        }

        if (freedKeys || lingers || orphans || unblocked) {
            wake();
            hintChannel.publish(ANY_LANE);
        }

        // oxlint-disable-next-line no-unmodified-loop-condition -- close() changes state
        for (let deleted = work.idleRateKeys ? BATCH : 0; deleted >= BATCH && state() === 'started';) {
            // oxlint-disable-next-line no-await-in-loop -- batches one after the other
            deleted = await store.deleteIdleRateKeys(BATCH);
        }

        // Ends that another process stored, and did not fold (closed, or the rows were held)
        if (work.jobEnds && state() === 'started') {
            await foldEnds();
        }
    }

    /** A fold of the ends is armed */
    let foldArmed = false;

    /**
     * Folds the stored ends of jobs of scheduled times, a batch of schedules at a time, each batch after the last
     * (schedules whose row another transaction held are not read again: they wait for a fold in `foldEndsMs`); then
     * deletes the ends of removed schedules, a day old.
     * @returns {Promise<void>}
     */
    async function foldEnds() {
        let waiting = 0;
        /** @type {{ lane: string, key: string } | null} */
        let after = null;

        // oxlint-disable-next-line no-unmodified-loop-condition -- close() changes state
        while (state() === 'started') {
            // oxlint-disable-next-line no-await-in-loop -- batches one after the other
            const result = await store.foldEnds(FOLD_BATCH, after);

            waiting += result.waiting;
            after = result.last;

            if (!after) {
                break;
            }
        }

        // oxlint-disable-next-line no-unmodified-loop-condition -- close() changes state
        for (let deleted = BATCH; deleted >= BATCH && state() === 'started';) {
            // oxlint-disable-next-line no-await-in-loop -- batches one after the other
            deleted = await store.deleteOrphanEnds(BATCH);
        }

        if (waiting) {
            foldEndsSoon();
        }
    }

    function foldEndsSoon() {
        if (foldArmed || state() !== 'started') {
            return;
        }

        foldArmed = true;
        setTimer(async () => {
            foldArmed = false;

            try {
                await foldEnds();
            } catch (error) {
                reportError('fold_schedule_ends', error);
                foldEndsSoon();
            }
        }, t.foldEndsMs);
    }

    async function deleteExpiredJobs() {
        // oxlint-disable-next-line no-unmodified-loop-condition -- close() changes state
        for (let deleted = BATCH; deleted >= BATCH && state() === 'started';) {
            // oxlint-disable-next-line no-await-in-loop -- batches one after the other
            deleted = await store.deleteExpiredJobs(BATCH);
        }

        // oxlint-disable-next-line no-unmodified-loop-condition -- the same
        for (let deleted = hasLimitTurns() ? BATCH : 0; deleted >= BATCH && state() === 'started';) {
            // oxlint-disable-next-line no-await-in-loop -- the same
            deleted = await store.deleteIdleTurns(BATCH);
        }
    }

    return {
        start: () => {
            // At once: the jobs of a process that died before this one started need not wait for an interval
            every('recover_stale_jobs', recoverStaleJobs, t.recoveryIntervalMs, true);

            if (cleanup) {
                every('delete_expired_jobs', deleteExpiredJobs, t.cleanupIntervalMs);
            }
        },
        settled: async () => {
            await Promise.allSettled(inFlight);
        },
        foldEndsSoon,
    };
}
