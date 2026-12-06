export type SlotCandidate = {
    /**
     * The id of the schedule's row: `<lane>:<key>`.
     */
    id: string;
    lane: string;
    key: string;
    /**
     * The scheduled time.
     */
    slot: number;
    /**
     * The scheduled time plus the jitter offset.
     */
    due: number;
    /**
     * The scheduled time after it: the row's next once it is handled.
     */
    nextMs: number | null;
    /**
     * The due time of `nextMs`: the row's `fire_at`.
     */
    nextDueMs: number | null;
    catchUp: 'latest' | 'none';
    overlap: 'allow' | 'prevent';
    /**
     * The definition of this process: written when the row has
     * another hash.
     */
    copy: import('../schedule.js').ScheduleCopy;
    /**
     * The row is missing (after a recheck): insert it first, so this time fires.
     */
    insertMissing?: boolean;
    /**
     * A database-defined schedule: the payload of its row, read under its lock.
     */
    payloadJson?: string;
};
export type ScheduleRow = {
    id: string;
    lane: string;
    key: string;
    definedIn: 'code' | 'database';
    /**
     * The latest handled scheduled time.
     */
    lastSlotMs: number | null;
    createdAtMs: number;
    lastJobId: string | null;
    /**
     * Null: not paused.
     */
    pausedAtMs: number | null;
    definitionHash: string | null;
    nextMs: number | null;
    /**
     * Under the lock of a fire:
     * the coverage row of its scope, as stored; null: none.
     */
    coverage?: {
        coveredSinceMs: number;
        lastFiredMs: number | null;
    } | null;
};
export type DueRow = ScheduleRow & DefinitionColumns;
export type DefinitionColumns = {
    cron: string | null;
    timeZone: string | null;
    everyMs: number | null;
    everyFromMs: number | null;
    payloadJson: string | null;
    catchUp: 'latest' | 'none';
    overlap: 'allow' | 'prevent';
    jitterMs: number | null;
    offsetMs: number;
};
export type ClockSample = {
    dbNowMs: number;
    sentAt: number;
    receivedAt: number;
};
export type DecidedSlot = {
    id: string;
    lane: string;
    key: string;
    slot: number;
    late: boolean;
    /**
     * Not `deferred`.
     */
    outcome: import('../schedule_decision.js').Decision;
    /**
     * The job of the time: null unless added.
     */
    jobId: string | null;
    /**
     * The job was added by this fire: false when it existed already.
     */
    created: boolean;
};
export type FireResult = {
    /**
     * Null: no row came back from the lock pass.
     */
    clock: ClockSample | null;
    decided: DecidedSlot[];
    /**
     * The ids that another transaction holds, or whose row is missing.
     */
    busy: string[];
    /**
     * The ids whose due time is ahead of the database clock.
     */
    deferred: string[];
    /**
     * A
     * database-defined schedule whose job could not be built: its row waits for `retryDelayMs`, its time not handled.
     */
    failed?: {
        id: string;
        lane: string;
        key: string;
        slot: number;
        error: unknown;
    }[];
    /**
     * A database-defined schedule whose timing this version cannot read: not written.
     */
    unreadable?: string[];
    /**
     * The rows that the lock pass got.
     */
    locked?: number;
};
export type FireParams = {
    /**
     * Sorted by id, distinct.
     */
    candidates: SlotCandidate[];
    buildJob: (candidate: SlotCandidate, late: boolean) => import('../new_job.js').NewJob;
    /**
     * PostgreSQL NOTIFY.
     */
    notifyChannel: string | null;
    /**
     * The clock of the process, for the samples.
     */
    now: () => number;
    limits: import('../schedule_decision.js').DecisionLimits;
    /**
     * For tests.
     */
    hooks?: {
        afterLock?: () => Promise<void>;
        afterInsert?: () => Promise<void>;
    };
};
export type DatabaseFireParams = {
    lane: string;
    /**
     * The most rows of the pass.
     */
    limit: number;
    /**
     * Throws: the row waits, see `retryDelayMs`.
     */
    buildJob: (candidate: SlotCandidate, late: boolean) => NewJob;
    /**
     * The wait of a row whose job could not be built.
     */
    retryDelayMs: (id: string) => number;
    notifyChannel: string | null;
    now: () => number;
    limits: import('../schedule_decision.js').DecisionLimits;
    /**
     * For tests.
     */
    hooks?: {
        afterLock?: () => Promise<void>;
        afterInsert?: () => Promise<void>;
    };
};
export type RowWrite = {
    id: string;
    /**
     * The new latest handled time; null: keep it.
     */
    slot: number | null;
    nextMs: number | null;
    fireAtMs: number | null;
    /**
     * The new last job; null: keep it.
     */
    job: {
        id: string;
        late: boolean;
    } | null;
    /**
     * Null: keep the row's copy.
     */
    copy: import('../schedule.js').ScheduleCopy | null;
};
export type FireStatements = {
    /**
     * Inserts
     * the missing rows, created just before their time, sorted by id: an existing row stays.
     */
    insertMissing: (executor: Executor, p: string, candidates: SlotCandidate[]) => Promise<void>;
    /**
     * `FOR UPDATE SKIP
     * LOCKED`, in id order, with the coverage of each row's scope (not locked).
     */
    lockRows: (executor: Executor, p: string, ids: string[]) => Promise<LockedRows>;
    /**
     * The `<lane>:<key>` of the schedules with a pending, blocked or running
     * job.
     */
    findUnfinished: (executor: Executor, p: string, schedules: {
        lane: string;
        key: string;
    }[]) => Promise<Set<string>>;
    /**
     * All lanes in one call, with the rows of their unfinished jobs. The ids that it created.
     */
    insertJobs: (executor: Executor, p: string, jobs: NewJob[], options: InsertOptions) => Promise<Set<string>>;
    /**
     * Sorted by id.
     */
    updateRows: (executor: Executor, p: string, writes: RowWrite[]) => Promise<void>;
    /**
     * The due database-defined rows of a lane, the soonest first, `FOR UPDATE SKIP
     * LOCKED`, with the coverage of the lane's scope `''` (not locked).
     */
    lockDue?: (executor: Executor, p: string, lane: string, limit: number) => Promise<{
        dbNowMs: number | null;
        rows: DueRow[];
    }>;
};
export type Executor = import('../types.js').Executor;
export type NewJob = import('../new_job.js').NewJob;
export type InsertOptions = {
    enqueueToken: string;
    notifyChannel: string | null;
};
export type LockedRows = {
    dbNowMs: number | null;
    rows: ScheduleRow[];
};
/**
 * Locks the rows of the candidates, decides each time, inserts the jobs of the added times and writes the rows. Call
 * it in a queue transaction.
 * @param {import('../types.js').Executor} executor
 * @param {string} p The table prefix.
 * @param {FireStatements} statements
 * @param {FireParams} params
 * @returns {Promise<FireResult>}
 */
export declare function runFire(executor: import('../types.js').Executor, p: string, statements: FireStatements, params: FireParams): Promise<FireResult>;
/**
 * Fires the due database-defined schedules of a lane: locks its due rows (the soonest first, `SKIP LOCKED`), then
 * decides the latest due time of each, as `runFire` does for code-defined ones. The payload comes from the locked row:
 * a job never mixes two versions of a schedule. Call it in a queue transaction.
 * @param {import('../types.js').Executor} executor
 * @param {string} p
 * @param {FireStatements} statements With `lockDue`.
 * @param {DatabaseFireParams} params
 * @returns {Promise<FireResult>}
 */
export declare function runDatabaseFire(executor: import('../types.js').Executor, p: string, statements: FireStatements, params: DatabaseFireParams): Promise<FireResult>;
export type LockedState = {
    statements: FireStatements;
    clock: ClockSample | null;
    candidates: SlotCandidate[];
    rowsById: Map<string, ScheduleRow>;
    /**
     * Database: every decided time moves the row's next time (its `fire_at` would
     * stay due), and a job that cannot be built waits.
     */
    kind: 'code' | 'database';
    retryDelayMs: ((id: string) => number) | null;
};
