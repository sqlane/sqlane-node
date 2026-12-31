import { setTimeout as sleep } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import { resolveDefaults } from './defaults.js';
import { defineConcurrencyLimit } from './define_concurrency_limit.js';
import { defineLane } from './define_lane.js';
import { defineRateLimit } from './define_rate_limit.js';
import { LeaseLostError, RetryJobError, ShutdownError } from './errors.js';
import { createHintChannel } from './hint_channel.js';
import { createRegistry } from './registry.js';
import { createRunner } from './runner.js';

/**
 * Adds a handler of a lane to the registry, as a mount does.
 * @param {import('./registry.js').Registry} registry
 * @param {import('./types.js').LaneDefinition | string} lane A definition, or a name: a definition without options.
 * @param {import('./types.js').Handler} handler
 * @param {import('./types.js').HandlerSettings} [settings] Its local settings.
 * @returns {import('./registry.js').HandlerEntry}
 */
function addLane(registry, lane, handler, settings = {}) {
    const definition = typeof lane === 'string' ? defineLane({ name: lane }) : lane;
    const [entry] = registry.addEntries([{ name: definition.name, definition, handler, settings, where: 'test' }]);

    return entry;
}

/** A stall recovery that finds no work: no stale job, nothing to sweep */
const NO_RECOVERY_WORK = {
    stale: [], lingers: false, orphans: false, blocked: false, idleRateKeys: false, jobEnds: false,
};

/**
 * A runner over a store of no jobs, whose makeDue() fails as given, call after call.
 * @param {unknown[]} makeDueErrors
 * @returns {{ runner: import('./runner.js').Runner, events: import('./types.js').SqlaneEvent[] }}
 */
function runnerWith(makeDueErrors) {
    const registry = createRegistry({ defaultTimeoutMs: null });
    /** @type {import('./types.js').SqlaneEvent[]} */
    const events = [];
    const store = /** @type {import('./store/store.js').Store} */ (/** @type {unknown} */ ({
        makeDue: async () => {
            const error = makeDueErrors.shift();

            if (error) {
                throw error;
            }
        },
        findCandidates: async () => [],
        probe: async () => [{ name: 'ping', delayMs: 0 }],
        claimDue: async () => ({ jobs: [], next: [] }),
        findRecoveryWork: async () => NO_RECOVERY_WORK,
        sweepSlots: async () => ({ lingers: 0, orphans: 0, unblocked: 0, rateWaits: [] }),
        deleteIdleRateKeys: async () => 0,
    }));

    addLane(registry, 'ping', () => {});

    return {
        runner: createRunner({
            store,
            registry,
            localMaxConcurrency: 10,
            defaults: resolveDefaults(),
            cleanup: false,
            logger: undefined,
            onEvent: event => events.push(event),
            hintChannel: createHintChannel({ hint: null, channel: 'c', reportError: () => {} }),
            hintsAfterCommit: false,
        }),
        events,
    };
}

test('drain: a deadlock in a round is retried, not thrown', async () => {
    const deadlock = Object.assign(new Error('Deadlock found when trying to get lock'), { errno: 1213 });
    const { runner, events } = runnerWith([deadlock, deadlock]);

    await expect(runner.drain({ includeDelayed: true }))
        .resolves.toStrictEqual({ completed: 0, retried: 0, failed: 0 });
    expect(events).toMatchObject([
        { type: 'error', operation: 'drain', error: deadlock },
        { type: 'error', operation: 'drain', error: deadlock },
    ]);
});

test('drain: another error rejects', async () => {
    const { runner } = runnerWith([new Error('syntax error')]);

    await expect(runner.drain({ includeDelayed: true })).rejects.toThrow('syntax error');
});

/**
 * @typedef {object} HintedRunner
 * @property {import('./runner.js').Runner} runner
 * @property {() => number} lookups The probes and the claims of due jobs so far.
 * @property {(name: string) => void} deliver Delivers a hint message.
 */

/**
 * A started runner of the name `ping`, over a store of no jobs, with a hint whose messages the test delivers.
 * @param {boolean} hintsAfterCommit
 * @returns {Promise<HintedRunner>}
 */
async function runnerWithHint(hintsAfterCommit) {
    const registry = createRegistry({ defaultTimeoutMs: null });
    // The probes and the claims of due jobs
    let lookups = 0;
    /** @type {((message: string) => void) | null} */
    let deliver = null;
    const store = /** @type {import('./store/store.js').Store} */ (/** @type {unknown} */ ({
        probe: async () => {
            lookups++;

            return [];
        },
        claimDue: async () => {
            lookups++;

            return { jobs: [], next: [] };
        },
    }));

    addLane(registry, 'ping', () => {});

    const runner = createRunner({
        store,
        registry,
        localMaxConcurrency: 10,
        defaults: resolveDefaults(),
        cleanup: false,
        logger: undefined,
        onEvent: undefined,
        hintChannel: createHintChannel({
            hint: {
                publish: async () => {},
                subscribe: async (_channel, onMessage) => {
                    deliver = onMessage;

                    return async () => {};
                },
            },
            channel: 'c',
            reportError: () => {},
        }),
        hintsAfterCommit,
    });

    await runner.start();
    // The first turn
    await sleep(50);

    return { runner, lookups: () => lookups, deliver: name => deliver?.(name) };
}

test.each([
    { hint: 'NOTIFY, after the commit: looks at once', hintsAfterCommit: true, lookups: 1 },
    { hint: 'other, before the commit: looks again from 20 ms', hintsAfterCommit: false, lookups: 0 },
])('a hint: $hint', async ({ hintsAfterCommit, lookups: expected }) => {
    const { runner, lookups, deliver } = await runnerWithHint(hintsAfterCommit);
    const before = lookups();

    deliver('ping');
    await sleep(10);
    expect(lookups() - before).toBe(expected);
    await runner.close({ deadline: 0 });
});

test('hints before the commit: the re-probes of a name end with its steps, while later enqueues go on', async () => {
    const registry = createRegistry({ defaultTimeoutMs: null });
    /** @type {string[]} The names of each probe, joined; "null": all names */
    const probed = [];
    const hints = { deliver: /** @type {(message: string) => void} */ (() => {}) };
    const store = /** @type {import('./store/store.js').Store} */ (/** @type {unknown} */ ({
        probe: async (/** @type {string[] | null} */ names) => {
            probed.push(String(names));

            return [];
        },
    }));

    addLane(registry, 'old', () => {});
    addLane(registry, 'new', () => {});

    const runner = createRunner({
        store,
        registry,
        localMaxConcurrency: 10,
        defaults: resolveDefaults(),
        cleanup: false,
        logger: undefined,
        onEvent: undefined,
        hintChannel: createHintChannel({
            hint: {
                publish: async () => {},
                subscribe: async (_channel, onMessage) => {
                    hints.deliver = onMessage;

                    return async () => {};
                },
            },
            channel: 'c',
            reportError: () => {},
        }),
        hintsAfterCommit: false,
        // Steps of 20, 50, 100 and 200 ms
        timings: { pollIntervalMs: 300 },
    });

    try {
        await runner.start();
        await sleep(50);
        hints.deliver('old');

        // Enqueues of `new` keep the series going, past the last step of `old`
        for (let index = 0; index < 8; index++) {
            // oxlint-disable-next-line no-await-in-loop -- one enqueue after the other
            await sleep(60);
            hints.deliver('new');
        }

        const lastProbes = probed.slice(-3);

        expect(probed.some(names => names.split(',').includes('old'))).toBe(true);
        expect(lastProbes.every(names => !names.split(',').includes('old'))).toBe(true);
        expect(lastProbes.some(names => names.split(',').includes('new'))).toBe(true);
    } finally {
        await runner.close({ deadline: 0 });
    }
});

/** @returns {number} The timers that keep the process alive. */
function refTimers() {
    return process.getActiveResourcesInfo().filter(resource => resource === 'Timeout').length;
}

test('close() leaves no timer that keeps the process alive', async () => {
    const before = refTimers();
    const { runner } = runnerWith([]);

    await runner.start();
    await runner.close({ deadline: '30s' });
    expect(refTimers()).toBe(before);
});

/**
 * A runner with spare slots and held handlers. A plain claim takes all due jobs; a claim with global limits takes
 * only one.
 * @param {boolean} withKeys
 * @param {{
 *     claimDelayMs?: number,
 *     futureDelayMs?: number,
 *     sameNameFutureMs?: number,
 *     processConcurrency?: number,
 *     laneConcurrency?: number,
 *     completeCount?: number,
 *     handlerError?: unknown,
 * }} [options]
 * @returns {{
 *     runner: import('./runner.js').Runner,
 *     lookups: () => number,
 *     lookupTimes: number[],
 *     started: string[],
 *     events: import('./types.js').SqlaneEvent[],
 *     store: import('./store/store.js').Store,
 *     probedNames: (string[] | null)[],
 *     releasedKeys: string[][],
 *     addJob: (id: string) => void,
 *     release: () => void,
 * }}
 */
