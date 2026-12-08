// The progress of the runs of this process: setProgress() keeps the latest value of a run, and a timer writes the
// latest values of all runs in one write every progressInterval, while some run has a value not written yet. One write
// at a time. The end of a run does not wait for a write: a write after the end matches no running job with its token,
// so it is not seen. See docs/design.md › Progress.

/** @typedef {import('./job_runs.js').RunningJob} RunningJob */

/**
 * @typedef {object} ProgressWriter
 * @property {(job: RunningJob) => void} set The run has a new value (`progressJson`): written at the next tick.
 * @property {(job: RunningJob) => void} drop The run ended: its value is no longer written.
 * @property {() => void} stop No more writes; the timer is cleared. A write in flight finishes.
 */

/**
 * @param {object} params
 * @param {Pick<import('./store/store.js').Store, 'writeProgress'>} params.store
 * @param {number} params.intervalMs
 * @param {(operation: import('./types.js').ErrorOperation, error: unknown) => void} params.reportError
 * @param {(func: () => void, delayMs: number) => NodeJS.Timeout} params.setTimer An unref'd timer.
 * @param {(timer: NodeJS.Timeout) => void} params.clearTimer
 * @returns {ProgressWriter}
 */
export function createProgressWriter({ store, intervalMs, reportError, setTimer, clearTimer }) {
    /** The runs with a value not written yet */
    const dirty = new Set();
    /** @type {NodeJS.Timeout | null} */
    let timer = null;
    let writing = false;
    let stopped = false;

    /** The next tick, unless one is armed or a write runs: it arms the next one at its end */
    function arm() {
        if (timer === null && !writing && !stopped && dirty.size) {
            timer = setTimer(() => {
                timer = null;
                void tick();
            }, intervalMs);
        }
    }

    async function tick() {
        /** @type {RunningJob[]} */
        const jobs = [...dirty].filter(job => !job.controller.signal.aborted);

        dirty.clear();

        if (!jobs.length || stopped) {
            return;
        }

        writing = true;

        try {
            await store.writeProgress(jobs.map(job => ({
                id: job.claimed.id,
                lockToken: job.claimed.lockToken,
                valueJson: /** @type {string} */ (job.progressJson),
            })));
        } catch (error) {
            reportError('progress_write', error);

            // Again at the next tick, with its latest value; not a run that ended meanwhile
            for (const job of jobs) {
                if (!job.settled && !job.controller.signal.aborted) {
                    dirty.add(job);
                }
            }
        } finally {
            writing = false;
        }

        arm();
    }

    return {
        set(job) {
            dirty.add(job);
            arm();
        },
        drop(job) {
            dirty.delete(job);
        },
        stop() {
            stopped = true;
            dirty.clear();

            if (timer !== null) {
                clearTimer(timer);
                timer = null;
            }
        },
    };
}
