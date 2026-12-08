import { setTimeout as sleep } from 'node:timers/promises';
import { expect } from 'vitest';
import { defineLane, FatalJobError } from '../../../src/index.js';
import { handle, runnerOf } from '../../support/runners.js';

const request = defineLane({ name: 'reply_check' });
const replyLane = defineLane({ name: 'reply_check_done' });

/**
 * An enqueue with `replyTo` through an adapter, on the connection and in a transaction of the caller: the address row
 * holds the inputs and the job's `created_at` (on MySQL and MariaDB, a µs count that the adapter reads and binds).
 * @param {import('../../../src/types.js').Sqlane<any>} sqlane Migrated.
 * @param {unknown} connection A connection that `enqueue` of this adapter takes, outside a transaction.
 * @param {(func: (tx: unknown) => Promise<unknown>) => Promise<unknown>} transaction Runs func in a transaction of
 *     the caller.
 * @param {object} tables
 * @param {string} tables.p The table prefix of the instance.
 * @param {import('../../support/test_database.js').TestDatabaseConnection} tables.database
 * @returns {Promise<number>} The address rows checked.
 */
export async function checkReplyEnqueue(sqlane, connection, transaction, { p, database }) {
    const postgres = database.family === 'postgres';
    const plain = await sqlane.enqueue({
        connection,
        lane: request,
        payload: {},
        replyTo: { lane: replyLane, correlation: { n: 1, tags: ['a'] } },
    });
    /** @type {import('../../../src/types.js').EnqueueResult | undefined} */
    let inTransaction;

    await transaction(async (tx) => {
        inTransaction = await sqlane.enqueue({ connection: tx, lane: request, payload: {}, dedupeKey: 'k', replyTo: { lane: replyLane } });
    });

    const ids = [plain.id, /** @type {import('../../../src/types.js').EnqueueResult} */ (inTransaction).id];
    const rows = await database.query(`
        SELECT r.id, r.reply_lane, ${postgres ? 'r.correlation::text' : 'CAST(r.correlation AS CHAR)'} AS correlation,
               r.request_job_id, r.created_at = j.created_at AS same_created_at
          FROM ${p}jobs j JOIN ${p}replies r ON r.id = j.id
         WHERE j.id IN (${postgres ? '$1, $2' : '?, ?'})
    `, ids);
    const byId = new Map(rows.map(row => [String(row.id), row]));

    for (const [id, correlation] of /** @type {const} */ ([[ids[0], { n: 1, tags: ['a'] }], [ids[1], null]])) {
        const row = byId.get(id);

        expect({
            replyLane: row?.reply_lane,
            correlation: row && JSON.parse(String(row.correlation)),
            requestJobId: row?.request_job_id,
            sameCreatedAt: Boolean(Number(row?.same_created_at)),
        }).toStrictEqual({ replyLane: 'reply_check_done', correlation, requestJobId: id, sameCreatedAt: true });
    }

    return rows.length;
}

const ended = defineLane({ name: 'reply_check_end' });
const refusedLane = defineLane({ name: 'reply_check_refused' });
// Its failure jobs go to the refused lane: the database refuses them too
const endedRefusedFailure = defineLane({ name: 'reply_check_end_failure', failureLane: refusedLane });

/**
 * The replies of the runner's end through an adapter: a drain over a job that completes and one that fails for good
 * (FatalJobError with details), each with an address; then over two jobs that complete and one that fails, whose
 * replies the database refuses but one (a CHECK on `jobs.lane`), and a job that fails on a lane whose failure job the
 * database refuses too: every job ends, the other reply is added. The adapter's `queueTransaction` carries the refusal
 * (PostgreSQL: a completion rolled back, then again with a savepoint per reply; a fail's reply and failure job each
 * under a savepoint).
 * @param {import('../../../src/types.js').Sqlane<any>} sqlane Migrated; its runner not started.
 * @param {unknown} connection A connection that `enqueue` of this adapter takes, outside a transaction.
 * @param {object} tables
 * @param {string} tables.p The table prefix of the instance.
 * @param {import('../../support/test_database.js').TestDatabaseConnection} tables.database
 * @returns {Promise<void>}
 */
