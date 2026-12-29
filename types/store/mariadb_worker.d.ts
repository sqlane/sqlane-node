export { probeGroups } from './mysql_worker.js';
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
 * The SQL of the probe. `GROUP BY status, lane`: the whole index prefix, else MariaDB does not use a loose index
 * scan. Then the paused lanes, with a null delay: the probe drops them (a filter in the scan would end the loose
 * index scan).
 * @param {string} p
 * @param {number} [laneCount] The lanes of the probe, as parameters; none: all lanes.
 * @returns {string}
 */
export declare function probeSql(p: string, laneCount?: number): string;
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
 * The prefix of the statements that lock jobs for a claim (`claim`, `claimDue`) or an unblock (mariadb_final.js). With
 * `innodb_snapshot_isolation` (MariaDB 10.11.8, 11.0.6, 11.1.5, 11.2.4, 11.4.2 and later; ON by default since 11.6.2),
 * a locking read of a row that the statement's read view does not see fails with ER_CHECKREAD (1020). A subquery opens
 * that view (the paused lanes, the payloads), so a job that another transaction commits during the statement (its
 * enqueue, its unblock, its claim) fails the whole statement. OFF: the
 * newest version of the row is locked, checked and returned, as on 10.11 and MySQL; a payload that is not seen is read
 * again. A versioned comment: older versions skip it; the ones in between (11.0.0 to 11.4.1) know no such variable
 * (ER_UNKNOWN_SYSTEM_VARIABLE), and the store runs without it from then on.
 */
export declare const SNAPSHOT_ISOLATION_OFF = "/*M!101108 SET STATEMENT innodb_snapshot_isolation = OFF FOR */ ";
/**
 * Claims due jobs among the candidates, and blocks those with a full key. Call it in a queue transaction. The order of
 * the locks: the jobs, the rows of their rate keys, then their slots; the tat of a rate key moves only for the jobs
 * that got all their slots, so nothing is given back.
 * @param {Executor} executor
 * @param {string} p
 * @param {ClaimParams} params
 * @param {{ snapshotIsolationOff?: boolean }} [options] As in `claimDue`, for the statement that locks the jobs.
 * @returns {Promise<import('./store.js').ClaimResult>}
 */
export declare function claim(executor: Executor, p: string, { candidateIds, fullIds, lockToken, lockedBy, leaseMs, pick, pausedLanes, }: ClaimParams, { snapshotIsolationOff }?: {
    snapshotIsolationOff?: boolean;
}): Promise<import('./store.js').ClaimResult>;
/**
 * Finds, claims and reads the due jobs of lanes without global limits. Call it in a queue transaction. One statement
 * locks the oldest due jobs of each lane that no other claim holds (SKIP LOCKED), with their payloads; the ones that
 * the choice by share takes (`choose`) are claimed. A second read gets the payloads that the statement did not see.
 * @param {Executor} executor
 * @param {string} p
 * @param {import('./store.js').ClaimDueParams} params
 * @param {{ snapshotIsolationOff?: boolean }} [options] `snapshotIsolationOff` (default: true): the claim statement
 *     turns `innodb_snapshot_isolation` off (SNAPSHOT_ISOLATION_OFF). False on a server that does not know it.
 * @returns {Promise<import('./store.js').ClaimDueResult>} The jobs in the order of run_at.
 */
export declare function claimDue(executor: Executor, p: string, { requests, free, lockToken, lockedBy, leaseMs, choose, }: import('./store.js').ClaimDueParams, { snapshotIsolationOff }?: {
    snapshotIsolationOff?: boolean;
}): Promise<import('./store.js').ClaimDueResult>;
/**
 * @param {Executor} executor
 * @param {string} p
 * @param {string[]} ids
 * @returns {Promise<Map<string, unknown>>} The payloads by job id, as JSON gives them back.
 */
export declare function readPayloads(executor: Executor, p: string, ids: string[]): Promise<Map<string, unknown>>;
