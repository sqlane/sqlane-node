import { setTimeout as sleep } from 'node:timers/promises';
import { expect, test } from 'vitest';
import { resolveDefaults } from './defaults.js';
import { defineLane } from './define_lane.js';
import { InvalidOptionsError, PayloadTooLargeError } from './errors.js';
import { contextOf, createJobRuns } from './job_runs.js';

/** @type {import('./types.js').HandlerContext['forwardReply']} */
const noForward = () => Promise.reject(new Error('no forward'));

/**
 * @returns {import('./job_runs.js').RunningJob} A run of a claimed job, not started.
 */
function runningJob() {
    const now = new Date();

    return {
        key: 'a\ntoken',
        claimed: {
            id: 'a',
            lane: 'ping',
            limits: [],
            rateLimits: [],
            attempts: 0,
            maxAttempts: 3,
            stalls: 0,
            maxStalls: 2,
            enqueuedAt: now,
            runAt: now,
            startedAt: now,
            waitedMs: 0,
            lockToken: 'token',
            fairGroup: null,
            replyLane: null,
        },
        entry: /** @type {any} */ ({}),
        controller: new AbortController(),
        done: Promise.resolve(),
        settled: false,
        released: false,
        timedOut: false,
        leaseLost: false,
        completionConfirmed: false,
        leaseEndsAt: 0,
        startedAt: 0,
        progressJson: null,
        replyLane: null,
        forward: null,
    };
}

/**
 * @param {number} [maxBytes]
 * @returns {import('./job_runs.js').ProgressSink & { sets: string[], drops: unknown[] }} `sets`: the value of the run
 *     at each `set`; `drops`: the error of each dropped value.
 */
function progressSink(maxBytes = 4096) {
    /** @type {string[]} */
    const sets = [];
    /** @type {unknown[]} */
    const drops = [];

    return {
        maxBytes,
        set: job => sets.push(/** @type {string} */ (job.progressJson)),
        dropped: (_, error) => drops.push(error),
        sets,
        drops,
    };
}

test('setProgress stores the latest value as JSON, and hands the run to the writer each time', () => {
    const job = runningJob();
    const sink = progressSink();
    const { setProgress } = contextOf(job, sink, noForward);

    setProgress({ percent: 10 });
    setProgress({ percent: 20 });

    expect(job.progressJson).toBe('{"percent":20}');
    expect(sink.sets).toStrictEqual(['{"percent":10}', '{"percent":20}']);
});

test('setProgress never throws: a value that is not JSON or too large is dropped, and reported', () => {
    const job = runningJob();
    const sink = progressSink(8);
    const { setProgress } = contextOf(job, sink, noForward);

    setProgress('half');

    for (const value of [1n, undefined, () => {}, '\0', '\uD800', '123456789']) {
        expect(() => setProgress(/** @type {any} */ (value))).not.toThrow();
    }

    expect(job.progressJson).toBe('"half"');
    expect(sink.sets).toStrictEqual(['"half"']);
    expect(sink.drops).toHaveLength(6);
    expect(sink.drops.at(-1)).toStrictEqual(
        new PayloadTooLargeError('setProgress(): the progress has 11 bytes of JSON, at most 8'),
    );
    expect(sink.drops[0]).toBeInstanceOf(InvalidOptionsError);
});

test('setProgress at maxBytes exactly is kept', () => {
    const job = runningJob();
    const sink = progressSink(8);

    contextOf(job, sink, noForward).setProgress('123456');

    expect(job.progressJson).toBe('"123456"');
    expect(sink.drops).toStrictEqual([]);
});

test('setProgress after the handler settled is ignored', () => {
    const job = runningJob();
    const sink = progressSink();
    const { setProgress } = contextOf(job, sink, noForward);

    setProgress(1);
    job.settled = true;
    setProgress(2);
    setProgress(/** @type {any} */ (1n));

    expect(job.progressJson).toBe('1');
    expect(sink.sets).toStrictEqual(['1']);
    expect(sink.drops).toStrictEqual([]);
});

