// SQL helpers shared by the stores of the schedules: times as epoch milliseconds and back, and chunks of a list.

/** @typedef {'postgres' | 'mysql'} Family */

/**
 * @param {Family} family
 * @param {string} column
 * @returns {string} Its milliseconds since the epoch, in SQL.
 */
export function epochMs(family, column) {
    return family === 'postgres'
        ? `floor(EXTRACT(EPOCH FROM ${column}) * 1000)::bigint`
        : `TIMESTAMPDIFF(MICROSECOND, '1970-01-01', ${column}) DIV 1000`;
}

/**
 * @param {unknown} value Milliseconds, as a driver returns them (a string for a bigint), or null.
 * @returns {number | null}
 */
export const msOrNull = value => (value === null || value === undefined ? null : Number(value));

/**
 * @param {Family} family
 * @param {number | null} ms
 * @returns {string | null} As timestamptz or DATETIME(3) (UTC) reads it.
 */
export function timeOf(family, ms) {
    if (ms === null) {
        return null;
    }

    const iso = new Date(ms).toISOString();

    return family === 'postgres' ? iso : iso.replace('T', ' ').replace('Z', '');
}
