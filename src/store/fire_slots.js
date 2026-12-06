// The fire of scheduled times: one short queue transaction, the same steps on every dialect. The SQL of each dialect
// is in <dialect>_schedules.js; the decision is schedule_decision.js. See docs/design.md › Schedules.
import { coverageStartOf, decideScheduledTime, dueOf, latestDueTime, nextAndDue } from '../schedule_decision.js';
import { timingOfStored } from '../schedule_timing.js';
import { toErrorJson } from '../error_json.js';
import { hasLabels } from './schedule_labels.js';
import { createMonotonicUlid } from '../ulid.js';

const enqueueToken = createMonotonicUlid();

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
export function floorOf(row) {
    const handled = row.lastSlotMs ?? row.createdAtMs;
    const resumed = row.resumedAtMs ?? null;

    return resumed === null || resumed < handled ? handled : resumed;
}

/**
 * @param {SlotCandidate} candidate
 * @param {boolean} late
 * @param {import('../schedule_decision.js').Decision} outcome
 * @returns {DecidedSlot}
 */
function decidedOf(candidate, late, outcome) {
    const { id, lane, key, slot } = candidate;

    return { id, lane, key, slot, late, outcome, jobId: null, created: false };
}

/**
 * Locks the rows of the candidates, decides each time, inserts the jobs of the added times and writes the rows. Call
 * it in a queue transaction.
 * @param {import('../types.js').Executor} executor
 * @param {string} p The table prefix.
 * @param {FireStatements} statements
 * @param {FireParams} params
 * @returns {Promise<FireResult>}
 */
export async function runFire(executor, p, statements, params) {
    const { candidates, now, hooks } = params;
    const missing = candidates.filter(candidate => candidate.insertMissing);

    if (missing.length) {
        await statements.insertMissing(executor, p, missing);
    }

    const sentAt = now();
    const { dbNowMs, rows } = await statements.lockRows(executor, p, candidates.map(candidate => candidate.id));
    const clock = dbNowMs === null ? null : { dbNowMs, sentAt, receivedAt: now() };

    await hooks?.afterLock?.();

    return fireLocked(executor, p, params, {
        statements,
        clock,
        candidates,
        rowsById: new Map(rows.map(row => [row.id, row])),
        kind: 'code',
    });
}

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
export async function runDatabaseFire(executor, p, statements, params) {
    const { lane, limit, now, hooks } = params;
    const sentAt = now();
    const { dbNowMs, rows } = await /** @type {NonNullable<FireStatements['lockDue']>} */ (statements.lockDue)(
        executor, p, lane, { limit, exclude: params.exclude ?? [] },
    );

    if (dbNowMs === null || !rows.length) {
        return { clock: null, decided: [], busy: [], deferred: [], failed: [], unreadable: [], locked: 0 };
    }

    const clock = { dbNowMs, sentAt, receivedAt: now() };

    await hooks?.afterLock?.();

    /** @type {SlotCandidate[]} */
    const candidates = [];
    /** @type {string[]} */
    const unreadable = [];

    for (const row of rows) {
        const timing = timingOfStored({
            cron: row.cron,
            timeZone: row.timeZone,
            every: row.everyMs,
            everyFromMs: row.everyFromMs,
        });
        // The latest time whose due time has come: the earlier ones are superseded
        const slot = timing && (latestDueTime(timing, row.offsetMs, dbNowMs) ?? row.nextMs);

        if (!timing || slot === null || row.payloadJson === null) {
            unreadable.push(row.id);
            continue;
        }

        const { nextMs, nextDueMs } = nextAndDue(timing, row.offsetMs, slot);

        candidates.push({
            id: row.id,
            lane: row.lane,
            key: row.key,
            slot,
            due: dueOf(slot, row.offsetMs, nextMs),
            nextMs,
            nextDueMs,
            catchUp: row.catchUp,
            overlap: row.overlap,
            // The row's own hash: no copy is written
            copy: {
                cron: row.cron,
                timeZone: row.timeZone,
                everyMs: row.everyMs,
                everyFromMs: row.everyFromMs,
                payloadJson: row.payloadJson,
                labelsJson: row.labelsJson ?? '{}',
                catchUp: row.catchUp,
                overlap: row.overlap,
                jitterMs: row.jitterMs,
                offsetMs: row.offsetMs,
                hash: /** @type {string} */ (row.definitionHash),
            },
            payloadJson: row.payloadJson,
        });
    }

    candidates.sort((a, b) => (a.id < b.id ? -1 : 1));

    const result = await fireLocked(executor, p, params, {
        statements,
        clock,
        candidates,
        rowsById: new Map(rows.map(row => [row.id, row])),
        kind: 'database',
    });

    return { ...result, unreadable, locked: rows.length };
}

/**
 * @typedef {object} LockedState
 * @property {FireStatements} statements
 * @property {ClockSample | null} clock
 * @property {SlotCandidate[]} candidates
 * @property {Map<string, ScheduleRow>} rowsById
 * @property {'code' | 'database'} kind Database: every decided time moves the row's next time (its `fire_at` would
 *     stay due).
 */

