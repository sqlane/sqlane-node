export type Executor = import('../types.js').Executor;
export type FairGroupStatsParams = {
    lane: string;
    top: number;
    orderBy: 'oldestDue' | 'pending';
};
/** @typedef {import('../types.js').Executor} Executor */
/**
 * @typedef {object} FairGroupStatsParams
 * @property {string} lane
 * @property {number} top
 * @property {'oldestDue' | 'pending'} orderBy
 */
/**
 * @param {Executor} executor
 * @param {'mysql' | 'postgres'} family
 * @param {string} p
 * @param {FairGroupStatsParams} params
 * @returns {Promise<import('../types.js').LaneFairGroupStatsResult>}
 */
export declare function readFairGroupStats(executor: Executor, family: 'mysql' | 'postgres', p: string, { lane, top, orderBy }: FairGroupStatsParams): Promise<import('../types.js').LaneFairGroupStatsResult>;
