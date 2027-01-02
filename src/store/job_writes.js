// The SQL of the bulk methods of sqlane.jobs: retry, rerun, cancel and remove, by phase (read, lock, write). Each
// function runs on the executor it gets: the queue's pool, a transaction of sqlane's own, or the caller's connection.
// So every statement returns one-word lowercase columns, which no transform of a driver renames (postgres.js
// `transform`). Id and status lists are one array parameter on PostgreSQL (one prepared statement for every length),
// and chunks of 500 on MySQL and MariaDB (MariaDB turns an IN list of 1000 values into a semi-join; Prisma prepares on
// the server).
//
// A cancel or a remove of jobs that hold a reply address adds their replies in the same transaction, with the reply
// sequence of the *_replies.js modules: the addresses of the locked jobs that wait, the write, then the reply jobs.
// Every call runs in a transaction (sqlane's own, or the caller's): the locked rows stay locked until the write.
import { addReplies } from '../reply_payload.js';
import { createMonotonicUlid } from '../ulid.js';
import * as mariadbReplies from './mariadb_replies.js';
import * as mysqlReplies from './mysql_replies.js';
import * as postgresReplies from './postgres_replies.js';
import { arrayParam } from './postgres_worker.js';
import { isComputed, shownFilter, shownStatusOf, splitsWaiting, statusColumns, WAITING } from './shown_status.js';
import { storeEnds } from './schedule_ends.js';
import { deleteEndedUnfinished, insertUnfinished } from './schedule_unfinished.js';

/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {import('../types.js').JobStatus} JobStatus */
/** @typedef {import('../error_json.js').ErrorJson} ErrorJson */
/** @typedef {import('../reply_payload.js').ReplyWriteResult} ReplyWriteResult */

/**
 * Where the statements run.
 * @typedef {object} Db
 * @property {Executor} executor
 * @property {'mysql' | 'postgres'} family MariaDB runs the SQL of MySQL.
 * @property {'mysql' | 'mariadb' | 'postgres'} dialect For the lock of the reply addresses: MariaDB has no
 *     `FOR UPDATE OF`.
 * @property {string} p The table prefix.
 */

/** The ids of one MySQL statement */
const CHUNK_SIZE = 500;
/** The statuses in which a job of a schedule has a row of an unfinished job */
const UNFINISHED_STATUSES = new Set(['pending', 'blocked', 'running']);
/** The reply store of each dialect */
const REPLIES = { mariadb: mariadbReplies, mysql: mysqlReplies, postgres: postgresReplies };
const replyJobId = createMonotonicUlid();
const enqueueToken = createMonotonicUlid();

/**
 * A job read before its lock.
 * @typedef {object} ReadJob
 * @property {string} id
 * @property {JobStatus} status As it is shown.
 * @property {boolean} found Its payload exists.
 */

/**
 * A job under its lock, in an accepted status.
 * @typedef {object} LockedJob
 * @property {string} id
 * @property {JobStatus} status As it is stored.
 * @property {number} attempts
 * @property {string[]} keys The keys of its global limits, as stored.
 * @property {string} lane
 * @property {boolean} found Its payload exists.
 * @property {string | null} replyLane The lane of the reply address that it holds; null: none.
 * @property {string | null} fairGroup
 */

/**
 * The result of a write.
 * @typedef {object} Written
 * @property {number} count The jobs that it changed.
 * @property {string[] | null} ids Their exact ids on PostgreSQL; null on MySQL and MariaDB.
 */

/**
 * The result of a cancel or a remove.
 * @typedef {Written & { replies: Map<string, ReplyWriteResult> }} EndWritten `replies`: by job id, the jobs that it
 *     changed and that held an address while they waited.
 */

/**
 * @template T
 * @param {readonly T[]} items
 * @returns {T[][]} Chunks of `CHUNK_SIZE`, in order.
 */
function chunksOf(items) {
    /** @type {T[][]} */
    const chunks = [];

    for (let at = 0; at < items.length; at += CHUNK_SIZE) {
        chunks.push(items.slice(at, at + CHUNK_SIZE));
    }

    return chunks;
}

