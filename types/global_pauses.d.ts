/**
 * @param {string} where
 * @param {unknown} error
 * @returns {unknown} A missing table or column (a migration not run, such as 0010_pause): a `ConfigError`. Another
 *     error: as it is.
 */
export declare function schemaErrorOf(where: string, error: unknown): unknown;
/**
 * @template T
 * @param {string} where
 * @param {() => Promise<T>} func
 * @returns {Promise<T>} A missing table or column: a `ConfigError` (schemaErrorOf).
 */
export declare function withSchemaError<T>(where: string, func: () => Promise<T>): Promise<T>;
/**
 * A schedule given to a pause, a resume, a remove or a read: a definition, or its lane and key.
 * @param {unknown} schedule
 * @param {string} where
 * @returns {{ id: string, lane: string, key: string }} `id`: the primary key of its row, `<lane>:<key>`.
 */
export declare function scheduleOf(schedule: unknown, where: string): {
    id: string;
    lane: string;
    key: string;
};
export type GlobalPausesParams = {
    store: import('./store/store.js').Store;
    adapter: import('./types.js').Adapter<any>;
    /**
     * The runner of this process.
     */
    attached: () => import('./sqlane_internals.js').AttachedRunner | null;
    hintChannel: import('./hint_channel.js').HintChannel;
    /**
     * Never rejects.
     */
    unblockKeys: (keys: string[]) => Promise<void>;
    reportError: (operation: string, error: unknown) => void;
    /**
     * The sqlane is closed: no unblock after it.
     */
    isClosed: () => boolean;
};
/**
 * @typedef {object} GlobalPausesParams
 * @property {import('./store/store.js').Store} store
 * @property {import('./types.js').Adapter<any>} adapter
 * @property {() => import('./sqlane_internals.js').AttachedRunner | null} attached The runner of this process.
 * @property {import('./hint_channel.js').HintChannel} hintChannel
 * @property {(keys: string[]) => Promise<void>} unblockKeys Never rejects.
 * @property {(operation: string, error: unknown) => void} reportError
 * @property {() => boolean} isClosed The sqlane is closed: no unblock after it.
 */
/**
 * @param {GlobalPausesParams} params
 * @returns {{
 *     lanes: Pick<import('./sqlane.js').SqlaneLanes, 'pauseGlobally' | 'resumeGlobally' | 'stats' | 'groupStats'>,
 *     schedules: Pick<import('./sqlane.js').SqlaneSchedules, 'pauseGlobally' | 'resumeGlobally' | 'remove'>,
 * }}
 */
export declare function createGlobalPauses({ store, adapter, attached, hintChannel, unblockKeys, reportError, isClosed }: GlobalPausesParams): {
    lanes: Pick<import('./sqlane.js').SqlaneLanes, 'pauseGlobally' | 'resumeGlobally' | 'stats' | 'groupStats'>;
    schedules: Pick<import('./sqlane.js').SqlaneSchedules, 'pauseGlobally' | 'resumeGlobally' | 'remove'>;
};
