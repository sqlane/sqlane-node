import { sql } from 'drizzle-orm';
import { db, pool } from './db.js';
import { queuePool, sqlane } from './sqlane.js';

// The sqlane_* tables: safe to run from several processes at once
const { applied } = await sqlane.schema.migrate();
console.log(`sqlane migrations applied: ${applied.join(', ') || 'none'}`);

// Your app's table: in your app, your own migration tool creates it
await db.execute(sql`
    CREATE TABLE IF NOT EXISTS orders (
        id serial PRIMARY KEY,
        total integer NOT NULL
    )
`);
console.log('orders table ready');

await Promise.all([pool.end(), queuePool.end()]);
