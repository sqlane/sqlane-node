// The fire of scheduled times: one short queue transaction, the same steps on every dialect. The SQL of each dialect
// is in <dialect>_schedules.js; the decision is schedule_decision.js. See docs/design.md › Schedules.
import { coverageStartOf, decideScheduledTime } from '../schedule_decision.js';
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
 * @property {string | null} definitionHash
 * @property {number | null} nextMs
 * @property {{ coveredSinceMs: number, lastFiredMs: number | null } | null} [coverage] Under the lock of a fire:
 *     the coverage row of its scope, as stored; null: none.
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
 * The writes to a row after a decision.
 * @typedef {object} RowWrite
 * @property {string} id
 * @property {number | null} slot The new latest handled time; null: keep it.
 * @property {number | null} nextMs
 * @property {number | null} fireAtMs
 * @property {{ id: string, late: boolean } | null} job The new last job; null: keep it.
 * @property {import('../schedule.js').ScheduleCopy | null} copy Null: keep the row's copy.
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
 */

/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {import('../new_job.js').NewJob} NewJob */
/** @typedef {{ enqueueToken: string, notifyChannel: string | null }} InsertOptions */
/** @typedef {{ dbNowMs: number | null, rows: ScheduleRow[] }} LockedRows */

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
    const { candidates, buildJob, notifyChannel, now, hooks, limits } = params;
    const missing = candidates.filter(candidate => candidate.insertMissing);

    if (missing.length) {
        await statements.insertMissing(executor, p, missing);
    }

    const sentAt = now();
    const { dbNowMs, rows } = await statements.lockRows(executor, p, candidates.map(candidate => candidate.id));
    const clock = dbNowMs === null ? null : { dbNowMs, sentAt, receivedAt: now() };

    await hooks?.afterLock?.();

    const rowsById = new Map(rows.map(row => [row.id, row]));
    /** @type {FireResult} */
    const result = { clock, decided: [], busy: [], deferred: [] };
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
    const write = (candidate, row, handled, job) => writes.push({
        id: candidate.id,
        slot: handled ? candidate.slot : null,
        nextMs: candidate.nextMs,
        fireAtMs: candidate.nextDueMs,
        job,
        copy: row.definitionHash === candidate.copy.hash ? null : candidate.copy,
    });

    for (const candidate of candidates) {
        const row = rowsById.get(candidate.id);

        if (!row || dbNowMs === null) {
            result.busy.push(candidate.id);
            continue;
        }

        const { decision, late } = decideScheduledTime(candidate, {
            definedIn: row.definedIn,
            paused: row.pausedAtMs !== null,
            floorMs: row.lastSlotMs ?? row.createdAtMs,
            coveredSinceMs: coverageStartOf(row.coverage ?? null, dbNowMs, limits.gapMs),
            // The probe of the unfinished jobs runs once, for the times to add
            hasUnfinishedJob: false,
        }, dbNowMs, limits);

        if (decision === 'deferred') {
            result.deferred.push(candidate.id);
        } else if (decision === 'add') {
            toAdd.push({ candidate, row, late });
        } else {
            // A time that passed with no runner and that catchUp does not add: the row's next time moves on
            if (decision === 'skipped_no_runner') {
                write(candidate, row, false, null);
            }

            result.decided.push(decidedOf(candidate, late, decision));
        }
    }

    const preventing = toAdd.filter(({ candidate }) => candidate.overlap === 'prevent');
    const toProbe = preventing.map(({ candidate: { lane, key } }) => ({ lane, key }));
    const unfinished = toProbe.length ? await statements.findUnfinished(executor, p, toProbe) : new Set();
    const added = [];

    for (const item of toAdd) {
        if (item.candidate.overlap === 'prevent' && unfinished.has(item.candidate.id)) {
            // Handled without a job
            write(item.candidate, item.row, true, null);
            result.decided.push(decidedOf(item.candidate, item.late, 'overlap_dropped'));
        } else {
            added.push(item);
        }
    }

    const jobs = added.map(({ candidate, late }) => buildJob(candidate, late));
    const created = jobs.length
        ? await statements.insertJobs(executor, p, jobs, { enqueueToken: enqueueToken(), notifyChannel })
        : new Set();

    await hooks?.afterInsert?.();

    for (const [index, { candidate, row, late }] of added.entries()) {
        const jobId = jobs[index].id;

        write(candidate, row, true, { id: jobId, late });
        result.decided.push({ ...decidedOf(candidate, late, 'add'), jobId, created: created.has(jobId) });
    }

    if (writes.length) {
        writes.sort((a, b) => (a.id < b.id ? -1 : 1));
        await statements.updateRows(executor, p, writes);
    }

    return result;
}
