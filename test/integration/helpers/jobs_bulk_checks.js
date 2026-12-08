import { expect } from 'vitest';
import { testLane } from '../../support/runners.js';

/**
 * The bulk methods of sqlane.jobs through an adapter: its pool given as `connection` (a transaction of sqlane's own),
 * its transaction (the caller's, committed and rolled back), its parameters and the types of its driver; the replies of
 * the jobs with an address that a cancel or a remove ends.
 * @param {import('../../../src/types.js').Sqlane<any>} sqlane Migrated.
 * @param {unknown} pool A connection that the adapter takes as a pool: the app's instance.
 * @param {(func: (transaction: any) => Promise<void>) => Promise<void>} inTransaction Runs func in a transaction of
 *     the app's library, then commits it; rolls it back when func throws.
 * @returns {Promise<void>}
 */
export async function checkJobsBulk(sqlane, pool, inTransaction) {
    const jobs = [{ n: 1 }, { n: 2 }, { n: 3 }].map(payload => ({ payload, delay: '1h' }));
    const [first, second, third] = (await sqlane.enqueueMany({ connection: pool, lane: testLane('bulk_check'), jobs }))
        .map(({ id }) => id);

    // A pool: a transaction of sqlane's own
    await expect(sqlane.jobs.cancel({ connection: pool, jobIds: [first, 'bulk_check:none'] })).resolves
        .toStrictEqual({ affectedCount: 1, ignoredJobs: [{ jobId: 'bulk_check:none', reason: 'not_found' }] });

    // The caller's transaction, rolled back, then committed
    await expect(inTransaction(async (transaction) => {
        await sqlane.jobs.cancel({ connection: transaction, jobIds: [second] });
        throw new Error('rollback');
    })).rejects.toThrow('rollback');
    await expect(sqlane.jobs.get({ jobId: second })).resolves.toMatchObject({ status: 'pending' });
    await inTransaction(async (transaction) => {
        const result = await sqlane.jobs.cancel(
            { connection: transaction, matching: { lane: 'bulk_check' }, includeAffectedJobIds: true },
        );

        expect(result).toStrictEqual({ affectedCount: 2, affectedJobIds: expect.any(Array), ignoredJobs: [] });
        expect(result.affectedJobIds?.toSorted()).toStrictEqual([second, third].toSorted());
    });

    // The caller's transaction, committed: a retry and a cancel by ids
    await inTransaction(async (transaction) => {
        await expect(sqlane.jobs.retry({ connection: transaction, jobIds: [first, second] })).resolves
            .toStrictEqual({ affectedCount: 2, ignoredJobs: [] });
        await expect(sqlane.jobs.cancel({ connection: transaction, jobIds: [first] })).resolves
            .toStrictEqual({ affectedCount: 1, ignoredJobs: [] });
    });
    await expect(sqlane.jobs.get({ jobId: second })).resolves.toMatchObject({ status: 'pending', attemptsMade: 0 });
    await expect(sqlane.jobs.get({ jobId: first })).resolves.toMatchObject({ status: 'failed' });

    // A filter read with its payload flag, on the pool
    await expect(sqlane.jobs.retry({ connection: pool, matching: { lane: 'bulk_check' } })).resolves
        .toStrictEqual({ affectedCount: 2, ignoredJobs: [] });
    await expect(sqlane.jobs.get({ jobId: first })).resolves.toMatchObject({ status: 'pending', attemptsMade: 0, payload: { n: 1 } });
    await expect(sqlane.jobs.remove({ connection: pool, matching: { lane: 'bulk_check' } })).resolves
        .toStrictEqual({ affectedCount: 3, ignoredJobs: [] });

    // Replies: jobs with and without an address, cancelled in the caller's transaction, removed in sqlane's own
    const withAddress = (await sqlane.enqueueMany({
        connection: pool,
        lane: testLane('bulk_check_reply'),
        jobs: [1, 2].map(n => ({
            payload: { n },
            delay: '1h',
            replyTo: replyTo(n),
        })),
    })).map(({ id }) => id);
    const { id: plain } = await sqlane.enqueue({ connection: pool, lane: testLane('bulk_check_reply'), payload: {}, delay: '1h' });

    await inTransaction(async (transaction) => {
        const result = await sqlane.jobs.cancel(
            { connection: transaction, matching: { lane: 'bulk_check_reply' }, includeAffectedJobIds: true },
        );

        expect(result.affectedJobIds?.toSorted()).toStrictEqual([...withAddress, plain].toSorted());
    });
    await expect(requestsOf(sqlane)).resolves
        .toStrictEqual(withAddress.map(id => [id, 'JobCancelledError']).toSorted());

    const [{ id: waiting }] = await sqlane.enqueueMany({
        connection: pool,
        lane: testLane('bulk_check_reply'),
        jobs: [{
            payload: { n: 3 },
            delay: '1h',
            replyTo: replyTo(3),
        }],
    });

    // The cancelled jobs are failed: no reply
    await expect(sqlane.jobs.remove({ connection: pool, matching: { lane: 'bulk_check_reply' } })).resolves
        .toStrictEqual({ affectedCount: 4, ignoredJobs: [] });
    await expect(requestsOf(sqlane)).resolves.toStrictEqual([
        ...withAddress.map(id => [id, 'JobCancelledError']),
        [waiting, 'JobRemovedError'],
    ].toSorted());
}

/**
 * @param {number} n
 * @returns {{ lane: import('../../../src/types.js').LaneDefinition, correlation: { n: number } }} The reply address of
 *     the jobs of the check.
 */
function replyTo(n) {
    return { lane: testLane('bulk_check_done'), correlation: { n } };
}

/**
 * @param {import('../../../src/types.js').Sqlane<any>} sqlane
 * @returns {Promise<string[][]>} Of each reply job of `bulk_check_done`: the id of the job that replied, and the name
 *     of its error, sorted.
 */
async function requestsOf(sqlane) {
    const { jobs } = await sqlane.jobs.list({ filter: { lane: 'bulk_check_done' }, includePayload: true });

    return jobs.map(({ payload }) => {
        const { requestJob, error } = /** @type {any} */ (payload);

        return [requestJob.id, error.name];
    }).toSorted();
}
