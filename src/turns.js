// The turns of the lanes with fair groups and global limits: one turn at a time for all of them in this process. A turn
// starts jobs, or moves jobs to the key that they wait for, or there is nothing to do. The choice: limit_turns.js.
// Nothing is forgotten: each turn reads the ready jobs and finds every home with room. A line is read when a job of its
// key ends here; what this misses, a look each second finds. What a process remembers is one agenda: which key to read
// next, when, and after which group. It only saves a read, or puts off one that would give nothing.
import { chooseTurn, isHome, lanesBefore, LANE_USED_MS, waitsOf } from './limit_turns.js';
import { isRateKey } from './rate_keys.js';

/** With jobs that wait, look again after this */
const LOOK_AGAIN_MS = 800;
/** From one look at the lines to the next; after a message of another process */
const LOOK_LINES_MS = 700;
const LOOK_TOLD_MS = 50;
/** From one look behind the waiting jobs of a few groups to the next; of the same group, the longest */
const LOOK_BEHIND_MS = 100;
const LOOK_BEHIND_MAX_MS = 30_000;
const MAX_BEHIND = 4;
/** Beside a lane of another process that uses the same key: the slot left for one of them waits for its look */
const LOOK_BESIDE_MS = 25;
const LOOK_BESIDE_MAX_MS = 250;
/**
 * A key that gave nothing is read again after this, then after twice as long. A line, whose jobs wait for a slot of
 * their lane, sooner than a home: nobody tells of it.
 */
const FRUITLESS_MS = 25;
const FRUITLESS_LINE_MAX_MS = 200;
const FRUITLESS_HOME_MAX_MS = 800;
/** Keys that a job needs together are held together for so long after it was seen */
const TOGETHER_MS = 5000;
/**
 * The process leaves one of its own slots free for the lane that waits longest for a full key that other lanes use too:
 * with other work, it would hardly ever have one just when the key has room. For a part of the time that the lane
 * waits, within these two; then not for so many times as long. Not longer, or the other work stands still
 */
const HAND_MS = 100;
const HAND_MAX_MS = 1000;
const HAND_PART = 0.1;
const HAND_PAUSE = 10;
/** A line whose lane has no free slot is read again so often, then a look finds it */
const MAX_TRIES = 4;
/** The keys that a turn reads: the others the next one. Of them, those that gave nothing at their last read */
const MAX_KEYS = 32;
const MAX_FRUITLESS = 8;
/** A chosen job that another transaction holds is passed over for so long */
const PASS_MS = 500;
const MAX_PASSED = 1000;
/** The jobs that a first move takes. Each further one of the same crowd takes four times as many */
const FIRST_MOVE = 64;
const MAX_MOVE = 1000;

/**
 * @typedef {{ at: number, after: string | null, tries: number, create: boolean }} Entry When the key is read, after
 *     which group if its row has none. `tries`: its reads in a row that gave nothing. `create`: its row is created.
 * @typedef {{ jobs: import('./store/store.js').StartableJob[], again: boolean, lost: boolean, waits: boolean,
 *     rateMs: number | null, delayMs: number | null, hungry: string[], inHand: number }} TurnResult `again`: the next
 *     turn at once. `lost`: others took chosen jobs. `waits`: due jobs are left. `rateMs`: until the first of them has
 *     its quota. `delayMs`: look again then. `hungry`: the lanes with jobs that could start with more slots. `inHand`:
 *     the free slots of the process that stay free for a lane that waits for a key.
 */

/**
 * @param {string} lane
 * @param {string} group
 * @param {string} place
 * @returns {string}
 */
const groupName = (lane, group, place) => `${lane}\n${group}\n${place}`;

/**
 * @param {ReturnType<typeof chooseTurn>} choice
 * @returns {string[]}
 */
const movedTo = ({ moves, hidden }) => [...moves, ...hidden].map(({ key }) => key);

/**
 * @param {object} params
 * @param {import('./store/store.js').Store} params.store
 * @param {(lanes: string[]) => void} params.tellLanes Wakes lanes of other processes.
 * @param {(error: unknown) => void} params.reportError An error after the commit of a turn: its jobs run.
 * @param {() => number} params.random
 * @returns {{ take: typeof take, ended: (keys: readonly string[], group: string | null) => void,
 *     woken: (lanes: readonly string[] | null) => void, told: () => void }} `woken`: of these lanes, null for all.
 */
