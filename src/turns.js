// The turns of the lanes with fair groups and global concurrency limits in one process: which keys their groups share,
// where the walk over the groups goes on, and when to look again. The choice: limit_turns.js.
// Nothing is forgotten: the jobs stay pending, the process that ends a job looks at its lane again, and a process with
// due jobs left looks again after a second, with no notification.
import { isRateKey } from './rate_keys.js';
import { chooseTurn, inTurn, lanesBefore, sharedKeysOf, waitsOf } from './limit_turns.js';

/** A process with due jobs that wait for a full key looks again after this */
const LOOK_AGAIN_MS = 1000;
/** Looks for blocked jobs whose key has room are this far apart: their unblock was missed */
const LOOK_BLOCKED_MS = 900;
/** The groups that a turn reads over the jobs that it wants: some wait for a key of their own */
const EXTRA_GROUPS = 16;
/** The groups that a read takes after one that started none */
const CROWD_GROUPS = 128;
/** From the end of a side walk to the next: this, and 20 times its length */
const SIDE_WALK_MS = 500;
/** The shared keys of a lane whose rows a turn locks at most: the last ones found */
const MAX_SHARED_KEYS = 16;

/**
 * @typedef {object} LaneTurns
 * @property {Set<string>} shared The shared keys seen so far.
 * @property {string | null} leading The shared key that was full last: the turn follows its last group.
 * @property {string | null} last The group of the last start here: the turn of a lane without shared keys.
 * @property {{ from: string | null, start: string | null, since: number } | null} circle The walk over all the groups,
 *     after a read that started nothing: after `from`, it ends at `start`.
 * @property {boolean} lockNext The next turn locks the rows, and starts after `circle.from`.
 * @property {string[]} rates The rate keys of the last read: the next turn holds their rows.
 * @property {boolean} deep The next turn reads the lines of all its groups.
 * @property {{ from: string | null, start: string | null, since: number } | null} side A walk over all the groups
 *     for jobs that need none of the busy keys, one read after each turn: the turns look at the next groups only.
 * @property {Set<string>} busy The shared keys that stopped a group in the last turn.
 * @property {number} sideAt No side walk before.
 * @property {number} circleAt No walk before, while each job read waits for a full shared key.
 */

/**
 * @param {object} params
 * @param {import('./store/store.js').Store} params.store
 * @param {(lanes: string[]) => void} params.tellLanes Wakes the lanes, here and in the other processes.
 * @param {(keys: string[]) => Promise<void>} params.unblockBlocked After jobs were blocked on the keys, or when blocked
 *     jobs of keys with room are found.
 * @returns {{ take: typeof take, lanesOf: (keys: readonly string[]) => string[], forget: (lane: string) => void }}
 */
