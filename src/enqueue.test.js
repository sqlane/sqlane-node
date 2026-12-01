import { expect, test } from 'vitest';
import { resolveDefaults } from './defaults.js';
import { defineLane } from './define_lane.js';
import { createEnqueuer } from './enqueue.js';
import { ConfigError } from './errors.js';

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

test('a missing column, jobs with a fair group and no replyTo: a ConfigError that names 0011_fair_groups', async () => {
    const missing = Object.assign(new Error('column "fair_group" does not exist'), { code: '42703' });
    const enqueuer = failingEnqueuer(missing);
    const rejection = enqueuer.enqueueMany(undefined, grouped, [{ payload: {} }, { payload: {}, options: {
        replyTo: null } }]);

    await expect(rejection).rejects.toThrow(ConfigError);
    await expect(rejection).rejects.toThrow(/0011_fair_groups/);
    await expect(rejection).rejects.toHaveProperty('cause', missing);
});

test('a missing column, jobs with a fair group and a replyTo: the database\'s error (the column may be reply_lane)',
    async () => {
        const missing = Object.assign(new Error('column "reply_lane" does not exist'), { code: '42703' });
        const enqueuer = failingEnqueuer(missing);

        await expect(enqueuer.enqueueMany(undefined, grouped, [
            { payload: {} },
            { payload: {}, options: { replyTo: { lane: groupedDone } } },
        ])).rejects.toBe(missing);
    });
