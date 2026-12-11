// Your sqlane instance, as the examples name it: one per process, over the queue's own small pool. The examples show
// it with every library, so its connection is the connection of any adapter: a pg pool or client, a Drizzle database
// or transaction, a Knex or Kysely transaction, and so on.
import type { Sqlane } from '@sqlane/core';
import type { DrizzleConnection } from '@sqlane/core/adapter-drizzle';
import type { KnexConnection } from '@sqlane/core/adapter-knex';
import type { KyselyConnection } from '@sqlane/core/adapter-kysely';
import type { MikroOrmConnection } from '@sqlane/core/adapter-mikro-orm';
import type { Mysql2Connection } from '@sqlane/core/adapter-mysql2';
import type { PgConnection } from '@sqlane/core/adapter-pg';
import type { PostgresJsConnection } from '@sqlane/core/adapter-postgres-js';
import type { PrismaConnection } from '@sqlane/core/adapter-prisma';
import type { SequelizeConnection } from '@sqlane/core/adapter-sequelize';
import { Pool } from 'pg';
import { databaseUrl } from './db.js';

export { appPool, db, pool } from './db.js';

/** A connection of any adapter. TypeORM's is `any`, so it stays out: a TypeORM `EntityManager` is a Drizzle-like one */
export type AnyConnection = PgConnection | DrizzleConnection | Mysql2Connection | PostgresJsConnection | KnexConnection
    | KyselyConnection | PrismaConnection | SequelizeConnection | MikroOrmConnection;

/** The queue's own small pool */
export const queuePool = new Pool({ connectionString: databaseUrl, max: 3 });

export declare const sqlane: Sqlane<AnyConnection>;
