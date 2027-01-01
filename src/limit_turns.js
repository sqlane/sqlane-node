// The choice of a turn (turns.js). Each waiting job is in one place:
// - ready: no key is known to stop it;
// - at home: it carries a key without a value (`name`), which all groups share, and waits there from its enqueue;
// - in the line of a key: it waits for this key, such as `name:value`.
// The turn goes round the places with room, and in each from group to group, after the last one that started. A job
// starts when all its keys have room. It waits behind the line of a key that it carries, and a younger job of its group
// passes it only without the key that it waits for: oldest first within a group and a limit. A place with room where
// nothing could start is clogged: its jobs move to the keys that they wait for.
import { incrementUs, waitMsOf, waitUs } from './gcra.js';
import { isRateKey } from './rate_keys.js';

/**
 * A place to read. `ready`: pending, key ''. The home of a key: pending. The line of a key: blocked.
 * @typedef {{ status: 'pending' | 'blocked', lane: string, key: string, after: string | null }} PlaceRequest
 * @typedef {{ id: string, lane: string, group: string, runAtMs: number, behind: string[],
 *     limits: import('./concurrency_keys.js').GlobalLimit[],
 *     rateLimits: import('./rate_keys.js').GlobalRateLimit[] }} TurnJob `group`: chr(127) for none, after the others.
 *     `behind`: the keys for which an older job of the group waits in another place.
 * @typedef {PlaceRequest & { exists: boolean, room: number, cut: boolean, depth: number,
 *     jobs: TurnJob[] }} Place `exists`: it has jobs. `cut`: it has more groups than the read ones. `depth`: the most
 *     jobs read of a group.
 * @typedef {{ lastGroup: string | null, keptMs: number | null }} KeyRow The held row of a key. `keptMs`: a slot stays
 *     free for a job with two homes, for so long still. Negative: since when no more.
 * @typedef {{ key: string, lane: string, since: number | null, seenMs: number }} LaneRow `since`: the lane waits
 *     for the key since then. `seenMs`: ago, its last sign of life.
 * @typedef {{ key: string, lane: string, wait: 'none' | 'keep' | 'back' }} LaneWait `keep`: it waits on, in its place.
 *     `back`: it took a slot and waits for more, behind the other lanes.
 */

/**
 * @typedef {object} TurnView What a turn read.
 * @property {Place[]} places
 * @property {Map<string, Set<number>>} held The held slots of the keys.
 * @property {Map<string, number>} debts Of the rate keys of the held rows and of the jobs, in µs. None: no debt.
 * @property {Set<string>} lines The keys of the jobs with a line of these lanes.
 * @property {string[]} openHomes The other homes of these lanes with room.
 * @property {boolean} fullHomes There are homes without room.
 * @property {string | null} [lastHome] There are more homes after this one that were not read.
 * @property {number | null} waitMs Until a rate key without quota has some.
 * @property {{ key: string, lane: string }[]} others The lanes of other processes with a line of a key that was read.
 * @property {LaneRow[]} lanes The lanes that take turns on the held keys.
 * @property {boolean} blocked There are blocked jobs, of any lane.
 * @property {number | null} nextDelayMs Until the next future job of the lanes.
 */

