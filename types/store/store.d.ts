export type ProbeRow = {
    /**
     * A lane with pending jobs.
     */
    name: string;
    /**
     * Until its oldest pending job is due: 0 or less means due now.
     */
    delayMs: number;
};
export type GroupProbe = {
    name: string;
    /**
     * The pointer of the lane (fair_groups.js): the read starts after it. Null: at the
     * first group.
     */
    after: string | null;
    /**
     * At least this many due groups, the next ones after the pointer, or all if there are
     * fewer. Null: all.
     */
    most: number | null;
};
export type GroupProbeRow = {
    lane: string;
    /**
     * Null: the jobs without a group.
     */
    group: string | null;
    /**
     * Until its oldest pending job is due: 0 or less means due now.
     */
    delayMs: number;
};
export type Candidate = {
    id: string;
    lane: string;
    runAtMs: number;
};
export type FoundCandidates = {
    startable: Candidate[];
    full: Candidate[];
};
export type FoundCandidatesOf = FoundCandidates & {
    ratedLanes: string[];
};
export type ClaimedJob = {
    id: string;
    lane: string;
    /**
     * Its global limits, sorted by key.
     */
    limits: import('../concurrency_keys.js').GlobalLimit[];
    /**
     * Its global rate limits, sorted by key.
     */
    rateLimits: import('../rate_keys.js').GlobalRateLimit[];
    /**
     * The failed attempts so far.
     */
    attempts: number;
    maxAttempts: number;
    stalls: number;
    /**
     * Below `stalls`: its last stall was past its max, so its claim fails it, without its
     * limits and its rate limits.
     */
    maxStalls: number;
    enqueuedAt: Date;
    /**
     * Its due time, as stored: its place in line.
     */
    runAt: Date;
    /**
     * The database time of the claim, as stored in `started_at`; also the time of its new slots.
     */
    startedAt: Date;
    /**
     * Since it was due.
     */
    waitedMs: number;
    lockToken: string;
    /**
     * Its fair group; null: none.
     */
    fairGroup: string | null;
    /**
     * The lane of the reply address that it holds (`jobs.reply_lane`); null: none.
     */
    replyLane: string | null;
};
export type ClaimParams = {
    candidateIds: string[];
    /**
     * Due jobs with a full key: blocked, if a key is still full.
     */
    fullIds: string[];
    /**
     * Of this claim.
     */
    lockToken: string;
    /**
     * The process.
     */
    lockedBy: string;
    leaseMs: number;
    /**
     *     The jobs to take among the locked ones whose keys have room (in the order of run_at), given the held slots of
     *     their keys and the debts of their rate keys (µs, gcra.js): the free slots, fewer jobs on each key than its max,
     *     and the quota of each rate key, with the picked ones.
     */
    pick: (locked: ClaimedJob[], held: Map<string, number>, debts: Map<string, number>) => ClaimedJob[];
    /**
     * The candidates may have rate keys (their lanes are known to): PostgreSQL locks the
     * rows of the rate keys in the statement that locks the jobs. Without, a statement of its own, if they have some.
     */
    withRates?: boolean;
    /**
     * MySQL and MariaDB: the paused lanes of the last probe, for the
     * heads of the rate keys (`pausedFilter`). Set by the store.
     */
    pausedLanes?: readonly string[] | null;
};
export type RateWait = import('../gcra.js').RateWait;
export type RateUnblockWait = RateWait & {
    debtUs: number | null;
    left: boolean;
};
export type ClaimResult = {
    /**
     * The claimed jobs, in the order of run_at.
     */
    jobs: ClaimedJob[];
    /**
     * The keys on which the claim blocked jobs, of both kinds.
     */
    blockedKeys: string[];
    /**
     * The other concurrency keys of the blocked jobs that have room: for their next jobs.
     */
    roomKeys: string[];
    /**
     * The lanes of the blocked jobs.
     */
    blockedLanes: string[];
    /**
     * The rate keys on which the claim blocked the first jobs: when the oldest may start.
     */
    rateWaits: RateWait[];
};
export type DueRequest = {
    name: string;
    /**
     * At most this many of its jobs: the minimum of the rooms of its local limits and the
     * free slots, and of twice its share of them (`capToShares()`), at least one.
     */
    maxJobs: number;
    /**
     * Its jobs that run in this instance.
     */
    running: number;
    /**
     * Its fairShareWeight.
     */
    weight: number;
    /**
     * Its local limits, as indexes in `limitRooms`.
     */
    limits: number[];
    /**
     * Its place in the order of the ties.
     */
    tie: number;
    /**
     * A lane with fair groups: the groups to lock the
     * oldest due jobs of, in the order of `requestGroups` (fair_groups.js). Its rows rank in the order of `fill()` over
     * them, and the claim takes at most its `maxJobs`. Never empty.
     */
    groups?: import('../fair_groups.js').GroupRequest[];
};
export type ClaimDueParams = {
    requests: DueRequest[];
    /**
     * The free slots of each local limit.
     */
    limitRooms: number[];
    /**
     * The free slots of the instance for this claim.
     */
    free: number;
    /**
     * Of this claim.
     */
    lockToken: string;
    /**
     * The process.
     */
    lockedBy: string;
    leaseMs: number;
    /**
     * MySQL and MariaDB: the jobs to take among the locked
     * ones (in the order of run_at), by share. PostgreSQL makes the same choice in SQL.
     */
    choose: (locked: StartableJob[]) => StartableJob[];
};
export type TurnTaken = {
    view: import('../limit_turns.js').TurnView;
    jobs: StartableJob[];
    lost?: string[];
    partial?: string[];
    moved?: number;
    open?: string[];
};
export type TakeTurnParams = {
    lanes: readonly string[];
    /**
     * The keys whose rows are held, sorted.
     */
    keys: string[];
    /**
     * Of them: those whose missing row is created.
     */
    create: string[];
    /**
     * The jobs that may start.
     */
    want: number;
    /**
     * The last turn only moved jobs: read many groups.
     */
    wide: boolean;
    /**
     * Jobs that another transaction holds: read those after them.
     */
    passed: readonly string[];
    /**
     * PostgreSQL: the walk over the homes goes on after this one.
     */
    homesAfter?: string;
    /**
     * The
     * places
     * to read, by the last groups of the held keys.
     */
    placesOf: (rows: Map<string, import('../limit_turns.js').KeyRow>) => import('../limit_turns.js').PlaceRequest[];
    choose: (view: import('../limit_turns.js').TurnView) => {
        choice: import('../limit_turns.js').TurnChoice;
        waits: import('../limit_turns.js').LaneWait[];
    };
    lockToken: string;
    lockedBy: string;
    leaseMs: number;
    /**
     * MySQL and MariaDB: gets the jobs at the commit. What the
     * turn does after it (its moves) can fail, and the jobs run by then.
     */
    start?: (jobs: readonly StartableJob[]) => void;
};
export type StartableJob = ClaimedJob & {
    payload: {
        found: boolean;
        payload: unknown;
    };
};
export type ClaimDueResult = {
    /**
     * The claimed jobs, in the order of run_at.
     */
    jobs: StartableJob[];
    /**
     * The next due time of the requested lanes with pending jobs that the claim did not
     * take: zero or less, more of their jobs are due. It may give other lanes too. Null: the claim filled the free
     * process slots and did not read them.
     */
    next: ProbeRow[] | null;
    /**
     * PostgreSQL: the requested lanes with a locked row that the claim did not take, under
     * any cap. The runner replays the choice with them, to move the tie pointer as the choice did.
     */
    unpicked?: string[];
    /**
     * The requested lanes with a locked row with global limits (from its enqueue options):
     * not taken, they need the claim of lanes with global limits.
     */
    limited: string[];
    /**
     * PostgreSQL, a claim with grouped lanes: the groups of each
     * grouped lane with a locked row that the claim did not take. The runner replays the choice of its groups with
     * them, to move the pointer of the lane's groups.
     */
    leftGroups?: Map<string, (string | null)[]>;
};
export type OwnedJob = {
    id: string;
    lockToken: string;
};
export type ProgressItem = OwnedJob & {
    valueJson: string;
};
export type FinishedJob = OwnedJob & {
    limits?: readonly import('../concurrency_keys.js').GlobalLimit[];
    reply?: import('../reply_payload.js').CompletionReply | null;
};
export type FailedJob = {
    id: string;
    lane: string;
    /**
     * Null: its payload is missing.
     */
    payload: unknown;
    attempt: number;
    maxAttempts: number;
    error: import('../error_json.js').ErrorJson;
};
export type FailureJobBuilder = {
    /**
     * Its failure lane; null: none.
     */
    lane: string | null;
    /**
     * Its options from the definition of the
     * failure lane, else the defaults; no failure lane of its own.
     */
    build: (failed: FailedJob) => import('../new_job.js').NewJob;
};
export type FailureJobResult = {
    added: import('../new_job.js').NewJob;
} | {
    notAdded: unknown;
    failureLane: string;
};
export type StaleJobResult = {
    result: null;
} | {
    result: 'released';
    attempt: number;
    delayMs: number;
};
export type StallParams = {
    /**
     * How long the slots of the job linger.
     */
    leaseMs: number;
    /**
     * The delay of a first stall: `× 2^stalls` at the next ones, at most 1 hour.
     */
    stallDelayMs: number;
};
export type FailParams = {
    error: import('../error_json.js').ErrorJson;
    failureJob: FailureJobBuilder;
    /**
     * False: a job past its `maxStalls`, failed at its claim, without a run.
     */
    attemptUsed: boolean;
    /**
     * The error of the reply, for a run that
     * holds an address; null: none. The job replies only when it still holds an address in the database.
     */
    reply: {
        error: import('../error_json.js').ErrorJson;
    } | null;
};
export type FailResult = {
    /**
     * False: the lock token did not match; nothing written.
     */
    changed: boolean;
    failureResult: FailureJobResult | null;
    /**
     * Null: no reply (the job holds no
     * address, or `reply` was null).
     */
    replyResult: import('../reply_payload.js').ReplyWriteResult | null;
    /**
     * The job of a scheduled time: its schedule's failures in a row after it.
     * Null: another job, or its schedule has no row.
     */
    failedJobsInARow?: number | null;
    /**
     * The end of the job of a scheduled time was stored for the sweep.
     */
    endDeferred?: boolean;
};
export type LaneCounts = Omit<import('../types.js').LaneStats, 'pausedGlobally'>;
export type Store = StoreMethods & import('./pauses.js').PauseStore & {
    forgetPausedLanes: () => void;
};
export type StoreMethods = {
    /**
     * The next due time of each given lane with
     * pending jobs, not paused; null: of each lane. It may give other lanes too.
     */
    probe: (lanes: string[] | null) => Promise<ProbeRow[]>;
    /**
     * The next due groups of each given lane. Of
     * a lane with few due jobs, all of them, and the groups of its next jobs: without a due group, the lowest delay is
     * the next due time of the lane. No group twice. Needs `0011_fair_groups`.
     */
    probeGroups: (lanes: GroupProbe[]) => Promise<GroupProbeRow[]>;
    /**
     *     Of lanes with global limits: their oldest due jobs, at most 500 per lane. `ratedLanes`: the lanes that may have
     *     jobs with rate keys (`findCandidates` below); none: each search has the rate keys.
     */
    findCandidates: (limitsByLane: Map<string, number>, ratedLanes?: Set<string>) => Promise<FoundCandidates>;
    /**
     * In a queue transaction of its own.
     */
    claim: (params: ClaimParams) => Promise<ClaimResult>;
    /**
     * A turn of the lanes with fair groups and global
     * limits. With `keys`, in a transaction that holds their rows.
     */
    takeTurn: (params: TakeTurnParams) => Promise<TurnTaken>;
    /**
     * After a turn and the start of its jobs: moves the jobs that wait. `open`: of the lines that got jobs,
     * those whose key has room now.
     */
    moveJobs: (moves: import('../limit_turns.js').TurnChoice['moves']) => Promise<{
        moved: number;
        open: string[];
    }>;
    /**
     * PostgreSQL: after a turn, frees
     * the slots of chosen jobs that did not start.
     */
    freePartial: (ids: readonly string[], lockToken: string) => Promise<void>;
    /**
     *     PostgreSQL: the next keys with blocked jobs after a key, those with room. Others: none.
     */
    lookAtLines: (after: string, lanes: readonly string[]) => Promise<{
        room: string[];
        last: string | null;
        any: boolean;
    }>;
    /**
     * Finds, chooses by share, claims and reads
     * the due jobs of lanes without global limits, at once: one statement on PostgreSQL. It leaves the rows with
     * limits. A lane requested more than once counts once, by its first request.
     */
    claimDue: (params: ClaimDueParams) => Promise<ClaimDueResult>;
    /**
     * Makes the jobs blocked on the
     * concurrency keys pending
     * again, the oldest first, as many as each key has room for: their lanes. It leaves the rate keys.
     */
    unblock: (keys: string[], turnLanes?: string[]) => Promise<string[]>;
    /**
     * Makes the jobs blocked on the rate keys
     * pending again, the oldest first, as many as the quota of each key allows now (at most 500), after the debt of
     * `floors` at least (µs: the jobs that an earlier unblock made pending, not claimed yet). Their lanes; and, of each
     * key with blocked jobs, the time of its next unblock: when the oldest job left may start; with none left, a check
     * for a job blocked during the unblock (gcra.js, `nextUnblockMs`).
     */
    unblockRates: (keys: string[], floors?: Map<string, number>) => Promise<{
        lanes: string[];
        waits: RateUnblockWait[];
    }>;
    readPayloads: (ids: string[]) => Promise<Map<string, unknown>>;
    renewLeases: (jobs: OwnedJob[], leaseMs: number) => Promise<Set<string>>;
    markTimedOut: (job: OwnedJob) => Promise<boolean>;
    /**
     * In one
     * transaction (one statement on PostgreSQL, without replies): the jobs that it completed, and their replies.
     */
    completeJobs: (jobs: FinishedJob[]) => Promise<import('../reply_payload.js').CompleteResult>;
    retryJob: (job: OwnedJob, params: {
        delayMs: number;
        error: import('../error_json.js').ErrorJson;
    }) => Promise<boolean>;
    /**
     * With its failure job and its reply,
     * in one transaction.
     */
    failJob: (job: OwnedJob, params: FailParams) => Promise<FailResult>;
    /**
     * The next job of a run, and the run's
     * address moved to it, in a queue transaction of its own.
     */
    forwardJob: (job: OwnedJob, params: ForwardParams) => Promise<import('../reply_payload.js').ForwardResult>;
    /**
     * The latest progress of the runs: only for a job
     * that runs with the item's lock token. PostgreSQL: one statement on the pool; MySQL and MariaDB: a queue
     * transaction, one statement per 500 runs.
     */
    writeProgress: (items: ProgressItem[]) => Promise<void>;
    releaseJob: (job: OwnedJob, params: {
        delayMs: number;
        lingerMs: number;
    }) => Promise<boolean>;
    /**
     * The handler threw a
     * RateLimitedError on global rate keys of the job: their next start is `retryAfter` from now at the earliest, the
     * job is blocked on the first of them, without an attempt used; its slots are freed.
     */
    rateLimited: (job: OwnedJob, params: RateLimitedParams) => Promise<RateLimitedResult>;
    /**
     * One read, with no lock: the stale jobs (with
     * their fair group), and the parts of the sweep that have work.
     */
    findRecoveryWork: (limit: number) => Promise<RecoveryWork>;
    /**
     * One more stall: the job is
     * pending again, due after `stallDelayMs × 2^stalls` (at most 1 hour), its slots linger for one lease. Past its
     * `maxStalls`, it keeps its due time, so it is due at once, in its place in line: its next claim fails it.
     */
    recoverStaleJob: (id: string, params: StallParams) => Promise<StaleJobResult>;
    /**
     * Deletes the ended lingers and
     * the orphan slots, then unblocks the jobs blocked on keys with room, and on rate keys whose next start is due:
     * the `parts` only (default: all). No part: no transaction. A deadlock, a serialization failure or a 1020 runs it
     * again at once, up to 3 times.
     */
    sweepSlots: (limit: number, parts?: SweepParts) => Promise<SweepResult>;
    /**
     * Deletes a batch of rows of rate keys whose tat
     * passed: the same as no row. SKIP LOCKED.
     */
    deleteIdleRateKeys: (limit: number) => Promise<number>;
    deleteExpiredJobs: (limit: number) => Promise<number>;
    /**
     * Folds the ends of jobs of scheduled
     * times stored for the sweep into their schedules (store/schedule_ends.js), at most `limit` schedules after
     * `after`, in a queue transaction.
     */
    foldEnds: (limit: number, after: {
        lane: string;
        key: string;
    } | null) => Promise<{
        folded: number;
        waiting: number;
        last: {
            lane: string;
            key: string;
        } | null;
    }>;
    /**
     * Deletes stored ends of removed or moved schedules,
     * a day old, in a queue transaction of its own.
     */
    deleteOrphanEnds: (limit: number) => Promise<number>;
    /**
     * For drain({ includeDelayed }).
     */
    makeDue: (lanes: string[]) => Promise<void>;
    /**
     * The counts of each lane with jobs.
     */
    getStats: () => Promise<LaneCounts[]>;
    /**
     * A plain read, no lock.
     */
    getJob: (id: string) => Promise<import('../types.js').JobRecord | null>;
    /**
     * A plain read, no lock.
     */
    listJobs: (params: import('./job_reads.js').ListParams) => Promise<{
        jobs: import('../types.js').JobRecord[];
        last: {
            enqueuedAtMs: number;
            id: string;
        } | null;
    }>;
    /**
     * One statement on the queue's pool, no lock.
     */
    keyStats: (params: import('./key_stats.js').KeyStatsParams) => Promise<import('../types.js').JobKeyStatsResult>;
    /**
     * One statement on the queue's pool, no
     * lock. Needs `0011_fair_groups`.
     */
    fairGroupStats: (params: import('./group_stats.js').FairGroupStatsParams) => Promise<import('../types.js').LaneFairGroupStatsResult>;
    /**
     * Reads the rows, inserts the missing ones, writes the definition
     * copies that differ, inserts the missing coverage rows: 3 or 4 statements per 500.
     */
    registerSchedules: (entries: import('../schedule.js').ScheduleEntry[], now: () => number) => Promise<ScheduleRead>;
    /**
     * A plain read, no lock.
     */
    readSchedules: (ids: string[], now: () => number) => Promise<ScheduleRead>;
    /**
     * A plain read, no lock.
     */
    getSchedule: (schedule: {
        lane: string;
        key: string;
    }) => Promise<import('../types.js').ScheduleRecord | null>;
    /**
     * A plain read, no lock.
     */
    listSchedules: (params: import('./schedule_reads.js').ListSchedulesParams) => Promise<import('./schedule_reads.js').SchedulesPage>;
    /**
     * In a queue transaction of its own: SKIP LOCKED.
     */
    stampCoverage: (scopes: {
        lane: string;
        scope: string;
    }[], limits: {
        gapMs: number;
        minAgeMs: number;
    }) => Promise<void>;
    /**
     * In a queue transaction of its own.
     */
    fireSlots: (params: import('./fire_slots.js').FireParams) => Promise<import('./fire_slots.js').FireResult>;
    /**
     * One
     * statement on the queue's pool, no lock: the soonest `fire_at` of the database-defined schedules of each lane
     * that has one. MariaDB: one statement per 500 lanes.
     */
    readDatabaseLanes: (lanes: string[]) => Promise<{
        dbNowMs: number | null;
        lanes: {
            lane: string;
            fireAtMs: number;
        }[];
    }>;
    /**
     *     One statement on the queue's pool, no lock, no list: the same, for every lane that has one, of this runner or
     *     not. Null when they are more than the cap of `handled` lanes: H/4 on PostgreSQL (the lanes with
     *     database-defined rows, paused or not), 4·H on MySQL and MariaDB, rounded down to a power of two, 16 or more.
     */
    readAllDatabaseLanes: (handled: number) => Promise<{
        dbNowMs: number | null;
        lanes: {
            lane: string;
            fireAtMs: number;
        }[];
    } | null>;
    /**
     * The coverage of the scope `''` of
     * lanes, in a queue transaction of its own: inserts the missing rows of `insert`, stamps `stamp` (SKIP LOCKED). A
     * coverage that starts (again) starts at `since` of its lane (database time), not after now.
     */
    coverLanes: (lanes: {
        insert: string[];
        stamp: string[];
        since?: Map<string, number>;
    }, limits: {
        gapMs: number;
        minAgeMs: number;
    }) => Promise<void>;
    /**
     * In a queue transaction of its own.
     */
    fireDatabaseSlots: (params: import('./fire_slots.js').DatabaseFireParams) => Promise<import('./fire_slots.js').FireResult>;
    /**
     * In the transaction of the
     * executor.
     */
    writeSchedules: (executor: import('../types.js').Executor, call: import('./schedule_writes.js').WriteCall) => ReturnType<typeof import('./schedule_writes.js').runScheduleWrite>;
};
export type ScheduleRead = {
    clock: import('./fire_slots.js').ClockSample;
    rows: import('./fire_slots.js').ScheduleRow[];
};
export type ForwardParams = {
    /**
     * Without `reply`: the address of the job, if it holds one.
     */
    nextJob: import('../new_job.js').NewJob;
    /**
     * Throws to roll back: the run's signal aborted.
     */
    beforeCommit: () => void;
};
export type RateLimitedParams = {
    /**
     * Rate keys of the job, sorted by key.
     */
    limits: import('../rate_keys.js').GlobalRateLimit[];
    retryAfterMs: number;
    error: import('../error_json.js').ErrorJson;
};
export type RateLimitedResult = {
    /**
     * False: the lease was lost; nothing changed.
     */
    changed: boolean;
    /**
     * The time until the job may start on the key that it is blocked on.
     */
    delayMs: number;
};
export type SweepParts = {
    /**
     * Ended lingers.
     */
    lingers: boolean;
    /**
     * Slots without their running job.
     */
    orphans: boolean;
    /**
     * Jobs blocked on a key: concurrency or rate.
     */
    blocked: boolean;
};
export type RecoveryWork = SweepParts & {
    stale: {
        id: string;
        lane: string;
        fairGroup: string | null;
    }[];
    idleRateKeys: boolean;
    jobEnds: boolean;
};
export type SweepResult = {
    lingers: number;
    orphans: number;
    /**
     * The lanes of the jobs that it unblocked.
     */
    unblocked: number;
    /**
     * The rate keys whose due jobs it unblocked, and that have blocked jobs left: their
     * timer was lost (a process stopped), so the sweeping process takes it over.
     */
    rateWaits: RateWait[];
};
/**
 * The work of a stall recovery, as one read found it.
 * @typedef {SweepParts & { stale: { id: string, lane: string, fairGroup: string | null }[], idleRateKeys: boolean,
 *     jobEnds: boolean }} RecoveryWork stale: the running jobs whose lease ended, the oldest first. idleRateKeys: rows
 *     of rate keys whose tat passed. jobEnds: ends of jobs of scheduled times stored for the sweep.
 */
