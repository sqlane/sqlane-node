import type { PostgresJsOwnOptions } from './adapter_types.js';
export type PostgresJsSql = {
    /**
     * Resolves
     * to the rows, with `count`.
     */
    unsafe: (query: string, parameters?: any[], options?: {
        prepare?: boolean;
    }) => Promise<any>;
    begin?: (options: string, func: (sql: any) => Promise<any>) => Promise<any>;
    /**
     * A transaction: a savepoint in it.
     */
    savepoint?: (func: (sql: any) => Promise<any>) => Promise<any>;
    /**
     * The pool.
     */
    reserve?: () => Promise<PostgresJsSql & {
        release: () => void;
    }>;
    /**
     * A reserved connection.
     */
    release?: () => void;
    /**
     * The pool.
     */
    listen?: (channel: string, onNotify: (payload: string) => void) => Promise<{
        unlisten: () => Promise<void>;
    }>;
    /**
     * The pool.
     */
    options?: {
        transform?: any;
    };
};
export type PostgresJsConnection = PostgresJsSql;
export type PostgresJsAdapterOptions = import('../types.js').AdapterSettings<'postgres'> & PostgresJsOwnOptions;
/**
 * The adapter for postgres.js. `enqueue` then takes the `sql` of postgres.js (a transaction of its own) or the `sql` of
 * a transaction (the caller's: the job commits with it).
 * @param {PostgresJsSql} sql The queue's own `postgres(…)`: claims, leases, results. A small pool of its own is best,
 *     without a `transform` of results (sqlane reads its own columns).
 * @param {PostgresJsAdapterOptions} options `dialect`: `'postgres'`, PostgreSQL 15 or later.
 * @returns {import('../types.js').Adapter<PostgresJsConnection>}
 */
export declare function postgresJsAdapter(sql: PostgresJsSql, options: PostgresJsAdapterOptions): import('../types.js').Adapter<PostgresJsConnection>;
