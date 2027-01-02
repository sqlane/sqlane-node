import { createMonotonicUlid } from './ulid.js';
import { InvalidParamsError, SchemaNotReadyError } from './errors.js';
import { buildNewJob } from './new_job.js';
import { insertJobsMariadb } from './store/mariadb_enqueue.js';
import { insertJobsMysql } from './store/mysql_enqueue.js';
import { insertJobsPostgres } from './store/postgres_enqueue.js';
import { NEEDS_LIMIT_TURNS, schemaErrorOf } from './schema_error.js';
import { isMissingColumnError, isMissingTableError } from './transient_error.js';
import { isPlainObject } from './validate.js';

const enqueueToken = createMonotonicUlid();

/**
 * @template C
 * @typedef {object} EnqueuerOptions
 * @property {import('./types.js').Adapter<C>} adapter
 * @property {string} tablePrefix Checked.
 * @property {import('./defaults.js').ResolvedDefaults} defaults
 * @property {number} maxPayloadBytes
 * @property {string | null} notifyChannel PostgreSQL NOTIFY: `pg_notify` in the enqueue transaction, delivered on
 *     commit. Null: no NOTIFY.
 */

/**
 * A job of the internal `enqueueMany`: its lane, its payload, and its settings apart.
 * @typedef {object} EnqueueItem
 * @property {import('./types.js').LaneDefinition} lane
 * @property {unknown} payload
 * @property {import('./types.js').EnqueueSettings} [options]
 * @property {string} [where] The prefix of its errors. Default: `enqueue("<lane>")`.
 */

/**
 * @template C
 * @typedef {object} Enqueuer
 * @property {(connection: C | undefined, lane: import('./types.js').LaneDefinition, payload: unknown,
 *     settings?: import('./types.js').EnqueueSettings) => Promise<import('./types.js').EnqueueResult>} enqueue
 *     Positional and internal: the public `enqueue` checks its params, then calls it. No connection: on the queue's
 *     pool.
 * @property {(connection: C | undefined, items: readonly EnqueueItem[])
 *     => Promise<import('./types.js').EnqueueResult[]>} enqueueMany As `enqueue`, for several jobs, of one lane or
 *     more: one statement on PostgreSQL, one transaction on MySQL and MariaDB.
 * @property {(connection: C | undefined, newJob: import('./new_job.js').NewJob)
 *     => Promise<import('./types.js').EnqueueResult>} insertOne A built job. No connection: on the queue's pool, in
 *     a transaction of its own.
 */

/**
 * @param {unknown} given
 * @returns {{ lane: string, definition: import('./types.js').LaneDefinition }}
 */
function resolveLane(given) {
    if (!isPlainObject(given) || typeof given.name !== 'string') {
        throw new InvalidParamsError(
            `enqueue(${JSON.stringify(given)}): the lane must be a lane definition, from defineLane()`,
        );
    }

    return { lane: given.name, definition: /** @type {import('./types.js').LaneDefinition} */ (given) };
}

/**
 * The enqueue side of an instance.
 * @template C
 * @param {EnqueuerOptions<C>} options
 * @returns {Enqueuer<C>}
 */
