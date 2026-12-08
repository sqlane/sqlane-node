export type Family = 'postgres' | 'mysql';
/** @typedef {'postgres' | 'mysql'} Family */
/**
 * @param {Family} family
 * @param {string} column
 * @returns {string} Its milliseconds since the epoch, in SQL.
 */
export declare function epochMs(family: Family, column: string): string;
/**
 * The most lanes of a read of every lane with database-defined schedules (readAllDatabaseLanes): `ideal` rounded down
 * to a power of two, 16 or more. One SQL text per power of two: a few prepared statements.
 * @param {number} ideal
 * @returns {number}
 */
export declare const skipReadCap: (ideal: number) => number;
/**
 * @param {unknown} value Milliseconds, as a driver returns them (a string for a bigint), or null.
 * @returns {number | null}
 */
export declare const msOrNull: (value: unknown) => number | null;
/**
 * @param {Family} family
 * @param {number | null} ms
 * @returns {string | null} As timestamptz or DATETIME(3) (UTC) reads it.
 */
export declare function timeOf(family: Family, ms: number | null): string | null;
