// The schedules on MySQL, and on MariaDB (mariadb_schedules.js): their rows, their coverage, and the fire of their
// scheduled times. The SQL is the same on both; only the insert of the jobs differs. See docs/design.md › Schedules.
import { scheduleJobsOf } from '../schedule_ids.js';
import { runDatabaseFire, runFire } from './fire_slots.js';
import { insertJobsMysql } from './mysql_enqueue.js';
import { hasLabels, rebuildLabels } from './schedule_labels.js';
import { copyColumns, definitionOf, runRegister } from './schedule_rows.js';
import { problemOf } from './postgres_schedules.js';
import { epochMs as sqlEpochMs, msOrNull, skipReadCap } from './schedule_sql.js';

const NOW_MS = sqlEpochMs('mysql', 'UTC_TIMESTAMP(3)');
const epochMs = (/** @type {string} */ column) => sqlEpochMs('mysql', column);
/** The columns of a row, as toScheduleRow reads them */
const ROW_COLUMNS = `s.id, s.lane, s.\`key\`, s.defined_in, s.last_job_id, s.definition_hash,
    ${epochMs('s.last_slot_at')} AS last_slot_ms, ${epochMs('s.created_at')} AS created_at_ms,
    ${epochMs('s.paused_at')} AS paused_at_ms, ${epochMs('s.next_scheduled_at')} AS next_ms,
    ${epochMs('s.resumed_at')} AS resumed_at_ms, CAST(s.labels AS CHAR) AS labels_json, s.firing_problem_reason,
    ${epochMs('s.firing_problem_since')} AS problem_since_ms, s.firing_problem_tries,
    s.firing_problem_scheduled_at >= s.next_scheduled_at AS problem_current`;
/** The definition of a database-defined row, as definitionOf reads it */
const DEFINITION_COLUMNS = `s.timing_cron, s.timing_time_zone, s.timing_every_ms, ${epochMs('s.every_from')} AS every_from_ms,
    CAST(s.payload AS CHAR) AS payload_json, s.catch_up, s.overlap, s.jitter_ms, s.jitter_offset_ms`;
const COPY_NAMES = ['timing_cron', 'timing_time_zone', 'timing_every_ms', 'every_from', 'payload', 'labels',
    'catch_up', 'overlap', 'jitter_ms', 'jitter_offset_ms', 'definition_hash'];

/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {import('./fire_slots.js').ScheduleRow} ScheduleRow */
/** @typedef {import('./fire_slots.js').ProblemWrite} ProblemWrite */

/**
 * @param {number | null} ms
 * @returns {string | null} The UTC time, as DATETIME(3) reads it.
 */
export function toUtcDatetime(ms) {
    return ms === null ? null : new Date(ms).toISOString().replace('T', ' ').replace('Z', '');
}

/**
 * @param {readonly unknown[]} values
 * @returns {string}
 */
const placeholders = values => values.map(() => '?').join(', ');

/**
 * @param {Record<string, unknown>} row
 * @returns {ScheduleRow}
 */
function toScheduleRow(row) {
    return {
        id: String(row.id),
        lane: String(row.lane),
        key: String(row.key),
        definedIn: row.defined_in === 'database' ? 'database' : 'code',
        lastSlotMs: msOrNull(row.last_slot_ms),
        createdAtMs: Number(row.created_at_ms),
        lastJobId: row.last_job_id === null ? null : String(row.last_job_id),
        pausedAtMs: msOrNull(row.paused_at_ms),
        resumedAtMs: msOrNull(row.resumed_at_ms),
        labelsJson: row.labels_json === null || row.labels_json === undefined ? null : String(row.labels_json),
        definitionHash: row.definition_hash === null ? null : String(row.definition_hash),
        nextMs: msOrNull(row.next_ms),
        problem: problemOf(row),
    };
}

/**
 * @param {import('../schedule.js').ScheduleCopy} copy
 * @returns {unknown[]} The values of COPY_NAMES.
 */
function copyValues(copy) {
    const columns = copyColumns(copy);

    return COPY_NAMES.map(name => (name === 'every_from'
        ? toUtcDatetime(copy.everyFromMs)
        : columns[name]));
}

