// The choice of a turn: a lane with fair groups and global concurrency limits. The groups come in turn, each starts its
// oldest job, round after round. A group whose oldest job has a full key waits as a whole: oldest first within a group.
// A key of several groups is shared: a claim holds its row while it decides. A key of one group (a limit per customer)
// needs no row: the primary key of the slots guards it. See docs/design.md › Global limits.

/** Sorts after every group (printable ASCII): the jobs without a group come last in the rotation */
const NULL_GROUP_ORDER = '\u007F';

/**
 * @typedef {{ id: string, group: string | null, limits: import('./concurrency_keys.js').GlobalLimit[] }} TurnJob
 * @typedef {object} TurnView What a turn read.
 * @property {TurnJob[]} jobs The oldest due jobs of the next groups, oldest first.
 * @property {Map<string, Set<number>>} held The held slots of their keys.
 * @property {(string | null)[]} groups The groups that it read.
 * @property {boolean} cut There may be more groups.
 * @property {number | null} nextDelayMs Until the next future job of the lane.
 */

/**
 * @typedef {object} TurnChoice
 * @property {TurnJob[]} chosen
 * @property {{ key: string, slot: number, id: string }[]} holds Their slots, in the order of (key, slot).
 * @property {Map<string, string | null>} lastGroups Of each shared key of the chosen jobs: the last group.
 * @property {{ group: string, key: string }[]} full The groups that wait for a full key of their own.
 * @property {string | null} fullShared A full shared key for which a group waits.
 * @property {boolean} sharedRoom A shared key of a read job has room after the choice.
 * @property {boolean} sharedFits Without the rows: a job with shared keys could start.
 * @property {boolean} others A job without a shared key was read.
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

    for (const { group, limits } of jobs) {
        for (const { key } of limits) {
            if (groupOf.has(key) && groupOf.get(key) !== group) {
                shared.add(key);
            }

            groupOf.set(key, group);
        }
    }

    return [...shared];
}

/**
 * @param {TurnView} view
 * @param {object} params
 * @param {string | null} params.after The group after which the turn starts.
 * @param {number} params.want The most jobs to start.
 * @param {ReadonlySet<string>} params.shared
 * @param {boolean} params.withShared False: a look without the rows of the shared keys. Their jobs are left alone.
 * @returns {TurnChoice}
 */
export function chooseTurn({ jobs, held }, { after, want, shared, withShared }) {
    /** @type {Map<string | null, TurnJob[]>} */
    const byGroup = new Map();

    for (const job of jobs) {
        byGroup.set(job.group, [...byGroup.get(job.group) ?? [], job]);
    }

    let groups = inTurn([...byGroup.keys()], after);
    const taken = new Map([...held].map(([key, slots]) => [key, new Set(slots)]));
    /** @type {TurnChoice} */
    const choice = {
        chosen: [], holds: [], lastGroups: new Map(), full: [], fullShared: null, sharedRoom: false, sharedFits: false,
        others: jobs.some(job => !job.limits.some(({ key }) => shared.has(key))), ranOut: false,
    };
    const isFull = (/** @type {import('./concurrency_keys.js').GlobalLimit} */ { key, max }) => (
        (taken.get(key)?.size ?? 0) >= max);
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

                choice.fullShared = job.limits.find(limit => shared.has(limit.key) && isFull(limit))?.key
                    ?? choice.fullShared;

                if (own && group !== null && (held.get(own.key)?.size ?? 0) >= own.max) {
                    choice.full.push({ group, key: own.key });
                }
            } else if (!withShared && job.limits.some(({ key }) => shared.has(key))) {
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

    /** @param {TurnJob} job */
    function take(job) {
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