function runnerWithHeldJobs(withKeys, {
    claimDelayMs = 0,
    futureDelayMs,
    sameNameFutureMs,
    processConcurrency = 10,
    laneConcurrency = 5,
    completeCount,
    handlerError,
} = {}) {
    const registry = createRegistry({ defaultTimeoutMs: null });
    const held = Promise.withResolvers();
    /** @type {string[]} */
    const started = [];
    /** @type {import('./types.js').SqlaneEvent[]} */
    const events = [];
    /** @type {number[]} */
    const lookupTimes = [];
    /** @type {(string[] | null)[]} The names of each probe */
    const probedNames = [];
    /** @type {string[][]} The keys of each lookup of the jobs that wait for released keys */
    const releasedKeys = [];
    const pending = Array.from({
        length: withKeys || sameNameFutureMs !== undefined || futureDelayMs !== undefined ? 2 : 1,
    }, (_, index) => ({
        id: `job-${index + 1}`,
        lane: index > 0 && futureDelayMs !== undefined ? 'later' : 'ping',
        runAtMs: index > 0 ? Date.now() + (sameNameFutureMs ?? futureDelayMs ?? 0) : 0,
        limits: withKeys ? [{ key: `key-${index + 1}`, max: 1 }] : [],
        rateLimits: [],
        attempts: 0,
        maxAttempts: 3,
        stalls: 0,
        maxStalls: 2,
        enqueuedAt: new Date(),
        waitedMs: 0, runAt: new Date(0), startedAt: new Date(0),
        lockToken: `token-${index + 1}`,
        fairGroup: null,
        replyLane: null,
        payload: { found: true, payload: null },
    }));
    const template = pending[0];

    /**
     * @param {Set<string>} names
     * @returns {import('./store/store.js').ProbeRow[]} The next due time of the names with pending jobs.
     */
    function nextDueTimes(names) {
        const times = new Map();

        for (const job of pending.filter(pendingJob => names.has(pendingJob.lane))) {
            times.set(job.lane, Math.min(times.get(job.lane) ?? Infinity, job.runAtMs));
        }

        return [...times].map(([name, runAtMs]) => ({ name, delayMs: runAtMs - Date.now() }));
    }
    const store = /** @type {import('./store/store.js').Store} */ (/** @type {unknown} */ ({
        probe: async (/** @type {string[] | null} */ names) => {
            lookupTimes.push(Date.now());
            probedNames.push(names);
            const times = new Map();

            for (const job of pending) {
                times.set(job.lane, Math.min(times.get(job.lane) ?? Infinity, job.runAtMs));
            }

            return [...times].map(([name, runAtMs]) => ({ name, delayMs: runAtMs - Date.now() }));
        },
        claimDue: async (/** @type {import('./store/store.js').ClaimDueParams} */ { requests }) => {
            lookupTimes.push(Date.now());

            if (claimDelayMs > 0) {
                await sleep(claimDelayMs);
            }

            const names = new Set(requests.map(request => request.name));
            const due = pending.filter(job => names.has(job.lane) && job.runAtMs <= Date.now());

            for (const job of due) {
                pending.splice(pending.indexOf(job), 1);
            }

            return { jobs: due, next: nextDueTimes(names), limited: [] };
        },
        findCandidates: async () => {
            lookupTimes.push(Date.now());

            return { startable: pending.map(job => ({ id: job.id, lane: job.lane, runAtMs: 0 })), full: [] };
        },
        unblock: async (/** @type {string[]} */ keys) => {
            lookupTimes.push(Date.now());
            releasedKeys.push(keys);

            const waiting = pending.filter(job => job.limits.some(({ key }) => keys.includes(key)));

            return [...new Set(waiting.map(job => job.lane))];
        },
        claim: async () => ({ jobs: pending.splice(0, 1), blockedKeys: [], blockedLanes: [], rateWaits: [] }),
        readPayloads: async (/** @type {string[]} */ ids) => new Map(ids.map(id => [id, null])),
        completeJobs: async (/** @type {unknown[]} */ jobs) => ({
            changed: completeCount ?? jobs.length,
            replies: new Map(),
        }),
        renewLeases: async (/** @type {import('./store/store.js').OwnedJob[]} */ jobs) => (
            new Set(jobs.map(job => job.id))
        ),
        releaseJob: async () => true,
        findRecoveryWork: async () => NO_RECOVERY_WORK,
    }));
    const lane = defineConcurrencyLimit({ name: 'lane', max: laneConcurrency });
    const definition = withKeys
        ? defineLane({ name: 'ping', globalConcurrencyLimits: () => [], timeout: '1m' })
        : defineLane({ name: 'ping' });
    let nextError = handlerError;

    /** @param {import('./types.js').HandlerContext} context */
    async function handler({ job }) {
        started.push(job.id);
        await held.promise;

        if (nextError !== undefined) {
            const error = nextError;

            nextError = undefined;

            throw error;
        }
    }

    addLane(registry, definition, handler, { localConcurrencyLimits: [lane] });
    addLane(registry, 'later', handler);

    return {
        runner: createRunner({
            store,
            registry,
            localMaxConcurrency: processConcurrency,
            defaults: resolveDefaults(),
            cleanup: false,
            logger: undefined,
            onEvent: event => events.push(event),
            hintChannel: createHintChannel({ hint: null, channel: 'c', reportError: () => {} }),
            hintsAfterCommit: false,
            timings: { pollIntervalMs: 60_000 },
        }),
        lookups: () => lookupTimes.length,
        lookupTimes,
        started,
        events,
        store,
        probedNames,
        releasedKeys,
        addJob: id => pending.push({ ...template, id, runAtMs: 0 }),
        release: () => held.resolve(undefined),
    };
}

test('dispatch: a plain claim gives its next due times, then a successful completion with spare slots keeps it asleep', async () => {
    const { runner, lookups, started, events, release } = runnerWithHeldJobs(false);

    try {
        await runner.start();
        await waitFor(() => started.length === 1, 1000);
        await sleep(50);

        expect(started).toStrictEqual(['job-1']);
        expect(runner.canStartNow('ping')).toBe(true);
        expect(lookups()).toBe(2);

        const lookupsWhileHeld = lookups();

        release();
        await waitFor(() => events.some(event => event.type === 'completed'), 1000);
        await sleep(50);

        expect(events).toContainEqual(expect.objectContaining({ type: 'completed', jobId: 'job-1' }));
        expect(lookups()).toBe(lookupsWhileHeld);
    } finally {
        release();
        await runner.close({ deadline: 0 });
    }
});

test('dispatch: a partial claim of jobs with global limits refills spare slots before a handler completes', async () => {
    const { runner, lookups, started, events, release } = runnerWithHeldJobs(true);

    try {
        await runner.start();
        await waitFor(() => started.length === 2, 1000);

        expect(started).toStrictEqual(['job-1', 'job-2']);
        expect(lookups()).toBeGreaterThanOrEqual(2);
        expect(events.filter(event => event.type === 'completed')).toStrictEqual([]);
    } finally {
        release();
        await runner.close({ deadline: 0 });
    }
});

test('dispatch: a slow plain claim preserves the next due deadline', async () => {
    const { runner, lookups, lookupTimes, started, events, release } = runnerWithHeldJobs(false, {
        claimDelayMs: 300,
        futureDelayMs: 600,
    });

    try {
        await runner.start();
        await waitFor(() => started.length === 2, 1500);

        expect(started).toStrictEqual(['job-1', 'job-2']);
        expect(events.filter(event => event.type === 'completed')).toStrictEqual([]);
        expect(lookups()).toBeGreaterThanOrEqual(3);
        // The claim ends at 300 ms; the next one takes the future job at its existing 600 ms deadline.
        expect(lookupTimes[2] - lookupTimes[0]).toBeGreaterThanOrEqual(550);
        expect(lookupTimes[2] - lookupTimes[0]).toBeLessThan(750);
    } finally {
        release();
        await runner.close({ deadline: 0 });
    }
});

test('dispatch: a delayed job of the same name starts while its earlier handler is held', async () => {
    const { runner, started, events, release } = runnerWithHeldJobs(false, { sameNameFutureMs: 200 });

    try {
        await runner.start();
        await waitFor(() => started.length === 2, 1000);

        expect(started).toStrictEqual(['job-1', 'job-2']);
        expect(events.filter(event => event.type === 'completed')).toStrictEqual([]);
    } finally {
        release();
        await runner.close({ deadline: 0 });
    }
});

test.each([
    { reason: 'a full process', withKeys: false, options: { processConcurrency: 1, laneConcurrency: 1 } },
    { reason: 'a name at its local limit', withKeys: false, options: { laneConcurrency: 1 } },
    { reason: 'an unconfirmed completion', withKeys: false, options: { completeCount: 0 } },
    { reason: 'global limits', withKeys: true, options: {} },
])('dispatch: completion still wakes for $reason', async ({ withKeys, options }) => {
    const { runner, lookups, started, events, release } = runnerWithHeldJobs(withKeys, options);

    try {
        await runner.start();
        await waitFor(() => started.length > 0, 1000);
        await sleep(50);
        const lookupsWhileHeld = lookups();

        release();
        await waitFor(() => events.some(event => event.type === 'completed'), 1000);
        await waitFor(() => lookups() > lookupsWhileHeld, 1000);

        expect(events).toContainEqual(expect.objectContaining({ type: 'completed', jobId: 'job-1' }));
        expect(lookups()).toBeGreaterThan(lookupsWhileHeld);
    } finally {
        release();
        await runner.close({ deadline: 0 });
    }
});

test('dispatch: a completion with global limits unblocks the jobs of its keys, not a probe of all names', async () => {
    const { runner, started, events, probedNames, releasedKeys, release } = runnerWithHeldJobs(true);

    try {
        await runner.start();
        await waitFor(() => started.length === 2, 1000);
        await sleep(50);
        const fullProbes = probedNames.filter(names => names === null).length;

        release();
        await waitFor(() => events.filter(event => event.type === 'completed').length === 2, 1000);
        await waitFor(() => releasedKeys.length > 0, 1000);

        expect(releasedKeys.flat().toSorted()).toStrictEqual(['key-1', 'key-2']);
        expect(probedNames.filter(names => names === null)).toHaveLength(fullProbes);
    } finally {
        release();
        await runner.close({ deadline: 0 });
    }
});

test('dispatch: a retry with spare slots wakes and runs its newly due job', async () => {
    const { runner, lookups, started, events, store, addJob, release } = runnerWithHeldJobs(false, {
        handlerError: new RetryJobError('retry now', { delay: 0 }),
    });

    store.retryJob = async () => {
        addJob('job-retry');

        return true;
    };

    try {
        await runner.start();
        await waitFor(() => lookups() >= 2, 1000);
        release();
        await waitFor(() => started.length === 2, 1000);

        expect(started).toStrictEqual(['job-1', 'job-retry']);
        expect(events).toContainEqual(expect.objectContaining({ type: 'retried', jobId: 'job-1' }));
    } finally {
        release();
        await runner.close({ deadline: 0 });
    }
});

test('dispatch: completion during an awaited claim wakes a refill after that claim fails', async () => {
    const { runner, lookups, started, events, store, addJob, release } = runnerWithHeldJobs(false);
    const claiming = Promise.withResolvers();
    const originalClaim = store.claimDue;
    let claimStarted = false;

    try {
        await runner.start();
        await waitFor(() => lookups() >= 2, 1000);
        addJob('job-2');
        store.claimDue = async () => {
            claimStarted = true;
            await claiming.promise;

            return { jobs: [], next: [], limited: [] };
        };
        runner.wakeLanes(['ping']);
        await waitFor(() => claimStarted, 1000);

        expect(claimStarted).toBe(true);
        expect(runner.canStartNow('ping')).toBe(true);

        release();
        await waitFor(() => events.some(event => event.type === 'completed'), 1000);
        // The rejected claim would otherwise make dispatch sleep for its 1 s error backoff.
        store.claimDue = originalClaim;
        claiming.reject(new Error('claim connection lost'));
        await waitFor(() => started.length === 2, 300);

        expect(started).toStrictEqual(['job-1', 'job-2']);
        expect(events).toContainEqual(expect.objectContaining({ type: 'error', operation: 'dispatch' }));
    } finally {
        store.claimDue = originalClaim;
        claiming.resolve(undefined);
        release();
        await runner.close({ deadline: 0 });
    }
});

const LEASE_TIMINGS = { leaseMs: 800, renewIntervalMs: 200, recoveryIntervalMs: 60_000 };

/**
 * @typedef {object} LeasedRunner
 * @property {import('./runner.js').Runner} runner
 * @property {import('./types.js').SqlaneEvent[]} events
 * @property {() => number} claimedAt When the job was claimed: its lease ends `leaseMs` after.
 * @property {{ reason: unknown, at: number }[]} aborts The aborts of the handler's signal.
 * @property {() => number} renewCalls The calls of store.renewLeases().
 * @property {() => number} renewErrors The `renew_leases` errors reported.
 */

