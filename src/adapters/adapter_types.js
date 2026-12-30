// The helper types of the adapters: internal, not in the `exports` of package.json. The subpath modules name them by
// `@import`, so that their declarations do not export them (a top-level `@typedef` of a module is an export).

// The own options of the adapter factories: `<Lib>AdapterOptions` = `AdapterSettings<D> & <Lib>OwnOptions`. Object
// typedefs, so that the declarations carry the docs of each property (an editor's hover).

/**
 * @typedef {object} PgOwnOptions
 * @property {boolean} [notify] Hints by LISTEN/NOTIFY: `pg_notify` in the enqueue transaction, delivered on commit.
 *     Default: false.
 * @property {boolean} [prepare] Named prepared statements: each SQL text is parsed and planned once per connection.
 *     Set false behind a pooler in transaction mode without prepared statement support (PgBouncer before 1.21).
 *     Default: true.
 */

/**
 * @typedef {object} PostgresJsOwnOptions
 * @property {boolean} [notify] Hints by LISTEN/NOTIFY: `pg_notify` in the enqueue transaction, delivered on commit.
 *     Default: false.
 */

/**
 * @typedef {object} DrizzleOwnOptions
 * @property {boolean} [notify] PostgreSQL: hints by LISTEN/NOTIFY, as `pgAdapter(pool, { dialect: 'postgres', notify:
 *     true })`. Default: false.
 */

/**
 * @typedef {object} KnexOwnOptions
 * @property {boolean} [prepare] pg: named prepared statements, each SQL text parsed and planned once per connection.
 *     Opt-in: not behind a pooler in transaction mode without prepared statement support (PgBouncer before 1.21).
 *     Default: false.
 */

/**
 * @typedef {object} SequelizeOwnOptions
 * @property {boolean} [prepare] The "postgres" dialect: named prepared statements, each SQL text parsed and planned
 *     once per connection. Opt-in: not behind a pooler in transaction mode without prepared statement support
 *     (PgBouncer before 1.21). Default: false.
 */

/**
 * @typedef {object} MikroOrmOwnOptions
 * @property {boolean} [prepare] PostgreSQL: named prepared statements, each SQL text parsed and planned once per
 *     connection. MikroORM 6: all of sqlane's SQL. MikroORM 7.2+: the queue's own SQL, on the pg pool under Kysely
 *     (an enqueue runs through Kysely, unnamed). Opt-in: not behind a pooler in transaction mode without prepared
 *     statement support (PgBouncer before 1.21). Default: false.
 */

/**
 * Runs sqlane's SQL on a raw driver connection (knex).
 * @typedef {(connection: any) => import('../types.js').Executor} ToExecutor
 */

/** @typedef {{ records: any[], affected?: number }} StructuredResult The result of `query(…, true)` (TypeORM) */

/** @typedef {{ queryRunner: QueryRunnerLike }} ManagerLike A TypeORM EntityManager, as far as the adapter reads it */

/**
 * A TypeORM QueryRunner, as far as the adapter reads it.
 * @typedef {object} QueryRunnerLike
 * @property {(sql: string, params: unknown[], structured: true) => Promise<StructuredResult>} query
 * @property {boolean} isTransactionActive
 * @property {() => Promise<void>} startTransaction
 * @property {() => Promise<void>} release
 * @property {any} [dataSource] TypeORM 1.x.
 * @property {any} [connection] TypeORM 0.3.
 */

/**
 * postgres.js: keeps a transaction of sqlane's own from its connection once that is lost.
 * @typedef {object} TransactionGuard
 * @property {() => void} check Before a statement: throws once the connection is lost.
 * @property {<T>(func: () => Promise<T>) => Promise<T>} settle Runs a callback of postgres.js: never settles once the
 *     connection is lost.
 */

// oxlint-disable-next-line unicorn/require-module-specifiers -- makes the file a module: its typedefs are exported
export {};
