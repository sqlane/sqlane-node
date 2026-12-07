import { setTimeout as sleep } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import { resolveDefaults } from './defaults.js';
import { defineLane } from './define_lane.js';
import { InvalidOptionsError, LeaseLostError, PayloadTooLargeError } from './errors.js';
import { createForwardReply, forwardDedupeKey } from './forward_reply.js';
import { isForwardedReply } from './forwarded_reply.js';

/** @typedef {import('./reply_payload.js').ForwardResult} ForwardResult */
/** @typedef {import('./store/store.js').ForwardParams} ForwardParams */

const next = defineLane({ name: 'next', maxAttempts: 4 });
const enqueuedAt = new Date('2026-01-02T03:04:05.678Z');

/**
 * @param {string | null} [replyLane]
 * @returns {import('./job_runs.js').RunningJob} A run of a claimed job.
 */
function runningJob(replyLane = 'done') {
    return {
        key: 'a\ntoken',
        claimed: {
            id: 'a',
            lane: 'first',
            limits: [],
            rateLimits: [],
            attempts: 0,
            maxAttempts: 3,
            stalls: 0,
            maxStalls: 2,
            enqueuedAt,
            runAt: enqueuedAt,
            startedAt: enqueuedAt,
            waitedMs: 0,
            lockToken: 'token',
            fairGroup: null,
            replyLane,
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
        replyLane,
        forward: null,
        payload: undefined,
    };
}

/**
 * A forward over a fake store, whose forwardJob runs `write`.
 * @param {import('./job_runs.js').RunningJob} job
 * @param {(params: ForwardParams) => Promise<ForwardResult>} [write] Default: created, moved.
 * @param {number} [maxFinalizingMs] How long a transient error is retried.
 * @returns {{ forwardReply: (...args: unknown[]) => Promise<any>, calls: ForwardParams[], committed: string[],
 *     refused: unknown[] }}
 */
function forwardOf(
    job,
    write = async () => ({ owned: true, created: true, moved: true, refused: null }),
    maxFinalizingMs = 1000,
) {
    /** @type {ForwardParams[]} */
    const calls = [];
    /** @type {string[]} */
    const committed = [];
    /** @type {unknown[]} */
    const refused = [];
    const store = /** @type {import('./store/store.js').Store} */ (/** @type {unknown} */ ({
        forwardJob: (/** @type {unknown} */ _, /** @type {ForwardParams} */ params) => {
            calls.push(params);

            return write(params);
        },
    }));
    const forwardReply = createForwardReply(job, {
        store,
        defaults: resolveDefaults(),
        maxPayloadBytes: 100,
        maxFinalizingMs,
        onCommitted: lane => committed.push(lane),
        onRefused: (_, value) => refused.push(value),
    });

    return { forwardReply: /** @type {any} */ (forwardReply), calls, committed, refused };
}

test('the dedupe key: fwd: and a hash of the id and enqueue time, 47 characters, the same for every run', () => {
    const key = forwardDedupeKey('a', enqueuedAt.getTime());

    expect(key).toMatch(/^fwd:[\w-]{43}$/);
    expect(key).toHaveLength(47);
    expect(forwardDedupeKey('a', enqueuedAt.getTime())).toBe(key);
    expect(forwardDedupeKey('a', enqueuedAt.getTime() + 1)).not.toBe(key);
    expect(forwardDedupeKey('b', enqueuedAt.getTime())).not.toBe(key);
});

test('the next job: built as an enqueue of its lane, with the derived dedupe key; the address moved; a '
    + 'ForwardedReply', async () => {
    const job = runningJob();
    const { forwardReply, calls, committed } = forwardOf(job);
    const forwarded = await forwardReply(next, { rows: 2 }, { delay: '1s' });

    expect(calls).toHaveLength(1);
    expect(calls[0].nextJob).toMatchObject({
        id: `next:${forwardDedupeKey('a', enqueuedAt.getTime())}`,
        lane: 'next',
        payloadJson: '{"rows":2}',
        maxAttempts: 4,
        delayMs: 1000,
        reply: null,
    });
    expect(forwarded).toStrictEqual({ nextJob: { id: calls[0].nextJob.id, created: true } });
    expect(isForwardedReply(forwarded)).toBe(true);
    expect(Object.isFrozen(forwarded)).toBe(true);
    expect(job.replyLane).toBeNull();
    expect(committed).toStrictEqual(['next']);
    expect(job.forward?.state).toBe('resolved');
});

test('not moved (no address held): the run keeps replyLane as it was; created: false is passed on', async () => {
    const job = runningJob(null);
    const { forwardReply } = forwardOf(job, async () => ({ owned: true, created: false, moved: false, refused: null }));

    await expect(forwardReply(next, {})).resolves.toMatchObject({ nextJob: { created: false } });
    expect(job.replyLane).toBeNull();
});

test('an address row missing: moved, and reported as refused', async () => {
    const job = runningJob();
    const error = new Error('missing');
    const { forwardReply, refused } = forwardOf(job, async () => ({
        owned: true, created: true, moved: true, refused: { replyLane: 'done', error },
    }));

    await forwardReply(next, {});
    expect(job.replyLane).toBeNull();
    expect(refused).toStrictEqual([{ replyLane: 'done', error }]);
});

test('the run no longer owns its job: LeaseLostError; nothing committed', async () => {
    const job = runningJob();
    const { forwardReply, committed } = forwardOf(job, async () => ({ owned: false }));

    await expect(forwardReply(next, {})).rejects.toThrow(LeaseLostError);
    expect(job.replyLane).toBe('done');
    expect(committed).toStrictEqual([]);
    expect(job.forward?.state).toBe('rejected');
});

test('a second call while one is pending, or after one resolved: InvalidOptionsError, thrown at once', async () => {
    const job = runningJob();
    /** @type {PromiseWithResolvers<ForwardResult>} */
    const written = Promise.withResolvers();
    const { forwardReply, calls } = forwardOf(job, () => written.promise);
    const first = forwardReply(next, {});

    expect(() => forwardReply(next, {})).toThrow(InvalidOptionsError);
    expect(() => forwardReply(next, {})).toThrow('another call of this run is pending or has resolved');
    written.resolve({ owned: true, created: true, moved: true, refused: null });
    await first;
    expect(() => forwardReply(next, {})).toThrow(InvalidOptionsError);
    expect(calls).toHaveLength(1);
});

test('a call after one rejected: allowed', async () => {
    const job = runningJob();
    /** @type {(() => Promise<ForwardResult>)[]} */
    const writes = [
        () => Promise.reject(new Error('deadlock')),
        async () => ({ owned: true, created: true, moved: true, refused: null }),
    ];
    const { forwardReply, calls } = forwardOf(job, () => writes[calls.length - 1]());

    await expect(forwardReply(next, {})).rejects.toThrow('deadlock');
    await expect(forwardReply(next, {})).resolves.toMatchObject({ nextJob: { created: true } });
    expect(calls).toHaveLength(2);
});

test.each([
    ['a lane that is not a definition', () => ['next', {}], 'the lane must be a lane definition'],
    ['options that are not an object', () => [next, {}, 'x'], 'options must be an object'],
    ['replyTo', () => [next, {}, { replyTo: { lane: next } }], 'unknown options: replyTo'],
    ['dedupeKey', () => [next, {}, { dedupeKey: 'k' }], 'unknown options: dedupeKey'],
    ['an unknown option', () => [next, {}, { connection: {} }], 'unknown options: connection'],
    ['the reply lane of the address', () => [defineLane({ name: 'done' }), {}], 'is the reply lane of this job'],
])('%s: InvalidOptionsError, thrown at once; no write', (_, args, message) => {
    const job = runningJob();
    const { forwardReply, calls } = forwardOf(job);

    expect(() => forwardReply(...args())).toThrow(InvalidOptionsError);
    expect(() => forwardReply(...args())).toThrow(message);
    expect(calls).toStrictEqual([]);
    expect(job.forward).toBeNull();
});

test('the reply lane, by a run that no longer holds an address: allowed', async () => {
    const { forwardReply } = forwardOf(runningJob(null));

    await expect(forwardReply(defineLane({ name: 'done' }), {})).resolves.toMatchObject({ nextJob: {} });
});

test('a payload too large: the error of enqueue(), thrown at once', () => {
    const { forwardReply, calls } = forwardOf(runningJob());

    expect(() => forwardReply(next, { text: 'x'.repeat(200) })).toThrow(PayloadTooLargeError);
    expect(calls).toStrictEqual([]);
});

test('an aborted signal: rejects with its reason, writes nothing', async () => {
    const job = runningJob();
    const reason = new Error('timed out');
    const { forwardReply, calls } = forwardOf(job);

    job.controller.abort(reason);
    await expect(forwardReply(next, {})).rejects.toBe(reason);
    expect(calls).toStrictEqual([]);
});

test('aborted during the write: beforeCommit throws its reason (the transaction rolls back)', async () => {
    const job = runningJob();
    const reason = new Error('lease lost');
    const { forwardReply } = forwardOf(job, async ({ beforeCommit }) => {
        job.controller.abort(reason);
        beforeCommit();

        return { owned: true, created: true, moved: true, refused: null };
    });

    await expect(forwardReply(next, {})).rejects.toBe(reason);
    expect(job.replyLane).toBe('done');
});

test('a rejection that the handler never awaits: handled by the run (no unhandledRejection)', async () => {
    const job = runningJob();
    const unhandled = vi.fn();

    process.on('unhandledRejection', unhandled);

    try {
        const { forwardReply } = forwardOf(job, async () => ({ owned: false }));

        forwardReply(next, {});
        await job.forward?.settled;
        // A turn for the unhandled-rejection check
        await sleep(10);
        expect(job.forward).toMatchObject({ state: 'rejected', error: expect.any(LeaseLostError) });
        expect(unhandled).not.toHaveBeenCalled();
    } finally {
        process.off('unhandledRejection', unhandled);
    }
});

test('a call after the run ended: InvalidOptionsError, thrown at once; nothing written', () => {
    const job = runningJob();
    const { forwardReply, calls } = forwardOf(job);

    job.settled = true;
    expect(() => forwardReply(next, {})).toThrow(InvalidOptionsError);
    expect(() => forwardReply(next, {})).toThrow('forwardReply(): the run has ended');
    expect(calls).toHaveLength(0);
    expect(job.forward).toBeNull();
});

/**
 * @returns {Error} A PostgreSQL deadlock.
 */
const deadlock = () => Object.assign(new Error('deadlock detected'), { code: '40P01' });

test('a transient error of the transaction (a deadlock): retried with a backoff; the call resolves', async () => {
    const job = runningJob();
    /** @type {(() => Promise<ForwardResult>)[]} */
    const writes = [
        () => Promise.reject(deadlock()),
        async () => ({ owned: true, created: true, moved: true, refused: null }),
    ];
    const { forwardReply, calls, committed } = forwardOf(job, () => writes[calls.length - 1]());

    await expect(forwardReply(next, {})).resolves.toMatchObject({ nextJob: { created: true } });
    expect(calls).toHaveLength(2);
    expect(calls[1].nextJob.id).toBe(calls[0].nextJob.id);
    expect(committed).toStrictEqual(['next']);
    expect(job.forward?.state).toBe('resolved');
});

test('a transient error past maxFinalizingMs from the call: rejects with it', async () => {
    const job = runningJob();
    const { forwardReply, calls } = forwardOf(job, () => Promise.reject(deadlock()), 250);
    const started = Date.now();

    await expect(forwardReply(next, {})).rejects.toMatchObject({ code: '40P01' });
    // Tries at about 0, 100, 300 ms: the last one past the budget
    expect(calls).toHaveLength(3);
    expect(Date.now() - started).toBeLessThan(1000);
});

test('a transient error, then the run aborted: rejects with the error, no retry', async () => {
    const job = runningJob();
    const { forwardReply, calls } = forwardOf(job, async () => {
        job.controller.abort(new Error('aborted'));

        throw deadlock();
    });

    await expect(forwardReply(next, {})).rejects.toMatchObject({ code: '40P01' });
    expect(calls).toHaveLength(1);
});