/**
 * @typedef {object} TurnChoice
 * @property {TurnJob[]} chosen
 * @property {{ key: string, slot: number, id: string }[]} holds Their slots, in the order of (key, slot).
 * @property {Map<string, string>} homes Of the chosen jobs with a home: its key.
 * @property {Map<string, string>} lastGroups Of the held keys that the chosen jobs carry: the last group.
 * @property {string | null} lastReady The last group that started from the ready jobs.
 * @property {{ status: 'pending' | 'blocked', lane: string, place: string, group: string, key: string,
 *     home: boolean, most: number }[]} moves The groups whose oldest jobs go to the key that they wait for, at most
 *     `most` of each.
 * @property {Set<string>} rows The keys whose rows are missing for a job that could start.
 * @property {Set<string>} reads The places of these jobs.
 * @property {Set<string>} idle The keys whose places have room and jobs, though none could start or has to move.
 * @property {Map<string, Set<string>>} waiting Of the held keys: the lanes with jobs left that could start with a slot
 *     of it: not those that wait for another key.
 * @property {{ key: string, lane: string, others: string[] }[]} stuck The lanes that started nothing at a held key with
 *     a slot for them. `others`: the other keys of their jobs.
 * @property {Set<string>} hungry The lanes with jobs left that could start with more slots of the process.
 * @property {number | null} rateWaitMs Until the first group in turn has its quota.
 * @property {Set<string>} keeps The keys that keep a slot from now on, for a job with two homes.
 * @property {number | null} keptForMs Until a kept slot is free for all.
 * @property {Set<string>} left The keys whose places have room and jobs still, for want of a slot or of a read: the
 *     next turn reads them again.
 * @property {Set<string>} usedKeeps The keys whose kept slot a job with two homes took.
 * @property {Set<string>} served The keys of the places that started a job; '' for the ready jobs.
 * @property {boolean} more A place with room has jobs that were not read.
 */

/** A job waits for the rows of its keys: no key has this name */
const ROWS = '\n';
/** A slot of a key stays free for so long for a job that needs a slot of another home too */
export const KEEP_MS = 100;
/**
 * And not again before this, also when a job took it: a key whose other key never frees loses little, and a stream of
 * such jobs does not keep a slot free nearly always
 */
const KEEP_PAUSE_MS = 1000;
/** A waiting lane without a sign of life for so long keeps no slot free: its processes stopped, or paused it */
const LANE_GONE_MS = 800;
/** A lane that was not seen for so long does not use the key any more. One that does says so more often */
export const LANE_USED_MS = 3_600_000;
/** A waiting lane renews its sign of life after this */
const LANE_SEEN_MS = 300;

/**
 * @param {Partial<import('./types.js').LaneDefinition>} [lane]
 * @returns {boolean} It has fair groups and global limits: its jobs start in turns, not by the claims of other lanes.
 */
export const takesTurns = lane => Boolean(lane?.fairGroup && (lane.globalConcurrencyLimits || lane.globalRateLimits));

/**
 * @param {string} key
 * @returns {boolean} The limit has no value: many groups share it, and its jobs are at home there from their enqueue.
 */
export const isHome = key => !key.includes(':');

/**
 * @param {{ limits: readonly { key: string }[], rateLimits: readonly { key: string }[] }} job
 * @returns {string | null} The key where the job is at home.
 */
export const homeOf = ({ limits, rateLimits }) => (
    [...limits, ...rateLimits].find(({ key }) => isHome(key))?.key ?? null);

/**
 * @param {{ limits: readonly { key: string }[], rateLimits: readonly { key: string }[] }} job
 * @returns {string[]} The keys whose rows a turn holds while it starts the job.
 */
const rowsOf = ({ limits, rateLimits }) => (
    [...limits, ...rateLimits].map(({ key }) => key).filter(key => isHome(key) || isRateKey(key)));

/**
 * @param {readonly string[]} groups Distinct.
 * @param {string | null} after
 * @returns {string[]} In turn, from the first group after `after`.
 */
export function inTurn(groups, after) {
    const sorted = groups.toSorted((a, b) => (a < b ? -1 : 1));
    const first = sorted.findIndex(group => group > (after ?? ''));

    return first === -1 ? sorted : [...sorted.slice(first), ...sorted.slice(0, first)];
}

/**
 * @param {LaneRow} row
 * @returns {boolean} It waits for the key, and its process lives.
 */
const isWaiting = row => row.since !== null && row.seenMs >= 0 && row.seenMs < LANE_GONE_MS;

/**
 * The lanes of other processes that wait for a key take turns too: a turn leaves a free slot for each that waits
 * longer. The order is total and decided with the row of the key held: the lane that waits longest is never held back.
 * @param {readonly LaneRow[]} rows
 * @param {readonly string[]} own The lanes of this process.
 * @returns {{ key: string, lane: string }[]} The lanes before the own ones.
 */
