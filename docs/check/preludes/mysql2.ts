// The names of an example on mysql2: the queue's own pool, and a connection of your app's pool.
import type { Pool, PoolConnection } from 'mysql2/promise';

declare const queuePool: Pool;
/** A connection of your app's pool, after beginTransaction() */
declare const connection: PoolConnection;
