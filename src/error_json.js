import { FatalJobError } from './errors.js';
import { serializePayload } from './payload.js';

/** The longest stack kept with a job error: the error row and the failure job stay small. */
export const MAX_STACK_LENGTH = 8 * 1024;

/** The most UTF-8 bytes of the JSON of a `FatalJobError`'s `details` kept with a job error. */
export const MAX_DETAILS_BYTES = 16 * 1024;

/**
 * The error of a stall: written by the stall recovery, and by the claim that fails a job past its maxStalls.
 * @type {Readonly<ErrorJson>}
 */
export const STALLED_ERROR = Object.freeze({
    name: 'StalledError',
    message: 'The lease of the job ended: its process stopped or blocked',
});

/**
 * @typedef {object} ErrorJson
 * @property {string} name
 * @property {string} message
 * @property {string} [stack]
 * @property {string} [code]
 * @property {unknown} [details] A `FatalJobError`'s `details`: a parsed copy of its JSON.
 */

/**
 * @typedef {object} ErrorJsonOptions
 * @property {(error: FatalJobError) => void} [onDroppedDetails] Called when the `details` of a `FatalJobError` are
 * not JSON or larger than MAX_DETAILS_BYTES: they are left out of the JSON.
 */

/**
 * Text that every database stores in JSON: PostgreSQL jsonb refuses a NUL and a lone surrogate, MySQL and MariaDB a
 * lone surrogate. Each becomes U+FFFD.
 * @param {string} text
 * @returns {string}
 */
function storableText(text) {
    return text.toWellFormed().replaceAll('\0', '\uFFFD');
}

/**
 * The stack, cut to MAX_STACK_LENGTH; a surrogate pair at the cut is dropped whole.
 * @param {string} stack
 * @returns {string}
 */
function cutStack(stack) {
    const cut = stack.slice(0, MAX_STACK_LENGTH);

    // A high surrogate last: its low one is past the cut
    return cut.length < stack.length && /[\uD800-\uDBFF]$/u.test(cut) ? cut.slice(0, -1) : cut;
}

/**
 * The `details` of a `FatalJobError`, as a parsed copy of their JSON; undefined when they are not JSON (as a payload:
 * well-formed, without NUL) or larger than MAX_DETAILS_BYTES.
 * @param {unknown} details
 * @returns {unknown}
 */
function storableDetails(details) {
    try {
        return JSON.parse(serializePayload(details, MAX_DETAILS_BYTES, 'details'));
    } catch {
        return undefined;
    }
}

/**
 * The JSON of an error, for `last_error` and the failure job. A thrown non-Error becomes its string. Its texts are
 * well-formed and without NUL (see storableText). The `details` of a `FatalJobError` are kept when they are JSON of
 * at most MAX_DETAILS_BYTES, else dropped with `onDroppedDetails`; no `details` key when it has none.
 * @param {unknown} error
 * @param {ErrorJsonOptions} [options]
 * @returns {ErrorJson}
 */
export function toErrorJson(error, { onDroppedDetails } = {}) {
    if (!(error instanceof Error)) {
        return { name: 'Error', message: storableText(String(error)) };
    }

    const { code } = /** @type {{ code?: unknown }} */ (error);
    /** @type {ErrorJson} */
    const json = {
        name: storableText(String(error.name)),
        message: storableText(String(error.message)),
        ...(error.stack && { stack: storableText(cutStack(String(error.stack))) }),
        ...(typeof code === 'string' && { code: storableText(code) }),
    };

    if (error instanceof FatalJobError && error.details !== undefined) {
        const details = storableDetails(error.details);

        if (details === undefined) {
            onDroppedDetails?.(error);
        } else {
            json.details = details;
        }
    }

    return json;
}
