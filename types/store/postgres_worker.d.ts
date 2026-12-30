export type Executor = import('../types.js').Executor;
export type ProbeRow = import('./store.js').ProbeRow;
export type Candidate = import('./store.js').Candidate;
export type ClaimParams = import('./store.js').ClaimParams;
export type ClaimedJob = import('./store.js').ClaimedJob;
/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {import('./store.js').ProbeRow} ProbeRow */
/** @typedef {import('./store.js').Candidate} Candidate */
/** @typedef {import('./store.js').ClaimParams} ClaimParams */
/** @typedef {import('./store.js').ClaimedJob} ClaimedJob */
/** The due jobs of each lane with global limits that a search of candidates reads */
export declare const LIMIT_WINDOW_SIZE = 500;
/**
 * @param {string} column
 * @returns {string} The epoch milliseconds of a time column.
 */
export declare const epochMs: (column: string) => string;
export declare const HELD = "(s.held_until IS NULL OR s.held_until >= clock_timestamp())";
/**
 * A column of the limits of a job, null for a job past its maxStalls: its claim fails it, so it takes no slot and no
 * quota, and is never blocked (docs/design.md › Leases and stalls).
 * @param {string} column
 * @returns {string}
 */
export declare const unlessStalledOut: (column: string) => string;
/**
 * @param {string} tat
 * @returns {string} The debt of a rate key in µs (gcra.js): how far its tat is ahead of now.
 */
export declare const debtUs: (tat: string) => string;
/**
 * An array parameter, behind a subquery (an InitPlan): the planner does not see its elements, in a custom plan either.
 * PostgreSQL plans the first 5 executions of a prepared statement with the parameters' values, then keeps its generic
 * plan if that costs no more than the custom ones did. A generic plan assumes 10 elements in an array; a custom one,
 * which counts them, costs less with fewer, so each execution was planned again (planning took several times the
 * execution). With the count hidden from both, the generic plan wins, and is planned once per connection, and again
 * for each size band of the jobs table for the statements of a runner on the jobs (store.js, `sizeBandedPlans`).
 * @param {number} position The parameter's position, from 1.
 * @param {'text' | 'integer' | 'bigint' | 'timestamptz'} type The type of its elements.
 * @returns {string}
 */
export declare const arrayParam: (position: number, type: 'text' | 'integer' | 'bigint' | 'timestamptz') => string;
/**
 * The oldest jobs of a lane or of a key, read in the order of their index until the limit. The planner takes the lane
 * or the key for an average one, so one LIMIT is not enough. A number: where an average one has fewer jobs, the plan
 * reads and sorts them all, also those of a deep one. An expression: the plan is made for a tenth of the jobs, and with
 * many jobs, that is a read of the whole table. With both, it is made for a tenth of the number at most, and only the
 * index gives a few rows without reading the others.
 * @param {string} read The read of the jobs: ordered, its LIMIT a number that `limit` never passes.
 * @param {string} limit The SQL of the limit, with a column: the planner must not know its value.
 * @returns {string} A FROM item.
 */
export declare const oldestFirst: (read: string, limit: string) => string;
/**
 * The settings of the rate keys of a JSON array (`rate_limits`), with the increment of a start and the allowance of
 * the key in µs, as gcra.js computes them. Bigints: cost × per_us is at most 6 × 10^17. The LIMIT, the most keys of a
 * job, is for the planner: it assumes 100 rows of the function.
 * @param {string} json
 * @returns {string} A FROM item `e`, with `key`, `inc` and `allow`.
 */
export declare const rateLimitsOf: (json: string) => string;
/**
 * The next due time of each given lane with pending jobs, not paused; null: of each lane. PostgreSQL has no loose index
 * scan: for all lanes, a recursive CTE skips from one pending lane to the next on the partial index, two index probes
 * per pending lane (a paused lane: one, and its row in `<p>paused_lanes`).
 * @param {Executor} executor
 * @param {string} p
 * @param {string[] | null} lanes
 * @returns {Promise<ProbeRow[]>}
 */
export declare function probe(executor: Executor, p: string, lanes: string[] | null): Promise<ProbeRow[]>;
/**
 * The due jobs of lanes with global limits, oldest first: at most `limit` of each lane whose keys have room, and those
 * with a full key, which the claim blocks. A key is full when its held slots reach the max of the job, or a rate key
 * has no quota left for it after the older jobs of the search. Without `withRates`, the search leaves out the rate
 * keys, and returns its jobs that have some too, past the max of their lane: they tell their lanes (store.js).
 * @param {Executor} executor
 * @param {string} p
 * @param {Map<string, number>} limitsByLane
 * @param {{ withRates: boolean, paused?: readonly string[] | null }} options `paused`: MySQL and MariaDB only.
 * @returns {Promise<import('./store.js').FoundCandidatesOf>}
 */
