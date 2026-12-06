export type Executor = import('../types.js').Executor;
export type Family = 'mysql' | 'postgres';
export type FamilySql = {
    epochMs: (column: string) => string;
    /**
     * A JSON column as text.
     */
    json: (column: string) => string;
    /**
     * The key column, quoted when it must be.
     */
    key: string;
    placeholder: (index: number) => string;
};
/**
 * One schedule, with its payload. Null: none.
 * @param {Executor} executor
 * @param {Family} family
 * @param {string} p
 * @param {{ lane: string, key: string }} schedule
 * @returns {Promise<import('../types.js').ScheduleRecord | null>}
 */
export declare function getSchedule(executor: Executor, family: Family, p: string, { lane, key }: {
    lane: string;
    key: string;
}): Promise<import('../types.js').ScheduleRecord | null>;
export type ListSchedulesParams = {
    /**
     * Null: every lane.
     */
    lanes: readonly string[] | null;
    /**
     * Null: both.
     */
    definedIn: 'code' | 'database' | null;
    limit: number;
    /**
     * The last schedule of the previous page.
     */
    after: {
        lane: string;
        key: string;
    } | null;
    includePayload: boolean;
};
export type SchedulesPage = {
    schedules: import('../types.js').ScheduleRecord[];
    /**
     * The last schedule of the page, when a next page may exist.
     */
    last: {
        lane: string;
        key: string;
    } | null;
};
/**
 * @typedef {object} ListSchedulesParams
 * @property {readonly string[] | null} lanes Null: every lane.
 * @property {'code' | 'database' | null} definedIn Null: both.
 * @property {number} limit
 * @property {{ lane: string, key: string } | null} after The last schedule of the previous page.
 * @property {boolean} includePayload
 */
/**
 * @typedef {object} SchedulesPage
 * @property {import('../types.js').ScheduleRecord[]} schedules
 * @property {{ lane: string, key: string } | null} last The last schedule of the page, when a next page may exist.
 */
/**
 * A page of schedules by lane, then key: the unique index `(lane, key)`. One row more than the limit tells whether a
 * next page exists. The keyset is an OR, which every database turns into ranges of the index.
 * @param {Executor} executor
 * @param {Family} family
 * @param {string} p
 * @param {ListSchedulesParams} params
 * @returns {Promise<SchedulesPage>}
 */
export declare function listSchedules(executor: Executor, family: Family, p: string, { lanes, definedIn, limit, after, includePayload }: ListSchedulesParams): Promise<SchedulesPage>;