export async function checkReplyEnd(sqlane, connection, { p, database }) {
    const postgres = database.family === 'postgres';
    const param = postgres ? '$1' : '?';
    const details = { fields: [{ name: 'email', problem: 'missing' }] };
    const runner = runnerOf(sqlane);

    /** @type {import('../../../src/types.js').Handler} */
    const handler = ({ payload }) => {
        if (payload.fail) {
            throw new FatalJobError('invalid input', { details });
        }

        return { ok: payload.n };
    };

    runner.mount([handle(ended, handler), handle(endedRefusedFailure, handler)]);

    /**
     * @param {string} lane
     * @returns {Promise<{ id: string, payload: any }[]>} The jobs of the lane with their payloads, by id.
     */
    const readLane = async lane => (await database.query(`
        SELECT j.id, ${postgres ? 'pl.payload::text' : 'CAST(pl.payload AS CHAR)'} AS payload
          FROM ${p}jobs j JOIN ${p}payloads pl ON pl.id = j.id WHERE j.lane = ${param} ORDER BY j.id
    `, [lane])).map(row => ({ id: String(row.id), payload: JSON.parse(String(row.payload)) }));

    /**
     * @param {string} id
     * @returns {Promise<{ status: string, replyCount: number, lastReplyJobId: string | null }>}
     */
    const readJob = async (id) => {
        const [row] = await database.query(`
            SELECT j.status, r.reply_count, r.last_reply_job_id
              FROM ${p}jobs j JOIN ${p}replies r ON r.id = j.id WHERE j.id = ${param}
        `, [id]);

        return {
            status: String(row.status),
            replyCount: Number(row.reply_count),
            lastReplyJobId: row.last_reply_job_id === null ? null : String(row.last_reply_job_id),
        };
    };

    // A result and an error
    const completed = await sqlane.enqueue({
        connection,
        lane: ended,
        payload: { n: 1 },
        replyTo: { lane: replyLane, correlation: { k: 'c' } },
    });
    const failed = await sqlane.enqueue({
        connection,
        lane: ended,
        payload: { fail: true },
        replyTo: { lane: replyLane, correlation: { k: 'f' } },
    });

    await expect(runner.drain()).resolves.toStrictEqual({ completed: 1, retried: 0, failed: 1 });

    const replies = await readLane('reply_check_done');
    const byRequest = new Map(replies.map(reply => [reply.payload.requestJob.id, reply]));

    expect(byRequest.get(completed.id)?.payload).toStrictEqual({
        requestJob: { id: completed.id, lane: 'reply_check_end' },
        correlation: { k: 'c' },
        replyNumber: 1,
        outcome: 'result',
        result: { ok: 1 },
    });
    expect(byRequest.get(failed.id)?.payload).toStrictEqual({
        requestJob: { id: failed.id, lane: 'reply_check_end' },
        correlation: { k: 'f' },
        replyNumber: 1,
        outcome: 'error',
        error: { name: 'FatalJobError', message: 'invalid input', code: 'FATAL_JOB', details },
    });
    await expect(readJob(completed.id)).resolves.toStrictEqual({
        status: 'completed', replyCount: 1, lastReplyJobId: byRequest.get(completed.id)?.id,
    });
    await expect(readJob(failed.id)).resolves.toStrictEqual({
        status: 'failed', replyCount: 1, lastReplyJobId: byRequest.get(failed.id)?.id,
    });

    // Replies refused by the database: their jobs still complete or fail; the other's reply is added
    const refused = await sqlane.enqueue({
        connection,
        lane: ended,
        payload: { n: 2 },
        replyTo: { lane: refusedLane },
    });
    const other = await sqlane.enqueue({ connection, lane: ended, payload: { n: 3 }, replyTo: { lane: replyLane } });
    const refusedFail = await sqlane.enqueue({
        connection,
        lane: ended,
        payload: { fail: true },
        replyTo: { lane: refusedLane },
    });
    const refusedFailure = await sqlane.enqueue({
        connection,
        lane: endedRefusedFailure,
        payload: { fail: true },
        replyTo: { lane: replyLane },
    });

    await database.query(`ALTER TABLE ${p}jobs ADD CONSTRAINT ${p}no_refused CHECK (lane <> 'reply_check_refused')`);
    await expect(runner.drain()).resolves.toStrictEqual({ completed: 2, retried: 0, failed: 2 });
    await expect(readLane('reply_check_refused')).resolves.toStrictEqual([]);
    expect((await readLane('reply_check_done')).find(reply => reply.payload.requestJob.id === other.id)?.payload)
        .toMatchObject({ replyNumber: 1, outcome: 'result', result: { ok: 3 } });
    await expect(readJob(refused.id)).resolves.toStrictEqual({
        status: 'completed', replyCount: 0, lastReplyJobId: null,
    });
    await expect(readJob(other.id)).resolves.toMatchObject({ status: 'completed', replyCount: 1 });
    await expect(readJob(refusedFail.id)).resolves.toStrictEqual({
        status: 'failed', replyCount: 0, lastReplyJobId: null,
    });
    // Its failure job refused, under its own savepoint: the job fails, its reply is added
    expect((await readLane('reply_check_done')).find(reply => reply.payload.requestJob.id === refusedFailure.id)
        ?.payload).toMatchObject({ replyNumber: 1, outcome: 'error', error: { code: 'FATAL_JOB' } });
    await expect(readJob(refusedFailure.id)).resolves.toMatchObject({ status: 'failed', replyCount: 1 });
}

