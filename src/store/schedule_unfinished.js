// The rows of the unfinished jobs of schedules (`<p>schedule_unfinished_jobs`): one per job of a schedule while it is
// pending, blocked or running, for `overlap: 'prevent'`. The writes that end a job delete its row in their
// transaction; those that make it unfinished again insert it back. A job without the id of a schedule's job pays no
// statement: its id is read in JS. See docs/design.md › Schedules.
import { scheduleJobsOf } from '../schedule_ids.js';

/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {'mysql' | 'postgres'} Family */

const UNFINISHED = '(\'pending\', \'blocked\', \'running\')';

/**
 * Deletes the rows of the jobs among these that are no longer pending, blocked or running (or are gone). Call it in
 * the transaction of the write that ended them, after it.
 * @param {Executor} executor
 * @param {Family} family
 * @param {string} p
 * @param {readonly string[]} jobIds
 * @returns {Promise<void>} No statement when no id is that of a schedule's job.
 */
export async function deleteEndedUnfinished(executor, family, p, jobIds) {
    const found = scheduleJobsOf(jobIds);

    if (!found.length) {
        return;
    }

    if (family === 'postgres') {
        await executor.run(`
            DELETE FROM ${p}schedule_unfinished_jobs u
             USING unnest($1::text[], $2::text[], $3::text[]) AS d(lane, schedule_key, job_id)
             WHERE u.lane = d.lane AND u.schedule_key = d.schedule_key AND u.job_id = d.job_id
               AND NOT EXISTS (SELECT 1 FROM ${p}jobs j WHERE j.id = u.job_id AND j.status IN ${UNFINISHED})
        `, [found.map(row => row.lane), found.map(row => row.key), found.map(row => row.jobId)]);

        return;
    }

    await executor.run(`
        DELETE u FROM ${p}schedule_unfinished_jobs u FORCE INDEX (PRIMARY) LEFT JOIN ${p}jobs j ON j.id = u.job_id
         WHERE (u.lane, u.schedule_key, u.job_id) IN (${found.map(() => '(?, ?, ?)').join(', ')})
           AND (j.id IS NULL OR j.status NOT IN ${UNFINISHED})
    `, found.flatMap(row => [row.lane, row.key, row.jobId]));
}

/**
 * Inserts the rows of the jobs among these that are pending, blocked or running again (a retry, a rerun). Call it in
 * the transaction of that write, after it.
 * @param {Executor} executor
 * @param {Family} family
 * @param {string} p
 * @param {readonly string[]} jobIds
 * @returns {Promise<void>} No statement when no id is that of a schedule's job.
 */
export async function insertUnfinished(executor, family, p, jobIds) {
    const found = scheduleJobsOf(jobIds);

    if (!found.length) {
        return;
    }

    if (family === 'postgres') {
        await executor.run(`
            INSERT INTO ${p}schedule_unfinished_jobs (lane, schedule_key, job_id)
            SELECT d.lane, d.schedule_key, d.job_id
              FROM unnest($1::text[], $2::text[], $3::text[]) AS d(lane, schedule_key, job_id)
              JOIN ${p}jobs j ON j.id = d.job_id AND j.status IN ${UNFINISHED}
             ORDER BY 1, 2, 3
            ON CONFLICT DO NOTHING
        `, [found.map(row => row.lane), found.map(row => row.key), found.map(row => row.jobId)]);

        return;
    }

    await executor.run(`
        INSERT INTO ${p}schedule_unfinished_jobs (lane, schedule_key, job_id)
        SELECT lane, CASE id ${found.map(() => 'WHEN ? THEN ?').join(' ')} END, id
          FROM ${p}jobs WHERE id IN (${found.map(() => '?').join(', ')}) AND status IN ${UNFINISHED}
        ON DUPLICATE KEY UPDATE job_id = ${p}schedule_unfinished_jobs.job_id
    `, [...found.flatMap(row => [row.jobId, row.key]), ...found.map(row => row.jobId)]);
}
