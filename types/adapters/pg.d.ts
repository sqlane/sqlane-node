import type { PgOwnOptions } from './adapter_types.js';
export type PgConnection = import('pg').Pool | import('pg').PoolClient | import('pg').Client;
export type PgAdapterOptions = import('../types.js').AdapterSettings<'postgres'> & PgOwnOptions;
/**
 * The adapter for pg. `enqueue` then takes a `Client`, a `PoolClient` (in a transaction) or a `Pool`.
 * @param {import('pg').Pool} pool The queue's own pool: claims, leases, results.
 * @param {PgAdapterOptions} options `dialect`: `'postgres'`, PostgreSQL 15 or later.
 * @returns {import('../types.js').Adapter<PgConnection>}
 */
export declare function pgAdapter(pool: import('pg').Pool, options: PgAdapterOptions): import('../types.js').Adapter<PgConnection>;
