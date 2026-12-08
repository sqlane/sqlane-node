/**
 * The own options of each adapter that has some: the keys of its `<Lib>OwnOptions` (adapter_types.js), which
 * dialect.test.js ties to these lists. The other adapters take only the shared ones.
 */
export declare const OWN_KEYS: Readonly<{
    pg: readonly ["notify", "prepare"];
    postgresJs: readonly ["notify"];
    drizzle: readonly ["notify"];
    knex: readonly ["prepare"];
    sequelize: readonly ["prepare"];
    mikroOrm: readonly ["prepare"];
}>;
export type AdapterDialect<D extends import('../types.js').Dialect> = {
    dialect: D;
    allowUnsupportedDbVersion: boolean;
    allowUnsupportedDbConfiguration: boolean;
};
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
export declare function checkAdapterDialect<D extends import('../types.js').Dialect>(options: unknown, where: string, allowed: readonly D[], ownKeys?: readonly string[]): AdapterDialect<D>;
/**
 * Checks the dialect against the database that the library tells.
 * @template {import('../types.js').Dialect} D
 * @param {D} dialect Checked.
 * @param {readonly import('../types.js').Dialect[]} possible The dialects of the library's database.
 * @param {string} where The adapter, for the error.
 * @param {string} library What tells the database, for the error: `the client of knex is "mariadb"`.
 * @returns {D}
 */
export declare function matchLibraryDialect<D extends import('../types.js').Dialect>(dialect: D, possible: readonly import('../types.js').Dialect[], where: string, library: string): D;
