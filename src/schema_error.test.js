import { expect, test } from 'vitest';
import { createSqlane } from './create_sqlane.js';
import { resolveDefaults } from './defaults.js';
import { defineLane } from './define_lane.js';
import { SchemaNotReadyError } from './errors.js';
import { createForwardReply } from './forward_reply.js';
import { schemaErrorOf } from './schema_error.js';

const report = defineLane({ name: 'report' });
const grouped = defineLane({ name: 'grouped', fairGroup: () => 'g' });
const pool = { pool: true };
const jobId = '01J00000000000000000000000';
const migrate = 'the schema is not migrated: run schema.migrate()';

/** @type {[string, object][]} The errors of a missing table, column or index */
const MISSING = [
    ['a missing table (PostgreSQL)', { code: '42P01' }],
    ['a missing table (MySQL)', { code: 'ER_NO_SUCH_TABLE', errno: 1146 }],
    ['a missing column, wrapped by an ORM', { original: { code: '42703' } }],
    ['a missing index', { errno: 1176 }],
];
/** @type {[string, object][]} Errors that are not about the schema */
const OTHER = [
    ['a refused connection', { code: 'ECONNREFUSED' }],
    ['a syntax error', { code: '42601' }],
];

/**
 * An adapter on PostgreSQL whose every statement fails.
 * @param {unknown} failure What every statement throws.
 * @returns {import('./types.js').Adapter<any>}
 */
function failingAdapter(failure) {
    const fail = async () => {
        throw failure;
    };
    const executor = { query: fail, run: fail };
    const inExecutor = (/** @type {(executor: unknown) => Promise<unknown>} */ func) => func(executor);

    return /** @type {import('./types.js').Adapter<any>} */ (/** @type {unknown} */ ({
        dialect: 'postgres',
        queue: executor,
        wrap: () => executor,
        queueTransaction: inExecutor,
        withConnection: inExecutor,
        inTransaction: (/** @type {unknown} */ _, /** @type {(executor: unknown) => Promise<unknown>} */ func) => func(
            executor,
        ),
    }));
}

/**
 * A forwardReply() of a running job, over a store whose forwardJob fails.
 * @param {unknown} failure
 * @returns {(params: unknown) => Promise<unknown>}
 */
function failingForward(failure) {
    const at = new Date('2026-01-02T03:04:05.678Z');
    const job = /** @type {any} */ ({
        claimed: { id: 'a', lane: 'first', enqueuedAt: at, fairGroup: null, replyLane: 'done' },
        controller: new AbortController(),
        settled: false,
        replyLane: 'done',
        forward: null,
    });

    return /** @type {any} */ (createForwardReply(job, {
        store: /** @type {any} */ ({
            forwardJob: async () => {
                throw failure;
            },
        }),
        defaults: resolveDefaults(),
        maxPayloadBytes: 1000,
        maxFinalizingMs: 0,
        onCommitted: () => {},
        onRefused: () => {},
    }));
}

/** @type {[string, (sqlane: any, failure: unknown) => Promise<unknown>][]} The calls that wrap a missing table */
const CALLS = [
    ['jobs.get', sqlane => sqlane.jobs.get({ jobId })],
    ['jobs.list', sqlane => sqlane.jobs.list({ filter: { lane: report } })],
    ['jobs.keyStats', sqlane => sqlane.jobs.keyStats()],
    ...['retry', 'rerun', 'cancel', 'remove'].flatMap(operation => [
        /** @type {[string, (sqlane: any) => Promise<unknown>]} */ ([
            `jobs.${operation}`,
            sqlane => sqlane.jobs[operation]({ connection: pool, jobIds: [jobId] }),
        ]),
        /** @type {[string, (sqlane: any) => Promise<unknown>]} */ ([
            `jobs.${operation}`,
            sqlane => sqlane.jobs[operation]({ mode: 'batches', matching: { lane: report } }),
        ]),
    ]),
    ['enqueue()', sqlane => sqlane.enqueue({ connection: pool, lane: report, payload: {} })],
    ['enqueueMany()', sqlane => sqlane.enqueueMany({ connection: pool, lane: report, jobs: [{ payload: {} }, { payload: {} }] })],
    ['lanes.fairGroupStats()', sqlane => sqlane.lanes.fairGroupStats({ lane: grouped })],
    ['forwardReply()', (_, failure) => failingForward(failure)({ lane: report, payload: {} })],
];

/**
 * @param {string} where
 * @param {object} fields
 * @returns {string} The message of the SchemaNotReadyError: fairGroupStats names 0011_fair_groups for a missing column.
 */
const messageOf = (where, fields) => (where === 'lanes.fairGroupStats()' && 'original' in fields
    ? `${where}: the fair groups need the migration 0011_fair_groups: run schema.migrate()`
    : `${where}: ${migrate}`);

test.each(CALLS.flatMap(([where, call]) => MISSING.map(([label, fields]) => ({ where, call, label, fields }))))(
    '$where, $label: a SchemaNotReadyError, the error as its cause',
    async ({ where, call, fields }) => {
        const failure = Object.assign(new Error('the database failed'), fields);
        const sqlane = createSqlane({ adapter: failingAdapter(failure) });
        const rejection = call(sqlane, failure);

        await expect(rejection).rejects.toThrow(new SchemaNotReadyError(messageOf(where, fields), {
            reason: 'missing_migrations',
        }));
        await expect(rejection).rejects.toHaveProperty('cause', failure);
        await sqlane.close({ deadline: 0 });
    },
);

test.each(CALLS.flatMap(([where, call]) => OTHER.map(([label, fields]) => ({ where, call, label, fields }))))(
    '$where, $label: the error as it is',
    async ({ call, fields }) => {
        const failure = Object.assign(new Error('the database failed'), fields);
        const sqlane = createSqlane({ adapter: failingAdapter(failure) });

        await expect(call(sqlane, failure)).rejects.toBe(failure);
        await sqlane.close({ deadline: 0 });
    },
);

test('lanes.fairGroupStats() on a missing column: the 0011_fair_groups message', async () => {
    const failure = Object.assign(new Error('column "fair_group" does not exist'), { code: '42703' });
    const sqlane = createSqlane({ adapter: failingAdapter(failure) });

    await expect(sqlane.lanes.fairGroupStats({ lane: grouped })).rejects.toThrow(new SchemaNotReadyError(
        'lanes.fairGroupStats(): the fair groups need the migration 0011_fair_groups: run schema.migrate()',
        { reason: 'missing_migrations' },
    ));
    await sqlane.close({ deadline: 0 });
});

test('schemaErrorOf: another value as it is', () => {
    const error = new Error('x');

    expect(schemaErrorOf('w', error)).toBe(error);
    expect(schemaErrorOf('w', undefined)).toBeUndefined();
    expect(schemaErrorOf('w', 'text')).toBe('text');
});