/**
 * @param {number} count
 * @returns {string} `?, ?, …`
 */
function marks(count) {
    return Array.from({ length: count }, () => '?').join(', ');
}

/**
 * @param {Record<string, unknown>} row
 * @returns {boolean} `found`: a boolean, 0/1, or a BigInt, by driver.
 */
function foundOf(row) {
    return Boolean(Number(row.found));
}

/**
 * MySQL and MariaDB: a statement by chunks of ids, one after the other, in their order.
 * @param {Executor} executor
 * @param {readonly string[]} ids
 * @param {(chunkMarks: string, chunk: string[]) => { sql: string, params: unknown[] }} statementOf
 * @returns {Promise<{ rows: Record<string, unknown>[], changed: number }>}
 */
async function byChunks(executor, ids, statementOf) {
    /** @type {Record<string, unknown>[]} */
    const rows = [];
    let changed = 0;

    for (const chunk of chunksOf(ids)) {
        const { sql, params } = statementOf(marks(chunk.length), chunk);

        if (/^\s*SELECT /.test(sql)) {
            // oxlint-disable-next-line no-await-in-loop -- one statement at a time, in id order
            rows.push(...await executor.query(sql, params));
        } else {
            // oxlint-disable-next-line no-await-in-loop -- one statement at a time, in id order
            changed += await executor.run(sql, params);
        }
    }

    return { rows, changed };
}

/**
 * The jobs of the ids, with their status and whether their payload exists. No lock.
 * @param {Db} db
 * @param {readonly string[]} ids
 * @returns {Promise<ReadJob[]>}
 */
export async function readByIds({ executor, family, p }, ids) {
    const select = `SELECT j.id AS id, ${statusColumns(family, p)},
        pl.id IS NOT NULL AS found FROM ${p}jobs j LEFT JOIN ${p}payloads pl ON pl.id = j.id`;
    const rows = family === 'postgres'
        ? await executor.query(`${select} WHERE j.id = ANY(${arrayParam(1, 'text')})`, [ids])
        : (await byChunks(executor, ids, (chunkMarks, chunk) => ({
                sql: `${select} WHERE j.id IN (${chunkMarks})`,
                params: chunk,
            }))).rows;

    return rows.map(row => ({
        id: String(row.id),
        status: shownStatusOf(row).status,
        found: foundOf(row),
    }));
}

/**
 * A filter of the bulk methods.
 * @typedef {object} Filter
 * @property {string | null} lane Null: every lane; then `replyLane` is set.
 * @property {string | null} replyLane The jobs whose reply address has this lane. Null: with an address or without.
 * @property {readonly JobStatus[]} statuses
 */

/**
 * @typedef {object} Params
 * @property {unknown[]} params The parameters of a statement, in the order of the text.
 * @property {(value: unknown) => string} param Adds one, and returns its placeholder (`$n` or `?`).
 * @property {(value: readonly unknown[], type: 'text') => string} arrayParamOf PostgreSQL: adds an array, and returns
 *     its placeholder with the cast to the array of `type`.
 */

/**
 * @param {'mysql' | 'postgres'} family
 * @returns {Params}
 */
function paramsOf(family) {
    /** @type {unknown[]} */
    const params = [];

    return {
        params,
        param: (value) => {
            params.push(value);

            return family === 'postgres' ? `$${params.length}` : '?';
        },
        arrayParamOf: (value, type) => {
            params.push(value);

            return arrayParam(params.length, type);
        },
    };
}

/**
 * The tables of a filter, and the alias of the one whose order a batch walks: `jobs j` and, with a reply lane,
 * `replies r` joined by primary key and `created_at` (an orphan address of an earlier job of that id matches no job).
 * Without a lane, the walk is on the index `(reply_lane, created_at, id)` of `replies`. MySQL and MariaDB keep the
 * order of the tables with `STRAIGHT_JOIN`.
 * @param {Db} db
 * @param {Filter} filter
 * @param {(value: unknown) => string} param
 * @param {boolean} ordered A walk in the order of `jobs.list`: MySQL and MariaDB name the index of the lane.
 * @returns {{ from: string, where: string, walk: 'j' | 'r' }} `where`: the condition on the lanes.
 */