/**
 * Decides the times of the locked rows, inserts the jobs of the added ones and writes the rows.
 * @param {import('../types.js').Executor} executor
 * @param {string} p
 * @param {Pick<FireParams, 'buildJob' | 'notifyChannel' | 'limits' | 'hooks'>} params
 * @param {LockedState} state
 * @returns {Promise<FireResult>}
 */
async function fireLocked(executor, p, params, state) {
    const { buildJob, notifyChannel, hooks, limits } = params;
    const { statements, clock, candidates, rowsById, kind } = state;
    const dbNowMs = clock?.dbNowMs ?? null;
    /** @type {Required<FireResult>} */
    const result = { clock, decided: [], busy: [], deferred: [], failed: [], unreadable: [], locked: rowsById.size };
    /** @type {{ candidate: SlotCandidate, row: ScheduleRow, late: boolean }[]} */
    const toAdd = [];
    /** @type {RowWrite[]} */
    const writes = [];
    /**
     * @param {SlotCandidate} candidate
     * @param {ScheduleRow} row
     * @param {boolean} handled
     * @param {{ id: string, late: boolean } | null} job
     * @returns {number}
     */
    const write = (candidate, row, handled, job) => {
        const copy = row.definitionHash === candidate.copy.hash ? null : candidate.copy;

        return writes.push({
            id: candidate.id,
            slot: handled ? candidate.slot : null,
            nextMs: candidate.nextMs,
            fireAtMs: candidate.nextDueMs,
            job,
            copy,
            ...copy && { labeled: hasLabels(row.labelsJson) || hasLabels(copy.labelsJson) },
            ...(handled || job) && row.problem && { clearProblem: true },
        });
    };

    for (const candidate of candidates) {
        const row = rowsById.get(candidate.id);

        if (!row || dbNowMs === null) {
            result.busy.push(candidate.id);
            continue;
        }

        const { decision, late } = decideScheduledTime(candidate, {
            definedIn: row.definedIn,
            firedAs: kind,
            paused: row.pausedAtMs !== null,
            floorMs: floorOf(row),
            coveredSinceMs: coverageStartOf(row.coverage ?? null, dbNowMs, limits.gapMs),
            // The probe of the unfinished jobs runs once, for the times to add
            hasUnfinishedJob: false,
        }, dbNowMs, limits);

        if (decision === 'deferred') {
            result.deferred.push(candidate.id);

            // A database-defined row waits for its due time: its fire_at would come back at each pass
            if (kind === 'database') {
                writes.push({ id: candidate.id, slot: null, nextMs: row.nextMs, fireAtMs: candidate.due, job: null,
                    copy: null });
            }
        } else if (decision === 'add') {
            toAdd.push({ candidate, row, late });
        } else {
            // A time that passed with no runner and that catchUp does not add: the row's next time moves on. A
            // database-defined row moves on whatever the decision: its due fire_at would come back at each pass
            if (decision === 'skipped_no_runner' || kind === 'database') {
                write(candidate, row, false, null);
            }

            result.decided.push(decidedOf(candidate, late, decision));
        }
    }

    const preventing = toAdd.filter(({ candidate }) => candidate.overlap === 'prevent');
    const toProbe = preventing.map(({ candidate: { lane, key } }) => ({ lane, key }));
    const unfinished = toProbe.length ? await statements.findUnfinished(executor, p, toProbe) : new Set();
    /** @type {{ candidate: SlotCandidate, row: ScheduleRow, late: boolean, job: NewJob }[]} */
    const added = [];

    for (const item of toAdd) {
        if (item.candidate.overlap === 'prevent' && unfinished.has(item.candidate.id)) {
            // Handled without a job
            write(item.candidate, item.row, true, null);
            result.decided.push(decidedOf(item.candidate, item.late, 'overlap_dropped'));
            continue;
        }

        try {
            added.push({ ...item, job: buildJob(item.candidate, item.late) });
        } catch (error) {
            // Not handled: the row keeps its next and due times, for the runners that can build it; it records the
            // problem, counted across the runners. This process waits before it tries again (its caller)
            const { id, lane, key, slot } = item.candidate;
            const known = item.row.problem?.reason === 'job_not_added' ? item.row.problem : null;
            const tries = (known?.tries ?? 0) + 1;

            writes.push({
                id,
                slot: null,
                nextMs: null,
                fireAtMs: null,
                job: null,
                copy: null,
                keepTimes: true,
                problem: {
                    sinceMs: known?.sinceMs ?? /** @type {number} */ (dbNowMs),
                    scheduledAtMs: slot,
                    tries,
                    errorJson: JSON.stringify(toErrorJson(error)),
                },
            });
            result.failed.push({ id, lane, key, slot, error, failedTriesInARow: tries });
        }
    }

    const jobs = added.map(({ job }) => job);
    const created = jobs.length
        ? await statements.insertJobs(executor, p, jobs, { enqueueToken: enqueueToken(), notifyChannel })
        : new Set();

    await hooks?.afterInsert?.();

    for (const { candidate, row, late, job } of added) {
        write(candidate, row, true, { id: job.id, late });
        result.decided.push({ ...decidedOf(candidate, late, 'add'), jobId: job.id, created: created.has(job.id) });
    }

    if (writes.length) {
        writes.sort((a, b) => (a.id < b.id ? -1 : 1));
        await statements.updateRows(executor, p, writes);
    }

    return result;
}
