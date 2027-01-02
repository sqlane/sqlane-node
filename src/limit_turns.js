// The choice of a turn (turns.js). Each waiting job is in one place:
// - ready: no key is known to stop it;
// - at home: it carries a key without a value (`name`), which all groups share, and waits there from its enqueue;
// - in the line of a key: it waits for this key, such as `name:value`.
// The turn goes round the places with room, and in each from group to group, after the last one that started. A job
// starts when all its keys have room. It waits behind the line of a key that it carries, and a younger job of its group
// passes it only without the key that it waits for: oldest first within a group and a limit. A place with room where
// nothing could start is clogged: its jobs move to the keys that they wait for.
//
// A turn starts all it can. It leaves a free slot of a key only for
// - a claim (LaneRow): a lane of another process waits for the key, and that process has a free slot for it. It ends
//   with a start, or when its process looks and cannot use the slot: then it has none for a second;
// - a kept slot (KeyRow): a job needs this key and another one that is full. All its keys keep one, for 100 ms, then
//   not for ten times as long. The next one is twice as long as this one was needed, up to 10 s: it has to outlast the
//   jobs at the full key. The row names the job: the slot is free at once when the job does not wait any more.
// Both are written with the row of the key held, and end by themselves: whatever a process believes, it costs the
// others a part of the time at most. Each simpler rule before left a lane, a group or a key standing still
// (turns_model.test.js).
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
 * @typedef {{ id: string | null, ms: number, leftMs: number, seenMs: number }} Keep A slot of a key stays free for the
 *     job `id` that needs several limits (null: it took it), for `ms`. `leftMs`: still; negative: since when no more.
 *     `seenMs`: ago, the last sign of life of a process that could start the job.
 * @typedef {{ lastGroup: string | null, usedMs: number, keep: Keep | null }} KeyRow The held row of a key. `usedMs`:
 *     ago, its last start. `keep`: the last one.
 * @typedef {{ key: string, lane: string, since: number | null, waitedMs: number | null, seenMs: number }} LaneRow
 *     `since`: the lane waits for the key since then, `waitedMs` ago; negative: not before then. `seenMs`: ago, the
 *     last sign of life of a process that has a free slot for it.
 * @typedef {{ key: string, lane: string, keep: boolean, sinceMs: number | null, seenMs: number }} LaneWait The new row.
 *     `sinceMs`: from now; null: it does not wait; in the future: it did not take a slot that it could have. `keep`:
 *     not if it waits already. `seenMs`: from now; in the past: its process has no free slot for it.
 */

/**
 * @typedef {object} TurnView What a turn read.
 * @property {Place[]} places
 * @property {Map<string, Set<number>>} held The held slots of the keys.
 * @property {Map<string, number>} debts Of the rate keys of the held rows and of the jobs, in µs. None: no debt.
 * @property {Set<string>} lines The keys of the jobs with a line of these lanes.
 * @property {string[]} openHomes The other homes of these lanes with room.
 * @property {string[]} fullHomes Those without room.
 * @property {string | null} [lastHome] There are more homes after this one that were not read.
 * @property {number | null} waitMs Until a rate key without quota has some.
 * @property {{ key: string, lane: string }[]} others The lanes of other processes with a line of a key that was read.
 * @property {LaneRow[]} lanes The lanes that take turns on the held keys.
 * @property {(TurnJob & { place: string })[]} owners The jobs for which a held key keeps a slot: those that still wait,
 *     of every lane. `held` and `debts` have all their keys.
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
 *     home: boolean, most: number, hidden?: boolean }[]} moves The groups whose oldest jobs go to the key that they
 *     wait for, at most `most` of each. `hidden`: only those before a job without this key.
 * @property {TurnChoice['moves']} hidden Of the groups that start nothing where others do: all their read jobs wait.
 * @property {Set<string>} rows The keys whose rows are missing for a job that could start.
 * @property {Set<string>} reads The places of these jobs.
 * @property {Set<string>} idle The keys whose places have room and jobs, though none could start or has to move.
 * @property {Map<string, Set<string>>} waiting Of the held keys: the lanes with jobs left for which it has no slot.
 * @property {Map<string, Set<string>>} unused Those that started nothing, though it has one.
 * @property {Set<string>} hungry The lanes with jobs left that could start with more slots of the process.
 * @property {number | null} rateWaitMs Until the first group in turn has its quota.
 * @property {Map<string, { id: string, ms: number }>} keeps The keys that keep a slot from now on, for this job.
 * @property {Map<string, number>} owned The keys that keep a slot for a job of these lanes: until the next look, in ms.
 * @property {Set<string>} seenKeeps Of them: those whose sign of life is old.
 * @property {Set<string>} left The keys whose places have room and jobs still, for want of a slot or of a read: the
 *     next turn reads them again.
 * @property {Set<string>} usedKeeps The keys where a job with several limits started: the kept slot ends there.
 * @property {Set<string>} served The keys of the places that started a job; '' for the ready jobs.
 * @property {boolean} more A place with room has jobs that were not read.
 */

