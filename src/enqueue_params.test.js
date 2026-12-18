import { describe, expect, test } from 'vitest';
import { createSqlane } from './create_sqlane.js';
import { defineLane } from './define_lane.js';
import { InvalidParamsError } from './errors.js';

const report = defineLane({ name: 'report' });
const ENQUEUE_FORM = 'enqueue(): takes one object: enqueue({ connection, lane, payload, ...settings })';
const MANY_FORM = 'enqueueMany(): takes one object: enqueueMany({ connection, lane, jobs }), or with a lane on each job: '
    + 'enqueueMany({ connection, jobs })';

/** A pool of a driver: an instance of a class, as the first argument of a positional call. */
class Pool {
    query() {}
}

/**
 * A sqlane over an adapter of PostgreSQL without a database: each insert adds every job of its statement, and the
 * statements and the connections they ran on are recorded.
 * @returns {{
 *     sqlane: import('./types.js').Sqlane<any>,
 *     statements: { connection: unknown, jobs: { id: string, payload: string, max_attempts: number }[] }[],
 * }}
 */
function recordingSqlane() {
    /** @type {{ connection: unknown, jobs: { id: string, payload: string, max_attempts: number }[] }[]} */
    const statements = [];
    /**
     * @param {unknown} connection
     * @returns {import('./types.js').Executor}
     */
    const executorOn = connection => ({
        query: async (/** @type {string} */ _sql, /** @type {readonly unknown[]} */ params) => {
            const jobs = JSON.parse(/** @type {string} */ (params[0]));

            statements.push({ connection, jobs });

            return jobs.map((/** @type {{ id: string }} */ job) => ({ id: job.id }));
        },
        run: async () => 0,
    });
    const adapter = /** @type {import('./types.js').Adapter<any>} */ (/** @type {unknown} */ ({
        dialect: 'postgres',
        queue: executorOn(undefined),
        inTransaction: (/** @type {unknown} */ connection, /** @type {(executor: unknown) => unknown} */ func) => (
            func(executorOn(connection))
        ),
    }));

    return { sqlane: createSqlane({ adapter }), statements };
}

// Positional calls, on an untyped receiver
describe('a positional call: an InvalidParamsError that names the one-object form, before any statement', () => {
    test.each([
        ['enqueue(c, lane, payload)', (/** @type {any} */ queue) => queue.enqueue(new Pool(), report, {}),
            ENQUEUE_FORM],
        ['enqueue(c, lane, payload, options)',
            (/** @type {any} */ queue) => queue.enqueue(new Pool(), report, {}, { delay: '1s' }), ENQUEUE_FORM],
        ['enqueue(undefined, lane, payload)', (/** @type {any} */ queue) => queue.enqueue(undefined, report, {}),
            ENQUEUE_FORM],
        ['enqueue with a plain object as a positional connection', (/** @type {any} */ queue) => queue.enqueue({}, report,
            {}), ENQUEUE_FORM],
        ['enqueue(pool): one argument, a pool', (/** @type {any} */ queue) => queue.enqueue(new Pool()), ENQUEUE_FORM],
        ['enqueue(): no argument', (/** @type {any} */ queue) => queue.enqueue(), ENQUEUE_FORM],
        ['enqueue(lane name)', (/** @type {any} */ queue) => queue.enqueue('report'), ENQUEUE_FORM],
        ['enqueue(lane): a lane definition alone', (/** @type {any} */ queue) => queue.enqueue(report), ENQUEUE_FORM],
        ['enqueue(params, extra): an argument after the params',
            (/** @type {any} */ queue) => queue.enqueue({ connection: new Pool(), lane: report, payload: {} }, {}),
            ENQUEUE_FORM],
        ['enqueueMany(c, lane, items)',
            (/** @type {any} */ queue) => queue.enqueueMany(new Pool(), report, [{ payload: {} }]), MANY_FORM],
        ['enqueueMany(c, lane, items) with the key options',
            (/** @type {any} */ queue) => queue.enqueueMany(new Pool(), report, [{ payload: {}, options: {} }]),
            MANY_FORM],
        ['enqueueMany(pool)', (/** @type {any} */ queue) => queue.enqueueMany(new Pool()), MANY_FORM],
        ['enqueueMany(lane)', (/** @type {any} */ queue) => queue.enqueueMany(report), MANY_FORM],
        ['enqueueMany(params, extra)',
            (/** @type {any} */ queue) => queue.enqueueMany({ connection: new Pool(), lane: report, jobs: [] }, []),
            MANY_FORM],
    ])('%s', async (_, call, message) => {
        const { sqlane, statements } = recordingSqlane();
        const rejection = call(sqlane);

        await expect(rejection).rejects.toThrow(InvalidParamsError);
        await expect(rejection).rejects.toThrow(message);
        expect(statements).toStrictEqual([]);
    });
});

