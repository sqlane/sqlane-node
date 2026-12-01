/**
 * Defines a lane and its options: what a job is. Producers and workers import the definition.
 * `defineLane<{ reportId: string }>(…)` declares the payload: `enqueue`, `defineHandler`, `defineSchedule`,
 * `globalConcurrencyLimits` and `globalRateLimits` then check it. `defineLane<P, R>(…)` also declares what its handler
 * returns, carried by a reply: `defineHandler` and the `replyTo` of `enqueue` then check it.
 * @template [P=any]
 * @template [R=unknown]
 * @param {import('./types.js').LaneOptions<P>} options
 * @returns {import('./index.js').LaneDefinition<P, R>} Frozen.
 */
export declare function defineLane<P = any, R = unknown>(options: import('./types.js').LaneOptions<P>): import('./index.js').LaneDefinition<P, R>;
