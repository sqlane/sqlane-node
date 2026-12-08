import type { DrizzleOwnOptions } from './adapter_types.js';
export type DrizzleDatabase = {
    transaction: (func: (tx: any) => Promise<any>, config?: any) => Promise<any>;
};
export type DrizzleConnection = DrizzleDatabase;
export type DrizzleAdapterOptions = import('../types.js').AdapterSettings & DrizzleOwnOptions;
/**
 * The adapter for Drizzle (mysql2, node-postgres or postgres.js). `enqueue` then takes a Drizzle database (a
 * transaction of its own) or a Drizzle transaction, also nested (the caller's: the job commits with it).
 * @param {DrizzleDatabase} db The queue's own Drizzle database, over a pool: claims, leases, results. A small pool of
 *     its own is best.
 * @param {DrizzleAdapterOptions} options `dialect`: `'mysql'` or `'mariadb'` with mysql2, `'postgres'` with
 *     node-postgres or postgres.js.
 * @returns {import('../types.js').Adapter<DrizzleConnection>}
 */
export declare function drizzleAdapter(db: DrizzleDatabase, options: DrizzleAdapterOptions): import('../types.js').Adapter<DrizzleConnection>;
