import { setTimeout as sleep } from 'node:timers/promises';
import pino from 'pino';
import { expect, test } from 'vitest';
import { resolveDefaults } from './defaults.js';
import { defineLane } from './define_lane.js';
import { backoffDelay } from './backoff.js';
import {
    ConfigError,
    FatalJobError,
    InvalidParamsError,
    JobTimeoutError,
    PayloadTooLargeError,
    RateLimitedError,
    RetryJobError,
} from './errors.js';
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
        payload: undefined,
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
    expect(sink.drops[0]).toBeInstanceOf(InvalidParamsError);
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

test('the context: the global concurrency limits of the job, by limit name and key value, in lock order', () => {
    const job = runningJob();

    job.claimed.limits = [{ key: 'global', max: 5 }, { key: 'order:42', max: 1 }, { key: 'tenant:a:b', max: 2 }];

    expect(contextOf(job, progressSink(), noForward).job.globalConcurrencyLimits).toStrictEqual([
        { limit: 'global', key: null, max: 5 },
        { limit: 'order', key: '42', max: 1 },
        { limit: 'tenant', key: 'a:b', max: 2 },
    ]);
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
            void forwardReply({ lane: next, payload: {} });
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

/** A logger method that logs nothing */
const noLog = () => {};

/**
 * A handler that waits for its signal: for a timeout.
 * @param {import('./types.js').HandlerContext} context
 * @returns {Promise<unknown>}
 */
const waitsForAbort = ({ signal }) => new Promise((resolve) => {
    signal.addEventListener('abort', resolve);
});

/**
 * Runs one job of the lane `ping` whose handler throws, and records how its end was written.
 * @param {{
 *     backoff?: import('./types.js').Backoff, defaults?: import('./types.js').JobDefaults,
 *     error?: unknown, attempts?: number, timeoutMs?: number, logger?: import('./types.js').Logger,
 * }} params
 * @returns {Promise<{
 *     retries: number[], events: { type: string, operation?: string, error?: unknown, delayMs?: number }[],
 *     warnings: { fields: Record<string, unknown>, message: string }[], fails: number,
 * }>} The delay of each retry write, the events, the warnings, the fail writes.
 */
async function failOnce({ backoff, defaults, error = new Error('503'), attempts = 0, timeoutMs, logger }) {
    /** @type {number[]} */
    const retries = [];
    /** @type {{ type: string, operation?: string, error?: unknown, delayMs?: number }[]} */
    const events = [];
    /** @type {{ fields: Record<string, unknown>, message: string }[]} */
    const warnings = [];
    let failed = 0;
    const store = /** @type {import('./store/store.js').Store} */ (/** @type {unknown} */ ({
        retryJob: async (/** @type {unknown} */ _, /** @type {{ delayMs: number }} */ { delayMs }) => {
            retries.push(delayMs);
        },
        failJob: async () => {
            failed++;

            return { failureResult: null, replyResult: null, failedJobsInARow: null, endDeferred: false };
        },
        releaseJob: async () => {},
    }));
    const runs = createJobRuns({
        store,
        defaults: resolveDefaults(defaults),
        logger: logger ?? {
            debug: noLog,
            info: noLog,
            error: noLog,
            warn: (fields, message) => warnings.push({ fields: /** @type {any} */ (fields), message: message ?? '' }),
        },
        emit: event => events.push(/** @type {any} */ (event)),
        reportError: () => {},
        onReplyAdded: () => {},
        onForwarded: () => {},
        maxPayloadBytes: 1000,
        maxProgressBytes: 100,
        progressWriter: { set: () => {}, drop: () => {}, stop: () => {} },
        counts: { completed: 0, retried: 0, failed: 0 },
        timings: { leaseMs: 60_000, maxFinalizingMs: 1000 },
        state: () => 'started',
        failureLanes: /** @type {any} */ ({ builderOf: () => null, report: () => {} }),
        armRateWake: () => {},
        wakeAfterRates: () => {},
        hintChannel: /** @type {any} */ ({ publish: () => {} }),
    });
    const job = runningJob();
    const fails = () => {
        throw error;
    };

    job.claimed.attempts = attempts;
    job.entry = /** @type {any} */ ({
        definition: defineLane({ name: 'ping', ...(backoff && { backoff }) }),
        handler: timeoutMs === undefined ? fails : waitsForAbort,
        rates: [],
        timeoutMs: timeoutMs ?? null,
    });
    await runs.runJob(job, { found: true, payload: { provider: 'stripe' } });

    return { retries, events, warnings, fails: failed };
}

/**
 * A backoff function that records its calls.
 * @param {(context: import('./types.js').BackoffContext) => any} wait
 * @returns {import('./types.js').BackoffFunction & { calls: import('./types.js').BackoffContext[] }}
 */
function recording(wait) {
    /** @type {import('./types.js').BackoffContext[]} */
    const calls = [];

    return Object.assign((/** @type {import('./types.js').BackoffContext} */ context) => {
        calls.push(context);

        return wait(context);
    }, { calls });
}

test('a default pino logs the type, the message and the stack of the error of a failed job', async () => {
    /** @type {any[]} */
    const entries = [];
    const logger = pino({}, { write: line => entries.push(JSON.parse(line)) });
    const error = new TypeError('mail API said no');
    const { fails } = await failOnce({ error, attempts: 2, logger });

    expect(fails).toBe(1);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
        err: { type: 'TypeError', message: 'mail API said no', stack: error.stack },
        jobId: 'a',
        lane: 'ping',
        msg: 'sqlane: job failed',
    });
});

