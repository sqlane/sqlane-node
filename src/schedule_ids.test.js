import { describe, expect, test } from 'vitest';
import { jobScheduleOf, parseScheduleJobId, scheduledDedupeKeyOf, scheduleJobsOf, withJobSchedule } from './schedule_ids.js';

const ISO = '2026-10-25T00:30:00.000Z';
const ULID = '01KQ7Z8M5R0000000000000000';

describe('parseScheduleJobId', () => {
    test('a scheduled time: the key between the mark and the ISO suffix', () => {
        expect(parseScheduleJobId(`report:schedule:daily:${ISO}`)).toStrictEqual({
            lane: 'report',
            key: 'daily',
            scheduledAt: new Date(ISO),
            addedBy: 'scheduled_time',
        });
    });

    test('a key with colons, and a key that ends with :run_now', () => {
        expect(parseScheduleJobId(`report:schedule:eu:de:${ISO}`)?.key).toBe('eu:de');
        expect(parseScheduleJobId(`report:schedule:x:run_now:${ISO}`)?.key).toBe('x:run_now');
    });

    test('a run-now job: the time of its ULID', () => {
        const ref = parseScheduleJobId(`report:schedule:daily:run_now:${ULID}`);

        expect(ref).toMatchObject({ lane: 'report', key: 'daily', addedBy: 'run_now' });
        expect(ref?.scheduledAt.getTime()).toBeGreaterThan(Date.parse('2020-01-01'));
    });

    test.each([
        `report:schedule:${ISO}`,
        'report:01KQ7Z8M5R0000000000000000',
        '01KQ7Z8M5R0000000000000000',
        'report:my-key',
        `report:schedule:daily:${ISO.slice(0, -1)}`,
        `report:schedule:daily:run_now:${ULID.slice(1)}`,
        `Report:schedule:daily:${ISO}`,
    ])('not the job of a schedule: %s', (id) => {
        expect(parseScheduleJobId(id)).toBeNull();
    });
});

test('jobScheduleOf: the schedule of a job, without its lane', () => {
    expect(jobScheduleOf(`report:schedule:daily:${ISO}`))
        .toStrictEqual({ key: 'daily', scheduledAt: new Date(ISO), addedBy: 'scheduled_time' });
    expect(jobScheduleOf('report:other')).toBeNull();
});

test('scheduledDedupeKeyOf: the id of the job of a scheduled time, without its lane', () => {
    expect(scheduledDedupeKeyOf('daily', Date.parse(ISO))).toBe(`schedule:daily:${ISO}`);
});

test('scheduleJobsOf: the jobs of schedules only', () => {
    expect(scheduleJobsOf(['a', `report:schedule:daily:${ISO}`, `report:schedule:${ISO}`]))
        .toStrictEqual([{ lane: 'report', key: 'daily', jobId: `report:schedule:daily:${ISO}` }]);
});

test('withJobSchedule: a job event gets the schedule of its job; other events stay as they are', () => {
    expect(withJobSchedule({ type: 'stalled', jobId: `report:schedule:daily:${ISO}`, lane: 'report', attempt: 1,
        delayMs: 30_000, fairGroup: null })).toMatchObject({ schedule: { key: 'daily', addedBy: 'scheduled_time' } });
    expect(withJobSchedule({ type: 'cancelled', jobId: 'report:x', lane: 'report', attempt: 1 }))
        .toMatchObject({ schedule: null });

    const fired = /** @type {const} */ ({ type: 'schedule_fired', lane: 'report', scheduleKey: 'daily',
        scheduledAt: new Date(ISO), late: false, jobId: null });

    expect(withJobSchedule(fired)).toBe(fired);
});