/**
 * A runner that claims one job of `ping`, whose handler runs until its signal aborts, or for `handlerMs`.
 * @param {(jobs: import('./store/store.js').OwnedJob[]) => Promise<Set<string>>} renewLeases
 * @param {{ start?: boolean, handlerMs?: number }} [options] `start: false`: not started, for drain().
 * @returns {Promise<LeasedRunner>}
 */
async function runnerWithLease(renewLeases, { start = true, handlerMs } = {}) {
    const registry = createRegistry({ defaultTimeoutMs: null });
    /** @type {import('./types.js').SqlaneEvent[]} */
    const events = [];
    /** @type {{ reason: unknown, at: number }[]} */
    const aborts = [];
    let claimedAt = 0;
    let renewCalls = 0;
    let due = true;
    const job = {
        id: 'job-1',
        lane: 'ping',
        limits: [],
        rateLimits: [],
        attempts: 0,
        maxAttempts: 3,
        stalls: 0,
        maxStalls: 2,
        enqueuedAt: new Date(),
        waitedMs: 0, runAt: new Date(0), startedAt: new Date(0),
        lockToken: 'token-1',
        fairGroup: null,
        replyLane: null,
        payload: { found: true, payload: null },
    };
    const store = /** @type {import('./store/store.js').Store} */ (/** @type {unknown} */ ({
        probe: async () => (due ? [{ name: 'ping', delayMs: 0 }] : []),
        claimDue: async () => {
            const claimed = due ? [job] : [];

            due = false;

            return { jobs: claimed, next: [] };
        },
        renewLeases: (/** @type {import('./store/store.js').OwnedJob[]} */ jobs) => {
            renewCalls++;

            return renewLeases(jobs);
        },
        releaseJob: async () => true,
        completeJobs: async (/** @type {unknown[]} */ jobs) => ({ changed: jobs.length, replies: new Map() }),
        findRecoveryWork: async () => NO_RECOVERY_WORK,
    }));

    addLane(registry, 'ping', ({ signal }) => new Promise((resolve) => {
        signal.addEventListener('abort', () => {
            aborts.push({ reason: signal.reason, at: Date.now() });
            resolve(undefined);
        }, { once: true });

        if (handlerMs !== undefined) {
            setTimeout(resolve, handlerMs);
        }
    }));

    const runner = createRunner({
        store,
        registry,
        localMaxConcurrency: 10,
        defaults: resolveDefaults(),
        cleanup: false,
        logger: undefined,
        onEvent: (event) => {
            if (event.type === 'claimed') {
                claimedAt = Date.now();
            }

            events.push(event);
        },
        hintChannel: createHintChannel({ hint: null, channel: 'c', reportError: () => {} }),
        hintsAfterCommit: false,
        timings: LEASE_TIMINGS,
    });

    if (start) {
        await runner.start();
    }

    return {
        runner,
        events,
        claimedAt: () => claimedAt,
        aborts,
        renewCalls: () => renewCalls,
        renewErrors: () => events.filter(event => event.type === 'error' && event.operation === 'renew_leases').length,
    };
}

/**
 * A renewal of the leases that fails the given times, then renews all.
 * @param {number} failures
 * @returns {(jobs: import('./store/store.js').OwnedJob[]) => Promise<Set<string>>}
 */
function failingFirst(failures) {
    let left = failures;

    return async (jobs) => {
        if (left > 0) {
            left--;

            throw new Error('connection reset');
        }

        return new Set(jobs.map(job => job.id));
    };
}

/**
 * @param {() => boolean} condition
 * @param {number} timeoutMs
 * @returns {Promise<void>}
 */
async function waitFor(condition, timeoutMs) {
    const until = Date.now() + timeoutMs;

    while (!condition() && Date.now() < until) {
        // oxlint-disable-next-line no-await-in-loop -- a poll
        await sleep(5);
    }
}

test.each([
    {
        renewal: 'rejects',
        renewLeases: async () => {
            throw new Error('pool exhausted');
        },
        minCalls: 2,
        maxCalls: Infinity,
    },
    // Not started again while it hangs
    { renewal: 'never settles', renewLeases: () => new Promise(() => {}), minCalls: 1, maxCalls: 1 },
])('lease: a renewal that $renewal aborts the handler before the lease ends', async ({
    renewLeases,
    minCalls,
    maxCalls,
}) => {
    const { runner, events, claimedAt, aborts, renewCalls, renewErrors } = await runnerWithLease(
        /** @type {() => Promise<Set<string>>} */ (renewLeases),
    );

    await waitFor(() => aborts.length > 0, 2 * LEASE_TIMINGS.leaseMs);
    // More renewals: the lease is lost once
    await sleep(2 * LEASE_TIMINGS.renewIntervalMs);
    await runner.close({ deadline: 0 });

    expect(aborts).toHaveLength(1);
    expect(aborts[0].reason).toBeInstanceOf(LeaseLostError);
    expect(aborts[0].at).toBeLessThan(claimedAt() + LEASE_TIMINGS.leaseMs);
    // Lost `renewIntervalMs` before the lease ends, not sooner
    expect(aborts[0].at)
        .toBeGreaterThanOrEqual(claimedAt() + LEASE_TIMINGS.leaseMs - LEASE_TIMINGS.renewIntervalMs - 5);
    expect(events.filter(event => event.type === 'lease_lost')).toMatchObject([{ type: 'lease_lost', jobId: 'job-1' }]);
    // Each failed renewal is reported
    expect(renewErrors()).toBe(renewCalls());
    expect(renewCalls()).toBeGreaterThanOrEqual(minCalls);
    expect(renewCalls()).toBeLessThanOrEqual(maxCalls);
});

test('lease: a renewal that fails once, then succeeds in time, keeps the job', async () => {
    const { runner, events, claimedAt, aborts, renewErrors } = await runnerWithLease(failingFirst(1));

    await waitFor(() => claimedAt() > 0, 1000);
    // Past the end of the first lease
    await sleep(LEASE_TIMINGS.leaseMs + (2 * LEASE_TIMINGS.renewIntervalMs));

    expect(aborts).toStrictEqual([]);
    expect(events.filter(event => event.type === 'lease_lost')).toStrictEqual([]);
    expect(renewErrors()).toBe(1);
    await runner.close({ deadline: 0 });
});

test('lease: after a renewal that failed, the next comes after min(5 s, renewIntervalMs / 2), then the interval again',
    async () => {
        /** @type {number[]} */
        const calls = [];
        const renew = failingFirst(1);
        const { runner } = await runnerWithLease(async (jobs) => {
            calls.push(Date.now());

            return renew(jobs);
        });

        await waitFor(() => calls.length >= 3, 2000);
        await runner.close({ deadline: 0 });

        // ±10% of jitter, and the timers' own lateness. A timer can also fire a millisecond early by Date.now() (both
        // count whole milliseconds; seen on Linux): 5 ms of slack below
        expect(calls[1] - calls[0]).toBeGreaterThanOrEqual((0.9 * LEASE_TIMINGS.renewIntervalMs / 2) - 5);
        expect(calls[1] - calls[0]).toBeLessThan(0.9 * LEASE_TIMINGS.renewIntervalMs);
        expect(calls[2] - calls[1]).toBeGreaterThanOrEqual((0.9 * LEASE_TIMINGS.renewIntervalMs) - 5);
    });

/** @returns {(jobs: import('./store/store.js').OwnedJob[]) => Promise<Set<string>>} A renewal that renews all. */
function renewingAll() {
    return failingFirst(0);
}

test('lease: renewed while close() waits for a handler longer than a lease', async () => {
    const { runner, events, claimedAt, aborts, renewCalls } = await runnerWithLease(renewingAll());

    await waitFor(() => claimedAt() > 0, 1000);

    const closed = runner.close({ deadline: 3 * LEASE_TIMINGS.leaseMs });
    const callsAtClose = renewCalls();

    await sleep(2 * LEASE_TIMINGS.leaseMs);

    // Past the end of the first lease: still renewed, not lost
    expect(renewCalls()).toBeGreaterThan(callsAtClose);
    expect(aborts).toStrictEqual([]);
    await closed;
    expect(aborts.map(abort => abort.reason)).toStrictEqual([expect.any(ShutdownError)]);
    expect(events.filter(event => event.type === 'lease_lost')).toStrictEqual([]);
});

test('lease: lost while close() waits, if the renewals fail', async () => {
    const { runner, events, claimedAt, aborts } = await runnerWithLease(async () => {
        throw new Error('pool exhausted');
    });

    await waitFor(() => claimedAt() > 0, 1000);

    const closed = runner.close({ deadline: 3 * LEASE_TIMINGS.leaseMs });

    await waitFor(() => aborts.length > 0, 2 * LEASE_TIMINGS.leaseMs);
    await closed;

    expect(aborts).toHaveLength(1);
    expect(aborts[0].reason).toBeInstanceOf(LeaseLostError);
    expect(aborts[0].at).toBeLessThan(claimedAt() + LEASE_TIMINGS.leaseMs);
    expect(events.filter(event => event.type === 'lease_lost')).toHaveLength(1);
});

test('lease: renewed during drain() for a handler longer than a lease', async () => {
    const { runner, events, aborts, renewCalls } = await runnerWithLease(renewingAll(), {
        start: false,
        handlerMs: 2 * LEASE_TIMINGS.leaseMs,
    });

    await expect(runner.drain()).resolves.toMatchObject({ completed: 1 });
    expect(renewCalls()).toBeGreaterThan(0);
    expect(aborts).toStrictEqual([]);
    expect(events.filter(event => event.type === 'lease_lost')).toStrictEqual([]);
    await runner.close({ deadline: 0 });
});

test('stall recovery: once at start(), not after a first interval', async () => {
    let reads = 0;
    const store = /** @type {import('./store/store.js').Store} */ (/** @type {unknown} */ ({
        probe: async () => [],
        findRecoveryWork: async () => {
            reads++;

            return NO_RECOVERY_WORK;
        },
        sweepSlots: async () => ({ lingers: 0, orphans: 0, unblocked: 0, rateWaits: [] }),
        deleteIdleRateKeys: async () => 0,
    }));
    const registry = createRegistry({ defaultTimeoutMs: null });

    addLane(registry, 'ping', () => {});

    const runner = createRunner({
        store,
        registry,
        localMaxConcurrency: 10,
        defaults: resolveDefaults(),
        cleanup: false,
        logger: undefined,
        onEvent: () => {},
        hintChannel: createHintChannel({ hint: null, channel: 'c', reportError: () => {} }),
        hintsAfterCommit: false,
        timings: { recoveryIntervalMs: 60_000 },
    });

    await runner.start();
    await waitFor(() => reads === 1, 1000);
    await sleep(50);
    await runner.close({ deadline: 0 });

    expect(reads).toBe(1);
});

