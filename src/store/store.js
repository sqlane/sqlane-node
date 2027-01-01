// The store: the SQL of one dialect, bound to an adapter and a table prefix.
import { readFairGroupStats } from './group_stats.js';
import { shownLaneCounts } from './shown_status.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { getJob, listJobs } from './job_reads.js';
import { getSchedule, listSchedules } from './schedule_reads.js';
import { deleteOrphanEnds, foldEnds } from './schedule_ends.js';
import { keyStats } from './key_stats.js';
import * as mariadbFinal from './mariadb_final.js';
import * as mariadbProgress from './mariadb_progress.js';
import * as mariadbSchedules from './mariadb_schedules.js';
import { MARIADB } from './mariadb_turns.js';
import * as mariadbWorker from './mariadb_worker.js';
import * as mysqlFinal from './mysql_final.js';
import * as mysqlProgress from './mysql_progress.js';
import * as mysqlScheduleWrites from './mysql_schedule_writes.js';
import * as mysqlTurns from './mysql_turns.js';
import * as mysqlSchedules from './mysql_schedules.js';
import * as mysqlWorker from './mysql_worker.js';
import * as postgresFinal from './postgres_final.js';
import * as postgresProgress from './postgres_progress.js';
import * as postgresScheduleWrites from './postgres_schedule_writes.js';
import * as postgresSchedules from './postgres_schedules.js';
import * as postgresTurns from './postgres_turns.js';
import * as postgresWorker from './postgres_worker.js';
import { createPauseStore } from './pauses.js';
import { keptJobs } from '../limit_turns.js';
import { isRateKey } from '../rate_keys.js';
import { SchemaNotReadyError } from '../errors.js';
import { NEEDS_LIMIT_TURNS } from '../schema_error.js';
import { isMissingIndexError, isMissingTableError, isQuickRetryError, isUnknownSystemVariableError } from '../transient_error.js';

/**
 * A sweep of the slots that fails with a deadlock-like error runs again at once this many times, after 5 to 30 ms, as a
 * turn of the dispatcher; then it rejects
 */
const MAX_SWEEP_RETRIES = 3;
const SWEEP_RETRY_MIN_MS = 5;
const SWEEP_RETRY_JITTER_MS = 25;
/** @type {SweepParts} */
const ALL_SWEEP_PARTS = { lingers: true, orphans: true, blocked: true };
/** PostgreSQL: how often at most the store reads the size of the jobs table, for `sizeBandedPlans` */
const TABLE_SIZE_CHECK_MS = 1000;
/** PostgreSQL: the ratio of the sizes of the jobs table from one band to the next, for `sizeBandedPlans` */
const TABLE_SIZE_BAND_RATIO = 4;
/** The page of a PostgreSQL table (the default block size) */
const PAGE_BYTES = 8192;

/**
 * PostgreSQL: the statements of the worker on the jobs, prepared anew for each size band of the jobs table (×4 its
 * pages): their SQL text ends with a comment of the band, so an adapter that prepares statements (by name in pg, by
 * text in postgres.js) prepares a new one once the table moved to another band, and PostgreSQL plans it for the table
 * as it is then. A prepared statement keeps the generic plan that it made at its sixth run, until an analyze or vacuum
 * of the table: made on a small table (a queue that drained, a new one), it reads the jobs by a sequential scan or a
 * hash join, and keeps doing so when the table holds a backlog. A claim of a backlog then took tens of milliseconds, a
 * probe of all lanes seconds, and the backlog grew. The planner reads the size of a table (its pages) at each planning,
 * so the plans of the new band fit the backlog, analyzed or not. Planning each run instead (unnamed statements) cost
 * 2× the CPU of PostgreSQL at 1000 jobs/s: a claim plans in 0.3–0.5 ms, and runs in 0.1–0.3 ms.
 *
 * The size is read (`pg_relation_size`, no read of the table) by the first statement after `checkMs` once a statement
 * returned or changed rows since the last read, on its own executor, before it runs: a transaction reads it in itself,
 * not on another connection of the pool. An idle runner (its probes find no job) reads it never: no statement more per
 * poll. A backlog wakes it: its first probe runs by the plan of the band known so far, the next statement reads the
 * size. Until a first read, band 0: a prepared statement runs by custom plans for its first five runs, so a runner that
 * starts on a backlog reads the size before a generic plan of band 0 is made. A statement that runs while another one
 * reads it takes the band known so far. Each connection keeps the statements of each band that it ran: a few bands, as
 * the table grows by ×4 from one to the next.
 * @param {string} p The table prefix, checked.
 * @param {number} checkMs
 * @returns {(executor: import('../types.js').Executor) => import('../types.js').Executor}
 */
function sizeBandedPlans(p, checkMs) {
    let band = 0;
    let checkedAt = -Infinity;
    let checking = false;
    /** A statement returned or changed rows since the last read of the size */
    let active = false;

    /**
     * @param {import('../types.js').Executor} executor
     * @param {string} sql
     * @returns {Promise<string>} The SQL with the comment of the band.
     */
    const banded = async (executor, sql) => {
        if (active && !checking && Date.now() - checkedAt >= checkMs) {
            checking = true;

            try {
                const [row] = await executor.query(`SELECT pg_relation_size('${p}jobs') AS bytes`, []);
                const pages = Number(row?.bytes ?? 0) / PAGE_BYTES;

                band = Math.floor(Math.log(pages + 1) / Math.log(TABLE_SIZE_BAND_RATIO));
                checkedAt = Date.now();
                active = false;
            } finally {
                checking = false;
            }
        }

        return `${sql}\n/* sqlane: planned at size band ${band} of the jobs table */`;
    };

    return executor => ({
        ...executor,
        query: async (sql, params) => {
            const rows = await executor.query(await banded(executor, sql), params);

            active ||= rows.length > 0;

            return rows;
        },
        run: async (sql, params) => {
            const changed = await executor.run(await banded(executor, sql), params);

            active ||= changed > 0;

            return changed;
        },
    });
}

/**
 * @typedef {object} ProbeRow
 * @property {string} name A lane with pending jobs.
 * @property {number} delayMs Until its oldest pending job is due: 0 or less means due now.
 */

/**
 * A lane with fair groups whose due groups a claim needs.
 * @typedef {object} GroupProbe
 * @property {string} name
 * @property {string | null} after The pointer of the lane (fair_groups.js): the read starts after it. Null: at the
 *     first group.
 * @property {number | null} most At least this many due groups, the next ones after the pointer, or all if there are
 *     fewer. Null: all.
 */

/**
 * A fair group of a lane with pending jobs, by `probeGroups`.
 * @typedef {object} GroupProbeRow
 * @property {string} lane
 * @property {string | null} group Null: the jobs without a group.
 * @property {number} delayMs Until its oldest pending job is due: 0 or less means due now.
 */

/**
 * @typedef {object} Candidate
 * @property {string} id
 * @property {string} lane
 * @property {number} runAtMs
 */

