import type { CatchUp, Duration, ErrorEvent, Labels, Overlap, ScheduleFiredEvent, ScheduleJobNotAddedEvent } from './types.js';
export type IsAny<T> = 0 extends (1 & T) ? true : false;
export type JobEventBase = {
    /**
     * The job id.
     */
    jobId: string;
    /**
     * The lane.
     */
    lane: string;
    /**
     * The attempt, from 1. After a stall, the attempt of the run that stalled.
     */
    attempt: number;
};
export type JobEventFields = JobEventBase & ({
    type: 'claimed';
    runAt: Date;
    enqueuedAt: Date;
    startedAt: Date;
    fairGroup: string | null;
} | {
    type: 'completed';
    durationMs: number;
    fairGroup: string | null;
} | {
    type: 'retried';
    durationMs: number;
    delayMs: number;
    error: unknown;
    fairGroup: string | null;
} | {
    type: 'failed';
    durationMs: number;
    error: unknown;
    fairGroup: string | null;
    failedJobsInARow: number | null;
} | {
    type: 'rate_limited';
    durationMs: number;
    limit: string;
    key: string | null;
    scope: 'global' | 'local';
    retryAt: Date;
    error: unknown;
    fairGroup: string | null;
} | {
    type: 'timed_out';
    durationMs: number;
    fairGroup: string | null;
} | {
    type: 'stalled';
    delayMs: number;
    fairGroup: string | null;
} | {
    type: 'released';
    fairGroup: string | null;
} | {
    type: 'lease_lost';
    fairGroup: string | null;
} | {
    type: 'failure_job_not_added';
    failureLane: string;
    error: unknown;
    fairGroup: string | null;
} | {
    type: 'reply_not_added';
    replyLane: string;
    error: unknown;
    fairGroup: string | null;
} | {
    type: 'cancelled';
});
export type EmittedEvent = JobEventFields | ScheduleFiredEvent | ScheduleJobNotAddedEvent | ErrorEvent;
export type ScheduleDefinitionSettings = {
    /**
     * Default: `{}`.
     */
    labels: Labels;
    /**
     * Default: `'latest'`.
     */
    catchUp: CatchUp;
    /**
     * Default: `'allow'`.
     */
    overlap: Overlap;
    /**
     * Null: none.
     */
    jitter: Duration | null;
};
/**
 * @import { CatchUp, Duration, ErrorEvent, Labels, Overlap, ScheduleFiredEvent, ScheduleJobNotAddedEvent }
 *     from './types.js'
 */
/**
 * @template T
 * @typedef {0 extends (1 & T) ? true : false} IsAny
 */
/**
 * @typedef {object} JobEventBase
 * @property {string} jobId The job id.
 * @property {string} lane The lane.
 * @property {number} attempt The attempt, from 1. After a stall, the attempt of the run that stalled.
 */
/**
 * An event of the job lifecycle, by `type`, as sqlane builds it: `onEvent` gets it with `schedule`. The events of a
 * runner have the job's `fairGroup` (as `JobInfo`); not `cancelled`, from `jobs.cancel`.
 * @typedef {JobEventBase & (
 *     | { type: 'claimed', runAt: Date, enqueuedAt: Date, startedAt: Date, fairGroup: string | null }
 *     | { type: 'completed', durationMs: number, fairGroup: string | null }
 *     | { type: 'retried', durationMs: number, delayMs: number, error: unknown, fairGroup: string | null }
 *     | { type: 'failed', durationMs: number, error: unknown, fairGroup: string | null,
 *         failedJobsInARow: number | null }
 *     | { type: 'rate_limited', durationMs: number, limit: string, key: string | null, scope: 'global' | 'local',
 *         retryAt: Date, error: unknown, fairGroup: string | null }
 *     | { type: 'timed_out', durationMs: number, fairGroup: string | null }
 *     | { type: 'stalled', delayMs: number, fairGroup: string | null }
 *     | { type: 'released', fairGroup: string | null }
 *     | { type: 'lease_lost', fairGroup: string | null }
 *     | { type: 'failure_job_not_added', failureLane: string, error: unknown, fairGroup: string | null }
 *     | { type: 'reply_not_added', replyLane: string, error: unknown, fairGroup: string | null }
 *     | { type: 'cancelled' }
 * )} JobEventFields
 */
/**
 * An event as sqlane builds it, before `onEvent`: a job event without its `schedule`.
 * @typedef {JobEventFields | ScheduleFiredEvent | ScheduleJobNotAddedEvent | ErrorEvent} EmittedEvent
 */
/**
 * The settings of a `ScheduleDefinition`, with their defaults.
 * @typedef {object} ScheduleDefinitionSettings
 * @property {Labels} labels Default: `{}`.
 * @property {CatchUp} catchUp Default: `'latest'`.
 * @property {Overlap} overlap Default: `'allow'`.
 * @property {Duration | null} jitter Null: none.
 */
export {};
