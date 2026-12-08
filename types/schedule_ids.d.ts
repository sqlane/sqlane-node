/** The prefix of the dedupe key of a scheduled job: reserved, an enqueue cannot give it */
export declare const SCHEDULE_DEDUPE_PREFIX = "schedule:";
export type ScheduleJobRef = {
    lane: string;
    key: string;
    scheduledAt: Date;
    addedBy: 'scheduled_time' | 'run_now';
};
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
export declare function scheduledDedupeKeyOf(key: string, scheduledMs: number): string;
/**
 * The dedupe key of a run-now job (its id without the lane).
 * @param {string} key
 * @param {string} ulid Its time: the database time of the call.
 * @returns {string}
 */
export declare function runNowDedupeKeyOf(key: string, ulid: string): string;
/**
 * @param {string} jobId Any job id.
 * @returns {ScheduleJobRef | null} Null: not the job of a schedule, or a keyless one (no ':' in the id).
 */
export declare function parseScheduleJobId(jobId: string): ScheduleJobRef | null;
/**
 * `job.schedule` of a job: from its id.
 * @param {string} jobId
 * @returns {import('./types.js').JobSchedule | null}
 */
export declare function jobScheduleOf(jobId: string): import('./types.js').JobSchedule | null;
/**
 * The jobs of schedules among some jobs: their schedule's lane and key, for the rows of their unfinished jobs.
 * @param {readonly string[]} jobIds
 * @returns {{ lane: string, key: string, jobId: string }[]} Only the ids of schedule jobs.
 */
export declare function scheduleJobsOf(jobIds: readonly string[]): {
    lane: string;
    key: string;
    jobId: string;
}[];
/**
 * An event as `onEvent` gets it: a job event with the job's `schedule`, from its id.
 * @param {import('./internal_types.js').EmittedEvent} event
 * @returns {import('./types.js').SqlaneEvent}
 */
export declare function withJobSchedule(event: import('./internal_types.js').EmittedEvent): import('./types.js').SqlaneEvent;