export function lanesBefore(rows, own) {
    const since = (/** @type {string} */ key) => Math.min(Infinity, ...rows
        .filter(row => row.key === key && own.includes(row.lane) && row.since !== null).map(row => Number(row.since)));

    return rows.filter(row => !own.includes(row.lane) && isWaiting(row) && Number(row.since) < since(row.key))
        .map(({ key, lane }) => ({ key, lane }));
}

/**
 * What a turn writes about its lanes: that they use the key, once; and, when lanes of other processes use it, how they
 * wait.
 * @param {readonly LaneRow[]} rows
 * @param {readonly string[]} own
 * @param {TurnChoice} choice
 * @param {(lane: string) => boolean} canStart The lane has a free slot of its process after the turn. Without one, it
 *     could not take a slot of the key: nobody has to leave it one.
 * @returns {LaneWait[]}
 */
export function waitsOf(rows, own, { waiting, chosen }, canStart) {
    /** @type {LaneWait[]} */
    const waits = [];

    for (const [key, lanes] of waiting) {
        const beside = rows.some(row => row.key === key && !own.includes(row.lane));

        for (const lane of own) {
            const row = rows.find(each => each.key === key && each.lane === lane);
            const started = chosen.some(job => job.lane === lane && job.limits.some(limit => limit.key === key));
            /** @type {LaneWait['wait']} */
            let wait = 'none';

            if (beside && lanes.has(lane) && canStart(lane)) {
                wait = started ? 'back' : 'keep';
            }

            if (row ? isStale(row, wait) : started || lanes.has(lane)) {
                waits.push({ key, lane, wait });
            }
        }
    }

    return waits;
}

/**
 * @param {LaneRow} row
 * @param {LaneWait['wait']} wait
 * @returns {boolean} The row does not say it.
 */
function isStale(row, wait) {
    if (wait === 'none') {
        return row.since !== null || row.seenMs < 0 || row.seenMs > LANE_USED_MS / 4;
    }

    return wait === 'back' || row.since === null || row.seenMs < 0 || row.seenMs > LANE_SEEN_MS;
}

/**
 * The jobs of the places of one key, by group. Several lanes with the same key and group share a line.
 * @typedef {{ key: string, places: Place[], groups: string[], jobsOf: Map<string, TurnJob[]>, at: number,
 *     started: number, waiting: Map<string, { job: TurnJob, key: string }>, more: Set<string>,
 *     skipped: boolean }} Queue `more`: the lanes with a group whose next jobs are not read. `skipped`: a group kept
 *     its turn for the next turn, which holds the rows of its job.
 */

/**
 * @param {PlaceRequest} place
 * @returns {boolean} Ready, or a home. Else a line.
 */
const isPending = ({ status, key }) => status === 'pending' || isHome(key);

/**
 * @param {TurnView} view
 * @param {object} params
 * @param {number} params.want The most jobs to start.
 * @param {(lane: string) => number} params.freeOf The jobs of the lane that may start.
 * @param {ReadonlySet<string>} params.rows The keys whose rows are held.
 * @param {readonly { key: string }[]} [params.kept] A slot of the key to leave free, each.
 * @param {ReadonlyMap<string, number | null>} [params.keptMs] Of the held keys (`KeyRow`).
 * @param {(lane: string, key: string) => boolean} [params.isStuck] The jobs of the lane at the key wait for other keys,
 *     as an earlier turn read: while the key is full, they are not read.
 * @param {(key: string) => number} [params.since] Since when the place of a key waits for its turn ('': the ready
 *     jobs). The round starts with the longest.
 * @returns {TurnChoice}
 */
