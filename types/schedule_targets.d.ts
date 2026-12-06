export type TargetMethod = 'pause' | 'resume' | 'remove';
export type TargetCall = {
    /**
     * `schedules.pause`
     */
    where: string;
    /**
     * Distinct, sorted by id. Null: `matching`.
     */
    named: {
        id: string;
        lane: string;
        key: string;
    }[] | null;
    /**
     * `matching`.
     */
    scope: import('./store/schedule_bulk.js').Scope | null;
    mode: 'atomic' | 'batches';
    ifNotFound: 'throw' | 'report';
    connection: unknown;
    /**
     * pause, resume.
     */
    reason: string;
    /**
     * remove.
     */
    allowCodeDefined: boolean;
    /**
     * remove.
     */
    cancelWaitingJobs: boolean;
};
/**
 * @param {TargetMethod} method
 * @param {unknown} params
 * @param {number} extra The count of the arguments after the params.
 * @returns {TargetCall}
 * @throws {InvalidOptionsError}
 */
export declare function checkTargets(method: TargetMethod, params: unknown, extra: number): TargetCall;
/**
 * @param {unknown} params
 * @param {number} extra
 * @returns {{ connection: unknown, mode: 'atomic' | 'batches', from: string, to: string }}
 */
export declare function checkMove(params: unknown, extra: number): {
    connection: unknown;
    mode: 'atomic' | 'batches';
    from: string;
    to: string;
};
/**
 * @param {unknown} params
 * @param {number} extra
 * @returns {{ connection: unknown, definition: import('./types.js').LaneDefinition, lane: string, key: string,
 *     id: string }}
 */
export declare function checkRunNow(params: unknown, extra: number): {
    connection: unknown;
    definition: import('./types.js').LaneDefinition;
    lane: string;
    key: string;
    id: string;
};
