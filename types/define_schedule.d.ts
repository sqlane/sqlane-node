/**
 * Defines a code-defined schedule: a timing that adds a job of the lane at each scheduled time. A runner fires it
 * while it is mounted (`runner.mount([schedule])`). It holds no handler code: define it next to its lane. Its input is
 * the literal that `schedules.create` takes for a database-defined schedule.
 * @template {import('./types.js').LaneDefinition} J
 * @template [P=import('./types.js').JsonValue]
 * @param {import('./types.js').ScheduleOptions<J, P>} options `lane` (a lane definition, from `defineLane()`), `key`,
 *     `timing` and `payload` (required: `{}` for none); `labels`, `catchUp`, `overlap` and `jitter`.
 * @returns {import('./types.js').ScheduleDefinition<import('./types.js').HandlerPayload<J>>} Frozen.
 */
export declare function defineSchedule<J extends import('./types.js').LaneDefinition, P = import('./types.js').JsonValue>(options: import('./types.js').ScheduleOptions<J, P>): import('./types.js').ScheduleDefinition<import('./types.js').HandlerPayload<J>>;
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