describe('connection is required: undefined or null rejects, nothing written', () => {
    test.each([
        ['enqueue, connection undefined', { connection: undefined, lane: report, payload: {} }, 'enqueue'],
        ['enqueue, connection null', { connection: null, lane: report, payload: {} }, 'enqueue'],
        ['enqueue, no connection key', { lane: report, payload: {} }, 'enqueue'],
        ['enqueueMany, connection undefined', { connection: undefined, lane: report, jobs: [{ payload: {} }] },
            'enqueueMany'],
        ['enqueueMany, connection null', { connection: null, lane: report, jobs: [{ payload: {} }] }, 'enqueueMany'],
        ['enqueueMany, connection undefined and no job', { connection: undefined, lane: report, jobs: [] },
            'enqueueMany'],
        ['enqueueMany, connection null and no job', { connection: null, lane: report, jobs: [] }, 'enqueueMany'],
    ])('%s', async (_, params, method) => {
        const { sqlane, statements } = recordingSqlane();
        const rejection = /** @type {any} */ (sqlane)[method](params);

        await expect(rejection).rejects.toThrow(new InvalidParamsError(
            `${method}("report"): "connection" is required: a client in your transaction, or a pool`,
        ));
        expect(statements).toStrictEqual([]);
    });
});

describe('enqueue: the params', () => {
    test.each([
        ['no payload', { lane: report }, 'enqueue("report"): "payload" is required: pass {} for none'],
        ['a payload of undefined', { lane: report, payload: undefined },
            'enqueue("report"): "payload" is required: pass {} for none'],
        ['the reserved key jobs', { lane: report, payload: {}, jobs: [] }, 'enqueue("report"): unknown params: jobs'],
        ['the reserved key mode', { lane: report, payload: {}, mode: 'batches' },
            'enqueue("report"): unknown params: mode'],
        ['the reserved key ifExists', { lane: report, payload: {}, ifExists: 'keep' },
            'enqueue("report"): unknown params: ifExists'],
        ['the reserved key ifIgnored', { lane: report, payload: {}, ifIgnored: 'report' },
            'enqueue("report"): unknown params: ifIgnored'],
        ['the key options', { lane: report, payload: {}, options: { delay: '1s' } },
            'enqueue("report"): unknown params: options'],
        ['an unknown key', { lane: report, payload: {}, dedupKey: 'a' }, 'enqueue("report"): unknown params: dedupKey'],
        ['a lane that is not a definition', { lane: 'report', payload: {} },
            'enqueue(): "lane" must be a lane definition, from defineLane()'],
        ['no lane', { payload: {} }, 'enqueue(): "lane" must be a lane definition, from defineLane()'],
        ['a bad setting', { lane: report, payload: {}, delay: 'soon' }, '"delay" must be a duration'],
        ['a payload that is not JSON', { lane: report, payload: 1n }, 'the payload is not JSON'],
    ])('%s: an InvalidParamsError, no statement', async (_, params, message) => {
        const { sqlane, statements } = recordingSqlane();
        const rejection = sqlane.enqueue(/** @type {any} */ ({ connection: new Pool(), ...params }));

        await expect(rejection).rejects.toThrow(InvalidParamsError);
        await expect(rejection).rejects.toThrow(message);
        expect(statements).toStrictEqual([]);
    });

    test('the settings beside the params: the job gets them; the connection is the one given', async () => {
        const { sqlane, statements } = recordingSqlane();
        const pool = new Pool();

        await expect(sqlane.enqueue({ connection: pool, lane: report, payload: { n: 1 }, dedupeKey: 'k', maxAttempts: 7 }))
            .resolves.toStrictEqual({ id: 'report:k', created: true });
        expect(statements).toMatchObject([{ connection: pool, jobs: [{ id: 'report:k', payload: '{"n":1}', max_attempts: 7 }] }]);
    });

    test('a plain object as the connection, and keys set to undefined: absent', async () => {
        const { sqlane, statements } = recordingSqlane();
        const connection = { query: () => {} };

        await sqlane.enqueue({ connection, lane: report, payload: {}, dedupeKey: undefined, delay: undefined });
        expect(statements).toMatchObject([{ connection }]);
    });

    test('a JSON scalar payload: null, 0, false, \'\'', async () => {
        const { sqlane, statements } = recordingSqlane();

        for (const payload of [null, 0, false, '']) {
            // oxlint-disable-next-line no-await-in-loop -- one after the other
            await sqlane.enqueue({ connection: new Pool(), lane: report, payload });
        }

        expect(statements.map(statement => statement.jobs[0].payload)).toStrictEqual(['null', '0', 'false', '""']);
    });

    test('a job of enqueueMany spreads into an enqueue call', async () => {
        const { sqlane, statements } = recordingSqlane();
        /** @type {import('./types.js').EnqueueManyJob<typeof report>} */
        const job = { payload: { n: 2 }, dedupeKey: 'j', maxAttempts: 3 };

        await sqlane.enqueue({ connection: new Pool(), lane: report, ...job });
        await sqlane.enqueueMany({ connection: new Pool(), lane: report, jobs: [job] });
        expect(statements.map(statement => statement.jobs)).toStrictEqual([
            [expect.objectContaining({ id: 'report:j', payload: '{"n":2}', max_attempts: 3 })],
            [expect.objectContaining({ id: 'report:j', payload: '{"n":2}', max_attempts: 3 })],
        ]);
    });
});

