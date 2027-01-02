/** The migration of the lanes with fair groups and global limits */
export declare const LIMIT_TURNS = "0015_limit_turns";
/** The end of the message of an error of such a lane without it */
export declare const NEEDS_LIMIT_TURNS: string;
/**
 * @param {string} where
 * @param {unknown} error
 * @returns {unknown} A missing table, column or index (a migration not run, such as 0010_pause): a
 *     `SchemaNotReadyError` (`missing_migrations`), with the error as its `cause`. Another error: as it is.
 */
export declare function schemaErrorOf(where: string, error: unknown): unknown;
/**
 * @template T
 * @param {string} where
 * @param {() => Promise<T>} func
 * @returns {Promise<T>} A missing table, column or index: a `SchemaNotReadyError` (schemaErrorOf).
 */
export declare function withSchemaError<T>(where: string, func: () => Promise<T>): Promise<T>;
