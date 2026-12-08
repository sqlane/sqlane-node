import type { HandlerOptions, HandlerPayload, LaneDefinition, LaneHandler } from './types.js';
/**
 * Defines how a process runs the jobs of a lane: its function, and the settings of the lane in that process. A runner
 * mounts it (`runner.mount([handler])`). The handler code and its dependencies stay out of the producers, which
 * import the lane only.
 * @template {LaneDefinition} J
 * @param {HandlerOptions<J>} options `lane`: the lane definition, from `defineLane()`. `handler`: gets `{ payload, job,
 *     signal, setProgress, forwardReply }`, the payload typed by the lane, and returns the lane's result.
 *     `localConcurrencyLimits`, `localRateLimits`, `fairShareWeight`: per process.
 * @returns {LaneHandler<HandlerPayload<J>>} Frozen, with the fields of the options.
 */
export declare function defineHandler<J extends LaneDefinition>(options: HandlerOptions<J>): LaneHandler<HandlerPayload<J>>;
/**
 * @param {unknown} value
 * @returns {value is LaneHandler} A handler as `defineHandler()` makes it: frozen, with a lane definition and a
 *     function.
 */
export declare function isLaneHandler(value: unknown): value is LaneHandler;
