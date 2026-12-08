import type { SequelizeOwnOptions } from './adapter_types.js';
export type SequelizeLike = {
    getDialect: () => string;
    transaction: (options: object, func: (t: SequelizeTransactionLike) => Promise<any>) => Promise<any>;
    connectionManager: {
        getConnection: (options?: any) => Promise<any>;
        releaseConnection: (connection: any) => unknown;
    };
};
export type SequelizeTransactionLike = {
    /**
     * The driver connection: mysql2 (callback API) or a pg client. Optional here because
     * Sequelize's types don't declare it; a running transaction always has it.
     */
    connection?: any;
    /**
     * Of a nested transaction (a savepoint).
     */
    parent?: SequelizeTransactionLike | undefined;
    afterCommit: (func: () => void) => void;
};
export type SequelizeAdapterOptions = import('../types.js').AdapterSettings & SequelizeOwnOptions;
export type SequelizeConnection = SequelizeLike | SequelizeTransactionLike;
/**
 * The adapter for Sequelize 6 (MySQL, MariaDB or PostgreSQL). `enqueue` then takes a Sequelize instance (a transaction
 * of its own) or a Sequelize transaction, also nested (the caller's: the job commits with it).
 * @param {SequelizeLike} sequelize The queue's own Sequelize instance: claims, leases, results. A small pool of its
 *     own is best.
 * @param {SequelizeAdapterOptions} options `dialect`: `'mysql'` or `'mariadb'` with the "mysql" dialect of Sequelize
 *     (mysql2), `'mariadb'` with its "mariadb" dialect, `'postgres'` with its "postgres" dialect. The "postgres"
 *     dialect: `{ prepare: true }`, named prepared statements.
 * @returns {import('../types.js').Adapter<SequelizeConnection>}
 */
export declare function sequelizeAdapter(sequelize: SequelizeLike, options: SequelizeAdapterOptions): import('../types.js').Adapter<SequelizeConnection>;