/**
 * The due jobs of lanes with global limits: those whose keys have room, at most the asked number per lane, and those
 * with a full key, which a claim blocks. A rate key is full for the jobs that its quota does not allow, after the older
 * jobs of the search, and for the jobs behind an older job blocked on it.
 * @typedef {{ startable: Candidate[], full: Candidate[] }} FoundCandidates
 */

/**
 * The candidates of a search, with the lanes of the returned jobs that have rate keys when it left them out.
 * @typedef {FoundCandidates & { ratedLanes: string[] }} FoundCandidatesOf
 */

/**
 * A job that a claim locked, and then claimed: it runs.
 * @typedef {object} ClaimedJob
 * @property {string} id
 * @property {string} lane
 * @property {import('../concurrency_keys.js').GlobalLimit[]} limits Its global limits, sorted by key.
 * @property {import('../rate_keys.js').GlobalRateLimit[]} rateLimits Its global rate limits, sorted by key.
 * @property {number} attempts The failed attempts so far.
 * @property {number} maxAttempts
 * @property {number} stalls
 * @property {number} maxStalls Below `stalls`: its last stall was past its max, so its claim fails it, without its
 *     limits and its rate limits.
 * @property {Date} enqueuedAt
 * @property {Date} runAt Its due time, as stored: its place in line.
 * @property {Date} startedAt The database time of the claim, as stored in `started_at`; also the time of its new slots.
 * @property {number} waitedMs Since it was due.
 * @property {string} lockToken
 * @property {string | null} fairGroup Its fair group; null: none.
 * @property {string | null} replyLane The lane of the reply address that it holds (`jobs.reply_lane`); null: none.
 */

/**
 * @typedef {object} ClaimParams
 * @property {string[]} candidateIds
 * @property {string[]} fullIds Due jobs with a full key: blocked, if a key is still full.
 * @property {string} lockToken Of this claim.
 * @property {string} lockedBy The process.
 * @property {number} leaseMs
 * @property {(locked: ClaimedJob[], held: Map<string, number>, debts: Map<string, number>) => ClaimedJob[]} pick
 *     The jobs to take among the locked ones whose keys have room (in the order of run_at), given the held slots of
 *     their keys and the debts of their rate keys (µs, gcra.js): the free slots, fewer jobs on each key than its max,
 *     and the quota of each rate key, with the picked ones.
 * @property {boolean} [withRates] The candidates may have rate keys (their lanes are known to): PostgreSQL locks the
 *     rows of the rate keys in the statement that locks the jobs. Without, a statement of its own, if they have some.
 * @property {readonly string[] | null} [pausedLanes] MySQL and MariaDB: the paused lanes of the last probe, for the
 *     heads of the rate keys (`pausedFilter`). Set by the store.
 */

/** @typedef {import('../gcra.js').RateWait} RateWait */

/**
 * A rate key after an unblock, with its debt after the jobs that the unblock made pending (null: none). `left`: blocked
 * jobs are left; else the next unblock is a check, for a job blocked during this one.
 * @typedef {RateWait & { debtUs: number | null, left: boolean }} RateUnblockWait
 */

/**
 * @typedef {object} ClaimResult
 * @property {ClaimedJob[]} jobs The claimed jobs, in the order of run_at.
 * @property {string[]} blockedKeys The keys on which the claim blocked jobs, of both kinds.
 * @property {string[]} roomKeys The other concurrency keys of the blocked jobs that have room: for their next jobs.
 * @property {string[]} blockedLanes The lanes of the blocked jobs.
 * @property {RateWait[]} rateWaits The rate keys on which the claim blocked the first jobs: when the oldest may start.
 */

/**
 * One request of a claim of due jobs: a lane without global limits, and what its share needs.
 * @typedef {object} DueRequest
 * @property {string} name
 * @property {number} maxJobs At most this many of its jobs: the minimum of the rooms of its local limits and the
 *     free slots, and of twice its share of them (`capToShares()`), at least one.
 * @property {number} running Its jobs that run in this instance.
 * @property {number} weight Its fairShareWeight.
 * @property {number[]} limits Its local limits, as indexes in `limitRooms`.
 * @property {number} tie Its place in the order of the ties.
 * @property {import('../fair_groups.js').GroupRequest[]} [groups] A lane with fair groups: the groups to lock the
 *     oldest due jobs of, in the order of `requestGroups` (fair_groups.js). Its rows rank in the order of `fill()` over
 *     them, and the claim takes at most its `maxJobs`. Never empty.
 */

/**
 * @typedef {object} ClaimDueParams
 * @property {DueRequest[]} requests
 * @property {number[]} limitRooms The free slots of each local limit.
 * @property {number} free The free slots of the instance for this claim.
 * @property {string} lockToken Of this claim.
 * @property {string} lockedBy The process.
 * @property {number} leaseMs
 * @property {(locked: StartableJob[]) => StartableJob[]} choose MySQL and MariaDB: the jobs to take among the locked
 *     ones (in the order of run_at), by share. PostgreSQL makes the same choice in SQL.
 */

/** The keys with several maxes that a process remembers */
const MAX_MAXES_SEEN = 100;
/** MySQL and MariaDB: the lanes of a turn stand for so long. An idle process looks at least that often, or polls */
const TURN_LANES_SEEN_MS = 60_000;

/** Ends the transaction of a turn that writes nothing */
class NothingToWriteError extends Error {
    constructor() {
        super('sqlane: a turn with nothing to write');
        this.name = 'NothingToWriteError';
    }
}

/**
 * @typedef {{ view: import('../limit_turns.js').TurnView, jobs: StartableJob[], lost?: string[],
 *     partial?: string[] }} TurnTaken `lost`: the chosen jobs whose slot another claim took. The others that did not
 *     start are held by a transaction. None: the store cannot tell. `partial`: those that hold some of their slots
 *     still, for `freePartial`.
 */

/**
 * @typedef {object} TakeTurnParams
 * @property {readonly string[]} lanes
 * @property {string[]} keys The keys whose rows are held, sorted.
 * @property {string[]} create Of them: those whose missing row is created.
 * @property {number} want The jobs that may start.
 * @property {boolean} wide The last turn only moved jobs: read many groups.
 * @property {readonly string[]} passed Jobs that another transaction holds: read those after them.
 * @property {string} [homesAfter] PostgreSQL: the walk over the homes goes on after this one.
 * @property {(rows: Map<string, import('../limit_turns.js').KeyRow>) =>
 *     import('../limit_turns.js').PlaceRequest[]} placesOf The places to read, by the last groups of the held keys.
 * @property {(view: import('../limit_turns.js').TurnView) => { choice: import('../limit_turns.js').TurnChoice,
 *     waits: import('../limit_turns.js').LaneWait[] }} choose
 * @property {string} lockToken
 * @property {string} lockedBy
 * @property {number} leaseMs
 */

/**
 * A claimed job with its payload.
 * @typedef {ClaimedJob & { payload: { found: boolean, payload: unknown } }} StartableJob
 */