/** @type {import('./schedule_rows.js').RowStatements} */
const ROW_STATEMENTS = {
    readRows: (executor, p, ids, now) => readSchedules(executor, p, ids, now),
    insertRows: async (executor, p, rows) => {
        const sorted = rows.toSorted((a, b) => (a.id < b.id ? -1 : 1));

        await executor.query(`
            INSERT INTO ${p}schedules (id, lane, \`key\`, ${COPY_NAMES.join(', ')}, next_scheduled_at, fire_at,
                created_at, updated_at)
            VALUES ${sorted.map(() => `(?, ?, ?, ${placeholders(COPY_NAMES)}, ?, ?, ?, UTC_TIMESTAMP(3))`).join(', ')}
            ON DUPLICATE KEY UPDATE id = id
        `, sorted.flatMap(row => /** @type {unknown[]} */ ([row.id, row.lane, row.key]).concat(
            copyValues(row.copy),
            [toUtcDatetime(row.nextMs), toUtcDatetime(row.nextDueMs), toUtcDatetime(row.createdAtMs)],
        )));
    },
    writeCopies: async (executor, p, writes) => {
        // Rare: a definition changed. One statement per row
        for (const write of writes.toSorted((a, b) => (a.id < b.id ? -1 : 1))) {
            // Unguarded: true. Guarded: the latest handled time as read
            const guard = [write.ifUnchanged === null, toUtcDatetime(write.ifUnchanged?.lastSlotMs ?? null)];

            // oxlint-disable-next-line no-await-in-loop -- in id order, in the transaction of the caller
            await executor.query(`
                UPDATE ${p}schedules FORCE INDEX (PRIMARY)
                   SET ${COPY_NAMES.map(name => `${name} = ?`).join(', ')},
                       fire_at = CASE
                           WHEN paused_at IS NOT NULL THEN NULL WHEN ? OR last_slot_at <=> ? THEN ? ELSE fire_at
                       END,
                       next_scheduled_at = CASE
                           WHEN paused_at IS NOT NULL THEN NULL WHEN ? OR last_slot_at <=> ?
                           THEN ? ELSE next_scheduled_at
                       END,
                       updated_at = UTC_TIMESTAMP(3)
                 WHERE id = ? AND defined_in = 'code'
            `, [
                ...copyValues(write.copy),
                ...guard,
                toUtcDatetime(write.nextDueMs),
                ...guard,
                toUtcDatetime(write.nextMs),
                write.id,
            ]);
        }
    },
    rebuildLabels: (executor, p, rows) => rebuildLabels({ executor, family: 'mysql', p }, rows),
    insertCoverage: async (executor, p, scopes, nowMs) => {
        const sorted = scopes.toSorted((a, b) => {
            if (a.lane !== b.lane) {
                return a.lane < b.lane ? -1 : 1;
            }

            return a.scope < b.scope ? -1 : 1;
        });
        const now = toUtcDatetime(nowMs);

        await executor.query(`
            INSERT INTO ${p}schedule_coverage (lane, scope, covered_since, last_fired_at)
            VALUES ${sorted.map(() => '(?, ?, ?, ?)').join(', ')}
            ON DUPLICATE KEY UPDATE lane = lane
        `, sorted.flatMap(({ lane, scope }) => [lane, scope, now, now]));
    },
};

/**
 * @param {string} column
 * @param {{ id: string }[]} rows
 * @param {(row: any) => unknown} value
 * @param {string} otherwise
 * @returns {{ sql: string, params: unknown[] }} `CASE id WHEN … END`.
 */
function caseOf(column, rows, value, otherwise) {
    return {
        sql: `${column} = CASE id ${rows.map(() => 'WHEN ? THEN ?').join(' ')} ELSE ${otherwise} END`,
        params: rows.flatMap(row => [row.id, value(row)]),
    };
}

