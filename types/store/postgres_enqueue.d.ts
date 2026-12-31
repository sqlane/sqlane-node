/**
 * A job as the input of the insert: a row of `jsonb_to_recordset`. Shared with the insert of the schedules.
 * @param {import('../new_job.js').NewJob} job
 * @returns {Record<string, unknown>}
 */
export declare function toJobInput(job: import('../new_job.js').NewJob): Record<string, unknown>;
/**
 * The column of the fair group in the insert, only when a job has a group: an insert without groups runs on a schema
 * without `0011_fair_groups`.
 * @param {import('../new_job.js').NewJob[]} jobs
 * @returns {string} `, fair_group`, for the column list of the INSERT and of its SELECT; or '': the statement without
 *     groups, unchanged (its prepared statement too).
 */
export declare function fairGroupColumn(jobs: import('../new_job.js').NewJob[]): string;
/**
 * What an insert adds for jobs of lanes with fair groups and global limits: the key of their home. The join gives no
 * row and names a table of `0015_limit_turns`: without it nothing would start these jobs, so the insert fails.
 * @param {string} p
 * @param {readonly import('../new_job.js').NewJob[]} jobs
 * @returns {{ home: string, turns: string }} `home`: a column. `turns`: a join for the input. Empty without
 *     such a job.
 */
export declare const turnsSql: (p: string, jobs: readonly import('../new_job.js').NewJob[]) => {
    home: string;
    turns: string;
};
/**
 * Inserts the jobs, their payloads and their reply addresses. With a notify channel, a NOTIFY of each lane that got a
 * job, in the same statement.
 * @param {import('../types.js').Executor} executor
 * @param {string} p The table prefix.
 * @param {import('../new_job.js').NewJob[]} jobs Their ids are distinct; of one lane or more.
 * @param {{ enqueueToken: string, notifyChannel?: string | null }} options
 * @returns {Promise<Set<string>>} The ids that this call created.
 */
export declare function insertJobsPostgres(executor: import('../types.js').Executor, p: string, jobs: import('../new_job.js').NewJob[], { enqueueToken, notifyChannel }: {
    enqueueToken: string;
    notifyChannel?: string | null;
}): Promise<Set<string>>;
