// `schedules.pause`, `resume`, `remove`, `moveToLane` and `runNow`. The params are checked first
// (schedule_targets.js). Then one transaction (`mode: 'atomic'`: the caller's, or sqlane's own on a pool) or one per
// page of 1000 (`'batches'`, on the queue's pool): find the rows by plain reads, lock them by primary key in id order,
// check them again (a `matching` row must still match), decide (a refusal throws before any write), write. After the
// commit: the wakes, and the events of the cancelled jobs. The SQL is in store/schedule_bulk.js. See docs/design.md ›
// Schedules.
import { InvalidOptionsError, ScheduleDefinedInCodeError, ScheduleNotFoundError } from './errors.js';
import { withSchemaError } from './global_pauses.js';
import { buildNewJob } from './new_job.js';
import { nextAndDue } from './schedule_decision.js';
import { checkMove, checkRunNow, checkTargets } from './schedule_targets.js';
import { timingOfStored } from './schedule_timing.js';
import { insertJobsMariadb } from './store/mariadb_enqueue.js';
import { insertJobsMysql } from './store/mysql_enqueue.js';
import { insertJobsPostgres } from './store/postgres_enqueue.js';
import { underSavepoint } from './store/savepoint.js';
import {
    deleteSchedules,
    lockSchedules,
    moveSchedules,
    notifyScheduleLanes,
    readForRun,
    readKeysOfLane,
    readDbNow,
    readNamed,
    readScope,
    readUnfinishedJobs,
    writePauses,
} from './store/schedule_bulk.js';
import { deleteLabels, moveLabels } from './store/schedule_labels.js';
import { insertUnfinished } from './store/schedule_unfinished.js';
import { isQuickRetryError } from './transient_error.js';
import { createMonotonicUlid, ulidAt } from './ulid.js';

/** Rows per page of a `matching` read, and per transaction of `'batches'` */
const PAGE = 1000;
/** Keys of `conflictingKeys` */
const MAX_CONFLICTING_KEYS = 1000;
/** Tries of a transaction of sqlane's own, on a deadlock or a serialization failure */
const MAX_OWN_TRIES = 3;
const enqueueToken = createMonotonicUlid();

/** @typedef {import('./types.js').Executor} Executor */
/** @typedef {import('./schedule_targets.js').TargetCall} TargetCall */
/** @typedef {import('./store/schedule_bulk.js').LockedSchedule} LockedSchedule */

/**
 * What a transaction did.
 * @typedef {object} Outcome
 * @property {number} matched
 * @property {number} affected
 * @property {{ lane: string, key: string }[]} notFound
 * @property {string[]} lanes The lanes whose runners read their schedules again.
 * @property {import('./jobs_bulk.js').Outcome | null} cancelled
 * @property {{ id: string, lane: string, key: string } | null} last The last row of the page read.
 * @property {number} pageSize The rows of the page read.
 */

/**
 * @typedef {object} ScheduleBulkParams
 * @property {import('./types.js').Adapter<any>} adapter
 * @property {string} tablePrefix
 * @property {import('./defaults.js').ResolvedDefaults} defaults
 * @property {number} maxPayloadBytes
 * @property {string | null} notifyChannel
 * @property {(connection: unknown, lane: string, owned: boolean) => void} wake The runners of a lane read its
 *     schedules again.
 * @property {(connection: unknown, lane: string) => void} onCreated After a job is added in the caller's transaction:
 *     the wake of its lane, at the commit.
 * @property {(lane: string, committed: boolean) => void} wakeFor The wake of a lane that got a job.
 * @property {import('./jobs_bulk.js').WaitingCancel} cancels
 */

/**
 * @param {LockedSchedule} row
 * @param {import('./store/schedule_bulk.js').Scope} scope
 * @returns {boolean} It matches the scope as it is now.
 */
function matches(row, scope) {
    return (scope.lane === null || row.lane === scope.lane)
        && (scope.definedIn === null || row.definedIn === scope.definedIn)
        && Object.entries(scope.labels ?? {}).every(([name, value]) => row.labels[name] === value);
}

/**
 * @param {LockedSchedule} row
 * @param {number} afterMs
 * @returns {{ nextMs: number | null, fireAtMs: number | null }} The first time after an instant, by the stored
 *     timing; nulls when this version cannot read it.
 */
