import { describe, expect, test } from 'vitest';
import { DEFAULT_DECISION_LIMITS } from '../schedule_decision.js';
import { runFire } from './fire_slots.js';

/** @typedef {import('./fire_slots.js').SlotCandidate} SlotCandidate */
/** @typedef {import('./fire_slots.js').ScheduleRow} ScheduleRow */

const NOW = 1_000_000_000;
const COPY = /** @type {import('../schedule.js').ScheduleCopy} */ ({ hash: 'h1' });

/**
 * @param {Partial<SlotCandidate>} fields
 * @returns {SlotCandidate}
 */
function candidate(fields = {}) {
    const key = fields.key ?? 'k';

    return {
        id: `report:${key}`,
        lane: 'report',
        key,
        slot: NOW - 1000,
        due: fields.slot ?? NOW - 1000,
        nextMs: NOW + 59_000,
        nextDueMs: NOW + 59_000,
        catchUp: 'latest',
        overlap: 'allow',
        copy: COPY,
        ...fields,
    };
}

/**
 * @param {Partial<ScheduleRow>} fields
 * @returns {ScheduleRow}
 */
function row(fields = {}) {
    const key = fields.key ?? 'k';

    return {
        id: `report:${key}`,
        lane: 'report',
        key,
        definedIn: 'code',
        lastSlotMs: null,
        createdAtMs: 0,
        lastJobId: null,
        pausedAtMs: null,
        resumedAtMs: null,
        labelsJson: null,
        definitionHash: 'h1',
        nextMs: null,
        coverage: { coveredSinceMs: 0, lastFiredMs: NOW },
        ...fields,
    };
}

/**
 * Statements over rows in memory: what they were called with.
 * @param {ScheduleRow[]} rows The rows that the lock pass returns.
 * @param {string[]} [unfinished] The `<lane>:<key>` of the schedules with an unfinished job.
 * @returns {{ statements: import('./fire_slots.js').FireStatements, calls: Record<string, unknown[]> }}
 */
function stubStatements(rows, unfinished = []) {
    /** @type {Record<string, unknown[]>} */
    const calls = { insertMissing: [], lockRows: [], findUnfinished: [], insertJobs: [], updateRows: [] };

    return {
        calls,
        statements: {
            insertMissing: async (_, __, candidates) => {
                calls.insertMissing.push(candidates.map(({ id }) => id));
            },
            lockRows: async (_, __, ids) => {
                calls.lockRows.push(ids);

                return { dbNowMs: rows.length ? NOW : null, rows: rows.filter(({ id }) => ids.includes(id)) };
            },
            findUnfinished: async (_, __, schedules) => {
                calls.findUnfinished.push(schedules);

                return new Set(schedules.map(({ lane, key }) => `${lane}:${key}`).filter(id => unfinished.includes(id)));
            },
            insertJobs: async (_, __, jobs) => {
                calls.insertJobs.push(jobs.map(({ id }) => id));

                return new Set(jobs.map(({ id }) => id).filter(id => !id.includes('exists')));
            },
            updateRows: async (_, __, writes) => {
                calls.updateRows.push(writes);
            },
        },
    };
}

/**
 * @param {SlotCandidate} time
 * @param {boolean} late
 * @returns {any} A job with an id of the time.
 */
function jobOf(time, late) {
    return { id: `${time.id}:${late ? 'late' : 'on_time'}` };
}

/**
 * @param {string} refusedKey
 * @param {unknown} error
 * @returns {(time: SlotCandidate, late: boolean) => any} A build of the jobs that throws `error` for one key.
 */
function refusing(refusedKey, error) {
    return (time, late) => {
        if (time.key === refusedKey) {
            throw error;
        }

        return jobOf(time, late);
    };
}

/**
 * @param {import('./fire_slots.js').FireStatements} statements
 * @param {SlotCandidate[]} candidates
 * @param {(time: SlotCandidate, late: boolean) => any} [buildJob]
 * @returns {Promise<import('./fire_slots.js').FireResult>}
 */
function fire(statements, candidates, buildJob = jobOf) {
    return runFire(/** @type {any} */ ({}), 'q_', statements, {
        candidates,
        buildJob,
        notifyChannel: null,
        now: () => 0,
        limits: DEFAULT_DECISION_LIMITS,
    });
}

