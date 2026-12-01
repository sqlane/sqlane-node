// The ForwardedReply values that forwardReply() made. Its brand is in the type only: a handler's return value is a
// ForwardedReply by this registry, which holds them weakly.

/** @type {WeakSet<object>} */
const forwarded = new WeakSet();

/**
 * Registers a value that forwardReply() resolves to.
 * @param {object} reply
 */
export function markForwarded(reply) {
    forwarded.add(reply);
}

/**
 * @param {unknown} value
 * @returns {value is import('./types.js').ForwardedReply} The value was made by forwardReply(), in any run.
 */
export function isForwardedReply(value) {
    return typeof value === 'object' && value !== null && forwarded.has(value);
}
