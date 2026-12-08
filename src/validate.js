import { inspect } from 'node:util';
import { parseDuration } from './duration.js';

/** A name of a lane or of a limit: no `:` (the job id is `<lane>:<dedupeKey>`), lowercase. */
export const NAME_REGEXP = /^[a-z][a-z0-9_.-]{0,127}$/;

/** A table prefix: the longest table name, `<prefix>migrations`, stays within the 63 characters of PostgreSQL. */
export const TABLE_PREFIX_REGEXP = /^[a-z][a-z0-9_]{0,31}$/;

/** Printable ASCII, no space at the ends: MySQL `ascii_bin` ignores trailing spaces in comparisons. */
export const PRINTABLE_ID_REGEXP = /^[\x21-\x7E](?:[\x20-\x7E]*[\x21-\x7E])?$/;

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
export function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Throws if the value is not an object with only the allowed keys.
 * @param {unknown} value
 * @param {readonly string[]} allowedKeys
 * @param {string} label E.g. `"options"`.
 * @param {Scope} scope
 * @returns {Record<string, unknown>}
 */
export function checkObject(value, allowedKeys, label, { where, ErrorClass }) {
    if (!isPlainObject(value)) {
        throw new ErrorClass(`${where}: ${label} must be an object`);
    }

    const unknownKeys = Object.keys(value).filter(key => !allowedKeys.includes(key));

    if (unknownKeys.length) {
        throw new ErrorClass(`${where}: unknown ${label}: ${unknownKeys.join(', ')}`);
    }

    return value;
}

/**
 * A call takes one object of params, or none: an argument after them throws.
 * @param {number} extra The count of the arguments after the params; of a call without params, of all its arguments.
 * @param {string} message E.g. `schedules.get(): takes one object: schedules.get({ schedule })`.
 * @param {new (message: string) => Error} ErrorClass `InvalidParamsError`; `ConfigError` in a setup call.
 */
export function checkNoExtraArguments(extra, message, ErrorClass) {
    if (extra > 0) {
        throw new ErrorClass(message);
    }
}

/** The keys of `CloseParams`. */
const CLOSE_NAMES = new Set(['deadline', 'mode', 'exitsBy']);

/**
 * The params of `close()`, which never rejects because of them, so a shutdown always releases its jobs: an
 * argument after the params, params that are not an object, and unknown keys (`undefined` too) log a warning and are
 * ignored. On each call.
 * @param {import('./types.js').Logger | undefined} logger
 * @param {unknown} params
 * @param {number} extra The count of the arguments after the params.
 */
export function warnCloseParams(logger, params, extra) {
    /**
     * @param {string} message
     * @returns {void}
     */
    const warn = message => logger?.warn({ options: params }, `sqlane: close()${message}`);

    if (extra > 0) {
        warn(' takes one object: close({ deadline, mode, exitsBy }): the arguments after it are ignored');
    }

    if (params === undefined) {
        return;
    }

    if (!isPlainObject(params)) {
        warn(': params must be an object: the defaults are used');

        return;
    }

    const unknownKeys = Object.keys(params).filter(key => !CLOSE_NAMES.has(key));

    if (unknownKeys.length) {
        warn(`: unknown params: ${unknownKeys.join(', ')}`);
    }
}

/**
 * Throws if a write has no connection: sqlane does not fall back to its own pool.
 * @param {unknown} connection
 * @param {Scope} scope
 * @param {string} [alternative] Appended to the message: another way to call, e.g. `; or mode: 'batches'`.
 */
export function checkConnection(connection, { where, ErrorClass }, alternative = '') {
    if (connection === undefined || connection === null) {
        throw new ErrorClass(`${where}: "connection" is required: a client in your transaction, or a pool${
            alternative}`);
    }
}

/**
 * Checks where a write runs: `InTransaction` (`mode` `'atomic'` or absent, `connection` required) or `InBatches`
 * (`mode: 'batches'`, no `connection`: sqlane's own pool). The writes of `sqlane.jobs` take both; a write without
 * batches takes `InTransaction` only.
 * @param {{ connection: unknown, mode: unknown }} params The fields as given; `undefined`: absent.
 * @param {Scope} scope
 * @param {{ batches?: boolean }} [options] `batches`: `mode: 'batches'` is allowed. Default: true.
 * @returns {'atomic' | 'batches'} The mode.
 */
export function checkWriteMode({ connection, mode = 'atomic' }, { where, ErrorClass }, { batches = true } = {}) {
    if (mode !== 'atomic' && (mode !== 'batches' || !batches)) {
        throw new ErrorClass(`${where}: "mode" must be ${batches ? '\'atomic\' or \'batches\'' : '\'atomic\''}, got ${
            inspect(mode, { depth: 2, breakLength: Infinity })}`);
    }

    if (mode === 'batches') {
        if (connection !== undefined) {
            throw new ErrorClass(`${where}: mode 'batches' runs on sqlane's own pool: it takes no "connection"`);
        }

        return 'batches';
    }

    checkConnection(
        connection,
        { where, ErrorClass },
        batches ? '; or mode: \'batches\' with "matching", on sqlane\'s own pool' : '',
    );

    return 'atomic';
}

