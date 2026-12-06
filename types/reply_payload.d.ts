export type JobAddress = {
    jobId: string;
    found: false;
} | {
    jobId: string;
    found: true;
    replyLane: string;
    correlationJson: string;
    requestJobId: string;
    requestLane: string;
    replyCount: number;
    maxAttempts: number;
    maxStalls: number;
    completedRetentionMs: number;
    failedRetentionMs: number;
};
export type ReplyOutcome = {
    outcome: 'result';
    resultJson: string | undefined;
} | {
    outcome: 'error';
    error: import('./error_json.js').ErrorJson;
};
/**
 * The reply address of a job, read and locked with it (`lockAddresses` of the store). `found: false`: the job holds
 * an address (`jobs.reply_lane`) without its row, a hand edit: its reply is refused.
 * @typedef {{ jobId: string, found: false } | {
 *     jobId: string,
 *     found: true,
 *     replyLane: string,
 *     correlationJson: string,
 *     requestJobId: string,
 *     requestLane: string,
 *     replyCount: number,
 *     maxAttempts: number,
 *     maxStalls: number,
 *     completedRetentionMs: number,
 *     failedRetentionMs: number,
 * }} JobAddress `correlationJson`: as the database gives it back, spliced into the payload. `replyCount`: the replies
 *     added so far; the next has `replyNumber` `replyCount + 1`. `maxAttempts` … `failedRetentionMs`: of the reply job.
 */
/**
 * How the job ended, for its reply.
 * @typedef {{ outcome: 'result', resultJson: string | undefined }
 *     | { outcome: 'error', error: import('./error_json.js').ErrorJson }} ReplyOutcome `resultJson`: the JSON of the
 *     handler's return value, checked; undefined for a handler that returned undefined. `error`: its `stack` is left
 *     out.
 */
/**
 * The address of a row of `lockAddresses`, whose columns are one lowercase word each (no driver renames them): `id`,
 * `replylane`, `correlation` (as text), `requestid`, `requestlane`, `replies`, `attempts`, `stalls`, `keepcompleted`,
 * `keepfailed`. Its numbers may come as bigints or strings (Prisma, MySQL): made numbers. The columns of the address
 * are null when the job has no address row: `replylane` is NOT NULL in it.
 * @param {Record<string, unknown>} row
 * @returns {JobAddress}
 */
export declare function addressOf(row: Record<string, unknown>): JobAddress;
/**
 * The JSON of a `ReplyPayload`: `{ requestJob, correlation, replyNumber, outcome, result | error }`. The correlation
 * and the result are spliced as JSON text, not parsed again. The size is not checked: a reply is never refused for it.
 * @param {Extract<JobAddress, { found: true }>} address
 * @param {number} replyNumber
 * @param {ReplyOutcome} outcome
 * @returns {string}
 */
export declare function buildReplyPayload(address: Extract<JobAddress, {
    found: true;
}>, replyNumber: number, outcome: ReplyOutcome): string;
export type AddressFilter = {
    ids: readonly string[];
    /**
     * The lock token of each id, in the order of `ids`: a job with another one
     * is left out.
     */
    lockTokens?: readonly string[];
    /**
     * A job in another status is left out.
     */
    statuses?: readonly string[];
};
export type ReplyJob = {
    /**
     * The job that replies.
     */
    jobId: string;
    /**
     * A new ULID.
     */
    replyJobId: string;
    /**
     * Of `lockAddresses`, in this transaction.
     */
    address: Extract<JobAddress, {
        found: true;
    }>;
    /**
     * Of `buildReplyPayload`.
     */
    payloadJson: string;
};
export type ReplyJobsResult = {
    added: ReplyJob[];
    /**
     * Refused by the database: nothing of them is written.
     */
    notAdded: {
        reply: ReplyJob;
        error: unknown;
    }[];
};
export type ReplyWriteResult = {
    added: true;
    replyLane: string;
    replyJobId: string;
} | {
    added: false;
    replyLane: string;
    error: unknown;
};
export type JobEnd = {
    address: JobAddress;
    /**
     * The job's `reply_lane`: the lane of its reply, also without the address row.
     */
    heldLane: string;
    outcome: ReplyOutcome;
};
/**
 * The jobs whose addresses `lockAddresses` reads and locks: only those that hold an address and pass the filters.
 * @typedef {object} AddressFilter
 * @property {readonly string[]} ids
 * @property {readonly string[]} [lockTokens] The lock token of each id, in the order of `ids`: a job with another one
 *     is left out.
 * @property {readonly string[]} [statuses] A job in another status is left out.
 */