describe('enqueueMany: the params and the jobs', () => {
    test.each([
        ['no jobs', {}, 'enqueueMany("report"): "jobs" must be an array'],
        ['jobs that are not an array', { jobs: { payload: {} } }, 'enqueueMany("report"): "jobs" must be an array'],
        ['a job that is not an object', { jobs: [{ payload: {} }, null] },
            'enqueueMany("report"): jobs[1] must be an object'],
        ['a job with the key options', { jobs: [{ payload: {}, options: { delay: '1s' } }] },
            'enqueueMany("report"): jobs[0]: "options" is not a key: put the settings beside "payload": '
            + '{ payload, ...settings }'],
        ['a job with a lane', { jobs: [{ payload: {} }, { lane: report, payload: {} }] },
            'enqueueMany("report"): jobs[1]: "lane" is at the top and on the job: put one lane at the top, or a lane on '
            + 'each job'],
        ['a job with mode', { jobs: [{ payload: {}, mode: 'batches' }] }, 'enqueueMany("report"): jobs[0]: unknown params: mode'],
        ['a job without payload', { jobs: [{ payload: {} }, { maxAttempts: 2 }] },
            'enqueueMany("report"): jobs[1]: "payload" is required: pass {} for none'],
        ['a job with a payload of undefined', { jobs: [{ payload: undefined }] },
            'enqueueMany("report"): jobs[0]: "payload" is required: pass {} for none'],
        ['the key items', { items: [{ payload: {} }] }, 'enqueueMany("report"): unknown params: items'],
        ['a reserved key', { jobs: [], mode: 'batches' }, 'enqueueMany("report"): unknown params: mode'],
        ['the settings at the top', { jobs: [{ payload: {} }], delay: '1s' }, 'enqueueMany("report"): unknown params: delay'],
        ['a bad setting of a job: its index', { jobs: [{ payload: {} }, { payload: {}, delay: 'soon' }] },
            'enqueueMany("report"): jobs[1]: "delay" must be a duration'],
        ['a payload of a job that is not JSON: its index', { jobs: [{ payload: {} }, { payload: 1n }] },
            'enqueueMany("report"): jobs[1]: the payload is not JSON'],
        // oxlint-disable-next-line no-sparse-arrays -- a hole of a sparse array
        ['a hole in jobs', { jobs: [, { payload: {} }] }, 'enqueueMany("report"): jobs[0] must be an object'],
    ])('%s: an InvalidParamsError, no statement', async (_, params, message) => {
        const { sqlane, statements } = recordingSqlane();
        const rejection = sqlane.enqueueMany(/** @type {any} */ ({ connection: new Pool(), lane: report, ...params }));

        await expect(rejection).rejects.toThrow(InvalidParamsError);
        await expect(rejection).rejects.toThrow(message);
        expect(statements).toStrictEqual([]);
    });

    test('jobs: [] → [], no statement', async () => {
        const { sqlane, statements } = recordingSqlane();

        await expect(sqlane.enqueueMany({ connection: new Pool(), lane: report, jobs: [] })).resolves.toStrictEqual([]);
        expect(statements).toStrictEqual([]);
    });

    test('jobs of different shapes, each with its settings beside its payload; the results in their order', async () => {
        const { sqlane, statements } = recordingSqlane();
        const pool = new Pool();
        const results = await sqlane.enqueueMany({
            connection: pool,
            lane: report,
            jobs: [{ payload: { a: 1 }, dedupeKey: 'a', maxAttempts: 2 }, { payload: { b: 'x' }, dedupeKey: 'b' }],
        });

        expect(results).toStrictEqual([{ id: 'report:a', created: true }, { id: 'report:b', created: true }]);
        expect(statements).toMatchObject([{
            connection: pool,
            jobs: [{ id: 'report:a', payload: '{"a":1}', max_attempts: 2 }, { id: 'report:b', payload: '{"b":"x"}' }],
        }]);
    });
});

