/** A name of a lane or of a limit: no `:` (the job id is `<lane>:<dedupeKey>`), lowercase. */
export declare const NAME_REGEXP: RegExp;
/** A table prefix: the longest table name, `<prefix>migrations`, stays within the 63 characters of PostgreSQL. */
export declare const TABLE_PREFIX_REGEXP: RegExp;
/** Printable ASCII, no space at the ends: MySQL `ascii_bin` ignores trailing spaces in comparisons. */
export declare const PRINTABLE_ID_REGEXP: RegExp;
export type Scope = {
    /**
     * E.g. `defineLane("build_report")`.
     */
    where: string;
    ErrorClass: new (message: string) => Error;
};
/**
 * Where a check runs: for the error message and its class.
 * @typedef {object} Scope
 * @property {string} where E.g. `defineLane("build_report")`.
 * @property {new (message: string) => Error} ErrorClass
 */
/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export declare function isPlainObject(value: unknown): value is Record<string, unknown>;
/**
 * Throws if the value is not an object with only the allowed keys.
 * @param {unknown} value
 * @param {readonly string[]} allowedKeys
 * @param {string} label E.g. `"options"`.
 * @param {Scope} scope
 * @returns {Record<string, unknown>}
 */
export declare function checkObject(value: unknown, allowedKeys: readonly string[], label: string, { where, ErrorClass }: Scope): Record<string, unknown>;
/**
 * A call takes one object of params, or none: an argument after them throws.
 * @param {number} extra The count of the arguments after the params; of a call without params, of all its arguments.
 * @param {string} message E.g. `schedules.get(): takes one object: schedules.get({ schedule })`.
 * @param {new (message: string) => Error} ErrorClass `InvalidParamsError`; `ConfigError` in a setup call.
 */
export declare function checkNoExtraArguments(extra: number, message: string, ErrorClass: new (message: string) => Error): void;
/**
 * The params of `close()`, which never rejects because of them, so a shutdown always releases its jobs: an
 * argument after the params, params that are not an object, and unknown keys (`undefined` too) log a warning and are
 * ignored. On each call.
 * @param {import('./types.js').Logger | undefined} logger
 * @param {unknown} params
 * @param {number} extra The count of the arguments after the params.
 */
export declare function warnCloseParams(logger: import('./types.js').Logger | undefined, params: unknown, extra: number): void;
/**
 * Throws if a write has no connection: sqlane does not fall back to its own pool.
 * @param {unknown} connection
 * @param {Scope} scope
 * @param {string} [alternative] Appended to the message: another way to call, e.g. `; or mode: 'batches'`.
 */
export declare function checkConnection(connection: unknown, { where, ErrorClass }: Scope, alternative?: string): void;
/**
 * Checks where a write runs: `InTransaction` (`mode` `'atomic'` or absent, `connection` required) or `InBatches`
 * (`mode: 'batches'`, no `connection`: sqlane's own pool). The writes of `sqlane.jobs` take both; a write without
 * batches takes `InTransaction` only.
 * @param {{ connection: unknown, mode: unknown }} params The fields as given; `undefined`: absent.
 * @param {Scope} scope
 * @param {{ batches?: boolean }} [options] `batches`: `mode: 'batches'` is allowed. Default: true.
 * @returns {'atomic' | 'batches'} The mode.
 */
export declare function checkWriteMode({ connection, mode }: {
    connection: unknown;
    mode: unknown;
}, { where, ErrorClass }: Scope, { batches }?: {
    batches?: boolean;
}): 'atomic' | 'batches';
/**
 * @param {unknown} value
 * @param {string} label
 * @param {Scope} scope
 * @param {number} [min] Default: 1.
 */
export declare function checkInteger(value: unknown, label: string, { where, ErrorClass }: Scope, min?: number): void;
/**
 * @param {unknown} value
 * @param {string} label
 * @param {Scope} scope
 * @param {boolean} [positive] Default: false: 0 is a duration.
 * @returns {number} Milliseconds.
 */
export declare function checkDuration(value: unknown, label: string, { where, ErrorClass }: Scope, positive?: boolean): number;
/**
 * A backoff of a lane or of the defaults: a rule, or a function (checked when it runs).
 * @param {unknown} value
 * @param {Scope} scope
 */
export declare function checkBackoff(value: unknown, scope: Scope): void;
/**
 * An `'exponential'`, `'fixed'` or `'list'` backoff.
 * @param {unknown} value
 * @param {Scope} scope
 * @param {string} [name] The name of the value in the messages. Default: `backoff`.
 */
export declare function checkBackoffRule(value: unknown, scope: Scope, name?: string): void;
/**
 * @param {unknown} value
 * @param {Scope} scope
 */
export declare function checkRetention(value: unknown, scope: Scope): void;
/**
 * Checks the options that a definition, the instance defaults and an enqueue share.
 * @param {Record<string, unknown>} options
 * @param {Scope} scope
 */
export declare function checkOptionFields(options: Record<string, unknown>, scope: Scope): void;
/**
 * @param {unknown} tablePrefix
 * @param {Scope} scope
 */
export declare function checkTablePrefix(tablePrefix: unknown, { where, ErrorClass }: Scope): void;
