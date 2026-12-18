export type EnqueuerOptions<C> = {
    adapter: import('./types.js').Adapter<C>;
    /**
     * Checked.
     */
    tablePrefix: string;
    defaults: import('./defaults.js').ResolvedDefaults;
    maxPayloadBytes: number;
    /**
     * PostgreSQL NOTIFY: `pg_notify` in the enqueue transaction, delivered on
     * commit. Null: no NOTIFY.
     */
    notifyChannel: string | null;
};
export type EnqueueItem = {
    lane: import('./types.js').LaneDefinition;
    payload: unknown;
    options?: import('./types.js').EnqueueSettings;
    /**
     * The prefix of its errors. Default: `enqueue("<lane>")`.
     */
    where?: string;
};
export type Enqueuer<C> = {
    /**
     *     Positional and internal: the public `enqueue` checks its params, then calls it. No connection: on the queue's
     *     pool.
     */
    enqueue: (connection: C | undefined, lane: import('./types.js').LaneDefinition, payload: unknown, settings?: import('./types.js').EnqueueSettings) => Promise<import('./types.js').EnqueueResult>;
    /**
     * As `enqueue`, for several jobs, of one lane or
     * more: one statement on PostgreSQL, one transaction on MySQL and MariaDB.
     */
    enqueueMany: (connection: C | undefined, items: readonly EnqueueItem[]) => Promise<import('./types.js').EnqueueResult[]>;
    /**
     * A built job. No connection: on the queue's pool, in
     * a transaction of its own.
     */
    insertOne: (connection: C | undefined, newJob: import('./new_job.js').NewJob) => Promise<import('./types.js').EnqueueResult>;
};
/**
 * The enqueue side of an instance.
 * @template C
 * @param {EnqueuerOptions<C>} options
 * @returns {Enqueuer<C>}
 */
export declare function createEnqueuer<C>({ adapter, tablePrefix, defaults, maxPayloadBytes, notifyChannel, }: EnqueuerOptions<C>): Enqueuer<C>;
