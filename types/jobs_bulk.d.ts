export type JobStatus = import('./types.js').JobStatus;
export type BulkIgnoredJob = import('./types.js').BulkIgnoredJob;
export type BulkResult = import('./types.js').BulkResult;
export type Executor = import('./types.js').Executor;
export type Operation = 'retry' | 'rerun' | 'cancel' | 'remove';
/** @typedef {import('./types.js').JobStatus} JobStatus */
/** @typedef {import('./types.js').BulkIgnoredJob} BulkIgnoredJob */
/** @typedef {import('./types.js').BulkResult} BulkResult */
/** @typedef {import('./types.js').Executor} Executor */
/** @typedef {'retry' | 'rerun' | 'cancel' | 'remove'} Operation */
/** @type {Record<Operation, readonly JobStatus[]>} The statuses that each operation changes, and its default */
export declare const ACCEPTED: Record<Operation, readonly JobStatus[]>;
export type BulkCall = {
    /**
     * The distinct ids, in the order of their first appearance. Null: a filter.
     */
    ids: string[] | null;
    filter: import('./store/job_writes.js').Filter | null;
    mode: 'atomic' | 'batches';
    strict: boolean;
    includeAffectedJobIds: boolean;
    budget: 'reset' | 'one_more';
    connection: unknown;
};
/**
 * The arguments of a call, checked.
 * @typedef {object} BulkCall
 * @property {string[] | null} ids The distinct ids, in the order of their first appearance. Null: a filter.
 * @property {import('./store/job_writes.js').Filter | null} filter
 * @property {'atomic' | 'batches'} mode
 * @property {boolean} strict
 * @property {boolean} includeAffectedJobIds
 * @property {'reset' | 'one_more'} budget
 * @property {unknown} connection
 */
/**
 * @param {Operation} operation
 * @param {unknown} params `{ connection, jobIds | matching, ... }`, or `{ mode: 'batches', matching, ... }`.
 * @param {number} [extra] The count of the arguments after the params: the (selector, options) form of 10.x.
 * @returns {BulkCall}
 * @throws {InvalidOptionsError}
 */
export declare function checkBulk(operation: Operation, params: unknown, extra?: number): BulkCall;
export type RefusedReply = {
    jobId: string;
    lane: string;
    /**
     * As on `cancelled`: the attempt that the job would have run next.
     */
    attempt: number;
    fairGroup: string | null;
    replyLane: string;
    error: unknown;
};
export type Outcome = {
    count: number;
    /**
     * The changed ids.
     */
    ids: string[];
    ignored: BulkIgnoredJob[];
    cancelled: {
        id: string;
        lane: string;
        attempts: number;
    }[];
    /**
     * The lanes of the retried or rerun jobs, and of the reply jobs added.
     */
    lanes: string[];
    /**
     * The concurrency keys of the pending jobs cancelled or removed.
     */
    keys: string[];
    refused: RefusedReply[];
};
export type BulkDeps = {
    store: import('./store/store.js').Store;
    adapter: import('./types.js').Adapter<any>;
    tablePrefix: string;
    wakeFor: (lane: string, committed: boolean) => void;
    /**
     * Never rejects.
     */
    unblockKeys: (keys: string[]) => Promise<void>;
    emit: (event: import('./types.js').EmittedEvent) => void;
    reportError: (operation: string, error: unknown) => void;
    logger: import('./types.js').Logger | undefined;
    notifyChannel: string | null;
};
/**
 * A reply that the database refused, for its events.
 * @typedef {object} RefusedReply
 * @property {string} jobId
 * @property {string} lane
 * @property {number} attempt As on `cancelled`: the attempt that the job would have run next.
 * @property {string | null} fairGroup
 * @property {string} replyLane
 * @property {unknown} error
 */
/**
 * What a transaction changed, for the result and for the work after its commit.
 * @typedef {object} Outcome
 * @property {number} count
 * @property {string[]} ids The changed ids.
 * @property {BulkIgnoredJob[]} ignored
 * @property {{ id: string, lane: string, attempts: number }[]} cancelled
 * @property {string[]} lanes The lanes of the retried or rerun jobs, and of the reply jobs added.
 * @property {string[]} keys The concurrency keys of the pending jobs cancelled or removed.
 * @property {RefusedReply[]} refused
 */
/**
 * @typedef {object} BulkDeps
 * @property {import('./store/store.js').Store} store
 * @property {import('./types.js').Adapter<any>} adapter
 * @property {string} tablePrefix
 * @property {(lane: string, committed: boolean) => void} wakeFor
 * @property {(keys: string[]) => Promise<void>} unblockKeys Never rejects.
 * @property {(event: import('./types.js').EmittedEvent) => void} emit
 * @property {(operation: string, error: unknown) => void} reportError
 * @property {import('./types.js').Logger | undefined} logger
 * @property {string | null} notifyChannel
 */
/**
 * @param {BulkDeps} deps
 * @returns {(operation: Operation, params: unknown, extra: number) => Promise<BulkResult>}
 */
export declare function createBulk({ adapter, tablePrefix: p, wakeFor, unblockKeys, emit, reportError, logger, notifyChannel, }: BulkDeps): (operation: Operation, params: unknown, extra: number) => Promise<BulkResult>;
