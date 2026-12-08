import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { createSqlane, defineLane, InvalidParamsError } from '../../src/index.js';
import { createTestAdapter } from './helpers/test_adapter.js';
import { connectTestDatabase } from '../support/test_database.js';

/** @type {Record<'mysql' | 'postgres', (p: string) => string>} */
const READ_ADDRESS_SQL = {
    mysql: p => `
        SELECT j.reply_lane AS job_reply_lane, r.id, r.reply_lane, CAST(r.correlation AS CHAR) AS correlation,
               r.request_job_id, r.request_lane,
               r.reply_count, r.max_attempts, r.max_stalls, r.completed_retention_ms, r.failed_retention_ms,
               r.forwarded_to_job_id, r.last_reply_job_id, r.created_at = j.created_at AS same_created_at
          FROM ${p}jobs j LEFT JOIN ${p}replies r ON r.id = j.id WHERE j.id = ?`,
    postgres: p => `
        SELECT j.reply_lane AS job_reply_lane, r.id, r.reply_lane, r.correlation::text AS correlation,
               r.request_job_id, r.request_lane,
               r.reply_count, r.max_attempts, r.max_stalls, r.completed_retention_ms, r.failed_retention_ms,
               r.forwarded_to_job_id, r.last_reply_job_id, r.created_at = j.created_at AS same_created_at
          FROM ${p}jobs j LEFT JOIN ${p}replies r ON r.id = j.id WHERE j.id = $1`,
};

/**
 * The statements of one enqueue. PostgreSQL: one, with an address too. MySQL, MariaDB: INSERT, SELECT, INSERT of the
 * payloads; with an address, one more INSERT.
 */
const STATEMENTS = { postgres: { plain: 1, withReply: 1 }, mysql: { plain: 3, withReply: 4 } };

/** @type {Record<'mysql' | 'postgres', string>} */
const PLACEHOLDER = { postgres: '$1', mysql: '?' };

const convertDone = defineLane({ name: 'convert_done', maxAttempts: 7, retention: { completed: '2m' } });
const convert = defineLane({ name: 'convert', maxAttempts: 2, maxStalls: 1, retention: { failed: '1d' } });
const otherDone = defineLane({ name: 'other_done' });
const oldDone = defineLane({ name: 'old_done' });

/** @type {import('../support/test_database.js').TestDatabaseConnection} */
let database;
/** @type {import('./helpers/test_adapter.js').TestAdapter} */
let testAdapter;
/** @type {import('../../src/types.js').Sqlane<any>} */
let sqlane;
/** @type {string[]} The statements that sqlane sent, since the last test began */
let sent = [];

/**
 * @param {import('../../src/types.js').Executor} executor
 * @returns {import('../../src/types.js').Executor}
 */
function recorded(executor) {
    return {
        query: (sql, params) => {
            sent.push(sql);

            return executor.query(sql, params);
        },
        run: (sql, params) => {
            sent.push(sql);

            return executor.run(sql, params);
        },
    };
}

beforeAll(async () => {
    database = await connectTestDatabase();
    testAdapter = createTestAdapter();

    const inner = testAdapter.adapter;

    sqlane = createSqlane({
        adapter: {
            ...inner,
            queue: recorded(inner.queue),
            queueTransaction: func => inner.queueTransaction(executor => func(recorded(executor))),
            inTransaction: (connection, func) => inner.inTransaction(connection, executor => func(recorded(executor))),
            ...(inner.inStatement && {
                inStatement: (connection, func) => /** @type {any} */ (inner.inStatement)(
                    connection,
                    (/** @type {any} */ executor) => func(recorded(executor)),
                ),
            }),
            poolTransaction: (connection, func) => inner.poolTransaction?.(
                connection,
                executor => func(recorded(executor)),
            ) ?? null,
        },
        tablePrefix: database.tablePrefix,
        defaults: { maxStalls: 4, retention: { failed: '3d' } },
    });
    await sqlane.schema.migrate();
});

beforeEach(() => {
    sent = [];
});

afterAll(async () => {
    await testAdapter?.close();
    await database?.close();
});

/**
 * @param {string} id
 * @returns {Promise<Record<string, unknown> | undefined>} The job's reply lane and its address row.
 */
async function readAddress(id) {
    const [row] = await database.query(READ_ADDRESS_SQL[database.family](database.tablePrefix), [id]);

    return row && {
        ...row,
        // As text: a driver may give a JSON string back parsed or not
        correlation: row.correlation === null ? null : JSON.parse(String(row.correlation)),
        completed_retention_ms: row.completed_retention_ms === null ? null : Number(row.completed_retention_ms),
        failed_retention_ms: row.failed_retention_ms === null ? null : Number(row.failed_retention_ms),
        same_created_at: row.same_created_at === null ? null : Boolean(Number(row.same_created_at)),
    };
}