describe('enqueueMany: a lane on each job', () => {
    const invoice = defineLane({ name: 'invoice', maxAttempts: 7 });

    test('jobs of several lanes: one statement, each job with its lane\'s settings; the results in their order',
        async () => {
            const { sqlane, statements } = recordingSqlane();
            const pool = new Pool();
            const results = await sqlane.enqueueMany({
                connection: pool,
                jobs: [
                    { lane: invoice, payload: { a: 1 }, dedupeKey: 'a' },
                    { lane: report, payload: { b: 2 }, dedupeKey: 'b', maxAttempts: 2 },
                    { lane: invoice, payload: { c: 3 }, dedupeKey: 'c' },
                ],
            });

            expect(results).toStrictEqual([
                { id: 'invoice:a', created: true },
                { id: 'report:b', created: true },
                { id: 'invoice:c', created: true },
            ]);
            expect(statements).toMatchObject([{
                connection: pool,
                jobs: [
                    { id: 'invoice:a', lane: 'invoice', payload: '{"a":1}', max_attempts: 7 },
                    { id: 'report:b', lane: 'report', payload: '{"b":2}', max_attempts: 2 },
                    { id: 'invoice:c', lane: 'invoice', payload: '{"c":3}', max_attempts: 7 },
                ],
            }]);
        });

    test.each([
        ['a job without a lane', { jobs: [{ lane: invoice, payload: {} }, { payload: {} }] },
            'enqueueMany(): jobs[1]: "lane" is required: on each job, or one at the top'],
        ['a lane of a job that is a name, not a definition', { jobs: [{ lane: 'invoice', payload: {} }] },
            'enqueueMany(): jobs[0]: "lane" must be a lane definition, from defineLane()'],
        ['a bad setting of a job: its lane and its index', { jobs: [{ lane: invoice, payload: {} },
            { lane: report, payload: {}, delay: 'soon' }] }, 'enqueueMany("report"): jobs[1]: "delay" must be a duration'],
        ['an unknown key of a job', { jobs: [{ lane: invoice, payload: {}, mode: 'batches' }] },
            'enqueueMany("invoice"): jobs[0]: unknown params: mode'],
    ])('%s: an InvalidParamsError, no statement', async (_, params, message) => {
        const { sqlane, statements } = recordingSqlane();
        const rejection = sqlane.enqueueMany(/** @type {any} */ ({ connection: new Pool(), ...params }));

        await expect(rejection).rejects.toThrow(InvalidParamsError);
        await expect(rejection).rejects.toThrow(message);
        expect(statements).toStrictEqual([]);
    });

    test('a lane of undefined at the top: the form with a lane on each job', async () => {
        const { sqlane } = recordingSqlane();

        await expect(sqlane.enqueueMany(/** @type {any} */ ({ connection: new Pool(), lane: undefined,
            jobs: [{ lane: invoice, payload: {}, dedupeKey: 'a' }] }))).resolves.toStrictEqual([
            { id: 'invoice:a', created: true },
        ]);
    });

    test('one dedupeKey on two lanes: two jobs; twice on one lane: the first adds the job', async () => {
        const { sqlane, statements } = recordingSqlane();
        const results = await sqlane.enqueueMany({
            connection: new Pool(),
            jobs: [
                { lane: invoice, payload: { n: 1 }, dedupeKey: 'k' },
                { lane: report, payload: { n: 2 }, dedupeKey: 'k' },
                { lane: invoice, payload: { n: 3 }, dedupeKey: 'k' },
            ],
        });

        expect(results).toStrictEqual([
            { id: 'invoice:k', created: true },
            { id: 'report:k', created: true },
            { id: 'invoice:k', created: false },
        ]);
        expect(statements).toMatchObject([{ jobs: [{ id: 'invoice:k', payload: '{"n":1}' }, { id: 'report:k' }] }]);
    });
});