/** @type {Omit<import('./fire_slots.js').FireStatements, 'insertJobs'>} */
const FIRE_STATEMENTS = {
    insertMissing: async (executor, p, candidates) => {
        await ROW_STATEMENTS.insertRows(executor, p, candidates.map(candidate => ({
            id: candidate.id,
            lane: candidate.lane,
            key: candidate.key,
            copy: candidate.copy,
            nextMs: candidate.nextMs,
            nextDueMs: candidate.nextDueMs,
            // Created just before the time: it fires
            createdAtMs: candidate.slot - 1,
        })));
        await rebuildLabels({ executor, family: 'mysql', p }, candidates.filter(candidate => hasLabels(candidate.copy.labelsJson)));
    },
    lockRows: async (executor, p, ids) => {
        // FORCE INDEX: a locking read has no semi-consistent read, a scan would lock other rows
        const rows = await executor.query(`
            SELECT ${ROW_COLUMNS}, ${NOW_MS} AS db_now_ms
              FROM ${p}schedules s FORCE INDEX (PRIMARY)
             WHERE s.id IN (${placeholders(ids)}) ORDER BY s.id FOR UPDATE SKIP LOCKED
        `, ids);

        if (!rows.length) {
            return { dbNowMs: null, rows: [] };
        }

        // The coverage of the scope (the key): a plain read, its stamps run in their own transactions
        const coverage = await executor.query(`
            SELECT lane, scope, ${epochMs('covered_since')} AS covered_since_ms,
                   ${epochMs('last_fired_at')} AS last_fired_ms
              FROM ${p}schedule_coverage WHERE (lane, scope) IN (${rows.map(() => '(?, ?)').join(', ')})
        `, rows.flatMap(row => [row.lane, row.key]));
        const coverageOf = new Map(coverage.map(row => [`${row.lane}:${row.scope}`, {
            coveredSinceMs: Number(row.covered_since_ms),
            lastFiredMs: row.last_fired_ms === null ? null : Number(row.last_fired_ms),
        }]));

        return {
            dbNowMs: Number(rows[0].db_now_ms),
            rows: rows.map(row => Object.assign(toScheduleRow(row), {
                coverage: coverageOf.get(`${row.lane}:${row.key}`) ?? null,
            })),
        };
    },
    findUnfinished: async (executor, p, schedules) => {
        const rows = await executor.query(`
            SELECT DISTINCT u.lane, u.schedule_key
              FROM ${p}schedule_unfinished_jobs u
              JOIN ${p}jobs j ON j.id = u.job_id AND j.status IN ('pending', 'blocked', 'running')
             WHERE (u.lane, u.schedule_key) IN (${schedules.map(() => '(?, ?)').join(', ')})
        `, schedules.flatMap(({ lane, key }) => [lane, key]));

        return new Set(rows.map(row => `${row.lane}:${row.schedule_key}`));
    },
    lockDue: async (executor, p, lane, { limit, exclude }) => {
        // On the index (defined_in, lane, fire_at): the rows that it locks are the ones it returns. The rows whose job
        // this process could not build wait here, not in the others
        const excluded = exclude.length ? ` AND s.id NOT IN (${placeholders(exclude)})` : '';
        const rows = await executor.query(`
            SELECT ${ROW_COLUMNS}, ${DEFINITION_COLUMNS}, ${NOW_MS} AS db_now_ms
              FROM ${p}schedules s FORCE INDEX (${p}schedules_firing)
             WHERE s.defined_in = 'database' AND s.lane = ? AND s.fire_at <= UTC_TIMESTAMP(3)${excluded}
             ORDER BY s.fire_at LIMIT ${Number(limit)} FOR UPDATE SKIP LOCKED
        `, [lane, ...exclude]);

        if (!rows.length) {
            return { dbNowMs: null, rows: [] };
        }

        // The coverage of the lane's scope '': a plain read, its stamps run in their own transactions
        const [coverage] = await executor.query(`
            SELECT ${epochMs('covered_since')} AS covered_since_ms, ${epochMs('last_fired_at')} AS last_fired_ms
              FROM ${p}schedule_coverage WHERE lane = ? AND scope = ''
        `, [lane]);

        const covered = coverage
            ? { coveredSinceMs: Number(coverage.covered_since_ms), lastFiredMs: msOrNull(coverage.last_fired_ms) }
            : null;

        return {
            dbNowMs: Number(rows[0].db_now_ms),
            rows: rows.map(row => Object.assign(toScheduleRow(row), definitionOf(row), { coverage: covered })),
        };
    },
    updateRows: async (executor, p, writes) => {
        const handled = writes.filter(write => write.slot !== null);
        const withJob = writes.filter(write => write.job !== null);
        const timed = writes.filter(write => !write.keepTimes);
        const problems = writes.filter(write => write.problem);
        const cleared = writes.filter(write => write.clearProblem);
        /** @type {[string, (problem: ProblemWrite) => unknown][]} */
        const problemColumns = [
            ['firing_problem_reason', () => 'job_not_added'],
            ['firing_problem_since', problem => toUtcDatetime(problem.sinceMs)],
            ['firing_problem_scheduled_at', problem => toUtcDatetime(problem.scheduledAtMs)],
            ['firing_problem_tries', problem => problem.tries],
            ['firing_problem_error', problem => problem.errorJson],
        ];
        const parts = [
            ...handled.length ? [caseOf('last_slot_at', handled, write => toUtcDatetime(write.slot), 'last_slot_at')] : [],
            ...timed.length
                ? [
                        caseOf('next_scheduled_at', timed, write => toUtcDatetime(write.nextMs), 'next_scheduled_at'),
                        caseOf('fire_at', timed, write => toUtcDatetime(write.fireAtMs), 'fire_at'),
                    ]
                : [],
            ...withJob.length
                ? [
                        caseOf('last_job_id', withJob, write => write.job.id, 'last_job_id'),
                        caseOf('last_job_scheduled_at', withJob, write => toUtcDatetime(write.slot),
                            'last_job_scheduled_at'),
                        caseOf('last_job_late', withJob, write => write.job.late, 'last_job_late'),
                        // A new last job: its end is to come
                        caseOf('last_job_status', withJob, () => null, 'last_job_status'),
                        caseOf('last_job_finished_at', withJob, () => null, 'last_job_finished_at'),
                        caseOf('last_job_error', withJob, () => null, 'last_job_error'),
                    ]
                : [],
            ...problemColumns.map(([column, value]) => caseOf(column, [...problems, ...cleared],
                write => (write.problem ? value(write.problem) : null), column)),
        ].filter(part => part.params.length);

        await executor.query(`
            UPDATE ${p}schedules FORCE INDEX (PRIMARY)
               SET ${parts.map(part => part.sql).join(', ')}, updated_at = UTC_TIMESTAMP(3)
             WHERE id IN (${placeholders(writes)})
        `, [...parts.flatMap(part => part.params), ...writes.map(write => write.id)]);

        const copies = writes.filter(write => write.copy !== null);

        if (copies.length) {
            await ROW_STATEMENTS.writeCopies(executor, p, copies.map(write => ({
                id: write.id,
                copy: /** @type {import('../schedule.js').ScheduleCopy} */ (write.copy),
                nextMs: write.nextMs,
                nextDueMs: write.fireAtMs,
                ifUnchanged: null,
            })));
            await rebuildLabels({ executor, family: 'mysql', p }, copies.filter(write => write.labeled));
        }
    },
};

