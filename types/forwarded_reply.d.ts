/**
 * Registers a value that forwardReply() resolves to.
 * @param {object} reply
 */
export declare function markForwarded(reply: object): void;
/**
 * @param {unknown} value
 * @returns {value is import('./types.js').ForwardedReply} The value was made by forwardReply(), in any run.
 */
export declare function isForwardedReply(value: unknown): value is import('./types.js').ForwardedReply;
