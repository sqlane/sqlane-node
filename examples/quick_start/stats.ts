import { pool } from './db.js';
import { queuePool, sqlane } from './sqlane.js';

// Reads the database: works in any process, with or without a runner
const { lanes } = await sqlane.lanes.stats();
for (const row of lanes) {
    console.log(`${row.lane}: ${row.pending} pending, ${row.running} running, `
        + `${row.completed} completed, ${row.failed} failed`);
}

await Promise.all([pool.end(), queuePool.end()]);
