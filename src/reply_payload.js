// The reply address of a job, as the store reads it, and the payload of its reply job. One builder for every dialect:
// the address is read into JS, so no JSON function of a database builds a payload (MariaDB quotes nested JSON text).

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
export function addressOf(row) {
    const jobId = String(row.id);

    if (row.replylane === null || row.replylane === undefined) {
        return { jobId, found: false };
    }

    return {
        jobId,
        found: true,
        replyLane: String(row.replylane),
        // As text, as the database wrote it: some drivers parse JSON columns, so a parsed value is written back
        correlationJson: typeof row.correlation === 'string' ? row.correlation : JSON.stringify(row.correlation),
        requestJobId: String(row.requestid),
        requestLane: String(row.requestlane),
        replyCount: Number(row.replies),
        maxAttempts: Number(row.attempts),
        maxStalls: Number(row.stalls),
        completedRetentionMs: Number(row.keepcompleted),
        failedRetentionMs: Number(row.keepfailed),
    };
}

/**
 * The error of a reply: a `JobError` without its `stack`.
 * @param {import('./error_json.js').ErrorJson} error
 * @returns {import('./error_json.js').ErrorJson}
 */
function replyErrorOf(error) {
    return {
        name: error.name,
        message: error.message,
        ...(error.code !== undefined && { code: error.code }),
        ...(error.details !== undefined && { details: error.details }),
    };
}

/**
 * The JSON of a `ReplyPayload`: `{ requestJob, correlation, replyNumber, outcome, result | error }`. The correlation
 * and the result are spliced as JSON text, not parsed again. The size is not checked: a reply is never refused for it.
 * @param {Extract<JobAddress, { found: true }>} address
 * @param {number} replyNumber
 * @param {ReplyOutcome} outcome
 * @returns {string}
 */
export function buildReplyPayload(address, replyNumber, outcome) {
    const head = `{"requestJob":${JSON.stringify({ id: address.requestJobId, lane: address.requestLane })},`
        + `"correlation":${address.correlationJson},"replyNumber":${replyNumber}`;

    return outcome.outcome === 'result'
        ? `${head},"outcome":"result","result":${outcome.resultJson ?? 'null'}}`
        : `${head},"outcome":"error","error":${JSON.stringify(replyErrorOf(outcome.error))}}`;
}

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
export async function addReplies(ends, insert, newId) {
    /** @type {Map<string, ReplyWriteResult>} */
    const results = new Map();
    /** @type {ReplyJob[]} */
    const replies = [];

    for (const { address, heldLane, outcome } of ends) {
        if (!address.found) {
            results.set(address.jobId, {
                added: false,
                replyLane: heldLane,
                error: new Error(`sqlane: the reply address of job "${address.jobId}" is missing`),
            });
            continue;
        }

        replies.push({
            jobId: address.jobId,
            replyJobId: newId(),
            address,
            payloadJson: buildReplyPayload(address, address.replyCount + 1, outcome),
        });
    }

    const { added, notAdded } = await insert(replies);

    for (const reply of added) {
        results.set(reply.jobId, { added: true, replyLane: reply.address.replyLane, replyJobId: reply.replyJobId });
    }

    for (const { reply, error } of notAdded) {
        results.set(reply.jobId, { added: false, replyLane: reply.address.replyLane, error });
    }

    return results;
}

/**
 * The end of a job that fails for good, for its reply: none without `reply`, or for a job that holds no address. Its
 * row is locked (`lockJob` of the store): `lockAddresses` reads the address under that lock.
 * @param {Record<string, unknown>} row The job, locked, with its `reply_lane`.
 * @param {{ error: import('./error_json.js').ErrorJson } | null} reply
 * @param {(ids: string[]) => Promise<JobAddress[]>} lockAddresses
 * @returns {Promise<JobEnd[]>}
 */
export async function jobEndsOf(row, reply, lockAddresses) {
    if (!reply || row.reply_lane === null || row.reply_lane === undefined) {
        return [];
    }

    const addresses = await lockAddresses([String(row.id)]);

    return addresses.map(address => ({
        address,
        heldLane: String(row.reply_lane),
        outcome: { outcome: 'error', error: reply.error },
    }));
}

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
export async function completeWithReplies(jobs, { lockAddresses, complete, setLastErrors, insert, newId }) {
    /** @type {Map<string, CompletionReply>} */
    const replyOf = new Map();

    for (const job of jobs) {
        if (job.reply) {
            replyOf.set(job.id, job.reply);
        }
    }

    const owned = jobs.filter(job => replyOf.has(job.id));
    const addresses = await lockAddresses({
        ids: owned.map(job => job.id),
        lockTokens: owned.map(job => job.lockToken),
    });
    const changed = await complete(jobs);
    /** @type {JobEnd[]} */
    const ends = addresses.flatMap((address) => {
        const reply = replyOf.get(address.jobId);

        return reply ? [{ address, heldLane: reply.heldLane, outcome: reply.outcome }] : [];
    });
    const invalid = ends.flatMap(({ address, outcome }) => (outcome.outcome === 'error'
        ? [{ id: address.jobId, errorJson: JSON.stringify(outcome.error) }]
        : []));

    if (invalid.length) {
        await setLastErrors(invalid);
    }

    return { changed, replies: await addReplies(ends, insert, newId) };
}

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
export async function forwardWithAddress(job, nextJob, steps) {
    const { lockOwned, lockAddresses, insert, moveAddress, beforeCommit } = steps;
    const heldLane = await lockOwned();

    if (heldLane === undefined) {
        return { owned: false };
    }

    if (heldLane === null) {
        const created = await insert(nextJob);

        beforeCommit();

        return { owned: true, created, moved: false, refused: null };
    }

    // The job's row is locked by this transaction: its address with it
    const [address = { jobId: job.id, found: false }] = await lockAddresses({ ids: [job.id] });

    if (!address.found) {
        const created = await insert(nextJob);

        await moveAddress(null);
        beforeCommit();

        return {
            owned: true,
            created,
            moved: true,
            refused: { replyLane: heldLane, error: new Error(`sqlane: the reply address of job "${job.id}" is missing`) },
        };
    }

    const created = await insert({
        ...nextJob,
        reply: {
            lane: address.replyLane,
            correlationJson: address.correlationJson,
            requestJobId: address.requestJobId,
            requestLane: address.requestLane,
            replyCount: address.replyCount,
            maxAttempts: address.maxAttempts,
            maxStalls: address.maxStalls,
            completedRetentionMs: address.completedRetentionMs,
            failedRetentionMs: address.failedRetentionMs,
        },
    });

    if (!created) {
        // Only by hand: the id is derived from this job, whose address has not moved
        throw new Error('forwardReply: the next job exists without this job\'s reply address');
    }

    await moveAddress(nextJob.id);
    beforeCommit();

    return { owned: true, created: true, moved: true, refused: null };
}
