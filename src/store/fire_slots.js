// The fire of scheduled times: one short queue transaction, the same steps on every dialect. The SQL of each dialect
// is in <dialect>_schedules.js; the decision is schedule_decision.js. See docs/design.md › Schedules.
import { coverageStartOf, decideScheduledTime, dueOf, latestDueTime, nextAndDue } from '../schedule_decision.js';
import { timingOfStored } from '../schedule_timing.js';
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
 * @property {{ id: string, lane: string, key: string, slot: number, error: unknown }[]} [failed] A
 *     database-defined schedule whose job could not be built: its row waits for `retryDelayMs`, its time not handled.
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
 * @property {(candidate: SlotCandidate, late: boolean) => NewJob} buildJob Throws: the row waits, see `retryDelayMs`.
 * @property {(id: string) => number} retryDelayMs The wait of a row whose job could not be built.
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
 * @property {{ id: string, late: boolean } | null} job The new last job; null: keep it.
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
 * @property {(executor: Executor, p: string, lane: string, limit: number) => Promise<{ dbNowMs: number | null,
 *     rows: DueRow[] }>} [lockDue] The due database-defined rows of a lane, the soonest first, `FOR UPDATE SKIP
 *     LOCKED`, with the coverage of the lane's scope `''` (not locked).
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
        retryDelayMs: null,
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
        executor, p, lane, limit,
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
        retryDelayMs: params.retryDelayMs,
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
 *     stay due), and a job that cannot be built waits.
 * @property {((id: string) => number) | null} retryDelayMs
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
    const { statements, clock, candidates, rowsById, kind, retryDelayMs } = state;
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

        if (!retryDelayMs) {
            added.push({ ...item, job: buildJob(item.candidate, item.late) });
            continue;
        }

        try {
            added.push({ ...item, job: buildJob(item.candidate, item.late) });
        } catch (error) {
            // Not handled: the row keeps its next time, and its fire waits
            const { id, lane, key, slot } = item.candidate;

            writes.push({
                id,
                slot: null,
                nextMs: item.row.nextMs,
                fireAtMs: /** @type {number} */ (dbNowMs) + retryDelayMs(id),
                job: null,
                copy: null,
            });
            result.failed.push({ id, lane, key, slot, error });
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