test('setProgress once the signal has aborted is ignored', () => {
    const job = runningJob();
    const sink = progressSink();
    const { setProgress } = contextOf(job, sink, noForward);

    setProgress(1);
    job.controller.abort(new Error('timeout'));
    setProgress(2);
    setProgress(/** @type {any} */ (1n));

    expect(job.progressJson).toBe('1');
    expect(sink.sets).toStrictEqual(['1']);
    expect(sink.drops).toStrictEqual([]);
});

test('forwardReply: the function of the run', () => {
    expect(contextOf(runningJob(), progressSink(), noForward).forwardReply).toBe(noForward);
});

test('the context: the job of the claim, the signal of the run', () => {
    const job = runningJob();
    const context = contextOf(job, progressSink(), noForward);

    expect(context.job).toMatchObject({ id: 'a', lane: 'ping', attempt: 1, maxAttempts: 3, fairGroup: null });
    expect(context.signal).toBe(job.controller.signal);
});

/**
 * Job runs over a store whose forward commits after `forwardMs` and whose completions always fail.
 * @param {{ forwardMs: number, maxFinalizingMs: number, state?: () => import('./runner.js').RunnerState }} params
 * @returns {{ runs: import('./job_runs.js').JobRuns, completions: number[], errors: string[] }} `completions`: the
 *     time of each completion write, from the start.
 */
function runsWithSlowForward({ forwardMs, maxFinalizingMs, state = () => 'started' }) {
    const started = Date.now();
    /** @type {number[]} */
    const completions = [];
    /** @type {string[]} */
    const errors = [];
    const store = /** @type {import('./store/store.js').Store} */ (/** @type {unknown} */ ({
        forwardJob: async () => {
            await sleep(forwardMs);

            return { owned: true, created: true, moved: true, refused: null };
        },
        completeJobs: async () => {
            completions.push(Date.now() - started);

            throw new Error('connection reset');
        },
    }));
    const runs = createJobRuns({
        store,
        defaults: resolveDefaults(),
        logger: undefined,
        emit: () => {},
        reportError: operation => errors.push(operation),
        onReplyAdded: () => {},
        onForwarded: () => {},
        maxPayloadBytes: 1000,
        maxProgressBytes: 100,
        progressWriter: { set: () => {}, drop: () => {}, stop: () => {} },
        counts: { completed: 0, retried: 0, failed: 0 },
        timings: { leaseMs: 60_000, maxFinalizingMs },
        state,
        failureLanes: /** @type {any} */ ({}),
        armRateWake: () => {},
        wakeAfterRates: () => {},
        hintChannel: /** @type {any} */ ({}),
    });

    return { runs, completions, errors };
}

/**
 * A run of a job with an address whose handler forwards, not awaited, and returns.
 * @returns {import('./job_runs.js').RunningJob}
 */
function forwardingJob() {
    const job = runningJob();
    const next = defineLane({ name: 'next' });

    job.claimed.replyLane = 'done';
    job.replyLane = 'done';
    job.entry = /** @type {any} */ ({
        definition: defineLane({ name: 'ping' }),
        handler: (/** @type {import('./types.js').HandlerContext} */ { forwardReply }) => {
            void forwardReply(next, {});
        },
        rates: [],
        timeoutMs: null,
    });

    return job;
}

test('the wait for a forward and the end\'s write share one maxFinalizingMs from the handler\'s end', async () => {
    const { runs, completions, errors } = runsWithSlowForward({ forwardMs: 400, maxFinalizingMs: 500 });
    const started = Date.now();

    await runs.runJob(forwardingJob(), { found: true, payload: {} });

    // The forward settles at 0.8 of the budget; the end's write fails, retried until 1 of it (not 0.8 + 1)
    expect(completions[0]).toBeGreaterThanOrEqual(390);
    expect(completions.at(-1)).toBeLessThan(700);
    expect(Date.now() - started).toBeLessThan(700);
    expect(errors.every(operation => operation === 'write_result')).toBe(true);
});

test('the runner closed while the end waited for a forward: no end written', async () => {
    /** @type {import('./runner.js').RunnerState} */
    let state = 'started';
    const { runs, completions } = runsWithSlowForward({ forwardMs: 100, maxFinalizingMs: 1000, state: () => state });
    const done = runs.runJob(forwardingJob(), { found: true, payload: {} });

    await sleep(50);
    state = 'closed';
    await done;
    expect(completions).toStrictEqual([]);
});
