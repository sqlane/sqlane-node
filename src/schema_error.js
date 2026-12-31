// A missing table, column or index of sqlane, in a call of the API: a SchemaNotReadyError that says to migrate, with
// the error of the database as its cause. The detection is transient_error.js. See docs/api.md › Errors.
import { SchemaNotReadyError } from './errors.js';
import { isMissingColumnError, isMissingIndexError, isMissingTableError } from './transient_error.js';

/** The migration of the lanes with fair groups and global limits */
export const LIMIT_TURNS = '0015_limit_turns';
/** The end of the message of an error of such a lane without it */
export const NEEDS_LIMIT_TURNS = `a lane with fairGroup and global limits needs the migration ${LIMIT_TURNS}: `
    + 'run schema.migrate()';

/**
 * @param {string} where
 * @param {unknown} error
 * @returns {unknown} A missing table, column or index (a migration not run, such as 0010_pause): a
 *     `SchemaNotReadyError` (`missing_migrations`), with the error as its `cause`. Another error: as it is.
 */
export function schemaErrorOf(where, error) {
    return isMissingTableError(error) || isMissingColumnError(error) || isMissingIndexError(error)
        ? new SchemaNotReadyError(`${where}: the schema is not migrated: run schema.migrate()`, {
                reason: 'missing_migrations',
                cause: error,
            })
        : error;
}

/**
 * @template T
 * @param {string} where
 * @param {() => Promise<T>} func
 * @returns {Promise<T>} A missing table, column or index: a `SchemaNotReadyError` (schemaErrorOf).
 */
export async function withSchemaError(where, func) {
    try {
        return await func();
    } catch (error) {
        throw schemaErrorOf(where, error);
    }
}