/**
 * @param {string} id
 * @returns {Promise<number>} The address rows of the id.
 */
async function countAddresses(id) {
    const [{ count }] = await database.query(
        `SELECT COUNT(*) AS count FROM ${database.tablePrefix}replies WHERE id = ${PLACEHOLDER[database.family]}`,
        [id],
    );

    return Number(count);
}

/**
 * Runs func in a transaction of a pool connection.
 * @template T
 * @param {(connection: any) => Promise<T>} func Gets the raw connection.
 * @param {boolean} [commit] Default: true. False: rolls back.
 * @returns {Promise<T>}
 */
async function inTransaction(func, commit = true) {
    const connection = await testAdapter.connect();

    try {
        await connection.begin();

        const result = await func(connection.raw);

        await (commit ? connection.commit() : connection.rollback());

        return result;
    } finally {
        connection.release();
    }
}

test('the address row: the inputs, the reply job\'s settings, the job\'s created_at; the job holds its lane', async () => {
    const result = await inTransaction(connection => sqlane.enqueue({
        connection,
        lane: convert,
        payload: { key: 'k1' },
        dedupeKey: 'k1',
        replyTo: { lane: convertDone, correlation: { orderId: 'o1', tags: ['a'] } },
    }));

    expect(result).toStrictEqual({ id: 'convert:k1', created: true });
    await expect(readAddress('convert:k1')).resolves.toStrictEqual({
        job_reply_lane: 'convert_done',
        id: 'convert:k1',
        reply_lane: 'convert_done',
        correlation: { orderId: 'o1', tags: ['a'] },
        request_job_id: 'convert:k1',
        request_lane: 'convert',
        reply_count: 0,
        // The reply lane's definition, then the defaults: not the job's lane
        max_attempts: 7,
        max_stalls: 4,
        completed_retention_ms: 120_000,
        failed_retention_ms: 259_200_000,
        forwarded_to_job_id: null,
        last_reply_job_id: null,
        same_created_at: true,
    });
});

test('no correlation: JSON null; a job without a dedupe key: its ULID as the request', async () => {
    const { id } = await sqlane.enqueue({
        connection: testAdapter.pool,
        lane: convert,
        payload: {},
        replyTo: { lane: convertDone },
    });

    await expect(readAddress(id)).resolves.toMatchObject({
        id,
        correlation: null,
        request_job_id: id,
        same_created_at: true,
    });
});

test('without replyTo (absent or null): no address, and the statements without addresses', async () => {
    const { id } = await sqlane.enqueue({ connection: testAdapter.pool, lane: convert, payload: {} });
    const many = await sqlane.enqueueMany({
        connection: testAdapter.pool,
        lane: convert,
        jobs: [{ payload: {}, replyTo: null }],
    });

    await expect(readAddress(id)).resolves.toMatchObject({ job_reply_lane: null, id: null });
    await expect(readAddress(many[0].id)).resolves.toMatchObject({ job_reply_lane: null, id: null });
    expect(sent).toHaveLength(2 * STATEMENTS[database.family].plain);
    expect(sent.filter(sql => /repl/.test(sql))).toStrictEqual([]);
});

test('with replyTo: PostgreSQL the same one statement, MySQL and MariaDB one more INSERT', async () => {
    await sqlane.enqueue({ connection: testAdapter.pool, lane: convert, payload: {}, replyTo: { lane: convertDone } });

    expect(sent).toHaveLength(STATEMENTS[database.family].withReply);
});

test('a dedupe hit writes nothing: the existing job keeps its own address, or none', async () => {
    await sqlane.enqueue({
        connection: testAdapter.pool,
        lane: convert,
        payload: {},
        dedupeKey: 'k2',
        replyTo: { lane: convertDone, correlation: 'first' },
    });

    const again = await sqlane.enqueue({
        connection: testAdapter.pool,
        lane: convert,
        payload: {},
        dedupeKey: 'k2',
        replyTo: { lane: otherDone, correlation: 'second' },
    });

    expect(again).toStrictEqual({ id: 'convert:k2', created: false });
    await expect(readAddress('convert:k2')).resolves.toMatchObject({ job_reply_lane: 'convert_done',
        correlation: 'first' });

    await sqlane.enqueue({ connection: testAdapter.pool, lane: convert, payload: {}, dedupeKey: 'k3' });
    await expect(sqlane.enqueue({ connection: testAdapter.pool, lane: convert, payload: {}, dedupeKey: 'k3', replyTo: { lane: convertDone } }))
        .resolves.toStrictEqual({ id: 'convert:k3', created: false });
    await expect(readAddress('convert:k3')).resolves.toMatchObject({ job_reply_lane: null, id: null });
});