export function createTurns({ store, tellLanes, unblockBlocked }) {
    /** @type {Map<string, LaneTurns>} */
    const lanes = new Map();
    let lookAt = 0;
    // The processes look at different keys
    let lookAfter = String.fromCodePoint(33 + Math.floor(Math.random() * 90));

    /**
     * One turn of the lane.
     * @param {string} lane
     * @param {() => number} free The jobs that may start now.
     * @param {{ lockToken: string, lockedBy: string, leaseMs: number }} owner
     * @returns {Promise<{ jobs: import('./store/store.js').StartableJob[], again: boolean, lost: boolean,
     *     delayMs: number | null }>} `again`: the next turn at once. `lost`: others took the chosen jobs. `delayMs`:
     *     else look again then.
     */
    async function take(lane, free, owner) {
        const s = lanes.get(lane) ?? /** @type {LaneTurns} */ ({
            shared: new Set(), leading: null, last: null, circle: null, lockNext: false, circleAt: 0, rates: [],
            deep: false, side: null, busy: new Set(), sideAt: 0,
        });

        lanes.set(lane, s);

        const result = await turn(s, lane, free, owner);
        const left = () => free() - result.jobs.length;

        if (s.side && left() > 0) {
            const jobs = await sideStep(s, lane, left, owner);

            result.jobs.push(...jobs);
            // The walk goes on after the next turn
            result.again ||= Boolean(s.side) || jobs.length > 0;
        }

        return result;
    }

    /**
     * @param {LaneTurns} s
     * @param {string} lane
     * @param {() => number} free
     * @param {{ lockToken: string, lockedBy: string, leaseMs: number }} owner
     * @returns {ReturnType<typeof take>}
     */
    async function turn(s, lane, free, owner) {
        const { circle } = s;
        const withShared = !circle || s.lockNext;
        const keys = withShared ? [...new Set([...[...s.shared].slice(-MAX_SHARED_KEYS), ...s.rates])].toSorted() : [];
        const want = Math.max(1, free());
        /** @type {string | null} */
        let after = null;
        /** @type {import('./limit_turns.js').TurnChoice | undefined} */
        let choice;
        /** @type {{ key: string, lane: string }[]} */
        let before = [];
        const { view, jobs } = await store.takeTurn({
            lane,
            keys,
            deep: s.deep,
            most: circle ? CROWD_GROUPS : want + EXTRA_GROUPS,
            want: () => Math.max(1, free()),
            afterOf: (lastGroups) => {
                after = circle ? circle.from : lastGroups.get(s.leading ?? keys[0]) ?? s.last;

                return after;
            },
            choose: (read, wanted) => {
                before = lanesBefore(read.lanes, lane);
                choice = chooseTurn(read, { after, want: wanted, shared: s.shared, withShared, kept: before });

                return { choice, waits: waitsOf(read.lanes, lane, keys.filter(key => !isRateKey(key)), choice) };
            },
            ...owner,
        });
        // A slot is free for them, or soon: their processes may not know
        tellLanes([...new Set(before.map(each => each.lane))]);

        const chose = /** @type {import('./limit_turns.js').TurnChoice} */ (/** @type {unknown} */ (choice));

        s.rates = [...new Set(view.jobs.flatMap(job => job.rateLimits.map(({ key }) => key)))];

        for (const key of sharedKeysOf(view.jobs)) {
            if (!isRateKey(key)) {
                s.shared.add(key);
            }
        }

        if (view.blocked && Date.now() >= lookAt) {
            await lookAtBlocked();
        }

        s.leading = chose.fullShared ?? s.leading;
        s.lockNext = false;
        s.busy = withShared ? chose.waitsFor : s.busy;
        s.deep = !s.deep && chose.unread && !chose.chosen.length;

        if (chose.unheld && !chose.chosen.length) {
            return { jobs, again: true, lost: false, delayMs: null };
        }

        const last = chose.chosen.at(-1);
        const delayMs = Math.min(view.nextDelayMs ?? Infinity,
            view.jobs.length || view.blocked ? LOOK_AGAIN_MS : Infinity, chose.rateWaitMs ?? Infinity);
        const result = { jobs, again: false, lost: jobs.length < chose.chosen.length,
            delayMs: delayMs === Infinity ? null : delayMs };

        if (last) {
            s.last = last.group;
            s.circle = null;
            // Room left: more jobs of the groups read, or more groups. Or rows to hold first
            result.again = chose.unheld || (free() > jobs.length && (chose.ranOut || view.cut)
                && (chose.sharedRoom || !chose.fullShared));

            if (free() > jobs.length && await blockLines(lane, chose.full, view.cutGroups)) {
                result.again = true;
            } else if (!result.again && !s.side && (view.cut || chose.unread) && Date.now() >= s.sideAt) {
                // Slots left while keys are busy: a job that needs none of them may be in any group
                s.side = { from: after, start: after, since: Date.now() };
            }

            return result;
        }

        if (s.deep) {
            // The same groups again, with their lines
            s.lockNext = Boolean(circle) && withShared;
            result.again = true;

            return result;
        }

        if (chose.sharedFits) {
            // The same groups again, with the rows
            s.lockNext = true;
            result.again = true;

            return result;
        }

        if (view.cut && chose.full.length && !chose.fullShared) {
            // A crowd: its jobs leave the walk, by today's way for a full key
            await block(lane, chose.full);
        } else if (await blockLines(lane, chose.full, view.cutGroups)) {
            result.again = true;

            return result;
        }

        // The jobs without a group come with each read: they do not say how far it went
        const groups = inTurn(view.groups.filter(group => group !== null), after);
        const now = Date.now();

        if (!view.cut || (circle && passes(circle, groups))) {
            s.circleAt = circle ? now + Math.max(LOOK_AGAIN_MS, 20 * (now - circle.since)) : s.circleAt;
            s.circle = null;
        } else if (circle || chose.others || chose.sharedRoom || !chose.fullShared || now >= s.circleAt) {
            s.circle = {
                from: groups.at(-1) ?? null, start: circle ? circle.start : after, since: circle?.since ?? now,
            };
            result.again = true;
        }

        return result;
    }

    /**
     * One read of the side walk, without the rows. It starts what needs no shared key. A job with a shared key that is
     * not busy: the next turn starts there, with the rows.
     * @param {LaneTurns} s
     * @param {string} lane
     * @param {() => number} free
     * @param {{ lockToken: string, lockedBy: string, leaseMs: number }} owner
     * @returns {Promise<import('./store/store.js').StartableJob[]>}
     */
    async function sideStep(s, lane, free, owner) {
        const side = /** @type {NonNullable<LaneTurns['side']>} */ (s.side);
        /** @type {import('./limit_turns.js').TurnChoice | undefined} */
        let choice;
        const { view, jobs } = await store.takeTurn({
            lane,
            keys: [],
            deep: true,
            most: CROWD_GROUPS,
            want: () => Math.max(1, free()),
            afterOf: () => side.from,
            choose: (read, want) => {
                choice = chooseTurn(read, {
                    after: side.from, want, shared: s.shared, withShared: false, busy: s.busy,
                });

                return { choice, waits: [] };
            },
            ...owner,
        });
        const chose = /** @type {import('./limit_turns.js').TurnChoice} */ (/** @type {unknown} */ (choice));
        const groups = inTurn(view.groups.filter(group => group !== null), side.from);

        await blockLines(lane, chose.full, view.cutGroups);

        if (chose.sharedFits) {
            s.circle = { from: side.from, start: side.from, since: Date.now() };
            s.lockNext = true;
        }

        if (!view.cut || passes(side, groups)) {
            s.sideAt = Date.now() + Math.max(SIDE_WALK_MS, 20 * (Date.now() - side.since));
            s.side = null;
        } else {
            s.side = { ...side, from: groups.at(-1) ?? null };
        }

        return jobs;
    }

    /**
     * @param {string} lane
     * @param {import('./limit_turns.js').TurnChoice['full']} full
     * @returns {Promise<boolean>} Some jobs were blocked.
     */
    async function block(lane, full) {
        const blocked = full.length > 0 && await store.blockGroups(lane, full) > 0;

        if (blocked) {
            // A release that committed meanwhile did not see them
            await unblockBlocked([...new Set(full.map(({ key }) => key))]);
        }

        return blocked;
    }

    /**
     * The groups with more lines than a turn reads, all waiting: other lines come next.
     * @param {string} lane
     * @param {import('./limit_turns.js').TurnChoice['full']} full
     * @param {ReadonlySet<string | null>} cutGroups
     * @returns {Promise<boolean>}
     */
    function blockLines(lane, full, cutGroups) {
        return block(lane, full.filter(({ group }) => cutGroups.has(group)));
    }

    async function lookAtBlocked() {
        lookAt = Date.now() + LOOK_BLOCKED_MS;

        const { room, last } = await store.lookAtBlocked(lookAfter);

        lookAfter = last ?? '';

        if (room.length) {
            await unblockBlocked(room);
        }
    }

    return {
        take,
        // The lanes whose groups share one of the keys
        lanesOf: keys => [...lanes].filter(([, { shared }]) => keys.some(key => shared.has(key))).map(([lane]) => lane),
        forget: (lane) => {
            lanes.delete(lane);
        },
    };
}

/**
 * @param {{ from: string | null, start: string | null }} circle
 * @param {(string | null)[]} groups Those of a read after `circle.from`, in turn.
 * @returns {boolean} The read went past the group where the walk started.
 */
function passes({ from, start }, groups) {
    // In turn after `from`, a group at or past the start comes after it
    return groups.length > 0 && inTurn([...new Set([...groups, start])], from).at(-1) !== start;
}