/**
 * Reads rows of schedules, without a lock, and the database clock: also when no row matches.
 * @param {Executor} executor
 * @param {string} p
 * @param {string[]} ids
 * @param {() => number} now The clock of the process.
 * @returns {Promise<{ clock: import('./fire_slots.js').ClockSample, rows: ScheduleRow[] }>} Sorted by id.
 */
export async function readSchedules(executor, p, ids, now) {
    const sentAt = now();
    const rows = await executor.query(`
        SELECT ${ROW_COLUMNS}, ${NOW_MS} AS db_now_ms
          FROM (SELECT 1 AS one) AS one
          LEFT JOIN ${p}schedules s ON s.id IN (${ids.length ? placeholders(ids) : 'NULL'})
         ORDER BY s.id
    `, ids);
    const receivedAt = now();

    return {
        clock: { dbNowMs: Number(rows[0].db_now_ms), sentAt, receivedAt },
        rows: rows.filter(row => row.id !== null).map(toScheduleRow),
    };
}

/**
 * @param {{ executor: Executor, p: string, inTransaction: <T>(func: (executor: Executor) => Promise<T>)
 *     => Promise<T> }} db `executor`: the queue's pool; `inTransaction`: a queue transaction.
 * @param {import('../schedule.js').ScheduleEntry[]} entries
 * @param {() => number} now
 * @returns {Promise<{ clock: import('./fire_slots.js').ClockSample, rows: ScheduleRow[] }>}
 */
export function registerSchedules({ executor, p, inTransaction }, entries, now) {
    return runRegister({ executor, p, statements: ROW_STATEMENTS, inTransaction }, entries, now);
}

/**
 * Stamps the coverage of scopes that a runner fires: the rows that no other transaction holds and that no runner
 * stamped in the last `minAgeMs`. A row last stamped more than `gapMs` ago starts a new continuous coverage.
 * @param {Executor} executor In a queue transaction.
 * @param {string} p
 * @param {{ lane: string, scope: string, sinceMs?: number }[]} scopes `sinceMs`: a coverage that starts (again)
 *     starts there.
 * @param {{ gapMs: number, minAgeMs: number }} limits
 * @returns {Promise<void>}
 */
