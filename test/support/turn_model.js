// Several processes that take turns (src/turns.js, src/limit_turns.js) over one store in memory, in simulated time. A
// database needs an hour for what this plays in seconds: the order in which the turns of the processes meet. The store
// does what mysql_turns.js does, each turn at once: who waits where, who has which slot, and what the lanes say. Not
// here: the dispatcher (src/dispatcher.test.js), and the SQL.
import { incrementUs, waitUs } from '../../src/gcra.js';
import { inTurn, isHome } from '../../src/limit_turns.js';
import { isRateKey } from '../../src/rate_keys.js';
import { createTurns } from '../../src/turns.js';

/**
 * @typedef {{ name: string, keys: readonly string[] }} ModelLane `keys`: of LIMITS. Those with a `:` have the group of
 *     the job as their value.
 * @typedef {{ name: string, keys: readonly string[], jobs?: number, jobMs?: number, refill?: boolean,
 *     keysOf?: (n: number) => readonly string[], groupOf?: (n: number) => string }} ModelLaneOptions `refill`: each
 *     start brings another job.
 * @typedef {{ slots: number, lanes: readonly string[], localMax?: Record<string, number>,
 *     from?: number }} ModelProcess `from`: it starts so many ms later
 * @typedef {{ fail?: number, held?: number, lost?: number, retry?: number, otherMax?: number, killMs?: number,
 *     pauseMs?: number, arriveMs?: number }} Trouble Parts of all, or the ms between two: turns that fail (at the
 *     start, at the end, after the commit), chosen jobs that the app holds or whose slot another claim took, runs that
 *     are tried again, jobs with one more in their max, kills of a process (its leases end after 2 s), pauses of a lane
 *     (up to 1.5 s), new jobs of a lane.
 * @typedef {{ id: string, lane: string, group: string, runAtMs: number, dueAt: number, tries: number, place: string,
 *     limits: { key: string, max: number }[], rateLimits: import('../../src/rate_keys.js').GlobalRateLimit[],
 *     ms: number }} ModelJob
 */

/**
 * @param {number} seed
 * @returns {() => number} From 0 to 1.
 */
export function randomOf(seed) {
    let state = seed;

    return () => {
        state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7F_FF_FF_FF;

        return state / 0x7F_FF_FF_FF;
    };
}

const LIMITS = ['k', 'm', 'own:', 'tok:', '@api', '@per:', '@hourly:'];
const TROUBLE = 'trouble';
const LEASE_MS = 2000;
const BACKOFF_MS = 400;
/** @type {Record<string, number>} How many of the lanes have the key. Default: 0.4. */
const SHARE = { 'k': 0.65, '@hourly:': 0.12 };

/**
 * Random lanes over shared keys and keys of the customer, and processes that mount some of them.
 * @param {number} seed
 * @param {boolean} [isMixed] The jobs of a lane need different limits.
 * @returns {{ limits: Record<string, { max: number, perMs?: number }>, lanes: ModelLane[], processes: ModelProcess[],
 *     random: () => number }}
 */
export function randomRound(seed, isMixed = false) {
    const random = randomOf(seed * 7919);
    const pick = (/** @type {number[]} */ list) => list[Math.floor(random() * list.length)];

    // The first numbers of near seeds are near
    for (let i = 0; i < 5; i++) {
        random();
    }

    const limits = {
        'k': { max: pick([1, 2]) }, 'm': { max: pick([1, 2, 3]) }, 'own:': { max: 1 }, 'tok:': { max: 2 },
        '@api': { max: 40, perMs: 1000 }, '@per:': { max: 1, perMs: pick([100, 300]) },
        '@hourly:': { max: 1, perMs: 3_600_000 },
    };
    const lanes = Array.from({ length: 3 + Math.floor(random() * 5) }, (_, i) => {
        const keys = LIMITS.filter(name => random() < (SHARE[name] ?? 0.4));

        return { name: `l${i}`, keys: keys.length ? keys : ['k'] };
    });
    const count = 2 + Math.floor(random() * 3);
    const processes = Array.from({ length: count }, (_, i) => ({
        slots: pick([1, 2, 4, 10]),
        lanes: lanes.filter((_lane, at) => at % count === i || random() < 0.3).map(({ name }) => name),
    })).filter(each => each.lanes.length);

    for (const lane of isMixed ? lanes : []) {
        const first = lane.keys;
        const others = LIMITS.filter(() => random() < 0.4);

        Object.assign(lane, { keysOf: (/** @type {number} */ n) => (n % 3 === 0 && others.length ? others : first) });
    }

    return { limits, lanes, processes, random };
}

