// Several processes that take turns (src/turns.js, src/limit_turns.js) over one store in memory, in simulated time. A
// database needs an hour for what this plays in seconds: the order in which the turns of the processes meet. The store
// does what mysql_turns.js does, each turn at once: who waits where, who has which slot, and what the lanes say.
import { incrementUs, waitUs } from '../../src/gcra.js';
import { inTurn, isHome, KEEP_MS } from '../../src/limit_turns.js';
import { isRateKey } from '../../src/rate_keys.js';
import { createTurns } from '../../src/turns.js';

/**
 * @typedef {{ name: string, keys: readonly string[] }} ModelLane `keys`: of LIMITS. Those with a `:` have the group of
 *     the job as their value.
 * @typedef {{ slots: number, lanes: readonly string[] }} ModelProcess
 * @typedef {{ id: string, lane: string, group: string, runAtMs: number, place: string, runs: boolean,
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
/** @type {Record<string, number>} How many of the lanes have the key. Default: 0.4. */
const SHARE = { 'k': 0.65, '@hourly:': 0.12 };

/**
 * Random lanes over shared keys and keys of the customer, and processes that mount some of them.
 * @param {number} seed
 * @returns {{ limits: Record<string, { max: number, perMs?: number }>, lanes: ModelLane[], processes: ModelProcess[],
 *     random: () => number }}
 */
export function randomRound(seed) {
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

    return { limits, lanes, processes, random };
}

/**
 * @param {ModelJob} job
 * @returns {string[]}
 */
const keysOf = ({ limits, rateLimits }) => [...limits, ...rateLimits].map(({ key }) => key);
const older = (/** @type {ModelJob} */ a, /** @type {ModelJob} */ b) => a.runAtMs - b.runAtMs || (a.id < b.id ? -1 : 1);

/**
 * @param {object} params
 * @param {Record<string, { max: number, perMs?: number }>} params.limits `perMs`: a rate limit, `max` starts per time.
 * @param {readonly ModelLane[]} params.lanes
 * @param {readonly ModelProcess[]} params.processes
 * @param {number} params.jobs Of each lane.
 * @param {() => number} params.random
 * @param {(ms: number) => void} params.setNow The time that `Date.now()` gives.
 * @param {number} [params.jobMs] The time of a job at most.
 * @param {number} [params.mostMs] The simulated time at most.
 * @returns {Promise<{ left: number, mostIdleMs: number, over: number, idle: string, ms: number,
 *     passed: Record<string, number> }>} `left`: jobs with quota that never started. `mostIdleMs`: the longest time
 *     that a job could start, in a process with its lane and a free slot, while none of its keys started one. `over`:
 *     starts past a limit. `passed`: of each lane, the most starts of other lanes at a shared key of it in a row, while
 *     it had a job that only waited for that key.
 */