export async function stampCoverage(executor, p, scopes, { gapMs, minAgeMs }) {
    const locked = await executor.query(`
        SELECT lane, scope FROM ${p}schedule_coverage
         WHERE (lane, scope) IN (${scopes.map(() => '(?, ?)').join(', ')})
           AND (last_fired_at IS NULL OR last_fired_at < TIMESTAMPADD(MICROSECOND, ? * -1000, UTC_TIMESTAMP(3)))
         ORDER BY lane, scope FOR UPDATE SKIP LOCKED
    `, [...scopes.flatMap(({ lane, scope }) => [lane, scope]), minAgeMs]);

    if (!locked.length) {
        return;
    }

    // A coverage that starts again: from `sinceMs` when given (the runner read the scope at every poll since then)
    const withSince = scopes.filter(scope => scope.sinceMs !== undefined);
    const since = withSince.length
        ? `LEAST(COALESCE(CASE ${withSince.map(() => 'WHEN lane = ? AND scope = ? THEN ?').join(' ')} END,
              UTC_TIMESTAMP(3)), UTC_TIMESTAMP(3))`
        : 'UTC_TIMESTAMP(3)';

    await executor.query(`
        UPDATE ${p}schedule_coverage
           SET covered_since = CASE
                   WHEN last_fired_at IS NULL OR last_fired_at < TIMESTAMPADD(MICROSECOND, ? * -1000, UTC_TIMESTAMP(3))
                   THEN ${since} ELSE covered_since
               END,
               last_fired_at = UTC_TIMESTAMP(3)
         WHERE (lane, scope) IN (${locked.map(() => '(?, ?)').join(', ')})
    `, [gapMs, ...withSince.flatMap(scope => [scope.lane, scope.scope, toUtcDatetime(scope.sinceMs ?? null)]),
        ...locked.flatMap(row => [row.lane, row.scope])]);
}

/**
 * Inserts the rows of the unfinished jobs of scheduled times.
 * @param {Executor} executor
 * @param {string} p
 * @param {Iterable<string>} jobIds The ids of the jobs that the insert created.
 * @returns {Promise<void>}
 */
async function insertUnfinished(executor, p, jobIds) {
    const found = scheduleJobsOf([...jobIds]);

    if (!found.length) {
        return;
    }

    await executor.query(`
        INSERT INTO ${p}schedule_unfinished_jobs (lane, schedule_key, job_id)
        VALUES ${found.map(() => '(?, ?, ?)').join(', ')}
        ON DUPLICATE KEY UPDATE job_id = job_id
    `, found.flatMap(({ lane, key, jobId }) => [lane, key, jobId]));
}

/**
 * @typedef {(executor: Executor, p: string, params: import('./fire_slots.js').FireParams)
 *     => Promise<import('./fire_slots.js').FireResult>} FireSlots Call it in a queue transaction.
 */

/**
 * The fire of the scheduled times, with the insert of the jobs of a dialect.
 * @param {typeof insertJobsMysql} insertJobs
 * @returns {FireSlots}
 */
export function fireSlotsWith(insertJobs) {
    /** @type {import('./fire_slots.js').FireStatements} */
    const statements = {
        ...FIRE_STATEMENTS,
        insertJobs: async (executor, p, jobs, { enqueueToken }) => {
            const created = await insertJobs(executor, p, jobs, enqueueToken);

            await insertUnfinished(executor, p, created);

            return created;
        },
    };

    return (executor, p, params) => runFire(executor, p, statements, params);
}

/** @type {FireSlots} */
export const fireSlots = fireSlotsWith(insertJobsMysql);

/**
 * @typedef {(executor: Executor, p: string, params: import('./fire_slots.js').DatabaseFireParams)
 *     => Promise<import('./fire_slots.js').FireResult>} FireDatabaseSlots Call it in a queue transaction.
 */

/**
 * The fire of the database-defined schedules of a lane, with the insert of the jobs of a dialect.
 * @param {typeof insertJobsMysql} insertJobs
 * @returns {FireDatabaseSlots}
 */
export function fireDatabaseSlotsWith(insertJobs) {
    /** @type {import('./fire_slots.js').FireStatements} */
    const statements = {
        ...FIRE_STATEMENTS,
        insertJobs: async (executor, p, jobs, { enqueueToken }) => {
            const created = await insertJobs(executor, p, jobs, enqueueToken);

            await insertUnfinished(executor, p, created);

            return created;
        },
    };

    return (executor, p, params) => runDatabaseFire(executor, p, statements, params);
}

/** @type {FireDatabaseSlots} */
export const fireDatabaseSlots = fireDatabaseSlotsWith(insertJobsMysql);

