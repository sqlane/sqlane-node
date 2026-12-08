// The options that every adapter takes: the database (`dialect`), which the app always names, and the two hatches of
// the check of the server, `allowUnsupportedDbVersion` and `allowUnsupportedDbConfiguration`. The worker and
// `migrate()` check them against the server (server_check.js).
import { ConfigError } from '../errors.js';
import { isPlainObject } from '../validate.js';

/** The options of every adapter; an adapter adds its own (`notify`, `prepare`). */
const SHARED_KEYS = ['dialect', 'allowUnsupportedDbVersion', 'allowUnsupportedDbConfiguration'];

/**
 * The own options of each adapter that has some: the keys of its `<Lib>OwnOptions` (adapter_types.js), which
 * dialect.test.js ties to these lists. The other adapters take only the shared ones.
 */
export const OWN_KEYS = Object.freeze({
    pg: /** @type {const} */ (['notify', 'prepare']),
    postgresJs: /** @type {const} */ (['notify']),
    drizzle: /** @type {const} */ (['notify']),
    knex: /** @type {const} */ (['prepare']),
    sequelize: /** @type {const} */ (['prepare']),
    mikroOrm: /** @type {const} */ (['prepare']),
});

/**
 * The checked options of an adapter.
 * @template {import('../types.js').Dialect} D
 * @typedef {object} AdapterDialect
 * @property {D} dialect
 * @property {boolean} allowUnsupportedDbVersion
 * @property {boolean} allowUnsupportedDbConfiguration
 */

/**
 * @param {readonly string[]} values
 * @returns {string} `"mysql" or "mariadb"`.
 */
function listOf(values) {
    const quoted = values.map(value => JSON.stringify(value));

    return quoted.length > 1 ? `${quoted.slice(0, -1).join(', ')} or ${quoted.at(-1)}` : quoted.join('');
}

/**
 * Checks the keys of the options of an adapter, then `dialect`, `allowUnsupportedDbVersion` and
 * `allowUnsupportedDbConfiguration`. An unknown key throws, also one set to `undefined` (a setup call).
 * @template {import('../types.js').Dialect} D
 * @param {unknown} options
 * @param {string} where The adapter, for the error.
 * @param {readonly D[]} allowed The dialects of the adapter.
 * @param {readonly string[]} [ownKeys] The adapter's own options: `notify`, `prepare`.
 * @returns {AdapterDialect<D>}
 */
export function checkAdapterDialect(options, where, allowed, ownKeys = []) {
    if (isPlainObject(options)) {
        const keys = new Set([...SHARED_KEYS, ...ownKeys]);
        const unknown = Object.keys(options).filter(key => !keys.has(key));

        if (unknown.length) {
            throw new ConfigError(`${where}: unknown options: ${unknown.join(', ')}`);
        }
    }

    /** @type {{ dialect?: unknown, allowUnsupportedDbVersion?: unknown, allowUnsupportedDbConfiguration?: unknown }} */
    const given = /** @type {any} */ (options) ?? {};
    const dialect = given.dialect;

    if (dialect === undefined) {
        throw new ConfigError(`${where}: "dialect" is required: ${listOf(allowed)}`);
    }

    if (!allowed.includes(/** @type {D} */ (dialect))) {
        throw new ConfigError(`${where}: "dialect" must be ${listOf(allowed)}, not ${JSON.stringify(dialect)}`);
    }

    const allowUnsupportedDbVersion = given.allowUnsupportedDbVersion ?? false;
    const allowUnsupportedDbConfiguration = given.allowUnsupportedDbConfiguration ?? false;

    if (typeof allowUnsupportedDbVersion !== 'boolean') {
        throw new ConfigError(`${where}: "allowUnsupportedDbVersion" must be a boolean`);
    }

    if (typeof allowUnsupportedDbConfiguration !== 'boolean') {
        throw new ConfigError(`${where}: "allowUnsupportedDbConfiguration" must be a boolean`);
    }

    return { dialect: /** @type {D} */ (dialect), allowUnsupportedDbVersion, allowUnsupportedDbConfiguration };
}

/**
 * Checks the dialect against the database that the library tells.
 * @template {import('../types.js').Dialect} D
 * @param {D} dialect Checked.
 * @param {readonly import('../types.js').Dialect[]} possible The dialects of the library's database.
 * @param {string} where The adapter, for the error.
 * @param {string} library What tells the database, for the error: `the client of knex is "mariadb"`.
 * @returns {D}
 */
export function matchLibraryDialect(dialect, possible, where, library) {
    if (!possible.includes(dialect)) {
        throw new ConfigError(`${where}: "dialect" is ${JSON.stringify(dialect)}, but ${library}: ${listOf(possible)}`);
    }

    return dialect;
}
