export type Executor = import('../types.js').Executor;
export type ReplyJob = import('../reply_payload.js').ReplyJob;
export type ReplyJobsResult = import('../reply_payload.js').ReplyJobsResult;
/**
 * Locks the jobs that hold an address, among the given ones, and reads their addresses: the only read of the address
 * rows. A job that does not hold one (`reply_lane` NULL), or fails a filter, is left out: the database decides which
 * jobs reply. A job whose address row is missing (a hand edit) comes with `found: false`.
 *
 * Invariant: every write of an address row changes its job row in the same transaction, so that the job no longer
 * passes the filters of a later call (an end clears the lock token and leaves running, pending or blocked; a forward
 * clears `reply_lane`). So an address returned here was not changed by a committed writer after it, although
 * `FOR UPDATE OF j` re-checks only the job row after a wait. A new writer of address rows that leaves its job passing
 * the filters must lock the job row first.
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {import('../reply_payload.js').AddressFilter} filter
 * @returns {Promise<import('../reply_payload.js').JobAddress[]>} In the order of the job ids.
 */
export declare function lockAddresses(executor: Executor, p: string, { ids, lockTokens, statuses }: import('../reply_payload.js').AddressFilter): Promise<import('../reply_payload.js').JobAddress[]>;
/**
 * Adds the reply jobs, with their payloads, and counts them on their addresses (`reply_count`, `last_reply_job_id`).
 * Call it in the transaction of `lockAddresses`, after the end's own write, for the jobs that this write changed: one
 * reply per job. Their reply jobs are due at once.
 *
 * A refused reply (a database error that is not transient) leaves nothing of it. By `savepoints`:
 * - `'batch'` (default): the replies under one savepoint; on a refusal, rolled back to it, then each under its own.
 * - `'each'`: each under a savepoint of its own: after a refusal in mode `'none'`, in a new transaction.
 * - `'none'`: one statement, no savepoint: an error is thrown, and the transaction can only roll back. For the hot
 *   completion of a runner, which runs again in mode `'each'` after a refusal.
 * A transient error (a deadlock, a serialization failure) is thrown in every mode: the whole write runs again.
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {ReplyJob[]} replies
 * @param {{ enqueueToken: string, updateAddress: boolean, savepoints?: 'batch' | 'each' | 'none' }} options
 *     updateAddress: false: the address rows are deleted by the same write (`jobs.remove`), not counted.
 * @returns {Promise<ReplyJobsResult>}
 */
export declare function insertReplyJobs(executor: Executor, p: string, replies: ReplyJob[], { enqueueToken, updateAddress, savepoints }: {
    enqueueToken: string;
    updateAddress: boolean;
    savepoints?: 'batch' | 'each' | 'none';
}): Promise<ReplyJobsResult>;
/**
 * Moves the address off a job that forwarded it: its `reply_lane` cleared, and its address row's
 * `forwarded_to_job_id` set. One statement. Call it in the transaction that locked the job and its address.
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {{ jobId: string, nextJobId: string | null }} params nextJobId null: the job has no address row (a hand
 *     edit): only its `reply_lane` is cleared.
 */
export declare function moveAddress(executor: Executor, p: string, { jobId, nextJobId }: {
    jobId: string;
    nextJobId: string | null;
}): Promise<void>;
