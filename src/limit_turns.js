// The choice of a turn: a lane with fair groups and global concurrency limits. The groups come in turn, each starts its
// oldest job, round after round. A group whose oldest job has a full key waits as a whole: oldest first within a group.
// A key of several groups is shared: a claim holds its row while it decides. A key of one group (a limit per customer)
// needs no row: the primary key of the slots guards it. See docs/design.md › Global limits.

import { incrementUs, waitMsOf, waitUs } from './gcra.js';
import { isRateKey } from './rate_keys.js';

/** Sorts after every group (printable ASCII): the jobs without a group come last in the rotation */
const NULL_GROUP_ORDER = '\u007F';

/**
 * @typedef {{ id: string, group: string | null, limits: import('./concurrency_keys.js').GlobalLimit[],
 *     rateLimits: import('./rate_keys.js').GlobalRateLimit[] }} TurnJob
 * @typedef {object} TurnView What a turn read.
 * @property {TurnJob[]} jobs The oldest due jobs of the next groups, oldest first.
 * @property {Map<string, Set<number>>} held The held slots of their keys.
 * @property {(string | null)[]} groups The groups that it read.
 * @property {Map<string, number>} debts Of the held rate keys, in µs.
 * @property {boolean} cut There may be more groups.
 * @property {number | null} nextDelayMs Until the next future job of the lane.
 * @property {LaneRow[]} lanes The lanes that take turns on the held keys.
 */

/**
 * @typedef {{ key: string, lane: string, since: number | null, seenMs: number }} LaneRow `since`: the lane waits
 *     for the key since then. `seenMs`: ago, its last sign of life.
 * @typedef {{ key: string, wait: 'none' | 'keep' | 'back' }} LaneWait `keep`: it waits on, in its place. `back`: it
 *     took a slot and waits for more, behind the other lanes.
 */

/**
 * @typedef {object} TurnChoice
 * @property {TurnJob[]} chosen
 * @property {{ key: string, slot: number, id: string }[]} holds Their slots, in the order of (key, slot).
 * @property {Map<string, string | null>} lastGroups Of each shared key of the chosen jobs: the last group.
 * @property {{ group: string, key: string }[]} full The groups that wait for a full key of their own.
 * @property {Set<string>} waitsFor The shared keys that stopped a group.
 * @property {string | null} fullShared A full shared key for which a group waits.
 * @property {boolean} sharedRoom A shared key of a read job has room after the choice.
 * @property {boolean} sharedFits Without the rows: a job with shared keys could start.
 * @property {boolean} others A job without a shared key was read.
 * @property {number | null} rateWaitMs Until the first group in turn has its quota.
 * @property {boolean} unheld A job has a rate key whose row is not held: learn it, and take the turn again.
 * @property {boolean} ranOut A group had no read job left, and the turn still wanted some.
 */

/**
 * @param {string | null} group
 * @returns {string}
 */
const orderKey = group => group ?? NULL_GROUP_ORDER;

/**
 * @param {readonly (string | null)[]} groups Distinct.
 * @param {string | null} after
 * @returns {(string | null)[]} In turn, from the first group after `after`. Null: from the first group of all.
 */
export function inTurn(groups, after) {
    const sorted = groups.toSorted((a, b) => (orderKey(a) < orderKey(b) ? -1 : 1));
    const isAfter = (/** @type {string | null} */ group) => after !== null && orderKey(group) > orderKey(after);

    return [...sorted.filter(isAfter), ...sorted.filter(group => !isAfter(group))];
}

/**
 * @param {readonly TurnJob[]} jobs
 * @returns {string[]} The keys that jobs of two groups or more carry.
 */
export function sharedKeysOf(jobs) {
    /** @type {Map<string, string | null>} */
    const groupOf = new Map();
    /** @type {Set<string>} */
    const shared = new Set();

    for (const { group, limits, rateLimits } of jobs) {
        for (const { key } of [...limits, ...rateLimits]) {
            // Its row is the truth of a rate key: held in any case
            if (isRateKey(key) || (groupOf.has(key) && groupOf.get(key) !== group)) {
                shared.add(key);
            }

            groupOf.set(key, group);
        }
    }

    return [...shared];
}

/** A waiting lane without a sign of life for so long keeps no slot free: its processes stopped, or paused it */
const LANE_GONE_MS = 3000;
/** A waiting lane renews its sign of life after this */
const LANE_SEEN_MS = 900;

/**
 * The lanes that wait for a key take turns too: a turn leaves a free slot for each lane that waits longer. The order is
 * total and decided with the row of the key held, so the lane that waits longest is never held back.
 * @param {readonly LaneRow[]} rows
 * @param {string} lane
 * @returns {{ key: string, lane: string }[]} The lanes before this one.
 */
export function lanesBefore(rows, lane) {
    const own = new Map(rows.filter(row => row.lane === lane).map(row => [row.key, row.since]));

    return rows.filter(row => row.lane !== lane && row.since !== null && row.seenMs < LANE_GONE_MS
        && row.since < (own.get(row.key) ?? Infinity)).map(({ key, lane: other }) => ({ key, lane: other }));
}

/**
 * What a turn writes about its lane: that it uses the key, once; and, when other lanes use the key too, how it waits.
 * @param {readonly LaneRow[]} rows
 * @param {string} lane
 * @param {readonly string[]} keys The held keys.
 * @param {TurnChoice} choice
 * @returns {LaneWait[]}
 */
