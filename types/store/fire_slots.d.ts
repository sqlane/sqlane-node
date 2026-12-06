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
    /**
     * The last resume: no scheduled time at or before it fires.
     */
    resumedAtMs: number | null;
    /**
     * Its labels, as stored; null: none.
     */
    labelsJson: string | null;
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
    /**
     * Its firing problem, as
     * stored; null: none.
     */
    problem?: {
        reason: string;
        sinceMs: number | null;
        tries: number;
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
     * A schedule whose job sqlane refused (buildJob threw): its time not handled, its row
     * keeps its next and due times and records the firing problem `job_not_added`.
     */
    failed?: NotAdded[];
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
     * Throws: the time is not handled (`failed`).
     */
    buildJob: (candidate: SlotCandidate, late: boolean) => NewJob;
    /**
     * Ids of rows not to lock: their job could not be built here, and this
     * process waits before it tries again. The other runners still fire them.
     */
    exclude?: readonly string[];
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
     * The new last job (its end not known yet); null: keep it.
     */
    job: {
        id: string;
        late: boolean;
    } | null;
    /**
     * Keep `next_scheduled_at` and `fire_at` (`nextMs` and `fireAtMs` are ignored).
     */
    keepTimes?: boolean;
    /**
     * The firing problem `job_not_added` to record.
     */
    problem?: ProblemWrite | null;
    /**
     * Clear the row's firing problem: the write handles the time.
     */
    clearProblem?: boolean;
    /**
     * Null: keep the row's copy.
     */
    copy: import('../schedule.js').ScheduleCopy | null;
    /**
     * With a copy: the row had labels or gets some, its label rows are rebuilt.
     */
    labeled?: boolean;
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
     * The due database-defined rows of a lane, the
     * soonest first, `FOR UPDATE SKIP LOCKED`, but those of `exclude`, with the coverage of the lane's scope `''` (not
     * locked).
     */
    lockDue?: (executor: Executor, p: string, lane: string, options: {
        limit: number;
        exclude: readonly string[];
    }) => Promise<{
        dbNowMs: number | null;
        rows: DueRow[];
    }>;
};
export type NotAdded = {
    id: string;
    lane: string;
    key: string;
    slot: number;
    error: unknown;
    /**
     * Across the runners, as the row counts them.
     */
    failedTriesInARow: number;
};
export type ProblemWrite = {
    sinceMs: number;
    scheduledAtMs: number;
    tries: number;
    errorJson: string;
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
 * A scheduled time that a process tries.
 * @typedef {object} SlotCandidate
 * @property {string} id The id of the schedule's row: `<lane>:<key>`.
 * @property {string} lane
 * @property {string} key
 * @property {number} slot The scheduled time.
 * @property {number} due The scheduled time plus the jitter offset.
 * @property {number | null} nextMs The scheduled time after it: the row's next once it is handled.
 * @property {number | null} nextDueMs The due time of `nextMs`: the row's `fire_at`.
 * @property {'latest' | 'none'} catchUp
 * @property {'allow' | 'prevent'} overlap
 * @property {import('../schedule.js').ScheduleCopy} copy The definition of this process: written when the row has
 *     another hash.
 * @property {boolean} [insertMissing] The row is missing (after a recheck): insert it first, so this time fires.
 * @property {string} [payloadJson] A database-defined schedule: the payload of its row, read under its lock.
 */
/**
 * The row of a schedule.
 * @typedef {object} ScheduleRow
 * @property {string} id
 * @property {string} lane
 * @property {string} key
 * @property {'code' | 'database'} definedIn
 * @property {number | null} lastSlotMs The latest handled scheduled time.
 * @property {number} createdAtMs
 * @property {string | null} lastJobId
 * @property {number | null} pausedAtMs Null: not paused.
 * @property {number | null} resumedAtMs The last resume: no scheduled time at or before it fires.
 * @property {string | null} labelsJson Its labels, as stored; null: none.
 * @property {string | null} definitionHash
 * @property {number | null} nextMs
 * @property {{ coveredSinceMs: number, lastFiredMs: number | null } | null} [coverage] Under the lock of a fire:
 *     the coverage row of its scope, as stored; null: none.
 * @property {{ reason: string, sinceMs: number | null, tries: number } | null} [problem] Its firing problem, as
 *     stored; null: none.
 */
/**
 * The row of a database-defined schedule, due, as the fire of its lane locks it: with its definition.
 * @typedef {ScheduleRow & DefinitionColumns} DueRow
 */
/**
 * @typedef {object} DefinitionColumns
 * @property {string | null} cron
 * @property {string | null} timeZone
 * @property {number | null} everyMs
 * @property {number | null} everyFromMs
 * @property {string | null} payloadJson
 * @property {'latest' | 'none'} catchUp
 * @property {'allow' | 'prevent'} overlap
 * @property {number | null} jitterMs
 * @property {number} offsetMs
 */
/**
 * A sample of the database clock: the local time before and after the statement that read it.
 * @typedef {object} ClockSample
 * @property {number} dbNowMs
 * @property {number} sentAt
 * @property {number} receivedAt
 */
/**
 * @typedef {object} DecidedSlot
 * @property {string} id
 * @property {string} lane
 * @property {string} key
 * @property {number} slot
 * @property {boolean} late
 * @property {import('../schedule_decision.js').Decision} outcome Not `deferred`.
 * @property {string | null} jobId The job of the time: null unless added.
 * @property {boolean} created The job was added by this fire: false when it existed already.
 */
/**
 * @typedef {object} FireResult
 * @property {ClockSample | null} clock Null: no row came back from the lock pass.
 * @property {DecidedSlot[]} decided
 * @property {string[]} busy The ids that another transaction holds, or whose row is missing.
 * @property {string[]} deferred The ids whose due time is ahead of the database clock.
 * @property {NotAdded[]} [failed] A schedule whose job sqlane refused (buildJob threw): its time not handled, its row
 *     keeps its next and due times and records the firing problem `job_not_added`.
 * @property {string[]} [unreadable] A database-defined schedule whose timing this version cannot read: not written.
 * @property {number} [locked] The rows that the lock pass got.
 */
/**
 * @typedef {object} FireParams
 * @property {SlotCandidate[]} candidates Sorted by id, distinct.
 * @property {(candidate: SlotCandidate, late: boolean) => import('../new_job.js').NewJob} buildJob
 * @property {string | null} notifyChannel PostgreSQL NOTIFY.
 * @property {() => number} now The clock of the process, for the samples.
 * @property {import('../schedule_decision.js').DecisionLimits} limits
 * @property {{ afterLock?: () => Promise<void>, afterInsert?: () => Promise<void> }} [hooks] For tests.
 */
/**
 * @typedef {object} DatabaseFireParams
 * @property {string} lane
 * @property {number} limit The most rows of the pass.
 * @property {(candidate: SlotCandidate, late: boolean) => NewJob} buildJob Throws: the time is not handled (`failed`).
 * @property {readonly string[]} [exclude] Ids of rows not to lock: their job could not be built here, and this
 *     process waits before it tries again. The other runners still fire them.
 * @property {string | null} notifyChannel
 * @property {() => number} now
 * @property {import('../schedule_decision.js').DecisionLimits} limits
 * @property {{ afterLock?: () => Promise<void>, afterInsert?: () => Promise<void> }} [hooks] For tests.
 */
/**
 * The writes to a row after a decision.
 * @typedef {object} RowWrite
 * @property {string} id
 * @property {number | null} slot The new latest handled time; null: keep it.
 * @property {number | null} nextMs
 * @property {number | null} fireAtMs
 * @property {{ id: string, late: boolean } | null} job The new last job (its end not known yet); null: keep it.
 * @property {boolean} [keepTimes] Keep `next_scheduled_at` and `fire_at` (`nextMs` and `fireAtMs` are ignored).
 * @property {ProblemWrite | null} [problem] The firing problem `job_not_added` to record.
 * @property {boolean} [clearProblem] Clear the row's firing problem: the write handles the time.
 * @property {import('../schedule.js').ScheduleCopy | null} copy Null: keep the row's copy.
 * @property {boolean} [labeled] With a copy: the row had labels or gets some, its label rows are rebuilt.
 */
/**
 * The SQL of a dialect.
 * @typedef {object} FireStatements
 * @property {(executor: Executor, p: string, candidates: SlotCandidate[]) => Promise<void>} insertMissing Inserts
 *     the missing rows, created just before their time, sorted by id: an existing row stays.
 * @property {(executor: Executor, p: string, ids: string[]) => Promise<LockedRows>} lockRows `FOR UPDATE SKIP
 *     LOCKED`, in id order, with the coverage of each row's scope (not locked).
 * @property {(executor: Executor, p: string, schedules: { lane: string, key: string }[])
 *     => Promise<Set<string>>} findUnfinished The `<lane>:<key>` of the schedules with a pending, blocked or running
 *     job.
 * @property {(executor: Executor, p: string, jobs: NewJob[], options: InsertOptions) => Promise<Set<string>>}
 *     insertJobs All lanes in one call, with the rows of their unfinished jobs. The ids that it created.
 * @property {(executor: Executor, p: string, writes: RowWrite[]) => Promise<void>} updateRows Sorted by id.
 * @property {(executor: Executor, p: string, lane: string, options: { limit: number, exclude: readonly string[] })
 *     => Promise<{ dbNowMs: number | null, rows: DueRow[] }>} [lockDue] The due database-defined rows of a lane, the
 *     soonest first, `FOR UPDATE SKIP LOCKED`, but those of `exclude`, with the coverage of the lane's scope `''` (not
 *     locked).
 */
/**
 * A scheduled time whose job sqlane refused.
 * @typedef {object} NotAdded
 * @property {string} id
 * @property {string} lane
 * @property {string} key
 * @property {number} slot
 * @property {unknown} error
 * @property {number} failedTriesInARow Across the runners, as the row counts them.
 */
/**
 * The firing problem `job_not_added`, as a fire writes it.
 * @typedef {object} ProblemWrite
 * @property {number} sinceMs
 * @property {number} scheduledAtMs
 * @property {number} tries
 * @property {string} errorJson
 */
/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {import('../new_job.js').NewJob} NewJob */
/** @typedef {{ enqueueToken: string, notifyChannel: string | null }} InsertOptions */
/** @typedef {{ dbNowMs: number | null, rows: ScheduleRow[] }} LockedRows */
/**
 * The floor of a row: its scheduled times at or before it never fire. The latest handled time, else the creation; a
 * later resume (no backlog).
 * @param {Pick<ScheduleRow, 'lastSlotMs' | 'createdAtMs' | 'resumedAtMs'>} row
 * @returns {number}
 */
export declare function floorOf(row: Pick<ScheduleRow, 'lastSlotMs' | 'createdAtMs' | 'resumedAtMs'>): number;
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
     * stay due).
     */
    kind: 'code' | 'database';
};