/**
 * @typedef {(executor: Executor, p: string, lanes: string[])
 *     => Promise<{ dbNowMs: number | null, lanes: { lane: string, fireAtMs: number }[] }>} ReadDatabaseLanes
 */

/**
 * The soonest `fire_at` of the database-defined schedules of each lane: a loose index scan of (defined_in, lane,
 * fire_at), one dive per lane. The lanes without a row that fires (none, or all paused) are left out.
 * @param {number} maxLanes The most lanes of one statement. MariaDB turns an `IN` list of 1000 values or more
 *     (`in_predicate_conversion_threshold`) into a join that reads every database-defined row: 500 there.
 * @returns {ReadDatabaseLanes}
 */
export function readDatabaseLanesBy(maxLanes) {
    return async (executor, p, lanes) => {
        let dbNowMs = null;
        /** @type {{ lane: string, fireAtMs: number }[]} */
        const found = [];

        for (let start = 0; start < lanes.length; start += maxLanes) {
            const chunk = lanes.slice(start, start + maxLanes);
            // oxlint-disable-next-line no-await-in-loop -- one statement at a time, on the queue's pool
            const rows = await executor.query(`
                SELECT lane, ${epochMs('MIN(fire_at)')} AS fire_at_ms, ${NOW_MS} AS db_now_ms
                  FROM ${p}schedules
                 WHERE defined_in = 'database' AND lane IN (${placeholders(chunk)}) AND fire_at IS NOT NULL
                 GROUP BY defined_in, lane
            `, chunk);

            dbNowMs = rows.length ? Number(rows[0].db_now_ms) : dbNowMs;
            found.push(...rows.map(row => ({ lane: String(row.lane), fireAtMs: Number(row.fire_at_ms) })));
        }

        return { dbNowMs, lanes: found };
    };
}

/** MySQL: no conversion of an `IN` list; its range optimizer takes thousands of values */
export const readDatabaseLanes = readDatabaseLanesBy(Infinity);

/**
 * The soonest `fire_at` of the database-defined schedules of every lane that has a row that fires, of this runner or
 * not, without a list of lanes: a loose index scan of (defined_in, lane, fire_at), one dive per such lane. A dive costs
 * about a quarter of one of readDatabaseLanes (which sends and parses the list): worth it up to 4 times the handled
 * lanes. The cap is a literal, as the other limits.
 * @param {Executor} executor
 * @param {string} p
 * @param {number} handled The lanes that the runner reads.
 * @returns {Promise<{ dbNowMs: number | null, lanes: { lane: string, fireAtMs: number }[] } | null>} Null: more lanes
 *     than the cap of `handled`.
 */
export async function readAllDatabaseLanes(executor, p, handled) {
    const cap = skipReadCap(handled * 4);
    const rows = await executor.query(`
        SELECT lane, ${epochMs('MIN(fire_at)')} AS fire_at_ms, ${NOW_MS} AS db_now_ms
          FROM ${p}schedules FORCE INDEX (${p}schedules_firing)
         WHERE defined_in = 'database' AND fire_at IS NOT NULL
         GROUP BY defined_in, lane LIMIT ${cap + 1}
    `, []);

    if (rows.length > cap) {
        return null;
    }

    return {
        dbNowMs: rows.length ? Number(rows[0].db_now_ms) : null,
        lanes: rows.map(row => ({ lane: String(row.lane), fireAtMs: Number(row.fire_at_ms) })),
    };
}

/**
 * Inserts the missing coverage rows of scopes, covered from the database time.
 * @param {Executor} executor
 * @param {string} p
 * @param {{ lane: string, scope: string, sinceMs?: number }[]} scopes `sinceMs`: a coverage that starts (again)
 *     starts there.
 * @returns {Promise<void>}
 */
export async function insertCoverage(executor, p, scopes) {
    const sorted = scopes.toSorted((a, b) => (`${a.lane}:${a.scope}` < `${b.lane}:${b.scope}` ? -1 : 1));

    await executor.query(`
        INSERT INTO ${p}schedule_coverage (lane, scope, covered_since, last_fired_at)
        VALUES ${sorted.map(() => '(?, ?, LEAST(COALESCE(?, UTC_TIMESTAMP(3)), UTC_TIMESTAMP(3)), UTC_TIMESTAMP(3))')
            .join(', ')}
        ON DUPLICATE KEY UPDATE lane = lane
    `, sorted.flatMap(({ lane, scope, sinceMs }) => [lane, scope, toUtcDatetime(sinceMs ?? null)]));
}