/** @param {unknown} error */
function throwOthers(error) {
    if (!(error instanceof Error) || error.message !== TROUBLE) {
        throw error;
    }
}

/**
 * @param {readonly ModelJob[]} jobs
 * @returns {number | null} Until the first of them is due.
 */
const nextOf = jobs => (jobs.length ? Math.min(...jobs.map(({ dueAt }) => dueAt)) - Date.now() : null);

/**
 * @param {ModelJob} job
 * @returns {string[]}
 */
const keysOf = ({ limits, rateLimits }) => [...limits, ...rateLimits].map(({ key }) => key);
const older = (/** @type {ModelJob} */ a, /** @type {ModelJob} */ b) => a.runAtMs - b.runAtMs || (a.id < b.id ? -1 : 1);

/**
 * @param {object} params
 * @param {Record<string, { max: number, perMs?: number }>} params.limits `perMs`: a rate limit, `max` starts per time.
 * @param {readonly ModelLaneOptions[]} params.lanes
 * @param {readonly ModelProcess[]} params.processes
 * @param {number} params.jobs Of each lane.
 * @param {() => number} params.random
 * @param {(ms: number) => void} params.setNow The time that `Date.now()` gives.
 * @param {number} [params.jobMs] The time of a job at most.
 * @param {boolean} [params.steady] Go on while jobs run, also if none waits.
 * @param {Trouble} [params.trouble]
 * @param {number} [params.mostMs] The simulated time at most.
 * @returns {Promise<{ left: number, mostIdleMs: number, over: number, idle: string, ms: number,
 *     passed: Record<string, number>, passedGroups: number, starts: Record<string, number>,
 *     startsOfGroups: Record<string, number>,
 *     idleShare: Record<string, number>, emptyTurns: number[], gaps: Record<string, number> }>}
 *     `left`: jobs with quota that never started. `mostIdleMs`: the longest time that a job could start, in a process
 *     with its lane and a free slot, while none of its keys started one. `over`: starts past a limit, or of a job
 *     that ran. `passed`: of each lane, the most starts of other lanes at a shared key of it in a row, while it had a
 *     job that only waited for that key. `passedGroups`: the same for a group of a lane, the worst. `starts`: of each
 *     lane; `startsOfGroups`: of `lane/group`. `idleShare`: of each shared key, the part of the time with a job that
 *     could start and did not. `emptyTurns`: of each process, the most turns per second from 3 s after its last
 *     start. `gaps`: of each lane, the longest time without a start.
 */