/**
 * @typedef {object} ClaimDueResult
 * @property {StartableJob[]} jobs The claimed jobs, in the order of run_at.
 * @property {ProbeRow[] | null} next The next due time of the requested lanes with pending jobs that the claim did not
 *     take: zero or less, more of their jobs are due. It may give other lanes too. Null: the claim filled the free
 *     process slots and did not read them.
 * @property {string[]} [unpicked] PostgreSQL: the requested lanes with a locked row that the claim did not take, under
 *     any cap. The runner replays the choice with them, to move the tie pointer as the choice did.
 * @property {string[]} limited The requested lanes with a locked row with global limits (from its enqueue options):
 *     not taken, they need the claim of lanes with global limits.
 * @property {Map<string, (string | null)[]>} [leftGroups] PostgreSQL, a claim with grouped lanes: the groups of each
 *     grouped lane with a locked row that the claim did not take. The runner replays the choice of its groups with
 *     them, to move the pointer of the lane's groups.
 */

/**
 * A job that this process claimed: every write of it checks the lock token.
 * @typedef {object} OwnedJob
 * @property {string} id
 * @property {string} lockToken
 */

/**
 * The latest progress of a run, to write.
 * @typedef {OwnedJob & { valueJson: string }} ProgressItem
 */

/**
 * A job that this process ran, with its global limits, and its reply when the run holds an address.
 * @typedef {OwnedJob & {
 *     limits?: readonly import('../concurrency_keys.js').GlobalLimit[],
 *     reply?: import('../reply_payload.js').CompletionReply | null,
 * }} FinishedJob `reply`: none or null: the job does not reply. The job replies only when it still holds an address
 *     in the database.
 */

/**
 * The job that fails for good, as the failure job gets it.
 * @typedef {object} FailedJob
 * @property {string} id
 * @property {string} lane
 * @property {unknown} payload Null: its payload is missing.
 * @property {number} attempt
 * @property {number} maxAttempts
 * @property {import('../error_json.js').ErrorJson} error
 */

/**
 * The failure job of a job that fails for good, by the definition of its lane in the process that fails it.
 * @typedef {object} FailureJobBuilder
 * @property {string | null} lane Its failure lane; null: none.
 * @property {(failed: FailedJob) => import('../new_job.js').NewJob} build Its options from the definition of the
 *     failure lane, else the defaults; no failure lane of its own.
 */

/**
 * @typedef {{ added: import('../new_job.js').NewJob } | { notAdded: unknown, failureLane: string }} FailureJobResult
 */

/**
 * The result of the recovery of a stale job. `attempt`: the attempt of the run that stalled (1 for the first run).
 * @typedef {{ result: null } | { result: 'released', attempt: number, delayMs: number }} StaleJobResult `delayMs`:
 *     until the job is due again; 0 past its maxStalls (due at once).
 */

/**
 * @typedef {object} StallParams
 * @property {number} leaseMs How long the slots of the job linger.
 * @property {number} stallDelayMs The delay of a first stall: `× 2^stalls` at the next ones, at most 1 hour.
 */

/**
 * @typedef {object} FailParams
 * @property {import('../error_json.js').ErrorJson} error
 * @property {FailureJobBuilder} failureJob
 * @property {boolean} attemptUsed False: a job past its `maxStalls`, failed at its claim, without a run.
 * @property {{ error: import('../error_json.js').ErrorJson } | null} reply The error of the reply, for a run that
 *     holds an address; null: none. The job replies only when it still holds an address in the database.
 */

/**
 * @typedef {object} FailResult
 * @property {boolean} changed False: the lock token did not match; nothing written.
 * @property {FailureJobResult | null} failureResult
 * @property {import('../reply_payload.js').ReplyWriteResult | null} replyResult Null: no reply (the job holds no
 *     address, or `reply` was null).
 * @property {number | null} [failedJobsInARow] The job of a scheduled time: its schedule's failures in a row after it.
 *     Null: another job, or its schedule has no row.
 * @property {boolean} [endDeferred] The end of the job of a scheduled time was stored for the sweep.
 */

/**
 * The counts of a lane with jobs: `lanes.stats()` adds its pause.
 * @typedef {Omit<import('../types.js').LaneStats, 'pausedGlobally'>} LaneCounts
 */

/**
 * The store. Wherever a claim chooses a lane (the probe, the search of candidates, the claims, the heads of the keys,
 * the unblocks, `makeDue`), it skips the paused lanes (`<p>paused_lanes`, pauses.js); the sweep's scan of the keys
 * does not.
 * @typedef {StoreMethods & import('./pauses.js').PauseStore & { forgetPausedLanes: () => void }} Store The paused
 *     lanes of the last probe stand for the reads of the blocked jobs until `forgetPausedLanes()` (a resume: its delete
 *     may not have committed) or for `pausedSeenMs`.
 */

