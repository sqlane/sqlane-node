import type { KnexOwnOptions } from './adapter_types.js';
export type Knex = import('knex').Knex;
export type KnexTransaction = import('knex').Knex.Transaction;
export type KnexConnection = Knex | KnexTransaction;
export type KnexAdapterOptions = import('../types.js').AdapterSettings & KnexOwnOptions;
/**
 * The adapter for knex (mysql2, mariadb or pg). `enqueue` then takes a knex instance (a transaction of its own) or a
 * knex transaction (the caller's: the job commits with it). After the commit of the outermost transaction, the
 * processes wake at once.
 * @param {Knex} knex The queue's own knex: claims, leases, results. A small pool of its own is best.
 * @param {KnexAdapterOptions} options `dialect`: `'mysql'` or `'mariadb'` with the mysql2 client, `'mariadb'` with the
 *     mariadb client, `'postgres'` with the pg client. pg: `{ prepare: true }`, named prepared statements.
 * @returns {import('../types.js').Adapter<KnexConnection>}
 */
export declare function knexAdapter(knex: Knex, options: KnexAdapterOptions): import('../types.js').Adapter<KnexConnection>;