export function createEnqueuer({
    adapter,
    tablePrefix,
    defaults,
    maxPayloadBytes,
    notifyChannel,
}) {
    // MySQL, MariaDB: several statements, in a transaction. PostgreSQL: one statement (insertJobsPostgres).
    /** @type {Record<string, typeof insertJobsMysql | undefined>} */
    const insertJobsByDialect = { mysql: insertJobsMysql, mariadb: insertJobsMariadb };
    const insertJobs = insertJobsByDialect[adapter.dialect];

    /**
     * @param {C | undefined} connection Undefined: the queue's pool.
     * @param {import('./new_job.js').NewJob[]} jobs Distinct ids.
     * @param {string} where The caller, for the errors.
     * @returns {Promise<Set<string>>} The ids that it created. A missing table, column or index: a
     *     `SchemaNotReadyError` (`missing_migrations`). A job with a fair group on a schema without its column
     *     (`0011_fair_groups`) names that migration. With a reply address the missing column may be `reply_lane`
     *     (`0012_replies`): the error names no migration. A job of a lane with fair groups and global limits, without
     *     `0015_limit_turns`, names that one.
     */
    function insertJobsOf(connection, jobs, where) {
        // On the returned promise: no await frame of its own on the hot path
        return insertJobsOn(connection, jobs).catch((/** @type {unknown} */ error) => {
            const grouped = jobs.find(job => job.fairGroup !== null);

            if (grouped && !jobs.some(job => job.reply) && isMissingColumnError(error)) {
                throw new SchemaNotReadyError(`enqueue(${JSON.stringify(grouped.lane)}): a job with a fair group needs `
                    + 'the migration 0011_fair_groups: run schema.migrate()', {
                    reason: 'missing_migrations',
                    cause: error,
                });
            }

            const inTurns = jobs.find(job => job.takesTurns);

            if (inTurns && isMissingTableError(error)) {
                throw new SchemaNotReadyError(`enqueue(${JSON.stringify(inTurns.lane)}): ${NEEDS_LIMIT_TURNS}`, {
                    reason: 'missing_migrations',
                    cause: error,
                });
            }

            throw schemaErrorOf(where, error);
        });
    }

    /**
     * @param {C | undefined} connection Undefined: the queue's pool.
     * @param {import('./new_job.js').NewJob[]} jobs Distinct ids.
     * @returns {Promise<Set<string>>} The ids that it created.
     */
    function insertJobsOn(connection, jobs) {
        const token = enqueueToken();

        if (insertJobs) {
            const mysqlInsert = insertJobs;
            /**
             * @param {import('./types.js').Executor} executor
             * @returns {Promise<Set<string>>}
             */
            const write = executor => mysqlInsert(executor, tablePrefix, jobs, token);

            return connection === undefined
                ? adapter.queueTransaction(write)
                : adapter.inTransaction(connection, write);
        }

        // PostgreSQL: one statement, with its NOTIFY; atomic outside a transaction
        const options = { enqueueToken: token, notifyChannel };

        if (connection === undefined) {
            return insertJobsPostgres(adapter.queue, tablePrefix, jobs, options);
        }

        return (adapter.inStatement ?? adapter.inTransaction)(
            connection,
            executor => insertJobsPostgres(executor, tablePrefix, jobs, options),
        );
    }

    /**
     * @param {C | undefined} connection Undefined: the queue's pool.
     * @param {readonly EnqueueItem[]} items Each with its lane.
     * @param {string} where The caller, for the errors.
     * @returns {Promise<import('./types.js').EnqueueResult[]>}
     */
    async function insert(connection, items, where) {
        // Checks all the items before the INSERT: a bad item adds no job.
        const newJobs = items.map((item) => {
            const { lane, definition } = resolveLane(item.lane);

            return buildNewJob({
                lane,
                definition,
                defaults,
                payload: item.payload,
                options: item.options,
                maxPayloadBytes,
                where: item.where,
            });
        });
        // A dedupeKey repeated in the call: its first item is the job, the next ones are duplicates.
        const firstById = new Map();

        for (const newJob of newJobs) {
            if (!firstById.has(newJob.id)) {
                firstById.set(newJob.id, newJob);
            }
        }

        if (!firstById.size) {
            return [];
        }

        const created = await insertJobsOf(connection, [...firstById.values()], where);

        return newJobs.map(newJob => ({
            id: newJob.id,
            created: created.has(newJob.id) && firstById.get(newJob.id) === newJob,
        }));
    }

    return {
        enqueue: async (connection, lane, payload, options) => {
            const [result] = await insert(connection, [{ lane, payload, options }], 'enqueue()');

            return result;
        },
        enqueueMany: (connection, items) => {
            if (!Array.isArray(items)) {
                return Promise.reject(new InvalidParamsError('enqueueMany: "items" must be an array'));
            }

            return insert(connection, items, 'enqueueMany()');
        },
        insertOne: async (connection, newJob) => ({
            id: newJob.id,
            created: (await insertJobsOf(connection, [newJob], 'enqueue()')).has(newJob.id),
        }),
    };
}
