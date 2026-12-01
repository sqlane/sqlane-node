// The progress of the runs on PostgreSQL: one statement on the pool for the runs of one write. A row is written only
// for a job that still runs with the lock token of the run: a stale run changes nothing, a job that is gone gets no
// row.
import { arrayParam } from './postgres_worker.js';

/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {import('./store.js').ProgressItem} ProgressItem */

/**
 * Writes the latest progress of the runs, in the order of the ids: the row locks of two writes come in one order. The
 * time is the database's, of the write.
 * @param {Executor} executor The queue's pool.
 * @param {string} p
 * @param {readonly ProgressItem[]} items
 * @returns {Promise<void>}
 */
export async function writeProgress(executor, p, items) {
    if (!items.length) {
        return;
    }

    await executor.run(`
        INSERT INTO ${p}progress (id, lock_token, value, updated_at)
        SELECT j.id, j.lock_token, v.value::jsonb, clock_timestamp()
          FROM unnest(${arrayParam(1, 'text')}, ${arrayParam(2, 'text')}, ${arrayParam(3, 'text')})
               AS v(id, lock_token, value)
          JOIN ${p}jobs j ON j.id = v.id AND j.lock_token = v.lock_token AND j.status = 'running'
         ORDER BY j.id
        ON CONFLICT (id) DO UPDATE
           SET lock_token = EXCLUDED.lock_token, value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
    `, [items.map(item => item.id), items.map(item => item.lockToken), items.map(item => item.valueJson)]);
}