/**
 * A reply job to add: to the reply lane of the address of the job `jobId`.
 * @typedef {object} ReplyJob
 * @property {string} jobId The job that replies.
 * @property {string} replyJobId A new ULID.
 * @property {Extract<JobAddress, { found: true }>} address Of `lockAddresses`, in this transaction.
 * @property {string} payloadJson Of `buildReplyPayload`.
 */
/**
 * @typedef {object} ReplyJobsResult
 * @property {ReplyJob[]} added
 * @property {{ reply: ReplyJob, error: unknown }[]} notAdded Refused by the database: nothing of them is written.
 */
/**
 * What became of the reply of a job that ended. `replyLane`: the lane of the address that the job held.
 * @typedef {{ added: true, replyLane: string, replyJobId: string }
 *     | { added: false, replyLane: string, error: unknown }} ReplyWriteResult `error`: why the database refused it.
 */
/**
 * A job that this write ended, with the address that `lockAddresses` read in its transaction.
 * @typedef {object} JobEnd
 * @property {JobAddress} address
 * @property {string} heldLane The job's `reply_lane`: the lane of its reply, also without the address row.
 * @property {ReplyOutcome} outcome
 */
/**
 * The last part of the reply sequence: the reply jobs of the jobs that this write ended, one each. A job whose address
 * row is missing (`found: false`) is refused without a write.
 * @param {JobEnd[]} ends
 * @param {(replies: ReplyJob[]) => Promise<ReplyJobsResult>} insert `insertReplyJobs` of the dialect, in the
 *     transaction of the write.
 * @param {() => string} newId A ULID per reply job.
 * @returns {Promise<Map<string, ReplyWriteResult>>} By the id of the job that ended.
 */
export declare function addReplies(ends: JobEnd[], insert: (replies: ReplyJob[]) => Promise<ReplyJobsResult>, newId: () => string): Promise<Map<string, ReplyWriteResult>>;
/**
 * The end of a job that fails for good, for its reply: none without `reply`, or for a job that holds no address. Its
 * row is locked (`lockJob` of the store): `lockAddresses` reads the address under that lock.
 * @param {Record<string, unknown>} row The job, locked, with its `reply_lane`.
 * @param {{ error: import('./error_json.js').ErrorJson } | null} reply
 * @param {(ids: string[]) => Promise<JobAddress[]>} lockAddresses
 * @returns {Promise<JobEnd[]>}
 */
export declare function jobEndsOf(row: Record<string, unknown>, reply: {
    error: import('./error_json.js').ErrorJson;
} | null, lockAddresses: (ids: string[]) => Promise<JobAddress[]>): Promise<JobEnd[]>;
export type CompletionReply = {
    /**
     * The lane of the address that the run holds (`ClaimedJob.replyLane`).
     */
    heldLane: string;
    /**
     * `error`: an InvalidResultError, also written as the job's `last_error`.
     */
    outcome: ReplyOutcome;
};
export type CompleteResult = {
    /**
     * The jobs that this call completed: the others lost their lease, or an earlier try
     * committed.
     */
    changed: number;
    /**
     * By job id: the jobs with a `reply` that still held an address
     * and were completed by this call. Empty without replies.
     */
    replies: Map<string, ReplyWriteResult>;
    /**
     * The ends of jobs of scheduled times stored for the sweep: their schedule's row
     * was held (store/schedule_ends.js).
     */
    deferredEnds?: number;
};
/**
 * The reply of a job that completes, from the run that holds an address and did not forward it.
 * @typedef {object} CompletionReply
 * @property {string} heldLane The lane of the address that the run holds (`ClaimedJob.replyLane`).
 * @property {ReplyOutcome} outcome `error`: an InvalidResultError, also written as the job's `last_error`.
 */
/**
 * @typedef {object} CompleteResult
 * @property {number} changed The jobs that this call completed: the others lost their lease, or an earlier try
 *     committed.
 * @property {Map<string, ReplyWriteResult>} replies By job id: the jobs with a `reply` that still held an address
 *     and were completed by this call. Empty without replies.
 * @property {number} [deferredEnds] The ends of jobs of scheduled times stored for the sweep: their schedule's row
 *     was held (store/schedule_ends.js).
 */
