import type { MikroOrmOwnOptions } from './adapter_types.js';
export type EntityManagerLike = {
    /**
     * A knex transaction (MikroORM 6), a Kysely controlled transaction
     * (MikroORM 7), or undefined.
     */
    getTransactionContext: () => any;
    getConnection: (type: 'write') => any;
    /**
     * The EntityManager of the current context: of
     * `em.transactional()`, when called on the global one.
     */
    getContext: (validate: false) => EntityManagerLike;
    getEventManager: () => {
        registerSubscriber: (subscriber: object) => void;
    };
};
export type MikroOrmConnection = EntityManagerLike;
export type MikroOrmAdapterOptions = import('../types.js').AdapterSettings & MikroOrmOwnOptions;
/**
 * The adapter for MikroORM 6 or 7 (MySQL or PostgreSQL). `enqueue` then takes an EntityManager: of a transaction (the
 * caller's: the job commits with it), the global one inside `em.transactional()` (its transaction), or one outside a
 * transaction (a transaction of its own).
 * @param {EntityManagerLike} em The EntityManager of the queue's own MikroORM: claims, leases, results
 *     (`MikroORM.init()`). A small pool of its own is best.
 * @param {MikroOrmAdapterOptions} options `dialect`: `'mysql'` or `'mariadb'` with `@mikro-orm/mysql`, `'mariadb'` with
 *     `@mikro-orm/mariadb`, `'postgres'` with `@mikro-orm/postgresql`.
 * @returns {import('../types.js').Adapter<MikroOrmConnection>}
 */
export declare function mikroOrmAdapter(em: EntityManagerLike, options: MikroOrmAdapterOptions): import('../types.js').Adapter<MikroOrmConnection>;