function filterTables({ family, p }, { lane, replyLane }, param, ordered) {
    const mysql = family !== 'postgres';
    const on = 'ON r.id = j.id AND r.created_at = j.created_at';

    if (lane === null) {
        return {
            from: mysql
                ? `${p}replies r FORCE INDEX (${p}replies_lane) STRAIGHT_JOIN ${p}jobs j FORCE INDEX (PRIMARY) ${on}`
                : `${p}replies r JOIN ${p}jobs j ${on}`,
            where: `r.reply_lane = ${param(replyLane)}`,
            walk: 'r',
        };
    }

    const jobs = `${p}jobs j${mysql && ordered ? ` FORCE INDEX (${p}jobs_list)` : ''}`;

    if (replyLane === null) {
        return { from: jobs, where: `j.lane = ${param(lane)}`, walk: 'j' };
    }

    const replies = mysql
        ? `STRAIGHT_JOIN ${p}replies r FORCE INDEX (PRIMARY) ${on} AND r.reply_lane = ${param(replyLane)}`
        : `JOIN ${p}replies r ${on} AND r.reply_lane = ${param(replyLane)}`;

    return { from: `${jobs} ${replies}`, where: `j.lane = ${param(lane)}`, walk: 'j' };
}

/**
 * @param {Db} db
 * @param {Params} bind
 * @param {Filter} filter
 * @returns {Promise<string>} The condition on the shown status of `j`: on PostgreSQL one array parameter.
 */
function statusIn({ executor, family, p }, { param, arrayParamOf }, { lane, statuses }) {
    return shownFilter(executor, family, p, {
        lane: lane ?? null,
        statuses,
        isStored: some => (family === 'postgres'
            ? `j.status = ANY(${arrayParamOf(some, 'text')})`
            : `j.status IN (${some.map(status => param(status)).join(', ')})`),
    });
}

/**
 * The jobs of a filter, and whether their payload exists. No lock.
 * @param {Db} db
 * @param {Filter} filter
 * @returns {Promise<{ id: string, found: boolean }[]>}
 */
export async function readByFilter(db, filter) {
    const { executor, family, p } = db;
    const bind = paramsOf(family);
    const { params, param } = bind;
    const { from, where } = filterTables(db, filter, param, false);
    const statuses = await statusIn(db, bind, filter);
    const rows = await executor.query(`SELECT j.id AS id, pl.id IS NOT NULL AS found FROM ${from} LEFT JOIN ${
        p}payloads pl ON pl.id = j.id WHERE ${where} AND ${statuses}`, params);

    return rows.map(row => ({ id: String(row.id), found: foundOf(row) }));
}

/**
 * The next batch of the jobs of a filter, in the order of `jobs.list`: after `after`, newest first. No lock. It seeks
 * in the index of 0008_job_list, or without a lane in the index of `replies`, as `jobs.list`.
 * @param {Db} db
 * @param {Filter & { after: { ms: number, id: string } | null, limit: number }} params
 * @returns {Promise<{ id: string, ms: number }[]>}
 */
