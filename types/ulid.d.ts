/**
 * Creates a generator of 26-character ULIDs, increasing within this factory even when the clock moves backward.
 * @param {{ now?: () => number, random?: () => Uint8Array }} [options] Clock and 10-byte entropy source for tests.
 * @returns {() => string}
 */
export declare function createMonotonicUlid({ now, random }?: {
    now?: () => number;
    random?: () => Uint8Array;
}): () => string;
/**
 * One ULID of a given time, its random part from crypto: not monotonic (a run-now job's id, by the database time).
 * @param {number} ms
 * @returns {string}
 */
export declare function ulidAt(ms: number): string;
/**
 * @param {string} ulid A 26-character ULID, uppercase.
 * @returns {number | null} The milliseconds of its time part. Null: not a ULID.
 */
export declare function ulidTimeOf(ulid: string): number | null;