/** @type {Record<string, string>} */
const waitsByProvider = { stripe: '2m', other: '1m' };

test('a backoff function: called with the payload, the job as the handler saw it, and the error; its wait as is', async () => {
    const error = new Error('503');
    const backoff = recording(({ payload }) => waitsByProvider[payload.provider]);
    const { retries, events } = await failOnce({ backoff, error });

    expect(retries).toStrictEqual([120_000]);
    expect(backoff.calls).toHaveLength(1);
    expect(backoff.calls[0]).toStrictEqual({
        payload: { provider: 'stripe' },
        job: expect.objectContaining({ id: 'a', lane: 'ping', attempt: 1, maxAttempts: 3 }),
        error,
    });
    expect(Object.isFrozen(backoff.calls[0])).toBe(true);
    expect(events.map(event => event.type)).toStrictEqual(['retried']);
    expect(events[0].delayMs).toBe(120_000);
});

test('a backoff function: job.attempt is the attempt that failed', async () => {
    const backoff = recording(({ job }) => job.attempt * 1000);

    expect((await failOnce({ backoff, attempts: 1 })).retries).toStrictEqual([2000]);
});

test.each([
    ['0: at once', 0, 0],
    ['a fraction: rounded to the millisecond', 1500.7, 1501],
    ['1.4: rounded down', 1.4, 1],
    ['a string', '1m30s', 90_000],
])('a backoff function that returns %s', async (_, wait, delayMs) => {
    const { retries, events } = await failOnce({ backoff: () => wait });

    expect(retries).toStrictEqual([delayMs]);
    expect(events.map(event => event.type)).toStrictEqual(['retried']);
});

test('a backoff function can keep a built-in curve with backoffDelay', async () => {
    const normalWaits = /** @type {const} */ ({ type: 'list', delays: ['7s'], jitter: 0 });
    /** @type {import('./types.js').BackoffFunction} */
    const backoff = ({ job }) => backoffDelay({ rule: normalWaits, attempt: job.attempt });

    expect((await failOnce({ backoff })).retries).toStrictEqual([7000]);
});

test.each([
    ['a valid RetryJobError delay', new RetryJobError('later', { delay: '30s' }), 30_000],
    ['a RateLimitedError of a job without rate limits', new RateLimitedError({ retryAfter: '45s' }), 45_000],
])('a backoff function is not called after %s: that wait, as is', async (_, error, delayMs) => {
    const backoff = recording(() => '2m');

    expect((await failOnce({ backoff, error })).retries).toStrictEqual([delayMs]);
    expect(backoff.calls).toHaveLength(0);
});

test('a backoff function is called after a RetryJobError with an invalid delay, with that error', async () => {
    const error = new RetryJobError('later', { delay: 'soon' });
    const backoff = recording(() => '2m');

    expect((await failOnce({ backoff, error })).retries).toStrictEqual([120_000]);
    expect(backoff.calls[0].error).toBe(error);
});

