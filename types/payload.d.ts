export declare const DEFAULT_MAX_PAYLOAD_BYTES: number;
/** The default of `maxProgressBytes`, unless `maxPayloadBytes` is smaller */
export declare const DEFAULT_MAX_PROGRESS_BYTES = 4096;
/**
 * Serializes a payload: JSON, well-formed strings (MySQL refuses a lone surrogate), no NUL character (PostgreSQL
 * refuses it), at most maxBytes.
 * @param {unknown} payload
 * @param {number} maxBytes
 * @param {string} where For the error message.
 * @param {string} [label] What the value is, for the error message. Default: `the payload`.
 * @returns {string} The JSON.
 */
export declare function serializePayload(payload: unknown, maxBytes: number, where: string, label?: string): string;
