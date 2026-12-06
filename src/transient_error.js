/**
 * MySQL: deadlock, lock wait timeout. MariaDB: a record changed since the read view (`innodb_snapshot_isolation`).
 * PostgreSQL: serialization failure, deadlock. Prisma: a conflict, a deadlock.
 */
const TRANSIENT_CODES = new Set(['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT', 'ER_CHECKREAD', '40001', '40P01', 'P2034']);
const TRANSIENT_ERRNOS = new Set([1020, 1205, 1213]);
/** The kind of an error of a Prisma driver adapter */
const TRANSIENT_KINDS = new Set(['TransactionWriteConflict']);
/** PostgreSQL: undefined table. MySQL, MariaDB: no such table. Prisma: the table does not exist. */
const MISSING_TABLE_CODES = new Set(['42P01', 'ER_NO_SUCH_TABLE', 'P2021']);
const MISSING_TABLE_ERRNOS = new Set([1146]);
const MISSING_TABLE_KINDS = new Set(['TableDoesNotExist']);
/** PostgreSQL: undefined column. MySQL, MariaDB: unknown column. Prisma: the column does not exist. */
const MISSING_COLUMN_CODES = new Set(['42703', 'ER_BAD_FIELD_ERROR', 'P2022']);
const MISSING_COLUMN_ERRNOS = new Set([1054]);
const MISSING_COLUMN_KINDS = new Set(['ColumnNotFound']);
/** MySQL, MariaDB: the index that `FORCE INDEX` names does not exist */
const MISSING_INDEX_CODES = new Set(['ER_KEY_DOES_NOT_EXITS']);
const MISSING_INDEX_ERRNOS = new Set([1176]);
const MISSING_INDEX_KINDS = new Set();
/**
 * The database cannot be reached: sockets, PostgreSQL connection errors and shutdowns, too many connections, Prisma
 * connection errors and pool timeouts.
 */
const CONNECTION_CODES = new Set([
    'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EHOSTUNREACH', 'PROTOCOL_CONNECTION_LOST',
    'ER_CON_COUNT_ERROR', '57P01', '57P02', '57P03', 'P1001', 'P1017', 'P2024',
]);
const CONNECTION_ERRNOS = new Set([1040]);
/** The pool acquire timeouts: knex, generic-pool, Sequelize */
const CONNECTION_NAMES = new Set(['KnexTimeoutError', 'TimeoutError', 'ConnectionAcquireTimeoutError']);
const CONNECTION_KINDS = new Set(['DatabaseNotReachable', 'ConnectionClosed', 'SocketTimeout']);

/**
 * @typedef {object} ErrorFields
 * @property {unknown} [name]
 * @property {unknown} [code]
 * @property {unknown} [errno]
 * @property {unknown} [originalCode] Prisma: the code of the database.
 * @property {unknown} [kind] Prisma: the kind of the error of its driver adapter.
 * @property {unknown} [cause]
 * @property {{ driverAdapterError?: unknown, code?: unknown }} [meta] Prisma: the error of its driver adapter; the code
 *     of the database (raw queries).
 * @property {unknown} [original] Sequelize: the error of the driver.
 * @property {unknown} [parent] Sequelize: the error of the driver.
 * @property {unknown} [driverError] TypeORM: the error of the driver.
 */

/**
 * Looks through the error, its causes, and the errors of the drivers that ORMs wrap.
 * @param {unknown} error
 * @param {(fields: ErrorFields) => boolean} predicate
 * @returns {boolean} One of them matches.
 */
function someError(error, predicate) {
    /** @type {unknown[]} */
    const pending = [error];
    const seen = new Set();

    for (let depth = 0; pending.length && depth < 20; depth++) {
        const current = /** @type {ErrorFields | null | undefined} */ (pending.shift());

        if (!current || typeof current !== 'object' || seen.has(current)) {
            continue;
        }

        seen.add(current);

        if (predicate(current)) {
            return true;
        }

        pending.push(current.cause, current.meta?.driverAdapterError, current.original, current.parent,
            current.driverError);
    }

    return false;
}

/**
 * @param {ErrorFields} fields
 * @param {{ codes: Set<string>, errnos: Set<number>, kinds: Set<string> }} sets
 * @returns {boolean}
 */
function matches({ code, errno, originalCode, kind, meta }, { codes, errnos, kinds }) {
    return codes.has(String(code)) || errnos.has(Number(errno)) || codes.has(String(originalCode))
        || errnos.has(Number(originalCode)) || kinds.has(String(kind)) || codes.has(String(meta?.code))
        || errnos.has(Number(meta?.code));
}

