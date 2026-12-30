import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { createSqlane } from '@sqlane/core';
import { drizzleAdapter } from '@sqlane/core/adapter-drizzle';
import { databaseUrl } from './db.js';

// sqlane's own small pool, apart from your app's
export const queuePool = new Pool({ connectionString: databaseUrl, max: 3 });
// Without a listener, pg ends the process when a connection is lost
queuePool.on('error', console.error);
queuePool.on('connect', client => client.on('error', console.error));
const queueDb = drizzle({ client: queuePool });

export const sqlane = createSqlane({
    // notify: NOTIFY wakes the workers of every process at the commit
    adapter: drizzleAdapter(queueDb, { dialect: 'postgres', notify: true }),
});