export async function readBatch(db, { after, limit, ...filter }) {
    const { executor, family } = db;
    const bind = paramsOf(family);
    const { params, param } = bind;
    const { from, where, walk } = filterTables(db, filter, param, true);
    const statuses = await statusIn(db, bind, filter);

    if (family === 'postgres') {
        const keyset = after
            ? ` AND (${walk}.created_at, ${walk}.id) < (${param(new Date(after.ms).toISOString())}::timestamptz, ${
                param(after.id)})`
            : '';
        const rows = await executor.query(`
            SELECT j.id AS id, (EXTRACT(EPOCH FROM ${walk}.created_at) * 1000)::bigint AS ms
              FROM ${from}
             WHERE ${where} AND ${statuses}${keyset}
             ORDER BY ${walk}.created_at DESC, ${walk}.id DESC
             LIMIT ${param(limit)}
        `, params);

        return rows.map(row => ({ id: String(row.id), ms: Number(row.ms) }));
    }

    const time = after && new Date(after.ms).toISOString().replace('T', ' ').replace('Z', '');
    const keyset = after
        ? ` AND (${walk}.created_at < ${param(time)} OR (${walk}.created_at = ${param(time)} AND ${walk}.id < ${
            param(after.id)}))`
        : '';
    const rows = await executor.query(`
        SELECT j.id AS id, TIMESTAMPDIFF(MICROSECOND, '1970-01-01', ${walk}.created_at) DIV 1000 AS ms
          FROM ${from}
         WHERE ${where} AND ${statuses}${keyset}
         ORDER BY ${walk}.created_at DESC, ${walk}.id DESC
         LIMIT ${param(limit)}
    `, params);

    return rows.map(row => ({ id: String(row.id), ms: Number(row.ms) }));
}

/**
 * Locks the jobs of the ids that are in the statuses, by primary key, in id order (the ids are sorted). In READ
 * COMMITTED, a row changed meanwhile is checked again; a row in another status is not locked. A job whose shown status
 * is computed: if it waits, as the read before chose it by that one.
 * @param {Db} db
 * @param {{ ids: readonly string[], statuses: readonly JobStatus[] }} target `ids` sorted.
 * @returns {Promise<LockedJob[]>}
 */
export async function lockJobs({ executor, family, p }, { ids, statuses }) {
    const orWaits = splitsWaiting(statuses) ? ` OR ${isComputed(family)}` : '';
    const limits = family === 'postgres' ? 'array_to_json(j.limit_keys)::text' : 'CAST(j.limit_keys AS CHAR)';
    const columns = `j.id AS id, j.status AS status, j.attempts AS attempts, ${limits} AS limits, j.lane AS lane, `
        + 'j.reply_lane AS replylane, j.fair_group AS fairgroup, '
        + `EXISTS (SELECT 1 FROM ${p}payloads pl WHERE pl.id = j.id) AS found`;
    const rows = family === 'postgres'
        ? await executor.query(`SELECT ${columns} FROM ${p}jobs j WHERE j.id = ANY(${arrayParam(1, 'text')
            }) AND (j.status = ANY(${arrayParam(2, 'text')})${orWaits}) ORDER BY j.id FOR UPDATE`, [ids, statuses])
        : (await byChunks(executor, ids, (chunkMarks, chunk) => ({
                sql: `SELECT ${columns} FROM ${p}jobs j FORCE INDEX (PRIMARY) WHERE j.id IN (${chunkMarks
                }) AND (j.status IN (${marks(statuses.length)})${orWaits}) ORDER BY j.id FOR UPDATE`,
                params: [...chunk, ...statuses],
            }))).rows;

    return rows.map(row => ({
        id: String(row.id),
        status: /** @type {JobStatus} */ (row.status),
        attempts: Number(row.attempts),
        keys: row.limits === null || row.limits === undefined ? [] : JSON.parse(String(row.limits)),
        lane: String(row.lane),
        found: foundOf(row),
        replyLane: row.replylane === null || row.replylane === undefined ? null : String(row.replylane),
        fairGroup: row.fairgroup === null || row.fairgroup === undefined ? null : String(row.fairgroup),
    }));
}

/**
 * The reply sequence around the write of a cancel or a remove: the addresses of the locked jobs that wait (pending or
 * blocked) and hold one, read and locked; the write; then one reply job each for the jobs that the write changed, in
 * the same transaction. Completed and failed jobs keep their address, but do not reply.
 * @param {Db} db In a transaction, with the jobs locked (`lockJobs`).
 * @param {readonly LockedJob[]} jobs
 * @param {{ error: ErrorJson, updateAddress: boolean }} reply The error of the replies. `updateAddress`: false when
 *     the write deletes the address rows.
 * @param {() => Promise<Written>} write It changes every locked job that is still in its statuses.
 * @returns {Promise<EndWritten>}
 */