test('stall recovery at start(), then close() at once: close() waits for its read, and no statement comes after',
    async () => {
        /** @type {string[]} */
        const calls = [];
        const store = /** @type {import('./store/store.js').Store} */ (/** @type {unknown} */ ({
            probe: async () => [],
            findRecoveryWork: async () => {
                calls.push('read');
                await sleep(50);

                return { ...NO_RECOVERY_WORK, lingers: true };
            },
            sweepSlots: async () => {
                calls.push('sweep');

                return { lingers: 0, orphans: 0, unblocked: 0, rateWaits: [] };
            },
            deleteIdleRateKeys: async () => 0,
        }));
        const registry = createRegistry({ defaultTimeoutMs: null });

        addLane(registry, 'ping', () => {});

        const runner = createRunner({
            store,
            registry,
            localMaxConcurrency: 10,
            defaults: resolveDefaults(),
            cleanup: false,
            logger: undefined,
            onEvent: () => {},
            hintChannel: createHintChannel({ hint: null, channel: 'c', reportError: () => {} }),
            hintsAfterCommit: false,
            timings: { recoveryIntervalMs: 60_000 },
        });

        await runner.start();
        await waitFor(() => calls.length === 1, 1000);
        await runner.close();

        const atClose = [...calls];

        await sleep(100);

        expect(atClose).toStrictEqual(['read']);
        expect(calls).toStrictEqual(['read']);
    });

test('stall recovery: the stalled event has the attempt of the run that stalled, and the delay', async () => {
    const event = { type: 'stalled', jobId: 'job-9', lane: 'ping', attempt: 2, delayMs: 7500 };
    const registry = createRegistry({ defaultTimeoutMs: null });
    /** @type {import('./types.js').SqlaneEvent[]} */
    const events = [];
    let stale = [{ id: 'job-9', lane: 'ping' }];
    /** @type {object[]} */
    const recoveries = [];
    const store = /** @type {import('./store/store.js').Store} */ (/** @type {unknown} */ ({
        probe: async () => [],
        findRecoveryWork: async () => {
            const found = stale;

            stale = [];

            return { ...NO_RECOVERY_WORK, stale: found };
        },
        recoverStaleJob: async (/** @type {string} */ _, /** @type {object} */ params) => {
            recoveries.push(params);

            return { result: 'released', attempt: 2, delayMs: 7500 };
        },
        sweepSlots: async () => ({ lingers: 0, orphans: 0, unblocked: 0, rateWaits: [] }),
        deleteIdleRateKeys: async () => 0,
    }));

    addLane(registry, 'ping', () => {});

    const runner = createRunner({
        store,
        registry,
        localMaxConcurrency: 10,
        defaults: resolveDefaults(),
        cleanup: false,
        logger: undefined,
        onEvent: e => events.push(e),
        hintChannel: createHintChannel({ hint: null, channel: 'c', reportError: () => {} }),
        hintsAfterCommit: false,
        timings: { recoveryIntervalMs: 20 },
    });

    await runner.start();
    await waitFor(() => events.some(e => e.type === event.type), 1000);
    await runner.close({ deadline: 0 });
    expect(events.filter(e => e.type === event.type)).toMatchObject([event]);
    // A test that sets the recovery interval keeps the stall delay and the lease of the defaults
    expect(recoveries).toStrictEqual([{ leaseMs: 240_000, stallDelayMs: 30_000 }]);
});

test.each([
    { label: 'no work', work: NO_RECOVERY_WORK, deletes: 0, folds: 0 },
    { label: 'idle rate keys', work: { ...NO_RECOVERY_WORK, idleRateKeys: true }, deletes: 1, folds: 0 },
    { label: 'stored job ends', work: { ...NO_RECOVERY_WORK, jobEnds: true }, deletes: 0, folds: 1 },
])('stall recovery with $label: the sweep gets the parts of the read, the idle rate keys go and the stored job ends '
    + 'fold if any', async ({ work, deletes, folds }) => {
    const registry = createRegistry({ defaultTimeoutMs: null });
    /** @type {unknown[]} */
    const sweeps = [];
    let deleted = 0;
    let folded = 0;
    const store = /** @type {import('./store/store.js').Store} */ (/** @type {unknown} */ ({
        probe: async () => [],
        findRecoveryWork: async () => work,
        sweepSlots: async (/** @type {number} */ _limit, /** @type {unknown} */ parts) => {
            sweeps.push(parts);

            return { lingers: 0, orphans: 0, unblocked: 0, rateWaits: [] };
        },
        deleteIdleRateKeys: async () => {
            deleted++;

            return 0;
        },
        foldEnds: async () => {
            folded++;

            return { folded: 1, waiting: 0, last: null };
        },
        deleteOrphanEnds: async () => 0,
    }));

    addLane(registry, 'ping', () => {});

    const runner = createRunner({
        store,
        registry,
        localMaxConcurrency: 10,
        defaults: resolveDefaults(),
        cleanup: false,
        logger: undefined,
        onEvent: () => {},
        hintChannel: createHintChannel({ hint: null, channel: 'c', reportError: () => {} }),
        hintsAfterCommit: false,
        timings: { recoveryIntervalMs: 20 },
    });

    await runner.start();
    // A second run: the first one ended
    await waitFor(() => sweeps.length > 1, 1000);
    await runner.close({ deadline: 0 });
    expect(sweeps[0]).toBe(work);
    expect(Math.min(deleted, 1)).toBe(deletes);
    expect(Math.min(folded, 1)).toBe(folds);
});

test.each([
    { label: 'with', hasLimitTurns: true, batches: [1000, 1000] },
    { label: 'without', hasLimitTurns: false, batches: [] },
])('the cleanup $label 0015_limit_turns: the idle rows of the turns, batch after batch', async ({ hasLimitTurns, batches }) => {
    const registry = createRegistry({ defaultTimeoutMs: null });
    const left = [1000, 3, ...Array.from({ length: 50 }, () => 0)];
    /** @type {number[]} */
    const deletes = [];
    let cleanups = 0;
    const store = /** @type {import('./store/store.js').Store} */ (/** @type {unknown} */ ({
        probe: async () => [],
        findRecoveryWork: async () => NO_RECOVERY_WORK,
        sweepSlots: async () => ({ lingers: 0, orphans: 0, unblocked: 0, rateWaits: [] }),
        deleteExpiredJobs: async () => {
            cleanups++;

            return 0;
        },
        deleteIdleTurns: async (/** @type {number} */ limit) => {
            deletes.push(limit);

            return Number(left.shift());
        },
    }));

    addLane(registry, 'ping', () => {});

    const runner = createRunner({
        store,
        registry,
        localMaxConcurrency: 10,
        defaults: resolveDefaults(),
        cleanup: true,
        hasLimitTurns: () => hasLimitTurns,
        logger: undefined,
        onEvent: () => {},
        hintChannel: createHintChannel({ hint: null, channel: 'c', reportError: () => {} }),
        hintsAfterCommit: false,
        timings: { cleanupIntervalMs: 20 },
    });

    await runner.start();
    // A second run: the first one ended
    await waitFor(() => cleanups > 1, 1000);
    await runner.close({ deadline: 0 });
    expect(deletes.slice(0, 2)).toStrictEqual(batches);
});

/**
 * A batch of the fold whose rows are all held: two full batches, then the last one.
 * @param {number} limit
 * @param {{ lane: string, key: string } | null} after
 * @returns {{ folded: number, waiting: number, last: { lane: string, key: string } | null }}
 */
function heldBatch(limit, after) {
    const batch = after ? Number(after.key) + 1 : 0;

    return { folded: 0, waiting: limit, last: batch < 2 ? { lane: 'l', key: String(batch) } : null };
}

test('stored job ends whose rows are held: one pass over the schedules, each batch after the last, then a fold '
    + 'again in foldEndsMs; no tight loop', async () => {
    const registry = createRegistry({ defaultTimeoutMs: null });
    /** @type {({ lane: string, key: string } | null)[]} */
    const afters = [];
    let orphanDeletes = 0;
    let recoveries = 0;
    const store = /** @type {import('./store/store.js').Store} */ (/** @type {unknown} */ ({
        probe: async () => [],
        // Stored ends at the first recovery only
        findRecoveryWork: async () => ({ ...NO_RECOVERY_WORK, jobEnds: recoveries++ === 0 }),
        sweepSlots: async () => ({ lingers: 0, orphans: 0, unblocked: 0, rateWaits: [] }),
        foldEnds: async (/** @type {number} */ limit, /** @type {{ lane: string, key: string } | null} */ after) => {
            afters.push(after);

            return heldBatch(limit, after);
        },
        deleteOrphanEnds: async () => {
            orphanDeletes++;

            return 0;
        },
    }));

    addLane(registry, 'ping', () => {});

    const runner = createRunner({
        store,
        registry,
        localMaxConcurrency: 10,
        defaults: resolveDefaults(),
        cleanup: false,
        logger: undefined,
        onEvent: () => {},
        hintChannel: createHintChannel({ hint: null, channel: 'c', reportError: () => {} }),
        hintsAfterCommit: false,
        timings: { recoveryIntervalMs: 20, foldEndsMs: 300 },
    });

    await runner.start();
    await waitFor(() => afters.length >= 3, 1000);
    // The pass of the recovery: 3 batches; nothing more before foldEndsMs
    await sleep(100);
    expect(afters).toStrictEqual([null, { lane: 'l', key: '0' }, { lane: 'l', key: '1' }]);
    expect(orphanDeletes).toBe(1);
    // The held rows: one more pass, in foldEndsMs
    await waitFor(() => afters.length >= 6, 1000);
    await runner.close({ deadline: 0 });
    expect(afters.length).toBeLessThanOrEqual(9);
});

/** A log function that drops its message. */
function ignore() {}

test.each([
    { label: 'a deadline that is not a duration', options: { deadline: 'soon' } },
    { label: 'unordered deadline units', options: { deadline: '1ms 1s' } },
    { label: 'an unknown mode', options: { mode: 'kill' } },
    { label: 'an exitsBy before the deadline', options: { deadline: 0, exitsBy: -1 } },
    { label: 'an exitsBy that is not a duration', options: { exitsBy: 'later' } },
])('close(): $label logs a warning, and close() still closes', async ({ options }) => {
    /** @type {string[]} */
    const warnings = [];
    const registry = createRegistry({ defaultTimeoutMs: null });
    const store = /** @type {import('./store/store.js').Store} */ (/** @type {unknown} */ ({ probe: async () => [] }));
    addLane(registry, 'ping', () => {});

    const runner = createRunner({
        store,
        registry,
        localMaxConcurrency: 10,
        defaults: resolveDefaults(),
        cleanup: false,
        logger: {
            debug: ignore,
            info: ignore,
            error: ignore,
            warn: (_object, message) => warnings.push(String(message)),
        },
        onEvent: () => {},
        hintChannel: createHintChannel({ hint: null, channel: 'c', reportError: () => {} }),
        hintsAfterCommit: false,
    });

    await runner.start();
    // A shutdown always releases its jobs: no rejection because of the options
    await expect(runner.close(/** @type {any} */ ({ deadline: 0, ...options }))).resolves.toBeUndefined();
    expect(runner.isClosed()).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^sqlane: close\(\) got .+: the default is used$/u);
});

