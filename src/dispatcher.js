// The dispatcher of a process: one loop that finds the due jobs of the handled lanes, claims as many as the free slots
// allow, by the share of their lanes, and starts them. See docs/design.md › Dispatcher: one loop per process, Claim.
import { hostname } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { ConfigError, SchemaNotReadyError } from './errors.js';
import { firstPointer, groupsToRead, movedPointer, orderDueRows, requestGroups } from './fair_groups.js';
import {
    bindingLimits, capToShares, chooseRows, fill, rankLanes, replayTie, shareLanesOfRequests,
} from './fair_share.js';
import { incrementUs, waitUs } from './gcra.js';
import { ANY_LANE } from './hint_channel.js';
import { limitsRoom, localLimitsOf, roomOf, shareLanesOf } from './local_limits.js';
import { nowUs } from './local_rates.js';
import { takesTurns as hasTurns } from './limit_turns.js';
import { isRateKey } from './rate_keys.js';
import { isLockTimeoutError, isQuickRetryError } from './transient_error.js';
import { createTurns } from './turns.js';
import { createMonotonicUlid } from './ulid.js';

/** @typedef {import('./store/store.js').ClaimedJob} ClaimedJob */
/** @typedef {import('./registry.js').HandlerEntry} HandlerEntry */
/** @typedef {import('./local_limits.js').LocalLimit} LocalLimit */
/**
 * @typedef {(claimed: ClaimedJob, payload: { found: boolean, payload: unknown }, entry: HandlerEntry) => void} StartJob
 */

/** A turn that fails with a deadlock-like error is retried at once this many times, then reported and backed off */
const MAX_TRANSIENT_DISPATCH_RETRIES = 3;
/** The pause before such a retry: 5 to 30 ms, so that the claims that collided do not collide again */
const TRANSIENT_RETRY_MIN_MS = 5;
const TRANSIENT_RETRY_JITTER_MS = 25;
/**
 * The rounds of a plain claim in a turn: after a round that was not full, the lanes that used up their caps claim the
 * slots still free, in the next round. Each round fills the slots or has fewer lanes; the bound is a guard.
 */
const CLAIM_ROUNDS = 4;
/**
 * A claim requests at most this many lanes per free slot, the furthest under their share first: a claim locks up to
 * twice the share of each lane it requests (capToShares(); a lane with fair groups, all its maxJobs), and a row of
 * each lane with no share: the next lanes take the slots of a lane whose due jobs are held elsewhere. More due lanes
 * wait for the next turns.
 */
const CLAIM_LANES_PER_SLOT = 4;

/**
 * @typedef {{ candidates: number, claimed: number, blocked: boolean }} ClaimCounts `candidates`: the due jobs that
 *     could start. `blocked`: the claim blocked jobs, which are not due any more: the due jobs after them come next.
 * @typedef {Omit<import('./turns.js').TurnResult, 'jobs' | 'hungry'> & { claimed: number }} TurnCounts
 */

/**
 * @typedef {object} Dispatcher
 * @property {(lanes?: readonly string[], options?: { speculative?: boolean }) => void} wake Ends the sleep of the
 *     loop. The next turn looks at the given lanes, or at all lanes.
 * @property {() => void} prepare For start() and drain(), after the check of the registry: reads the handled
 *     lanes, and starts the tie pointer at a random lane.
 * @property {(entries: readonly HandlerEntry[]) => void} added Lanes handled from now on: mounted after prepare().
 * @property {(entries: readonly HandlerEntry[]) => void} removed Lanes no longer handled: unmounted.
 * @property {(lane: string, paused: boolean) => void} setPaused A lane paused or resumed in this process: no claim of
 *     it while paused. For the life of the dispatcher, whether the lane is handled or not.
 * @property {(lane: string) => boolean} isPaused
 * @property {(serverCheck?: (() => Promise<void>) | null) => Promise<void>} run The loop: one turn after the other,
 *     while the runner is started. An error of a turn is retried, or reported and backed off. `serverCheck`: the check
 *     of the server that start() could not run (the database was down): no turn before it passes; a `ConfigError` or a
 *     `SchemaNotReadyError` of it ends the loop.
 * @property {(dueLanes: string[]) => Promise<ClaimCounts & { turned: TurnCounts }>} claimAndStart Claims the
 *     due jobs of the lanes, by share within the free slots, and starts them, after a turn (`turned`). For drain(). The
 *     lanes not handled here, or paused, are left out.
 * @property {(entry: HandlerEntry, now?: number) => number} freeSlots The jobs of the lane that can start now (or at
 *     `now`, in µs, for its local rate limits): under its local limits and the runner's cap.
 * @property {() => boolean} claiming A claim runs: it may have counted the free slots before a job ended.
 * @property {() => string[]} limitLanes The other handled lanes with global limits.
 * @property {() => string[]} turnLanes The handled ones.
 * @property {(keys: readonly string[], group: string | null) => void} ended A job with these keys ended here: a turn.
 * @property {(lane: string) => boolean} claimsByGroup The lane is claimed by fair group now: its handler's definition
 *     has `fairGroup` and no job of it brought global limits.
 */

/** The turn had no slot, or no lane */
const NO_TURN = { claimed: 0, again: false, lost: false, waits: false, rateMs: null, delayMs: null, inHand: 0 };
/** A claim blocked jobs on a rate key behind the jobs of turns: their unblock after this */
const BEHIND_TURNS_MS = 100;
/** Beside turns, without NOTIFY: from one look at the other lanes to the next */
const PROBE_BESIDE_MS = 250;

/**
 * MySQL and MariaDB: the groups of each grouped lane with a locked row that the claim did not take.
 * @param {readonly ClaimedJob[]} rows The rows of the choice.
 * @param {readonly ClaimedJob[]} claimed
 * @returns {Map<string, import('./fair_groups.js').FairGroup[]>}
 */
function groupsLeft(rows, claimed) {
    const claimedIds = new Set(claimed.map(job => job.id));
    /** @type {Map<string, Set<import('./fair_groups.js').FairGroup>>} */
    const byLane = new Map();

    for (const row of rows) {
        if (!claimedIds.has(row.id)) {
            byLane.set(row.lane, (byLane.get(row.lane) ?? new Set()).add(row.fairGroup));
        }
    }

    return new Map([...byLane].map(([lane, groups]) => [lane, [...groups]]));
}

/**
 * @param {object} params
 * @param {import('./store/store.js').Store} params.store
 * @param {import('./registry.js').Registry} params.registry
 * @param {number} params.localMaxConcurrency The runner's cap.
 * @param {ReadonlyMap<string, unknown>} params.running The jobs that run in this process: each takes a slot.
 * @param {{ leaseMs: number, pollIntervalMs: number }} params.timings
 * @param {() => number} params.random The random start of the tie pointer.
 * @param {() => import('./runner.js').RunnerState} params.state
 * @param {import('./types.js').Logger | undefined} params.logger
 * @param {(operation: import('./types.js').ErrorOperation, error: unknown) => void} params.reportError
 * @param {StartJob} params.startJob Takes a slot of the instance and of the local limits of its lane, and runs the job
 *     with the handler of the claim: an unmount during the claim does not change it.
 * @param {(keys: readonly string[]) => Promise<void>} params.unblockKeys The unblock of the concurrency keys: never
 *     rejects.
 * @param {(lane: string) => void} params.publishHint
 * @param {boolean} [params.notified] The database tells each process of new jobs (PostgreSQL, NOTIFY).
 * @param {(keys: readonly string[]) => void} params.unblockPassed The unblock of the keys with room of the jobs that a
 *     claim blocked on another key.
 * @param {(key: string, delayMs: number) => void} params.armRateWake The timer of a rate key with blocked jobs.
 * @param {(entry: HandlerEntry, now?: number) => void} params.wakeAfterRates Its local rate limits that admit no start
 *     at `now` (µs): a wake of their lanes when one may start.
 * @param {(lane: string) => ReadonlyMap<import('./fair_groups.js').FairGroup, number>} params.runningGroupsOf The
 *     groups of the lane with jobs that run in this process, and how many.
 * @returns {Dispatcher}
 */