export function chooseTurn(view, {
    want, freeOf, rows, kept = [], keptMs = new Map(), isStuck = () => false, since = () => 0,
}) {
    const { held, debts, lines } = view;
    const taken = new Map([...held].map(([key, slots]) => [key, new Set(slots)]));
    const used = new Map(debts);
    /** @type {Map<string, number>} */
    const startedOf = new Map();
    /** @type {Set<string>} The rate keys kept for the first group that has no quota */
    const keptRates = new Set();
    /** @type {TurnChoice} */
    const choice = {
        chosen: [], holds: [], homes: new Map(), lastGroups: new Map(), lastReady: null,
        moves: [], rows: new Set(), reads: new Set(), idle: new Set(),
        waiting: new Map(), rateWaitMs: null, more: false,
        keeps: new Set(), keptForMs: null, left: new Set(), usedKeeps: new Set(),
        served: new Set(), hungry: new Set(), stuck: [],
    };
    /** @type {Set<string>} */
    const startedIds = new Set();
    /** @type {Set<string>} The jobs that start in the next turn, which holds their rows: their slots stay free */
    const reserved = new Set();
    /** @type {Map<string, number>} Their slots, by key */
    const reservedSlots = new Map();
    const placeOf = new Map(view.places.flatMap(place => place.jobs.map(job => [job.id, place])));
    const queues = queuesOf(view.places);
    const active = queues.toSorted((a, b) => since(a.key) - since(b.key));

    const isDone = () => choice.chosen.length + reserved.size >= want;

    while (active.length && !isDone()) {
        for (let at = 0; at < active.length && !isDone();) {
            if (startNext(active[at])) {
                at++;
            } else {
                active.splice(at, 1);
            }
        }
    }

    for (const queue of queues) {
        finish(queue);

        for (const job of leftOf(queue).filter(each => needsOnly(each, null))) {
            choice.hungry.add(job.lane);
        }
    }

    choice.holds.sort((a, b) => (a.key === b.key ? a.slot - b.slot : Number(a.key > b.key) - Number(a.key < b.key)));

    return choice;

    /**
     * @param {Queue} queue
     * @returns {boolean} False: none of its groups can start a job.
     */
    function startNext(queue) {
        while (queue.groups.length && !isDone()) {
            queue.at %= queue.groups.length;

            const group = queue.groups[queue.at];
            const { job, isSkipped } = nextOf(queue, group);

            if (job && !isSkipped) {
                const jobs = /** @type {TurnJob[]} */ (queue.jobsOf.get(group));

                take(job, queue);
                jobs.splice(jobs.indexOf(job), 1);

                if (!jobs.length) {
                    // The next jobs of the group are not read
                    queue.groups.splice(queue.at, 1);
                    queue.more.add(job.lane);
                } else {
                    queue.at++;
                }

                return true;
            }

            // Not of the ready jobs: they have no turn that others could take
            if (job && queue.key !== '') {
                // The groups after it start what is left beside its slot
                reserve(job);
                queue.skipped = true;
            }

            queue.groups.splice(queue.at, 1);
        }

        return false;
    }

    /** @param {TurnJob} job */
    function reserve(job) {
        if (reserved.has(job.id)) {
            return;
        }

        reserved.add(job.id);

        for (const { key } of job.limits) {
            reservedSlots.set(key, (reservedSlots.get(key) ?? 0) + 1);
        }

        for (const limit of job.rateLimits) {
            used.set(limit.key, (used.get(limit.key) ?? 0) + incrementUs(limit));
        }
    }

    /**
     * @param {Queue} queue
     * @param {string} group
     * @returns {{ job: TurnJob | null, isSkipped: boolean }} Its oldest job that may start. `isSkipped`: in the next
     *     turn, as this one does not hold the rows of all its keys.
     */
    function nextOf(queue, group) {
        /** @type {Set<string>} The keys that older jobs wait for */
        const waits = new Set();

        for (const job of (queue.jobsOf.get(group) ?? []).filter(each => !startedIds.has(each.id))) {
            const key = waitKeyOf(job, queue.key, waits);

            if (key === null) {
                return { job, isSkipped: false };
            }

            if (key === ROWS) {
                return { job, isSkipped: true };
            }

            if (key !== '') {
                waits.add(key);

                if (!queue.waiting.has(`${group}\n${key}`)) {
                    queue.waiting.set(`${group}\n${key}`, { job, key });
                }
            }
        }

        return { job: null, isSkipped: false };
    }

    /**
     * @param {TurnJob} job
     * @param {string} place The key of its place.
     * @param {ReadonlySet<string>} waits
     * @returns {string | null} The key that it waits for; '' for a slot of its lane; ROWS for the rows of its keys;
     *     null: it may start.
     */
    function waitKeyOf(job, place, waits) {
        const home = homeOf(job);
        const keys = [...job.limits, ...job.rateLimits].map(({ key }) => key);

        if (place === '' && home !== null) {
            // From the enqueue or the unblock of an old worker
            return home;
        }

        if ((startedOf.get(job.lane) ?? 0) >= freeOf(job.lane)) {
            return '';
        }

        const homes = keys.filter(isHome);
        const twoHomes = homes.length > 1;
        const full = job.limits.find(({ key, max }) => (taken.get(key)?.size ?? 0)
            + (reservedSlots.get(key) ?? 0) + kept.filter(each => each.key === key).length
            + Number(!twoHomes && isKept(key)) >= max);

        if (twoHomes && full && full.key !== place && isHome(full.key)) {
            keepSlots(homes);
        }

        const behind = keys.find(key => waits.has(key) || (place === '' ? lines.has(key) : job.behind.includes(key)));

        if (full || behind !== undefined) {
            return full?.key ?? behind ?? '';
        }

        const needed = rowsOf(job);
        // Without quota, whether its row is held or not: only time gives some. Had the job to hold the row first, it
        // would reserve a slot for the next turn, which holds this row, and not that of the group before
        const hasQuota = job.rateLimits.every(limit => waitUs(debts.get(limit.key) ?? 0, limit) <= 0);

        if (hasQuota && needed.some(key => !rows.has(key))) {
            // All of them, and its place: the next turn holds and reads only what it is told
            for (const key of needed) {
                choice.rows.add(key);
            }

            if (place !== '') {
                choice.reads.add(place);
            }

            return ROWS;
        }

        if (!twoHomes && job.rateLimits.some(({ key }) => isKept(key))) {
            const keptLimit = /** @type {{ key: string }} */ (job.rateLimits.find(({ key }) => isKept(key)));

            keepSlots([keptLimit.key]);

            return keptLimit.key;
        }

        const rate = rateWaitOf(job);

        if (twoHomes && rate !== null && rate !== place && isHome(rate)) {
            keepSlots(homes);
        }

        return rate;
    }

    /**
     * @param {string} key
     * @returns {boolean} One of its slots is only for a job with two homes.
     */
    function isKept(key) {
        return choice.keeps.has(key) || (keptMs.get(key) ?? 0) > 0;
    }

    /**
     * It is the turn of a job with two homes, and the other one is full: without a kept slot, it would start only when
     * both have room by chance. The free one stays, and the next room of the full one is for it. In the rows of the
     * keys: all processes keep them, and none has to remember it. Not again soon after nobody took it.
     * @param {readonly string[]} keys Its homes.
     */
    function keepSlots(keys) {
        const canKeep = keys.every((key) => {
            const ms = keptMs.get(key) ?? null;

            return rows.has(key) && (isKept(key) || ms === null || ms < -KEEP_PAUSE_MS);
        });

        for (const key of canKeep ? keys : []) {
            if (!isKept(key)) {
                choice.keeps.add(key);
            }

            choice.keptForMs = Math.min(choice.keptForMs ?? Infinity,
                choice.keeps.has(key) ? KEEP_MS : Number(keptMs.get(key)));
        }
    }

    /**
     * The first group in turn that has no quota keeps it: time alone frees it, so a job of a high cost is not passed
     * over by cheap ones for ever.
     * @param {TurnJob} job
     * @returns {string | null}
     */
    function rateWaitOf({ rateLimits }) {
        const keptKey = rateLimits.find(({ key }) => keptRates.has(key))?.key;

        if (keptKey !== undefined) {
            return keptKey;
        }

        const waitsUs = rateLimits.map(limit => waitUs(used.get(limit.key) ?? 0, limit));
        const wait = Math.max(0, ...waitsUs);

        if (wait <= 0) {
            return null;
        }

        for (const [at, limit] of rateLimits.entries()) {
            // The other rate keys for one interval of theirs at most
            if (waitsUs[at] > 0 || wait <= incrementUs(limit)) {
                keptRates.add(limit.key);
            }
        }

        choice.rateWaitMs = Math.min(choice.rateWaitMs ?? Infinity, Math.max(1, waitMsOf(wait)));

        return rateLimits[waitsUs.indexOf(wait)].key;
    }

    /**
     * @param {TurnJob} job
     * @param {Queue} queue
     */
    function take(job, queue) {
        const home = homeOf(job);

        for (const { key } of job.limits) {
            const slots = taken.get(key) ?? new Set();
            let slot = 0;

            while (slots.has(slot)) {
                slot++;
            }

            taken.set(key, slots.add(slot));
            choice.holds.push({ key, slot, id: job.id });
        }

        for (const limit of job.rateLimits) {
            used.set(limit.key, (used.get(limit.key) ?? 0) + incrementUs(limit));
        }

        startedIds.add(job.id);

        const homes = [...job.limits, ...job.rateLimits].map(each => each.key).filter(isHome);

        for (const key of homes.length > 1 ? homes.filter(isKept) : []) {
            choice.usedKeeps.add(key);
            choice.keeps.delete(key);
        }

        if (queue.key === '') {
            choice.lastReady = job.group;
        }

        // The pointer of its line. And of its other homes where its group is next: it had its turn there. Not if others
        // are before it: each start of a big group out of its line would send the turn back to the groups after it
        for (const key of new Set([queue.key, ...homes])) {
            const other = key === queue.key ? null : queues.find(each => each.key === key);
            const isNext = !other?.skipped && other?.groups[other.at % Math.max(1, other.groups.length)] === job.group;

            if (other && isNext) {
                other.at++;
            }

            // A group that was skipped is the next one in the next turn too
            if (key !== '' && rows.has(key) && (key === queue.key ? !queue.skipped : isNext)) {
                choice.lastGroups.set(key, job.group);
            }
        }

        if (home !== null) {
            choice.homes.set(job.id, home);
        }

        startedOf.set(job.lane, (startedOf.get(job.lane) ?? 0) + 1);
        queue.started++;
        choice.served.add(queue.key);
        choice.chosen.push(job);
    }

    /**
     * @param {Queue} queue
     * @returns {TurnJob[]}
     */
    function leftOf({ jobsOf }) {
        return [...jobsOf.values()].flat().filter(job => !startedIds.has(job.id));
    }

    /**
     * @param {TurnJob} job
     * @param {string | null} key
     * @returns {boolean} No other key than this one stops the job.
     */
    function needsOnly({ limits, rateLimits, behind }, key) {
        return limits.every(limit => limit.key === key || (taken.get(limit.key)?.size ?? 0) < limit.max)
            && rateLimits.every(limit => limit.key === key || waitUs(used.get(limit.key) ?? 0, limit) <= 0)
            && behind.every(other => other === key);
    }

    /** @param {Queue} queue */
    function finish(queue) {
        const { key, places } = queue;
        const isOpen = places.some(place => place.room > 0);
        const cut = places.some(place => place.cut) || queue.more.size > 0;
        const stuck = [...queue.waiting.values()].filter(each => each.key !== key);

        for (const { job, key: waitsFor } of stuck) {
            const place = /** @type {Place} */ (placeOf.get(job.id));

            if (place.key !== key) {
                // It has its turn here too: its place moves it
                continue;
            }

            // Clogged, and other jobs are behind these: more groups, or more jobs of the group. Else they wait well
            // where they are, and each move is a write
            const hides = !isPending(place) || cut
                || place.jobs.filter(({ group }) => group === job.group).length >= place.depth;

            // A ready job that belongs to a home, or behind a line: only the groups in the line have turns there
            const joins = key === '' && (waitsFor === homeOf(job) || lines.has(waitsFor));

            if ((!queue.started && !queue.skipped && hides) || joins) {
                choice.moves.push({
                    status: place.status,
                    lane: job.lane,
                    place: key,
                    group: job.group,
                    key: waitsFor,
                    home: isHome(waitsFor),
                    // Out of a line only as many as its key has room for: the others wait well there
                    most: isPending(place) ? Infinity : Math.max(1, place.room),
                });
            }
        }

        const hasJobs = cut || leftOf(queue).length > 0;

        if (key !== '' && hasJobs && places.some(place => place.room > queue.started)
            && !choice.moves.some(move => move.place === key)) {
            // With a start, or no slot left for one: the next turn goes on. Else the same read would give nothing again
            (queue.started || choice.chosen.length >= want ? choice.left : choice.idle).add(key);
        }

        choice.more ||= isOpen && cut && queue.started > 0;

        if (rows.has(key)) {
            const left = leftOf(queue);
            // Had the key a slot for the lane that it did not take, something else stops the lane, whatever it is: it
            // does not wait for this key. So no claim outlives a turn of its lane that finds a free slot, and lanes
            // that are first at two keys cannot wait for each other. The slots left to others are none for it
            const gone = choice.chosen.filter(job => job.limits.some(limit => limit.key === key)).length
                + (reservedSlots.get(key) ?? 0) + kept.filter(each => each.key === key).length + Number(isKept(key));
            const hasMore = (/** @type {Place} */ { lane, cut: isCut }) => isCut || queue.more.has(lane)
                || left.some(job => job.lane === lane && needsOnly(job, key));
            const waiting = new Set(places.filter(place => place.exists && place.room <= gone
                && (place.room <= 0 ? !isStuck(place.lane, key) : hasMore(place))).map(({ lane }) => lane));

            choice.waiting.set(key, waiting);

            for (const { lane } of places.filter(place => place.room > 0 && !waiting.has(place.lane))) {
                const others = left.filter(job => job.lane === lane).flatMap(({ limits, rateLimits }) => (
                    [...limits, ...rateLimits].map(limit => limit.key).filter(other => other !== key)));

                if (others.length && !isDone() && !startedOf.has(lane)) {
                    choice.stuck.push({ key, lane, others: [...new Set(others)] });
                }
            }
        }
    }
}