test('enqueueMany: a dedupe key repeated in the call writes one row, of its first item', async () => {
    const results = await inTransaction(connection => sqlane.enqueueMany({
        connection,
        lane: convert,
        jobs: [
            { payload: {}, dedupeKey: 'm1', replyTo: { lane: convertDone, correlation: 1 } },
            { payload: {}, dedupeKey: 'm1', replyTo: { lane: convertDone, correlation: 2 } },
            { payload: {}, dedupeKey: 'm2' },
            { payload: {}, dedupeKey: 'm3', replyTo: { lane: convertDone, correlation: 3 } },
        ],
    }));

    expect(results.map(result => result.created)).toStrictEqual([true, false, true, true]);
    await expect(countAddresses('convert:m1')).resolves.toBe(1);
    await expect(readAddress('convert:m1')).resolves.toMatchObject({ correlation: 1, same_created_at: true });
    await expect(readAddress('convert:m2')).resolves.toMatchObject({ job_reply_lane: null, id: null });
    await expect(readAddress('convert:m3')).resolves.toMatchObject({ correlation: 3, same_created_at: true });
});

test('enqueueMany of 1,200 jobs with addresses: in chunks, each with its own created_at', async () => {
    const items = Array.from({ length: 1200 }, (_, index) => ({
        payload: { index },
        dedupeKey: `bulk-${index}`,
        replyTo: { lane: convertDone, correlation: index },
    }));
    const results = await sqlane.enqueueMany({ connection: testAdapter.pool, lane: convert, jobs: items });

    expect(results.filter(result => result.created)).toHaveLength(1200);

    const p = database.tablePrefix;
    const [{ count }] = await database.query(`
        SELECT COUNT(*) AS count FROM ${p}replies r JOIN ${p}jobs j ON j.id = r.id AND j.created_at = r.created_at
         WHERE j.id LIKE 'convert:bulk-%' AND r.request_job_id = j.id AND j.reply_lane = 'convert_done'
    `);

    expect(Number(count)).toBe(1200);
    await expect(readAddress('convert:bulk-1199')).resolves.toMatchObject({ correlation: 1199 });
});

test('a rolled-back caller transaction: no job, no address', async () => {
    await inTransaction(connection => sqlane.enqueue({
        connection,
        lane: convert,
        payload: {},
        dedupeKey: 'k4',
        replyTo: { lane: convertDone },
    }), false);

    await expect(readAddress('convert:k4')).resolves.toBeUndefined();
    await expect(countAddresses('convert:k4')).resolves.toBe(0);
});

test('an address row left by a job deleted by hand belongs to the new job of its id', async () => {
    const p = database.tablePrefix;
    const placeholder = PLACEHOLDER[database.family];

    await sqlane.enqueue({
        connection: testAdapter.pool,
        lane: convert,
        payload: {},
        dedupeKey: 'k5',
        replyTo: { lane: oldDone, correlation: 'old' },
    });
    await database.query(`UPDATE ${p}replies SET reply_count = 3, last_reply_job_id = 'x', forwarded_to_job_id = 'y' `
        + `WHERE id = ${placeholder}`, ['convert:k5']);
    await database.query(`DELETE FROM ${p}jobs WHERE id = ${placeholder}`, ['convert:k5']);

    await expect(sqlane.enqueue({
        connection: testAdapter.pool,
        lane: convert,
        payload: {},
        dedupeKey: 'k5',
        replyTo: { lane: convertDone, correlation: 'new' },
    })).resolves.toStrictEqual({ id: 'convert:k5', created: true });
    await expect(readAddress('convert:k5')).resolves.toMatchObject({
        reply_lane: 'convert_done',
        correlation: 'new',
        reply_count: 0,
        forwarded_to_job_id: null,
        last_reply_job_id: null,
        same_created_at: true,
    });
});

test('a bad replyTo in enqueueMany adds no job of the call', async () => {
    await expect(sqlane.enqueueMany({
        connection: testAdapter.pool,
        lane: convert,
        jobs: [
            { payload: {}, dedupeKey: 'b1', replyTo: { lane: convertDone } },
            { payload: {}, dedupeKey: 'b2', replyTo: { lane: convert } },
        ],
    })).rejects.toThrow(new InvalidParamsError(
        'enqueueMany("convert"): jobs[1]: "replyTo.lane" must not be the job\'s own lane',
    ));
    await expect(readAddress('convert:b1')).resolves.toBeUndefined();
    expect(sent).toStrictEqual([]);
});