const forwarding = defineLane({ name: 'reply_check_fwd' });
const forwardedTo = defineLane({ name: 'reply_check_fwd_next' });

/**
 * Waits until the check passes: at most 5 s.
 * @param {() => Promise<boolean>} check
 * @returns {Promise<void>}
 */
async function until(check) {
    const deadline = Date.now() + 5000;

    // oxlint-disable-next-line no-await-in-loop -- polls
    while (!(await check())) {
        if (Date.now() > deadline) {
            throw new Error('timed out');
        }

        // oxlint-disable-next-line no-await-in-loop -- polls
        await sleep(10);
    }
}

/**
 * A forward and progress through an adapter: a job with an address sets progress, read back by `jobs.get` once the
 * runner wrote it (an object, then JSON `null`), then forwards its reply to a next job, which replies. The forward is
 * the runner's own transaction on the queue's pool (its row lock, the next job's insert with the address copied, the
 * address moved); progress is written by the runner and read by `getJob`.
 * @param {import('../../../src/types.js').Sqlane<any>} sqlane Migrated, with a short `progressInterval`; its runner
 *     not started.
 * @param {unknown} connection A connection that `enqueue` of this adapter takes, outside a transaction.
 * @param {object} tables
 * @param {string} tables.p The table prefix of the instance.
 * @param {import('../../support/test_database.js').TestDatabaseConnection} tables.database
 * @returns {Promise<void>}
 */
export async function checkForwardAndProgress(sqlane, connection, { p, database }) {
    const postgres = database.family === 'postgres';
    const runner = runnerOf(sqlane);
    /** @type {unknown[]} */
    const seen = [];
    /** @type {unknown} */
    let forwarded;

    runner.mount([
        handle(forwarding, async ({ job, setProgress, forwardReply }) => {
            setProgress({ n: 1, s: 'é' });
            await until(async () => Boolean((await sqlane.jobs.get({ jobId: job.id }))?.progress));
            seen.push((await sqlane.jobs.get({ jobId: job.id }))?.progress);
            setProgress(null);
            await until(async () => (await sqlane.jobs.get({ jobId: job.id }))?.progress?.value === null);
            seen.push((await sqlane.jobs.get({ jobId: job.id }))?.progress);
            forwarded = await forwardReply({ lane: forwardedTo, payload: { rows: 2 } });

            return forwarded;
        }),
        handle(forwardedTo, ({ payload }) => ({ imported: payload.rows })),
    ]);

    const first = await sqlane.enqueue({
        connection,
        lane: forwarding,
        payload: {},
        replyTo: { lane: replyLane, correlation: { k: 'fwd' } },
    });
    const before = Date.now();

    await expect(runner.drain()).resolves.toStrictEqual({ completed: 2, retried: 0, failed: 0 });

    // The database time of the writes, as epoch ms: near the host's
    expect(seen).toStrictEqual([
        { value: { n: 1, s: 'é' }, updatedAt: expect.any(Date) },
        { value: null, updatedAt: expect.any(Date) },
    ]);

    for (const progress of /** @type {{ updatedAt: Date }[]} */ (seen)) {
        expect(Math.abs(progress.updatedAt.getTime() - before)).toBeLessThan(60_000);
    }

    const [next] = await database.query(
        `SELECT id FROM ${p}jobs WHERE lane = ${postgres ? '$1' : '?'}`,
        ['reply_check_fwd_next'],
    );
    const nextId = String(next.id);

    expect(forwarded).toStrictEqual({ nextJob: { id: nextId, created: true } });

    const replies = await database.query(`
        SELECT j.id, ${postgres ? 'pl.payload::text' : 'CAST(pl.payload AS CHAR)'} AS payload
          FROM ${p}jobs j JOIN ${p}payloads pl ON pl.id = j.id WHERE j.lane = ${postgres ? '$1' : '?'}
    `, ['reply_check_done']);

    expect(replies.map(row => JSON.parse(String(row.payload)))).toStrictEqual([{
        requestJob: { id: first.id, lane: 'reply_check_fwd' },
        correlation: { k: 'fwd' },
        replyNumber: 1,
        outcome: 'result',
        result: { imported: 2 },
    }]);
    await expect(sqlane.jobs.get({ jobId: first.id })).resolves.toMatchObject({
        status: 'completed',
        progress: null,
        replyTo: { lane: 'reply_check_done', forwardedToJobId: nextId, lastReplyJobId: null },
    });
    await expect(sqlane.jobs.get({ jobId: nextId })).resolves.toMatchObject({
        status: 'completed',
        progress: null,
        replyTo: {
            lane: 'reply_check_done',
            correlation: { k: 'fwd' },
            requestJob: { id: first.id, lane: 'reply_check_fwd' },
            forwardedToJobId: null,
            lastReplyJobId: String(replies[0].id),
        },
    });
}