/** A job waits for the rows of its keys: no key has this name */
const ROWS = '\n';
/**
 * A slot of each of its keys stays free for a job that needs several limits, while it waits for the last one. First for
 * so long. The next one is twice as long as it was needed: about a tenth of the time that the job tries
 */
const KEEP_MS = 100;
const KEEP_MAX_MS = 10_000;
/** Then none of these keys keeps a slot for so many times as long, for no job: a key loses a tenth of a slot at most */
const KEEP_PAUSE = 10;
/** From one look at the keys of such a job to the next */
const FIRST_LOOK_MS = 25;
const LAST_LOOK_MS = 250;
/** A claim without a sign of life for so long keeps no slot free: its process stopped, or has no free slot */
export const LANE_GONE_MS = 800;
/** A lane that was not seen for so long does not use the key any more. One that does says so more often */
export const LANE_USED_MS = 3_600_000;
/** A claim is renewed after this */
const LANE_SEEN_MS = 300;
/** A lane goes on for so long before it leaves a slot: with short jobs, a change of the lane costs more than a job */
const LANE_TURN_MS = 100;
/**
 * A lane that was left a slot and did not take it has no claim for so long, or for so many times as long as its process
 * takes to look; and all that once more for each other lane with a pause. So together they cost the key a tenth of a
 * slot
 */
const CLAIM_PAUSE_MS = 1000;
const CLAIM_PAUSE = 10;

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
 * @param {{ limits: readonly { key: string }[], rateLimits: readonly { key: string }[] }} job
 * @returns {boolean} With a shared key, it needs another shared one, or a slot of another one: a turn that finds room
 *     at both is rare if others want them.
 */
const needsTwo = job => homeOf(job) !== null && (job.limits.length > 1
    || [...job.limits, ...job.rateLimits].filter(({ key }) => isHome(key)).length > 1);

/**
 * @param {Keep} keep
 * @returns {number} Until the next look at the keys of its job, in ms: each costs a turn, so at a tenth of the time.
 */
const lookOf = ({ ms, leftMs }) => Math.min(
    Math.max(FIRST_LOOK_MS, (ms - leftMs) / 10), LAST_LOOK_MS, Math.max(1, leftMs));

/**
 * @param {Iterable<KeyRow>} rows
 * @returns {string[]} The jobs for which these keys keep a slot now.
 */
export const keptJobs = rows => [...new Set([...rows].flatMap(({ keep }) => (
    keep && keep.id !== null && keep.leftMs > 0 ? [keep.id] : [])))];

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
 * @returns {boolean} It has a claim: a process with a free slot waits for the key. Not while `since` lies ahead.
 */
const hasClaim = ({ waitedMs, seenMs }) => waitedMs !== null && waitedMs >= LANE_TURN_MS
    && seenMs >= 0 && seenMs < LANE_GONE_MS;