test.each([
    ['on the last attempt', { attempts: 2 }],
    ['after a FatalJobError', { error: new FatalJobError('gone') }],
])('a backoff function is not called %s: the job fails', async (_, params) => {
    const backoff = recording(() => '2m');
    const { retries, fails } = await failOnce({ backoff, ...params });

    expect({ retries, fails, calls: backoff.calls.length }).toStrictEqual({ retries: [], fails: 1, calls: 0 });
});

test('a backoff function after a timeout: called with the JobTimeoutError', async () => {
    const backoff = recording(() => '2m');

    expect((await failOnce({ backoff, timeoutMs: 10 })).retries).toStrictEqual([120_000]);
    expect(backoff.calls[0].error).toBeInstanceOf(JobTimeoutError);
});

const fallbackDefaults = /** @type {const} */ ({ backoff: { type: 'list', delays: ['7s'], jitter: 0 } });
const thrown = new Error('bug');

const emptyList = /** @type {any} */ ({ type: 'list', delays: [] });

test.each(/** @type {[string, any, Function][]} */ ([
    ['a negative number', () => -5, ConfigError],
    ['NaN', () => Number.NaN, ConfigError],
    ['Infinity', () => Infinity, ConfigError],
    ['a string that is no duration', () => 'soon', ConfigError],
    ['a number as a string', () => '5', ConfigError],
    ['undefined', () => undefined, ConfigError],
    ['null', () => null, ConfigError],
    ['an object', () => ({ type: 'fixed', delay: '1s' }), ConfigError],
    ['a promise', () => Promise.resolve('1s'), ConfigError],
    ['a rejected promise', () => Promise.reject(new Error('async')), ConfigError],
    ['a backoffDelay that throws', (/** @type {any} */ { job }) => backoffDelay({ rule: emptyList, attempt: job.attempt }), InvalidParamsError],
]))('a backoff function that returns %s: the default backoff, a warning, an error event', async (_, backoff, ErrorClass) => {
    const { retries, events, warnings } = await failOnce({ backoff, defaults: fallbackDefaults });

    expect(retries).toStrictEqual([7000]);
    expect(events.map(event => [event.type, event.operation]))
        .toStrictEqual([['error', 'backoff'], ['retried', undefined]]);
    expect(events[0].error).toBeInstanceOf(ErrorClass);
    expect(warnings).toStrictEqual([{
        fields: { err: events[0].error, operation: 'backoff', jobId: 'a', lane: 'ping' },
        message: 'sqlane: the backoff function failed; the job retries after the default backoff',
    }]);
});

test('a backoff function that throws: its error in the event', async () => {
    const { retries, events } = await failOnce({
        backoff: () => {
            throw thrown;
        },
        defaults: fallbackDefaults,
    });

    expect(retries).toStrictEqual([7000]);
    expect(events[0]).toStrictEqual({ type: 'error', operation: 'backoff', error: thrown });
});

test('the ConfigError of an invalid wait names the lane, the job and the value', async () => {
    const { events } = await failOnce({ backoff: () => 'soon' });

    expect(/** @type {Error} */ (events[0].error).message).toBe(
        'defineLane("ping"): the backoff function returned "soon" for job "a", not a duration (\'5s\', \'4m30s\', or '
        + 'milliseconds)',
    );
});

test('a backoff function in the defaults: used by a lane without backoff; its fallback is the built-in default', async () => {
    const backoff = recording(() => 'soon');
    const { retries, events } = await failOnce({ defaults: { backoff } });

    expect(backoff.calls).toHaveLength(1);
    // The built-in default after attempt 1: 5 s, less up to 20 %
    expect(retries[0]).toBeGreaterThanOrEqual(4000);
    expect(retries[0]).toBeLessThanOrEqual(5000);
    expect(/** @type {Error} */ (events[0].error).message)
        .toMatch(/^createSqlane: "defaults.backoff": the backoff function returned "soon"/);
});

test('a lane\'s backoff replaces a backoff function of the defaults', async () => {
    const defaultBackoff = recording(() => '2m');
    const { retries } = await failOnce({
        backoff: { type: 'fixed', delay: '1s', jitter: 0 },
        defaults: { backoff: defaultBackoff },
    });

    expect(retries).toStrictEqual([1000]);
    expect(defaultBackoff.calls).toHaveLength(0);
});
