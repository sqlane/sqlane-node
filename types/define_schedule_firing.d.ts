/**
 * Defines a mount part that fires the database-defined schedules of a lane without running its jobs: for a process
 * that adds the jobs and leaves them to the runners of other processes. A mounted handler of the lane fires them too.
 * @template {import('./types.js').LaneDefinition} J
 * @param {J} lane The lane definition, from `defineLane()`: its jobs get its options.
 * @returns {import('./index.js').ScheduleFiring<import('./types.js').HandlerPayload<J>>} Frozen.
 */
export declare function defineScheduleFiring<J extends import('./types.js').LaneDefinition>(lane: J): import('./index.js').ScheduleFiring<import('./types.js').HandlerPayload<J>>;
/**
 * @param {unknown} value
 * @returns {value is import('./types.js').ScheduleFiring} A part as `defineScheduleFiring()` makes it.
 */
export declare function isScheduleFiring(value: unknown): value is import('./types.js').ScheduleFiring;