/**
 * @param {string} name
 * @returns {import('./store/store.js').StartableJob} A due job of the name.
 */
function dueJobOf(name) {
    return {
        id: name,
        lane: name,
        limits: [],
        rateLimits: [],
        attempts: 0,
        maxAttempts: 1,
        stalls: 0,
        maxStalls: 2,
        enqueuedAt: new Date(),
        waitedMs: 0, runAt: new Date(0), startedAt: new Date(0),
        lockToken: `token-${name}`,
        fairGroup: null,
        replyLane: null,
        payload: { found: true, payload: null },
    };
}

/**
 * A store with one due job per name. A claim takes the jobs of the requested names up to the free process slots; a
 * full claim does not read the next due times, as the real ones.
 * @param {string[]} names
 * @returns {{ store: import('./store/store.js').Store, requestSizes: number[] }}
 */
function storeOfDueNames(names) {
    const pending = new Set(names);
    /** @type {number[]} */
    const requestSizes = [];
    /**
     * @param {import('./store/store.js').DueRequest[]} requests
     * @returns {import('./store/store.js').ProbeRow[]} The requested names that still have a due job.
     */
    const stillDue = requests => requests
        .filter(request => pending.has(request.name))
        .map(request => ({ name: request.name, delayMs: -1 }));
    const store = /** @type {import('./store/store.js').Store} */ (/** @type {unknown} */ ({
        probe: async () => [...pending].map(name => ({ name, delayMs: -1 })),
        claimDue: async (/** @type {import('./store/store.js').ClaimDueParams} */ { requests, free: processMax }) => {
            requestSizes.push(requests.length);

            const jobs = stillDue(requests).slice(0, processMax).map(row => dueJobOf(row.name));

            for (const job of jobs) {
                pending.delete(job.lane);
            }

            return { jobs, next: jobs.length >= processMax ? null : stillDue(requests) };
        },
        completeJobs: async (/** @type {unknown[]} */ jobs) => ({ changed: jobs.length, replies: new Map() }),
        renewLeases: async (/** @type {import('./store/store.js').OwnedJob[]} */ jobs) => (
            new Set(jobs.map(job => job.id))
        ),
        findRecoveryWork: async () => NO_RECOVERY_WORK,
    }));

    return { store, requestSizes };
}

test('dispatch: many due names take turns, a claim requests at most 4 names per free slot', async () => {
    const registry = createRegistry({ defaultTimeoutMs: null });
    const names = Array.from({ length: 50 }, (_, index) => `name_${index}`);
    const { store, requestSizes } = storeOfDueNames(names);
    /** @type {string[]} */
    const ran = [];

    for (const name of names) {
        addLane(registry, name, () => {
            ran.push(name);
        });
    }

    const runner = createRunner({
        store,
        registry,
        localMaxConcurrency: 2,
        defaults: resolveDefaults(),
        cleanup: false,
        logger: undefined,
        onEvent: undefined,
        hintChannel: createHintChannel({ hint: null, channel: 'c', reportError: () => {} }),
        hintsAfterCommit: false,
        timings: { pollIntervalMs: 60_000 },
    });

    try {
        await runner.start();
        await waitFor(() => ran.length === names.length, 3000);

        expect(ran.toSorted()).toStrictEqual(names.toSorted());
        expect(Math.max(...requestSizes)).toBeLessThanOrEqual(8);
    } finally {
        await runner.close({ deadline: 0 });
    }
});

/**
 * A store with due jobs of `busy` without end, and lanes that are due but whose rows other processes hold: a claim
 * locks none of them. A claim that is not full reads every requested lane as due again.
 * @param {string[]} held
 * @returns {{ store: import('./store/store.js').Store, claims: Record<string, number>[], started: () => number }}
 *     `claims`: the maxJobs of the requests of each claim.
 */
function storeOfBusyAndHeld(held) {
    /** @type {Record<string, number>[]} */
    const claims = [];
    let started = 0;
    const store = /** @type {import('./store/store.js').Store} */ (/** @type {unknown} */ ({
        probe: async () => ['busy', ...held].map(name => ({ name, delayMs: -1 })),
        claimDue: async (/** @type {import('./store/store.js').ClaimDueParams} */ { requests, free }) => {
            claims.push(Object.fromEntries(requests.map(request => [request.name, request.maxJobs])));

            const busy = requests.find(request => request.name === 'busy');
            const jobs = Array.from({ length: Math.min(busy?.maxJobs ?? 0, free) }, () => ({
                ...dueJobOf('busy'), id: `busy_${++started}`,
            }));

            return {
                jobs,
                next: jobs.length >= free ? null : requests.map(request => ({ name: request.name, delayMs: -1 })),
            };
        },
        completeJobs: async (/** @type {unknown[]} */ jobs) => ({ changed: jobs.length, replies: new Map() }),
        renewLeases: async (/** @type {import('./store/store.js').OwnedJob[]} */ jobs) => (
            new Set(jobs.map(job => job.id))
        ),
        findRecoveryWork: async () => NO_RECOVERY_WORK,
    }));

    return { store, claims, started: () => started };
}

test('dispatch: a lane that used up its cap while the others gave no rows gets the rest in the same turn', async () => {
    const registry = createRegistry({ defaultTimeoutMs: null });
    // Due, but other processes hold their rows: a claim locks none of them
    const held = Array.from({ length: 9 }, (_, index) => `held_${index}`);
    const { store, claims, started } = storeOfBusyAndHeld(held);
    /** @type {PromiseWithResolvers<void>} */
    const release = Promise.withResolvers();

    addLane(registry, 'busy', () => release.promise);

    for (const name of held) {
        addLane(registry, name, () => {});
    }

    const runner = createRunner({
        store,
        registry,
        localMaxConcurrency: 10,
        defaults: resolveDefaults(),
        cleanup: false,
        logger: undefined,
        onEvent: undefined,
        hintChannel: createHintChannel({ hint: null, channel: 'c', reportError: () => {} }),
        hintsAfterCommit: false,
        timings: { pollIntervalMs: 60_000 },
    });

    try {
        await runner.start();
        await waitFor(() => started() >= 10, 3000);

        // A share of 1 of the 10 slots: a cap of 2. Then a 2nd round, busy alone: the 8 slots left, not a job per claim
        expect(claims.slice(0, 2)).toStrictEqual([expect.objectContaining({ busy: 2 }), { busy: 8 }]);
        expect(started()).toBe(10);
    } finally {
        release.resolve();
        await runner.close({ deadline: 0 });
    }
});

test('the handler gets the schedule of a job of a schedule as job.schedule; null for other jobs', async () => {
    const registry = createRegistry({ defaultTimeoutMs: null });
    const ids = { report: 'report:schedule:tenant:42:2026-11-11T02:00:00.000Z', ping: 'ping:my-id' };
    const { store } = storeOfDueNames(['report', 'ping']);
    const claimDue = store.claimDue;
    /** @type {Record<string, import('./types.js').JobSchedule | null>} */
    const seen = {};

    store.claimDue = async (params) => {
        const result = await claimDue(params);

        for (const job of result.jobs) {
            job.id = ids[/** @type {'report' | 'ping'} */ (job.lane)];
        }

        return result;
    };

    for (const name of ['report', 'ping']) {
        addLane(registry, name, ({ job }) => {
            seen[job.lane] = job.schedule;
        });
    }

    const runner = createRunner({
        store,
        registry,
        localMaxConcurrency: 2,
        defaults: resolveDefaults(),
        cleanup: false,
        logger: undefined,
        onEvent: undefined,
        hintChannel: createHintChannel({ hint: null, channel: 'c', reportError: () => {} }),
        hintsAfterCommit: false,
        timings: { pollIntervalMs: 60_000 },
    });

    try {
        await runner.start();
        await waitFor(() => Object.keys(seen).length === 2, 3000);

        expect(seen).toStrictEqual({
            report: { key: 'tenant:42', scheduledAt: new Date('2026-11-11T02:00:00.000Z'), addedBy: 'scheduled_time' },
            ping: null,
        });
    } finally {
        await runner.close({ deadline: 0 });
    }
});

/**
 * A runner over a store that records its calls: one plain name and one name with global limits, each with due jobs.
 * @param {{ maxConcurrency?: number, names?: number, pointer?: number }} [options] `pointer`: where the ties start.
 * @returns {{ runner: import('./runner.js').Runner, calls: string[], requested: string[][] }}
 */
function recordingRunner({ maxConcurrency = 4, names = 2, pointer = 0 } = {}) {
    const registry = createRegistry({ defaultTimeoutMs: null });
    /** @type {string[]} */
    const calls = [];
    /** @type {string[][]} */
    const requested = [];
    const store = /** @type {import('./store/store.js').Store} */ (/** @type {unknown} */ ({
        probe: async (/** @type {string[] | null} */ probed) => {
            calls.push('probe');

            return (probed ?? registry.entries().map(entry => entry.name)).map(name => ({ name, delayMs: -1 }));
        },
        findCandidates: async () => {
            calls.push('findCandidates');

            return { startable: [{ id: 'keyed-1', lane: 'keyed', runAtMs: 0 }], full: [] };
        },
        claimDue: async (/** @type {import('./store/store.js').ClaimDueParams} */ { requests }) => {
            calls.push('claimDue');
            requested.push(requests.map(request => request.name));

            return { jobs: [], next: [], limited: [] };
        },
        claim: async () => {
            calls.push('claim');

            return { jobs: [], blockedKeys: [], blockedLanes: [], rateWaits: [] };
        },
        findRecoveryWork: async () => NO_RECOVERY_WORK,
        renewLeases: async () => new Set(),
    }));

    addLane(registry, defineLane({ name: 'keyed', globalConcurrencyLimits: () => [], timeout: '1m' }), () => {});

    for (let index = 0; index < names - 1; index++) {
        addLane(registry, `plain_${index}`, () => {});
    }

    const runner = createRunner({
        store,
        registry,
        localMaxConcurrency: maxConcurrency,
        defaults: resolveDefaults(),
        cleanup: false,
        logger: undefined,
        onEvent: undefined,
        hintChannel: createHintChannel({ hint: null, channel: 'c', reportError: () => {} }),
        hintsAfterCommit: false,
        timings: { pollIntervalMs: 60_000 },
        random: () => pointer / names,
    });

    return { runner, calls, requested };
}

test('fair share: findCandidates runs once per dispatch, before the claim of the plain names', async () => {
    const { runner, calls } = recordingRunner();

    try {
        await runner.start();
        await waitFor(() => calls.includes('claim'), 1000);

        expect(calls.slice(0, 4)).toStrictEqual(['probe', 'findCandidates', 'claimDue', 'claim']);
    } finally {
        await runner.close({ deadline: 0 });
    }
});