/**
 * @param {unknown} value
 * @param {string} label
 * @param {Scope} scope
 * @param {number} [min] Default: 1.
 */
export function checkInteger(value, label, { where, ErrorClass }, min = 1) {
    if (!Number.isSafeInteger(value) || /** @type {number} */ (value) < min) {
        throw new ErrorClass(`${where}: ${label} must be an integer of at least ${min}, got ${JSON.stringify(value)}`);
    }
}

/**
 * @param {unknown} value
 * @param {string} label
 * @param {Scope} scope
 * @param {boolean} [positive] Default: false: 0 is a duration.
 * @returns {number} Milliseconds.
 */
export function checkDuration(value, label, { where, ErrorClass }, positive = false) {
    const ms = parseDuration(value);

    if (ms === null || (positive && ms === 0)) {
        throw new ErrorClass(
            `${where}: ${label} must be a ${positive ? 'positive ' : ''}duration ('5s', '4m30s', or milliseconds), `
            + `got ${JSON.stringify(value)}`,
        );
    }

    return ms;
}

/**
 * A backoff of a lane or of the defaults: a rule, or a function (checked when it runs).
 * @param {unknown} value
 * @param {Scope} scope
 */
export function checkBackoff(value, scope) {
    if (typeof value !== 'function') {
        checkBackoffRule(value, scope);
    }
}

/**
 * An `'exponential'`, `'fixed'` or `'list'` backoff.
 * @param {unknown} value
 * @param {Scope} scope
 * @param {string} [name] The name of the value in the messages. Default: `backoff`.
 */
export function checkBackoffRule(value, scope, name = 'backoff') {
    const { where, ErrorClass } = scope;
    const backoff = checkObject(value, ['type', 'delay', 'maxDelay', 'delays', 'jitter'], `"${name}" options`, scope);

    if (backoff.type !== 'exponential' && backoff.type !== 'fixed' && backoff.type !== 'list') {
        throw new ErrorClass(`${where}: "${name}.type" must be 'exponential', 'fixed' or 'list'`);
    }

    if (backoff.type === 'list') {
        for (const key of ['delay', 'maxDelay']) {
            if (backoff[key] !== undefined) {
                throw new ErrorClass(`${where}: "${name}.${key}" is not for a list of waits: use "${name}.delays"`);
            }
        }

        const { delays } = backoff;

        if (!Array.isArray(delays) || !delays.length) {
            throw new ErrorClass(`${where}: "${name}.delays" must be a non-empty array of durations`);
        }

        for (const [at, delay] of delays.entries()) {
            checkDuration(delay, `"${name}.delays[${at}]"`, scope);
        }
    } else {
        if (backoff.delays !== undefined) {
            throw new ErrorClass(`${where}: "${name}.delays" is only for the list of waits (type 'list')`);
        }

        const delayMs = checkDuration(backoff.delay, `"${name}.delay"`, scope);

        if (backoff.maxDelay !== undefined) {
            if (backoff.type === 'fixed') {
                throw new ErrorClass(`${where}: "${name}.maxDelay" is only for the exponential backoff`);
            }

            if (checkDuration(backoff.maxDelay, `"${name}.maxDelay"`, scope) < delayMs) {
                throw new ErrorClass(`${where}: "${name}.maxDelay" must be at least "${name}.delay"`);
            }
        }
    }

    const { jitter } = backoff;

    if (jitter !== undefined && (typeof jitter !== 'number' || !(jitter >= 0 && jitter <= 1))) {
        throw new ErrorClass(`${where}: "${name}.jitter" must be a number from 0 to 1`);
    }
}

/**
 * @param {unknown} value
 * @param {Scope} scope
 */
export function checkRetention(value, scope) {
    const retention = checkObject(value, ['completed', 'failed'], '"retention" options', scope);

    for (const key of ['completed', 'failed']) {
        if (retention[key] !== undefined) {
            checkDuration(retention[key], `"retention.${key}"`, scope);
        }
    }
}

/**
 * Checks the options that a definition, the instance defaults and an enqueue share.
 * @param {Record<string, unknown>} options
 * @param {Scope} scope
 */
export function checkOptionFields(options, scope) {
    if (options.maxAttempts !== undefined) {
        checkInteger(options.maxAttempts, '"maxAttempts"', scope);
    }

    if (options.maxStalls !== undefined) {
        checkInteger(options.maxStalls, '"maxStalls"', scope, 0);
    }

    if (options.backoff !== undefined) {
        checkBackoff(options.backoff, scope);
    }

    if (options.retention !== undefined) {
        checkRetention(options.retention, scope);
    }

    if (options.timeout !== undefined) {
        checkDuration(options.timeout, '"timeout"', scope, true);
    }
}

/**
 * @param {unknown} tablePrefix
 * @param {Scope} scope
 */
export function checkTablePrefix(tablePrefix, { where, ErrorClass }) {
    if (typeof tablePrefix !== 'string' || !TABLE_PREFIX_REGEXP.test(tablePrefix)) {
        throw new ErrorClass(`${where}: "tablePrefix" must match ${TABLE_PREFIX_REGEXP}`);
    }
}
