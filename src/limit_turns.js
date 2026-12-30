// The choice of a turn: a lane with fair groups and global concurrency limits. The groups come in turn, each starts its
// oldest job, round after round. A job waits for its full keys. A younger job of the group passes it only if it carries
// none of these keys: oldest first within a group and a limit.
// A key of several groups is shared: a claim holds its row while it decides. A key of one group (a limit per customer)
// needs no row: the primary key of the slots guards it. See docs/design.md › Global limits.

import { incrementUs, waitMsOf, waitUs } from './gcra.js';
import { isRateKey } from './rate_keys.js';

/** Sorts after every group (printable ASCII): the jobs without a group come last in the rotation */
const NULL_GROUP_ORDER = '\u007F';

/**
 * @typedef {{ id: string, group: string | null, line: string | null,
 *     limits: import('./concurrency_keys.js').GlobalLimit[],
 *     rateLimits: import('./rate_keys.js').GlobalRateLimit[] }} TurnJob
 * @typedef {object} TurnView What a turn read.
 * @property {TurnJob[]} jobs The oldest due jobs of each line of the next groups, oldest first. A line: the jobs of a
 *     group with the same keys. `line` null: the oldest jobs of the group, of any line.
 * @property {number} perLine The most jobs of a line that it read.
 * @property {Set<string | null>} cutGroups The groups with more lines than it read.
 * @property {boolean} blocked There are blocked jobs, of any lane.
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
 * @property {{ group: string | null, key: string }[]} full The groups whose lines all wait: their full keys. A shared
 *     key only for a group with more lines than the turn read.
 * @property {Set<string>} waitsFor The shared keys that stopped a group.
 * @property {string | null} fullShared A full shared key for which a group waits.
 * @property {boolean} sharedRoom A shared key of a read job has room after the choice.
 * @property {boolean} sharedFits Without the rows: a job with shared keys could start.
 * @property {boolean} others A job without a shared key was read.
 * @property {number | null} rateWaitMs Until the first group in turn has its quota.
 * @property {boolean} unheld A job has a rate key whose row is not held: learn it, and take the turn again.
 * @property {boolean} unread A group waits by its oldest jobs, and its other lines are not read: they may start.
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
 * @param {ReadonlySet<string>} [params.busy] Keys left to the turns that hold their rows: as full.
 * @param {boolean} params.withShared False: a look without the rows of the shared keys. Their jobs are left alone.
 * @returns {TurnChoice}
 */