/**
 * The lanes of other processes that wait for a key take turns too: a turn leaves a free slot for each claim that is
 * older. The order is total and decided with the row of the key held: the oldest claim is never held back.
 * @param {TurnView} view
 * @param {readonly string[]} own The lanes of this process.
 * @returns {{ key: string, lane: string, isSilent: boolean }[]} The lanes before the own ones. `isSilent`: one that
 *     stands in the line of the key and says nothing. Its process may not know that the key is never free when it
 *     looks: it is left a slot too. If nobody takes that, it costs a tenth of the time at most. Not at a home: there
 *     are few, so each process looks at them itself.
 */
export function lanesBefore({ lanes: rows, others, places }, own) {
    const since = (/** @type {string} */ key) => Math.min(Infinity, ...rows
        .filter(row => row.key === key && own.includes(row.lane) && row.since !== null).map(row => Number(row.since)));
    const claims = rows.filter(row => !own.includes(row.lane) && hasClaim(row) && Number(row.since) < since(row.key));
    const hasRoom = (/** @type {string} */ key) => places.some(
        place => place.key === key && place.exists && place.room > 0);
    const silent = others.filter(({ key }) => !isHome(key) && hasRoom(key)).filter(({ key, lane }) => {
        const row = rows.find(each => each.key === key && each.lane === lane);

        return !row || row.waitedMs === null
            || row.seenMs > LANE_GONE_MS * 10 * others.filter(other => other.key === key).length;
    });

    return [
        ...claims.map(({ key, lane }) => ({ key, lane, isSilent: false })),
        ...silent.map(({ key, lane }) => ({ key, lane, isSilent: true })),
    ];
}

/**
 * What a turn writes about the lanes of a key: that its own ones use the key, once; and, when lanes of other processes
 * use it, the claims. Only a lane whose process has a free slot has one: nobody leaves a slot of the key to one that
 * cannot come.
 * @param {TurnView} view
 * @param {readonly string[]} own
 * @param {{ choice: TurnChoice, before: ReturnType<typeof lanesBefore>, isHere: (lane: string) => boolean,
 *     isMine: (key: string, lane: string) => boolean, lookMs: number }} turn `isHere`: the lane has a free
 *     slot of its process after the turn. `isMine`: this process made the claim. Without a free slot, it takes back no
 *     claim of another one. `lookMs`: between two looks of this process.
 * @returns {LaneWait[]}
 */
export function waitsOf({ lanes: rows }, own, { choice: { waiting, unused, chosen }, before, isHere, isMine, lookMs }) {
    /** @type {LaneWait[]} */
    const waits = before.filter(({ isSilent }) => isSilent).map(
        ({ key, lane }) => ({ key, lane, keep: true, sinceMs: -LANE_TURN_MS, seenMs: 0 }));

    for (const [key, lanes] of waiting) {
        const beside = rows.some(row => row.key === key && !own.includes(row.lane));

        for (const lane of own) {
            const row = rows.find(each => each.key === key && each.lane === lane);
            const started = chosen.some(job => job.lane === lane && job.limits.some(limit => limit.key === key));
            /** @type {LaneWait} */
            let next = { key, lane, keep: false, sinceMs: null, seenMs: 0 };

            if (beside && lanes.has(lane)) {
                next = { key, lane, keep: !started, sinceMs: 0, seenMs: isHere(lane) ? 0 : -LANE_GONE_MS };
            } else if (beside && unused.get(key)?.has(lane)) {
                const paused = rows.filter(
                    each => each.key === key && each.lane !== lane && Number(each.waitedMs) < 0).length;

                next.sinceMs = Math.round(Math.max(CLAIM_PAUSE_MS, lookMs * CLAIM_PAUSE) * (1 + paused));
            }

            const isOfOthers = next.seenMs < 0 && !started && !isMine(key, lane);

            if (!isOfOthers && (row ? isStale(row, next) : started || lanes.has(lane))) {
                waits.push(next);
            }
        }
    }

    return waits;
}

/**
 * @param {LaneRow} row
 * @param {LaneWait} next
 * @returns {boolean} The row does not say it.
 */
