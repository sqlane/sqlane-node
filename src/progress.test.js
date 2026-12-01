import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createProgressWriter } from './progress.js';

/** @typedef {import('./job_runs.js').RunningJob} RunningJob */
/** @typedef {import('./store/store.js').ProgressItem} ProgressItem */

const INTERVAL_MS = 1000;

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

/**
 * @param {string} id
 * @returns {RunningJob} The fields that the writer reads.
 */
function run(id) {
    return /** @type {RunningJob} */ (/** @type {unknown} */ ({
        claimed: { id, lockToken: `token_${id}` },
        controller: new AbortController(),
        settled: false,
        progressJson: null,
    }));
}

/**
 * @param {RunningJob} job
 * @param {unknown} value
 * @param {import('./progress.js').ProgressWriter} writer
 */
function setProgress(job, value, writer) {
    job.progressJson = JSON.stringify(value);
    writer.set(job);
}

/**
 * A writer over a fake store.
 * @param {{ fail?: () => boolean, waits?: Promise<void>[] }} [options] `fail`: the write rejects when it returns true.
 *     `waits`: each write waits for the next one of them, until none is left.
 * @returns {{ writer: import('./progress.js').ProgressWriter, writes: ProgressItem[][], errors: [string, unknown][],
 *     timers: Set<NodeJS.Timeout> }}
 */
function writerOf({ fail = () => false, waits = [] } = {}) {
    /** @type {ProgressItem[][]} */
    const writes = [];
    /** @type {[string, unknown][]} */
    const errors = [];
    /** @type {Set<NodeJS.Timeout>} */
    const timers = new Set();
    const writer = createProgressWriter({
        store: {
            writeProgress: async (items) => {
                writes.push(items);
                await waits.shift();

                if (fail()) {
                    throw new Error('connection lost');
                }
            },
        },
        intervalMs: INTERVAL_MS,
        reportError: (operation, error) => errors.push([operation, error]),
        setTimer: (func, delayMs) => {
            const timer = setTimeout(() => {
                timers.delete(timer);
                func();
            }, delayMs);

            timers.add(timer);

            return timer;
        },
        clearTimer: (timer) => {
            clearTimeout(timer);
            timers.delete(timer);
        },
    });

    return { writer, writes, errors, timers };
}

test('the latest value of each run, in one write per interval', async () => {
    const { writer, writes } = writerOf();
    const a = run('a');
    const b = run('b');

    setProgress(a, 1, writer);
    setProgress(a, 2, writer);
    await vi.advanceTimersByTimeAsync(500);
    setProgress(b, { step: 'x' }, writer);
    setProgress(a, 3, writer);
    expect(writes).toStrictEqual([]);

    await vi.advanceTimersByTimeAsync(500);
    expect(writes).toStrictEqual([[
        { id: 'a', lockToken: 'token_a', valueJson: '3' },
        { id: 'b', lockToken: 'token_b', valueJson: '{"step":"x"}' },
    ]]);

    // Nothing new: no write
    await vi.advanceTimersByTimeAsync(5 * INTERVAL_MS);
    expect(writes).toHaveLength(1);

    setProgress(b, 4, writer);
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(writes).toStrictEqual([
        writes[0],
        [{ id: 'b', lockToken: 'token_b', valueJson: '4' }],
    ]);
});

test('no timer without a run with a new value', async () => {
    const { writer, writes, timers } = writerOf();

    expect(timers.size).toBe(0);

    const a = run('a');

    setProgress(a, 1, writer);
    setProgress(a, 2, writer);
    expect(timers.size).toBe(1);
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(writes).toHaveLength(1);
    expect(timers.size).toBe(0);
});

test('one write at a time: values set during a write go in the next one, an interval after its end', async () => {
    /** @type {PromiseWithResolvers<void>} */
    const slow = Promise.withResolvers();
    const { writer, writes } = writerOf({ waits: [slow.promise] });
    const a = run('a');

    setProgress(a, 1, writer);
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    setProgress(a, 2, writer);
    await vi.advanceTimersByTimeAsync(3 * INTERVAL_MS);
    expect(writes).toHaveLength(1);

    slow.resolve();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS - 1);
    expect(writes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(writes.map(items => items[0].valueJson)).toStrictEqual(['1', '2']);
});

test('a failed write: a progress_write error, and the runs again at the next tick, with their latest value',
    async () => {
        let failing = true;
        const { writer, writes, errors } = writerOf({ fail: () => failing });
        const a = run('a');
        const b = run('b');

        setProgress(a, 1, writer);
        setProgress(b, 1, writer);
        await vi.advanceTimersByTimeAsync(INTERVAL_MS);
        expect(errors).toStrictEqual([['progress_write', new Error('connection lost')]]);

        failing = false;
        setProgress(a, 2, writer);
        await vi.advanceTimersByTimeAsync(INTERVAL_MS);
        expect(writes).toStrictEqual([
            [{ id: 'a', lockToken: 'token_a', valueJson: '1' }, { id: 'b', lockToken: 'token_b', valueJson: '1' }],
            [{ id: 'a', lockToken: 'token_a', valueJson: '2' }, { id: 'b', lockToken: 'token_b', valueJson: '1' }],
        ]);
        expect(errors).toHaveLength(1);
    });

test('a failed write does not write again a run that ended during it, or whose signal aborted', async () => {
    const a = run('a');
    const b = run('b');
    const c = run('c');
    const { writer, writes } = writerOf({
        fail: () => {
            // During the write
            a.settled = true;
            b.controller.abort();

            return true;
        },
    });

    setProgress(a, 1, writer);
    setProgress(b, 1, writer);
    setProgress(c, 1, writer);
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(writes.map(items => items.map(item => item.id))).toStrictEqual([['a', 'b', 'c'], ['c']]);
});

test('a run dropped (its end) or whose signal aborted is not written', async () => {
    const { writer, writes, timers } = writerOf();
    const a = run('a');
    const b = run('b');
    const c = run('c');

    setProgress(a, 1, writer);
    setProgress(b, 1, writer);
    setProgress(c, 1, writer);
    writer.drop(a);
    b.controller.abort();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(writes.map(items => items.map(item => item.id))).toStrictEqual([['c']]);

    // Only runs that are not written: no write, no timer
    setProgress(b, 2, writer);
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(writes).toHaveLength(1);
    expect(timers.size).toBe(0);
});

test('stop(): the timer is cleared, no more writes', async () => {
    const { writer, writes, timers } = writerOf();
    const a = run('a');

    setProgress(a, 1, writer);
    writer.stop();
    expect(timers.size).toBe(0);
    setProgress(a, 2, writer);
    await vi.advanceTimersByTimeAsync(3 * INTERVAL_MS);
    expect(writes).toStrictEqual([]);
    expect(timers.size).toBe(0);
});