export function chooseTurn({ jobs, held, debts, perLine, cutGroups }, {
    after, want, shared, withShared, kept = [], busy = new Set(),
}) {
    // The row of a rate key is its truth: held in any case
    const isShared = (/** @type {string} */ key) => isRateKey(key) || shared.has(key);
    /** @type {Map<string | null, TurnJob[][]>} */
    const linesOf = new Map();
    /** @type {Map<string, TurnJob[]>} */
    const lineOf = new Map();
    const age = new Map(jobs.map((job, at) => [job.id, at]));
    const ageOf = (/** @type {TurnJob[]} */ line) => age.get(line[0].id) ?? 0;

    for (const job of jobs) {
        const name = JSON.stringify([job.group, job.line ?? job.limits.map(({ key }) => key)]);
        const line = lineOf.get(name) ?? [];

        if (!line.length) {
            lineOf.set(name, line);
            linesOf.set(job.group, [...linesOf.get(job.group) ?? [], line]);
        }

        line.push(job);
    }

    /** The lines that may have more jobs than the read ones */
    const cutLines = new Set([...lineOf.values()].filter(line => line[0].line !== null && line.length >= perLine));
    /** The groups with their oldest jobs only */
    const shortGroups = new Set(jobs.filter(job => job.line === null).map(job => job.group));
    let groups = inTurn([...linesOf.keys()], after);
    const taken = new Map([...held].map(([key, slots]) => [key, new Set(slots)]));
    /** @type {TurnChoice} */
    const choice = {
        chosen: [], holds: [], lastGroups: new Map(), full: [],
        waitsFor: new Set(), fullShared: null, sharedRoom: false, sharedFits: false,
        rateWaitMs: null, unheld: false, unread: false,
        others: jobs.some(job => ![...job.limits, ...job.rateLimits].some(({ key }) => isShared(key))), ranOut: false,
    };
    const isFull = (/** @type {import('./concurrency_keys.js').GlobalLimit} */ { key, max }) => (
        busy.has(key) || (taken.get(key)?.size ?? 0) + kept.filter(each => each.key === key).length >= max);
    const used = new Map(debts);
    /** @type {Set<string>} The keys that this turn took a slot or quota of */
    const filled = new Set();
    /** @type {Set<string>} The rate keys kept for the first group that does not fit */
    const keptRates = new Set();
    const limitsRead = jobs.flatMap(job => job.limits);

    while (groups.length && choice.chosen.length < want) {
        /** @type {(string | null)[]} */
        const next = [];

        for (const group of groups) {
            if (choice.chosen.length >= want) {
                break;
            }

            const lines = /** @type {TurnJob[][]} */ (linesOf.get(group));
            const line = nextLine(group, lines);

            if (line) {
                take(/** @type {TurnJob} */ (line.shift()));

                if (line.length || !cutLines.has(line)) {
                    next.push(group);
                } else {
                    // The next job of the line is not read: it may be older than the other heads
                    choice.ranOut = true;
                }
            }
        }

        groups = next;
    }

    choice.sharedRoom = limitsRead.some(limit => isShared(limit.key) && !isFull(limit));
    choice.holds.sort((a, b) => (a.key === b.key ? a.slot - b.slot : Number(a.key > b.key) - Number(a.key < b.key)));

    return choice;

    /**
     * The oldest job of a group that may start: a younger one passes an older one only if they wait for no key in
     * common. The oldest job of a line stands for its line: the others have the same keys.
     * @param {string | null} group
     * @param {TurnJob[][]} lines
     * @returns {TurnJob[] | null} Its line.
     */
    function nextLine(group, lines) {
        /** @type {Set<string>} */
        const waits = new Set();
        const byAge = lines.filter(line => line.length).toSorted((x, y) => ageOf(x) - ageOf(y));

        for (const line of byAge) {
            const [job] = line;
            const keys = [...job.limits, ...job.rateLimits].map(({ key }) => key);

            if (!keys.some(key => waits.has(key)) && fits(job, waits)) {
                return line;
            }
        }

        if (shortGroups.has(group)) {
            // The jobs after the read ones are younger: its lines may tell more
            choice.unread ||= byAge.length > 0;
            choice.ranOut = true;
        } else if (byAge.length) {
            // All its lines wait, by their first job: only full keys, not those that this turn filled
            const own = [...waits].filter(key => cutGroups.has(group) || (group !== null && !isShared(key)));

            choice.full.push(...own.filter(key => !filled.has(key) && !busy.has(key)).map(key => ({ group, key })));
        }

        return null;
    }

    /**
     * @param {TurnJob} job
     * @param {Set<string>} waits The keys that it waits for are added.
     * @returns {boolean}
     */
    function fits(job, waits) {
        const full = job.limits.filter(isFull);

        for (const { key } of full) {
            waits.add(key);

            if (isShared(key)) {
                choice.waitsFor.add(key);
                choice.fullShared = key;
            }
        }

        if (full.length || (withShared && !fitsRates(job, waits))) {
            return false;
        }

        if (!withShared && [...job.limits, ...job.rateLimits].some(({ key }) => isShared(key))) {
            choice.sharedFits = true;

            addKeys(waits, [...job.limits, ...job.rateLimits]);

            return false;
        }

        return true;
    }

    /**
     * The first group in turn that has no quota keeps it: time alone frees it, so a job of a high cost, or with two
     * keys, is not passed over by others for ever. Its other rate keys are kept too, for one interval of theirs at
     * most.
     * @param {TurnJob} job
     * @param {Set<string>} waits The keys that it waits for are added.
     * @returns {boolean}
     */
    function fitsRates({ rateLimits }, waits) {
        const unheld = rateLimits.filter(({ key }) => !debts.has(key));

        if (unheld.length) {
            choice.unheld = true;
            addKeys(waits, unheld);

            return false;
        }

        const keptKeys = rateLimits.filter(({ key }) => keptRates.has(key));

        if (keptKeys.length) {
            addKeys(waits, keptKeys);

            return false;
        }

        const waitsUs = rateLimits.map(limit => waitUs(used.get(limit.key) ?? 0, limit));
        const wait = Math.max(0, ...waitsUs);

        if (wait <= 0) {
            return true;
        }

        for (const [at, limit] of rateLimits.entries()) {
            if (waitsUs[at] > 0) {
                waits.add(limit.key);
            }

            if (waitsUs[at] > 0 || wait <= incrementUs(limit)) {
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
            filled.add(limit.key);
        }

        for (const { key } of job.limits) {
            const slots = taken.get(key) ?? new Set();
            let slot = 0;

            while (slots.has(slot)) {
                slot++;
            }

            taken.set(key, slots.add(slot));
            choice.holds.push({ key, slot, id: job.id });
            filled.add(key);

            if (isShared(key)) {
                choice.lastGroups.set(key, job.group);
            }
        }

        choice.chosen.push(job);
    }
}

/**
 * @param {Set<string>} keys
 * @param {readonly { key: string }[]} limits Their keys are added.
 */
function addKeys(keys, limits) {
    for (const { key } of limits) {
        keys.add(key);
    }
}