async function withReplies({ executor, dialect, p }, jobs, { error, updateAddress }, write) {
    const store = REPLIES[dialect];
    /** @type {Map<string, string>} */
    // The statuses known from the lock: finished jobs need no read; the read keeps its status filter (a current read)
    const heldLanes = new Map(jobs.flatMap(job => (job.replyLane === null || !WAITING.includes(job.status)
        ? []
        : [[job.id, job.replyLane]])));
    const addresses = heldLanes.size
        ? await store.lockAddresses(executor, p, { ids: [...heldLanes.keys()], statuses: WAITING })
        : [];
    const written = await write();

    if (!addresses.length) {
        return { ...written, replies: new Map() };
    }

    const changed = new Set(written.ids ?? jobs.map(job => job.id));
    const ends = addresses.filter(address => changed.has(address.jobId)).map(address => ({
        address,
        heldLane: /** @type {string} */ (heldLanes.get(address.jobId)),
        outcome: /** @type {const} */ ({ outcome: 'error', error }),
    }));
    const replies = await addReplies(
        ends,
        added => store.insertReplyJobs(executor, p, added, { enqueueToken: enqueueToken(), updateAddress }),
        replyJobId,
    );

    return { ...written, replies };
}

/**
 * Failed or completed jobs back to pending: due now, or when the lingering slots of their earlier runs end. Guarded by
 * the status.
 * @param {Db} db
 * @param {{ ids: readonly string[], from: 'failed' | 'completed', budget: 'reset' | 'one_more' }} target `from`: the
 *     status that the jobs leave (a retry: failed; a rerun: completed).
 * @returns {Promise<Written>}
 */
export async function retryJobs({ executor, family, p }, { ids, from, budget }) {
    // A literal, not a parameter: a closed set, and the statement of a retry stays the same
    const status = from === 'completed' ? '\'completed\'' : '\'failed\'';
    const counts = budget === 'reset'
        ? 'j.attempts = 0, j.stalls = 0'
        : 'j.max_attempts = j.attempts + 1, j.max_stalls = GREATEST(j.max_stalls, j.stalls)';
    const linger = `(SELECT MAX(s.held_until) FROM ${p}concurrency_slots s WHERE s.job_id = j.id)`;

    if (family === 'postgres') {
        // PostgreSQL takes no alias on the columns of SET
        const rows = await executor.query(`
            UPDATE ${p}jobs j
               SET status = 'pending', ${counts.replaceAll(/j\.(\w+) =/g, '$1 =')},
                   run_at = GREATEST(date_trunc('milliseconds', clock_timestamp()), ${linger}),
                   blocked_on = NULL, finished_at = NULL, expires_at = NULL, updated_at = clock_timestamp()
             WHERE j.id = ANY(${arrayParam(1, 'text')}) AND j.status = ${status}
            RETURNING j.id AS id
        `, [ids]);
        const changed = rows.map(row => String(row.id));

        // Unfinished again: the rows of the jobs of schedules come back
        await insertUnfinished(executor, family, p, changed);

        return { count: changed.length, ids: changed };
    }

    const { changed } = await byChunks(executor, ids, (chunkMarks, chunk) => ({
        sql: `
            UPDATE ${p}jobs j FORCE INDEX (PRIMARY)
               SET j.status = 'pending', ${counts},
                   j.run_at = GREATEST(UTC_TIMESTAMP(3), COALESCE(${linger}, UTC_TIMESTAMP(3))),
                   j.blocked_on = NULL, j.finished_at = NULL, j.expires_at = NULL, j.updated_at = UTC_TIMESTAMP(3)
             WHERE j.id IN (${chunkMarks}) AND j.status = ${status}
        `,
        params: chunk,
    }));

    await insertUnfinished(executor, family, p, ids);

    return { count: changed, ids: null };
}