export function createDispatcher({
    store,
    registry,
    localMaxConcurrency,
    running,
    timings: t,
    random,
    state,
    logger,
    reportError,
    startJob,
    unblockKeys,
    unblockPassed,
    publishHint,
    notified = false,
    armRateWake,
    wakeAfterRates,
    runningGroupsOf,
}) {
    const lockedBy = `${hostname()}:${process.pid}:${createMonotonicUlid()()}`;
    const lockToken = createMonotonicUlid();
    let wakeCount = 0;
    /** A wake of all lanes since the last turn: the next turn probes all lanes */
    let wakeAll = true;
    /** @type {Set<string>} The lanes of the wakes since the last turn whose jobs are visible: claimed at once */
    const wakeLanes = new Set();
    /** @type {Set<string>} The lanes of the wakes since the last turn that may have no visible job: probed first */
    const wakeProbeLanes = new Set();
    /** @type {Set<string>} The lanes whose last probe saw due jobs: probed again at each turn, until none is due */
    const backlog = new Set();
    /** @type {Map<string, number>} The next due time of the lanes with only future pending jobs, by the probes */
    const scheduled = new Map();
    /** The earliest time of `scheduled`; null: to compute again */
    let earliestScheduled = /** @type {number | null} */ (Infinity);
    /** @type {Set<string>} The handled lanes with global limits: their definition's, set by start() and the mounts;
     *     and the lanes whose jobs got limits from their enqueue options, seen by the claims */
    let lanesWithLimits = new Set();
    /** @type {Set<string>} The lanes whose jobs got limits from their enqueue options: kept across an unmount */
    const learnedLimits = new Set();
    /**
     * @type {Map<string, import('./fair_groups.js').FairGroup>} Of each grouped lane: the group after which the
     *     rotation of its ties starts. None yet: its next claim draws one
     */
    const groupPointers = new Map();
    /** @type {Set<string>} The grouped lanes claimed with limits since their rows brought some: warned once */
    const warnedLimitedGroups = new Set();
    /** @type {Set<string>} The handled lanes with global rate limits: their definition's, set by start(); and the
     *     lanes whose jobs got rate limits from their enqueue options, seen by the search of candidates */
    let lanesWithRates = new Set();
    /** @type {HandlerEntry[]} The handled lanes with local rate limits, set by start() and the mounts */
    let entriesWithLocalRates = [];
    /** @type {string[]} The handled lanes of the turns, set as those: read at the end of each job */
    let lanesOfTurns = [];
    let hasOtherLanes = false;
    /** @type {Set<string>} The lanes paused in this process */
    const paused = new Set();
    /** The time of the next probe of all lanes: the poll */
    let fullProbeAt = 0;
    /** @type {(() => void) | null} */
    let endSleep = null;
    let contentionDelayMs = 0;
    /** The tie pointer: equal shares go round-robin from it. Random at the start: a fleet breaks ties differently */
    let tiePointer = 0;
    /** The last claim left due lanes out: the next turn runs at once, for them */
    let lanesLeftOut = false;
    /** The check of the server passed, or there was none: the turns may start */
    let checked = Promise.resolve(true);
    let claimsInFlight = 0;
    const turns = createTurns({
        store,
        random,
        reportError: error => reportError('dispatch', error),
        tellLanes: (lanes) => {
            for (const lane of lanes) {
                publishHint(lane);
            }
        },
    });
    /** The slots that a turn may fill: the other lanes leave them */
    let slotsOfTurn = 0;
    /** The slots that a claim of the other lanes may fill: a turn beside it leaves them */
    let slotsOfClaim = 0;
    /** The slots that a claim of the other lanes leaves to the lanes of the turns: their part */
    let slotsForTurns = 0;
    /** The slot that the turns leave free for a lane that waits for a key: the other lanes leave it too */
    let slotInHand = 0;
    /** @type {Set<string>} The lanes of the turns that had more jobs to start than slots, at the last turn */
    let hungryLanes = new Set();
    /** The lanes of the turns had due jobs left, at the last turn that each took part in */
    let turnsWait = false;
    /**
     * `now`: a turn left the free slots to the other lanes, and waits until their loop has looked at them. `done`: it
     * has looked
     * @type {'none' | 'now' | 'done'}
     */
    let othersGo = 'none';
    let shareNumber = 0;
    let turnWakes = 0;
    /** @type {(() => void) | null} */
    let endTurnSleep = null;
    let besideAt = 0;
    /** A wake of the turns comes, for all the jobs that end together */
    let endsGathered = false;

    /** The handled lanes changed. */
    function noteEntries() {
        const entries = registry.entries();

        entriesWithLocalRates = entries.filter(entry => entry.rates.length);
        lanesOfTurns = entries.filter(entry => hasTurns(entry.definition)).map(entry => entry.name);
        hasOtherLanes = lanesOfTurns.length < entries.length;
    }

    // ---- wakes ----

    /**
     * Ends the sleep of the dispatcher. The next turn looks at the given lanes, or at all lanes.
     * @param {readonly string[]} [lanes] The lanes that may have ready jobs. None, or `*`: all lanes.
     * @param {{ speculative?: boolean }} [options] speculative: the jobs may not be visible yet, or there may be none
     *     (a claim on MySQL is a transaction of several statements): a probe first. Else the turn claims at once.
     */
    function wake(lanes, { speculative = false } = {}) {
        if (!lanes || lanes.includes(ANY_LANE)) {
            wakeAll = true;
        } else {
            for (const lane of lanes) {
                (speculative ? wakeProbeLanes : wakeLanes).add(lane);
            }
        }

        if (speculative) {
            turns.told();
        }

        turns.woken(!lanes || lanes.includes(ANY_LANE) ? null : lanes);
        wakeCount++;
        endSleep?.();
        wakeTurns();
    }

    /**
     * The lanes that the next turn looks at. Claimed at once: those of the certain wakes, of the backlog, and those
     * whose next due time came. Probed first: those of the speculative wakes. All lanes at a wake of all lanes, and
     * each poll interval.
     * @returns {{ claim: Set<string>, probe: Set<string> } | null} Null: all lanes.
     */
    function takeScope() {
        const now = Date.now();

        if (wakeAll || now >= fullProbeAt) {
            wakeAll = false;
            wakeLanes.clear();
            wakeProbeLanes.clear();

            return null;
        }

        const claim = new Set([...wakeLanes, ...backlog]);

        if (earliestDueTime() <= now) {
            for (const [lane, at] of scheduled) {
                if (at <= now) {
                    claim.add(lane);
                }
            }
        }

        const probe = new Set([...wakeProbeLanes].filter(lane => !claim.has(lane)));

        wakeLanes.clear();
        wakeProbeLanes.clear();

        return { claim, probe };
    }

    /**
     * @param {string} lane
     * @param {number} at
     */
    function schedule(lane, at) {
        scheduled.set(lane, at);

        if (earliestScheduled !== null) {
            earliestScheduled = Math.min(earliestScheduled, at);
        }
    }

    /** @param {string} lane */
    function unschedule(lane) {
        const at = scheduled.get(lane);

        if (at !== undefined) {
            scheduled.delete(lane);

            if (at === earliestScheduled) {
                earliestScheduled = null;
            }
        }
    }

    /** @returns {number} The earliest next due time that the probes saw: Infinity for none. */
    function earliestDueTime() {
        if (earliestScheduled === null) {
            earliestScheduled = Infinity;

            for (const at of scheduled.values()) {
                earliestScheduled = Math.min(earliestScheduled, at);
            }
        }

        return earliestScheduled;
    }

    /** @returns {number} The delay until the next due time that a probe saw, or the next full probe. */
    function nextDelayMs() {
        return Math.max(0, Math.min(fullProbeAt, earliestDueTime()) - Date.now());
    }

    /**
     * Sleeps until the delay ends or a wake.
     * @param {number} delayMs
     * @param {number} seenWakes The wakes before the decision to sleep: a wake since then ends the sleep at once.
     * @returns {Promise<void>}
     */
    async function sleepUntilWake(delayMs, seenWakes) {
        if (wakeCount !== seenWakes || state() !== 'started') {
            return;
        }

        // A plain timer: an aborted sleep would build an error at each wake
        await new Promise((resolve) => {
            const timer = setTimeout(resolve, Math.max(delayMs, 0));

            endSleep = () => {
                clearTimeout(timer);
                resolve(undefined);
            };
        });
        endSleep = null;
    }

    // ---- slots ----

    /** @returns {number} */
    function freeProcessSlots() {
        return localMaxConcurrency - running.size - Math.max(slotsOfTurn, slotInHand) - slotsForTurns;
    }

    /**
     * @param {HandlerEntry} entry
     * @param {number} [now] In µs: the time of its local rate limits. Default: now.
     * @returns {number} The jobs of the lane that can start now: under its local limits and the runner's cap.
     */
    function freeSlots(entry, now) {
        // Each poll checks every handled lane, and most have no limit: the check stays small enough for V8 to inline,
        // and the loops of limitsRoom() run only for the lanes with limits
        const room = entry.limits.length || entry.rates.length ? limitsRoom(entry, now) : Infinity;

        return Math.max(0, Math.min(room, freeProcessSlots()));
    }

    /** @returns {number} The indexes of the handled lanes so far: the span of the tie order. Never shrinks. */
    function tieSpan() {
        return Math.max(registry.span(), 1);
    }

    /**
     * @param {string} lane
     * @returns {HandlerEntry | undefined} Its entry, if it is handled here and not paused.
     */
    function runnableEntry(lane) {
        return paused.has(lane) ? undefined : registry.getEntry(lane);
    }

    /**
     * @param {string} lane
     * @returns {HandlerEntry | undefined} As `runnableEntry`, without the lanes of the turns.
     */
    function plainEntry(lane) {
        return takesTurns(lane) ? undefined : runnableEntry(lane);
    }

    /**
     * @param {string} lane
     * @returns {boolean} Claimed by fair group now: its handler's definition has `fairGroup`, and no job of it brought
     *     global limits (those claim the lane FIFO with its limits).
     */
    function claimsByGroup(lane) {
        return Boolean(registry.getEntry(lane)?.definition.fairGroup) && !lanesWithLimits.has(lane);
    }

    /**
     * @param {string} lane
     * @returns {boolean}
     */
    function takesTurns(lane) {
        return hasTurns(registry.getEntry(lane)?.definition);
    }

    /** @returns {string[]} The lanes of the turns: handled, not paused. */
    function turnLanes() {
        return lanesOfTurns.filter(lane => !paused.has(lane));
    }

    /** Ends the sleep of the loop of the other lanes. Not that of the turns: they would wake themselves for ever. */
    function wakeOthers() {
        wakeCount++;
        endSleep?.();
    }

    /** Ends the sleep of the loop of the turns. */
    function wakeTurns() {
        turnWakes++;
        endTurnSleep?.();
    }

    /** @returns {string[]} The other lanes with due jobs, or a wake that was not looked at. */
    function othersDue() {
        return [...new Set([...backlog, ...wakeLanes, ...wakeProbeLanes])].filter(plainEntry);
    }

    /**
     * @param {number} free
     * @param {readonly string[]} lanes With jobs enough.
     * @returns {string[]} The lane of each free slot, by the shares of the lanes.
     */
    function lanesOfSlots(free, lanes) {
        return fill({
            lanes: shareLanesOf(lanes.flatMap(lane => runnableEntry(lane) ?? [])),
            free,
            // Equal shares: another lane first each time
            base: shareNumber++ % tieSpan(),
            size: tieSpan(),
            take: lane => lane.name,
        }).chosen;
    }

    /**
     * The slots of the lanes of the turns by the share of all lanes with due jobs.
     * @param {number} free With those of a turn or a claim that runs.
     * @param {readonly string[]} lanes Of the turns.
     * @param {readonly string[]} others
     * @returns {number}
     */
    function shareOfTurns(free, lanes, others) {
        return lanesOfSlots(free, [...lanes, ...others]).filter(takesTurns).length;
    }

    /**
     * The slots of a turn: beside other lanes with due jobs its share. If that is none, they have one go first. Else
     * all, or one less if there are other lanes: a job of theirs that comes during the turn finds a slot.
     * @param {readonly string[]} lanes
     * @returns {number}
     */
    function roomOfTurn(lanes) {
        const free = localMaxConcurrency - running.size - slotsOfClaim;
        const others = othersDue();
        const hadTheirGo = othersGo === 'done';

        othersGo = 'none';

        if (free <= 0) {
            // A claim of the other lanes that runs may leave some
            othersGo = slotsOfClaim > 0 ? 'now' : 'none';

            return 0;
        }

        if (!others.length) {
            return hasOtherLanes ? Math.max(1, free - 1) : free;
        }

        const share = Math.min(free, shareOfTurns(free + slotsOfClaim, lanes, others));

        if (!share && !hadTheirGo) {
            othersGo = 'now';

            return 0;
        }

        return Math.max(1, share);
    }

    /**
     * At a key, the lanes take turns by group and age, not by weight. With more jobs to start than slots, each lane
     * starts no more than its share of the slots.
     * @param {number} want The slots of the turn.
     * @param {readonly string[]} lanes
     * @returns {Map<string, number>} Of the lanes that had jobs left at the last turn, if there are several.
     */
    function sharesOfLanes(want, lanes) {
        const hungry = lanes.filter(lane => hungryLanes.has(lane));

        if (hungry.length < 2) {
            return new Map();
        }

        const slots = lanesOfSlots(want, hungry);

        return new Map(hungry.map(lane => [lane, slots.filter(name => name === lane).length]));
    }

    /** No lane takes a turn here now: nobody needs the slot in hand. */
    function dropHand() {
        if (slotInHand) {
            slotInHand = 0;
            wakeOthers();
        }
    }

    /**
     * A turn of all the lanes with fair groups and global limits.
     * @returns {Promise<TurnCounts>}
     */
    async function takeTurn() {
        const handled = turnLanes();
        const want = handled.length ? roomOfTurn(handled) : 0;

        if (!handled.length) {
            dropHand();
        }

        if (want <= 0) {
            if (othersGo === 'now' && !slotsOfClaim) {
                wakeOthers();
            }

            return NO_TURN;
        }

        const captured = new Map(handled.map(lane => [lane, /** @type {HandlerEntry} */ (registry.getEntry(lane))]));
        // One time for the room and for the wake: a quota that came between two would wake nobody
        const now = nowUs();
        const rooms = new Map([...captured].map(([lane, entry]) => [
            lane, Math.min(want, entry.limits.length || entry.rates.length ? limitsRoom(entry, now) : want),
        ]));
        // A lane at a local limit: its next end is a turn again, or the time of its rate limit
        const lanes = handled.filter(lane => (rooms.get(lane) ?? 0) > 0);
        const shares = sharesOfLanes(want, lanes);

        for (const entry of captured.values()) {
            wakeAfterRates(entry, now);
        }

        if (!lanes.length) {
            dropHand();

            return { ...NO_TURN, waits: turnsWait };
        }

        slotsOfTurn = want;
        // This turn decides anew
        slotInHand = 0;
        claimsInFlight++;

        /** @type {Set<string>} */
        const startedIds = new Set();
        const start = (/** @type {readonly import('./store/store.js').StartableJob[]} */ jobs) => {
            slotsOfTurn = 0;

            for (const job of jobs.filter(({ id }) => !startedIds.has(id))) {
                startedIds.add(job.id);
                startJob(job, job.payload, /** @type {HandlerEntry} */ (captured.get(job.lane)));
            }
        };

        try {
            const { jobs, hungry, ...result } = await turns.take({
                lanes,
                fullLanes: lanes.length < handled.length,
                want,
                // drain() ends when nothing starts for a while
                hasHand: state() === 'started',
                freeOf: lane => Math.min(rooms.get(lane) ?? 0, shares.get(lane) ?? Infinity),
            }, {
                lockToken: lockToken(), lockedBy, leaseMs: t.leaseMs, start,
            });

            // Those that the store did not hand over at the commit
            start(jobs);
            hungryLanes = new Set(hungry);
            slotInHand = result.inHand;

            turnsWait = result.waits || (turnsWait && lanes.length < handled.length);

            // Without their jobs, the slots of a share are for all: the next turn has no shares
            const wasShort = shares.size > 0 && jobs.length < want;
            // The slot that was left for a job of the other lanes: none came
            const isLeft = hungry.length > 0 && localMaxConcurrency - running.size - slotsOfClaim > 0
                && !othersDue().length;

            return { claimed: jobs.length, ...result, waits: turnsWait, again: result.again || wasShort || isLeft };
        } finally {
            slotsOfTurn = 0;
            claimsInFlight--;

            if ([...backlog].some(lane => !takesTurns(lane))) {
                // They may take the slots that it left
                wakeOthers();
            } else if (!notified) {
                probeBeside();
            }
        }
    }

    /**
     * Without NOTIFY, nobody tells of the new jobs of the other lanes. The ends of the jobs of the turns are no turns
     * of their loop: it looks at them now and then while turns run.
     */
    function probeBeside() {
        if (Date.now() - besideAt < PROBE_BESIDE_MS) {
            return;
        }

        besideAt = Date.now();

        for (const { name } of registry.entries()) {
            if (!takesTurns(name)) {
                wakeProbeLanes.add(name);
            }
        }

        if (wakeProbeLanes.size) {
            wakeOthers();
        }
    }

    /**
     * The loop of the turns, beside the loop of the other lanes: neither waits for the other.
     * @returns {Promise<void>}
     */
    async function runTurns() {
        let retries = 0;
        let lostMs = 0;

        while (state() === 'started') {
            const seen = turnWakes;
            let delayMs = t.pollIntervalMs;

            try {
                // oxlint-disable-next-line no-await-in-loop -- one turn after the other
                const { again, lost, delayMs: next } = await takeTurn();

                retries = 0;
                lostMs = lost ? Math.min(Math.max(lostMs * 2, 5), 100) : 0;

                if (again && !lost) {
                    continue;
                }

                delayMs = lost ? lostMs * (0.5 + Math.random()) : Math.min(next ?? Infinity, t.pollIntervalMs);
            } catch (error) {
                if (isLockTimeoutError(error)) {
                    // Another process holds the row of a key for long
                    delayMs = 50 + (Math.random() * 50);
                } else if (isQuickRetryError(error) && retries < MAX_TRANSIENT_DISPATCH_RETRIES) {
                    retries++;
                    delayMs = TRANSIENT_RETRY_MIN_MS + (Math.random() * TRANSIENT_RETRY_JITTER_MS);
                    logger?.debug({ err: error, operation: 'dispatch', retry: retries },
                        'sqlane: a turn failed with a transient error, retried at once');
                } else {
                    retries = 0;
                    reportError('dispatch', error);
                    delayMs = Math.min(t.pollIntervalMs, 1000);
                }
            }

            if (turnWakes === seen && state() === 'started') {
                // oxlint-disable-next-line no-await-in-loop, no-loop-func -- one turn after the other
                await new Promise((resolve) => {
                    const timer = setTimeout(resolve, Math.max(delayMs, 0));

                    endTurnSleep = () => {
                        clearTimeout(timer);
                        resolve(undefined);
                    };
                });
                endTurnSleep = null;
            }
        }
    }

    /**
     * The due groups that the claim of each grouped lane needs, by lane.
     * @param {ReadonlyMap<HandlerEntry, number>} maxJobsOf The slots of each lane of the claim.
     * @returns {Promise<Map<string, import('./store/store.js').GroupProbeRow[]>>}
     */
    async function probeGroupsOf(maxJobsOf) {
        const lanes = [...maxJobsOf].filter(([{ name }]) => claimsByGroup(name)).map(([{ name }, maxJobs]) => ({
            name,
            after: groupPointers.get(name) ?? null,
            // The first pointer is drawn among all the due groups: one full read
            most: groupPointers.has(name) ? groupsToRead(maxJobs, runningGroupsOf(name).size) : null,
        }));
        /** @type {Map<string, import('./store/store.js').GroupProbeRow[]>} */
        const byLane = new Map(lanes.map(({ name }) => [name, []]));

        for (const row of lanes.length ? await store.probeGroups(lanes) : []) {
            byLane.get(row.lane)?.push(row);
        }

        return byLane;
    }

    /**
     * After a choice: equal shares go next to the lane after the last one that won a tie.
     * @param {number | null} lastTieWinner
     */
    function movePointer(lastTieWinner) {
        if (lastTieWinner !== null) {
            tiePointer = (lastTieWinner + 1) % tieSpan();
        }
    }

    /**
     * Takes the locked jobs of lanes with global limits, by the share of their lanes, FIFO within a lane: a job whose
     * keys all have room, and whose rate keys all have quota (gcra.js), with the jobs that this choice took. A
     * passed-over job stays pending.
     * @param {ClaimedJob[]} locked In the order of run_at; none of their keys was full.
     * @param {Map<string, number>} held The held slots of their keys.
     * @param {Map<string, number>} debts The debts of their rate keys, in µs.
     * @param {{ captured: ReadonlyMap<string, HandlerEntry>, base: number }} turn The entries of the claim, by lane,
     *     and the tie pointer of the turn.
     * @returns {{ chosen: ClaimedJob[], lastTieWinner: number | null }}
     */
    function pick(locked, held, debts, { captured, base }) {
        const taken = new Map(held);
        const used = new Map(debts);
        const fits = (/** @type {ClaimedJob} */ job) => job.limits.every(({ key, max }) => (taken.get(key) ?? 0) < max)
            && job.rateLimits.every(limit => waitUs(used.get(limit.key) ?? 0, limit) <= 0);
        /** @type {Map<string, ClaimedJob[]>} */
        const rowsByLane = new Map();

        for (const job of locked) {
            if (captured.has(job.lane)) {
                rowsByLane.set(job.lane, [...rowsByLane.get(job.lane) ?? [], job]);
            }
        }

        const lanes = shareLanesOf([...rowsByLane.keys()].map(
            lane => /** @type {HandlerEntry} */ (captured.get(lane)),
        ));

        for (const lane of lanes) {
            lane.available = /** @type {ClaimedJob[]} */ (rowsByLane.get(lane.name)).length;
        }

        const { chosen, lastTieWinner } = fill({
            lanes,
            free: freeProcessSlots(),
            base,
            size: tieSpan(),
            take: (lane) => {
                const rows = /** @type {ClaimedJob[]} */ (rowsByLane.get(lane.name));
                const at = rows.findIndex(fits);

                if (at === -1) {
                    return null;
                }

                const [job] = rows.splice(at, 1);

                for (const { key } of job.limits) {
                    taken.set(key, (taken.get(key) ?? 0) + 1);
                }

                for (const limit of job.rateLimits) {
                    used.set(limit.key, (used.get(limit.key) ?? 0) + incrementUs(limit));
                }

                return job;
            },
        });

        return { chosen, lastTieWinner };
    }

    // ---- dispatch ----

    /**
     * The lanes of this turn: the due lanes with a free slot, the furthest under their share first, at most 4 per free
     * slot, and at most 4 per free slot of each of their limits. The others stay in the backlog, for the next turns.
     * @param {string[]} dueLanes
     * @returns {HandlerEntry[]}
     */
    function requestLanes(dueLanes) {
        /** @type {HandlerEntry[]} */
        const withRoom = [];

        for (const lane of dueLanes) {
            const entry = runnableEntry(lane);

            if (entry && freeSlots(entry) > 0) {
                withRoom.push(entry);
            }
        }

        const limit = CLAIM_LANES_PER_SLOT * Math.max(freeProcessSlots(), 1);

        lanesLeftOut = withRoom.length > limit;

        if (!lanesLeftOut) {
            // All of them: the claim chooses among their rows, the order of the lanes does not matter
            return withRoom;
        }

        /** @type {Map<LocalLimit, number>} */
        const inLimits = new Map();
        /** @type {HandlerEntry[]} */
        const turn = [];

        // The share, then the tie order
        rankLanes(withRoom, tiePointer, tieSpan());

        for (const entry of withRoom) {
            const { name: lane } = entry;
            // A full limit takes no more lanes: the lanes after it get their turn
            const limitFull = localLimitsOf(entry).some(
                each => (inLimits.get(each) ?? 0) >= CLAIM_LANES_PER_SLOT * roomOf(each),
            );

            if (turn.length >= limit || limitFull) {
                backlog.add(lane);
            } else {
                turn.push(entry);

                for (const each of localLimitsOf(entry)) {
                    inLimits.set(each, (inLimits.get(each) ?? 0) + 1);
                }
            }
        }

        return turn;
    }

    /**
     * Claims the due jobs of the given lanes, by share within the free slots, and starts them. The candidates of the
     * lanes with global limits come first: a plan reserves their share of the free slots, of the instance and of their
     * local limits, the plain claim takes the rest, then the claim of the candidates.
     * @param {string[]} dueLanes
     * @returns {Promise<ClaimCounts & { turned: TurnCounts }>}
     */
    async function claimAndStart(dueLanes) {
        // drain() only: else the loop of the turns takes their jobs
        const turned = state() === 'draining' ? await takeTurn() : NO_TURN;

        claimsInFlight++;

        const hungry = turnLanes().filter(lane => hungryLanes.has(lane));

        slotsForTurns = 0;
        slotsForTurns = hungry.length && state() === 'started'
            // A turn that runs has some of them
            ? Math.max(0, shareOfTurns(
                    freeProcessSlots() + slotsOfTurn, hungry, dueLanes.filter(plainEntry)) - slotsOfTurn)
            : 0;
        slotsOfClaim = Math.max(0, freeProcessSlots());

        try {
            const turn = requestLanes(dueLanes.filter(lane => !takesTurns(lane)));
            // The handlers of the claim: an unmount during its awaits does not change them
            const captured = new Map(turn.map(entry => [entry.name, entry]));
            /** @type {HandlerEntry[]} */
            const keyed = [];
            /** @type {HandlerEntry[]} */
            const plainEntries = [];

            for (const entry of turn) {
                (lanesWithLimits.has(entry.name) ? keyed : plainEntries).push(entry);
            }

            // One base for the plan and both claims: they break their ties alike
            const base = tiePointer;
            const found = keyed.length ? await findCandidatesOf(keyed) : { startable: [], full: [] };
            const reserved = reservedForKeys(turn, found.startable, base);
            const plain = await claimAndStartPlain(
                plainEntries,
                freeProcessSlots() - reserved.slots,
                reserved.limits,
                base,
            );
            const withKeys = await claimAndStartWithKeys(found, captured, base);

            // A turn of both paths: the plan broke the ties between them. One path: its own claim
            movePointer(reserved.planned && plainEntries.length
                ? reserved.lastTieWinner
                : plain.lastTieWinner ?? withKeys.lastTieWinner);

            return {
                candidates: plain.candidates + withKeys.candidates + Number(turned.lost),
                claimed: plain.claimed + withKeys.claimed + turned.claimed,
                blocked: withKeys.blocked || turned.again || turned.lost,
                turned,
            };
        } finally {
            const left = slotsForTurns > 0;

            claimsInFlight--;
            slotsForTurns = 0;
            slotsOfClaim = 0;

            if (left) {
                wakeTurns();
            }
        }
    }

    /**
     * The candidates of lanes with global limits: their due jobs whose keys have room, and those with a full key.
     * @param {HandlerEntry[]} entries
     * @returns {Promise<import('./store/store.js').FoundCandidates>}
     */
    async function findCandidatesOf(entries) {
        /** @type {Map<string, number>} */
        const limits = new Map();

        for (const entry of entries) {
            // 2 × the free slots: the processes woken together can take different rows
            limits.set(entry.name, 2 * freeSlots(entry));
        }

        const found = await store.findCandidates(limits, lanesWithRates);
        const withCandidates = new Set([...found.startable, ...found.full].map(candidate => candidate.lane));

        for (const { name: lane } of entries) {
            if (!withCandidates.has(lane)) {
                // No due job: an enqueue, a retry or the release of a key wakes it
                backlog.delete(lane);
            }
        }

        return found;
    }

    /**
     * The free slots that the lanes with global limits get by their share, on their candidates: the plain claim leaves
     * them free, in the instance and in their local limits.
     * @param {HandlerEntry[]} turn
     * @param {import('./store/store.js').Candidate[]} candidates
     * @param {number} base The tie pointer of the turn.
     * @returns {{ slots: number, limits: Map<LocalLimit, number>, planned: boolean, lastTieWinner: number | null }}
     *     The slots of the instance, and of each limit; planned: the plan ran, and its last tie winner.
     */
    function reservedForKeys(turn, candidates, base) {
        /** @type {Map<LocalLimit, number>} */
        const limits = new Map();

        if (!candidates.length) {
            return { slots: 0, limits, planned: false, lastTieWinner: null };
        }

        /** @type {Map<string, number>} */
        const candidateCounts = new Map();

        for (const candidate of candidates) {
            candidateCounts.set(candidate.lane, (candidateCounts.get(candidate.lane) ?? 0) + 1);
        }

        const lanes = shareLanesOf(turn);
        const byLane = new Map(turn.map(entry => [entry.name, entry]));

        for (const lane of lanes) {
            lane.available = lanesWithLimits.has(lane.name) ? candidateCounts.get(lane.name) ?? 0 : Infinity;
        }

        const { chosen, lastTieWinner } = fill({
            lanes,
            free: freeProcessSlots(),
            base,
            size: tieSpan(),
            take: lane => byLane.get(lane.name) ?? null,
        });
        let slots = 0;

        for (const entry of chosen) {
            if (lanesWithLimits.has(entry.name)) {
                slots++;

                for (const limit of localLimitsOf(entry)) {
                    limits.set(limit, (limits.get(limit) ?? 0) + 1);
                }
            }
        }

        return { slots, limits, planned: true, lastTieWinner };
    }

    /**
     * The due jobs of lanes without global limits: found, chosen by share, claimed and read at once. Each lane locks at
     * most twice its share (capToShares()); when a round is not full and lanes used up their caps (the others had fewer
     * rows than their share: few due jobs, or rows that other processes hold), those lanes claim the slots still free
     * in the next round, with the shares of those slots.
     * @param {HandlerEntry[]} turn
     * @param {number} free The free slots for them.
     * @param {Map<LocalLimit, number>} reservedInLimits The slots of each local limit for the lanes with global limits.
     * @param {number} base The tie pointer of the turn.
     * @returns {Promise<{ candidates: number, claimed: number, lastTieWinner: number | null }>}
     */
    async function claimAndStartPlain(turn, free, reservedInLimits, base) {
        let lanes = turn;
        let left = free;
        let claimed = 0;
        let candidates = 0;
        /** @type {number | null} */
        let lastTieWinner = null;

        for (let round = 0; round < CLAIM_ROUNDS && lanes.length && left > 0; round++) {
            // oxlint-disable-next-line no-await-in-loop -- a round claims the slots that the one before left
            const result = await claimRound({ turn: lanes, free: left, reservedInLimits, base, first: round === 0 });

            claimed += result.claimed;
            left -= result.claimed;
            candidates = result.candidates;
            lastTieWinner = result.lastTieWinner ?? lastTieWinner;

            if (!result.claimed) {
                break;
            }

            lanes = result.short;
        }

        return { candidates, claimed, lastTieWinner };
    }

    /**
     * One round of claimAndStartPlain.
     * @param {object} params
     * @param {HandlerEntry[]} params.turn
     * @param {number} params.free
     * @param {Map<LocalLimit, number>} params.reservedInLimits
     * @param {number} params.base
     * @param {boolean} params.first The first round: it reads the groups of the lanes with fair groups. A later round
     *     has none: their maxJobs is never capped.
     * @returns {Promise<{ candidates: number, claimed: number, lastTieWinner: number | null, short: HandlerEntry[] }>}
     *     `short`: the lanes that took all the rows of their cap, in a round that was not full, with due jobs left.
     */
    async function claimRound({ turn, free, reservedInLimits, base, first }) {
        if (!turn.length) {
            return { candidates: 0, claimed: 0, lastTieWinner: null, short: [] };
        }

        const size = tieSpan();
        /** @type {HandlerEntry[]} */
        const entries = [];
        /** @type {LocalLimit[]} */
        const limits = [];
        /** @type {import('./store/store.js').DueRequest[]} */
        const requests = [];
        /** @type {Map<HandlerEntry, number>} */
        const maxJobsOf = new Map();

        // Before the read of the groups, which depends on the slots: one that frees during it waits for the next turn
        for (const entry of turn) {
            const maxJobs = Math.min(
                freeSlots(entry),
                free,
                ...localLimitsOf(entry).map(limit => roomOf(limit) - (reservedInLimits.get(limit) ?? 0)),
            );

            if (maxJobs <= 0) {
                // The lanes with global limits took its free slots: the next turn
                backlog.add(entry.name);
            } else {
                maxJobsOf.set(entry, maxJobs);
            }
        }

        /** @type {Awaited<ReturnType<typeof probeGroupsOf>>} */
        const groupsByLane = first ? await probeGroupsOf(maxJobsOf) : new Map();

        for (const [entry, maxJobs] of maxJobsOf) {
            const groupRows = groupsByLane.get(entry.name);
            /** @type {import('./fair_groups.js').GroupRequest[] | undefined} */
            let groups;

            if (groupRows) {
                const dueGroups = groupRows.filter(row => row.delayMs <= 0).map(row => row.group);

                if (!dueGroups.length) {
                    // No due group: other processes took them, or only delayed jobs are left. Their next due time
                    backlog.delete(entry.name);
                    unschedule(entry.name);

                    if (groupRows.length) {
                        schedule(entry.name, Date.now() + Math.min(...groupRows.map(row => row.delayMs)));
                    }

                    continue;
                }

                const pointer = groupPointers.has(entry.name)
                    ? groupPointers.get(entry.name) ?? null
                    : firstPointer(dueGroups, random);

                // An unmount during the read dropped its pointer: none again
                if (registry.getEntry(entry.name)) {
                    groupPointers.set(entry.name, pointer);
                }

                const runningGroups = runningGroupsOf(entry.name);

                groups = requestGroups({
                    dueGroups,
                    runningOf: group => runningGroups.get(group) ?? 0,
                    pointer,
                    maxJobs,
                });
            }

            entries.push(entry);
            requests.push({
                name: entry.name,
                maxJobs,
                running: entry.running,
                weight: entry.weight,
                limits: localLimitsOf(entry).map((limit) => {
                    const at = limits.indexOf(limit);

                    return at === -1 ? limits.push(limit) - 1 : at;
                }),
                tie: (((entry.index - base) % size) + size) % size,
                ...groups && { groups },
            });
        }

        if (!entries.length) {
            return { candidates: 0, claimed: 0, lastTieWinner: null, short: [] };
        }

        const limitRooms = bindingLimits(
            requests,
            limits.map(limit => Math.max(0, roomOf(limit) - (reservedInLimits.get(limit) ?? 0))),
            free,
        );

        /** The maxJobs of each request before capToShares() */
        const uncapped = requests.map(request => request.maxJobs);

        capToShares({ requests, limitRooms, free });

        /** @type {number | null | undefined} */
        let chosenTie;
        /** @type {ClaimedJob[]} MySQL and MariaDB: the rows that the choice saw, for the pointers of the groups */
        let choiceRows = [];
        const { jobs, next, unpicked, limited, leftGroups } = await store.claimDue({
            requests,
            limitRooms,
            free,
            lockToken: lockToken(),
            lockedBy,
            leaseMs: t.leaseMs,
            // MySQL and MariaDB: the choice over the locked rows, those of a grouped lane in the order of its groups
            choose: (locked) => {
                // The rows of a grouped lane past its maxJobs are cut, but count as left for the pointer of its groups
                const rows = orderDueRows(locked, requests);

                choiceRows = locked;

                if (entries.length === 1) {
                    // One lane: no tie. Its maxJobs held the rows within the free slots
                    chosenTie = null;

                    return rows;
                }

                // The counts and the rooms of the requests: the locked rows kept under them
                const result = chooseRows({
                    rows,
                    lanes: shareLanesOfRequests(entries, requests, limitRooms),
                    free,
                    base,
                    size,
                });

                chosenTie = result.lastTieWinner;

                return result.chosen;
            },
        });

        moveGroupPointers(requests, jobs, leftGroups ?? groupsLeft(choiceRows, jobs));

        let lastTieWinner = chosenTie ?? null;

        // PostgreSQL chose in SQL: the same choice again over the claimed rows, with the lanes that it left rows of.
        // One lane, or no job: no tie
        if (chosenTie === undefined && entries.length > 1 && jobs.length) {
            lastTieWinner = replayTie({ entries, requests, limitRooms, jobs, unpicked: unpicked ?? [], base, size });
        }

        const requested = new Set(requests.map(request => request.name));
        const now = Date.now();
        let stillDue = 0;

        for (const lane of requested) {
            unschedule(lane);
            backlog.delete(lane);
        }

        if (next === null) {
            // The claim filled the free slots, without reading the next due times: its lanes may have more due jobs
            for (const lane of requested) {
                backlog.add(lane);
            }
        }

        /** @type {HandlerEntry[]} */
        const short = [];

        if (next !== null) {
            /** @type {Map<string, number>} */
            const claimedOf = new Map();

            for (const job of jobs) {
                claimedOf.set(job.lane, (claimedOf.get(job.lane) ?? 0) + 1);
            }

            const dueAgain = new Set(next.filter(row => row.delayMs <= 0).map(row => row.name));

            for (const [at, request] of requests.entries()) {
                if (request.maxJobs < uncapped[at] && (claimedOf.get(request.name) ?? 0) >= request.maxJobs
                    && dueAgain.has(request.name)) {
                    short.push(entries[at]);
                }
            }
        }

        for (const row of next ?? []) {
            if (!requested.has(row.name)) {
                continue;
            }

            if (row.delayMs > 0) {
                schedule(row.name, now + row.delayMs);
            } else {
                // Due jobs left: over the free slots, or held by other claims
                backlog.add(row.name);
                stillDue++;
            }
        }

        for (const lane of limited ?? []) {
            if (claimsByGroup(lane) && !warnedLimitedGroups.has(lane)) {
                warnedLimitedGroups.add(lane);
                logger?.warn(
                    { lane },
                    'sqlane: jobs of a lane with fair groups have global limits (from another definition, or older '
                    + 'enqueue options): this runner claims the lane FIFO with its limits until it restarts',
                );
            }

            // Its jobs got global limits from their enqueue options: from now on, claimed with their limits
            lanesWithLimits.add(lane);
            learnedLimits.add(lane);
            backlog.add(lane);
        }

        const byLane = new Map(entries.map(entry => [entry.name, entry]));

        for (const job of jobs) {
            startJob(job, job.payload, /** @type {HandlerEntry} */ (byLane.get(job.lane)));
        }

        // Lanes with due jobs left and none claimed: other processes hold them
        return { candidates: stillDue, claimed: jobs.length, lastTieWinner, short };
    }

    /**
     * After a claim: the pointer of each grouped lane goes past the last group that won a tie (`movedPointer`).
     * @param {import('./store/store.js').DueRequest[]} requests
     * @param {readonly ClaimedJob[]} claimed
     * @param {Map<string, import('./fair_groups.js').FairGroup[]>} left Of each grouped lane: the groups with a locked
     *     row that the claim did not take.
     */
    function moveGroupPointers(requests, claimed, left) {
        for (const request of requests) {
            // An unmount during the claim dropped its pointer: none again
            if (request.groups && registry.getEntry(request.name)) {
                const moved = movedPointer({
                    requests: request.groups,
                    claimed: claimed.filter(job => job.lane === request.name),
                    left: left.get(request.name) ?? [],
                    pointer: groupPointers.get(request.name),
                });

                if (moved !== undefined) {
                    groupPointers.set(request.name, moved);
                }
            }
        }
    }

    /**
     * The candidates of lanes with global limits: a claim of those whose keys have room, by share, then their
     * payloads. The claim blocks the jobs with a full key: they leave the due jobs until a release of the key.
     * @param {import('./store/store.js').FoundCandidates} found
     * @param {ReadonlyMap<string, HandlerEntry>} captured The entries of the claim, by lane.
     * @param {number} base The tie pointer of the turn.
     * @returns {Promise<ClaimCounts & { lastTieWinner: number | null }>}
     */
    async function claimAndStartWithKeys({ startable, full }, captured, base) {
        /** @type {number | null} */
        let lastTieWinner = null;

        if (!startable.length && !full.length) {
            return { candidates: 0, claimed: 0, blocked: false, lastTieWinner };
        }

        const { jobs: claimed, blockedKeys, roomKeys, blockedLanes, rateWaits } = await store.claim({
            candidateIds: startable.map(candidate => candidate.id),
            fullIds: full.map(candidate => candidate.id),
            lockToken: lockToken(),
            lockedBy,
            leaseMs: t.leaseMs,
            pick: (locked, held, debts) => {
                const picked = pick(locked, held, debts, { captured, base });

                lastTieWinner = picked.lastTieWinner;

                return picked.chosen;
            },
            withRates: [...startable, ...full].some(candidate => lanesWithRates.has(candidate.lane)),
        });

        // A rate key frees by time: its timer, here
        for (const { key, delayMs } of rateWaits) {
            armRateWake(key, delayMs);
        }

        if (turnLanes().length) {
            // MySQL and MariaDB: jobs behind one of a turn, which has no timer. The unblock tells the next time
            for (const key of blockedKeys.filter(isRateKey)) {
                armRateWake(key, BEHIND_TURNS_MS);
            }
        }

        if (blockedKeys.length) {
            // The due jobs after the blocked ones: the next turn
            for (const lane of blockedLanes) {
                backlog.add(lane);
            }

            const slotKeys = blockedKeys.filter(key => !isRateKey(key));

            if (slotKeys.length) {
                // A release that committed during the claim did not see the blocked jobs
                await unblockKeys(slotKeys);
            }

            unblockPassed(roomKeys);
        }

        const claimedIds = new Set(claimed.map(job => job.id));

        // Neither started nor blocked, such as the second job of a key with one slot: due jobs that no release wakes
        for (const candidate of startable) {
            if (!claimedIds.has(candidate.id)) {
                backlog.add(candidate.lane);
            }
        }

        const result = { candidates: startable.length, claimed: 0, blocked: blockedKeys.length > 0, lastTieWinner };

        if (!claimed.length) {
            return result;
        }

        let payloads;

        try {
            payloads = await store.readPayloads(claimed.map(job => job.id));
        } catch (error) {
            reportError('read_payloads', error);
            await Promise.all(claimed.map(job => store.releaseJob(job, { delayMs: 0, lingerMs: 0 }).catch(
                releaseError => reportError('release', releaseError),
            )));
            await unblockKeys(claimed.flatMap(job => job.limits.map(limit => limit.key)));

            return result;
        }

        for (const job of claimed) {
            startJob(job, { found: payloads.has(job.id), payload: payloads.get(job.id) },
                /** @type {HandlerEntry} */ (captured.get(job.lane)));
        }

        return { ...result, claimed: claimed.length };
    }

    /**
     * @returns {string[]} The handled lanes with a free slot, not paused. A lane over a local rate limit wakes at its
     *     time.
     */
    function lanesWithFreeSlots() {
        // Each poll checks every handled lane: the loop goes over the few with local rate limits only. A loop over all
        // of them cost an idle worker more instructions per poll (its allocations until optimized, then its compile)
        for (const entry of entriesWithLocalRates) {
            // One time for the room and the wake: see below
            const now = nowUs();

            if (!paused.has(entry.name) && freeSlots(entry, now) <= 0) {
                wakeAfterRates(entry, now);
            }
        }

        const entries = registry.entries();
        const runnable = paused.size ? entries.filter(entry => !paused.has(entry.name)) : entries;

        return runnable.filter(entry => freeSlots(entry) > 0).map(entry => entry.name);
    }

    /**
     * One turn of the dispatcher.
     * @returns {Promise<number>} The delay before the next turn (a wake ends it sooner).
     */
    async function dispatch() {
        const scope = takeScope();
        /** @type {Set<string>} */
        let lanes;

        if (scope) {
            lanes = new Set();

            for (const lane of [...scope.claim, ...scope.probe]) {
                const entry = plainEntry(lane);
                // The room and the wake at one time: a rate quota that freed between two reads of the clock left the
                // lane out of the turn with no timer armed, until the poll
                const now = entry?.rates.length ? nowUs() : undefined;

                if (entry && freeSlots(entry, now) > 0) {
                    lanes.add(lane);
                } else if (entry) {
                    // No free slot: the turn after a completion looks at it again, or the time of its rate limit. Its
                    // passed due time no longer wakes a turn
                    (scope.claim.has(lane) ? backlog : wakeProbeLanes).add(lane);
                    unschedule(lane);
                    wakeAfterRates(entry, now);
                }
            }
        } else {
            lanes = new Set(lanesWithFreeSlots().filter(lane => !takesTurns(lane)));
        }

        if (!lanes.size) {
            if (!scope) {
                // A completion probes all lanes. No lane can run here (none mounted, all paused, or no free slot): no
                // probe until the poll, or a wake. The lanes whose due time passed wait in the backlog
                const now = Date.now();

                wakeAll = true;
                fullProbeAt = Math.max(fullProbeAt, now + t.pollIntervalMs);

                for (const [lane, at] of scheduled) {
                    if (at <= now) {
                        backlog.add(lane);
                        unschedule(lane);
                    }
                }
            }

            return nextDelayMs();
        }

        // The lanes of a certain wake: claimed at once, the claim gives their next due time. The others: probed first.
        const direct = scope ? [...lanes].filter(lane => scope.claim.has(lane)) : [];
        const probed = scope ? [...lanes].filter(lane => !scope.claim.has(lane)) : null;
        const probe = probed?.length === 0
            ? []
            : (await store.probe(probed)).filter(row => plainEntry(row.name));
        const now = Date.now();

        if (probed) {
            for (const lane of probed) {
                unschedule(lane);
                backlog.delete(lane);
            }
        } else {
            scheduled.clear();
            earliestScheduled = Infinity;
            backlog.clear();
            fullProbeAt = now + t.pollIntervalMs;
        }

        // A set: a probe of many lanes reads all lanes (MySQL, MariaDB), those of `direct` too. A lane requested twice
        // would lock and claim its jobs twice
        const due = new Set(direct);

        for (const row of probe) {
            if (row.delayMs > 0) {
                schedule(row.name, now + row.delayMs);
            } else {
                // Probed again at the next turns, until none is due
                backlog.add(row.name);

                if (lanes.has(row.name)) {
                    due.add(row.name);
                }
            }
        }

        if (!due.size) {
            return nextDelayMs();
        }

        lanesLeftOut = false;

        const { candidates, claimed, blocked } = await claimAndStart([...due]);

        if (claimed || blocked) {
            // Blocked jobs are not due any more: the search finds those after them now. It ends: a blocked job is due
            // again only once its key has room
            contentionDelayMs = 0;

            return 0;
        }

        if (lanesLeftOut) {
            // The lanes of the next turn: each turn that claims nothing takes its lanes out of the backlog
            return 0;
        }

        if (candidates) {
            // Other processes took them: back off a little
            contentionDelayMs = Math.min(Math.max(contentionDelayMs * 2, 10), 200);

            return contentionDelayMs * (0.5 + Math.random());
        }

        // The due jobs wait for keys: a key release wakes this process, the poll is the fallback
        return nextDelayMs();
    }

    /** @type {Dispatcher['run']} */
    async function run(serverCheck = null) {
        /** The transient errors in a row that the next turns retry at once */
        let transientRetries = 0;
        let pendingCheck = serverCheck;
        /** @type {((passed: boolean) => void) | undefined} */
        let endCheck;

        if (serverCheck) {
            checked = new Promise((resolve) => {
                endCheck = resolve;
            });
        }

        while (state() === 'started') {
            const seenWakes = wakeCount;
            let delayMs;

            if (pendingCheck) {
                try {
                    // oxlint-disable-next-line no-await-in-loop -- once, before the first turn
                    await pendingCheck();
                    pendingCheck = null;
                    endCheck?.(true);
                } catch (error) {
                    reportError('server_check', error);

                    if (error instanceof ConfigError || error instanceof SchemaNotReadyError) {
                        // A wrong dialect, an unsupported version or a schema not migrated: no claim, ever
                        endCheck?.(false);

                        return;
                    }

                    // oxlint-disable-next-line no-await-in-loop -- one try after the other
                    await sleepUntilWake(Math.min(t.pollIntervalMs, 1000), seenWakes);
                    continue;
                }
            }

            try {
                // oxlint-disable-next-line no-await-in-loop -- one turn after the other
                delayMs = await dispatch();
                transientRetries = 0;

                if (othersGo === 'now') {
                    othersGo = 'done';
                    wakeTurns();
                }
            } catch (error) {
                // The lanes of its wakes are lost: all lanes
                wakeAll = true;

                // A deadlock, a serialization failure, a 1020: the turn again at once, before an error event and a
                // back-off. Not a lock wait timeout: the lock is likely still held, and each retry would wait as long
                if (isQuickRetryError(error) && transientRetries < MAX_TRANSIENT_DISPATCH_RETRIES) {
                    transientRetries++;
                    logger?.debug({ err: error, operation: 'dispatch', retry: transientRetries },
                        'sqlane: dispatch failed with a transient error, retried at once');
                    // oxlint-disable-next-line no-await-in-loop -- one turn after the other
                    await sleep(TRANSIENT_RETRY_MIN_MS + (Math.random() * TRANSIENT_RETRY_JITTER_MS));
                    continue;
                }

                transientRetries = 0;
                reportError('dispatch', error);
                delayMs = Math.min(t.pollIntervalMs, 1000);
            }

            // oxlint-disable-next-line no-await-in-loop -- one turn after the other
            await sleepUntilWake(delayMs, seenWakes);
        }

        // Closed before the check passed
        endCheck?.(false);
    }

    async function runTurnsWhenChecked() {
        if (await checked) {
            await runTurns();
        }
    }

    return {
        wake,
        prepare: () => {
            lanesWithLimits = new Set([...registry.lanesWithLimits(), ...learnedLimits]);
            lanesWithRates = new Set(registry.lanesWithRateLimits());
            noteEntries();
            tiePointer = Math.floor(random() * tieSpan());
        },
        added: (entries) => {
            for (const entry of entries) {
                if (entry.definition.globalConcurrencyLimits || entry.definition.globalRateLimits) {
                    lanesWithLimits.add(entry.name);
                }

                if (entry.definition.globalRateLimits) {
                    lanesWithRates.add(entry.name);
                }
            }

            noteEntries();
        },
        removed: (entries) => {
            for (const { name } of entries) {
                if (!registry.getEntry(name)) {
                    if (!learnedLimits.has(name)) {
                        lanesWithLimits.delete(name);
                    }

                    lanesWithRates.delete(name);
                    backlog.delete(name);
                    unschedule(name);
                    groupPointers.delete(name);
                }
            }

            noteEntries();
        },
        setPaused: (lane, isPaused) => {
            if (isPaused) {
                paused.add(lane);
                backlog.delete(lane);
                unschedule(lane);
            } else {
                paused.delete(lane);
            }
        },
        isPaused: lane => paused.has(lane),
        claimAndStart,
        freeSlots,
        claiming: () => claimsInFlight > 0,
        claimsByGroup,
        limitLanes: () => [...lanesWithLimits].filter(lane => registry.getEntry(lane) && !takesTurns(lane)),
        turnLanes: () => lanesOfTurns,
        ended: (keys, group) => {
            turns.ended(keys, group);

            if (!endsGathered) {
                endsGathered = true;
                setImmediate(() => {
                    endsGathered = false;
                    wakeTurns();
                });
            }
        },
        run: async (serverCheck) => {
            await Promise.all([run(serverCheck), runTurnsWhenChecked()]);
        },
    };
}