/**
 * @typedef {object} StoreMethods
 * @property {(lanes: string[] | null) => Promise<ProbeRow[]>} probe The next due time of each given lane with
 *     pending jobs, not paused; null: of each lane. It may give other lanes too.
 * @property {(lanes: GroupProbe[]) => Promise<GroupProbeRow[]>} probeGroups The next due groups of each given lane. Of
 *     a lane with few due jobs, all of them, and the groups of its next jobs: without a due group, the lowest delay is
 *     the next due time of the lane. No group twice. Needs `0011_fair_groups`.
 * @property {(limitsByLane: Map<string, number>, ratedLanes?: Set<string>) => Promise<FoundCandidates>} findCandidates
 *     Of lanes with global limits: their oldest due jobs, at most 500 per lane. `ratedLanes`: the lanes that may have
 *     jobs with rate keys (`findCandidates` below); none: each search has the rate keys.
 * @property {(params: ClaimParams) => Promise<ClaimResult>} claim In a queue transaction of its own.
 * @property {(params: TakeTurnParams) => Promise<TurnTaken>} takeTurn A turn of the lanes with fair groups and global
 *     limits. With `keys`, in a transaction that holds their rows.
 * @property {(moves: import('../limit_turns.js').TurnChoice['moves']) => Promise<{ moved: number, open: string[] }>
 *     } moveJobs After a turn and the start of its jobs: moves the jobs that wait. `open`: of the lines that got jobs,
 *     those whose key has room now.
 * @property {(ids: readonly string[], lockToken: string) => Promise<void>} freePartial PostgreSQL: after a turn, frees
 *     the slots of chosen jobs that did not start.
 * @property {(after: string, lanes: readonly string[]) =>
 *     Promise<{ room: string[], last: string | null, any: boolean }>} lookAtLines The next keys with blocked jobs of
 *     these lanes, after a key: those with room.
 * @property {(params: ClaimDueParams) => Promise<ClaimDueResult>} claimDue Finds, chooses by share, claims and reads
 *     the due jobs of lanes without global limits, at once: one statement on PostgreSQL. It leaves the rows with
 *     limits. A lane requested more than once counts once, by its first request.
 * @property {(keys: string[], turnLanes?: string[]) => Promise<string[]>} unblock Makes the jobs blocked on the
 *     concurrency keys pending again, the oldest first, as many as each key has room for: their lanes. It leaves the
 *     rate keys, and the jobs of `turnLanes`.
 * @property {(keys: string[], floors?: Map<string, number>)
 *     => Promise<{ lanes: string[], waits: RateUnblockWait[] }>} unblockRates Makes the jobs blocked on the rate keys
 *     pending again, the oldest first, as many as the quota of each key allows now (at most 500), after the debt of
 *     `floors` at least (µs: the jobs that an earlier unblock made pending, not claimed yet). Their lanes; and, of each
 *     key with blocked jobs, the time of its next unblock: when the oldest job left may start; with none left, a check
 *     for a job blocked during the unblock (gcra.js, `nextUnblockMs`).
 * @property {(ids: string[]) => Promise<Map<string, unknown>>} readPayloads
 * @property {(jobs: OwnedJob[], leaseMs: number) => Promise<Set<string>>} renewLeases
 * @property {(job: OwnedJob) => Promise<boolean>} markTimedOut
 * @property {(jobs: FinishedJob[]) => Promise<import('../reply_payload.js').CompleteResult>} completeJobs In one
 *     transaction (one statement on PostgreSQL, without replies): the jobs that it completed, and their replies.
 * @property {(job: OwnedJob, params: { delayMs: number, error: import('../error_json.js').ErrorJson })
 *     => Promise<boolean>} retryJob
 * @property {(job: OwnedJob, params: FailParams) => Promise<FailResult>} failJob With its failure job and its reply,
 *     in one transaction.
 * @property {(job: OwnedJob, params: ForwardParams)
 *     => Promise<import('../reply_payload.js').ForwardResult>} forwardJob The next job of a run, and the run's
 *     address moved to it, in a queue transaction of its own.
 * @property {(items: ProgressItem[]) => Promise<void>} writeProgress The latest progress of the runs: only for a job
 *     that runs with the item's lock token. PostgreSQL: one statement on the pool; MySQL and MariaDB: a queue
 *     transaction, one statement per 500 runs.
 * @property {(job: OwnedJob, params: { delayMs: number, lingerMs: number }) => Promise<boolean>} releaseJob
 * @property {(job: OwnedJob, params: RateLimitedParams) => Promise<RateLimitedResult>} rateLimited The handler threw a
 *     RateLimitedError on global rate keys of the job: their next start is `retryAfter` from now at the earliest, the
 *     job is blocked on the first of them, without an attempt used; its slots are freed.
 * @property {(limit: number) => Promise<RecoveryWork>} findRecoveryWork One read, with no lock: the stale jobs (with
 *     their fair group), and the parts of the sweep that have work.
 * @property {(id: string, params: StallParams) => Promise<StaleJobResult>} recoverStaleJob One more stall: the job is
 *     pending again, due after `stallDelayMs × 2^stalls` (at most 1 hour), its slots linger for one lease. Past its
 *     `maxStalls`, it keeps its due time, so it is due at once, in its place in line: its next claim fails it.
 * @property {(limit: number, parts?: SweepParts) => Promise<SweepResult>} sweepSlots Deletes the ended lingers and
 *     the orphan slots, then unblocks the jobs blocked on keys with room, and on rate keys whose next start is due:
 *     the `parts` only (default: all). No part: no transaction. A deadlock, a serialization failure or a 1020 runs it
 *     again at once, up to 3 times.
 * @property {(limit: number) => Promise<number>} deleteIdleTurns Deletes a batch of rows of keys and lanes that no turn
 *     used for a day. Needs `0015_limit_turns`.
 * @property {(limit: number) => Promise<number>} deleteIdleRateKeys Deletes a batch of rows of rate keys whose tat
 *     passed: the same as no row. SKIP LOCKED.
 * @property {(limit: number) => Promise<number>} deleteExpiredJobs
 * @property {(limit: number, after: { lane: string, key: string } | null) => Promise<{ folded: number,
 *     waiting: number, last: { lane: string, key: string } | null }>} foldEnds Folds the ends of jobs of scheduled
 *     times stored for the sweep into their schedules (store/schedule_ends.js), at most `limit` schedules after
 *     `after`, in a queue transaction.
 * @property {(limit: number) => Promise<number>} deleteOrphanEnds Deletes stored ends of removed or moved schedules,
 *     a day old, in a queue transaction of its own.
 * @property {(lanes: string[]) => Promise<void>} makeDue For drain({ includeDelayed }).
 * @property {() => Promise<LaneCounts[]>} getStats The counts of each lane with jobs.
 * @property {(id: string) => Promise<import('../types.js').JobRecord | null>} getJob A plain read, no lock.
 * @property {(params: import('./job_reads.js').ListParams) => Promise<{ jobs: import('../types.js').JobRecord[],
 *     last: { enqueuedAtMs: number, id: string } | null }>} listJobs A plain read, no lock.
 * @property {(params: import('./key_stats.js').KeyStatsParams)
 *     => Promise<import('../types.js').JobKeyStatsResult>} keyStats One statement on the queue's pool, no lock.
 * @property {(params: import('./group_stats.js').FairGroupStatsParams)
 *     => Promise<import('../types.js').LaneFairGroupStatsResult>} fairGroupStats One statement on the queue's pool, no
 *     lock. Needs `0011_fair_groups`.
 * @property {(entries: import('../schedule.js').ScheduleEntry[], now: () => number)
 *     => Promise<ScheduleRead>} registerSchedules Reads the rows, inserts the missing ones, writes the definition
 *     copies that differ, inserts the missing coverage rows: 3 or 4 statements per 500.
 * @property {(ids: string[], now: () => number) => Promise<ScheduleRead>} readSchedules A plain read, no lock.
 * @property {(schedule: { lane: string, key: string })
 *     => Promise<import('../types.js').ScheduleRecord | null>} getSchedule A plain read, no lock.
 * @property {(params: import('./schedule_reads.js').ListSchedulesParams)
 *     => Promise<import('./schedule_reads.js').SchedulesPage>} listSchedules A plain read, no lock.
 * @property {(scopes: { lane: string, scope: string }[], limits: { gapMs: number, minAgeMs: number })
 *     => Promise<void>} stampCoverage In a queue transaction of its own: SKIP LOCKED.
 * @property {(params: import('./fire_slots.js').FireParams) => Promise<import('./fire_slots.js').FireResult>}
 *     fireSlots In a queue transaction of its own.
 * @property {(lanes: string[])
 *     => Promise<{ dbNowMs: number | null, lanes: { lane: string, fireAtMs: number }[] }>} readDatabaseLanes One
 *     statement on the queue's pool, no lock: the soonest `fire_at` of the database-defined schedules of each lane
 *     that has one. MariaDB: one statement per 500 lanes.
 * @property {(handled: number)
 *     => Promise<{ dbNowMs: number | null, lanes: { lane: string, fireAtMs: number }[] } | null>} readAllDatabaseLanes
 *     One statement on the queue's pool, no lock, no list: the same, for every lane that has one, of this runner or
 *     not. Null when they are more than the cap of `handled` lanes: H/4 on PostgreSQL (the lanes with
 *     database-defined rows, paused or not), 4·H on MySQL and MariaDB, rounded down to a power of two, 16 or more.
 * @property {(lanes: { insert: string[], stamp: string[], since?: Map<string, number> },
 *     limits: { gapMs: number, minAgeMs: number }) => Promise<void>} coverLanes The coverage of the scope `''` of
 *     lanes, in a queue transaction of its own: inserts the missing rows of `insert`, stamps `stamp` (SKIP LOCKED). A
 *     coverage that starts (again) starts at `since` of its lane (database time), not after now.
 * @property {(params: import('./fire_slots.js').DatabaseFireParams)
 *     => Promise<import('./fire_slots.js').FireResult>} fireDatabaseSlots In a queue transaction of its own.
 * @property {(executor: import('../types.js').Executor, call: import('./schedule_writes.js').WriteCall)
 *     => ReturnType<typeof import('./schedule_writes.js').runScheduleWrite>} writeSchedules In the transaction of the
 *     executor.
 */

