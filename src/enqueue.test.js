import { expect, test } from 'vitest';
import { resolveDefaults } from './defaults.js';
import { defineConcurrencyLimit } from './define_concurrency_limit.js';
import { defineLane } from './define_lane.js';
import { createEnqueuer } from './enqueue.js';
import { InvalidConcurrencyLimitError, SchemaNotReadyError } from './errors.js';

const grouped = defineLane({ name: 'grouped', fairGroup: () => 'g' });
const groupedDone = defineLane({ name: 'grouped_done' });

/**
 * @param {unknown} failure What every statement throws.
 * @returns {import('./enqueue.js').Enqueuer<any>} On PostgreSQL.
 */
function failingEnqueuer(failure) {
    const fail = async () => {
        throw failure;
    };

    return createEnqueuer({
        adapter: /** @type {import('./types.js').Adapter<any>} */ (/** @type {unknown} */ ({
            dialect: 'postgres',
            queue: { query: fail, run: fail },
        })),
        tablePrefix: 'sqlane_',
        defaults: resolveDefaults(),
        maxPayloadBytes: 1024,
        notifyChannel: null,
    });
}

test('a missing column, jobs with a fair group and no replyTo: a SchemaNotReadyError that names 0011_fair_groups',
    async () => {
        const missing = Object.assign(new Error('column "fair_group" does not exist'), { code: '42703' });
        const enqueuer = failingEnqueuer(missing);
        const rejection = enqueuer.enqueueMany(undefined, [{ lane: grouped, payload: {} }, { lane: grouped,
            payload: {}, options: { replyTo: null } }]);

        await expect(rejection).rejects.toThrow(new SchemaNotReadyError('enqueue("grouped"): a job with a fair group '
            + 'needs the migration 0011_fair_groups: run schema.migrate()', { reason: 'missing_migrations' }));
        await expect(rejection).rejects.toHaveProperty('cause', missing);
    });

test('a missing column, jobs with a fair group and a replyTo (the column may be reply_lane): a SchemaNotReadyError '
    + 'that names no migration', async () => {
    const missing = Object.assign(new Error('column "reply_lane" does not exist'), { code: '42703' });
    const enqueuer = failingEnqueuer(missing);
    const rejection = enqueuer.enqueueMany(undefined, [
        { lane: grouped, payload: {} },
        { lane: grouped, payload: {}, options: { replyTo: { lane: groupedDone } } },
    ]);

    await expect(rejection).rejects.toThrow(new SchemaNotReadyError(
        'enqueueMany(): the schema is not migrated: run schema.migrate()',
        { reason: 'missing_migrations' },
    ));
    await expect(rejection).rejects.toHaveProperty('cause', missing);
});

test.each([
    ['a missing table', { code: '42P01' }],
    ['a missing column', { code: 'ER_BAD_FIELD_ERROR', errno: 1054 }],
])('%s, a job without a fair group: a SchemaNotReadyError, the error of the database as its cause', async (
    _,
    fields,
) => {
    const missing = Object.assign(new Error('missing'), fields);
    const enqueuer = failingEnqueuer(missing);
    const one = enqueuer.enqueue(undefined, groupedDone, {});
    const many = enqueuer.enqueueMany(undefined, [{ lane: groupedDone, payload: {} }]);
    const message = 'the schema is not migrated: run schema.migrate()';

    await expect(one).rejects.toThrow(new SchemaNotReadyError(`enqueue(): ${message}`, {
        reason: 'missing_migrations',
    }));
    await expect(one).rejects.toHaveProperty('cause', missing);
    await expect(many).rejects.toThrow(new SchemaNotReadyError(`enqueueMany(): ${message}`, {
        reason: 'missing_migrations',
    }));
});

test('another error of the database: as it is', async () => {
    const down = Object.assign(new Error('down'), { code: 'ECONNREFUSED' });
    const enqueuer = failingEnqueuer(down);

    await expect(enqueuer.enqueue(undefined, grouped, {})).rejects.toBe(down);
    await expect(enqueuer.enqueueMany(undefined, [{ lane: groupedDone, payload: {} }])).rejects.toBe(down);
});

test('an empty key value of a concurrency limit: an InvalidConcurrencyLimitError before any statement (the stored key '
    + '"<limit>:" would read back as the keyless limit)', async () => {
    const statements = new Error('a statement ran');
    const enqueuer = failingEnqueuer(statements);
    const order = defineConcurrencyLimit({ name: 'order', max: 1 });
    const keyed = defineLane({ name: 'keyed', globalConcurrencyLimits: () => [order.key('')] });

    await expect(enqueuer.enqueue(undefined, groupedDone, {}, { globalConcurrencyLimits: [order.key('')] })).rejects
        .toThrow(InvalidConcurrencyLimitError);
    await expect(enqueuer.enqueue(undefined, keyed, {})).rejects.toThrow(InvalidConcurrencyLimitError);
});
