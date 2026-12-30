// The turns of the lanes with fair groups and global limits: one turn at a time for all of them in this process. A turn
// starts jobs, or moves jobs to the key that they wait for, or there is nothing to do. The choice: limit_turns.js.
// Nothing is forgotten: each turn reads the ready jobs and every home with room. A line is read when a job of its key
// ends here; what this misses, a look each second finds. All that a process remembers here only saves it a read.
import { isRateKey } from './rate_keys.js';
import { chooseTurn, isHome, lanesBefore, LANE_USED_MS, waitsOf } from './limit_turns.js';

/** With jobs that wait, look again after this */
const LOOK_AGAIN_MS = 800;
/** Beside a lane of another process that uses the same key: the slot left for one of them waits for its look */
const LOOK_BESIDE_MS = 25;
const LOOK_BESIDE_MAX_MS = 250;
/** From one look at the lines to the next; after a message of another process */
const LOOK_LINES_MS = 700;
const LOOK_TOLD_MS = 50;
/** Keys that a job needs together are held together for so long after it was seen */
const TOGETHER_MS = 5000;
/** The keys of ended jobs that a turn reads: the others the next one */
const MAX_KEYS = 32;

/**
 * @typedef {{ jobs: import('./store/store.js').StartableJob[], again: boolean, lost: boolean, rate: boolean,
 *     delayMs: number | null }}
 *     TurnResult `rate`: jobs wait for quota. `again`: the next turn at once. `lost`: others took chosen jobs.
 *     `delayMs`: else look again then.
 */

/**
 * @param {object} params
 * @param {import('./store/store.js').Store} params.store
 * @param {(lanes: string[]) => void} params.tellLanes Wakes lanes of other processes.
 * @param {() => number} params.random
 * @returns {{ take: typeof take, ended: (keys: readonly string[], group: string | null) => void,
 *     told: () => void, fresh: () => void }}
 */
