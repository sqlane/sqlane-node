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
    reportError: (operation: string, error: unknown) => void;
};
/**
 * @param {ScheduleWritesParams} params
 * @returns {Pick<import('./sqlane.js').SqlaneSchedules, 'create' | 'createMany' | 'upsert' | 'upsertMany' | 'update'
 *     | 'updateMany'>}
 */
export declare function createScheduleWrites({ store, adapter, defaults, maxPayloadBytes, notifyChannel, hintChannel, attached, reportError, }: ScheduleWritesParams): Pick<import('./sqlane.js').SqlaneSchedules, 'create' | 'createMany' | 'upsert' | 'upsertMany' | 'update' | 'updateMany'>;
