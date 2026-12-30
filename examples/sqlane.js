// One sqlane per process, over Drizzle on PostgreSQL: it enqueues, and reads and changes the jobs. A worker process
// adds a runner over it (worker.js).
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { createSqlane } from '@sqlane/core';
import { drizzleAdapter } from '@sqlane/core/adapter-drizzle';

/** The app's pool: business transactions, handlers. */
const appPool = new Pool({ connectionString: 'postgres://app@localhost/app', max: 20 });
/** The queue's own small pool: claims, leases, results, and the LISTEN connection of notify. */
const queuePool = new Pool({ connectionString: 'postgres://app@localhost/app', max: 3 });

// Without a listener, pg ends the process when a connection is lost
for (const pool of [appPool, queuePool]) {
    pool.on('error', console.error);
    pool.on('connect', client => client.on('error', console.error));
}

export const db = drizzle({ client: appPool });
const queueDb = drizzle({ client: queuePool });

export const sqlane = createSqlane({
    // NOTIFY wakes the workers of every process at the commit
    adapter: drizzleAdapter(queueDb, { dialect: 'postgres', notify: true }),
    defaults: { timeout: '10m' },
    onEvent: (event) => {
        if (event.type === 'failed') {
            reportError(event.lane, event.error);
        }
    },
});

/**
 * @param {string} lane
 * @param {unknown} error
 */
function reportError(lane, error) {
    void lane;
    void error;
}