test('fair share: a claim requests at most 4 names per free slot, the furthest under their share first', async () => {
    // The ties start at plain_4: the plan gives the slot to the plain names
    const { runner, requested } = recordingRunner({ maxConcurrency: 1, names: 10, pointer: 5 });

    try {
        await runner.start();
        await waitFor(() => requested.length > 0, 1000);

        // 1 free slot: 4 names, from the pointer; the keyed one is claimed apart
        expect(requested[0]).toStrictEqual(['plain_4', 'plain_5', 'plain_6', 'plain_7']);
    } finally {
        await runner.close({ deadline: 0 });
    }
});

/**
 * A started runner over a store whose due jobs never run out: the test's handlers hold them. A plain name and a name
 * with global limits in one local limit, and a name without limits.
 * @param {{ maxConcurrency?: number, random?: () => number, groupCap?: number }} [options]
 * @returns {{ runner: import('./runner.js').Runner, registry: import('./registry.js').Registry,
 *     claims: import('./store/store.js').ClaimDueParams[], release: () => void }}
 */
function groupRunner({ maxConcurrency = 4, random = () => 0, groupCap = 2 } = {}) {
    const registry = createRegistry({ defaultTimeoutMs: null });
    const pair = defineConcurrencyLimit({ name: 'pair', max: groupCap });
    /** @type {import('./store/store.js').ClaimDueParams[]} */
    const claims = [];
    /** @type {(() => void)[]} */
    const held = [];
    let id = 0;
    /**
     * @param {string} name
     * @returns {import('./store/store.js').StartableJob}
     */
    const jobOf = (name) => {
        id++;

        return {
            id: `${name}-${id}`, lane: name, attempts: 0, maxAttempts: 1, stalls: 0, maxStalls: 1,
            enqueuedAt: new Date(0), waitedMs: 0, runAt: new Date(0), startedAt: new Date(0), limits: name === 'keyed' ? [{ key: `k${id}`, max: 1 }] : [],
            rateLimits: [],
            lockToken: 't',
            fairGroup: null,
            replyLane: null,
            payload: { found: true, payload: {} },
        };
    };
    const store = /** @type {import('./store/store.js').Store} */ (/** @type {unknown} */ ({
        probe: async (/** @type {string[] | null} */ names) => (names ?? registry.entries().map(entry => entry.name))
            .map(name => ({ name, delayMs: -1 })),
        findCandidates: async (/** @type {Map<string, number>} */ limits) => ({
            startable: Array.from(
                { length: limits.get('keyed') ?? 0 },
                (_, index) => ({ id: `c${index}`, lane: 'keyed', runAtMs: 0 }),
            ),
            full: [],
        }),
        claimDue: async (/** @type {import('./store/store.js').ClaimDueParams} */ params) => {
            const { choose: _choose, ...copied } = params;

            claims.push(/** @type {import('./store/store.js').ClaimDueParams} */ (structuredClone(copied)));

            // As PostgreSQL: one row per request, in the order of the ties, within the rooms
            const jobs = params.requests.toSorted((a, b) => a.tie - b.tie).slice(0, params.free)
                .filter((request) => {
                    const fits = request.limits.every(limit => params.limitRooms[limit] > 0);

                    for (const limit of fits ? request.limits : []) {
                        params.limitRooms[limit]--;
                    }

                    return fits;
                })
                .map(request => jobOf(request.name));

            return { jobs, next: [], unpicked: [], limited: [] };
        },
        claim: async (/** @type {import('./store/store.js').ClaimParams} */ { candidateIds, pick }) => ({
            jobs: pick(candidateIds.map(() => jobOf('keyed')), new Map(), new Map()),
            blockedKeys: [],
            blockedLanes: [],
            rateWaits: [],
        }),
        unblock: async () => [],
        readPayloads: async (/** @type {string[]} */ ids) => new Map(ids.map(jobId => [jobId, {}])),
        completeJobs: async (/** @type {unknown[]} */ jobs) => ({ changed: jobs.length, replies: new Map() }),
        findRecoveryWork: async () => NO_RECOVERY_WORK,
        renewLeases: async () => new Set(),
        namesWaitingFor: async () => [],
    }));
    const hold = () => new Promise((resolve) => {
        held.push(() => resolve(undefined));
    });

    addLane(registry, 'plain', hold, { localConcurrencyLimits: [pair] });
    addLane(registry, defineLane({ name: 'keyed', globalConcurrencyLimits: () => [], timeout: '1m' }), hold, {
        localConcurrencyLimits: [pair],
    });
    addLane(registry, 'free', hold);

    const runner = createRunner({
        store,
        registry,
        localMaxConcurrency: maxConcurrency,
        defaults: resolveDefaults(),
        cleanup: false,
        logger: undefined,
        onEvent: undefined,
        hintChannel: createHintChannel({ hint: null, channel: 'c', reportError: () => {} }),
        hintsAfterCommit: true,
        timings: { pollIntervalMs: 60_000 },
        random,
    });

    return {
        runner,
        registry,
        claims,
        release: () => {
            for (const resolve of held.splice(0)) {
                resolve();
            }
        },
    };
}

test('fair share: the plain claim leaves the share of the names with global limits in their local limit', async () => {
    const { runner, registry, claims, release } = groupRunner({ maxConcurrency: 4, groupCap: 2 });

    try {
        await runner.start();
        await waitFor(() => claims.length > 0, 1000);

        // The plan: plain, keyed, free, then free or plain... The group's 2 slots: 1 for keyed, 1 for plain
        const request = claims[0].requests.find(({ name }) => name === 'plain');

        expect(request?.maxJobs).toBe(1);
        expect(claims[0].limitRooms).toStrictEqual([1]);
        await waitFor(() => registry.getEntry('keyed')?.running === 1, 1000);
        expect(registry.getEntry('plain')?.running).toBe(1);
    } finally {
        release();
        await runner.close({ deadline: 0 });
    }
});

test('canStartNow: false for a name whose group is full, true for the others', async () => {
    const { runner, registry, release } = groupRunner({ maxConcurrency: 4, groupCap: 2 });

    try {
        expect(runner.canStartNow('free')).toBe(false);
        await runner.start();
        await waitFor(() => registry.getEntry('keyed')?.running === 1, 1000);

        expect(runner.canStartNow('plain')).toBe(false);
        expect(runner.canStartNow('keyed')).toBe(false);
        expect(runner.canStartNow('free')).toBe(true);
        expect(runner.canStartNow('unknown')).toBe(false);
    } finally {
        release();
        await runner.close({ deadline: 0 });
    }
});

test.each([
    { random: 0, ties: { plain: 0, keyed: 1, free: 2 } },
    { random: 0.5, ties: { plain: 2, keyed: 0, free: 1 } },
    { random: 0.99, ties: { plain: 1, keyed: 2, free: 0 } },
])('fair share: the tie pointer starts at floor(random() × names): $random', async ({ random, ties }) => {
    const { runner, claims, release } = groupRunner({ maxConcurrency: 10, groupCap: 10, random: () => random });

    try {
        await runner.start();
        await waitFor(() => claims.length > 0, 1000);

        // The plain names of the first claim: their tie order is (index − pointer) mod 3
        expect(Object.fromEntries(claims[0].requests.map(request => [request.name, request.tie])))
            .toStrictEqual({ plain: ties.plain, free: ties.free });
    } finally {
        release();
        await runner.close({ deadline: 0 });
    }
});

test('close(): the running counts of the names and of the limits go back to 0', async () => {
    const { runner, registry, release } = groupRunner({ maxConcurrency: 4, groupCap: 2 });

    await runner.start();
    // The store gives one job per requested name
    await waitFor(() => registry.entries().every(entry => entry.running === 1), 1000);
    expect(registry.getEntry('plain')?.limits[0]?.running).toBe(2);

    const closed = runner.close({ deadline: 1000 });

    release();
    await closed;

    expect(registry.entries().map(entry => entry.running)).toStrictEqual([0, 0, 0]);
    expect(registry.getEntry('plain')?.limits[0]?.running).toBe(0);
});

/**
 * A started runner of the name `ping`, always due, whose claims fail as given, then succeed. `trace` records, in order,
 * each claim (`claim`, `claim:ok` for a success), each retry at once (`retry`, its debug log) and each error event
 * (`error`): the tests check its exact prefix, not wall times, so a slow machine cannot change what they see.
 * @param {(Error | null)[]} errors The error of each claim, one after the other (null: it succeeds); the claims after
 *     them succeed.
 * @returns {Promise<{ runner: import('./runner.js').Runner, events: import('./types.js').SqlaneEvent[],
 *     claimTimes: number[], trace: string[],
 *     logger: Record<'debug' | 'info' | 'warn' | 'error', import('vitest').Mock> }>}
 */
async function runnerWithClaims(errors) {
    const registry = createRegistry({ defaultTimeoutMs: null });
    /** @type {import('./types.js').SqlaneEvent[]} */
    const events = [];
    /** @type {number[]} */
    const claimTimes = [];
    /** @type {string[]} */
    const trace = [];
    const logger = { debug: vi.fn(() => trace.push('retry')), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const store = /** @type {import('./store/store.js').Store} */ (/** @type {unknown} */ ({
        probe: async () => [{ name: 'ping', delayMs: 0 }],
        // The recovery timer: its first run comes at recoveryIntervalMs × Math.random(), so at times during the test
        findRecoveryWork: async () => NO_RECOVERY_WORK,
        sweepSlots: async () => ({ lingers: 0, orphans: 0, unblocked: 0, rateWaits: [] }),
        deleteIdleRateKeys: async () => 0,
        claimDue: async () => {
            const error = errors[claimTimes.length] ?? null;

            claimTimes.push(Date.now());
            trace.push(error ? 'claim' : 'claim:ok');

            if (error) {
                throw error;
            }

            // Due again at the next full probe
            return { jobs: [], next: [{ name: 'ping', delayMs: 60_000 }] };
        },
    }));

    addLane(registry, 'ping', () => {});

    const runner = createRunner({
        store,
        registry,
        localMaxConcurrency: 10,
        defaults: resolveDefaults(),
        cleanup: false,
        logger,
        onEvent: (event) => {
            events.push(event);

            if (event.type === 'error') {
                trace.push('error');
            }
        },
        hintChannel: createHintChannel({ hint: null, channel: 'c', reportError: () => {} }),
        hintsAfterCommit: false,
        timings: { pollIntervalMs: 300 },
    });

    await runner.start();

    return { runner, events, claimTimes, trace, logger };
}

/**
 * Waits for the n-th successful claim.
 * @param {string[]} trace
 * @param {number} count
 * @returns {Promise<void>}
 */
async function successfulClaims(trace, count) {
    await waitFor(() => trace.filter(entry => entry === 'claim:ok').length >= count, 10_000);
}

const checkRead = () => Object.assign(new Error('Record has changed since last read'), {
    code: 'ER_CHECKREAD',
    errno: 1020,
});
const deadlock = () => Object.assign(new Error('Deadlock found when trying to get lock'), { errno: 1213 });
/** Three transient errors and a retry at once after each, then the claim that succeeds */
const RETRIED_THREE_TIMES = ['claim', 'retry', 'claim', 'retry', 'claim', 'retry'];

test('dispatch: a transient error is retried at once, logged at debug, with no error event', async () => {
    const { runner, events, trace, logger } = await runnerWithClaims([checkRead(), deadlock(), checkRead()]);

    try {
        await successfulClaims(trace, 1);

        // Three retries, no error event (a back-off comes only after one)
        expect(trace.slice(0, 7)).toStrictEqual([...RETRIED_THREE_TIMES, 'claim:ok']);
        expect(events.filter(event => event.type === 'error')).toStrictEqual([]);
        expect(logger.debug).toHaveBeenCalledTimes(3);
        expect(logger.debug).toHaveBeenLastCalledWith(
            expect.objectContaining({ err: expect.any(Error), operation: 'dispatch', retry: 3 }),
            expect.any(String),
        );
        expect(logger.error).not.toHaveBeenCalled();
    } finally {
        await runner.close({ deadline: 0 });
    }
});

test('dispatch: the recovery timer that runs during the retries at once adds no error event', async () => {
    // Every timer's first run at once (interval × Math.random()), the recovery one too, and the jitters at 5 ms
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);

    try {
        const { runner, events, trace } = await runnerWithClaims([checkRead(), deadlock(), checkRead()]);

        try {
            await successfulClaims(trace, 1);

            expect(trace.slice(0, 7)).toStrictEqual([...RETRIED_THREE_TIMES, 'claim:ok']);
            expect(events.filter(event => event.type === 'error')).toStrictEqual([]);
        } finally {
            await runner.close({ deadline: 0 });
        }
    } finally {
        random.mockRestore();
    }
});