/**
 * @typedef {{ clock: import('./fire_slots.js').ClockSample, rows: import('./fire_slots.js').ScheduleRow[] }}
 *     ScheduleRead
 */

/**
 * @typedef {object} ForwardParams
 * @property {import('../new_job.js').NewJob} nextJob Without `reply`: the address of the job, if it holds one.
 * @property {() => void} beforeCommit Throws to roll back: the run's signal aborted.
 */

/**
 * @typedef {object} RateLimitedParams
 * @property {import('../rate_keys.js').GlobalRateLimit[]} limits Rate keys of the job, sorted by key.
 * @property {number} retryAfterMs
 * @property {import('../error_json.js').ErrorJson} error
 */

/**
 * @typedef {object} RateLimitedResult
 * @property {boolean} changed False: the lease was lost; nothing changed.
 * @property {number} delayMs The time until the job may start on the key that it is blocked on.
 */

/**
 * The parts of the sweep of the slots to run.
 * @typedef {object} SweepParts
 * @property {boolean} lingers Ended lingers.
 * @property {boolean} orphans Slots without their running job.
 * @property {boolean} blocked Jobs blocked on a key: concurrency or rate.
 */

/**
 * @param {readonly string[]} lanes
 * @param {Map<string, number> | undefined} since
 * @returns {{ lane: string, scope: string, sinceMs?: number }[]} The scopes `''` of the lanes, with the start of
 *     their coverage when given.
 */
function laneScopes(lanes, since) {
    return lanes.map(lane => ({ lane, scope: '', ...since?.has(lane) && { sinceMs: since.get(lane) } }));
}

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
 * A lane mounted after the start, whose check it missed.
 * @template T
 * @param {() => Promise<T>} func
 * @returns {Promise<T>} Without `0015_limit_turns`: a `SchemaNotReadyError` that names it.
 */
