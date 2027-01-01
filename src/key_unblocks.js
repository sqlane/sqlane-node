// The unblocks of the jobs blocked on keys: on a concurrency key after a release or a claim that blocked jobs, on a
// rate key by the timer of the process that blocked them. See docs/design.md › Global limits, Rate limits.
import { isRateKey } from './rate_keys.js';
import { createRateWakes } from './rate_wakes.js';

/** A failed unblock of rate keys: again after this */
const RATE_UNBLOCK_RETRY_MS = 1000;
/** From one unblock of passed keys to the next (`unblockPassed`) */
const PASSED_GAP_MS = 100;
/**
 * From an unblock to the look for keys with room and blocked jobs: jobs that the app held during it. After each look
 * that finds none, twice as long
 */
const LOOK_MS = 900;
const LOOK_MAX_MS = 15_000;
/** A process that saw blocked jobs unblocks before the next turn, for so long */
const BLOCKED_SEEN_MS = 10_000;
/** drain(): this many of them in a row, without a pause. Then the keys wait for a start of a job, or the next run */
const DRAIN_PASSES = 50;

/**
 * @typedef {object} KeyUnblocks
 * @property {(keys: readonly string[]) => Promise<void>} unblockKeys Makes the jobs blocked on the concurrency keys
 *     pending again, as far as the keys have room, and wakes their lanes here and in the other processes. It runs after
 *     the commit of a release, and after the commit of a claim that blocked jobs: the later of the two sees both, so a
 *     job is not left blocked on a key with room. Never rejects: an error is reported.
 * @property {() => boolean} seesBlocked An unblock here made a job pending in the last 10 s, of a lane that takes no
 *     turns.
 * @property {(keys: readonly string[]) => void} unblockPassed The same for the keys that still have room after a claim
 *     blocked jobs of them on another key: at once, then every 100 ms at most, with the keys that came meanwhile. So
 *     a long line of jobs that all wait for another key costs little: it moves on by a job per free slot each time.
 *     While draining, without the pause, but 50 times at most until `resume()`: such a line may never let a job start.
 * @property {(key: string, delayMs: number) => void} armRateWake Arms the timer of a rate key on which this process
 *     blocked jobs: an unblock when their next start is due. Not while the process closes: its timers are cleared, and
 *     fire no unblock.
 * @property {() => void} resume The keys that wait since the runner was idle, or since the drain gave them up: at once.
 *     For start() and drain(), and when a drain started jobs.
 * @property {() => boolean} busy An unblock of rate keys or of passed keys runs, or one of passed keys is to come:
 *     its jobs are not pending yet.
 * @property {(at: number) => boolean} dueBefore The timer of a rate key is due before the time. Not the checks after
 *     the last unblock of a key: drain() does not wait for them.
 * @property {() => Promise<unknown>} settled Settles when the unblocks of rate keys and of passed keys that run now
 *     have settled.
 * @property {() => void} clear Forgets the keys, and stops the timers. For close(), after `settled()`.
 */

/**
 * @param {object} params
 * @param {import('./store/store.js').Store} params.store
 * @param {() => string[]} [params.turnLanes] The lanes whose turns read their blocked jobs themselves.
 * @param {() => string[]} [params.limitLanes] The other lanes here with limits: a look finds those of their blocked
 *     jobs that an unblock skipped.
 * @param {() => import('./runner.js').RunnerState} params.state
 * @param {(func: () => void, delayMs: number) => NodeJS.Timeout} params.setTimer An unref'd timer.
 * @param {(timer: NodeJS.Timeout) => void} params.clearTimer
 * @param {(lanes: string[]) => void} params.wake A wake of the lanes of this process: their jobs are due.
 * @param {import('./hint_channel.js').HintChannel} params.hintChannel
 * @param {(operation: import('./types.js').ErrorOperation, error: unknown) => void} params.reportError
 * @returns {KeyUnblocks}
 */
