import { FatalJobError } from './errors.js';
/** The longest stack kept with a job error: the error row and the failure job stay small. */
export declare const MAX_STACK_LENGTH: number;
/** The most UTF-8 bytes of the JSON of a `FatalJobError`'s `details` kept with a job error. */
export declare const MAX_DETAILS_BYTES: number;
/**
 * The error of a stall: written by the stall recovery, and by the claim that fails a job past its maxStalls.
 * @type {Readonly<ErrorJson>}
 */
export declare const STALLED_ERROR: Readonly<ErrorJson>;
export type ErrorJson = {
    name: string;
    message: string;
    stack?: string;
    code?: string;
    /**
     * A `FatalJobError`'s `details`: a parsed copy of its JSON.
     */
    details?: unknown;
};
export type ErrorJsonOptions = {
    /**
     * Called when the `details` of a `FatalJobError` are
     * not JSON or larger than MAX_DETAILS_BYTES: they are left out of the JSON.
     */
    onDroppedDetails?: (error: FatalJobError) => void;
};
/**
 * The JSON of an error, for `last_error` and the failure job. A thrown non-Error becomes its string. Its texts are
 * well-formed and without NUL (see storableText). The `details` of a `FatalJobError` are kept when they are JSON of
 * at most MAX_DETAILS_BYTES, else dropped with `onDroppedDetails`; no `details` key when it has none.
 * @param {unknown} error
 * @param {ErrorJsonOptions} [options]
 * @returns {ErrorJson}
 */
export declare function toErrorJson(error: unknown, { onDroppedDetails }?: ErrorJsonOptions): ErrorJson;