async function withTurnTables(func) {
    try {
        return await func();
    } catch (error) {
        throw isMissingTableError(error) || isMissingIndexError(error)
            ? new SchemaNotReadyError(NEEDS_LIMIT_TURNS, { reason: 'missing_migrations', cause: error })
            : error;
    }
}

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
export function createStore(adapter, tablePrefix, logger, {
    pausedSeenMs = 5000, tableSizeCheckMs = TABLE_SIZE_CHECK_MS,
} = {}) {
    const { sql, final, schedules } = {
        mysql: { sql: mysqlWorker, final: mysqlFinal, schedules: mysqlSchedules },
        mariadb: { sql: mariadbWorker, final: mariadbFinal, schedules: mariadbSchedules },
        postgres: { sql: postgresWorker, final: postgresFinal, schedules: postgresSchedules },
    }[adapter.dialect];
    /**
     * @template T
     * @param {(executor: import('../types.js').Executor) => Promise<T>} func
     * @returns {Promise<T>}
     */
    const inQueue = func => adapter.queueTransaction(func);
    /** PostgreSQL: the statements of the worker on the jobs, prepared anew for each size band of the table */
    const banded = adapter.dialect === 'postgres' ? sizeBandedPlans(tablePrefix, tableSizeCheckMs) : null;
    /** The executor of the queue for the statements of the worker on the jobs: banded on PostgreSQL */
    const jobsQueue = banded ? banded(adapter.queue) : adapter.queue;
    /**
     * A queue transaction for the statements of the worker on the jobs: banded on PostgreSQL.
     * @template T
     * @param {(executor: import('../types.js').Executor) => Promise<T>} func
     * @returns {Promise<T>}
     */
    const inJobsQueue = func => (banded
        ? adapter.queueTransaction(executor => func(banded(executor)))
        : adapter.queueTransaction(func));
    /** The SQL of the reads of sqlane.jobs: MariaDB shares the JSON and the times of MySQL */
    const family = adapter.dialect === 'postgres' ? 'postgres' : 'mysql';
    const p = tablePrefix;
    // MariaDB: false once the server rejects `innodb_snapshot_isolation` (a version without it)
    let snapshotIsolationOff = true;
    /**
     * MySQL and MariaDB: the paused lanes that the last probe read, for the reads of the blocked jobs (`pausedFilter`).
     * Null until a probe, and `pausedSeenMs` after it, or after a resume in this process: the reads check in SQL. So a
     * process that no longer probes (closed, idle between drains, without a runner) does not use an old list.
     * @type {string[] | null}
     */
    let pausedSeen = null;
    let pausedSeenAt = 0;
    /**
     * Of keys whose jobs have several maxes, the greatest one that a turn saw. The room of a key is read by
     * its first job, which may be from before a deploy that raised the max. Too great: a read that gives nothing.
     * @type {Map<string, number>}
     */
    const maxesSeen = new Map();
    const noteMaxes = (
        /** @type {import('../limit_turns.js').TurnView} */ view,
        /** @type {import('../limit_turns.js').TurnChoice} */ choice,
    ) => {
        for (const { key, jobs } of view.places) {
            const maxes = jobs.flatMap(job => job.limits.filter(limit => limit.key === key).map(({ max }) => max));

            if (choice.idle.has(key)) {
                // Perhaps the max was lowered
                maxesSeen.delete(key);
            } else if (new Set(maxes).size > 1) {
                maxesSeen.delete(key);
                maxesSeen.set(key, Math.max(...maxes));
            }
        }

        for (const key of [...maxesSeen.keys()].slice(0, Math.max(0, maxesSeen.size - MAX_MAXES_SEEN))) {
            maxesSeen.delete(key);
        }
    };
    /** MySQL and MariaDB: what the turns saw of the keys (mysql_turns.js) */
    const turnMemory = mysqlTurns.createTurnMemory(maxesSeen);
    /**
     * MySQL and MariaDB: the lanes of the last turn. The unblocks leave the keys that only they wait for
     * @type {readonly string[]}
     */
    let turnLanesSeen = [];
    let turnLanesSeenAt = -Infinity;
    const turnLanesRecently = () => (Date.now() - turnLanesSeenAt < TURN_LANES_SEEN_MS ? turnLanesSeen : []);
    /** @returns {string[] | null} The paused lanes of a recent probe; null: none recent. */
    const pausedRecently = () => (Date.now() - pausedSeenAt <= pausedSeenMs ? pausedSeen : null);

    /**
     * The search of candidates has the rate keys only for a lane in `ratedLanes`: by its definition, or seen here. The
     * part of the rate keys costs every search: PostgreSQL plans the statement at each call (a custom plan), and the
     * rate CTEs double that planning; MySQL and MariaDB run them on every search. The other search also returns the
     * jobs of its window that have rate keys (from their enqueue options): their lanes join `ratedLanes`, and the
     * search runs again with them. Without such a job its result is the same: a job without rate keys is never full by
     * rate.
     * @param {typeof postgresWorker | typeof mysqlWorker | typeof mariadbWorker} worker
     * @param {Map<string, number>} limitsByLane
     * @param {Set<string>} [ratedLanes] Grows with the lanes seen with rate keys. None: each search has the rate keys.
     * @returns {Promise<FoundCandidates>}
     */
    async function findCandidates(worker, limitsByLane, ratedLanes) {
        const withRates = !ratedLanes || [...limitsByLane.keys()].some(lane => ratedLanes.has(lane));
        const found = await worker.findCandidates(jobsQueue, p, limitsByLane, {
            withRates,
            paused: pausedRecently(),
        });

        if (withRates || !found.ratedLanes.length) {
            return { startable: found.startable, full: found.full };
        }

        for (const lane of found.ratedLanes) {
            ratedLanes?.add(lane);
        }

        const again = await worker.findCandidates(jobsQueue, p, limitsByLane, {
            withRates: true,
            paused: pausedRecently(),
        });

        return { startable: again.startable, full: again.full };
    }

    /**
     * MariaDB: a queue transaction that locks jobs (a claim, an unblock, a sweep), with `innodb_snapshot_isolation` off
     * for the statements that lock them (SNAPSHOT_ISOLATION_OFF). A server that does not know it rejects the statement:
     * the transaction rolls back, and runs again without it.
     * @template T
     * @param {(executor: import('../types.js').Executor, options: { snapshotIsolationOff: boolean }) => Promise<T>} run
     * @returns {Promise<T>}
     */
    async function lockingMariadb(run) {
        // Read once: another transaction that runs at the same time can turn it off before this one fails
        const off = snapshotIsolationOff;

        try {
            return await inQueue(executor => run(executor, { snapshotIsolationOff: off }));
        } catch (error) {
            if (!off || !isUnknownSystemVariableError(error)) {
                throw error;
            }

            snapshotIsolationOff = false;
            logger?.debug({ err: error }, 'sqlane: the server has no innodb_snapshot_isolation, locks jobs without it');

            return inQueue(executor => run(executor, { snapshotIsolationOff: false }));
        }
    }

    /**
     * MySQL and MariaDB, in a process with turns: the unblocks of the lanes without them.
     * @param {import('../types.js').Executor} executor
     * @param {(func: any) => Promise<any>} inTransaction
     * @param {Map<string, number>} [floors] Of the rate keys (`unblockRates`).
     * @returns {import('./mysql_final.js').UnblockBeside}
     */
    const unblockBesideIn = (executor, inTransaction, floors) => async (keys) => {
        const turnLanes = turnLanesRecently();
        const slotKeys = keys.filter(key => !isRateKey(key));
        const rateKeys = keys.filter(isRateKey);
        const options = { turnLanes, memory: turnMemory, inTransaction };
        const lanes = slotKeys.length ? await mysqlTurns.unblockBeside(executor, p, slotKeys, options) : [];
        const lines = rateKeys.length
            ? (await mysqlTurns.readLanes(executor, p, rateKeys, turnMemory))
                    .filter(({ lane }) => !turnLanes.includes(lane))
            : [];

        if (!lines.length) {
            return { lanes, waits: [] };
        }

        const unblockLines = adapter.dialect === 'mariadb' ? mariadbFinal.unblockRates : mysqlFinal.unblockRates;
        const rates = await unblockLines(executor, p, [], { lines, floors, inTransaction, paused: pausedRecently() });
        /** @type {Map<string, import('./postgres_final.js').RateUnblock>} One per key: the soonest of its lanes */
        const waits = new Map();

        for (const wait of rates.waits.toSorted((a, b) => b.delayMs - a.delayMs)) {
            waits.set(wait.key, wait);
        }

        return { lanes: lanes.concat(rates.lanes), waits: [...waits.values()] };
    };

    /**
     * The sweep in a transaction. Its locks meet those of the claims, releases and other sweeps of the same slots, in
     * other orders: a deadlock (or a serialization failure, a 1020) says nothing about the next try, so it runs again
     * at once, as a turn of the dispatcher. Not a lock wait timeout: the lock is likely still held.
     * @param {number} limit
     * @param {SweepParts} found The parts with work.
     * @returns {Promise<SweepResult>}
     */
    async function sweepSlots(limit, found) {
        const turnLanes = turnLanesRecently();
        // Turns read their lines themselves
        const parts = adapter.dialect !== 'postgres' && found.blocked && turnLanes.length
            ? { ...found, blocked: await mysqlTurns.hasBlockedBeside(adapter.queue, p, turnLanes) }
            : found;

        if (!parts.lingers && !parts.orphans && !parts.blocked) {
            return { lingers: 0, orphans: 0, unblocked: 0, rateWaits: [] };
        }

        for (let retry = 1; ; retry++) {
            try {
                // oxlint-disable-next-line no-await-in-loop -- one try after the other
                return await (adapter.dialect === 'mariadb'
                    ? lockingMariadb((executor, options) => mariadbFinal.sweepSlots(executor, p, limit, {
                            ...parts,
                            ...options,
                            ...turnLanes.length && {
                                unblockBeside: unblockBesideIn(executor, func => func(executor, options)),
                            },
                        }))
                    : inJobsQueue(executor => final.sweepSlots(executor, p, limit, {
                            ...parts,
                            ...turnLanes.length && { unblockBeside: unblockBesideIn(executor, func => func(executor)) },
                        })));
            } catch (error) {
                if (!isQuickRetryError(error) || retry > MAX_SWEEP_RETRIES) {
                    throw error;
                }

                logger?.debug({ err: error, operation: 'sweep_slots', retry },
                    'sqlane: the sweep of the slots failed with a transient error, retried at once');
                // oxlint-disable-next-line no-await-in-loop -- one try after the other
                await sleep(SWEEP_RETRY_MIN_MS + (Math.random() * SWEEP_RETRY_JITTER_MS));
            }
        }
    }

    /** MySQL and MariaDB: the transaction of an unblock */
    const inLockingQueue = adapter.dialect === 'mariadb' ? lockingMariadb : inQueue;
    /** @type {(params: ClaimDueParams) => Promise<ClaimDueResult>} */
    const claimDueInQueue = adapter.dialect === 'mariadb'
        ? params => lockingMariadb((executor, options) => mariadbWorker.claimDue(executor, p, params, options))
        : params => inJobsQueue(executor => sql.claimDue(executor, p, params));

    return {
        probe: async (lanes) => {
            if (adapter.dialect === 'postgres') {
                return postgresWorker.probe(jobsQueue, p, lanes);
            }

            const { rows, paused } = await (adapter.dialect === 'mysql' ? mysqlWorker : mariadbWorker)
                .probePaused(adapter.queue, p, lanes);

            if (paused) {
                pausedSeen = paused;
                pausedSeenAt = Date.now();
            }

            return rows;
        },
        probeGroups: lanes => sql.probeGroups(jobsQueue, p, lanes),
        findCandidates: (limitsByLane, ratedLanes) => findCandidates(sql, limitsByLane, ratedLanes),
        claim: (params) => {
            const withPauses = { ...params, pausedLanes: pausedRecently() };

            return adapter.dialect === 'mariadb'
                ? lockingMariadb((executor, options) => mariadbWorker.claim(executor, p, withPauses, options))
                : inJobsQueue(executor => sql.claim(executor, p, withPauses));
        },
        claimDue: (params) => {
            // Each lane once: MySQL and MariaDB lock the rows of each request, so a lane requested twice would claim
            // its jobs twice. The first request of a lane counts
            const lanes = new Set();
            const requests = params.requests.filter((request) => {
                const first = !lanes.has(request.name);

                lanes.add(request.name);

                return first;
            });
            const unique = requests.length === params.requests.length ? params : { ...params, requests };

            return adapter.dialect === 'postgres'
                // One statement: a transaction of its own
                ? postgresWorker.claimDue(jobsQueue, p, unique)
                : claimDueInQueue(unique);
        },
        takeTurn: params => withTurnTables(async () => {
            const { lanes, keys, create, want, wide, passed, homesAfter, placesOf, choose, ...owner } = params;

            if (adapter.dialect !== 'postgres') {
                turnLanesSeen = lanes;
                turnLanesSeenAt = Date.now();

                return mysqlTurns.takeTurn(adapter, p, {
                    ...params,
                    choose: (view) => {
                        const chose = choose(view);

                        noteMaxes(view, chose.choice);

                        return chose;
                    },
                }, {
                    memory: turnMemory,
                    ...adapter.dialect === 'mariadb' && { sql: MARIADB },
                    // As after a claim whose payloads could not be read
                    release: async (ids, lockToken) => {
                        await Promise.all(ids.map(id => inQueue(executor => final.releaseJob(executor, p, {
                            id, lockToken,
                        }, { delayMs: 0, lingerMs: 0 })).catch(() => {})));
                    },
                });
            }

            const turn = async (/** @type {import('../types.js').Executor} */ executor, rows = new Map()) => {
                const places = placesOf(rows);
                const view = await postgresTurns.readTurn(executor, p, {
                    lanes, places, held: keys, want, wide, passed, homesAfter, maxes: Object.fromEntries(maxesSeen),
                    owners: keptJobs(rows.values()),
                });
                const { choice, waits } = choose(view);

                noteMaxes(view, choice);

                if (waits.length) {
                    await postgresTurns.writeWaits(executor, p, waits);
                }

                const keepers = choice.keeps.size + choice.seenKeeps.size;
                const wrote = waits.length + choice.chosen.length + keepers > 0;
                const { jobs, lost } = choice.chosen.length
                    ? await postgresTurns.startTurn(executor, p, { choice, ...owner })
                    : { jobs: [], lost: [] };

                if (keepers) {
                    await postgresTurns.keepSlots(executor, p, choice);
                }

                if (keys.length && lost.length) {
                    await postgresTurns.freePartial(executor, p, lost, owner.lockToken);
                }

                return { view, wrote, jobs, lost };
            };
            /** @type {Awaited<ReturnType<typeof turn>> | undefined} */
            let result;

            // Twice in general: the rows that the first try missed exist then
            for (let tries = 0; keys.length && tries < 3; tries++) {
                try {
                    // oxlint-disable-next-line no-await-in-loop, no-loop-func -- one try after the other
                    await inJobsQueue(async (executor) => {
                        const rows = await postgresTurns.lockTurns(executor, p, keys, create);

                        if (rows) {
                            result = await turn(executor, rows);
                        }

                        if (!result?.wrote) {
                            // Rolled back: a commit would wait for the disk with the rows held
                            throw new NothingToWriteError();
                        }
                    });
                } catch (error) {
                    if (!(error instanceof NothingToWriteError)) {
                        throw error;
                    }
                }

                if (result) {
                    break;
                }

                // oxlint-disable-next-line no-await-in-loop -- one try after the other
                await postgresTurns.createTurns(jobsQueue, p, create);
            }

            if (!keys.length) {
                result = await turn(jobsQueue);
            }

            const { view, jobs, lost } = /** @type {Awaited<ReturnType<typeof turn>>} */ (result);

            // Without rows, the start of the jobs is a statement of its own: they run before the other slots go
            return { view, jobs, lost, partial: keys.length ? [] : lost };
        }),
        moveJobs: async (moves) => {
            const { moveJobs, openLines } = adapter.dialect === 'postgres'
                ? {
                        moveJobs: () => postgresTurns.moveJobs(jobsQueue, p, moves),
                        openLines: postgresTurns.openLines,
                    }
                : { moveJobs: () => mysqlTurns.moveJobs(adapter, p, moves), openLines: mysqlTurns.openLines };
            const moved = await moveJobs();
            const lines = moved ? moves.filter(move => !move.home) : [];

            return { moved, open: lines.length ? await openLines(jobsQueue, p, lines) : [] };
        },
        freePartial: (ids, lockToken) => postgresTurns.freePartial(jobsQueue, p, ids, lockToken),
        lookAtLines: async (after, lanes) => {
            if (adapter.dialect === 'postgres') {
                return postgresTurns.lookAtLines(jobsQueue, p, after, lanes);
            }

            // Each turn looks at the homes. Not for lanes that take none
            const homes = lanes.every(lane => turnLanesRecently().includes(lane)) ? turnMemory.homes : [];

            for (const home of homes) {
                // A turn does not read a home that is full by the max it remembers: read again, it may have a new one
                turnMemory.limits.delete(home);
            }

            return mysqlTurns.lookAtLines(adapter.queue, p, after, { lanes, homes });
        },
        readPayloads: ids => sql.readPayloads(jobsQueue, tablePrefix, ids),
        renewLeases: (jobs, leaseMs) => inJobsQueue(executor => final.renewLeases(executor, p, jobs, leaseMs)),
        markTimedOut: job => final.markTimedOut(jobsQueue, p, job),
        completeJobs: async (jobs) => {
            if (adapter.dialect !== 'postgres') {
                return inQueue(executor => final.completeJobs(executor, p, jobs));
            }

            if (!jobs.some(job => job.reply)) {
                return postgresFinal.completeJobs(jobsQueue, p, jobs);
            }

            try {
                return await inJobsQueue(executor => postgresFinal.completeJobs(executor, p, jobs));
            } catch (error) {
                if (!(error instanceof postgresFinal.RepliesRefusedError)) {
                    throw error;
                }
            }

            // Rolled back: again, with a savepoint per reply. The addresses are locked again: the database decides
            return inJobsQueue(executor => postgresFinal.completeJobs(executor, p, jobs, { savepoints: 'each' }));
        },
        retryJob: (job, params) => inJobsQueue(executor => final.retryJob(executor, p, job, params)),
        failJob: (job, params) => inJobsQueue(executor => final.failJob(executor, p, job, params)),
        forwardJob: (job, params) => inJobsQueue(executor => final.forwardJob(executor, p, job, params)),
        writeProgress: (items) => {
            const sorted = items.toSorted((a, b) => (a.id < b.id ? -1 : 1));

            if (adapter.dialect === 'postgres') {
                // One statement: a transaction of its own
                return postgresProgress.writeProgress(adapter.queue, p, sorted);
            }

            const { writeProgress } = adapter.dialect === 'mysql' ? mysqlProgress : mariadbProgress;

            return inQueue(executor => writeProgress(executor, p, sorted));
        },
        releaseJob: (job, params) => inJobsQueue(executor => final.releaseJob(executor, p, job, params)),
        rateLimited: (job, params) => inJobsQueue(executor => final.rateLimited(executor, p, job, params)),
        findRecoveryWork: async (limit) => {
            const rows = await final.readRecoveryWork(jobsQueue, p, limit);
            const [parts] = rows;

            return {
                // No stale job: one row with null ids
                stale: rows.filter(row => row.id !== null)
                    .map(row => ({
                        id: String(row.id),
                        lane: String(row.lane),
                        fairGroup: (row.fair_group ?? null) === null ? null : String(row.fair_group),
                    })),
                lingers: Number(parts.lingers) > 0,
                orphans: Number(parts.orphans) > 0,
                blocked: Number(parts.blocked) > 0,
                idleRateKeys: Number(parts.idle_rate_keys) > 0,
                jobEnds: Number(parts.job_ends) > 0,
            };
        },
        recoverStaleJob: (id, params) => inJobsQueue(executor => final.recoverStaleJob(executor, p, id, params)),
        unblock: async (keys, turnLanes = []) => {
            // A rate key has no slots: its room is its quota (unblockRates)
            const slotKeys = keys.filter(key => !isRateKey(key));

            if (!slotKeys.length) {
                return [];
            }

            if (adapter.dialect !== 'postgres' && turnLanes.length) {
                // The places of these lanes are read by their turns
                return mysqlTurns.unblockBeside(adapter.queue, p, slotKeys, {
                    turnLanes, memory: turnMemory, inTransaction: inLockingQueue,
                });
            }

            // One statement on PostgreSQL; on MySQL and MariaDB, a read, then a transaction only when a key has room
            return adapter.dialect === 'postgres'
                ? postgresFinal.unblock(jobsQueue, p, turnLanes.length
                        // The lines of these lanes are read by their turns
                        ? await postgresTurns.keysOfOthers(jobsQueue, p, slotKeys, turnLanes)
                        : slotKeys, turnLanes)
                : (family === 'mysql' && adapter.dialect === 'mysql' ? mysqlFinal : mariadbFinal).unblock(adapter.queue, p, slotKeys, {
                        inTransaction: inLockingQueue,
                        paused: pausedRecently(),
                    });
        },
        unblockRates: async (keys, floors) => {
            if (adapter.dialect !== 'postgres' && turnLanesRecently().length) {
                return unblockBesideIn(adapter.queue, inLockingQueue, floors)(keys);
            }

            if (!keys.length) {
                return { lanes: [], waits: [] };
            }

            // One statement on PostgreSQL; on MySQL and MariaDB, a read, then a transaction only when a job may start
            const { lanes, waits } = adapter.dialect === 'postgres'
                ? await postgresFinal.unblockRates(jobsQueue, p, keys, { floors })
                : await final.unblockRates(adapter.queue, p, keys, {
                        inTransaction: inLockingQueue,
                        floors,
                        paused: pausedRecently(),
                    });

            return { lanes, waits: waits.map(({ key, delayMs, debtUs, left }) => ({ key, delayMs, debtUs, left })) };
        },
        sweepSlots: (limit, parts = ALL_SWEEP_PARTS) => sweepSlots(limit, parts),
        deleteIdleTurns: limit => inQueue(executor => (
            adapter.dialect === 'postgres' ? postgresTurns : mysqlTurns).deleteIdleTurns(executor, p, limit)),
        deleteIdleRateKeys: limit => inQueue(executor => final.deleteIdleRateKeys(executor, p, limit)),
        deleteExpiredJobs: limit => inJobsQueue(executor => final.deleteExpiredJobs(executor, p, limit)),
        foldEnds: (limit, after) => inQueue(executor => foldEnds({ executor, family, p }, { limit, after })),
        deleteOrphanEnds: limit => inQueue(executor => deleteOrphanEnds({ executor, family, p }, { limit })),
        makeDue: lanes => inJobsQueue(executor => final.makeDue(executor, p, lanes)),
        fairGroupStats: params => readFairGroupStats(adapter.queue, family, p, params),
        getStats: () => shownLaneCounts(adapter.queue, family, p,
            (source, params) => final.getStats(adapter.queue, p, source, params)),
        getJob: id => getJob(adapter.queue, family, p, id),
        listJobs: params => listJobs(adapter.queue, family, p, params),
        keyStats: params => keyStats(adapter.queue, family, p, params),
        registerSchedules: (entries, now) => schedules.registerSchedules(
            { executor: adapter.queue, p, inTransaction: inQueue },
            entries,
            now,
        ),
        readSchedules: (ids, now) => schedules.readSchedules(adapter.queue, p, ids, now),
        getSchedule: schedule => getSchedule(adapter.queue, family, p, schedule),
        listSchedules: params => listSchedules(adapter.queue, family, p, params),
        stampCoverage: (scopes, limits) => inQueue(executor => schedules.stampCoverage(executor, p, scopes, limits)),
        fireSlots: params => inQueue(executor => schedules.fireSlots(executor, p, params)),
        readDatabaseLanes: lanes => schedules.readDatabaseLanes(adapter.queue, p, lanes),
        readAllDatabaseLanes: handled => schedules.readAllDatabaseLanes(adapter.queue, p, handled),
        coverLanes: ({ insert, stamp, since }, limits) => inQueue(async (executor) => {
            if (insert.length) {
                await schedules.insertCoverage(executor, p, laneScopes(insert, since));
            }

            if (stamp.length) {
                await schedules.stampCoverage(executor, p, laneScopes(stamp, since), limits);
            }
        }),
        fireDatabaseSlots: params => inQueue(executor => schedules.fireDatabaseSlots(executor, p, params)),
        writeSchedules: (executor, call) => (family === 'postgres'
            ? postgresScheduleWrites.writeSchedules(executor, p, call)
            : mysqlScheduleWrites.writeSchedules(executor, p, call)),
        ...createPauseStore(adapter, p),
        forgetPausedLanes: () => {
            pausedSeen = null;
        },
    };
}
