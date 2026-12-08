// The job ids of schedules: `<lane>:schedule:<key>:<ISO time>` for a scheduled time, `<lane>:schedule:<key>:run_now:
// <ULID>` for a run-now job. A job's schedule is read from its id, with no lookup. The suffix has a fixed form, read
// from the right: a key may have `:`. See docs/design.md › Schedules.
import { ulidTimeOf } from './ulid.js';

/** The prefix of the dedupe key of a scheduled job: reserved, an enqueue cannot give it */
export const SCHEDULE_DEDUPE_PREFIX = 'schedule:';
/** What every id of a schedule's job has, after its lane: the guard before the regexes */
const MARK = ':schedule:';
const SCHEDULED_REGEXP = /^([a-z][a-z0-9_.-]*):schedule:([\x20-\x7E]+):(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)$/;
const RUN_NOW_REGEXP = /^([a-z][a-z0-9_.-]*):schedule:([\x20-\x7E]+):run_now:([0-9A-HJKMNP-TV-Z]{26})$/;

/**
 * The job of a schedule, as its id tells it.
 * @typedef {object} ScheduleJobRef
 * @property {string} lane
 * @property {string} key
 * @property {Date} scheduledAt
 * @property {'scheduled_time' | 'run_now'} addedBy
 */

/**
 * The dedupe key of the job of a scheduled time (its id without the lane).
 * @param {string} key
 * @param {number} scheduledMs
 * @returns {string}
 */
export function scheduledDedupeKeyOf(key, scheduledMs) {
    return `${SCHEDULE_DEDUPE_PREFIX}${key}:${new Date(scheduledMs).toISOString()}`;
}

/**
 * The dedupe key of a run-now job (its id without the lane).
 * @param {string} key
 * @param {string} ulid Its time: the database time of the call.
 * @returns {string}
 */
export function runNowDedupeKeyOf(key, ulid) {
    return `${SCHEDULE_DEDUPE_PREFIX}${key}:run_now:${ulid}`;
}

/**
 * @param {string} jobId Any job id.
 * @returns {ScheduleJobRef | null} Null: not the job of a schedule, or a keyless one (no ':' in the id).
 */
export function parseScheduleJobId(jobId) {
    // A guard before the regexes: the other jobs pay one `includes`
    if (!jobId.includes(MARK)) {
        return null;
    }

    const scheduled = SCHEDULED_REGEXP.exec(jobId);

    if (scheduled) {
        return { lane: scheduled[1], key: scheduled[2], scheduledAt: new Date(scheduled[3]), addedBy: 'scheduled_time' };
    }

    const runNow = RUN_NOW_REGEXP.exec(jobId);
    const ms = runNow ? ulidTimeOf(runNow[3]) : null;

    return runNow && ms !== null
        ? { lane: runNow[1], key: runNow[2], scheduledAt: new Date(ms), addedBy: 'run_now' }
        : null;
}

/**
 * `job.schedule` of a job: from its id.
 * @param {string} jobId
 * @returns {import('./types.js').JobSchedule | null}
 */
export function jobScheduleOf(jobId) {
    const ref = parseScheduleJobId(jobId);

    return ref && { key: ref.key, scheduledAt: ref.scheduledAt, addedBy: ref.addedBy };
}

/**
 * The jobs of schedules among some jobs: their schedule's lane and key, for the rows of their unfinished jobs.
 * @param {readonly string[]} jobIds
 * @returns {{ lane: string, key: string, jobId: string }[]} Only the ids of schedule jobs.
 */
export function scheduleJobsOf(jobIds) {
    /** @type {{ lane: string, key: string, jobId: string }[]} */
    const found = [];

    for (const jobId of jobIds) {
        const ref = parseScheduleJobId(jobId);

        if (ref) {
            found.push({ lane: ref.lane, key: ref.key, jobId });
        }
    }

    return found;
}

/**
 * An event as `onEvent` gets it: a job event with the job's `schedule`, from its id.
 * @param {import('./internal_types.js').EmittedEvent} event
 * @returns {import('./types.js').SqlaneEvent}
 */
export function withJobSchedule(event) {
    return 'attempt' in event ? { ...event, schedule: jobScheduleOf(event.jobId) } : event;
}