/**
 * Pending and blocked jobs to failed, with the error of a cancel, from now for their failed retention; a job that
 * holds a reply address replies with it. Guarded by the status.
 * @param {Db} db In a transaction.
 * @param {{ jobs: readonly LockedJob[], statuses: readonly JobStatus[], error: ErrorJson }} target `jobs`: locked, in
 *     id order. `statuses`: pending, blocked or both. `error`: the `last_error` of the jobs, and of their replies.
 * @returns {Promise<EndWritten>}
 */
export function cancelJobs(db, { jobs, statuses, error }) {
    const ids = jobs.map(job => job.id);
    const errorJson = JSON.stringify(error);
    const unfinished = unfinishedIdsOf(jobs);

    return withReplies(db, jobs, { error, updateAddress: true }, () => cancelLocked(db, {
        ids,
        statuses,
        errorJson,
        unfinished,
        ending: endingIdsOf(jobs, statuses),
    }));
}

/**
 * The jobs that the write ends while unfinished: locked in one of its statuses, pending, blocked or running. Their ends
 * are stored for their schedules (store/schedule_ends.js).
 * @param {readonly LockedJob[]} jobs
 * @param {readonly JobStatus[]} statuses
 * @returns {Set<string>}
 */
function endingIdsOf(jobs, statuses) {
    return new Set(jobs.filter(job => UNFINISHED_STATUSES.has(job.status) && statuses.includes(job.status))
        .map(job => job.id));
}

/**
 * The jobs that may have a row of an unfinished job: locked while pending, blocked or running. Only those get the
 * delete of their rows: on MySQL and MariaDB, a delete by the key of an absent row takes a gap lock, which would block
 * the inserts of the fires.
 * @param {readonly LockedJob[]} jobs
 * @returns {Set<string>}
 */
function unfinishedIdsOf(jobs) {
    return new Set(jobs.filter(job => UNFINISHED_STATUSES.has(job.status)).map(job => job.id));
}

/**
 * @param {Db} db
 * @param {{ ids: readonly string[], statuses: readonly JobStatus[], errorJson: string, unfinished: Set<string>,
 *     ending: Set<string> }} target `unfinished`: the ids locked while unfinished. `ending`: those of them that the
 *     write ends.
 * @returns {Promise<Written>}
 */
async function cancelLocked({ executor, family, p }, { ids, statuses, errorJson, unfinished, ending }) {
    if (family === 'postgres') {
        const rows = await executor.query(`
            UPDATE ${p}jobs
               SET status = 'failed', finished_at = clock_timestamp(),
                   expires_at = clock_timestamp() + failed_retention_ms * interval '1 millisecond', blocked_on = NULL,
                   last_error = $2::text::jsonb, updated_at = clock_timestamp()
             WHERE id = ANY(${arrayParam(1, 'text')}) AND status = ANY(${arrayParam(3, 'text')})
            RETURNING id AS id
        `, [ids, errorJson, statuses]);
        const changed = rows.map(row => String(row.id));

        await deleteEndedUnfinished(executor, family, p, changed.filter(id => unfinished.has(id)));
        await storeEnds({ executor, family, p }, changed.filter(id => ending.has(id)), { outcome: 'cancelled', errorJson });

        return { count: changed.length, ids: changed };
    }

    const { changed } = await byChunks(executor, ids, (chunkMarks, chunk) => ({
        sql: `
            UPDATE ${p}jobs FORCE INDEX (PRIMARY)
               SET status = 'failed', finished_at = UTC_TIMESTAMP(3),
                   expires_at = UTC_TIMESTAMP(3) + INTERVAL failed_retention_ms * 1000 MICROSECOND, blocked_on = NULL,
                   last_error = ?, updated_at = UTC_TIMESTAMP(3)
             WHERE id IN (${chunkMarks}) AND status IN (${marks(statuses.length)})
        `,
        params: [errorJson, ...chunk, ...statuses],
    }));

    await deleteEndedUnfinished(executor, family, p, [...unfinished]);
    // Locked in a status of the write: each changed
    await storeEnds({ executor, family, p }, [...ending], { outcome: 'cancelled', errorJson });

    return { count: changed, ids: null };
}

