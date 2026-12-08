export type ScheduleWriteResult = import('./types.js').ScheduleWriteResult;
export type InvalidScheduleField = import('./types.js').InvalidScheduleField;
export type RowOutcome = import('./store/schedule_writes.js').RowOutcome;
export type WriteSpec = {
    /**
     * `schedules.create`
     */
    where: string;
    mode: 'create' | 'upsert' | 'update';
    many: boolean;
    /**
     * The fields of the params.
     */
    names: readonly string[];
};
export type ScheduleWritesParams = {
    store: import('./store/store.js').Store;
    adapter: import('./types.js').Adapter<any>;
    defaults: import('./defaults.js').ResolvedDefaults;
    maxPayloadBytes: number;
    notifyChannel: string | null;
    hintChannel: import('./hint_channel.js').HintChannel;
    attached: () => import('./sqlane_internals.js').AttachedRunner | null;
    reportError: (operation: import('./types.js').ErrorOperation, error: unknown) => void;
};
/**
 * After a write that changed a lane's rows: the runners of the lane read it again. PostgreSQL NOTIFY came in the
 * transaction; else a hint, after the commit when the adapter knows it.
 * @param {Pick<ScheduleWritesParams, 'adapter' | 'notifyChannel' | 'hintChannel' | 'attached' | 'reportError'>} params
 * @returns {(connection: unknown, lane: string, owned: boolean) => void} `owned`: the write ran in a transaction of
 *     sqlane's own: committed.
 */
export declare function createScheduleWake({ adapter, notifyChannel, hintChannel, attached, reportError }: Pick<ScheduleWritesParams, 'adapter' | 'notifyChannel' | 'hintChannel' | 'attached' | 'reportError'>): (connection: unknown, lane: string, owned: boolean) => void;
/**
 * @param {ScheduleWritesParams} params
 * @returns {Pick<import('./sqlane.js').SqlaneSchedules, 'create' | 'createMany' | 'upsert' | 'upsertMany' | 'update'
 *     | 'updateMany'>}
 */
export declare function createScheduleWrites({ store, adapter, defaults, maxPayloadBytes, notifyChannel, hintChannel, attached, reportError, }: ScheduleWritesParams): Pick<import('./sqlane.js').SqlaneSchedules, 'create' | 'createMany' | 'upsert' | 'upsertMany' | 'update' | 'updateMany'>;
