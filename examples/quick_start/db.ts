import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';

// The database of compose.yaml, unless DATABASE_URL names another
export const databaseUrl = process.env.DATABASE_URL
    ?? 'postgres://postgres@127.0.0.1:15432/app';

// Your app's pool: your transactions and your handlers use it
export const pool = new Pool({ connectionString: databaseUrl });
// Without a listener, pg ends the process when a connection is lost
pool.on('error', console.error);
pool.on('connect', client => client.on('error', console.error));
export const db = drizzle({ client: pool });
