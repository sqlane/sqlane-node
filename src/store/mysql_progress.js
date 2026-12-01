// The progress of the runs on MySQL: in a queue transaction (READ COMMITTED: the read of the jobs is a consistent read,
// it locks no job row), one INSERT … SELECT per chunk. A row is written only for a job that still runs with the lock
// token of the run: a stale run changes nothing, a job that is gone gets no row.

/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {import('./store.js').ProgressItem} ProgressItem */

/** Runs per statement: 5 placeholders a run stay far below the 65,535 of MySQL and MariaDB. */
const CHUNK_SIZE = 500;
/**
 * The bytes of the values of one chunk: a statement stays below `max_allowed_packet` (MariaDB 16 MiB, MySQL 64 MiB by
 * default). A value of more goes alone.
 */
const CHUNK_VALUE_BYTES = 4 * 1024 * 1024;

/**
 * @param {readonly ProgressItem[]} items
 * @returns {ProgressItem[][]} Of at most CHUNK_SIZE runs, and of at most CHUNK_VALUE_BYTES of values, but one.
 */
export function progressChunksOf(items) {
    /** @type {ProgressItem[][]} */
    const chunks = [];
    /** @type {ProgressItem[]} */
    let chunk = [];
    let bytes = 0;

    for (const item of items) {
        const size = Buffer.byteLength(item.valueJson);

        if (chunk.length && (chunk.length === CHUNK_SIZE || bytes + size > CHUNK_VALUE_BYTES)) {
            chunks.push(chunk);
            chunk = [];
            bytes = 0;
        }

        chunk.push(item);
        bytes += size;
    }

    if (chunk.length) {
        chunks.push(chunk);
    }

    return chunks;
}

/**
 * The SELECT of the rows of a chunk, and its parameters: the jobs that run with the token of their item, by primary
 * key, each with the value of its item (by id and token: two runs of one job may be in one write).
 * @param {string} p
 * @param {readonly ProgressItem[]} chunk
 * @param {(param: string) => string} value The value from its parameter.
 * @returns {{ select: string, params: unknown[] }} Its columns: `id`, `token`, `v`, `at`.
 */
export function progressRowsOf(p, chunk, value) {
    const marks = chunk.map(() => '?').join(', ');

    return {
        select: `
            SELECT j.id AS id, j.lock_token AS token,
                   CASE ${chunk.map(() => `WHEN j.id = ? AND j.lock_token = ? THEN ${value('?')}`).join(' ')} END AS v,
                   UTC_TIMESTAMP(3) AS at
              FROM ${p}jobs j FORCE INDEX (PRIMARY)
             WHERE j.id IN (${marks}) AND (j.id, j.lock_token) IN (${chunk.map(() => '(?, ?)').join(', ')})
               AND j.status = 'running'
             ORDER BY j.id`,
        params: [
            ...chunk.flatMap(item => [item.id, item.lockToken, item.valueJson]),
            ...chunk.map(item => item.id),
            ...chunk.flatMap(item => [item.id, item.lockToken]),
        ],
    };
}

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
        const { select, params } = progressRowsOf(p, chunk, param => `CAST(${param} AS JSON)`);

        // oxlint-disable-next-line no-await-in-loop -- one statement at a time in the transaction
        await executor.run(`
            INSERT INTO ${p}progress (id, lock_token, value, updated_at)
            SELECT * FROM (${select}) AS new
            ON DUPLICATE KEY UPDATE lock_token = new.token, value = new.v, updated_at = new.at
        `, params);
    }
}