export async function playTurns({
    limits, lanes, processes, jobs: count, random, setNow, jobMs = 25, mostMs = 120_000,
}) {
    let now = 1_000_000;
    /** @type {Map<string, Map<number, string>>} */
    const slots = new Map();
    /** @type {Map<string, number>} In ms. */
    const tats = new Map();
    /** @type {Map<string, { lastGroup: string | null, keptUntil: number | null }>} */
    const rows = new Map();
    /** @type {Map<string, { key: string, lane: string, since: number | null, seenAt: number }>} */
    const laneRows = new Map();
    /** @type {Map<string, number>} */
    const lastStart = new Map();
    /** @type {Record<string, number>} Since the last start of the lane, or since it had no job that could start */
    const passedNow = {};
    /** @type {Record<string, number>} */
    const passed = {};
    let over = 0;
    const jobs = lanes.flatMap(lane => Array.from({ length: count }, (_, n) => {
        const group = `g${Math.floor(random() * random() * 5)}`;
        const named = lane.keys.map(name => ({ key: name.endsWith(':') ? `${name}${group}` : name, ...limits[name] }));
        const job = {
            id: `${lane.name}-${String(n).padStart(3, '0')}`, lane: lane.name, group, runAtMs: n, place: '', runs: false,
            limits: named.filter(({ perMs }) => !perMs).map(({ key, max }) => ({ key, max })),
            rateLimits: named.filter(({ perMs }) => perMs).map(({ key, max, perMs }) => (
                { key, max, per_us: Number(perMs) * 1000, burst: 1, cost: 1 })),
            ms: 1 + Math.floor(random() * jobMs),
        };

        return { ...job, place: keysOf(job).find(isHome) ?? '' };
    }));
    let waiting = jobs;
    const heldOf = (/** @type {string} */ key) => slots.get(key)?.size ?? 0;
    const debtOf = (/** @type {string} */ key) => Math.max(0, (tats.get(key) ?? 0) - now) * 1000;
    const quotaMs = (/** @type {ModelJob} */ job) => Math.max(0, ...job.rateLimits.map(
        limit => waitUs(debtOf(limit.key), limit) / 1000));
    const canStart = (/** @type {ModelJob} */ job) => job.limits.every(({ key, max }) => heldOf(key) < max)
        && quotaMs(job) <= 0;
    const roomOf = (/** @type {ModelJob} */ job, /** @type {string} */ key) => {
        const limit = job.limits.find(each => each.key === key);
        const rate = job.rateLimits.find(each => each.key === key);

        return limit ? limit.max - heldOf(key) : Number(!rate || waitUs(debtOf(key), rate) <= 0) * 1000;
    };

    const behindOf = (/** @type {ModelJob} */ job, /** @type {string} */ place) => keysOf(job).filter(
        key => key !== place && waiting.some(other => other.place === key && other.lane === job.lane
            && other.group === job.group && older(other, job) < 0));

    /**
     * @param {{ running: Set<string> }} self
     * @param {import('../../src/store/store.js').TakeTurnParams} params
     * @returns {import('../../src/store/store.js').TurnTaken}
     */
    function takeTurn(self, { lanes: own, keys, create, want, placesOf, choose }) {
        for (const key of create) {
            rows.set(key, rows.get(key) ?? { lastGroup: null, keptUntil: null });
        }

        const held = keys.filter(key => rows.has(key));
        const requests = placesOf(new Map(held.map((key) => {
            const row = /** @type {{ lastGroup: string | null, keptUntil: number | null }} */ (rows.get(key));

            return [key, { lastGroup: row.lastGroup, keptMs: row.keptUntil === null ? null : row.keptUntil - now }];
        })));
        const at = (/** @type {string} */ key, lane = '') => waiting.filter(
            job => job.place === key && (lane === '' ? own.includes(job.lane) : job.lane === lane));
        // oxlint-disable-next-line no-map-spread -- the request belongs to the turn
        const places = requests.map((request) => {
            const isPlace = request.key === '' || request.status === 'blocked';
            const here = isPlace ? at(request.key, request.lane).toSorted(older) : [];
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
        const homes = [...new Set(waiting.filter(job => own.includes(job.lane) && job.place !== '' && isHome(job.place))
            .map(({ place }) => place))].filter(key => !keys.includes(key));
        const isOpen = (/** @type {string} */ key) => roomOf(at(key)[0], key) > 0;
        const all = [...new Set(places.flatMap(place => place.jobs.flatMap(job => (
            [...job.limits, ...job.rateLimits].map(({ key }) => key)))))];
        const waitsMs = waiting.filter(job => own.includes(job.lane) && (keys.includes(job.place)
            || homes.includes(job.place))).flatMap(job => job.rateLimits.filter(({ key }) => key === job.place).map(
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
                ({ key, lane, since, seenAt }) => ({ key, lane, since, seenMs: now - seenAt })),
            blocked: waiting.some(({ place }) => place !== ''), nextDelayMs: null,
        };
        const { choice, waits } = choose(view);

        for (const { key, lane, wait } of waits) {
            const row = laneRows.get(`${key}\n${lane}`);

            laneRows.set(`${key}\n${lane}`, {
                key, lane, seenAt: now,
                since: { none: null, keep: row?.since ?? now, back: now }[wait],
            });
        }

        for (const { key, slot, id } of choice.holds) {
            const taken = slots.get(key) ?? new Map();

            over += Number(taken.has(slot));
            slots.set(key, taken.set(slot, id));
        }

        for (const { id, rateLimits, limits: own_ } of choice.chosen) {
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
            Object.assign(rows.get(key) ?? {}, { lastGroup });
        }

        for (const [key, until] of [...[...choice.usedKeeps].map(each => /** @type {const} */ ([each, now])),
            ...[...choice.keeps].map(each => /** @type {const} */ ([each, now + KEEP_MS]))]) {
            Object.assign(rows.get(key) ?? {}, { keptUntil: until });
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
        }

        const ids = new Set(choice.chosen.map(({ id }) => id));
        const started = waiting.filter(({ id }) => ids.has(id));

        waiting = waiting.filter(({ id }) => !ids.has(id));

        return { view, jobs: /** @type {any} */ (started), lost: [] };
    }

    /**
     * @param {import('../../src/limit_turns.js').TurnChoice['moves']} moves
     * @returns {{ moved: number, open: string[] }}
     */
    function moveJobs(moves) {
        let moved = 0;

        for (const { place, lane, group, key, most } of moves) {
            for (const job of waiting.filter(each => each.place === place && each.lane === lane && each.group === group)
                .toSorted(older).slice(0, Math.min(most, 1000)).filter(each => keysOf(each).includes(key))) {
                job.place = key;
                moved++;
            }
        }

        return { moved, open: [] };
    }

    const model = processes.map((each) => {
        const running = new Set();
        const store = {
            takeTurn: async (/** @type {any} */ params) => takeTurn({ running }, params),
            moveJobs: async (/** @type {any} */ moves) => moveJobs(moves),
            lookAtLines: async (/** @type {string} */ _after, /** @type {string[]} */ own) => ({
                room: [...new Set(waiting.filter(job => own.includes(job.lane) && job.place !== ''
                    && !isHome(job.place) && roomOf(job, job.place) > 0).map(({ place }) => place))],
                last: null, any: true,
            }),
        };
        const turns = createTurns(/** @type {any} */ ({
            store, random, tellLanes: () => {},
            reportError: (/** @type {unknown} */ error) => {
                throw error;
            },
        }));

        return { ...each, running, turns, at: now + (random() * 20) };
    });
    /** @type {{ at: number, job: ModelJob, self: typeof model[number] }[]} */
    let runs = [];
    /** @type {Map<string, number>} */
    const idleSince = new Map();
    let mostIdleMs = 0;
    let idle = '';
    const end = now + mostMs;

    const runsOf = (/** @type {ModelJob[]} */ started, /** @type {typeof model[number]} */ self) => started.map(
        job => ({ at: now + job.ms, job, self }));

    // Jobs whose quota comes after the end never start
    const isLeft = () => waiting.some(job => now + quotaMs(job) < end);

    while (isLeft() && now < end) {
        const next = [...model, ...runs].toSorted((a, b) => a.at - b.at)[0];

        now = Math.max(now, next.at);
        setNow(now);

        if ('job' in next) {
            runs = runs.filter(run => run !== next);
            next.self.running.delete(next.job.id);

            for (const { key } of next.job.limits) {
                const taken = /** @type {Map<number, string>} */ (slots.get(key));

                taken.delete(/** @type {[number, string]} */ ([...taken].find(([, id]) => id === next.job.id))[0]);
            }

            next.self.turns.ended(keysOf(next.job), next.job.group);
            next.self.at = Math.min(next.self.at, now + (random() * 4));
        } else {
            const free = next.slots - next.running.size;

            if (free > 0) {
                // oxlint-disable-next-line no-await-in-loop -- one turn after the other
                const { jobs: started, again, delayMs } = await next.turns.take(
                    { lanes: next.lanes, fullLanes: false, want: free, freeOf: () => free },
                    /** @type {any} */ ({ lockToken: 't', lockedBy: 'p', leaseMs: 1000, start: () => {} }));

                runs.push(...runsOf(/** @type {any} */ (started), next));
                // A turn takes some ms, now and then many: another transaction holds its rows
                next.at = now + 2 + (random() * 8) + (random() < 0.03 ? random() * 700 : 0)
                    + (again ? 0 : delayMs ?? 60_000);
            } else {
                next.at = Infinity;
            }
        }

        for (const job of waiting) {
            const isHere = canStart(job) && model.some(
                each => each.lanes.includes(job.lane) && each.running.size < each.slots);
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
        passed,
        ms: Math.round(now - 1_000_000),
    };
}
