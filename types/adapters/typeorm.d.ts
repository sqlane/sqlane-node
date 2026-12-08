export type TypeOrmConnection = any;
export type TypeOrmAdapterOptions = import('../types.js').AdapterSettings;
/**
 * The adapter for TypeORM (MySQL or MariaDB with mysql2, or PostgreSQL). `enqueue` then takes a DataSource (a
 * transaction of its own), the EntityManager of a transaction (`dataSource.transaction(manager => …)`), or a
 * QueryRunner in a transaction.
 * @param {any} dataSource The queue's own DataSource, initialized: claims, leases, results.
 * @param {TypeOrmAdapterOptions} options `dialect`: `'mysql'` or `'mariadb'` with the type `"mysql"`, `'mariadb'` with
 *     the type `"mariadb"`, `'postgres'` with the type `"postgres"`.
 * @returns {import('../types.js').Adapter<TypeOrmConnection>}
 */
export declare function typeOrmAdapter(dataSource: any, options: TypeOrmAdapterOptions): import('../types.js').Adapter<TypeOrmConnection>;