/**
 * Deletes the jobs in the statuses, with their payloads, reply addresses and progress; a pending or blocked job that
 * holds a reply address replies with the error of a remove. Guarded by the status. The slots are not touched: a linger
 * stays until its time.
 * @param {Db} db In a transaction.
 * @param {{ jobs: readonly LockedJob[], statuses: readonly JobStatus[], error: ErrorJson }} target `jobs`: locked, in
 *     id order. `error`: of the replies.
 * @returns {Promise<EndWritten>}
 */
export function removeJobs(db, { jobs, statuses, error }) {
    const ids = jobs.map(job => job.id);
    const unfinished = unfinishedIdsOf(jobs);

    // The address rows are deleted by the write: their replies do not count on them
    return withReplies(db, jobs, { error, updateAddress: false }, () => removeLocked(db, {
        ids,
        statuses,
        unfinished,
        ending: endingIdsOf(jobs, statuses),
    }));
}

/**
 * @param {Db} db
 * @param {{ ids: readonly string[], statuses: readonly JobStatus[], unfinished: Set<string>, ending: Set<string> }}
 *     target `unfinished`: the ids locked while unfinished. `ending`: those of them that the write ends.
 * @returns {Promise<Written>}
 */
async function removeLocked({ executor, family, p }, { ids, statuses, unfinished, ending }) {
    if (family === 'postgres') {
        // The job ids, not the payloads: a job may have no payload row (a payload that went missing)
        const rows = await executor.query(`
            WITH d AS (
                DELETE FROM ${p}jobs WHERE id = ANY(${arrayParam(1, 'text')}) AND status = ANY(${arrayParam(2, 'text')})
                RETURNING id
            ),
            pl AS (DELETE FROM ${p}payloads WHERE id IN (SELECT id FROM d)),
            r AS (DELETE FROM ${p}replies WHERE id IN (SELECT id FROM d)),
            g AS (DELETE FROM ${p}progress WHERE id IN (SELECT id FROM d))
            SELECT id AS id FROM d
        `, [ids, statuses]);
        const changed = rows.map(row => String(row.id));

        await deleteEndedUnfinished(executor, family, p, changed.filter(id => unfinished.has(id)));
        await storeEnds({ executor, family, p }, changed.filter(id => ending.has(id)), {
            outcome: 'removed',
            errorJson: null,
        });

        return { count: changed.length, ids: changed };
    }

    const { changed } = await byChunks(executor, ids, (chunkMarks, chunk) => ({
        sql: `
            DELETE j FROM ${p}jobs j FORCE INDEX (PRIMARY)
             WHERE j.id IN (${chunkMarks}) AND j.status IN (${marks(statuses.length)})
        `,
        params: [...chunk, ...statuses],
    }));

    // By the locked ids: in the transaction, the write deleted each of them
    for (const table of ['payloads', 'replies', 'progress']) {
        // oxlint-disable-next-line no-await-in-loop -- one statement at a time
        await byChunks(executor, ids, (chunkMarks, chunk) => ({
            sql: `DELETE t FROM ${p}${table} t FORCE INDEX (PRIMARY) WHERE t.id IN (${chunkMarks})`,
            params: chunk,
        }));
    }

    await deleteEndedUnfinished(executor, family, p, [...unfinished]);
    await storeEnds({ executor, family, p }, [...ending], { outcome: 'removed', errorJson: null });

    return { count: changed, ids: null };
}

/**
 * PostgreSQL with the `notify` option: the hint of the retried or rerun lanes, and of the lanes of the reply jobs
 * added, in the transaction (sent at its commit).
 * @param {Executor} executor
 * @param {string} channel
 * @param {readonly string[]} lanes
 * @returns {Promise<void>}
 */
export async function notifyLanes(executor, channel, lanes) {
    await executor.query(
        `SELECT 1 AS ok FROM (SELECT pg_notify($1, n) FROM unnest(${arrayParam(2, 'text')}) AS n) s`,
        [channel, lanes],
    );
}
