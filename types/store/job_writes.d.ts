export type Executor = import('../types.js').Executor;
export type JobStatus = import('../types.js').JobStatus;
export type ErrorJson = import('../error_json.js').ErrorJson;
export type ReplyWriteResult = import('../reply_payload.js').ReplyWriteResult;
export type Db = {
    executor: Executor;
    /**
     * MariaDB runs the SQL of MySQL.
     */
    family: 'mysql' | 'postgres';
    /**
     * For the lock of the reply addresses: MariaDB has no
     * `FOR UPDATE OF`.
     */
    dialect: 'mysql' | 'mariadb' | 'postgres';
    /**
     * The table prefix.
     */
    p: string;
};
export type ReadJob = {
    id: string;
    /**
     * As it is shown.
     */
    status: JobStatus;
    /**
     * Its payload exists.
     */
    found: boolean;
};
export type LockedJob = {
    id: string;
    /**
     * As it is stored.
     */
    status: JobStatus;
    attempts: number;
    /**
     * The keys of its global limits, as stored.
     */
    keys: string[];
    lane: string;
    /**
     * Its payload exists.
     */
    found: boolean;
    /**
     * The lane of the reply address that it holds; null: none.
     */
    replyLane: string | null;
    fairGroup: string | null;
};
export type Written = {
    /**
     * The jobs that it changed.
     */
    count: number;
    /**
     * Their exact ids on PostgreSQL; null on MySQL and MariaDB.
     */
    ids: string[] | null;
};
export type EndWritten = Written & {
    replies: Map<string, ReplyWriteResult>;
};
/**
 * The jobs of the ids, with their status and whether their payload exists. No lock.
 * @param {Db} db
 * @param {readonly string[]} ids
 * @returns {Promise<ReadJob[]>}
 */
export declare function readByIds({ executor, family, p }: Db, ids: readonly string[]): Promise<ReadJob[]>;
export type Filter = {
    /**
     * Null: every lane; then `replyLane` is set.
     */
    lane: string | null;
    /**
     * The jobs whose reply address has this lane. Null: with an address or without.
     */
    replyLane: string | null;
    statuses: readonly JobStatus[];
};
export type Params = {
    /**
     * The parameters of a statement, in the order of the text.
     */
    params: unknown[];
    /**
     * Adds one, and returns its placeholder (`$n` or `?`).
     */
    param: (value: unknown) => string;
    /**
     * PostgreSQL: adds an array, and returns
     * its placeholder with the cast to the array of `type`.
     */
    arrayParamOf: (value: readonly unknown[], type: 'text') => string;
};
/**
 * The jobs of a filter, and whether their payload exists. No lock.
 * @param {Db} db
 * @param {Filter} filter
 * @returns {Promise<{ id: string, found: boolean }[]>}
 */
export declare function readByFilter(db: Db, filter: Filter): Promise<{
    id: string;
    found: boolean;
}[]>;
/**
 * The next batch of the jobs of a filter, in the order of `jobs.list`: after `after`, newest first. No lock. It seeks
 * in the index of 0008_job_list, or without a lane in the index of `replies`, as `jobs.list`.
 * @param {Db} db
 * @param {Filter & { after: { ms: number, id: string } | null, limit: number }} params
 * @returns {Promise<{ id: string, ms: number }[]>}
 */
export declare function readBatch(db: Db, { after, limit, ...filter }: Filter & {
    after: {
        ms: number;
        id: string;
    } | null;
    limit: number;
}): Promise<{
    id: string;
    ms: number;
}[]>;
/**
 * Locks the jobs of the ids that are in the statuses, by primary key, in id order (the ids are sorted). In READ
 * COMMITTED, a row changed meanwhile is checked again; a row in another status is not locked. A job whose shown status
 * is computed: if it waits, as the read before chose it by that one.
 * @param {Db} db
 * @param {{ ids: readonly string[], statuses: readonly JobStatus[] }} target `ids` sorted.
 * @returns {Promise<LockedJob[]>}
 */
export declare function lockJobs({ executor, family, p }: Db, { ids, statuses }: {
    ids: readonly string[];
    statuses: readonly JobStatus[];
}): Promise<LockedJob[]>;
/**
 * Failed or completed jobs back to pending: due now, or when the lingering slots of their earlier runs end. Guarded by
 * the status.
 * @param {Db} db
 * @param {{ ids: readonly string[], from: 'failed' | 'completed', budget: 'reset' | 'one_more' }} target `from`: the
 *     status that the jobs leave (a retry: failed; a rerun: completed).
 * @returns {Promise<Written>}
 */
export declare function retryJobs({ executor, family, p }: Db, { ids, from, budget }: {
    ids: readonly string[];
    from: 'failed' | 'completed';
    budget: 'reset' | 'one_more';
}): Promise<Written>;
/**
 * Pending and blocked jobs to failed, with the error of a cancel, from now for their failed retention; a job that
 * holds a reply address replies with it. Guarded by the status.
 * @param {Db} db In a transaction.
 * @param {{ jobs: readonly LockedJob[], statuses: readonly JobStatus[], error: ErrorJson }} target `jobs`: locked, in
 *     id order. `statuses`: pending, blocked or both. `error`: the `last_error` of the jobs, and of their replies.
 * @returns {Promise<EndWritten>}
 */
export declare function cancelJobs(db: Db, { jobs, statuses, error }: {
    jobs: readonly LockedJob[];
    statuses: readonly JobStatus[];
    error: ErrorJson;
}): Promise<EndWritten>;
/**
 * Deletes the jobs in the statuses, with their payloads, reply addresses and progress; a pending or blocked job that
 * holds a reply address replies with the error of a remove. Guarded by the status. The slots are not touched: a linger
 * stays until its time.
 * @param {Db} db In a transaction.
 * @param {{ jobs: readonly LockedJob[], statuses: readonly JobStatus[], error: ErrorJson }} target `jobs`: locked, in
 *     id order. `error`: of the replies.
 * @returns {Promise<EndWritten>}
 */
export declare function removeJobs(db: Db, { jobs, statuses, error }: {
    jobs: readonly LockedJob[];
    statuses: readonly JobStatus[];
    error: ErrorJson;
}): Promise<EndWritten>;
/**
 * PostgreSQL with the `notify` option: the hint of the retried or rerun lanes, and of the lanes of the reply jobs
 * added, in the transaction (sent at its commit).
 * @param {Executor} executor
 * @param {string} channel
 * @param {readonly string[]} lanes
 * @returns {Promise<void>}
 */
export declare function notifyLanes(executor: Executor, channel: string, lanes: readonly string[]): Promise<void>;
