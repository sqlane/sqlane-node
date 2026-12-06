export type Executor = import('./types.js').Executor;
export type TargetCall = import('./schedule_targets.js').TargetCall;
export type LockedSchedule = import('./store/schedule_bulk.js').LockedSchedule;
export type Outcome = {
    matched: number;
    affected: number;
    notFound: {
        lane: string;
        key: string;
    }[];
    /**
     * The lanes whose runners read their schedules again.
     */
    lanes: string[];
    cancelled: import('./jobs_bulk.js').Outcome | null;
    /**
     * The last row of the page read.
     */
    last: {
        id: string;
        lane: string;
        key: string;
    } | null;
    /**
     * The rows of the page read.
     */
    pageSize: number;
};
export type ScheduleBulkParams = {
    adapter: import('./types.js').Adapter<any>;
    tablePrefix: string;
    defaults: import('./defaults.js').ResolvedDefaults;
    maxPayloadBytes: number;
    notifyChannel: string | null;
    /**
     * The runners of a lane read its
     * schedules again.
     */
    wake: (connection: unknown, lane: string, owned: boolean) => void;
    /**
     * After a job is added in the caller's transaction:
     * the wake of its lane, at the commit.
     */
    onCreated: (connection: unknown, lane: string) => void;
    /**
     * The wake of a lane that got a job.
     */
    wakeFor: (lane: string, committed: boolean) => void;
    cancels: import('./jobs_bulk.js').WaitingCancel;
};
/**
 * @param {ScheduleBulkParams} params
 * @returns {Pick<import('./sqlane.js').SqlaneSchedules, 'pause' | 'resume' | 'remove' | 'moveToLane' | 'runNow'>}
 */
export declare function createScheduleBulk({ adapter, tablePrefix: p, defaults, maxPayloadBytes, notifyChannel, wake, onCreated, wakeFor, cancels, }: ScheduleBulkParams): Pick<import('./sqlane.js').SqlaneSchedules, 'pause' | 'resume' | 'remove' | 'moveToLane' | 'runNow'>;