test('dispatch: a transient error after 3 retries is reported and backed off, then retried again', async () => {
    const { runner, events, claimTimes, trace } = await runnerWithClaims(Array.from({ length: 8 }, checkRead));

    try {
        await successfulClaims(trace, 1);

        // 1 + 3 retries, the error, the back-off, 1 + 3 retries, the error, the back-off, the claim
        expect(trace.slice(0, 17)).toStrictEqual([
            ...RETRIED_THREE_TIMES, 'claim', 'error',
            ...RETRIED_THREE_TIMES, 'claim', 'error',
            'claim:ok',
        ]);
        // The back-off: min(the poll interval, 1 s); a slow machine only makes it longer
        expect(claimTimes[4] - claimTimes[3]).toBeGreaterThanOrEqual(250);
        expect(claimTimes[8] - claimTimes[7]).toBeGreaterThanOrEqual(250);
        expect(events.filter(event => event.type === 'error')).toMatchObject([
            { operation: 'dispatch', error: { errno: 1020 } },
            { operation: 'dispatch', error: { errno: 1020 } },
        ]);
    } finally {
        await runner.close({ deadline: 0 });
    }
});

test('dispatch: the retries start again after a turn that succeeds', async () => {
    // Three errors, a success, three errors, a success: never four in a row
    const errors = [deadlock(), deadlock(), deadlock()];
    const { runner, events, trace } = await runnerWithClaims([...errors, null, ...errors]);

    try {
        await successfulClaims(trace, 2);

        expect(trace.slice(0, 14)).toStrictEqual([
            ...RETRIED_THREE_TIMES, 'claim:ok',
            ...RETRIED_THREE_TIMES, 'claim:ok',
        ]);
        expect(events.filter(event => event.type === 'error')).toStrictEqual([]);
    } finally {
        await runner.close({ deadline: 0 });
    }
});

test.each([
    ['another error', new Error('syntax error')],
    ['a lock wait timeout', Object.assign(new Error('Lock wait timeout exceeded; try restarting transaction'), {
        code: 'ER_LOCK_WAIT_TIMEOUT',
        errno: 1205,
    })],
])('dispatch: %s is not retried at once: reported and backed off', async (_, error) => {
    const { runner, events, claimTimes, trace, logger } = await runnerWithClaims([error]);

    try {
        await successfulClaims(trace, 1);

        expect(trace.slice(0, 3)).toStrictEqual(['claim', 'error', 'claim:ok']);
        expect(claimTimes[1] - claimTimes[0]).toBeGreaterThanOrEqual(250);
        expect(events.filter(event => event.type === 'error')).toMatchObject([{ operation: 'dispatch', error }]);
        expect(logger.debug).not.toHaveBeenCalled();
    } finally {
        await runner.close({ deadline: 0 });
    }
});

/**
 * A runner of the name `tick`, with a global rate limit: its one due job is blocked on `@smooth` by the claim, whose
 * timer is due after `waitMs`. `unblockRates` answers by `unblock`.
 * @param {{
 *     waitMs: number,
 *     unblock?: (keys: string[], floors: Map<string, number> | undefined) => Promise<{
 *         lanes: string[],
 *         waits: { key: string, delayMs: number, debtUs: number | null, left: boolean }[],
 *     }>,
 * }} options
 * @returns {{
 *     runner: import('./runner.js').Runner,
 *     unblocks: { keys: string[], floors: Map<string, number> | undefined }[],
 * }}
 */
function runnerWithRateKey({ waitMs, unblock = async () => ({ lanes: [], waits: [] }) }) {
    const registry = createRegistry({ defaultTimeoutMs: null });
    const smooth = defineRateLimit({ name: 'smooth', max: 10, per: '1s' });
    /** @type {{ keys: string[], floors: Map<string, number> | undefined }[]} */
    const unblocks = [];
    let due = true;
    const store = /** @type {import('./store/store.js').Store} */ (/** @type {unknown} */ ({
        probe: async () => (due ? [{ name: 'tick', delayMs: 0 }] : []),
        findCandidates: async () => (due
            ? { startable: [{ id: 'j1', lane: 'tick', runAtMs: 0 }], full: [] }
            : { startable: [], full: [] }),
        claimDue: async () => ({ jobs: [], next: [], unpicked: [], limited: [] }),
        claim: async () => {
            due = false;

            return {
                jobs: [],
                blockedKeys: ['@smooth'],
                roomKeys: [],
                blockedLanes: ['tick'],
                rateWaits: [{ key: '@smooth', delayMs: waitMs }],
            };
        },
        unblockRates: async (/** @type {string[]} */ keys, /** @type {Map<string, number> | undefined} */ floors) => {
            unblocks.push({ keys, floors });

            return unblock(keys, floors);
        },
        findRecoveryWork: async () => NO_RECOVERY_WORK,
        sweepSlots: async () => ({ lingers: 0, orphans: 0, unblocked: 0, rateWaits: [] }),
        deleteIdleRateKeys: async () => 0,
    }));

    addLane(registry, defineLane({ name: 'tick', globalRateLimits: () => [smooth] }), () => {});

    return {
        runner: createRunner({
            store,
            registry,
            localMaxConcurrency: 10,
            defaults: resolveDefaults(),
            cleanup: false,
            logger: undefined,
            onEvent: undefined,
            hintChannel: createHintChannel({ hint: null, channel: 'c', reportError: () => {} }),
            hintsAfterCommit: false,
            timings: { pollIntervalMs: 60_000, recoveryIntervalMs: 60_000 },
        }),
        unblocks,
    };
}

test('rate keys: a timer that fires after drain() returned is kept, and the next drain() unblocks its key', async () => {
    const { runner, unblocks } = runnerWithRateKey({ waitMs: 150 });

    // The key is due after the timeout: drain() leaves it
    await expect(runner.drain({ timeout: '100ms' })).resolves.toStrictEqual({ completed: 0, retried: 0, failed: 0 });
    // It fires while idle
    await sleep(200);
    expect(unblocks).toStrictEqual([]);
    await runner.drain({ timeout: '1s' });
    expect(unblocks.map(each => each.keys)).toStrictEqual([['@smooth']]);
    await runner.close();
});

test('rate keys: the next unblock gets the debt after the jobs that the last one made pending', async () => {
    // A full batch, then a key with nothing left
    const results = [
        { lanes: [], waits: [{ key: '@smooth', delayMs: 0, debtUs: 5_000_000, left: true }] },
        { lanes: [], waits: [] },
    ];
    const { runner, unblocks } = runnerWithRateKey({
        waitMs: 0,
        unblock: async () => /** @type {typeof results[0]} */ (results.shift()),
    });

    await runner.start();
    await waitFor(() => unblocks.length >= 2, 1000);
    expect(unblocks[0].floors).toStrictEqual(new Map());
    expect(unblocks[1].floors?.get('@smooth')).toBeGreaterThan(4_900_000);
    expect(unblocks[1].floors?.get('@smooth')).toBeLessThanOrEqual(5_000_000);
    await sleep(50);
    expect(unblocks).toHaveLength(2);
    await runner.close();
});

test('rate keys: close() waits for an unblock that runs, which arms no timer after it', async () => {
    const unblocking = Promise.withResolvers();
    let settled = false;
    const { runner, unblocks } = runnerWithRateKey({
        waitMs: 0,
        unblock: async () => {
            await unblocking.promise;
            settled = true;

            return { lanes: [], waits: [{ key: '@smooth', delayMs: 20, debtUs: null, left: true }] };
        },
    });

    await runner.start();
    await waitFor(() => unblocks.length === 1, 1000);

    let settledAtClose = false;
    const closing = (async () => {
        await runner.close({ deadline: '5s' });
        settledAtClose = settled;
    })();

    await sleep(200);
    unblocking.resolve(undefined);
    await closing;
    expect(settledAtClose).toBe(true);
    await sleep(50);
    expect(unblocks).toHaveLength(1);
});

test('rate keys: an unblock that leaves no blocked job arms a check of its key; drain() does not wait for it',
    async () => {
        const results = [
            { lanes: [], waits: [{ key: '@smooth', delayMs: 300, debtUs: 100_000, left: false }] },
            { lanes: [], waits: [] },
        ];
        const { runner, unblocks } = runnerWithRateKey({
            waitMs: 0,
            unblock: async () => /** @type {typeof results[0]} */ (results.shift()),
        });
        const startedAt = Date.now();

        await runner.drain({ timeout: '5s' });
        expect(Date.now() - startedAt).toBeLessThan(250);
        expect(unblocks).toHaveLength(1);
        // The check fires while idle: the next start() runs it
        await runner.start();
        await waitFor(() => unblocks.length === 2, 1000);
        expect(unblocks).toHaveLength(2);
        await runner.close();
    });

/**
 * A claimed job of the name, due, with no limits.
 * @param {string} id
 * @param {string} name
 * @returns {import('./store/store.js').StartableJob}
 */
