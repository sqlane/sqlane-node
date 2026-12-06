// The statements that sqlane runs, recorded, and the index entries and rows that one reads: the proof that a hot query
// stays on its index.

/** @typedef {{ sql: string, params: unknown[] }} Statement */

/**
 * An adapter that records the statements of the queue's executors.
 * @param {any} base The adapter.
 * @param {Statement[]} statements Added to.
 * @returns {any}
 */
export function recordingAdapter(base, statements) {
    /**
     * @param {any} executor
     * @returns {any}
     */
    const recording = executor => Object.assign(Object.create(executor), {
        query: (/** @type {string} */ sql, /** @type {unknown[]} */ params) => {
            statements.push({ sql, params });

            return executor.query(sql, params);
        },
    });

    /**
     * @param {any} func
     * @returns {(executor: any) => unknown}
     */
    const recorded = func => executor => func(recording(executor));

    return {
        ...base,
        queue: recording(base.queue),
        withConnection: (/** @type {any} */ func) => base.withConnection(recorded(func)),
        queueTransaction: (/** @type {any} */ func) => base.queueTransaction(recorded(func)),
    };
}

/**
 * The index entries and rows that a statement reads: PostgreSQL by EXPLAIN ANALYZE (in a transaction rolled back),
 * MySQL and MariaDB by the handler counters of the session.
 * @param {import('../../support/test_database.js').TestDatabaseConnection} database
 * @param {Statement} statement
 * @returns {Promise<number>}
 */
export async function rowsReadBy(database, { sql, params }) {
    if (database.family === 'postgres') {
        await database.query('BEGIN');

        try {
            const plan = (await database.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params))[0]['QUERY PLAN'];
            let read = 0;

            const counts = JSON.stringify(plan).matchAll(/"(?:Actual Rows|Rows Removed by Filter)":\s*(\d+)/g);

            for (const [, rows] of counts) {
                read += Number(rows);
            }

            return read;
        } finally {
            await database.query('ROLLBACK');
        }
    }

    const counters = async () => Object.fromEntries((await database.query('SHOW SESSION STATUS LIKE \'Handler_read%\''))
        .map(row => [row.Variable_name, Number(row.Value)]));
    const before = await counters();

    await database.query(sql, params);

    const after = await counters();
    let read = 0;

    for (const name of Object.keys(after)) {
        read += after[name] - before[name];
    }

    return read;
}
