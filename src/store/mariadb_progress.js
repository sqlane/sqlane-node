// The progress of the runs on MariaDB: the statement of MySQL (mysql_progress.js), with `VALUES(col)` for the new
// values (MariaDB has no reference to a derived table there) and the value as text (its JSON is a checked text).
import { progressChunksOf, progressRowsOf } from './mysql_progress.js';

/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {import('./store.js').ProgressItem} ProgressItem */

/**
 * Writes the latest progress of the runs, in the order of the ids: the row locks of two writes come in one order. The
 * time is the database's, of the write.
 * @param {Executor} executor In a queue transaction.
 * @param {string} p
 * @param {readonly ProgressItem[]} items Sorted by id.
 * @returns {Promise<void>}
 */
export async function writeProgress(executor, p, items) {
    for (const chunk of progressChunksOf(items)) {
        const { select, params } = progressRowsOf(p, chunk, param => param);

        // oxlint-disable-next-line no-await-in-loop -- one statement at a time in the transaction
        await executor.run(`
            INSERT INTO ${p}progress (id, lock_token, value, updated_at)
            SELECT id, token, v, at FROM (${select}) AS new
            ON DUPLICATE KEY UPDATE lock_token = VALUES(lock_token), value = VALUES(value), updated_at = VALUES(updated_at)
        `, params);
    }
}
