export type Runner = import('./sqlane.js').Runner;
export type Mount = import('./sqlane.js').Mount;
export type RunnerOptions = import('./types.js').RunnerOptions;
/**
 * Creates the runner of this process over a sqlane: it runs the handlers and fires the schedules that it mounts, in
 * `start()` (production) or `drain()` (tests). One runner per sqlane. Its events go to the `onEvent` of the sqlane.
 * @param {RunnerOptions} options `sqlane` (required): the sqlane, from `createSqlane()`: its database, hint and events.
 *     `localMaxConcurrency` (default 10), `logger` (default: the sqlane's).
 * @returns {Runner}
 */
export declare function createRunner(options: RunnerOptions): Runner;
