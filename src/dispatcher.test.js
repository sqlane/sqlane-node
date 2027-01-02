// The turns beside the claims of the other lanes, in one process, over a fake store: who wakes whom, and whose slots
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { resolveDefaults } from './defaults.js';
import { defineConcurrencyLimit } from './define_concurrency_limit.js';
import { defineLane } from './define_lane.js';
import { defineRateLimit } from './define_rate_limit.js';
import { createHintChannel } from './hint_channel.js';
import { createRegistry } from './registry.js';
import { createRunner } from './runner.js';

// A clock of the local rate limits that a test may set
const clock = vi.hoisted(() => ({ nowUs: /** @type {(() => number) | null} */ (null) }));

vi.mock('./local_rates.js', async (importOriginal) => {
    const original = /** @type {typeof import('./local_rates.js')} */ (await importOriginal());

    return { ...original, nowUs: () => clock.nowUs?.() ?? original.nowUs() };
});

const limit = defineConcurrencyLimit({ name: 'shared', max: 100 });
const inTurns = defineLane({
    name: 'in_turns', timeout: '1m', fairGroup: () => 'a', globalConcurrencyLimits: () => [limit],
});
const plain = defineLane({ name: 'plain' });
const limitsOnly = defineLane({ name: 'plain', timeout: '1m', globalConcurrencyLimits: () => [limit] });
const NO_WORK = { stale: [], lingers: false, orphans: false, blocked: false, idleRateKeys: false, jobEnds: false };
const EMPTY_VIEW = {
    places: [], held: new Map(), debts: new Map(), lines: new Set(), openHomes: [], fullHomes: [], waitMs: null,
    others: [], lanes: [], owners: [], blocked: false, nextDelayMs: null,
};
/** @type {(() => Promise<void>)[]} */
const ends = [];

afterEach(async () => {
    clock.nowUs = null;
    await Promise.all(ends.splice(0).map(end => end()));
});

const waitFor = (/** @type {() => unknown} */ check) => vi.waitFor(
    () => expect(Boolean(check())).toBe(true), { timeout: 10_000, interval: 5 });
const jobOf = (/** @type {string} */ lane, /** @type {number} */ n) => ({
    id: `${lane}-${n}`, lane, limits: [], rateLimits: [], attempts: 0, maxAttempts: 3, stalls: 0, maxStalls: 2,
    enqueuedAt: new Date(), runAt: new Date(), startedAt: new Date(), waitedMs: 0, lockToken: 't', fairGroup: null,
    replyLane: null, payload: { found: true, payload: null },
});

/**
 * A runner of both lanes. The store gives the jobs that are due, up to the slots that it is asked for.
 * @param {{ slots: number, claimDelayMs?: number, beside?: import('./types.js').LaneDefinition,
 *     turnEnds?: () => Promise<unknown>, view?: object }} options `beside`: the lane without turns. `turnEnds`: a turn
 *     waits for it. `view`: what the turns read.
 * @returns {any}
 */
function setup({ slots, claimDelayMs = 0, beside = plain, turnEnds = () => sleep(claimDelayMs), view = EMPTY_VIEW }) {
    const due = { in_turns: /** @type {any[]} */ ([]), plain: /** @type {any[]} */ ([]) };
    /** @type {{ lane: string, end: () => void }[]} */
    const running = [];
    /** @type {string[]} */
    const probed = [];
    /** @type {string[]} */
    const hints = [];
    const most = { running: 0 };
    /** @type {unknown[]} */
    const errors = [];
    const onEvent = (/** @type {any} */ event) => errors.push(...event.type === 'error' ? [event.error] : []);
    const registry = createRegistry({ defaultTimeoutMs: null });
    const store = {
        takeTurn: async (/** @type {any} */ params) => {
            params.placesOf(new Map());
            await turnEnds();
            params.choose({ ...EMPTY_VIEW, ...view });

            return { view: { ...EMPTY_VIEW, ...view }, jobs: due.in_turns.splice(0, params.want), lost: [] };
        },
        // Null: all lanes
        probe: async (/** @type {string[] | null} */ asked) => {
            const lanes = asked ?? ['in_turns', 'plain'];

            probed.push(...lanes);

            return lanes.includes('plain') && due.plain.length ? [{ name: 'plain', delayMs: 0 }] : [];
        },
        claimDue: async (/** @type {any} */ { free }) => {
            await sleep(claimDelayMs);

            return { jobs: due.plain.splice(0, free), next: [], limited: [] };
        },
        findCandidates: async () => ({
            startable: due.plain.map(({ id, lane }) => ({ id, lane, runAtMs: 0 })), full: [],
        }),
        claim: async () => ({ jobs: due.plain.splice(0, 1), blockedKeys: [], blockedLanes: [], rateWaits: [] }),
        readPayloads: async (/** @type {string[]} */ ids) => new Map(ids.map(id => [id, null])),
        completeJobs: async (/** @type {any[]} */ jobs) => ({ changed: jobs.length, replies: new Map() }),
        renewLeases: async () => new Set(),
        releaseJob: async () => true,
        unblock: async () => [],
        findRecoveryWork: async () => NO_WORK,
        sweepSlots: async () => ({ lingers: 0, orphans: 0, unblocked: 0, rateWaits: [] }),
    };
    const handler = (/** @type {any} */ { job }) => new Promise((resolve) => {
        running.push({ lane: job.lane, end: () => resolve(undefined) });
        most.running = Math.max(most.running, running.length);
    });
    const hintChannel = createHintChannel({ hint: null, channel: 'c', reportError: () => {} });
    const entries = registry.addEntries([inTurns, beside].map(definition => (
        /** @type {any} */ ({ name: definition.name, definition, handler, settings: {}, where: 'test' }))));
    const runner = createRunner(/** @type {any} */ ({
        store, registry, localMaxConcurrency: slots, defaults: resolveDefaults(), cleanup: false, logger: undefined,
        onEvent, hintsAfterCommit: false, timings: { pollIntervalMs: 60_000 },
        hintChannel: { ...hintChannel, publish: (/** @type {string} */ lane) => hints.push(lane) },
    }));

    ends.push(async () => {
        for (const { end } of running) {
            end();
        }

        await runner.close({ deadline: 0 });
    });

    return {
        runner, due, running, probed, hints, most, errors, registry, entries,
        endOne: (/** @type {string} */ lane) => {
            const at = running.findIndex(job => job.lane === lane);

            running.splice(at, 1)[0].end();
        },
        countOf: (/** @type {string} */ lane) => running.filter(job => job.lane === lane).length,
    };
}