describe('runFire', () => {
    test('a job that sqlane refuses: the time not handled, the row keeps its times and records job_not_added', async () => {
        const { statements, calls } = stubStatements([row({ key: 'a' }), row({ key: 'b' })]);
        const refusal = new Error('too large');
        const result = await fire(statements, [candidate({ key: 'a' }), candidate({ key: 'b' })],
            refusing('a', refusal));

        expect(calls.insertJobs).toStrictEqual([['report:b:on_time']]);
        expect(calls.updateRows[0]).toStrictEqual([
            {
                id: 'report:a', slot: null, nextMs: null, fireAtMs: null, job: null, copy: null, keepTimes: true,
                problem: {
                    sinceMs: NOW, scheduledAtMs: NOW - 1000, tries: 1,
                    errorJson: JSON.stringify({ name: 'Error', message: 'too large', stack: refusal.stack }),
                },
            },
            expect.objectContaining({ id: 'report:b', slot: NOW - 1000 }),
        ]);
        expect(result.failed).toStrictEqual([
            { id: 'report:a', lane: 'report', key: 'a', slot: NOW - 1000, error: refusal, failedTriesInARow: 1 },
        ]);
        expect(result.decided.map(({ id }) => id)).toStrictEqual(['report:b']);
    });

    test('a refusal again: the tries add up across the runners, since stays; a handled time clears it', async () => {
        const problem = { reason: 'job_not_added', sinceMs: NOW - 60_000, tries: 4 };
        const refused = stubStatements([row({ problem })]);
        const result = await fire(refused.statements, [candidate()], refusing('k', new Error('no')));

        expect(result.failed?.[0].failedTriesInARow).toBe(5);
        expect(refused.calls.updateRows[0]).toMatchObject([{ problem: { sinceMs: NOW - 60_000, tries: 5 } }]);

        const handled = stubStatements([row({ problem })]);

        await fire(handled.statements, [candidate()]);
        expect(handled.calls.updateRows[0]).toMatchObject([{ id: 'report:k', clearProblem: true }]);
    });

    test('one lock pass, one insert, one update by id; the lost and missing write nothing', async () => {
        const { statements, calls } = stubStatements([
            row({ key: 'b' }),
            row({ key: 'a', lastSlotMs: NOW }),
        ]);
        const result = await fire(statements, [
            candidate({ key: 'a' }),
            candidate({ key: 'b' }),
            candidate({ key: 'c' }),
        ]);

        expect(calls.lockRows).toStrictEqual([['report:a', 'report:b', 'report:c']]);
        expect(calls.findUnfinished).toStrictEqual([]);
        expect(calls.insertJobs).toStrictEqual([['report:b:on_time']]);
        expect(calls.updateRows).toStrictEqual([[{
            id: 'report:b',
            slot: NOW - 1000,
            nextMs: NOW + 59_000,
            fireAtMs: NOW + 59_000,
            job: { id: 'report:b:on_time', late: false },
            copy: null,
        }]]);
        expect(result).toStrictEqual({
            clock: { dbNowMs: NOW, sentAt: 0, receivedAt: 0 },
            decided: [
                { id: 'report:a', lane: 'report', key: 'a', slot: NOW - 1000, late: false, outcome: 'lost', jobId: null,
                    created: false },
                { id: 'report:b', lane: 'report', key: 'b', slot: NOW - 1000, late: false, outcome: 'add',
                    jobId: 'report:b:on_time', created: true },
            ],
            busy: ['report:c'],
            deferred: [],
            failed: [],
            unreadable: [],
            locked: 2,
        });
    });

    test('a definition that differs: its copy is written with the time', async () => {
        const { statements, calls } = stubStatements([row({ definitionHash: 'old' })]);

        await fire(statements, [candidate()]);

        expect(calls.updateRows).toMatchObject([[{ id: 'report:k', copy: COPY }]]);
    });

    test('overlap prevent: handled without a job while a job is unfinished; probed for those only', async () => {
        const { statements, calls } = stubStatements([row({ key: 'a' }), row({ key: 'b' }), row({ key: 'c' })],
            ['report:a']);
        const result = await fire(statements, [
            candidate({ key: 'a', overlap: 'prevent' }),
            candidate({ key: 'b', overlap: 'prevent' }),
            candidate({ key: 'c' }),
        ]);

        expect(calls.findUnfinished).toStrictEqual([[{ lane: 'report', key: 'a' }, { lane: 'report', key: 'b' }]]);
        expect(calls.insertJobs).toStrictEqual([['report:b:on_time', 'report:c:on_time']]);
        expect(result.decided.map(({ id, outcome, jobId }) => ({ id, outcome, jobId }))).toStrictEqual([
            { id: 'report:a', outcome: 'overlap_dropped', jobId: null },
            { id: 'report:b', outcome: 'add', jobId: 'report:b:on_time' },
            { id: 'report:c', outcome: 'add', jobId: 'report:c:on_time' },
        ]);
        expect(calls.updateRows).toMatchObject([[
            { id: 'report:a', slot: NOW - 1000, job: null },
            { id: 'report:b', slot: NOW - 1000 },
            { id: 'report:c', slot: NOW - 1000 },
        ]]);
    });

    test.each([
        ['no coverage row', null],
        ['a coverage whose last stamp is over 60 s old: its firing ended', { coveredSinceMs: 0, lastFiredMs: NOW - 61_000 }],
    ])('%s: no runner, catchUp none skips the time', async (_, coverage) => {
        const { statements } = stubStatements([row({ coverage })]);
        const result = await fire(statements, [candidate({ catchUp: 'none', slot: NOW - 120_000 })]);

        expect(result.decided).toMatchObject([{ outcome: 'skipped_no_runner', jobId: null }]);
    });

    test('no runner, catchUp none: the next time moves on, the handled time stays', async () => {
        const { statements, calls } = stubStatements([row({ coverage: null })]);
        const result = await fire(statements, [candidate({ catchUp: 'none' })]);

        expect(calls.insertJobs).toStrictEqual([]);
        expect(result.decided).toMatchObject([{ outcome: 'skipped_no_runner', jobId: null }]);
        expect(calls.updateRows).toStrictEqual([[{
            id: 'report:k', slot: null, nextMs: NOW + 59_000, fireAtMs: NOW + 59_000, job: null, copy: null,
        }]]);
    });

    test('paused, database-defined: no write', async () => {
        const { statements, calls } = stubStatements([row({ key: 'a', pausedAtMs: 1 }),
            row({ key: 'b', definedIn: 'database' })]);
        const result = await fire(statements, [candidate({ key: 'a' }), candidate({ key: 'b' })]);

        expect(result.decided.map(({ outcome }) => outcome)).toStrictEqual(['paused', 'defined_in_database']);
        expect(calls.updateRows).toStrictEqual([]);
    });

    test('a job that exists already is the job of the time', async () => {
        const { statements } = stubStatements([row({ key: 'exists' })]);
        const result = await fire(statements, [candidate({ key: 'exists' })]);

        expect(result.decided).toMatchObject([{ outcome: 'add', jobId: 'report:exists:on_time', created: false }]);
    });

    test('a late time gets a late job; a deferred time writes nothing', async () => {
        const { statements, calls } = stubStatements([row({ key: 'a' }), row({ key: 'b' })]);
        const result = await fire(statements, [
            candidate({ key: 'a', slot: NOW - 3_600_000 }),
            candidate({ key: 'b', slot: NOW + 5000 }),
        ]);

        expect(calls.insertJobs).toStrictEqual([['report:a:late']]);
        expect(result.deferred).toStrictEqual(['report:b']);
        expect(result.decided).toMatchObject([{ id: 'report:a', late: true, outcome: 'add' }]);
        expect(calls.updateRows).toMatchObject([[{ id: 'report:a', job: { late: true } }]]);
    });

    test('the missing rows of a recheck are inserted first; no row back: busy, no clock', async () => {
        const { statements, calls } = stubStatements([]);
        const result = await fire(statements, [candidate({ key: 'a', insertMissing: true }), candidate({ key: 'b' })]);

        expect(calls.insertMissing).toStrictEqual([['report:a']]);
        expect(calls.insertJobs).toStrictEqual([]);
        expect(result).toStrictEqual({ clock: null, decided: [], busy: ['report:a', 'report:b'], deferred: [], failed: [],
            unreadable: [], locked: 0 });
    });
});
