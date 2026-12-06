// The acceptance tests of the scenarios and tricky questions of the schedules stored as data
// (docs/proposals/recurring_schedules/final/implementation_plan.md › Ownership): one describe per item, named by it.
import { afterAll, afterEach, beforeAll, describe, expect, inject, test } from 'vitest';
import { createSqlane, nextScheduledTimes } from '../../src/index.js';
import { fireTimes, registerSchedules } from './helpers/schedule_time.js';
import { createTestAdapter } from './helpers/test_adapter.js';
import { connectTestDatabase } from '../support/test_database.js';
import { schedule } from '../support/runners.js';

/** @typedef {import('../../src/types.js').Sqlane<any>} Sqlane */

const isPostgres = inject('databaseDialect') === 'postgres';
const NOW_SQL = isPostgres ? 'clock_timestamp()' : 'UTC_TIMESTAMP(3)';

/** @type {import('../support/test_database.js').TestDatabaseConnection} */
let database;
/** @type {import('./helpers/test_adapter.js').TestAdapter} */
let testAdapter;
let prefixCount = 0;
/** @type {Sqlane[]} */
let instances = [];

beforeAll(async () => {
    database = await connectTestDatabase();
    testAdapter = createTestAdapter();
});

afterEach(async () => {
    await Promise.all(instances.map(sqlane => sqlane.close({ deadline: 0, mode: 'abandon' })));
    instances = [];
});

afterAll(async () => {
    await testAdapter?.close();
    await database?.close();
});

/** @returns {Promise<{ sqlane: Sqlane, p: string }>} A migrated instance on tables of its own. */
async function freshSqlane() {
    prefixCount++;

    const p = `${database.tablePrefix}${prefixCount}_`;
    const sqlane = createSqlane({ adapter: testAdapter.adapter, tablePrefix: p });

    instances.push(sqlane);
    await sqlane.schema.migrate();

    return { sqlane, p };
}

/**
 * @param {string} sql With `?` placeholders: `$n` on PostgreSQL.
 * @param {unknown[]} [params]
 * @returns {Promise<Record<string, unknown>[]>}
 */
function query(sql, params = []) {
    let index = 0;

    return database.query(isPostgres ? sql.replaceAll('?', () => `$${++index}`) : sql, params);
}

/**
 * @param {number} ms
 * @returns {string} A time parameter of the dialect.
 */
function sqlTime(ms) {
    const at = new Date(ms).toISOString();

    return isPostgres ? at : at.replace('T', ' ').replace('Z', '');
}

/**
 * Sets by SQL a registered schedule as created at the instant, and fired by a runner all along since then.
 * @param {string} p
 * @param {string} lane
 * @param {number} sinceMs
 */
async function firedSince(p, lane, sinceMs) {
    await query(`UPDATE ${p}schedules SET created_at = ? WHERE lane = ?`, [sqlTime(sinceMs), lane]);
    await query(`UPDATE ${p}schedule_coverage SET covered_since = ?, last_fired_at = ${NOW_SQL} WHERE lane = ?`, [
        sqlTime(sinceMs),
        lane,
    ]);
}

describe('Q15: a daily 02:30 Europe/Berlin on the night of the fall back (25 October 2026)', () => {
    test('one job, for the first 02:30 (00:30Z); none for the repeated one (01:30Z)', async () => {
        const { sqlane, p } = await freshSqlane();
        const nightly = schedule('nightly', { cron: '30 2 * * *', timeZone: 'Europe/Berlin' });
        const times = nextScheduledTimes({
            timing: nightly.timing,
            after: new Date('2026-10-24T12:00:00.000Z'),
            count: 2,
        });

        expect(times).toStrictEqual([new Date('2026-10-25T00:30:00.000Z'), new Date('2026-10-26T01:30:00.000Z')]);

        await registerSchedules(sqlane, [nightly]);
        await firedSince(p, 'nightly', Date.parse('2026-10-24T12:00:00.000Z'));

        const [result] = await fireTimes(sqlane, nightly, [times[0].getTime()]);

        expect(result.decided).toMatchObject([{ outcome: 'add', late: true }]);
        await expect(query(`SELECT id FROM ${p}jobs`))
            .resolves.toStrictEqual([{ id: 'nightly:schedule:k:2026-10-25T00:30:00.000Z' }]);
        await expect(sqlane.schedules.get({ schedule: nightly })).resolves.toMatchObject({
            timing: { cron: '30 2 * * *', timeZone: 'Europe/Berlin', every: null, everyFrom: null },
            lastScheduledAt: times[0],
            nextScheduledAt: times[1],
        });
    });
});