export function createKeyUnblocks({
    store, turnLanes = () => [], limitLanes = () => [], state, setTimer, clearTimer, wake, hintChannel, reportError,
}) {
    /** The unblocks of rate keys that run: their keys left the timer, their jobs are not pending yet */
    let rateUnblocks = 0;
    /** @type {Set<Promise<void>>} The same: close() waits for them */
    const rateUnblocksRunning = new Set();
    /** @type {Set<string>} The rate keys whose timer fired while idle (after a drain()): the next start() or drain()
     *     unblocks them */
    const idleRateKeys = new Set();
    /** @type {Map<string, { debtUs: number, atMs: number }>} Of each rate key, its debt after the jobs that the last
     *     unblock here made pending, and when: the next unblock counts them, until the claims take their quota */
    const rateFloors = new Map();
    /** The timer of the rate keys on which this process blocked jobs: an unblock when their next start is due */
    const rateWakes = createRateWakes({
        setTimer,
        clearTimer,
        onDue: (keys) => {
            void runRateUnblock(keys);
        },
    });
    /** The checks of the rate keys whose last unblock left no blocked job: a job blocked during it (gcra.js,
     * `nextUnblockMs`). drain() does not wait for them */
    const rateRechecks = createRateWakes({
        setTimer,
        clearTimer,
        onDue: (keys) => {
            void runRateUnblock(keys);
        },
    });

    /** @type {Set<string>} The keys of the next unblock of passed keys */
    const passedKeys = new Set();
    let passedAt = 0;
    /** The unblocks of passed keys that a drain still does */
    let drainPasses = DRAIN_PASSES;
    /** An unblock of passed keys runs, or its timer */
    let passing = false;
    /** @type {Promise<void> | null} The last one: close() waits for it */
    let passedUnblock = null;

    /**
     * Arms the timer of a rate key, unless the process closes: its timers are cleared, and fire no unblock.
     * @param {string} key
     * @param {number} delayMs
     * @param {import('./rate_wakes.js').RateWakes} [wakes] Default: the next starts, not the checks.
     */
    function armRateWake(key, delayMs, wakes = rateWakes) {
        const now = state();

        if (now !== 'closing' && now !== 'closed') {
            wakes.arm(key, delayMs);
        }
    }

    /**
     * @param {string[]} keys
     * @returns {Promise<void>} Never rejects.
     */
    async function runRateUnblock(keys) {
        const unblocking = unblockRateKeys(keys);

        rateUnblocksRunning.add(unblocking);

        try {
            await unblocking;
        } finally {
            rateUnblocksRunning.delete(unblocking);
        }
    }

    /** @param {string[]} lanes The lanes of the jobs that an unblock made pending. */
    function wakeUnblocked(lanes) {
        if (lanes.length) {
            wake(lanes);

            for (const lane of lanes) {
                hintChannel.publish(lane);
            }
        }
    }

    let blockedSeenAt = -Infinity;
    let looking = false;
    let lookAfter = '';
    let lookMs = LOOK_MS;

    /** An unblock skips the jobs that another transaction holds: a look later, while there are blocked jobs. */
    function lookLater() {
        if (looking || state() !== 'started' || !limitLanes().length) {
            return;
        }

        looking = true;
        setTimer(async () => {
            looking = false;

            if (state() !== 'started') {
                return;
            }

            try {
                const { room, last, any } = await store.lookAtLines(lookAfter, limitLanes());

                lookAfter = last ?? '';

                const rateKeys = room.filter(isRateKey);
                const slotKeys = room.filter(key => !isRateKey(key));

                // A walk over the keys in parts ends with the last one
                lookMs = room.length || last !== null ? LOOK_MS : Math.min(lookMs * 2, LOOK_MAX_MS);

                if (rateKeys.length) {
                    // Their timer is lost, such as with the process that had it. This sets one again
                    await runRateUnblock(rateKeys);
                }

                if (slotKeys.length) {
                    await unblockKeys(slotKeys);
                } else if (any) {
                    lookLater();
                }
            } catch (error) {
                reportError('unblock', error);
                lookLater();
            }
        }, lookMs);
    }

    /** @type {KeyUnblocks['unblockKeys']} */
    async function unblockKeys(keys) {
        for (const key of keys) {
            // This one does its work
            passedKeys.delete(key);
        }

        try {
            const lanes = await store.unblock([...new Set(keys)], turnLanes());

            blockedSeenAt = lanes.length ? Date.now() : blockedSeenAt;
            wakeUnblocked(lanes);
        } catch (error) {
            reportError('unblock', error);
        }

        lookMs = LOOK_MS;
        lookLater();
    }

    /** @type {KeyUnblocks['unblockPassed']} */
    function unblockPassed(keys) {
        for (const key of keys) {
            passedKeys.add(key);
        }

        if (!passedKeys.size || passing || !passesNow()) {
            return;
        }

        passing = true;
        setTimer(() => {
            passedUnblock = runPassed();
        }, state() === 'draining' ? 0 : Math.max(passedAt + PASSED_GAP_MS - Date.now(), 0));
    }

    /** @returns {boolean} Else the passed keys wait for `resume()`. */
    function passesNow() {
        return state() === 'started' || (state() === 'draining' && drainPasses > 0);
    }

    /** @returns {Promise<void>} Never rejects. */
    async function runPassed() {
        // The state may have changed since the timer was set, and another unblock may have taken the keys
        if (passesNow() && passedKeys.size) {
            const keys = [...passedKeys];

            passedKeys.clear();
            passedAt = Date.now();
            drainPasses--;
            await unblockKeys(keys);
        }

        passing = false;
        // Those that came meanwhile
        unblockPassed([]);
    }

    /**
     * Makes the jobs blocked on the rate keys pending again, as far as their quota allows now, and wakes their lanes
     * here and in the other processes. The timer of the keys calls it; the keys with blocked jobs left get their next
     * time. The jobs that the last unblock of a key made pending count, as if they started then (`rateFloors`): without
     * them, an unblock right after another one (a full batch) would make the same quota pending again.
     * @param {string[]} keys
     * @returns {Promise<void>} Never rejects: an error is reported, and the keys are tried again in 1 s.
     */
    async function unblockRateKeys(keys) {
        const now = state();

        if (now === 'idle') {
            // After a drain(): the next start() or drain() unblocks them
            for (const key of keys) {
                idleRateKeys.add(key);
            }

            return;
        }

        if (now !== 'started' && now !== 'draining') {
            // Closing: the sweep of another process takes them
            return;
        }

        rateUnblocks++;

        try {
            const { lanes, waits } = await store.unblockRates(keys, floorsOf(keys));
            const atMs = Date.now();
            const withWaits = new Set(waits.map(wait => wait.key));

            for (const key of keys.filter(each => !withWaits.has(each))) {
                // No blocked job left
                rateFloors.delete(key);
            }

            for (const { key, delayMs, debtUs, left } of waits) {
                if (debtUs !== null) {
                    rateFloors.set(key, { debtUs, atMs });
                }

                armRateWake(key, delayMs, left ? rateWakes : rateRechecks);
            }

            wakeUnblocked(lanes);
        } catch (error) {
            reportError('unblock', error);

            for (const key of keys) {
                armRateWake(key, RATE_UNBLOCK_RETRY_MS);
            }
        } finally {
            rateUnblocks--;
        }
    }

    /**
     * @param {string[]} keys
     * @returns {Map<string, number>} The debt of the keys after the jobs that their last unblock here made pending, as
     *     if they started then: less by the time since.
     */
    function floorsOf(keys) {
        const now = Date.now();
        /** @type {Map<string, number>} */
        const floors = new Map();

        for (const key of keys) {
            const floor = rateFloors.get(key);
            const debtUs = floor ? floor.debtUs - ((now - floor.atMs) * 1000) : 0;

            if (debtUs > 0) {
                floors.set(key, debtUs);
            } else {
                rateFloors.delete(key);
            }
        }

        return floors;
    }

    return {
        unblockKeys,
        seesBlocked: () => Date.now() - blockedSeenAt < BLOCKED_SEEN_MS,
        unblockPassed,
        armRateWake: (key, delayMs) => armRateWake(key, delayMs),
        resume: () => {
            for (const key of idleRateKeys) {
                rateWakes.arm(key, 0);
            }

            idleRateKeys.clear();
            drainPasses = DRAIN_PASSES;
            unblockPassed([]);
        },
        busy: () => rateUnblocks > 0 || passing,
        dueBefore: at => rateWakes.dueBefore(at),
        settled: () => Promise.allSettled([...rateUnblocksRunning, passedUnblock]),
        clear: () => {
            rateWakes.clear();
            rateRechecks.clear();
            rateFloors.clear();
            idleRateKeys.clear();
            passedKeys.clear();
        },
    };
}
