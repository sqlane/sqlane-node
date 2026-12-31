/**
 * @param {import('../new_job.js').NewJob} job
 * @returns {string | null} The key where a job of a lane with fair groups and global limits waits from its enqueue
 *     (mysql_turns.js): it is `blocked` there. Not a delayed one: a turn brings it home once it is due.
 */
export declare const homeAtEnqueue: (job: import('../new_job.js').NewJob) => string | null;
/**
 * The subquery gives nothing and names a table of `0015_limit_turns`: without it nothing would start the jobs of lanes
 * with fair groups and global limits, so the insert fails.
 * @param {string} p
 * @returns {string} The value of the home of the first job of such an insert, a parameter.
 */
export declare const homeSql: (p: string) => string;
/**
 * Inserts the jobs, their payloads and their reply addresses. Call it in a transaction.
 * @param {import('../types.js').Executor} executor
 * @param {string} p The table prefix.
 * @param {import('../new_job.js').NewJob[]} jobs Their ids are distinct.
 * @param {string} enqueueToken
 * @returns {Promise<Set<string>>} The ids that this call created.
 */
export declare function insertJobsMysql(executor: import('../types.js').Executor, p: string, jobs: import('../new_job.js').NewJob[], enqueueToken: string): Promise<Set<string>>;
