/**
 * Defines a mount part that fires the database-defined schedules of a lane without running its jobs: for a process
 * that adds the jobs and leaves them to the runners of other processes. A mounted handler of the lane fires them too.
 * @template {import('./types.js').LaneDefinition} J
 * @param {import('./types.js').DatabaseScheduleFiringOptions<J>} options `lane`: the lane definition, from
 *     `defineLane()`: its jobs get its options.
 * @returns {import('./types.js').DatabaseScheduleFiring<import('./types.js').HandlerPayload<J>>} Frozen.
 */
export declare function defineDatabaseScheduleFiring<J extends import('./types.js').LaneDefinition>(options: import('./types.js').DatabaseScheduleFiringOptions<J>): import('./types.js').DatabaseScheduleFiring<import('./types.js').HandlerPayload<J>>;
/**
 * @param {unknown} value
 * @returns {value is import('./types.js').DatabaseScheduleFiring} A part as `defineDatabaseScheduleFiring()` makes it.
 */
export declare function isDatabaseScheduleFiring(value: unknown): value is import('./types.js').DatabaseScheduleFiring;
