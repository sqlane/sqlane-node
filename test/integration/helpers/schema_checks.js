import { inject } from 'vitest';
import { defineLane, SchemaNotReadyError, SqlaneError } from '../../../src/index.js';

const notReadyLane = defineLane({ name: 'schema_check' });

/**
 * The schema through an adapter, on an instance of a prefix of its own: `rollback()` to 6.0.0, `migrate()` again, both
 * reads, then `drop()`.
 * @param {import('../../../src/types.js').Sqlane<any>} sqlane Migrated, not started.
 * @param {string} p Its table prefix.
 * @returns {Promise<{ reverted: string[], applied: string[], status: object, problems: object, dropped: string[] }>}
 *     What each did; the tables without the prefix.
 */
export async function checkSchemaChanges(sqlane, p) {
    const { reverted } = await sqlane.schema.rollback({ targetVersion: '6.0.0' });
    const { applied } = await sqlane.schema.migrate();
    const status = await sqlane.schema.getMigrationStatus();
    const problems = await sqlane.schema.findSchemaProblems();
    const { dropped } = await sqlane.schema.drop();

    return { reverted, applied, status, problems, dropped: dropped.map(table => table.slice(p.length)) };
}

/** Not on MariaDB yet */
const LIMIT_TURNS = inject('databaseDialect') === 'mariadb' ? [] : ['0015_limit_turns'];
/** What `checkSchemaChanges` gives on a migrated prefix */
export const SCHEMA_CHANGES = {
    reverted: [
        ...LIMIT_TURNS,
        '0014_schedules_as_data', '0013_progress', '0012_replies', '0011_fair_groups', '0010_pause', '0009_lanes',
        '0008_job_list',
    ],
    applied: [
        '0008_job_list', '0009_lanes', '0010_pause', '0011_fair_groups', '0012_replies', '0013_progress',
        '0014_schedules_as_data', ...LIMIT_TURNS,
    ],
    status: { ok: true, missingRequired: [], missingOptional: [], unknownApplied: [] },
    problems: { ok: true, problems: [] },
    dropped: [
        'jobs', 'payloads', 'schedules', 'schedule_unfinished_jobs', 'schedule_coverage', 'schedule_labels',
        'schedule_job_ends',
        'concurrency_slots', 'rate_limits', 'paused_lanes', 'replies', 'progress',
        ...LIMIT_TURNS.flatMap(() => ['limit_turns', 'limit_lanes']), 'migrations',
    ],
};

/**
 * @param {Promise<unknown>} call
 * @returns {Promise<object>} What it rejected with: the class, the reason, and whether its cause is the error of the
 *     driver (defined, not an error of sqlane).
 */
async function rejectionOf(call) {
    try {
        await call;
    } catch (error) {
        const { cause } = /** @type {{ cause?: unknown }} */ (error);

        return {
            notReady: error instanceof SchemaNotReadyError,
            reason: /** @type {any} */ (error).reason,
            driverCause: cause !== undefined && !(cause instanceof SqlaneError),
        };
    }

    return { resolved: true };
}

/**
 * The calls of the API on a prefix without the tables of sqlane, through an adapter: `enqueue` on the connection and in
 * a transaction of the caller, and `jobs.get`, reject with a `SchemaNotReadyError` (`missing_migrations`) whose cause
 * is the error of the driver. Drops the tables first.
 * @param {import('../../../src/types.js').Sqlane<any>} sqlane Not started; its tables are dropped.
 * @param {unknown} connection A connection that `enqueue` of this adapter takes, outside a transaction.
 * @param {(func: (tx: unknown) => Promise<unknown>) => Promise<unknown>} transaction Runs func in a transaction of
 *     the caller.
 * @returns {Promise<Record<string, object>>} What each call rejected with.
 */
export async function checkSchemaNotReady(sqlane, connection, transaction) {
    await sqlane.schema.drop();

    return {
        enqueue: await rejectionOf(sqlane.enqueue({ connection, lane: notReadyLane, payload: {} })),
        // The transaction is aborted on PostgreSQL: the call ends it, it is not used again
        enqueueInTransaction: await rejectionOf(transaction(tx => sqlane.enqueue({
            connection: tx,
            lane: notReadyLane,
            payload: {},
        }))),
        jobsGet: await rejectionOf(sqlane.jobs.get({ jobId: '01J00000000000000000000000' })),
    };
}

/** What `checkSchemaNotReady` gives */
export const SCHEMA_NOT_READY = {
    enqueue: { notReady: true, reason: 'missing_migrations', driverCause: true },
    enqueueInTransaction: { notReady: true, reason: 'missing_migrations', driverCause: true },
    jobsGet: { notReady: true, reason: 'missing_migrations', driverCause: true },
};
