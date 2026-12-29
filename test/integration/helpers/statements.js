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

/**
 * @param {unknown} value A text, a number, or an array of them.
 * @returns {string} The PostgreSQL literal of a parameter.
 */
function literalOf(value) {
    const text = Array.isArray(value) ? `{${value.map(item => JSON.stringify(item)).join(',')}}` : String(value);

    return `'${text.replaceAll('\'', '\'\'')}'`;
}

/**
 * @param {any} node A node of EXPLAIN (ANALYZE, FORMAT JSON).
 * @returns {number} The rows that it and the nodes under it gave or dropped, over all their loops.
 */
function rowsOfPlan(node) {
    let rows = 0;

    for (const name of ['Actual Rows', 'Rows Removed by Filter', 'Rows Removed by Join Filter']) {
        rows += (node[name] ?? 0) * node['Actual Loops'];
    }

    for (const child of node.Plans ?? []) {
        rows += rowsOfPlan(child);
    }

    return rows;
}

/**
 * PostgreSQL: the work of the plan of a prepared statement, run in a transaction rolled back.
 * @param {import('../../support/test_database.js').TestDatabaseConnection} database
 * @param {Statement} statement
 * @param {'force_custom_plan' | 'force_generic_plan'} mode Planned with the values of the parameters, or without.
 * @returns {Promise<{ rows: number, blocks: number, cost: number }>} The rows of all its nodes; the blocks that it
 *     read; its planned cost.
 */
export async function planWorkOf(database, { sql, params }, mode) {
    await database.query('BEGIN');

    try {
        await database.query(`SET LOCAL plan_cache_mode = ${mode}`);
        await database.query(`PREPARE plan_work AS ${sql}`);

        const [row] = await database.query(`
            EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE plan_work(${params.map(literalOf).join(', ')})
        `);
        const [{ Plan: plan }] = /** @type {any} */ (row)['QUERY PLAN'];

        return {
            rows: rowsOfPlan(plan),
            blocks: plan['Shared Hit Blocks'] + plan['Shared Read Blocks'],
            cost: plan['Total Cost'],
        };
    } finally {
        await database.query('ROLLBACK');
        await database.query('DEALLOCATE ALL');
    }
}
