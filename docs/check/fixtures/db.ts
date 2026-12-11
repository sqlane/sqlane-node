// Your app's database, as the examples name it: Drizzle over a pg pool, on PostgreSQL.
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool, type PoolClient } from 'pg';

export const databaseUrl = 'postgres://app@localhost/app';

/** Your app's pool: your transactions and your handlers use it */
export const pool = new Pool({ connectionString: databaseUrl });
export const appPool = pool;
export const db = drizzle({ client: pool });

/** A transaction of `db.transaction(async (tx) => …)` */
export type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
export declare const tx: Transaction;

/** A client of your app's pool, after `BEGIN` */
export declare const client: PoolClient;