export function createTurns({ store, tellLanes, reportError, random }) {
    /** @type {Map<string, Entry>} */
    const agenda = new Map();
    /** @type {Map<string, Map<string, number>>} The homes that jobs need together, until when: a turn holds them all */
    const together = new Map();
    /** Since when a slot is in hand (`HAND_MS`) */
    let handSince = /** @type {number | null} */ (null);
    let handMs = HAND_MS;
    let handPauseUntil = 0;
    /** @type {Map<string, number>} No `isDeep` of these groups of a place before: each move is a write */
    const deepAt = new Map();
    /**
     * The looks behind the jobs of a group of a place (`groupName`), by the key that they wait for.
     * @type {Map<string, Map<string, { at: number, ms: number }>>}
     */
    const lookedBehind = new Map();
    /** @type {Map<string, string>} The last group here, of the keys that other lanes use too: they go on elsewhere */
    const lastGroups = new Map();
    /** @type {Map<string, number>} The jobs that another transaction holds, until when they are passed over */
    const passed = new Map();
    let lastReady = String.fromCodePoint(33 + Math.floor(random() * 90));
    let homesAfter = '';
    /** The last turn that started a ready job: since then the others wait for theirs */
    let readySince = 0;
    /** The turns in a row that only moved jobs */
    let moveTurns = 0;
    /** @type {Set<string>} The claims that this process made, by key and lane (`waitsOf`) */
    const claims = new Set();
    let lookAt = 0;
    let behindAt = 0;
    let lookAfter = String.fromCodePoint(33 + Math.floor(random() * 90));
    let besideMs = LOOK_BESIDE_MS;

    /**
     * @param {{ lanes: readonly string[], fullLanes: boolean, want: number, freeOf: (lane: string) => number,
     *     hasHand?: boolean }} slots
     *     `lanes`: those with a free slot. `fullLanes`: there are others. `want`: the jobs that may start. `freeOf`: of
     *     them, of a lane. `hasHand`: one may stay free for a lane that waits.
     * @param {{ lockToken: string, lockedBy: string, leaseMs: number,
     *     start: (jobs: readonly import('./store/store.js').StartableJob[]) => void }} params `start` gets the jobs
     *     right after the commit: whatever fails later, they run.
     * @returns {Promise<TurnResult>}
     */
    async function take({ lanes, fullLanes, want, freeOf, hasHand = true }, { start, ...owner }) {
        const asked = dueKeys();
        const keys = [...new Set([...asked.keys(), ...[...asked.keys()].flatMap(othersOf)])].toSorted();
        const create = keys.filter(key => isHome(key) || asked.get(key)?.create);
        /** @type {Set<string>} */
        let rows = new Set();
        /** @type {Map<string, import('./limit_turns.js').KeyRow>} */
        let rowsOfKeys = new Map();
        /** @type {ReturnType<typeof lanesBefore>} */
        let before = [];
        /** @type {ReturnType<typeof chooseTurn> | undefined} */
        let choice;
        let isHeld = false;
        /** @type {Awaited<ReturnType<import('./store/store.js').Store['takeTurn']>>} */
        let result;

        forgetPassed();

        try {
            result = await store.takeTurn({
                lanes,
                keys,
                create,
                want,
                wide: moveTurns > 0,
                passed: [...passed.keys()],
                homesAfter,
                placesOf: (keyRows) => {
                    rowsOfKeys = keyRows;
                    rows = new Set([...keyRows.keys(), ...keys.filter(isRateKey)]);

                    return lanes.flatMap(lane => [
                        { status: /** @type {const} */ ('pending'), lane, key: '', after: lastReady },
                        ...keys.flatMap((key) => {
                            const after = lastGroups.get(key) ?? keyRows.get(key)?.lastGroup
                                ?? asked.get(key)?.after ?? null;
                            const line = { status: /** @type {const} */ ('blocked'), lane, key, after };

                            return isHome(key) ? [{ ...line, status: /** @type {const} */ ('pending') }, line] : [line];
                        }),
                    ]);
                },
                choose: (view) => {
                    for (const place of passed.size ? view.places : []) {
                        place.jobs = place.jobs.filter(job => !passed.has(job.id));
                    }

                    before = lanesBefore(view, lanes);
                    isHeld = hasHand && mayHold(longestWaiting(view, lanes));
                    choice = chooseTurn(view, {
                        want: isHeld ? want - 1 : want, freeOf, rows, kept: before, keyRows: rowsOfKeys,
                        isDeep: ({ lane, key }, group) => Date.now() >= (deepAt.get(groupName(lane, group, key)) ?? 0),
                        since: key => Math.min(
                            key === '' ? readySince : asked.get(key)?.at ?? Number.MAX_SAFE_INTEGER,
                            Date.now() - Math.max(0, ...view.lanes.filter(row => row.key === key
                                && lanes.includes(row.lane)).map(({ waitedMs }) => waitedMs ?? 0)),
                        ),
                    });
                    needRows(view, choice, rowsOfKeys);

                    const { chosen } = choice;
                    const canStart = (/** @type {string} */ lane) => chosen.length < want
                        && chosen.filter(job => job.lane === lane).length < freeOf(lane);

                    const waits = waitsOf(view, lanes, {
                        choice, before, isHere: canStart, isMine: (key, lane) => claims.has(`${key}\n${lane}`),
                        lookMs: besideMs,
                    });

                    noteClaims(waits.filter(({ lane }) => lanes.includes(lane)));

                    return { choice, waits };
                },
                ...owner,
            });
        } catch (error) {
            for (const [key, entry] of asked) {
                put(key, entry);
            }

            throw error;
        }

        const { view, jobs, partial = [] } = result;
        const chose = /** @type {ReturnType<typeof chooseTurn>} */ (choice);

        start(jobs);
        lastReady = chose.lastReady ?? lastReady;
        readySince = chose.served.has('') ? Date.now() : readySince;
        homesAfter = view.lastHome ?? '';
        noteTogether(view);
        // With more free slots than jobs, nobody misses it
        isHeld &&= jobs.length >= want - 1;
        noteHand(isHeld);
        noteRead(view, chose);
        tell(view, before);

        const { lost, held } = notePassed(chose, result);
        let moved = 0;
        let looked = { found: false, lookMs: Infinity };

        // After the commit: an error here is told, and what was to be done is done by a later turn
        try {
            if (partial.length) {
                await store.freePartial(partial, owner.lockToken);
            }

            moved = await move(chose, jobs.length > 0) + await moveHidden(chose);

            if (view.blocked) {
                looked = await lookAtLines(lanes);
            }
        } catch (error) {
            reportError(error);
        }

        const beside = noteKeys({ lanes, fullLanes, keys, asked, view, chose, moved });

        besideMs = jobs.length ? LOOK_BESIDE_MS : Math.min(besideMs * (beside ? 1.25 : 1), LOOK_BESIDE_MAX_MS);

        const now = Date.now();
        const left = jobs.length < want && !isHeld;
        const isDue = [...agenda.values()].some(entry => entry.at <= now && entry.tries === 0);
        // A move that moved nothing: the other processes read the same groups
        const outrun = lost || (chose.moves.length > 0 && !moved);
        const again = moved > 0 || held
            || (left && (isDue || looked.found || homesAfter !== '' || (!outrun && chose.more)));
        const waits = view.places.some(place => place.exists) || view.fullHomes.length > 0 || view.blocked;
        const rateMs = Math.min(chose.rateWaitMs ?? Infinity, view.waitMs ?? Infinity);
        const nextMs = Math.min(view.nextDelayMs ?? Infinity, waits ? LOOK_AGAIN_MS : Infinity, looked.lookMs,
            ...chose.owned.values(), rateMs,
            // No read shows these jobs meanwhile: they may be the only ones
            ...[...passed.values()].map(until => Math.max(1, until - now)),
            ...[...agenda.values()].map(({ at }) => Math.max(0, at - now)));
        const delayMs = isHeld ? LOOK_BESIDE_MS : nextMs;

        return {
            jobs, again, lost: outrun, waits, rateMs: rateMs === Infinity ? null : rateMs,
            delayMs: delayMs === Infinity ? null : delayMs,
            hungry: left || isHeld ? [] : [...chose.hungry], inHand: isHeld ? 1 : 0,
        };
    }

    // ---- the agenda ----

    /**
     * A key that is there already keeps its earlier time.
     * @param {string} key
     * @param {Partial<Entry>} [entry] Default: now, as a key that was not read yet.
     */
    function put(key, { at = Date.now(), after = null, tries = 0, create = false } = {}) {
        const known = agenda.get(key);

        agenda.set(key, {
            at: Math.min(known?.at ?? at, at),
            after: after ?? known?.after ?? null,
            tries: Math.min(known?.tries ?? tries, tries),
            create: known?.create || create,
        });
    }

    /**
     * Takes the keys of a turn out of the agenda: the due ones, first those that did not give nothing last time, each
     * by its time. So a key that is put back comes after those that wait.
     * @returns {Map<string, Entry>}
     */
    function dueKeys() {
        const now = Date.now();
        const due = [...agenda].filter(([, entry]) => entry.at <= now).toSorted(([, a], [, b]) => a.at - b.at);
        const fruitless = due.filter(([, entry]) => entry.tries > 0);
        const others = due.filter(([, entry]) => entry.tries === 0);
        const taken = [...others.slice(0, MAX_KEYS - Math.min(MAX_FRUITLESS, fruitless.length)), ...fruitless]
            .slice(0, MAX_KEYS);

        for (const [key] of taken) {
            agenda.delete(key);
        }

        return new Map(taken);
    }

    /**
     * When the keys of a turn are read again.
     * @param {object} params
     * @param {readonly string[]} params.lanes
     * @param {boolean} params.fullLanes
     * @param {readonly string[]} params.keys
     * @param {ReadonlyMap<string, Entry>} params.asked
     * @param {import('./limit_turns.js').TurnView} params.view
     * @param {ReturnType<typeof chooseTurn>} params.chose
     * @param {number} params.moved
     * @returns {boolean} A lane of another process uses a key for which these lanes wait.
     */
    function noteKeys({ lanes, fullLanes, keys, asked, view, chose, moved }) {
        const now = Date.now();
        const waitMs = Math.min(chose.rateWaitMs ?? Infinity, view.waitMs ?? Infinity);
        const movedFrom = new Set(chose.moves.map(({ place }) => place));
        // The row of a rate key with a value holds its quota. The other row has the turns of its line, if it has one
        const isCreated = (/** @type {string} */ key) => chose.rows.has(key) && (!isRateKey(key) || isHome(key)
            || view.places.some(place => place.key === key && place.exists));
        let beside = false;

        for (const key of keys) {
            const entry = asked.get(key);
            // Without a start it keeps its time: else a key that is read with many others has its turn by luck
            const again = { after: entry?.after ?? null, at: chose.served.has(key) ? now : entry?.at ?? now };
            const isBeside = Boolean(chose.waiting.get(key)?.size || chose.unused.get(key)?.size) && view.lanes.some(
                row => row.key === key && !lanes.includes(row.lane) && row.seenMs < LANE_USED_MS);

            beside ||= isBeside;

            if (chose.rows.has(key) || chose.reads.has(key)) {
                // The next turn holds what its job needs
                put(key, { ...again, create: isCreated(key) });
            } else if (movedFrom.has(key) && moved > 0) {
                // Its next groups. Of a line only if there is more: its room is given to the jobs that left it. These
                // are as many as it has room for, so those behind them leave it in the next turns
                if (isHome(key)) {
                    put(key, again);
                } else if (view.places.some(
                    place => place.key === key && (place.cut || place.jobs.length > place.room))) {
                    put(key, { ...again, tries: 1, at: now + FRUITLESS_MS });
                }
            } else if (chose.left.has(key)) {
                put(key, again);
            } else if (chose.idle.has(key) || movedFrom.has(key)) {
                const tries = (entry?.tries ?? 0) + 1;
                const most = isHome(key) ? FRUITLESS_HOME_MAX_MS : FRUITLESS_LINE_MAX_MS;

                put(key, { ...again, tries, at: now + Math.min(FRUITLESS_MS * (2 ** (tries - 1)), most) });
            }

            if (fullLanes && entry && entry.tries < MAX_TRIES && !isHome(key)
                && !view.places.some(place => place.key === key && place.exists)) {
                // It may be a line of a lane without a free slot: read again once it has one
                put(key, { ...entry, tries: entry.tries + 1, at: now + FRUITLESS_LINE_MAX_MS });
            }

            if (isBeside) {
                // The next look holds the row: it reads who waits, and renews the sign of life
                put(key, { ...again, tries: 1, at: now + (handSince === null ? besideMs : LOOK_BESIDE_MS) });
            }
        }

        for (const key of [...keys, ...movedTo(chose)].filter(isRateKey)) {
            if (waitMs < Infinity && (movedFrom.has(key) || !keys.includes(key) || view.places.some(
                place => place.key === key && place.exists))) {
                // Time alone frees it
                put(key, { tries: 1, at: now + waitMs });
            }
        }

        for (const [key, ms] of chose.owned) {
            put(key, { tries: 1, at: now + ms, create: true });
        }

        for (const key of [...chose.rows, ...chose.reads]) {
            put(key, { create: isCreated(key) });
        }

        for (const key of view.openHomes.filter(isForgotten)) {
            put(key, { create: true });
        }

        for (const key of view.fullHomes.filter(each => !agenda.has(each))) {
            // Only a turn that holds its row makes a claim. Else these lanes would have a slot of a key that is never
            // free for long only by chance
            put(key, { tries: 1, at: now + FRUITLESS_HOME_MAX_MS, create: true });
        }

        return beside;
    }

    /**
     * @param {string} key The database says that it has room.
     * @returns {boolean} No read of it is near. A late one waits for a quota, and that was of another key, or is there
     *     by now: what a process remembers never outlives what the database says.
     */
    function isForgotten(key) {
        return (agenda.get(key)?.at ?? Infinity) > Date.now() + FRUITLESS_HOME_MAX_MS;
    }

    /** The homes that gave nothing may give some now. */
    function readHomes() {
        for (const [key, entry] of agenda) {
            if (entry.tries > 0 && isHome(key) && !isRateKey(key)) {
                agenda.set(key, { ...entry, at: Date.now() });
            }
        }
    }

    // ---- the jobs that others hold ----

    function forgetPassed() {
        const now = Date.now();

        for (const [id, until] of passed) {
            if (until <= now || passed.size > MAX_PASSED) {
                passed.delete(id);
            }
        }
    }

    /**
     * The app holds a job, such as in a cancel that is not committed: the next turn takes the job after it.
     * @param {ReturnType<typeof chooseTurn>} chose
     * @param {import('./store/store.js').TurnTaken} result
     * @returns {{ lost: boolean, held: boolean }} `lost`: another process took the slot of a chosen job.
     */
    function notePassed(chose, { jobs, lost }) {
        if (!lost) {
            // The store cannot tell
            return { lost: jobs.length < chose.chosen.length, held: false };
        }

        const started = new Set(jobs.map(({ id }) => id));
        const slotLost = new Set(lost);
        const held = chose.chosen.filter(({ id }) => !started.has(id) && !slotLost.has(id));

        for (const { id } of held) {
            passed.set(id, Date.now() + PASS_MS);
        }

        return { lost: slotLost.size > 0, held: held.length > 0 };
    }

    // ---- after the commit ----

    /**
     * @param {ReturnType<typeof chooseTurn>} chose
     * @param {boolean} started
     * @returns {Promise<number>} The moved jobs.
     */
    async function move({ moves }, started) {
        if (!moves.length) {
            moveTurns = 0;

            return 0;
        }

        const batch = Math.min(MAX_MOVE, Math.max(moves.length, FIRST_MOVE * (4 ** moveTurns)));

        moveTurns = started ? 0 : moveTurns + 1;

        const { moved, open } = await store.moveJobs(moves.map(each => (
            { ...each, most: Math.min(each.most, Math.max(1, Math.floor(batch / moves.length))) })));

        for (const key of open) {
            // A job of the key ended meanwhile, and its process did not see the moved ones
            put(key);
        }

        return moved;
    }

    /**
     * Mostly all jobs of a group need the key that its first ones wait for, and the move of some would show no other.
     * So they go only if there is one behind them. A look that finds none is ever rarer, and goes further.
     * @param {ReturnType<typeof chooseTurn>} chose
     * @returns {Promise<number>} The moved jobs.
     */
    async function moveHidden({ hidden }) {
        const now = Date.now();
        const due = hidden.filter(({ lane, group, place, key }) => (
            now >= (lookedBehind.get(groupName(lane, group, place))?.get(key)?.at ?? 0))).slice(0, MAX_BEHIND);

        if (!due.length || now < behindAt) {
            return 0;
        }

        behindAt = now + LOOK_BEHIND_MS;

        if (lookedBehind.size > MAX_PASSED) {
            lookedBehind.clear();
        }

        const { moved } = await store.moveJobs(due.map((each) => {
            const name = groupName(each.lane, each.group, each.place);
            const looks = lookedBehind.get(name) ?? new Map();
            const ms = Math.min(2 * (looks.get(each.key)?.ms ?? LOOK_LINES_MS / 2), LOOK_BEHIND_MAX_MS);

            lookedBehind.set(name, looks.set(each.key, { at: now + ms, ms }));

            return Object.assign(each, { hidden: true, most: Math.min(MAX_MOVE, Math.ceil(ms / 5)) });
        }));

        return moved;
    }

    /**
     * @param {readonly string[]} lanes
     * @returns {Promise<{ found: boolean, lookMs: number }>}
     */
    async function lookAtLines(lanes) {
        const now = Date.now();

        if (now < lookAt) {
            return { found: false, lookMs: lookAt - now };
        }

        const { room, last } = await store.lookAtLines(lookAfter, lanes);
        const found = room.filter(isForgotten);
        // From the middle to the end: the keys before it at once
        const isHalf = last === null && lookAfter !== '';

        lookAt = isHalf ? 0 : now + LOOK_LINES_MS;
        lookAfter = last ?? '';

        for (const key of found) {
            put(key);
        }

        return { found: found.length > 0, lookMs: isHalf ? 0 : LOOK_LINES_MS };
    }

    /**
     * @param {import('./limit_turns.js').TurnView} view
     * @param {readonly { key: string, lane: string }[]} before
     */
    function tell(view, before) {
        const maxes = new Map(view.places.flatMap(place => place.jobs.flatMap(
            job => job.limits.map(limit => [limit.key, limit.max]))));
        const free = before.filter(({ key }) => (view.held.get(key)?.size ?? 0) < (maxes.get(key) ?? 0));
        const lines = view.others.filter(({ key }) => !view.lanes.some(row => row.key === key));

        tellLanes([...new Set([...free, ...lines].map(({ lane }) => lane))]);
    }

    // ---- jobs with two homes ----

    /**
     * Jobs with two homes start in a turn that finds room on both.
     * @param {import('./limit_turns.js').TurnView} view
     */
    function noteTogether(view) {
        const until = Date.now() + TOGETHER_MS;

        for (const job of view.places.filter(({ key }) => key !== '' && isHome(key)).flatMap(place => place.jobs)) {
            const homes = [...job.limits, ...job.rateLimits].map(({ key }) => key).filter(isHome);

            for (const key of homes.length > 1 ? homes : []) {
                const others = together.get(key) ?? new Map();

                together.set(key, others);

                for (const other of homes.filter(each => each !== key)) {
                    others.set(other, until);
                }
            }
        }
    }

    /**
     * @param {import('./limit_turns.js').TurnView} view
     * @param {ReturnType<typeof chooseTurn>} chose
     */
    function noteRead(view, chose) {
        const now = Date.now();

        if (deepAt.size > MAX_PASSED) {
            deepAt.clear();
        }

        for (const { lane, group, place } of chose.moves.filter(each => isHome(each.place))) {
            deepAt.set(groupName(lane, group, place), now + LOOK_LINES_MS);
        }

        for (const { id, lane, group, limits, rateLimits } of lookedBehind.size ? chose.chosen : []) {
            const place = view.places.find(each => each.lane === lane && each.jobs.some(job => job.id === id));
            const looks = lookedBehind.get(groupName(lane, group, place?.key ?? '')) ?? new Map();
            const keys = new Set([...limits, ...rateLimits].map(({ key }) => key));

            for (const key of [...looks.keys()].filter(each => !keys.has(each))) {
                // There are jobs without the key
                looks.delete(key);
            }
        }

        for (const key of chose.waiting.keys()) {
            const group = chose.lastGroups.get(key) ?? lastGroups.get(key);
            const isShared = view.lanes.some(row => row.key === key && row.seenMs < LANE_USED_MS
                && !view.places.some(({ lane }) => lane === row.lane));

            if (isShared && group !== undefined && lastGroups.size < MAX_PASSED) {
                lastGroups.set(key, group);
            } else {
                lastGroups.delete(key);
            }
        }
    }

    /** @param {readonly import('./limit_turns.js').LaneWait[]} waits Of the lanes of this process. */
    function noteClaims(waits) {
        if (claims.size > MAX_PASSED) {
            // One that is not taken back ends by itself
            claims.clear();
        }

        for (const { key, lane, sinceMs, seenMs } of waits) {
            if (sinceMs !== null && seenMs >= 0) {
                claims.add(`${key}\n${lane}`);
            } else {
                claims.delete(`${key}\n${lane}`);
            }
        }
    }

    // ---- the slot in hand ----

    /**
     * @param {ReturnType<typeof longestWaiting>} longest
     * @returns {boolean} It may have a slot of the process in hand now.
     */
    function mayHold(longest) {
        const now = Date.now();

        if (!longest || now < handPauseUntil) {
            return false;
        }

        handMs = Math.min(Math.max(HAND_MS, longest.waitedMs * HAND_PART), HAND_MAX_MS);

        return handSince === null || now - handSince < handMs;
    }

    /** @param {boolean} isHeld A slot of the process stays free, and the jobs of other lanes could have it. */
    function noteHand(isHeld) {
        const now = Date.now();

        if (isHeld) {
            handSince ??= now;
        } else if (handSince !== null) {
            // Not for a turn that came late
            handPauseUntil = now + (Math.min(now - handSince, handMs) * HAND_PAUSE);
            handSince = null;
        }
    }

    /**
     * @param {string} key
     * @returns {string[]} The keys that its jobs needed lately.
     */
    function othersOf(key) {
        return [...together.get(key) ?? []].filter(([, until]) => until > Date.now()).map(([other]) => other);
    }

    return {
        take,
        ended: (keys, group) => {
            for (const key of keys) {
                put(key, { after: group ?? '\u007F' });
            }

            // Their jobs may have waited for one of these keys
            readHomes();
        },
        // New jobs may be there. The lines get none from an enqueue
        woken: readHomes,
        told: () => {
            lookAt = Math.min(lookAt, Date.now() + LOOK_TOLD_MS);
        },
    };
}

