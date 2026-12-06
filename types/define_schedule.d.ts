/**
 * Defines a code-defined schedule: a timing that adds a job of the lane at each scheduled time. A runner fires it
 * while it is mounted (`runner.mount([schedule])`). It holds no handler code: define it next to its lane.
 * @template {import('./types.js').LaneDefinition} J
 * @template P
 * @param {J} lane The lane definition, from `defineLane()`.
 * @param {import('./types.js').ScheduleOptions<J, P>} options `key` and `timing` (required); `payload`, `labels`,
 *     `catchUp`, `overlap` and `jitter`.
 * @returns {import('./index.js').ScheduleDefinition<import('./types.js').HandlerPayload<J>>} Frozen.
 */
export declare function defineSchedule<J extends import('./types.js').LaneDefinition, P>(lane: J, options: import('./types.js').ScheduleOptions<J, P>): import('./index.js').ScheduleDefinition<import('./types.js').HandlerPayload<J>>;
/**
 * @param {unknown} value
 * @returns {value is import('./types.js').ScheduleDefinition} A schedule as `defineSchedule()` makes it.
 */
export declare function isScheduleDefinition(value: unknown): value is import('./types.js').ScheduleDefinition;
/**
 * A new entry of the scheduler for a schedule: each mount gets its own, with its times in memory.
 * @param {import('./types.js').ScheduleDefinition} schedule From `defineSchedule()`.
 * @returns {import('./schedule.js').ScheduleEntry}
 */
export declare function scheduleEntryOf(schedule: import('./types.js').ScheduleDefinition): import('./schedule.js').ScheduleEntry;