describe('a lane with turns beside a plain lane', () => {
    test('new jobs of the plain lane, of which nobody tells, are looked for while turns run', async () => {
        const { runner, due, countOf, endOne, errors } = setup({ slots: 4 });

        due.in_turns.push(jobOf('in_turns', 0));
        await runner.start();
        await waitFor(() => countOf('in_turns') === 1);
        due.plain.push(jobOf('plain', 0));
        await sleep(300);
        // The end of a job of the turns is a turn, and no claim of the plain lane
        endOne('in_turns');
        await waitFor(() => countOf('plain') === 1);
        expect(errors).toStrictEqual([]);
    });

    test('the end of a job with limits beside turns is a look at its lane', async () => {
        const { runner, due, countOf, endOne, errors } = setup({ slots: 4, beside: limitsOnly });
        const [first, second] = [0, 1].map(n => Object.assign(jobOf('plain', n), { limits: [{ key: 'shared', max: 100 }] }));

        due.plain.push(first);
        await runner.start();
        await waitFor(() => countOf('plain') === 1);
        // Sooner than the next look beside turns (250 ms), which would find it too
        await sleep(20);
        due.plain.push(second);
        endOne('plain');
        await waitFor(() => countOf('plain') === 1);
        expect(errors).toStrictEqual([]);
    });

    test('a turn and a claim at once take no more than the slots of the process', async () => {
        const { runner, due, running, most, errors } = setup({ slots: 5, claimDelayMs: 20 });

        due.in_turns.push(...Array.from({ length: 50 }, (_, n) => jobOf('in_turns', n)));
        due.plain.push(...Array.from({ length: 50 }, (_, n) => jobOf('plain', n)));
        await runner.start();

        for (const end of Array.from({ length: 60 }, () => () => running.shift().end())) {
            // oxlint-disable-next-line no-await-in-loop -- one end after the other
            await waitFor(() => running.length > 0);
            end();
            // oxlint-disable-next-line no-await-in-loop -- the same
            await sleep(5);
        }

        expect(most.running).toBe(5);
        expect(errors).toStrictEqual([]);
    }, 30_000);

    test('a claim that begins while a turn runs leaves it its slots', async () => {
        const turn = Promise.withResolvers();
        const turnEnds = vi.fn(() => turn.promise);
        const { runner, due, running, countOf, errors } = setup({ slots: 3, turnEnds });

        due.in_turns.push(...[0, 1, 2].map(n => jobOf('in_turns', n)));
        await runner.start();
        await waitFor(() => turnEnds.mock.calls.length);
        due.plain.push(...[0, 1, 2].map(n => jobOf('plain', n)));
        runner.wakeLanes(['plain']);
        await waitFor(() => countOf('plain') > 0);
        turn.resolve(undefined);
        await waitFor(() => countOf('in_turns') > 0);
        await sleep(20);
        expect(running).toHaveLength(3);
        expect(errors).toStrictEqual([]);
    });

    test('a job of a lane that was unmounted meanwhile: its end tells the other processes', async () => {
        const { runner, due, countOf, endOne, hints, registry, entries } = setup({ slots: 4 });

        due.in_turns.push(jobOf('in_turns', 0));
        await runner.start();
        await waitFor(() => countOf('in_turns') === 1);
        registry.remove(entries);
        runner.removed(entries);
        hints.length = 0;
        endOne('in_turns');
        await waitFor(() => hints.length);
        expect(hints).toContain('in_turns');
    });

    test('the end of a job does not go through the mounted lanes: many cost no more than two', async () => {
        const { runner, due, countOf, endOne, registry } = setup({ slots: 4 });

        due.in_turns.push(jobOf('in_turns', 0));
        await runner.start();
        await waitFor(() => countOf('in_turns') === 1);
        // The look at the plain lanes comes each 250 ms at most: it was at the start
        await sleep(50);

        const entriesOf = vi.spyOn(registry, 'entries');

        endOne('in_turns');
        await sleep(50);
        expect(entriesOf).not.toHaveBeenCalled();
    });
});

