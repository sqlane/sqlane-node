// The failure job of a job that fails for good: its lane and its options from the definition of the job's lane in this
// process, inserted by the store in the transaction of the fail, then reported. See docs/design.md › Failure jobs.
import { SchemaNotReadyError } from './errors.js';
import { takesTurns } from './limit_turns.js';
import { buildNewJob } from './new_job.js';
import { NEEDS_LIMIT_TURNS } from './schema_error.js';
import { isMissingTableError } from './transient_error.js';

/** @type {import('./store/store.js').FailureJobBuilder} A lane without a failure lane: the store adds no failure job */
const NO_FAILURE_JOB = {
    lane: null,
    build: () => {
        throw new Error('sqlane: a lane without a failure lane has no failure job');
    },
};

/**
 * @typedef {object} FailureLanes
 * @property {(definition: import('./types.js').LaneDefinition) => import('./store/store.js').FailureJobBuilder}
 *     builderOf The failure job of a job of a lane with this definition in this process. None without a
 *     `failureLane`.
 * @property {(job: { id: string, lane: string, attempt: number, fairGroup: string | null,
 *     definition: import('./types.js').LaneDefinition },
 *     result: import('./store/store.js').FailureJobResult | null) => void} report An added failure job wakes its lane
 *     here and in the other processes; one that the database refused is an error and a `failure_job_not_added` event.
 *     `definition`: of the lane of the failed job.
 */

/**
 * @param {object} params
 * @param {import('./defaults.js').ResolvedDefaults} params.defaults
 * @param {(event: import('./internal_types.js').EmittedEvent) => void} params.emit
 * @param {(operation: import('./types.js').ErrorOperation, error: unknown) => void} params.reportError
 * @param {(lane: string) => void} params.onAdded A failure job of the lane was added: its commit is to come.
 * @returns {FailureLanes}
 */
export function createFailureLanes({ defaults, emit, reportError, onAdded }) {
    return {
        builderOf: ({ failureLane }) => {
            if (!failureLane) {
                return NO_FAILURE_JOB;
            }

            return {
                lane: failureLane.name,
                build: failed => buildNewJob({
                    lane: failureLane.name,
                    definition: failureLane,
                    defaults,
                    payload: {
                        job: {
                            id: failed.id,
                            lane: failed.lane,
                            payload: failed.payload,
                            attempt: failed.attempt,
                            maxAttempts: failed.maxAttempts,
                        },
                        error: failed.error,
                    },
                    options: undefined,
                    maxPayloadBytes: Infinity,
                }),
            };
        },
        report: (job, result) => {
            if (result && 'notAdded' in result) {
                // A lane mounted after the start: the check of start() did not see its failure lane
                const error = takesTurns(job.definition.failureLane) && isMissingTableError(result.notAdded)
                    ? new SchemaNotReadyError(`the failure lane "${result.failureLane}": ${NEEDS_LIMIT_TURNS}`, {
                            reason: 'missing_migrations',
                            cause: result.notAdded,
                        })
                    : result.notAdded;

                reportError('failure_job', error);
                emit({
                    type: 'failure_job_not_added',
                    jobId: job.id,
                    lane: job.lane,
                    attempt: job.attempt,
                    fairGroup: job.fairGroup,
                    failureLane: result.failureLane,
                    error,
                });
            } else if (result && 'added' in result) {
                onAdded(result.added.lane);
            }
        },
    };
}
