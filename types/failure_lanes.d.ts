export type FailureLanes = {
    /**
     * The failure job of a job of a lane with this definition in this process. None without a
     * `failureLane`.
     */
    builderOf: (definition: import('./types.js').LaneDefinition) => import('./store/store.js').FailureJobBuilder;
    /**
     * An added failure job wakes its lane
     * here and in the other processes; one that the database refused is an error and a `failure_job_not_added` event.
     * `definition`: of the lane of the failed job.
     */
    report: (job: {
        id: string;
        lane: string;
        attempt: number;
        fairGroup: string | null;
        definition: import('./types.js').LaneDefinition;
    }, result: import('./store/store.js').FailureJobResult | null) => void;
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
export declare function createFailureLanes({ defaults, emit, reportError, onAdded }: {
    defaults: import('./defaults.js').ResolvedDefaults;
    emit: (event: import('./internal_types.js').EmittedEvent) => void;
    reportError: (operation: import('./types.js').ErrorOperation, error: unknown) => void;
    onAdded: (lane: string) => void;
}): FailureLanes;