export declare function findCandidates(executor: Executor, p: string, limitsByLane: Map<string, number>, { withRates }: {
    withRates: boolean;
    paused?: readonly string[] | null;
}): Promise<import('./store.js').FoundCandidatesOf>;
/**
 * Locks the rows of the rate keys, in the order of the keys (no deadlocks between claims), and creates the missing
 * ones: a new key has its full quota. The claim's first statement does it, with the jobs, when the candidates may have
 * rate keys (`withRates`); else this one, for the keys that it found.
 * @param {string} p
 * @param {string} keys A FROM item `k` with the keys as `limit_key`, sorted, and its ORDER BY.
 * @returns {string}
 */
export declare const lockRateKeysSql: (p: string, keys: string) => string;
/**
 * Claims due jobs among the candidates, and blocks those with a full key. Call it in a queue transaction. The order of
 * the locks: the jobs, the rows of their rate keys, then their slots; the tat of a rate key moves only for the jobs
 * that got all their slots, so nothing is given back. With `withRates`, the statement that locks the jobs locks the
 * rows of their rate keys too: the read of the rows, after it, sees the blocked jobs as they are, without a statement
 * of its own for the lock.
 * @param {Executor} executor
 * @param {string} p
 * @param {ClaimParams} params
 * @returns {Promise<import('./store.js').ClaimResult>}
 */
export declare function claim(executor: Executor, p: string, { candidateIds, fullIds, lockToken, lockedBy, leaseMs, pick, withRates, }: ClaimParams): Promise<import('./store.js').ClaimResult>;
/**
 * @param {string} p
 * @returns {string} The jobs of the CTE `claimed`, with their payloads, as a JSON text: oldest first.
 */
export declare function claimedJobsJson(p: string): string;
/**
 * @param {unknown} json The text of `claimedJobsJson`: null for none.
 * @param {string} lockToken
 * @returns {import('./store.js').StartableJob[]}
 */
export declare function parseClaimedJobs(json: unknown, lockToken: string): import('./store.js').StartableJob[];
/**
 * Finds, chooses, claims and reads the due jobs of lanes without global limits, in one statement (a transaction of its
 * own). Each lane locks its oldest due jobs that no other claim holds (SKIP LOCKED), up to its `maxJobs`. The locked
 * rows are taken in the order of their share, `(running + rank in the lane − 1) / weight`, then the tie order, within
 * the free slots of the local limits and of the instance: the order of `fill()` (fair_share.js), row by row. Then the
 * next due time of each requested lane, among its pending jobs that this claim did not take.
 * @param {Executor} executor Outside a transaction.
 * @param {string} p
 * @param {import('./store.js').ClaimDueParams} params
 * @returns {Promise<import('./store.js').ClaimDueResult>} The jobs in the order of run_at.
 */
export declare function claimDue(executor: Executor, p: string, { requests, limitRooms, free, lockToken, lockedBy, leaseMs, }: import('./store.js').ClaimDueParams): Promise<import('./store.js').ClaimDueResult>;
/**
 * The next due groups of a lane (`fair_group`, `run_at`), as `probeGroups` reads them.
 * @param {string} p
 * @returns {string} The query of a LATERAL after a FROM item `lane` (`name`, `after`, `most`).
 */
export declare const dueGroupsOf: (p: string) => string;
/**
 * The next due groups of each given lane, not paused (store.js, `probeGroups`). Several lanes with few groups: all
 * their groups. Else, of each lane, first its oldest pending jobs: fewer than `FEW_DUE_JOBS` due ones show all its due
 * groups, however many groups have delayed jobs only. If more are due, the walk from the pointer: the groups after it,
 * then those up to it, until enough are due; and the null group.
 * @param {Executor} executor
 * @param {string} p
 * @param {import('./store.js').GroupProbe[]} lanes
 * @returns {Promise<import('./store.js').GroupProbeRow[]>}
 */
export declare function probeGroups(executor: Executor, p: string, lanes: import('./store.js').GroupProbe[]): Promise<import('./store.js').GroupProbeRow[]>;
/**
 * @param {Executor} executor
 * @param {string} p
 * @param {string[]} ids
 * @returns {Promise<Map<string, unknown>>} The payloads by job id, as JSON gives them back.
 */
export declare function readPayloads(executor: Executor, p: string, ids: string[]): Promise<Map<string, unknown>>;