export function createTurns({ store, tellLanes, random }) {
    /** @type {Map<string, string | null>} The keys to read, with the group of the job that ended */
    const keysToRead = new Map();
    /** @type {Map<string, string | null>} Keys whose lines had room and jobs left: the next turn reads them */
    const leftKeys = new Map();
    /** @type {Map<string, number>} The rate keys with lines: their next start */
    const rateAt = new Map();
    /** @type {Set<string>} The rows that a turn missed: created if they do not exist */
    const missing = new Set();
    /** @type {Map<string, Map<string, number>>} The homes that jobs need together, until when: a turn holds them all */
    const together = new Map();
    /** @type {Set<string>} The homes with room that gave nothing, in the turns since the last pause of the loop */
    const idle = new Set();
    let lastReady = String.fromCodePoint(33 + Math.floor(random() * 90));
    let turnNumber = 0;
    let wide = false;
    let lookAt = 0;
    let lookAfter = String.fromCodePoint(33 + Math.floor(random() * 90));
    let besideMs = LOOK_BESIDE_MS;

    /**
     * @param {readonly string[]} lanes
     * @param {number} want The jobs that may start.
     * @param {(lane: string) => number} freeOf Of them, of a lane.
     * @param {{ lockToken: string, lockedBy: string, leaseMs: number,
     *     start?: (jobs: readonly import('./store/store.js').StartableJob[]) => void }} owner
     * @returns {Promise<TurnResult>}
     */
    async function take(lanes, want, freeOf, owner) {
        const now = Date.now();

        for (const [key, at] of rateAt) {
            if (at <= now) {
                rateAt.delete(key);
                keysToRead.set(key, null);
            }
        }

        const ended = [...new Map([...leftKeys, ...keysToRead])].slice(0, MAX_KEYS);
        const asked = [...new Set([...ended.map(([key]) => key), ...missing])];
        const keys = [...new Set([...asked, ...asked.flatMap(othersOf)])];
        const create = [...new Set([...missing, ...keys.filter(isHome)])];

        for (const [key] of ended) {
            keysToRead.delete(key);
            leftKeys.delete(key);
        }

        missing.clear();

        const endedAt = new Map(ended);
        /** @type {Set<string>} */
        let rows = new Set();
        /** @type {Map<string, number | null>} */
        let keptMs = new Map();
        /** @type {{ key: string, lane: string }[]} */
        let before = [];
        /** @type {ReturnType<typeof chooseTurn> | undefined} */
        let choice;
        const first = turnNumber++;
        /** @type {Awaited<ReturnType<import('./store/store.js').Store['takeTurn']>>} */
        let result;

        try {
            result = await store.takeTurn({
                lanes,
                keys: keys.toSorted(),
                create: create.toSorted(),
                want,
                wide,
                placesOf: (keyRows) => {
                    keptMs = new Map([...keyRows].map(([key, row]) => [key, row.keptMs]));
                    rows = new Set([...keyRows.keys(), ...keys.filter(isRateKey)]);

                    return lanes.flatMap(lane => [
                        { status: /** @type {const} */ ('pending'), lane, key: '', after: lastReady },
                        ...keys.flatMap((key) => {
                            const after = keyRows.get(key)?.lastGroup ?? endedAt.get(key) ?? null;
                            const line = { status: /** @type {const} */ ('blocked'), lane, key, after };

                            return isHome(key) ? [{ ...line, status: /** @type {const} */ ('pending') }, line] : [line];
                        }),
                    ]);
                },
                choose: (view) => {
                    before = lanesBefore(view.lanes, lanes);
                    choice = chooseTurn(view, { want, freeOf, rows, kept: before, keptMs, first });
                    needRows(view, choice);

                    return { choice, waits: waitsOf(view.lanes, lanes, choice) };
                },
                ...owner,
            });
        } catch (error) {
            // Its keys again
            for (const [key, group] of ended) {
                keysToRead.set(key, keysToRead.get(key) ?? group);
            }

            for (const key of create.filter(isHome)) {
                missing.add(key);
            }

            throw error;
        }

        const { view, jobs, moved, open } = result;
        const chose = /** @type {ReturnType<typeof chooseTurn>} */ (choice);

        lastReady = chose.lastReady ?? lastReady;

        wide = chose.moves.length > 0 && !jobs.length;

        // The clogged places again: their next groups
        for (const key of [...open, ...chose.moves.map(({ place }) => place).filter(place => place !== '')]) {
            keysToRead.set(key, keysToRead.get(key) ?? null);
        }

        noteTogether(view);

        for (const key of chose.idle) {
            idle.add(key);
        }

        for (const key of [...view.openHomes, ...chose.rows].filter(each => !idle.has(each) || chose.rows.has(each))) {
            missing.add(key);
        }

        for (const key of chose.reads) {
            keysToRead.set(key, keysToRead.get(key) ?? null);
        }

        for (const key of chose.left) {
            leftKeys.set(key, endedAt.get(key) ?? null);
        }

        tell(view, before);
        noteRates(view, chose);

        const { found, lookMs } = view.blocked ? await lookAtLines() : { found: false, lookMs: Infinity };
        const beside = view.lanes.some(row => !lanes.includes(row.lane) && row.seenMs < LANE_USED_MS
            && chose.waiting.get(row.key)?.size);
        // Of the moves too: the other processes read the same groups
        const lost = jobs.length < chose.chosen.length || (chose.moves.length > 0 && !moved);
        const waits = view.places.some(place => place.exists) || view.fullHomes || view.blocked;
        const again = moved > 0 || missing.size > 0 || keysToRead.size > 0 || found
            || (!lost && chose.more && jobs.length < want);

        besideMs = jobs.length || !beside ? LOOK_BESIDE_MS : Math.min(besideMs * 1.5, LOOK_BESIDE_MAX_MS);

        if (beside && !again) {
            // The next look holds the rows: it reads who waits, and renews the signs of life
            for (const [key, waiting] of chose.waiting) {
                if (waiting.size) {
                    rateAt.set(key, Date.now() + besideMs);
                }
            }
        }

        const delayMs = Math.min(view.nextDelayMs ?? Infinity, waits ? LOOK_AGAIN_MS : Infinity, lookMs,
            chose.keptForMs ?? Infinity, chose.rateWaitMs ?? Infinity, view.waitMs ?? Infinity,
            ...[...rateAt.values()].map(at => Math.max(0, at - Date.now())));

        return {
            jobs, again, lost, rate: chose.rateWaitMs !== null || view.waitMs !== null,
            delayMs: delayMs === Infinity ? null : delayMs,
        };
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
     * @param {string} key
     * @returns {string[]} The keys that its jobs needed lately.
     */
    function othersOf(key) {
        return [...together.get(key) ?? []].filter(([, until]) => until > Date.now()).map(([other]) => other);
    }

    /**
     * The next start of the rate keys with lines: time alone frees them.
     * @param {import('./limit_turns.js').TurnView} view
     * @param {ReturnType<typeof chooseTurn>} choice
     */
    function noteRates(view, choice) {
        const wait = Math.min(choice.rateWaitMs ?? Infinity, view.waitMs ?? Infinity);

        for (const key of [...view.places.filter(place => place.exists).map(place => place.key),
            ...choice.moves.map(move => move.key)]) {
            if (isRateKey(key) && wait < Infinity && !keysToRead.has(key)) {
                rateAt.set(key, Date.now() + wait);
            }
        }
    }

    /** @returns {Promise<{ found: boolean, lookMs: number }>} */
    async function lookAtLines() {
        const now = Date.now();

        if (now < lookAt) {
            return { found: false, lookMs: lookAt - now };
        }

        lookAt = now + LOOK_LINES_MS;

        const { room, last } = await store.lookAtLines(lookAfter);

        lookAfter = last ?? '';

        for (const key of room) {
            keysToRead.set(key, keysToRead.get(key) ?? null);
        }

        return { found: room.length > 0, lookMs: LOOK_LINES_MS };
    }

    return {
        take,
        ended: (keys, group) => {
            for (const key of keys) {
                keysToRead.set(key, group ?? '\u007F');
            }
        },
        fresh: () => idle.clear(),
        told: () => {
            lookAt = Math.min(lookAt, Date.now() + LOOK_TOLD_MS);
        },
    };
}

/**
 * A line with several groups, or lanes of other processes, needs its row: they take turns there.
 * @param {import('./limit_turns.js').TurnView} view
 * @param {ReturnType<typeof chooseTurn>} choice
 */
function needRows(view, choice) {
    for (const { key, status, jobs } of view.places) {
        if (status === 'blocked' && !isHome(key) && jobs.length
            && (view.others.some(other => other.key === key) || jobs.some(job => job.group !== jobs[0].group))
            && !choice.waiting.has(key)) {
            choice.rows.add(key);
        }
    }
}