function nextOf(row, afterMs) {
    const timing = timingOfStored({ cron: row.cron, timeZone: row.timeZone, every: row.everyMs,
        everyFromMs: row.everyFromMs });

    if (!timing) {
        return { nextMs: null, fireAtMs: null };
    }

    const { nextMs, nextDueMs } = nextAndDue(timing, row.offsetMs, afterMs);

    return { nextMs, fireAtMs: nextDueMs };
}

/**
 * @param {import('./schedule_targets.js').TargetCall} call
 * @returns {import('./store/schedule_bulk.js').Scope} Its `matching`.
 */
const scopeOf = call => /** @type {import('./store/schedule_bulk.js').Scope} */ (call.scope);

/**
 * @param {import('./schedule_targets.js').TargetCall} call A remove without allowCodeDefined.
 * @param {readonly { id: string, lane: string, key: string }[]} inCode Its code-defined schedules.
 * @throws {ScheduleDefinedInCodeError} When there is one.
 */
function refuseInCode(call, inCode) {
    if (inCode.length) {
        throw new ScheduleDefinedInCodeError(`${call.where}: ${inCode.map(row => row.id).join(', ')} ${
            inCode.length === 1 ? 'is' : 'are'} defined in code: removed only with allowCodeDefined: true`, {
            schedules: inCode.map(({ lane, key }) => ({ lane, key })),
        });
    }
}

/**
 * @param {ScheduleBulkParams} params
 * @returns {Pick<import('./sqlane.js').SqlaneSchedules, 'pause' | 'resume' | 'remove' | 'moveToLane' | 'runNow'>}
 */