/**
 * Several lanes at the same key, each read as far as its part: the turn goes no further than the shortest read. A group
 * behind its end may have older jobs there, or its turn before the others.
 * @param {readonly Place[]} places Of one key.
 */
function endTogether(places) {
    const turnOf = (/** @type {string} */ group) => `${group > (places[0].after ?? '') ? 0 : 1}${group}`;
    const ends = places.filter(place => place.cut && place.jobs.length).map(
        place => /** @type {string} */ (place.jobs.map(({ group }) => turnOf(group)).toSorted().at(-1)));

    if (places.length < 2 || !ends.length) {
        return;
    }

    const [end] = ends.toSorted();

    for (const place of places) {
        const jobs = place.jobs.filter(({ group }) => turnOf(group) <= end);

        place.cut ||= jobs.length < place.jobs.length;
        place.jobs = jobs;
    }
}

/**
 * @param {readonly Place[]} places
 * @returns {Queue[]} One per key.
 */
function queuesOf(places) {
    /** @type {Map<string, Queue>} */
    const queues = new Map();

    for (const key of new Set(places.map(place => place.key))) {
        endTogether(places.filter(place => place.key === key));
    }

    for (const place of places) {
        const queue = queues.get(place.key) ?? {
            key: place.key,
            places: /** @type {Place[]} */ ([]),
            groups: /** @type {string[]} */ ([]),
            jobsOf: new Map(),
            at: 0,
            started: 0,
            waiting: new Map(),
            more: new Set(),
            skipped: false,
        };

        queues.set(place.key, queue);
        queue.places.push(place);

        for (const job of place.jobs) {
            queue.jobsOf.set(job.group, [...queue.jobsOf.get(job.group) ?? [], job]);
        }
    }

    // A job with two homes has its turn in both lines
    for (const place of places.filter(({ key }) => key !== '' && isHome(key))) {
        for (const job of place.jobs) {
            for (const { key } of [...job.limits, ...job.rateLimits]) {
                const other = isHome(key) && key !== place.key ? queues.get(key) : undefined;

                other?.jobsOf.set(job.group, [...other.jobsOf.get(job.group) ?? [], job]);
            }
        }
    }

    for (const queue of queues.values()) {
        for (const jobs of queue.jobsOf.values()) {
            jobs.sort((a, b) => a.runAtMs - b.runAtMs || (a.id < b.id ? -1 : 1));
        }

        queue.groups = inTurn([...queue.jobsOf.keys()], queue.places[0].after);
    }

    return [...queues.values()];
}