export async function playTurns({
    limits, lanes, processes, jobs: count, random, setNow, jobMs = 25, mostMs = 120_000, steady = false,
    trouble: {
        fail = 0, held: heldPart = 0, lost: lostPart = 0, retry = 0, otherMax = 0, killMs, pauseMs, arriveMs,
    } = {},
}) {
    let now = 1_000_000;
    const isNow = (/** @type {number} */ part) => part > 0 && random() < part;
    const fails = (/** @type {number} */ part) => {
        if (isNow(part)) {
            throw new Error(TROUBLE);
        }
    };
    /** @type {Map<string, number>} */
    const pausedUntil = new Map();
    /** @type {Record<string, number>} */
    const startedAt = {};
    /** @type {Record<string, number>} */
    const gaps = Object.fromEntries(lanes.map(({ name }) => [name, 0]));
    /** @type {Map<string, Map<number, string>>} */
    const slots = new Map();
    /** @type {Map<string, number>} In ms. */
    const tats = new Map();
    /**
     * @type {Map<string, { lastGroup: string | null, usedAt: number, keep: { id: string | null, from: number,
     *     until: number, seenAt: number } | null }>}
     */
    const rows = new Map();
    /** @type {Map<string, { key: string, lane: string, since: number | null, seenAt: number }>} */
    const laneRows = new Map();
    /** @type {Map<string, number>} */
    const lastStart = new Map();
    /** @type {Record<string, number>} Since the last start of the lane, or since it had no job that could start */
    const passedNow = {};
    /** @type {Record<string, number>} */
    const passed = {};
    /** @type {Record<string, number>} */
    const starts = {};
    /** @type {Record<string, number>} */
    const startsOfGroups = {};
    /** @type {Map<string, number>} By lane and group */
    const groupsNow = new Map();
    let passedGroups = 0;
    let over = 0;
    const newJob = (/** @type {ModelLaneOptions} */ lane, /** @type {number} */ n) => {
        const group = lane.groupOf?.(n) ?? `g${Math.floor(random() * random() * 5)}`;
        const named = (lane.keysOf?.(n) ?? lane.keys).map((name) => {
            const { max, perMs } = limits[name];

            return {
                key: name.endsWith(':') ? `${name}${group}` : name, max: max + Number(!perMs && isNow(otherMax)), perMs,
            };
        });
        const job = {
            id: `${lane.name}-${String(n).padStart(5, '0')}`, lane: lane.name, group, runAtMs: n, dueAt: 0, tries: 0,
            place: '',
            limits: named.filter(({ perMs }) => !perMs).map(({ key, max }) => ({ key, max })),
            rateLimits: named.filter(({ perMs }) => perMs).map(({ key, max, perMs }) => (
                { key, max, per_us: Number(perMs) * 1000, burst: 1, cost: 1 })),
            ms: lane.jobMs ?? 1 + Math.floor(random() * jobMs),
        };

        return { ...job, place: keysOf(job).find(isHome) ?? '' };
    };
    /** @type {Map<string, number>} */
    const made = new Map(lanes.map(lane => [lane.name, lane.jobs ?? count]));
    let waiting = lanes.flatMap(lane => Array.from({ length: lane.jobs ?? count }, (_, n) => newJob(lane, n)));
    const heldOf = (/** @type {string} */ key) => slots.get(key)?.size ?? 0;
    const debtOf = (/** @type {string} */ key) => Math.max(0, (tats.get(key) ?? 0) - now) * 1000;
    const quotaMs = (/** @type {ModelJob} */ job) => Math.max(0, ...job.rateLimits.map(
        limit => waitUs(debtOf(limit.key), limit) / 1000));
    const isDue = (/** @type {ModelJob} */ job) => job.dueAt <= now && (pausedUntil.get(job.lane) ?? 0) <= now;
    const canStart = (/** @type {ModelJob} */ job) => isDue(job) && quotaMs(job) <= 0
        && job.limits.every(({ key, max }) => heldOf(key) < max);
    const roomOf = (/** @type {ModelJob} */ job, /** @type {string} */ key) => {
        const limit = job.limits.find(each => each.key === key);
        const rate = job.rateLimits.find(each => each.key === key);

        return limit ? limit.max - heldOf(key) : Number(!rate || waitUs(debtOf(key), rate) <= 0) * 1000;
    };

    const behindOf = (/** @type {ModelJob} */ job, /** @type {string} */ place) => keysOf(job).filter(
        key => key !== place && waiting.some(other => other.place === key && other.lane === job.lane
            && other.group === job.group && older(other, job) < 0));

    /** @param {readonly { lane: string, group: string, limits: readonly { key: string }[] }[]} chosen */
    function noteGroups(chosen) {
        if (!chosen.length) {
            return;
        }

        /** @type {Map<string, Set<string>>} The shared keys for which alone a job of the group waits */
        const ready = new Map();

        for (const job of waiting.filter(each => quotaMs(each) <= 0
            && each.limits.every(({ key, max }) => isHome(key) || heldOf(key) < max))) {
            const name = `${job.lane}\n${job.group}`;

            ready.set(name, new Set([...ready.get(name) ?? [], ...job.limits.map(({ key }) => key).filter(isHome)]));
        }

        for (const name of [...groupsNow.keys()].filter(each => !ready.has(each))) {
            groupsNow.delete(name);
        }

        for (const [name, keys] of ready) {
            const hasStarted = chosen.some(job => `${job.lane}\n${job.group}` === name);
            const beside = chosen.filter(job => job.limits.some(({ key }) => keys.has(key))).length;

            groupsNow.set(name, hasStarted ? 0 : (groupsNow.get(name) ?? 0) + beside);
            passedGroups = Math.max(passedGroups, groupsNow.get(name) ?? 0);
        }
    }

    /**
     * @param {{ running: Set<string> }} self
     * @param {import('../../src/store/store.js').TakeTurnParams} params
     * @returns {import('../../src/store/store.js').TurnTaken}
     */
    function takeTurn(self, { lanes: own, keys, create, want, placesOf, choose, passed: passedOver }) {
        fails(fail / 2);

        for (const key of create) {
            rows.set(key, rows.get(key) ?? { lastGroup: null, usedAt: now, keep: null });
        }

        const held = keys.filter(key => rows.has(key));
        const requests = placesOf(new Map(held.map((key) => {
            const { lastGroup = null, usedAt = now, keep = null } = rows.get(key) ?? {};

            return [key, {
                lastGroup, usedMs: now - usedAt,
                keep: keep && {
                    id: keep.id, ms: keep.until - keep.from, leftMs: keep.until - now, seenMs: now - keep.seenAt,
                },
            }];
        })));
        const at = (/** @type {string} */ key, lane = '') => waiting.filter(
            job => job.place === key && isDue(job) && (lane === '' ? own.includes(job.lane) : job.lane === lane));
        // oxlint-disable-next-line no-map-spread -- the request belongs to the turn
        const places = requests.map((request) => {
            const isPlace = request.key === '' || request.status === 'blocked';
            const here = isPlace
                ? at(request.key, request.lane).filter(({ id }) => !passedOver.includes(id)).toSorted(older)
                : [];
            const room = here.length && request.key !== '' ? roomOf(here[0], request.key) : want;
            const groups = inTurn([...new Set(here.map(({ group }) => group))], request.after);
            // The next groups, and their oldest jobs: one more than there is room
            const read = groups.slice(0, Math.min(room, want) + 1);

            return {
                ...request, exists: here.length > 0, room: here.length || request.key === '' ? room : 0,
                cut: read.length < groups.length, depth: 2,
                jobs: room > 0
                    ? read.flatMap(group => here.filter(job => job.group === group).slice(0, 2)).map(job => ({
                            id: job.id, lane: job.lane, group: job.group, runAtMs: job.runAtMs, limits: job.limits,
                            rateLimits: job.rateLimits,
                            behind: request.key === ''
                                ? []
                                : behindOf(job, request.key),
                        }))
                    : [],
            };
        });
        const ownDue = waiting.filter(job => own.includes(job.lane) && isDue(job));
        const homes = [...new Set(ownDue.filter(job => job.place !== '' && isHome(job.place))
            .map(({ place }) => place))].filter(key => !keys.includes(key));
        const isOpen = (/** @type {string} */ key) => roomOf(at(key)[0], key) > 0;
        /** @type {import('../../src/limit_turns.js').TurnView['owners']} */
        const owners = [];

        for (const job of waiting.filter(isDue)) {
            if (held.some(key => rows.get(key)?.keep?.id === job.id)) {
                owners.push({ ...job, behind: behindOf(job, job.place) });
            }
        }

        const all = [...new Set([...places.flatMap(({ jobs }) => jobs), ...owners].flatMap(job => (
            [...job.limits, ...job.rateLimits].map(({ key }) => key))))];
        const waitsMs = ownDue.filter(job => keys.includes(job.place) || homes.includes(job.place)).flatMap(
            job => job.rateLimits.filter(({ key }) => key === job.place).map(
                limit => waitUs(debtOf(limit.key), limit) / 1000)).filter(ms => ms > 0);
        /** @type {import('../../src/limit_turns.js').TurnView} */
        const view = {
            places,
            held: new Map([...new Set([...held, ...all])].map(key => [key, new Set(slots.get(key)?.keys())])),
            debts: new Map([...new Set([...keys, ...all])].filter(isRateKey).map(key => [key, debtOf(key)])),
            lines: new Set(all.filter(key => at(key).length)),
            openHomes: homes.filter(isOpen), fullHomes: homes.filter(key => !isOpen(key)),
            waitMs: waitsMs.length ? Math.ceil(Math.min(...waitsMs)) : null,
            others: keys.flatMap(key => [...new Set(waiting.filter(job => job.place === key && !own.includes(job.lane))
                .map(({ lane }) => lane))].map(lane => ({ key, lane }))),
            lanes: [...laneRows.values()].filter(({ key }) => held.includes(key)).map(
                ({ key, lane, since, seenAt }) => (
                    { key, lane, since, waitedMs: since === null ? null : now - since, seenMs: now - seenAt })),
            blocked: waiting.some(({ place }) => place !== ''),
            owners,
            nextDelayMs: nextOf(waiting.filter(job => own.includes(job.lane) && job.dueAt > now)),
        };
        const { choice, waits } = choose(view);

        fails(fail / 2);

        const heldIds = new Set(choice.chosen.filter(() => isNow(heldPart)).map(({ id }) => id));
        const lost = choice.chosen.filter(job => !heldIds.has(job.id) && job.limits.length > 0 && isNow(lostPart))
            .map(({ id }) => id);

        choice.holds = choice.holds.filter(({ id }) => !heldIds.has(id) && !lost.includes(id));

        const starting = choice.chosen.filter(({ id }) => !heldIds.has(id) && !lost.includes(id));

        for (const { key, lane, keep, sinceMs, seenMs } of waits) {
            const row = laneRows.get(`${key}\n${lane}`);
            const since = sinceMs === null ? null : now + sinceMs;

            laneRows.set(`${key}\n${lane}`, {
                key, lane, seenAt: now + seenMs, since: keep ? row?.since ?? since : since,
            });
        }

        for (const { key, slot, id } of choice.holds) {
            const taken = slots.get(key) ?? new Map();
            const max = starting.find(job => job.id === id)?.limits.find(limit => limit.key === key)?.max ?? 0;

            // Each job by its own max
            over += Number(taken.has(slot) || taken.size >= max);
            slots.set(key, taken.set(slot, id));
        }

        for (const { id, lane, rateLimits, limits: own_ } of starting) {
            gaps[lane] = Math.max(gaps[lane], now - (startedAt[lane] ?? 1_000_000));
            startedAt[lane] = now;
            over += Number(rateLimits.some(limit => waitUs(debtOf(limit.key), limit) > 1));

            for (const limit of rateLimits) {
                tats.set(limit.key, Math.max(tats.get(limit.key) ?? 0, now) + (incrementUs(limit) / 1000));
            }

            for (const { key } of [...own_, ...rateLimits]) {
                lastStart.set(key, now);
            }

            self.running.add(id);
        }

        for (const [key, lastGroup] of choice.lastGroups) {
            Object.assign(rows.get(key) ?? {}, { lastGroup, usedAt: now });
        }

        for (const key of choice.seenKeeps) {
            Object.assign(rows.get(key)?.keep ?? {}, { seenAt: now });
        }

        for (const key of choice.usedKeeps) {
            const { keep } = rows.get(key) ?? {};

            Object.assign(keep ?? {}, { id: null, until: Math.min(now, keep?.until ?? now) });
            Object.assign(rows.get(key) ?? {}, { usedAt: now });
        }

        for (const [key, { id, ms }] of choice.keeps) {
            Object.assign(rows.get(key) ?? {}, { keep: { id, from: now, until: now + ms, seenAt: now } });
        }

        for (const lane of lanes) {
            const ready = waiting.filter(job => job.lane === lane.name && quotaMs(job) <= 0
                && job.limits.every(({ key, max }) => isHome(key) || heldOf(key) < max));
            const isBeside = choice.chosen.filter(job => job.lane !== lane.name && ready.some(each => keysOf(each).some(
                key => isHome(key) && keysOf(/** @type {any} */ (job)).includes(key))));

            passedNow[lane.name] = ready.length && !choice.chosen.some(job => job.lane === lane.name)
                ? (passedNow[lane.name] ?? 0) + isBeside.length
                : 0;
            passed[lane.name] = Math.max(passed[lane.name] ?? 0, passedNow[lane.name]);
            starts[lane.name] = (starts[lane.name] ?? 0) + starting.filter(job => job.lane === lane.name).length;
        }

        for (const { lane, group } of starting) {
            startsOfGroups[`${lane}/${group}`] = (startsOfGroups[`${lane}/${group}`] ?? 0) + 1;
        }

        noteGroups(choice.chosen);

        const ids = new Set(starting.map(({ id }) => id));
        const started = waiting.filter(({ id }) => ids.has(id));

        over += starting.length - started.length;

        waiting = waiting.filter(({ id }) => !ids.has(id));

        for (const { lane: name } of started) {
            const lane = /** @type {ModelLaneOptions} */ (lanes.find(each => each.name === name));

            if (lane.refill) {
                made.set(name, Number(made.get(name)) + 1);
                waiting.push(newJob(lane, Number(made.get(name))));
            }
        }

        return { view, jobs: /** @type {any} */ (started), lost };
    }

    /**
     * @param {import('../../src/limit_turns.js').TurnChoice['moves']} moves
     * @returns {{ moved: number, open: string[] }}
     */
    function moveJobs(moves) {
        let moved = 0;

        for (const { place, lane, group, key, most, hidden } of moves) {
            const read = waiting.filter(
                each => each.place === place && each.lane === lane && each.group === group && isDue(each))
                .toSorted(older).slice(0, Math.min(most, 1000));
            const shown = read.findLastIndex(each => !keysOf(each).includes(key));

            for (const job of read.slice(0, hidden ? Math.max(0, shown) : read.length)
                .filter(each => keysOf(each).includes(key))) {
                job.place = key;
                moved++;
            }
        }

        return { moved, open: [] };
    }

    const newProcess = (/** @type {ModelProcess} */ each, startMs = each.from ?? 0) => {
        const running = new Set();
        const store = {
            takeTurn: async (/** @type {any} */ params) => takeTurn({ running }, params),
            moveJobs: async (/** @type {any} */ moves) => {
                fails(fail);

                return moveJobs(moves);
            },
            lookAtLines: async (/** @type {string} */ _after, /** @type {string[]} */ own) => {
                fails(fail);

                return {
                    room: [...new Set(waiting.filter(job => own.includes(job.lane) && isDue(job) && job.place !== ''
                        && !isHome(job.place) && roomOf(job, job.place) > 0).map(({ place }) => place))],
                    last: null, any: true,
                };
            },
        };
        const turns = createTurns(/** @type {any} */ ({
            store, random, tellLanes: () => {},
            reportError: throwOthers,
        }));

        return {
            ...each, running, turns, at: now + startMs + (random() * 20),
            turnsAt: /** @type {number[]} */ ([]), mostTurns: 0,
        };
    };
    const model = processes.map(each => newProcess(each));
    /** @type {{ at: number, job: ModelJob, self: typeof model[number] }[]} */
    let runs = [];
    /** @type {Map<string, number>} */
    const idleSince = new Map();
    let mostIdleMs = 0;
    let idle = '';
    const end = now + mostMs;

    const hasSlot = (/** @type {ModelJob} */ job) => model.some(
        each => each.lanes.includes(job.lane) && each.running.size < each.slots);

    /** @type {Record<string, { idle: number, all: number }>} */
    const times = {};

    /** @param {number} ms That pass now: what could start meanwhile? */
    function noteIdle(ms) {
        for (const key of Object.keys(limits).filter(each => isHome(each) && !isRateKey(each))) {
            const own = waiting.filter(job => keysOf(job).includes(key));
            const time = times[key] ?? { idle: 0, all: 0 };
            const isIdle = heldOf(key) < limits[key].max && own.some(job => canStart(job) && hasSlot(job));

            times[key] = { idle: time.idle + (isIdle ? ms : 0), all: time.all + (own.length ? ms : 0) };
        }
    }

    const runsOf = (/** @type {ModelJob[]} */ started, /** @type {typeof model[number]} */ self) => started.map(
        job => ({ at: now + job.ms, job, self }));

    // Jobs whose quota comes after the end never start
    const isLeft = () => waiting.some(job => now + quotaMs(job) < end);

    const goesOn = () => isLeft() || (steady && runs.length > 0);

    /** @type {{ at: number, happen: () => void }[]} */
    let events = [];
    const after = (/** @type {number} */ ms, /** @type {() => void} */ happen) => events.push({ at: now + ms, happen });
    const freeSlotsOf = (/** @type {ModelJob} */ job) => {
        for (const { key } of job.limits) {
            const taken = /** @type {Map<number, string>} */ (slots.get(key));

            taken.delete(/** @type {[number, string]} */ ([...taken].find(([, id]) => id === job.id))[0]);
        }
    };
    const waitAgain = (/** @type {ModelJob} */ job, dueAt = now) => waiting.push(
        { ...job, tries: job.tries + 1, dueAt, place: keysOf(job).find(isHome) ?? '' });
    /**
     * @param {number | undefined} ms The mean time between two.
     * @param {() => void} happen
     */
    const nowAndThen = (ms, happen) => {
        if (ms) {
            after(random() * 2 * ms, () => {
                happen();
                nowAndThen(ms, happen);
            });
        }
    };

    nowAndThen(killMs, () => {
        const at = Math.floor(random() * model.length);
        const killed = runs.filter(({ self }) => self === model[at]).map(({ job }) => job);

        runs = runs.filter(({ self }) => self !== model[at]);
        model[at] = newProcess(processes[at], 100);
        after(LEASE_MS, () => {
            for (const job of killed) {
                freeSlotsOf(job);
                waitAgain(job);
            }
        });
    });
    nowAndThen(pauseMs, () => {
        pausedUntil.set(lanes[Math.floor(random() * lanes.length)].name, now + (random() * 1500));
    });
    nowAndThen(arriveMs, () => {
        const lane = lanes[Math.floor(random() * lanes.length)];

        made.set(lane.name, Number(made.get(lane.name)) + 1);
        waiting.push(newJob(lane, Number(made.get(lane.name))));

        for (const each of model.filter(({ lanes: own }) => own.includes(lane.name))) {
            each.turns.woken([lane.name]);
            each.at = Math.min(each.at, now + 1);
        }
    });

    while (goesOn() && now < end) {
        const next = [...model, ...runs, ...events].toSorted((a, b) => a.at - b.at)[0];

        noteIdle(Math.max(now, next.at) - now);
        now = Math.max(now, next.at);
        setNow(now);

        if ('happen' in next) {
            events = events.filter(event => event !== next);
            next.happen();
        } else if ('job' in next) {
            runs = runs.filter(run => run !== next);
            next.self.running.delete(next.job.id);
            freeSlotsOf(next.job);

            if (next.job.tries < 3 && isNow(retry)) {
                waitAgain(next.job, now + BACKOFF_MS);
            }

            next.self.turns.ended(keysOf(next.job), next.job.group);
            next.self.at = Math.min(next.self.at, now + (random() * 4));
        } else {
            const free = next.slots - next.running.size;
            const roomOfLane = (/** @type {string} */ lane) => (next.lanes.includes(lane)
                ? Math.min(free, (next.localMax?.[lane] ?? Infinity)
                - [...next.running].filter(id => id.startsWith(`${lane}-`)).length)
                : 0);
            const open = next.lanes.filter(lane => roomOfLane(lane) > 0);

            if (open.length > 0) {
                // oxlint-disable-next-line no-await-in-loop -- one turn after the other
                const { jobs: started, again, delayMs } = await next.turns.take(
                    { lanes: open, fullLanes: open.length < next.lanes.length, want: free, freeOf: roomOfLane },
                    /** @type {any} */ ({ lockToken: 't', lockedBy: 'p', leaseMs: 1000, start: () => {} }),
                ).catch((/** @type {unknown} */ error) => {
                    throwOthers(error);

                    return { jobs: [], again: false, delayMs: 50 };
                });

                runs.push(...runsOf(/** @type {any} */ (started), next));
                // Once it ran nothing new for 3 s
                next.turnsAt = started.length ? [now] : [...next.turnsAt, now];
                next.mostTurns = Math.max(next.mostTurns, now < next.turnsAt[0] + 4000
                    ? 0
                    : Math.round(next.turnsAt.filter(at => at > next.turnsAt[0] + 3000).length * 1000
                        / (now - next.turnsAt[0] - 3000)));
                // A turn takes some ms, now and then many: another transaction holds its rows
                next.at = now + 2 + (random() * 8) + (random() < 0.03 ? random() * 700 : 0)
                    + (again ? 0 : delayMs ?? 60_000);
            } else {
                next.at = Infinity;
            }
        }

        for (const job of waiting) {
            const isHere = canStart(job) && hasSlot(job);
            const since = Math.max(isHere ? idleSince.get(job.id) ?? now : now,
                ...keysOf(job).map(key => lastStart.get(key) ?? 0));

            idleSince.set(job.id, since);

            if (now - since > mostIdleMs) {
                mostIdleMs = now - since;
                idle = `${job.lane} ${job.group} at ${job.place}: ${keysOf(job)}`;
            }
        }
    }

    return {
        left: waiting.filter(job => quotaMs(job) < 60_000).length, mostIdleMs: Math.round(mostIdleMs), over, idle,
        passed, passedGroups, starts, startsOfGroups, emptyTurns: model.map(({ mostTurns }) => mostTurns),
        gaps: Object.fromEntries(Object.entries(gaps).map(
            ([name, ms]) => [name, Math.round(Math.max(ms, now - (startedAt[name] ?? 1_000_000)))])),
        idleShare: Object.fromEntries(Object.entries(times).map(
            ([key, time]) => [key, Math.round((time.idle / Math.max(1, time.all)) * 100) / 100])),
        ms: Math.round(now - 1_000_000),
    };
}
