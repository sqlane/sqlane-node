export type Executor = import('../types.js').Executor;
export type ProbeRow = import('./store.js').ProbeRow;
export type Candidate = import('./store.js').Candidate;
export type ClaimParams = import('./store.js').ClaimParams;
export type ClaimedJob = import('./store.js').ClaimedJob;
export type SlotHold = {
    key: string;
    slot: number;
    id: string;
};
/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {import('./store.js').ProbeRow} ProbeRow */
/** @typedef {import('./store.js').Candidate} Candidate */
/** @typedef {import('./store.js').ClaimParams} ClaimParams */
/** @typedef {import('./store.js').ClaimedJob} ClaimedJob */
/** @typedef {{ key: string, slot: number, id: string }} SlotHold A slot of a key, taken for a job */
/** The due jobs of each lane with global limits that a search of candidates reads */
export declare const LIMIT_WINDOW_SIZE = 500;
/**
 * The settings of the rate keys of a JSON array (`rate_limits`), as JSON_TABLE columns.
 * @param {string} json
 * @returns {string} `e`, with `limit_key`, `max_starts`, `per_us`, `burst` and `cost`.
 */
export declare const rateLimitsTable: (json: string) => string;
/**
 * The SQL of the probe. `GROUP BY status, lane`: the whole index prefix, else MySQL does not use a loose index
 * scan. Then the paused lanes, with a null delay: the probe drops them (a filter in the scan would end the loose
 * index scan).
 * @param {string} p
 * @param {number} [laneCount] The lanes of the probe, as parameters; none: all lanes.
 * @returns {string}
 */
export declare function probeSql(p: string, laneCount?: number): string;
/**
 * The next due groups of each given lane (store.js, `probeGroups`). Several lanes with few groups: all their groups, in
 * one statement. Else, of each lane, its next groups: one statement if enough of them are due, or it has few. Else many
 * groups have delayed jobs only: the oldest jobs of the lane, then, if they are all due, as many groups as it takes.
 * The paused lanes are not filtered: the claim skips them. MariaDB too.
 * @param {Executor} executor
 * @param {string} p
 * @param {import('./store.js').GroupProbe[]} lanes
 * @returns {Promise<import('./store.js').GroupProbeRow[]>}
 */
export declare function probeGroups(executor: Executor, p: string, lanes: import('./store.js').GroupProbe[]): Promise<import('./store.js').GroupProbeRow[]>;
/**
 * The next due time of each given lane with pending jobs, not paused; null, or many lanes: of each lane. One index dive
 * per lane (loose index scan).
 * @param {Executor} executor
 * @param {string} p
 * @param {string[] | null} lanes
 * @returns {Promise<ProbeRow[]>}
 */
export declare function probe(executor: Executor, p: string, lanes: string[] | null): Promise<ProbeRow[]>;
/**
 * The probe, with the paused lanes that it read.
 * @param {Executor} executor
 * @param {string} p
 * @param {string[] | null} lanes
 * @returns {Promise<{ rows: ProbeRow[], paused: string[] | null }>} `paused`: null when no statement ran.
 */
export declare function probePaused(executor: Executor, p: string, lanes: string[] | null): Promise<{
    rows: ProbeRow[];
    paused: string[] | null;
}>;
/**
 * The due jobs of lanes with global limits, oldest first: at most `limit` of each lane whose keys have room, and those
 * with a full key, which the claim blocks. A key is full when its held slots reach the max of the job, or a rate key
 * has no quota left for it after the older jobs of the search. Without `withRates`, the search leaves out the rate
 * keys, and returns its jobs that have some too, past the max of their lane: they tell their lanes (store.js).
 * @param {Executor} executor
 * @param {string} p
 * @param {Map<string, number>} limitsByLane
 * @param {{ withRates: boolean, paused?: readonly string[] | null }} options `paused`: the paused lanes of the last
 *     probe (`pausedFilter`): their lanes are left out, without a check in SQL. Null: no probe yet, each lane is
 *     checked.
 * @returns {Promise<import('./store.js').FoundCandidatesOf>}
 */
export declare function findCandidates(executor: Executor, p: string, limitsByLane: Map<string, number>, { withRates, paused }: {
    withRates: boolean;
    paused?: readonly string[] | null;
}): Promise<import('./store.js').FoundCandidatesOf>;
/**
 * Claims due jobs among the candidates, and blocks those with a full key. Call it in a queue transaction. The order of
 * the locks: the jobs, the rows of their rate keys, then their slots; the tat of a rate key moves only for the jobs
 * that got all their slots, so nothing is given back.
 * @param {Executor} executor
 * @param {string} p
 * @param {ClaimParams} params
 * @returns {Promise<import('./store.js').ClaimResult>}
 */
export declare function claim(executor: Executor, p: string, { candidateIds, fullIds, lockToken, lockedBy, leaseMs, pick, pausedLanes, }: ClaimParams): Promise<import('./store.js').ClaimResult>;
/**
 * Finds, claims and reads the due jobs of lanes without global limits. Call it in a queue transaction. One statement
 * locks the oldest due jobs of each lane that no other claim holds (SKIP LOCKED), with their payloads; the ones that
 * the choice by share takes (`choose`) are claimed. A second read gets the payloads that the statement did not see.
 * @param {Executor} executor
 * @param {string} p
 * @param {import('./store.js').ClaimDueParams} params
 * @returns {Promise<import('./store.js').ClaimDueResult>} The jobs in the order of run_at.
 */
export declare function claimDue(executor: Executor, p: string, { requests, free, lockToken, lockedBy, leaseMs, choose, }: import('./store.js').ClaimDueParams): Promise<import('./store.js').ClaimDueResult>;
/**
 * @param {Executor} executor
 * @param {string} p
 * @param {string[]} ids
 * @returns {Promise<Map<string, unknown>>} The payloads by job id, as JSON gives them back.
 */
export declare function readPayloads(executor: Executor, p: string, ids: string[]): Promise<Map<string, unknown>>;
/**
 * Deletes a batch of idle rows, on MySQL and MariaDB. The read takes no lock: one through another index than the
 * primary key waits for an update that holds the row, and that one for it. Then each row is locked and deleted by its
 * own lookup, past those that others hold: for a list of keys, both databases may read all rows of a small table, and
 * wait for those of keys in use.
 * @param {import('../types.js').Executor} executor In a transaction.
 * @param {{ table: string, columns: readonly string[], idle: string, limit: number }} params `columns`: the primary
 *     key, of ASCII texts. `idle`: a condition.
 * @returns {Promise<number>} The deleted rows.
 */
export declare function deleteIdleRows(executor: import('../types.js').Executor, { table, columns, idle, limit }: {
    table: string;
    columns: readonly string[];
    idle: string;
    limit: number;
}): Promise<number>;