/**
 * The completion of jobs, some with a reply: the reply sequence around the dialect's completion, in one transaction.
 * The addresses of the jobs with a reply are locked by their lock tokens first (the completion only counts its rows);
 * a job left out (it lost its lease, or holds no address any more) completes without a reply, and without the
 * `last_error` of an invalid result.
 * @template {{ id: string, lockToken: string, reply?: CompletionReply | null }} J
 * @param {J[]} jobs In the order of their ids.
 * @param {object} steps Of the dialect, in the transaction.
 * @param {(filter: AddressFilter) => Promise<JobAddress[]>} steps.lockAddresses
 * @param {(jobs: J[]) => Promise<number>} steps.complete The completion of today, unchanged.
 * @param {(errors: { id: string, errorJson: string }[]) => Promise<void>} steps.setLastErrors The `last_error` of the
 *     jobs with an invalid result.
 * @param {(replies: ReplyJob[]) => Promise<ReplyJobsResult>} steps.insert `insertReplyJobs` of the dialect.
 * @param {() => string} steps.newId
 * @returns {Promise<CompleteResult>}
 */
export declare function completeWithReplies<J extends {
    id: string;
    lockToken: string;
    reply?: CompletionReply | null;
}>(jobs: J[], { lockAddresses, complete, setLastErrors, insert, newId }: {
    lockAddresses: (filter: AddressFilter) => Promise<JobAddress[]>;
    complete: (jobs: J[]) => Promise<number>;
    setLastErrors: (errors: {
        id: string;
        errorJson: string;
    }[]) => Promise<void>;
    insert: (replies: ReplyJob[]) => Promise<ReplyJobsResult>;
    newId: () => string;
}): Promise<CompleteResult>;
export type ForwardResult = {
    owned: false;
} | {
    owned: true;
    created: boolean;
    moved: boolean;
    refused: {
        replyLane: string;
        error: unknown;
    } | null;
};
/**
 * What a forward wrote. `owned: false`: the run no longer owns its job (another lock token); nothing written.
 * `created`: the next job is new; false: it exists (an earlier forward of the job). `moved`: the job held an address,
 * cleared from it; `refused`: its address row was missing (a hand edit), so the next job got no address.
 * @typedef {{ owned: false } | {
 *     owned: true,
 *     created: boolean,
 *     moved: boolean,
 *     refused: { replyLane: string, error: unknown } | null,
 * }} ForwardResult
 */
/**
 * The forward of a run's job, in one transaction: the job locked by its lock token; when it holds an address, the
 * address locked and copied to the next job, and moved off the job (`reply_lane` NULL, `forwarded_to_job_id`).
 * A next job with the same id that exists while the job holds an address cannot have its address: an error.
 * @param {import('./store/store.js').OwnedJob} job
 * @param {import('./new_job.js').NewJob} nextJob Without `reply`: filled here.
 * @param {object} steps Of the dialect, in the transaction.
 * @param {() => Promise<string | null | undefined>} steps.lockOwned The job's row, locked by its lock token: its
 *     `reply_lane`; undefined: no row.
 * @param {(filter: AddressFilter) => Promise<JobAddress[]>} steps.lockAddresses
 * @param {(nextJob: import('./new_job.js').NewJob) => Promise<boolean>} steps.insert True: created.
 * @param {(nextJobId: string | null) => Promise<void>} steps.moveAddress Clears the job's `reply_lane`, and sets the
 *     `forwarded_to_job_id` of its address row; null: no row.
 * @param {() => void} steps.beforeCommit Throws to roll back.
 * @returns {Promise<ForwardResult>}
 */
export declare function forwardWithAddress(job: import('./store/store.js').OwnedJob, nextJob: import('./new_job.js').NewJob, steps: {
    lockOwned: () => Promise<string | null | undefined>;
    lockAddresses: (filter: AddressFilter) => Promise<JobAddress[]>;
    insert: (nextJob: import('./new_job.js').NewJob) => Promise<boolean>;
    moveAddress: (nextJobId: string | null) => Promise<void>;
    beforeCommit: () => void;
}): Promise<ForwardResult>;