function dueJob(id, name) {
    return {
        id,
        lane: name,
        limits: [],
        rateLimits: [],
        attempts: 0,
        maxAttempts: 3,
        stalls: 0,
        maxStalls: 2,
        enqueuedAt: new Date(),
        waitedMs: 0, runAt: new Date(0), startedAt: new Date(0),
        lockToken: 'token',
        fairGroup: null,
        replyLane: null,
        payload: { found: true, payload: null },
    };
}

/**
 * A runner of the store, with the cap and the poll interval of 60 s.
 * @param {import('./registry.js').Registry} registry
 * @param {Partial<import('./store/store.js').Store>} store
 * @param {number} localMaxConcurrency
 * @param {import('./types.js').SqlaneEvent[]} [events]
 * @returns {import('./runner.js').Runner}
 */
function runnerOf(registry, store, localMaxConcurrency, events = []) {
    return createRunner({
        store: /** @type {import('./store/store.js').Store} */ ({
            completeJobs: async (/** @type {unknown[]} */ jobs) => ({ changed: jobs.length, replies: new Map() }),
            renewLeases: async (/** @type {import('./store/store.js').OwnedJob[]} */ jobs) => (
                new Set(jobs.map(job => job.id))
            ),
            findRecoveryWork: async () => NO_RECOVERY_WORK,
            // The recovery timer: its first run comes at recoveryIntervalMs × Math.random(), at times during a test
            sweepSlots: async () => ({ lingers: 0, orphans: 0, unblocked: 0, rateWaits: [] }),
            deleteIdleRateKeys: async () => 0,
            ...store,
        }),
        registry,
        localMaxConcurrency,
        defaults: resolveDefaults(),
        cleanup: false,
        logger: undefined,
        onEvent: event => events.push(event),
        hintChannel: createHintChannel({ hint: null, channel: 'c', reportError: () => {} }),
        hintsAfterCommit: false,
        timings: { pollIntervalMs: 60_000 },
    });
}

test('dispatch: a probe of more than 100 names that gives the names of the claim too: each name requested once',
    async () => {
        const registry = createRegistry({ defaultTimeoutMs: null });
        const others = Array.from({ length: 150 }, (_, at) => `n${at}`);
        /** @type {string[][]} The names of each claim */
        const claims = [];
        /** @type {(() => void)[]} */
        const holds = [];
        let nextId = 0;
        const runner = runnerOf(registry, {
            // As on MySQL: above 100 names, the probe reads all names. Only `busy` has (endless) due jobs
            probe: async () => [{ name: 'busy', delayMs: 0 }],
            claimDue: async ({ requests, free }) => {
                claims.push(requests.map(request => request.name));

                const jobs = requests.filter(request => request.name === 'busy')
                    .flatMap(request => Array.from({ length: Math.min(request.maxJobs, free) }, () => {
                        nextId++;

                        return dueJob(`job-${nextId}`, 'busy');
                    }));

                // A full claim (each request of `busy` takes the free slots): it stays in the backlog
                return { jobs, next: null, limited: [] };
            },
        }, 4);

        addLane(registry, 'busy', () => new Promise((resolve) => {
            holds.push(() => resolve(undefined));
        }));

        for (const name of others) {
            addLane(registry, name, () => {});
        }

        try {
            await runner.start();
            await waitFor(() => holds.length === 4, 1000);
            // The re-probes of the 150 names: a speculative wake of them all, while the instance is full
            runner.onEnqueued(others);
            await sleep(50);

            // Free slots: the backlog (`busy`) is claimed at once, the 150 names are probed: all names
            for (const release of holds.splice(0, 2)) {
                release();
            }

            await waitFor(() => holds.length === 4, 1000);

            expect(claims.length).toBeGreaterThan(1);
            expect(claims.filter(names => new Set(names).size !== names.length)).toStrictEqual([]);
        } finally {
            for (const release of holds) {
                release();
            }

            await runner.close({ deadline: 0 });
        }
    });

test('a claim that gives one job twice: it runs once, with an error event', async () => {
    const registry = createRegistry({ defaultTimeoutMs: null });
    /** @type {import('./types.js').SqlaneEvent[]} */
    const events = [];
    /** @type {string[]} */
    const started = [];
    // The first probe and the first claim; then none
    const probes = [[{ name: 'ping', delayMs: 0 }]];
    const claims = [[dueJob('job-1', 'ping'), dueJob('job-1', 'ping')]];
    const runner = runnerOf(registry, {
        probe: async () => probes.splice(0, 1).flat(),
        claimDue: async () => ({ jobs: claims.splice(0, 1).flat(), next: [], limited: [] }),
    }, 10, events);

    addLane(registry, 'ping', async ({ job }) => {
        started.push(job.id);
        await sleep(20);
    });

    try {
        await runner.start();
        await waitFor(() => events.some(event => event.type === 'completed'), 1000);
        await sleep(50);

        expect(started).toStrictEqual(['job-1']);
        expect(events.map(event => event.type)).toStrictEqual(['claimed', 'error', 'completed']);
        expect(events[1]).toMatchObject({ operation: 'start_job', error: { message: expect.stringContaining('job-1') } });
    } finally {
        await runner.close({ deadline: 0 });
    }
});

test('a job past its maxStalls fails at its claim, as fatal: no handler, no attempt used, no local quota taken; '
    + 'claimed, then failed', async () => {
    const registry = createRegistry({ defaultTimeoutMs: null });
    const once = defineRateLimit({ name: 'once', max: 1, per: '1h' });
    /** @type {import('./types.js').SqlaneEvent[]} */
    const events = [];
    /** @type {string[]} */
    const started = [];
    /** @type {{ id: string, params: Record<string, unknown> }[]} */
    const fails = [];
    // The stalled job, then a job of the same lane: the stalled one left the quota of the local rate limit
    const claims = [[{ ...dueJob('job-1', 'ping'), attempts: 1, stalls: 3, maxStalls: 2 }], [dueJob('job-2', 'ping')]];
    const failureLane = defineLane({ name: 'ping_failed' });
    const runner = runnerOf(registry, {
        probe: async () => claims.slice(0, 1).map(() => ({ name: 'ping', delayMs: 0 })),
        claimDue: async () => ({ jobs: claims.splice(0, 1).flat(), next: [], limited: [] }),
        failJob: async (job, params) => {
            fails.push({ id: job.id, params });

            return { changed: true, failureResult: null, replyResult: null };
        },
    }, 10, events);

    addLane(registry, defineLane({ name: 'ping', failureLane }), ({ job }) => {
        started.push(job.id);
    }, { localRateLimits: [once] });

    try {
        await expect(runner.drain()).resolves.toStrictEqual({ completed: 1, retried: 0, failed: 1 });
        expect(started).toStrictEqual(['job-2']);
        expect(fails).toMatchObject([{
            id: 'job-1',
            params: { error: { name: 'StalledError' }, attemptUsed: false },
        }]);
        // The failure lane of the definition of this process
        expect(/** @type {any} */ (fails[0].params.failureJob).lane).toBe('ping_failed');
        expect(/** @type {any[]} */ (events).filter(event => event.jobId === 'job-1')).toMatchObject([
            { type: 'claimed', attempt: 2 },
            { type: 'failed', attempt: 2, error: { name: 'StalledError' } },
        ]);
    } finally {
        await runner.close({ deadline: 0 });
    }
});

test('a job that fails: its failure job by the definition of this process, and the attempt used', async () => {
    const registry = createRegistry({ defaultTimeoutMs: null });
    /** @type {Record<string, unknown>[]} */
    const fails = [];
    const claims = [[{ ...dueJob('job-1', 'ping'), maxAttempts: 1 }]];
    const runner = runnerOf(registry, {
        probe: async () => claims.slice(0, 1).map(() => ({ name: 'ping', delayMs: 0 })),
        claimDue: async () => ({ jobs: claims.splice(0, 1).flat(), next: [], limited: [] }),
        failJob: async (_job, params) => {
            fails.push(params);

            return { changed: true, failureResult: null, replyResult: null };
        },
    }, 10);

    addLane(registry, defineLane({ name: 'ping', failureLane: defineLane({ name: 'ping_failed' }) }), () => {
        throw new Error('broken');
    });

    try {
        await expect(runner.drain()).resolves.toMatchObject({ failed: 1 });
        expect(fails).toMatchObject([{ error: { name: 'Error', message: 'broken' }, attemptUsed: true }]);
        expect(/** @type {any} */ (fails[0].failureJob).lane).toBe('ping_failed');
    } finally {
        await runner.close({ deadline: 0 });
    }
});

test.each([
    { stalls: 0, maxStalls: 0 },
    { stalls: 1, maxStalls: 1 },
])('a job at its maxStalls ($stalls of $maxStalls) runs its handler and takes the quota of its local rate limits',
    async ({ stalls, maxStalls }) => {
        const registry = createRegistry({ defaultTimeoutMs: null });
        const once = defineRateLimit({ name: 'once', max: 1, per: '1h' });
        /** @type {string[]} */
        const started = [];
        // The job at its max, then one more: the first took the only start of the hour
        const claims = [[{ ...dueJob('job-1', 'ping'), stalls, maxStalls }], [dueJob('job-2', 'ping')]];
        const runner = runnerOf(registry, {
            probe: async () => claims.slice(0, 1).map(() => ({ name: 'ping', delayMs: 0 })),
            claimDue: async () => ({ jobs: claims.splice(0, 1).flat(), next: [], limited: [] }),
        }, 10);

        addLane(registry, 'ping', ({ job }) => {
            started.push(job.id);
        }, { localRateLimits: [once] });

        try {
            await expect(runner.drain()).resolves.toStrictEqual({ completed: 1, retried: 0, failed: 0 });
            expect(started).toStrictEqual(['job-1']);
        } finally {
            await runner.close({ deadline: 0 });
        }
    });

test('a job past its maxStalls: a close() in release mode during the write of its fail does not release it', async () => {
    const registry = createRegistry({ defaultTimeoutMs: null });
    const claims = [[{ ...dueJob('job-1', 'ping'), stalls: 1, maxStalls: 0 }]];
    /** @type {PromiseWithResolvers<void>} */
    const failWrite = Promise.withResolvers();
    let failing = false;
    /** @type {string[]} */
    const released = [];
    const runner = runnerOf(registry, {
        probe: async () => claims.slice(0, 1).map(() => ({ name: 'ping', delayMs: 0 })),
        claimDue: async () => ({ jobs: claims.splice(0, 1).flat(), next: [], limited: [] }),
        failJob: async () => {
            failing = true;
            await failWrite.promise;

            return { changed: true, failureResult: null, replyResult: null };
        },
        releaseJob: async (job) => {
            released.push(job.id);

            return true;
        },
    }, 10);

    addLane(registry, 'ping', () => {});
    await runner.start();
    await waitFor(() => failing, 1000);

    const closed = runner.close({ deadline: 0, mode: 'release' });

    await sleep(20);
    failWrite.resolve();
    await closed;
    expect(released).toStrictEqual([]);
});
