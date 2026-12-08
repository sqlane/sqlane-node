import { setTimeout as sleep } from 'node:timers/promises';
import { expect } from 'vitest';
import { SchemaNotReadyError } from '../../../src/index.js';
import { migrationsOf } from '../../../src/migrations.js';
import { runnerOf, schedule } from '../../support/runners.js';

/**
 * The schedules through an adapter: start() without the table of the migrations asks for schema.migrate() (the error
 * of the driver, wrapped by the ORM), and so does start() on a database of 3.x; then a slot adds its job.
 * @param {import('../../../src/types.js').Sqlane<any>} sqlane Migrated, not started.
 * @param {string} p Its table prefix.
 * @param {import('../../support/test_database.js').TestDatabaseConnection} database
 * @returns {Promise<string | null>} The id of the first job of the schedule.
 */
export async function checkSchedules(sqlane, p, database) {
    const lanes = /** @type {import('../../../src/migrations.js').Migration} */ (
        migrationsOf(database.dialect, p).find(({ id }) => id === '0009_lanes'));
    // The renames of the jobs back: MySQL and MariaDB one guarded step, PostgreSQL two statements
    const jobsDown = (lanes.down ?? [])
        .map(step => (typeof step === 'string' ? step : step.sql))
        .filter(sql => sql.startsWith(`ALTER TABLE ${p}jobs `));

    runnerOf(sqlane).mount([schedule('tick', { every: '1s' })]);

    // No table of the migrations: the error of the driver, through the ORM
    await database.query(`ALTER TABLE ${p}migrations RENAME TO ${p}migrations_away`);
    await expect(runnerOf(sqlane).start()).rejects.toThrow(SchemaNotReadyError);
    await expect(runnerOf(sqlane).start()).rejects.toThrow(new SchemaNotReadyError(
        `start(): the table ${p}migrations is missing: run schema.migrate()`,
        { reason: 'missing_migrations' },
    ));
    await database.query(`ALTER TABLE ${p}migrations_away RENAME TO ${p}migrations`);

    // As a database of 3.x: no table of the schedules, the columns of the jobs before 0009_lanes
    await database.query(`DROP TABLE ${p}schedules`);
    await database.query(`DROP TABLE ${p}schedule_unfinished_jobs`);
    await database.query(`DROP TABLE ${p}schedule_coverage`);

    for (const sql of jobsDown) {
        // oxlint-disable-next-line no-await-in-loop -- in order
        await database.query(sql);
    }

    await database.query(`DELETE FROM ${p}migrations WHERE id IN ('0004_schedules', '0009_lanes', '0010_pause', `
        + '\'0014_schedules_as_data\')');

    await expect(runnerOf(sqlane).start())
        .rejects.toThrow('start(): the migration 0010_pause is not applied: run schema.migrate()');
    await expect(sqlane.schema.migrate())
        .resolves.toStrictEqual({ applied: ['0004_schedules', '0009_lanes', '0010_pause', '0014_schedules_as_data'] });
    await runnerOf(sqlane).start();

    const deadline = Date.now() + 5000;
    /** @type {Record<string, unknown>[]} */
    let rows = [];

    while (!rows.length && Date.now() < deadline) {
        // oxlint-disable-next-line no-await-in-loop -- polls
        await sleep(50);
        // oxlint-disable-next-line no-await-in-loop -- polls
        rows = await database.query(`SELECT id FROM ${p}jobs`);
    }

    return rows.length ? String(rows[0].id) : null;
}