/**
 * @typedef {object} SweepResult
 * @property {number} lingers
 * @property {number} orphans
 * @property {number} unblocked The lanes of the jobs that it unblocked.
 * @property {RateWait[]} rateWaits The rate keys whose due jobs it unblocked, and that have blocked jobs left: their
 *     timer was lost (a process stopped), so the sweeping process takes it over.
 */
/**
 * @param {import('../types.js').Adapter<any>} adapter
 * @param {string} tablePrefix Checked.
 * @param {import('../types.js').Logger} [logger]
 * @param {{ pausedSeenMs?: number, tableSizeCheckMs?: number }} [options] `pausedSeenMs`: how long the paused lanes of
 *     a probe stand for the reads of the blocked jobs (MySQL and MariaDB). Default: 5 s, the default poll interval.
 *     `tableSizeCheckMs`: PostgreSQL, how often at most the size of the jobs table is read, for the plans of the
 *     worker's statements (`sizeBandedPlans`). Default: 1 s.
 * @returns {Store}
 */
export declare function createStore(adapter: import('../types.js').Adapter<any>, tablePrefix: string, logger?: import('../types.js').Logger, { pausedSeenMs, tableSizeCheckMs, }?: {
    pausedSeenMs?: number;
    tableSizeCheckMs?: number;
}): Store;