export function createScheduleBulk({
    adapter,
    tablePrefix: p,
    defaults,
    maxPayloadBytes,
    notifyChannel,
    wake,
    onCreated,
    wakeFor,
    cancels,
}) {
    const family = adapter.dialect === 'postgres' ? 'postgres' : 'mysql';
    /**
     * @param {Executor} executor
     * @returns {import('./store/schedule_bulk.js').Db}
     */
    const db = executor => ({ executor, family, p });

    /**
     * Runs a step in a transaction: sqlane's own on a pool (again after a deadlock), else the caller's (PostgreSQL:
     * under a savepoint, so that a failed statement leaves the transaction usable; MySQL and MariaDB: none, as a
     * refusal is decided before any write).
     * @template T
     * @param {unknown} connection Undefined: the queue's pool.
     * @param {(executor: Executor) => Promise<T>} step
     * @returns {Promise<{ result: T, owned: boolean }>}
     */
    async function inTransaction(connection, step) {
        for (let tries = 1; ; tries++) {
            const ownRun = connection === undefined
                ? adapter.queueTransaction(step)
                : adapter.poolTransaction?.(/** @type {any} */ (connection), step) ?? null;

            if (!ownRun) {
                break;
            }

            try {
                // oxlint-disable-next-line no-await-in-loop -- one try after the other
                return { result: await ownRun, owned: true };
            } catch (error) {
                if (!isQuickRetryError(error) || tries >= MAX_OWN_TRIES) {
                    throw error;
                }
            }
        }

        if (family !== 'postgres') {
            return { result: await adapter.inTransaction(/** @type {any} */ (connection), step), owned: false };
        }

        /** @type {{ value: T }} */
        let done = /** @type {any} */ (null);
        const error = await adapter.inTransaction(/** @type {any} */ (connection), executor => underSavepoint(
            executor,
            'sqlane_schedules',
            async (inner) => {
                done = { value: await step(inner) };
            },
        ));

        if (error) {
            throw error;
        }

        return { result: done.value, owned: false };
    }

    /**
     * The rows of a call in one transaction, locked: the named ones that exist, or the matching ones (all of them, or
     * one page for `'batches'`).
     * @param {Executor} executor
     * @param {TargetCall} call
     * @param {{ lane: string, key: string } | null} after `'batches'`: the last row of the previous page.
     * @returns {Promise<{ dbNowMs: number, rows: LockedSchedule[], notFound: { lane: string, key: string }[],
     *     last: { id: string, lane: string, key: string } | null, pageSize: number }>}
     */
    async function lockTargets(executor, call, after) {
        if (call.named) {
            const found = await readNamed(db(executor), call.named.map(ref => ref.id));
            const rows = found.length ? await lockSchedules(db(executor), found.toSorted()) : [];
            // The time of a pause or resume: after the locks, which may wait (the reasons stay oldest first)
            const dbNowMs = rows.length && call.reason ? await readDbNow(db(executor)) : 0;
            const locked = new Set(rows.map(row => row.id));
            const notFound = call.named.filter(ref => !locked.has(ref.id)).map(({ lane, key }) => ({ lane, key }));

            if (notFound.length && call.ifNotFound === 'throw') {
                throw new ScheduleNotFoundError(`${call.where}: no schedule ${notFound.map(ref => `${ref.lane}:${
                    ref.key}`).join(', ')}`, { schedules: notFound });
            }

            return { dbNowMs, rows, notFound, last: null, pageSize: 0 };
        }

        const scope = /** @type {import('./store/schedule_bulk.js').Scope} */ (call.scope);
        /** @type {{ id: string, lane: string, key: string }[]} */
        const found = [];
        let from = after;

        for (;;) {
            // oxlint-disable-next-line no-await-in-loop -- page after page
            const page = await readScope(db(executor), scope, { after: from, limit: PAGE });

            found.push(...page);

            if (page.length < PAGE || call.mode === 'batches') {
                break;
            }

            from = /** @type {{ id: string, lane: string, key: string }} */ (page.at(-1));
        }

        const locked = found.length ? await lockSchedules(db(executor), found.map(row => row.id).toSorted()) : [];
        // The time of a pause or resume: after the locks, which may wait (the reasons stay oldest first)
        const dbNowMs = locked.length && call.reason ? await readDbNow(db(executor)) : 0;
        const rows = locked.filter(row => matches(row, scope));

        return { dbNowMs, rows, notFound: [], last: found.at(-1) ?? null, pageSize: found.length };
    }

    /**
     * @param {'pause' | 'resume' | 'remove'} method
     * @param {TargetCall} call
     * @param {Executor} executor
     * @param {{ lane: string, key: string } | null} after
     * @returns {Promise<Outcome>}
     */
    async function applyTargets(method, call, executor, after) {
        const { dbNowMs, rows, notFound, last, pageSize } = await lockTargets(executor, call, after);
        /** @type {Outcome} */
        const outcome = { matched: rows.length, affected: 0, notFound, lanes: [], cancelled: null, last, pageSize };

        if (!rows.length) {
            return outcome;
        }

        if (method === 'remove') {
            if (!call.allowCodeDefined) {
                refuseInCode(call, rows.filter(row => row.definedIn === 'code'));
            }

            if (call.cancelWaitingJobs) {
                // Schedule rows, then jobs: the lock order of the fires
                const jobIds = await readUnfinishedJobs(db(executor), rows);

                outcome.cancelled = jobIds.length ? await cancels.cancelWaiting(executor, jobIds) : null;
            }

            await deleteLabels(db(executor), rows);
            await deleteSchedules(db(executor), rows.map(row => row.id));
            outcome.affected = rows.length;

            return outcome;
        }

        /** @type {import('./store/schedule_bulk.js').PauseWrite[]} */
        const writes = [];
        const lanes = new Set();

        for (const row of rows) {
            const has = row.pauses.some(pause => pause.reason === call.reason);

            if (method === 'pause' && !has) {
                writes.push({
                    id: row.id,
                    pauses: [...row.pauses, { reason: call.reason, pausedAt: dbNowMs }],
                    resumedAtMs: null,
                    nextMs: null,
                    fireAtMs: null,
                });
            } else if (method === 'resume' && has) {
                const pauses = row.pauses.filter(pause => pause.reason !== call.reason);

                if (pauses.length) {
                    writes.push({ id: row.id, pauses, resumedAtMs: null, nextMs: null, fireAtMs: null });
                } else {
                    // No backlog: the first time after the resume
                    writes.push({ id: row.id, pauses, resumedAtMs: dbNowMs, ...nextOf(row, dbNowMs) });
                    lanes.add(row.lane);
                }
            }
        }

        if (writes.length) {
            await writePauses(db(executor), writes);
        }

        outcome.affected = writes.length;
        outcome.lanes = [...lanes].toSorted();

        if (outcome.lanes.length && notifyChannel) {
            await notifyScheduleLanes(executor, notifyChannel, outcome.lanes);
        }

        return outcome;
    }

    /**
     * After a commit (`owned`), or a call in the caller's transaction: the wakes and the cancel events.
     * @param {unknown} connection
     * @param {Outcome} outcome
     * @param {boolean} owned
     */
    function afterWrite(connection, outcome, owned) {
        for (const lane of outcome.lanes) {
            wake(connection, lane, owned);
        }

        if (outcome.cancelled) {
            if (owned) {
                cancels.afterOwnedCommit(outcome.cancelled);
            } else {
                cancels.afterCallerCall(connection, outcome.cancelled);
            }
        }
    }

    /**
     * @param {'pause' | 'resume' | 'remove'} method
     * @param {unknown} params
     * @param {number} extra
     * @returns {Promise<any>} With `cancelledJobCount` for a remove.
     */
    async function runTargets(method, params, extra) {
        const call = checkTargets(method, params, extra);
        /** @type {{ lane: string, key: string }[]} */
        const notFound = [];
        const total = { matchedCount: 0, affectedCount: 0, notFound, cancelledJobCount: 0 };
        /**
         * @param {Outcome} outcome
         */
        const add = (outcome) => {
            total.matchedCount += outcome.matched;
            total.affectedCount += outcome.affected;
            total.notFound.push(...outcome.notFound);
            total.cancelledJobCount += outcome.cancelled?.count ?? 0;
        };

        await withSchemaError(call.where, async () => {
            if (call.mode === 'atomic') {
                const { result, owned } = await inTransaction(call.connection, executor => applyTargets(method, call,
                    executor, null));

                afterWrite(call.connection, result, owned);
                add(result);

                return;
            }

            // A remove of code-defined schedules without allowCodeDefined is refused before the first batch, so that
            // nothing is removed (one read; a code-defined row stored by a runner meanwhile is refused at its batch)
            if (method === 'remove' && !call.allowCodeDefined && call.scope?.definedIn !== 'database') {
                refuseInCode(call, await readScope(db(adapter.queue), { ...scopeOf(call), definedIn: 'code' },
                    { after: null, limit: PAGE }));
            }

            /** @type {{ lane: string, key: string } | null} */
            let from = null;

            for (;;) {
                /** @type {{ lane: string, key: string } | null} */
                const start = from;
                /** @type {{ result: Outcome }} */
                // oxlint-disable-next-line no-await-in-loop -- one page after the other
                const { result } = await inTransaction(undefined, executor => applyTargets(method, call, executor,
                    start));

                afterWrite(undefined, result, true);
                add(result);

                if (result.pageSize < PAGE || !result.last) {
                    break;
                }

                from = result.last;
            }
        });

        return method === 'remove'
            ? total
            : { matchedCount: total.matchedCount, affectedCount: total.affectedCount, notFound: total.notFound };
    }

    /**
     * One transaction of a move: a page of the database-defined schedules of `from`.
     * @param {Executor} executor
     * @param {{ from: string, to: string, mode: 'atomic' | 'batches' }} call
     * @param {{ lane: string, key: string } | null} start
     * @returns {Promise<{ moved: number, conflicting: string[], last: { id: string, lane: string, key: string } | null,
     *     pageSize: number }>}
     */
    async function movePage(executor, call, start) {
        const scope = { lane: call.from, labels: null, definedIn: /** @type {const} */ ('database') };
        /** @type {{ id: string, lane: string, key: string }[]} */
        const found = [];
        let from = start;

        for (;;) {
            // oxlint-disable-next-line no-await-in-loop -- page after page
            const page = await readScope(db(executor), scope, { after: from, limit: PAGE });

            found.push(...page);

            if (page.length < PAGE || call.mode === 'batches') {
                break;
            }

            from = /** @type {{ id: string, lane: string, key: string }} */ (page.at(-1));
        }

        /** @type {string[]} */
        const conflicting = [];
        let moved = 0;

        for (let index = 0; index < found.length; index += PAGE) {
            const chunk = found.slice(index, index + PAGE);
            // oxlint-disable-next-line no-await-in-loop -- chunk after chunk
            const taken = await readKeysOfLane(db(executor), call.to, chunk.map(row => row.key));
            const free = chunk.filter(row => !taken.has(row.key));

            conflicting.push(...chunk.filter(row => taken.has(row.key)).map(row => row.key));

            const locked = free.length
                // oxlint-disable-next-line no-await-in-loop -- chunk after chunk
                ? await lockSchedules(db(executor), free.map(row => row.id).toSorted())
                : [];
            const rows = locked.filter(row => matches(row, scope));

            // The schedules first: a key that `to` got meanwhile fails this statement alone (a duplicate key, rolled
            // back by itself on MySQL), before any label row of the chunk moved
            // oxlint-disable-next-line no-await-in-loop -- chunk after chunk
            await moveSchedules(db(executor), rows.map(row => row.id), call.to);
            // oxlint-disable-next-line no-await-in-loop -- chunk after chunk
            await moveLabels(db(executor), rows, call.to);
            moved += rows.length;
        }

        if (moved && notifyChannel) {
            await notifyScheduleLanes(executor, notifyChannel, [call.to]);
        }

        return { moved, conflicting, last: found.at(-1) ?? null, pageSize: found.length };
    }

    return {
        pause: (params, ...extra) => runTargets('pause', params, extra.length),
        resume: (params, ...extra) => runTargets('resume', params, extra.length),
        remove: (params, ...extra) => runTargets('remove', params, extra.length),
        moveToLane: async (params, ...extra) => {
            const call = checkMove(params, extra.length);
            const where = 'schedules.moveToLane';
            let movedCount = 0;
            /** @type {string[]} */
            const conflictingKeys = [];
            let conflictingCount = 0;

            await withSchemaError(where, async () => {
                /** @type {{ lane: string, key: string } | null} */
                let from = null;

                for (;;) {
                    /** @type {{ lane: string, key: string } | null} */
                    const start = from;
                    /** @type {{ result: Awaited<ReturnType<typeof movePage>>, owned: boolean }} */
                    // oxlint-disable-next-line no-await-in-loop -- one page after the other
                    const { result, owned } = await inTransaction(
                        call.mode === 'batches' ? undefined : call.connection,
                        executor => movePage(executor, call, start),
                    );

                    if (result.moved) {
                        wake(call.connection, call.to, owned);
                    }

                    movedCount += result.moved;
                    conflictingCount += result.conflicting.length;
                    conflictingKeys.push(...result.conflicting.slice(0, MAX_CONFLICTING_KEYS - conflictingKeys.length));

                    if (call.mode === 'atomic' || result.pageSize < PAGE || !result.last) {
                        break;
                    }

                    from = result.last;
                }
            });

            return { movedCount, conflictingKeys, conflictingCount };
        },
        runNow: async (params, ...extra) => {
            const call = checkRunNow(params, extra.length);
            const where = 'schedules.runNow';
            const { result: jobId, owned } = await withSchemaError(where, () => inTransaction(call.connection,
                async (executor) => {
                    const read = await readForRun(db(executor), call.id);

                    if (!read.found) {
                        throw new ScheduleNotFoundError(`${where}: no schedule ${call.id}`, {
                            schedules: [{ lane: call.lane, key: call.key }],
                        });
                    }

                    if (read.payloadJson === null) {
                        throw new InvalidOptionsError(`${where}: ${call.id} has no stored payload yet: a runner of `
                            + 'this version stores it at its start');
                    }

                    // No jitter; the id holds the database time of the call
                    const job = buildNewJob({
                        lane: call.lane,
                        definition: call.definition,
                        defaults,
                        payload: JSON.parse(read.payloadJson),
                        options: undefined,
                        maxPayloadBytes,
                        slot: { at: read.dbNowMs, key: call.key, runNow: ulidAt(read.dbNowMs) },
                    });

                    if (family === 'postgres') {
                        await insertJobsPostgres(executor, p, [job], { enqueueToken: enqueueToken(), notifyChannel });
                    } else {
                        await (adapter.dialect === 'mariadb' ? insertJobsMariadb : insertJobsMysql)(executor, p, [job],
                            enqueueToken());
                    }

                    await insertUnfinished(executor, family, p, [job.id]);

                    return job.id;
                }));

            if (owned) {
                wakeFor(call.lane, true);
            } else {
                onCreated(call.connection, call.lane);
            }

            return { jobId };
        },
    };
}