describe('a slot of the process that stays free for a lane with turns, whose key is full', () => {
    const place = { status: 'blocked', lane: 'in_turns', key: 'shared', after: null, exists: true, room: 0, cut: false, depth: 9, jobs: [] };
    // The lane waits for ten minutes, and a lane of another process uses the key
    const view = {
        places: [place], held: new Map([['shared', new Set([0])]]), blocked: true,
        lanes: [['in_turns', 600_000], ['elsewhere', 0]].map(
            ([lane, waitedMs]) => ({ key: 'shared', lane, since: 1, waitedMs, seenMs: 0 })),
    };

    test.each(['unmounted', 'paused'])('the lane is %s meanwhile: the slot is for the others again', async (how) => {
        const turnEnds = vi.fn(() => sleep(1));
        const { runner, due, countOf, endOne, registry, entries } = setup({ slots: 1, view, turnEnds });
        const leave = {
            unmounted: () => {
                registry.remove([entries[0]]);
                runner.removed([entries[0]]);
            },
            paused: () => runner.pauseLocally('in_turns'),
        }[how];

        due.plain.push(...[0, 1].map(n => jobOf('plain', n)));
        await runner.start();
        await waitFor(() => countOf('plain') === 1);

        const turns = turnEnds.mock.calls.length;

        endOne('plain');
        // The slot is in hand
        await waitFor(() => turnEnds.mock.calls.length > turns + 1);
        leave?.();
        await waitFor(() => countOf('plain') === 1);
        expect(due.plain).toStrictEqual([]);
    });

    test('drain() runs all the jobs of the other lanes', async () => {
        const { runner, due, countOf, endOne } = setup({ slots: 1, view });
        let done = 0;
        const ending = setInterval(() => {
            while (countOf('plain')) {
                endOne('plain');
                done++;
            }
        }, 5);

        ends.push(async () => clearInterval(ending));
        due.plain.push(...Array.from({ length: 10 }, (_, n) => jobOf('plain', n)));
        await runner.drain({ timeout: '8s' });
        expect(done).toBe(10);
    });
});

test.each([18, 20, 22, 24, 26, 30, 35, 40, 55])('a lane with turns at its local rate limit: quota that comes while the turn looks, each look takes %i ms', async (
    lookMs,
) => {
    const registry = createRegistry({ defaultTimeoutMs: null });
    const due = [0, 1, 2, 3].map(n => jobOf('in_turns', n));
    /** @type {string[]} */
    const ran = [];
    let atUs = 1e9;

    // A start is admitted each 100 ms
    clock.nowUs = () => {
        atUs += lookMs * 1000;

        return atUs;
    };
    registry.addEntries(/** @type {any} */ ([{
        name: 'in_turns', definition: inTurns, where: 'test',
        handler: (/** @type {any} */ { job }) => ran.push(job.id),
        settings: { localRateLimits: [defineRateLimit({ name: 'local', max: 10, per: '1s', burst: 1 })] },
    }]));

    const runner = createRunner(/** @type {any} */ ({
        // Free slots: else the end of a job wakes the loop of the other lanes, which arms the timer too
        registry, localMaxConcurrency: 5, defaults: resolveDefaults(), cleanup: false, logger: undefined,
        onEvent: () => {}, hintsAfterCommit: false, timings: { pollIntervalMs: 60_000 },
        hintChannel: createHintChannel({ hint: null, channel: 'c', reportError: () => {} }),
        store: {
            takeTurn: async (/** @type {any} */ params) => {
                params.placesOf(new Map());

                const view = { ...EMPTY_VIEW, blocked: true };

                params.choose(view);

                return { view, jobs: due.splice(0, 1), lost: [] };
            },
            // After the commit: the started job ends meanwhile, and its wakes come before the next turn
            lookAtLines: async () => {
                await sleep(20);

                return { room: [], last: '', any: false };
            },
            probe: async () => [],
            completeJobs: async (/** @type {any[]} */ jobs) => ({ changed: jobs.length, replies: new Map() }),
            renewLeases: async () => new Set(),
            unblock: async () => [],
            findRecoveryWork: async () => NO_WORK,
            sweepSlots: async () => ({ lingers: 0, orphans: 0, unblocked: 0, rateWaits: [] }),
        },
    }));

    ends.push(() => runner.close({ deadline: 0 }));
    await runner.start();
    await waitFor(() => ran.length === 4);
    expect(ran).toHaveLength(4);
}, 15_000);