/**
 * A database error that a retry of the same work can pass: the transaction lost a lock race. Looks through the causes,
 * and through the error of a Prisma driver adapter.
 * @param {unknown} error
 * @returns {boolean}
 */
export function isTransientDbError(error) {
    return someError(error, fields => matches(fields, {
        codes: TRANSIENT_CODES,
        errnos: TRANSIENT_ERRNOS,
        kinds: TRANSIENT_KINDS,
    }));
}

/**
 * A table is missing: `migrate()` has not run.
 * @param {unknown} error
 * @returns {boolean}
 */
export function isMissingTableError(error) {
    return someError(error, fields => matches(fields, {
        codes: MISSING_TABLE_CODES,
        errnos: MISSING_TABLE_ERRNOS,
        kinds: MISSING_TABLE_KINDS,
    }));
}

/**
 * A column is missing: a migration has not run.
 * @param {unknown} error
 * @returns {boolean}
 */
export function isMissingColumnError(error) {
    return someError(error, fields => matches(fields, {
        codes: MISSING_COLUMN_CODES,
        errnos: MISSING_COLUMN_ERRNOS,
        kinds: MISSING_COLUMN_KINDS,
    }));
}

/**
 * An index that a statement forces is missing: a migration has not run.
 * @param {unknown} error
 * @returns {boolean}
 */
export function isMissingIndexError(error) {
    return someError(error, fields => matches(fields, {
        codes: MISSING_INDEX_CODES,
        errnos: MISSING_INDEX_ERRNOS,
        kinds: MISSING_INDEX_KINDS,
    }));
}

/** MySQL, MariaDB: a lock wait timeout (`innodb_lock_wait_timeout`, 50 s by default) */
const LOCK_WAIT_TIMEOUT_CODES = new Set(['ER_LOCK_WAIT_TIMEOUT']);
const LOCK_WAIT_TIMEOUT_ERRNOS = new Set([1205]);

/**
 * A transient error that is worth a retry at once: a deadlock, a serialization failure, a 1020. Not a lock wait
 * timeout: the lock that it waited for is likely still held, and each retry would wait as long again.
 * @param {unknown} error
 * @returns {boolean}
 */
export function isQuickRetryError(error) {
    return isTransientDbError(error) && !someError(error, fields => matches(fields, {
        codes: LOCK_WAIT_TIMEOUT_CODES,
        errnos: LOCK_WAIT_TIMEOUT_ERRNOS,
        kinds: MISSING_INDEX_KINDS,
    }));
}

/** PostgreSQL: `lock_timeout` (55P03). MySQL, MariaDB: `lock_wait_timeout` and `innodb_lock_wait_timeout` (1205). */
const LOCK_TIMEOUT_CODES = new Set(['55P03', 'ER_LOCK_WAIT_TIMEOUT']);

/**
 * A lock was not free in time: an advisory lock, or the lock of a table (PostgreSQL `lock_timeout`, MySQL and MariaDB
 * `lock_wait_timeout`).
 * @param {unknown} error
 * @returns {boolean}
 */
export function isLockTimeoutError(error) {
    return someError(error, fields => matches(fields, {
        codes: LOCK_TIMEOUT_CODES,
        errnos: LOCK_WAIT_TIMEOUT_ERRNOS,
        kinds: MISSING_INDEX_KINDS,
    }));
}

/** MySQL, MariaDB: an unknown system variable, such as `innodb_snapshot_isolation` before MariaDB 10.11.8 */
const UNKNOWN_VARIABLE_CODES = new Set(['ER_UNKNOWN_SYSTEM_VARIABLE']);
const UNKNOWN_VARIABLE_ERRNOS = new Set([1193]);

/**
 * The server does not know a system variable that a statement sets.
 * @param {unknown} error
 * @returns {boolean}
 */
export function isUnknownSystemVariableError(error) {
    return someError(error, fields => matches(fields, {
        codes: UNKNOWN_VARIABLE_CODES,
        errnos: UNKNOWN_VARIABLE_ERRNOS,
        kinds: MISSING_INDEX_KINDS,
    }));
}

/**
 * The database cannot be reached, or the pool gives no connection: other work fails the same way.
 * @param {unknown} error
 * @returns {boolean}
 */
export function isConnectionError(error) {
    return someError(error, fields => matches(fields, {
        codes: CONNECTION_CODES,
        errnos: CONNECTION_ERRNOS,
        kinds: CONNECTION_KINDS,
    }) || CONNECTION_NAMES.has(String(fields.name)) || String(fields.code).startsWith('08'));
}