export function waitsOf(rows, lane, keys, { waitsFor, lastGroups }) {
    /** @type {LaneWait[]} */
    const waits = [];

    for (const key of keys) {
        const own = rows.find(row => row.key === key && row.lane === lane);
        const alone = !rows.some(row => row.key === key && row.lane !== lane);
        /** @type {LaneWait['wait']} */
        let wait = 'none';

        if (!alone && waitsFor.has(key)) {
            wait = lastGroups.has(key) ? 'back' : 'keep';
        }

        const isNew = !own && (waitsFor.has(key) || lastGroups.has(key));

        const changed = own && (wait === 'none'
            ? own.since !== null
            : wait === 'back' || own.since === null || own.seenMs > LANE_SEEN_MS);

        if (isNew || changed) {
            waits.push({ key, wait });
        }
    }

    return waits;
}

/**
 * @param {TurnView} view
 * @param {object} params
 * @param {string | null} params.after The group after which the turn starts.
 * @param {number} params.want The most jobs to start.
 * @param {ReadonlySet<string>} params.shared
 * @param {readonly { key: string }[]} [params.kept] A slot of the key to leave free, each.
 * @param {boolean} params.withShared False: a look without the rows of the shared keys. Their jobs are left alone.
 * @returns {TurnChoice}
 */
export function chooseTurn({ jobs, held, debts }, { after, want, shared, withShared, kept = [] }) {
    /** @type {Map<string | null, TurnJob[]>} */
    const byGroup = new Map();

    for (const job of jobs) {
        byGroup.set(job.group, [...byGroup.get(job.group) ?? [], job]);
    }

    let groups = inTurn([...byGroup.keys()], after);
    const taken = new Map([...held].map(([key, slots]) => [key, new Set(slots)]));
    /** @type {TurnChoice} */
    const choice = {
        chosen: [], holds: [], lastGroups: new Map(), full: [],
        waitsFor: new Set(), fullShared: null, sharedRoom: false, sharedFits: false,
        rateWaitMs: null, unheld: false,
        others: jobs.some(job => ![...job.limits, ...job.rateLimits].some(({ key }) => shared.has(key))), ranOut: false,
    };
    const isFull = (/** @type {import('./concurrency_keys.js').GlobalLimit} */ { key, max }) => (
        (taken.get(key)?.size ?? 0) + kept.filter(each => each.key === key).length >= max);
    const used = new Map(debts);
    /** @type {Set<string>} The rate keys kept for the first group that does not fit */
    const keptRates = new Set();
    const limitsRead = jobs.flatMap(job => job.limits);

    while (groups.length && choice.chosen.length < want) {
        /** @type {(string | null)[]} */
        const next = [];

        for (const group of groups) {
            const job = byGroup.get(group)?.shift();

            if (choice.chosen.length >= want) {
                break;
            }

            if (!job) {
                choice.ranOut = true;
            } else if (job.limits.some(isFull)) {
                const own = job.limits.find(limit => !shared.has(limit.key) && isFull(limit));

                for (const { key } of job.limits.filter(limit => shared.has(limit.key) && isFull(limit))) {
                    choice.waitsFor.add(key);
                    choice.fullShared = key;
                }

                if (own && group !== null && (held.get(own.key)?.size ?? 0) >= own.max) {
                    choice.full.push({ group, key: own.key });
                }
            } else if (withShared && !fitsRates(job)) {
                // Its group waits
            } else if (!withShared && [...job.limits, ...job.rateLimits].some(({ key }) => shared.has(key))) {
                choice.sharedFits = true;
            } else {
                take(job);
                next.push(group);
            }
        }

        groups = next;
    }

    choice.sharedRoom = limitsRead.some(limit => shared.has(limit.key) && !isFull(limit));
    choice.holds.sort((a, b) => (a.key === b.key ? a.slot - b.slot : Number(a.key > b.key) - Number(a.key < b.key)));

    return choice;

    /**
     * The first group in turn that has no quota keeps it: time alone frees it, so a job of a high cost, or with two
     * keys, is not passed over by others for ever. Its other rate keys are kept too, for one interval of theirs at
     * most.
     * @param {TurnJob} job
     * @returns {boolean}
     */
    function fitsRates({ rateLimits }) {
        if (rateLimits.some(({ key }) => !debts.has(key))) {
            choice.unheld = true;

            return false;
        }

        if (rateLimits.some(({ key }) => keptRates.has(key))) {
            return false;
        }

        const waits = rateLimits.map(limit => waitUs(used.get(limit.key) ?? 0, limit));
        const wait = Math.max(0, ...waits);

        if (wait <= 0) {
            return true;
        }

        for (const [at, limit] of rateLimits.entries()) {
            if (waits[at] > 0 || wait <= incrementUs(limit)) {
                keptRates.add(limit.key);
                choice.fullShared ??= limit.key;
            }
        }

        choice.rateWaitMs = Math.min(choice.rateWaitMs ?? Infinity, Math.max(1, waitMsOf(wait)));

        return false;
    }

    /** @param {TurnJob} job */
    function take(job) {
        for (const limit of job.rateLimits) {
            used.set(limit.key, (used.get(limit.key) ?? 0) + incrementUs(limit));
            choice.lastGroups.set(limit.key, job.group);
        }

        for (const { key } of job.limits) {
            const slots = taken.get(key) ?? new Set();
            let slot = 0;

            while (slots.has(slot)) {
                slot++;
            }

            taken.set(key, slots.add(slot));
            choice.holds.push({ key, slot, id: job.id });

            if (shared.has(key)) {
                choice.lastGroups.set(key, job.group);
            }
        }

        choice.chosen.push(job);
    }
}