function isStale({ waitedMs, seenMs }, next) {
    if (next.sinceMs === null) {
        // A pause stays, also if the jobs of the lane went to another key
        return (waitedMs !== null && waitedMs >= 0) || seenMs < 0 || seenMs > LANE_USED_MS / 4;
    }

    if (next.sinceMs > 0) {
        return waitedMs === null || waitedMs >= 0;
    }

    return !next.keep || waitedMs === null || seenMs < 0
        || (next.seenMs < 0 ? seenMs < LANE_GONE_MS : seenMs > LANE_SEEN_MS);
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
 * @param {ReadonlyMap<string, KeyRow>} [params.keyRows] Of the held keys.
 * @param {(place: Place, group: string) => boolean} [params.isDeep] The jobs of the group that others stand behind may
 *     go to their key too.
 * @param {(key: string) => number} [params.since] Since when the place of a key waits for its turn ('': the ready
 *     jobs). The round starts with the longest.
 * @returns {TurnChoice}
 */
export function chooseTurn(view, {
    want, freeOf, rows, kept = [], keyRows = new Map(), isDeep = () => false, since = () => 0,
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
        moves: [], hidden: [], rows: new Set(), reads: new Set(), idle: new Set(),
        waiting: new Map(), unused: new Map(), rateWaitMs: null, more: false,
        keeps: new Map(), owned: new Map(), seenKeeps: new Set(), left: new Set(), usedKeeps: new Set(),
        served: new Set(), hungry: new Set(),
    };
    /** @type {Set<string>} */
    const startedIds = new Set();
    /** @type {Set<string>} The jobs that start, or keep slots, in the next turn, which holds their rows: theirs wait */
    const reserved = new Set();
    /** @type {Map<string, number>} Their slots, by key */
    const reservedSlots = new Map();
    const placeOf = new Map(view.places.flatMap(place => place.jobs.map(job => [job.id, place])));
    const queues = queuesOf(view.places);
    const active = queues.toSorted((a, b) => since(a.key) - since(b.key));

    const isDone = () => choice.chosen.length + reserved.size >= want;

    startOwners();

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

        for (const job of leftOf(queue).filter(isReady)) {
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
        /** @type {Map<string, Set<string>>} The keys that older jobs of the lane wait for */
        const keysOfLanes = new Map();

        for (const job of (queue.jobsOf.get(group) ?? []).filter(each => !startedIds.has(each.id))) {
            const waits = keysOfLanes.get(job.lane) ?? new Set();
            const key = waitKeyOf(job, queue.key, waits);

            if (key === null) {
                return { job, isSkipped: false };
            }

            if (key === ROWS) {
                return { job, isSkipped: true };
            }

            if (key !== '') {
                keysOfLanes.set(job.lane, waits.add(key));

                // Each place moves its own jobs: one of another lane, or that is here for its other home, hides none
                const name = `${job.lane}\n${group}\n${key}`;

                if (placeOf.get(job.id)?.key === queue.key && !queue.waiting.has(name)) {
                    queue.waiting.set(name, { job, key });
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
        const two = needsTwo(job);
        const full = job.limits.find(({ key, max }) => (taken.get(key)?.size ?? 0)
            // A slot that is kept for the job goes before the claims of the lanes
            + (ownerOf(key) === job.id
                ? 0
                : (reservedSlots.get(key) ?? 0) + kept.filter(each => each.key === key).length
                    + Number(ownerOf(key) !== null)) >= max);

        const behind = keys.find(key => waits.has(key) || (place === '' ? lines.has(key) : job.behind.includes(key)));

        if (two && full && behind === undefined && full.key !== place && (isHome(full.key) || isHome(place))) {
            if (keepSlots(job, place)) {
                return ROWS;
            }
        }

        if (full || behind !== undefined) {
            return full?.key ?? behind ?? '';
        }

        // With kept slots, all: its start ends each of them
        const needed = keys.some(key => ownerOf(key) === job.id) ? keys : rowsOf(job);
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

        const keptLimit = job.rateLimits.find(({ key }) => isKeptFor(key, job));

        if (keptLimit) {
            return keptLimit.key;
        }

        const rate = rateWaitOf(job);

        if (homes.length > 1 && rate !== null && rate !== place && isHome(rate) && keepSlots(job, place)) {
            return ROWS;
        }

        return rate;
    }

    /**
     * @param {string} key
     * @returns {string | null} The job for which it keeps a slot: one that still waits, in a process that lives and has
     *     a free slot for it.
     */
    function ownerOf(key) {
        const { id = null, leftMs = 0, seenMs = 0 } = keyRows.get(key)?.keep ?? {};
        const isOwned = leftMs > 0 && seenMs < LANE_GONE_MS && !startedIds.has(String(id)) && view.owners.some(
            job => job.id === id && [...job.limits, ...job.rateLimits].some(limit => limit.key === key));

        return choice.keeps.get(key)?.id ?? (isOwned ? id : null);
    }

    /**
     * @param {string} key
     * @param {TurnJob} job
     * @returns {boolean} One of its slots is only for another job.
     */
    function isKeptFor(key, job) {
        return (ownerOf(key) ?? job.id) !== job.id;
    }

    /** The jobs of these lanes for which slots are kept: first of all, and wherever their place is. */
    function startOwners() {
        for (const job of view.owners.filter(({ id, lane }) => freeOf(lane) > 0 && want > 0
            && [...keyRows.keys()].some(key => ownerOf(key) === id))) {
            const keys = [...job.limits, ...job.rateLimits].map(({ key }) => key);

            if (!isDone() && waitKeyOf(job, job.place, new Set()) === null) {
                const queue = queues.find(({ key }) => key === job.place);

                // Out of turn: the pointers stay
                take(job, {
                    key: job.place, places: [], groups: [], jobsOf: new Map(), at: 0, started: 0, waiting: new Map(),
                    more: new Set(), skipped: true,
                });

                if (queue) {
                    queue.started++;
                }

                continue;
            }

            const own = keys.flatMap((key) => {
                const keep = keyRows.get(key)?.keep;

                return keep && ownerOf(key) === job.id ? [{ key, keep }] : [];
            });

            for (const key of keys) {
                // All at the same time: the next look holds all its rows. One without the others could start nothing
                choice.owned.set(key, Math.min(...own.map(({ keep }) => lookOf(keep))));
            }

            for (const { key } of own.filter(({ keep }) => keep.seenMs > LANE_SEEN_MS)) {
                choice.seenKeeps.add(key);
            }
        }
    }

    /**
     * It is the turn of a job that needs several limits, and one of them is full: without kept slots, it would start
     * only when all have room by chance. The free ones stay, and the next room of the full ones is for it. All of its
     * keys or none, with their rows held, so two such jobs never wait for each other. In the rows: all processes keep
     * them, and none has to remember it.
     * @param {TurnJob} job
     * @param {string} place
     * @returns {boolean} Not yet: the next turn, which holds their rows, does it.
     */
    function keepSlots(job, place) {
        const keys = [...job.limits, ...job.rateLimits].map(({ key }) => key);
        const isFull = (/** @type {string} */ key) => job.limits.some(
            limit => limit.key === key && (taken.get(key)?.size ?? 0) >= limit.max);
        const ms = Math.min(KEEP_MAX_MS, Math.max(KEEP_MS, ...keys.map(key => (keyRows.get(key)?.keep?.ms ?? 0) * 2)));
        const mayKeep = ownerOf(keys[0]) !== job.id && keys.every((key) => {
            const { keep = null, usedMs = 0 } = keyRows.get(key) ?? {};

            if (!keep) {
                return ownerOf(key) === null;
            }

            // Nothing started there since its last kept slot began: the same jobs still have it
            const isStill = isFull(key) && usedMs > keep.ms - keep.leftMs - (KEEP_MS / 2);

            return ownerOf(key) === null && keep.leftMs < -keep.ms * KEEP_PAUSE && !isStill;
        }) && (keys.some(isFull) || job.rateLimits.some(limit => waitUs(used.get(limit.key) ?? 0, limit) > 0))
        && job.rateLimits.every(limit => waitMsOf(waitUs(used.get(limit.key) ?? 0, limit)) <= ms);
        const canKeep = mayKeep && keys.every(key => rows.has(key));

        if (mayKeep && !canKeep && (place === '' || rows.has(place))) {
            // The next turn holds them all
            for (const key of keys) {
                choice.rows.add(key);
            }

            choice.reads.add(place);

            return true;
        }

        for (const key of canKeep ? keys : []) {
            choice.keeps.set(key, { id: job.id, ms });
            choice.owned.set(key, FIRST_LOOK_MS);
        }

        return false;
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

        for (const { key } of needsTwo(job) ? [...job.limits, ...job.rateLimits] : []) {
            if (keyRows.get(key)?.keep && !isKeptFor(key, job)) {
                choice.usedKeeps.add(key);
            }

            choice.owned.delete(key);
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
     * @returns {boolean} No key stops it.
     */
    function isReady({ limits, rateLimits, behind }) {
        return !behind.length && limits.every(({ key, max }) => (taken.get(key)?.size ?? 0) < max)
            && rateLimits.every(limit => waitUs(used.get(limit.key) ?? 0, limit) <= 0);
    }

    /** @param {Queue} queue */
    function finish(queue) {
        const { key, places } = queue;
        const isOpen = places.some(place => place.room > 0);
        const cut = places.some(place => place.cut) || queue.more.size > 0;
        const stuck = [...queue.waiting.values()].filter(each => each.key !== key);

        for (const { job, key: waitsFor } of stuck) {
            const place = /** @type {Place} */ (placeOf.get(job.id));

            // Clogged, and other jobs are behind these: more groups, or more jobs of the group. Else they wait well
            // where they are, and each move is a write
            const hides = !isPending(place) || cut
                || place.jobs.filter(({ group }) => group === job.group).length >= place.depth
                || (isDeep(place, job.group) && view.places.some(({ jobs }) => jobs.some(each => each.lane === job.lane
                    && each.group === job.group && each.behind.includes(key))));

            // A ready job that belongs to a home, or behind a line: only the groups in the line have turns there
            const joins = key === '' && (waitsFor === homeOf(job) || lines.has(waitsFor));

            const goes = (!queue.started && !queue.skipped && hides) || joins;
            // Where others start all the time
            const isHidden = hides && isPending(place)
                && !choice.chosen.some(each => placeOf.get(each.id) === place && each.group === job.group);

            if (goes || isHidden) {
                (goes ? choice.moves : choice.hidden).push({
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
            // A key with a slot for the lane that it did not take: something else stops the lane, whatever it is. The
            // slots that are left to others are none for it
            const gone = choice.chosen.filter(job => job.limits.some(limit => limit.key === key)).length
                + (reservedSlots.get(key) ?? 0) + kept.filter(each => each.key === key).length
                + Number(ownerOf(key) !== null);
            const isLeft = (/** @type {Place} */ place) => place.room <= 0 || place.cut || queue.more.has(place.lane)
                || left.some(job => job.lane === place.lane);
            const own = places.filter(place => place.exists && isLeft(place));

            // Or a slot is kept for a job, or the next turn holds its rows
            const goesOn = isDone() || ownerOf(key) !== null || choice.reads.has(key);
            const waits = own.filter(({ room, lane }) => room <= gone || goesOn
                || (startedOf.get(lane) ?? 0) >= freeOf(lane));
            const unused = own.filter(place => !waits.includes(place) && !choice.chosen.some(
                job => job.lane === place.lane && job.limits.some(limit => limit.key === key)));

            choice.waiting.set(key, new Set(waits.map(({ lane }) => lane)));
            choice.unused.set(key, new Set(unused.map(({ lane }) => lane)));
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