/**
 * @param {import('./limit_turns.js').TurnView} view
 * @param {readonly string[]} lanes
 * @returns {{ key: string, lane: string, waitedMs: number } | null} The lane that waits longest for a full key.
 */
function longestWaiting(view, lanes) {
    const waits = view.places.filter(place => place.exists && place.room <= 0 && !isRateKey(place.key)
        && view.lanes.some(row => row.key === place.key && !lanes.includes(row.lane) && row.seenMs < LANE_USED_MS))
        .map(({ key, lane }) => ({
            key, lane, waitedMs: view.lanes.find(row => row.key === key && row.lane === lane)?.waitedMs ?? 0,
        }))
        .filter(({ waitedMs }) => waitedMs >= 0);

    return waits.toSorted((a, b) => b.waitedMs - a.waitedMs)[0] ?? null;
}

/**
 * A line with several groups, or lanes of other processes, needs its row: they take turns there. That of a rate key is
 * another one than the row of its quota.
 * @param {import('./limit_turns.js').TurnView} view
 * @param {ReturnType<typeof chooseTurn>} choice
 * @param {ReadonlyMap<string, unknown>} held The keys whose rows of the turns are held.
 */
function needRows(view, choice, held) {
    for (const { key, status, jobs } of view.places) {
        if (status === 'blocked' && !isHome(key) && jobs.length
            && (view.others.some(other => other.key === key) || jobs.some(job => job.group !== jobs[0].group))
            && !held.has(key)) {
            choice.rows.add(key);
        }
    }
}
