import { describe, expect, test } from 'vitest';
import { applyEnds, scheduledJobsOf } from './schedule_ends.js';

/** @typedef {import('./schedule_ends.js').JobEnd} JobEnd */

const T = Date.parse('2026-01-01T00:00:00.000Z');

/**
 * @param {number} minute The scheduled time: T + minute.
 * @param {import('./schedule_ends.js').EndOutcome} outcome
 * @param {number} endedAtMs
 * @returns {JobEnd}
 */
function end(minute, outcome, endedAtMs) {
    const scheduledAtMs = T + (minute * 60_000);

    return {
        scheduleId: 'report:daily',
        lane: 'report',
        key: 'daily',
        jobId: `report:schedule:daily:${new Date(scheduledAtMs).toISOString()}`,
        scheduledAtMs,
        outcome,
        endedAtMs,
        errorJson: outcome === 'completed' || outcome === 'removed' ? null : `{"name":"${outcome}"}`,
    };
}

/**
 * @param {Partial<import('./schedule_ends.js').EndState>} fields
 * @returns {import('./schedule_ends.js').EndState}
 */
function state(fields = {}) {
    return { failed: 0, lastEndAtMs: null, lastJobId: null, createdAtMs: T, ...fields };
}

describe('scheduledJobsOf', () => {
    test('the jobs of scheduled times only: no run-now job, no job without a schedule', () => {
        expect(scheduledJobsOf([
            'report:schedule:daily:2026-01-01T00:00:00.000Z',
            'report:schedule:daily:run_now:01J00000000000000000000000',
            'plain-job',
        ])).toStrictEqual([{
            scheduleId: 'report:daily',
            lane: 'report',
            key: 'daily',
            jobId: 'report:schedule:daily:2026-01-01T00:00:00.000Z',
            scheduledAtMs: T,
        }]);
    });
});

describe('applyEnds', () => {
    test('in the order of their ends, whatever the order given: fail, fail, complete, fail → 1', () => {
        const ends = [end(3, 'failed', T + 40), end(0, 'failed', T + 10), end(2, 'completed', T + 30),
            end(1, 'failed', T + 20)];

        expect(applyEnds(state(), ends)).toMatchObject({ failed: 1, lastEndAtMs: T + 40 });
    });

    test('a completion older than the row\'s last end does not reset a newer streak', () => {
        expect(applyEnds(state({ failed: 2, lastEndAtMs: T + 100 }), [end(0, 'completed', T + 50)]))
            .toMatchObject({ failed: 2, lastEndAtMs: T + 100 });
    });

    test('an older failure counts while a streak runs, not after a newer completion', () => {
        expect(applyEnds(state({ failed: 1, lastEndAtMs: T + 100 }), [end(0, 'failed', T + 50)]))
            .toMatchObject({ failed: 2, lastEndAtMs: T + 100 });
        expect(applyEnds(state({ failed: 0, lastEndAtMs: T + 100 }), [end(0, 'failed', T + 50)]))
            .toMatchObject({ failed: 0, lastEndAtMs: T + 100 });
    });

    test('cancelled and removed jobs never count; they end the last job', () => {
        const last = end(5, 'cancelled', T + 10);

        expect(applyEnds(state({ failed: 3, lastJobId: last.jobId }), [last])).toStrictEqual({
            failed: 3,
            lastEndAtMs: null,
            lastJob: { status: 'failed', finishedAtMs: T + 10, errorJson: '{"name":"cancelled"}', errorFromJob: false },
        });

        const removed = end(6, 'removed', T + 20);

        expect(applyEnds(state({ failed: 3, lastJobId: removed.jobId }), [removed])).toStrictEqual({
            failed: 3,
            lastEndAtMs: null,
            lastJob: { status: 'removed', finishedAtMs: null, errorJson: null, errorFromJob: false },
        });
    });

    test('the last job only: an end of an older job changes the streak, not lastJob', () => {
        expect(applyEnds(state({ lastJobId: 'other' }), [end(0, 'failed', T + 10)]))
            .toStrictEqual({ failed: 1, lastEndAtMs: T + 10, lastJob: null });
    });

    test('a job of an earlier schedule with that lane and key (scheduled before the row) is skipped, unless it is '
        + 'the row\'s last job', () => {
        const before = end(-10, 'failed', T + 10);

        expect(applyEnds(state(), [before])).toStrictEqual({ failed: 0, lastEndAtMs: null, lastJob: null });
        expect(applyEnds(state({ lastJobId: before.jobId }), [before])).toMatchObject({ failed: 1 });
    });
});
