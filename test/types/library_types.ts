// Type tests of each adapter with the real objects of its library, as a TypeScript app passes them: checked by tsc
// (pnpm typecheck), never run. public_api_types.js casts `{}` to each adapter's parameter type, so it can't see a
// parameter type that the library's own types don't satisfy. Prisma: its client is generated, so it isn't here.
import { MikroORM } from '@mikro-orm/postgresql';
import { drizzle as drizzle1 } from 'drizzle-orm-1/node-postgres';
import { drizzle as drizzleMysql } from 'drizzle-orm/mysql2';
import { drizzle } from 'drizzle-orm/node-postgres';
import { drizzle as drizzlePostgresJs } from 'drizzle-orm/postgres-js';
import knex from 'knex';
import { Kysely, PostgresDialect } from 'kysely';
import mysql from 'mysql2/promise';
import { Pool } from 'pg';
import postgres from 'postgres';
import { Sequelize } from 'sequelize';
import { DataSource } from 'typeorm';
import { createSqlane, defineLane } from '@sqlane/core';
import { drizzleAdapter } from '@sqlane/core/adapter-drizzle';
import { knexAdapter } from '@sqlane/core/adapter-knex';
import { kyselyAdapter } from '@sqlane/core/adapter-kysely';
import { mikroOrmAdapter } from '@sqlane/core/adapter-mikro-orm';
import { mysql2Adapter } from '@sqlane/core/adapter-mysql2';
import { pgAdapter } from '@sqlane/core/adapter-pg';
import { postgresJsAdapter } from '@sqlane/core/adapter-postgres-js';
import { sequelizeAdapter } from '@sqlane/core/adapter-sequelize';
import { typeOrmAdapter } from '@sqlane/core/adapter-typeorm';

const job = defineLane<{ orderId: number }>({ name: 'send_receipt' });

/** The type tests: never called. */
export async function libraryTypes() {
    const pgPool = new Pool();
    const pg = createSqlane({ adapter: pgAdapter(pgPool, { dialect: 'postgres' }) });
    const client = await pgPool.connect();

    await pg.enqueue({ connection: client, lane: job, payload: { orderId: 1 } });
    await pg.enqueue({ connection: pgPool, lane: job, payload: { orderId: 1 } });

    const mysqlPool = mysql.createPool({});
    const my = createSqlane({ adapter: mysql2Adapter(mysqlPool, { dialect: 'mysql' }) });
    const connection = await mysqlPool.getConnection();

    await my.enqueue({ connection, lane: job, payload: { orderId: 1 } });

    const sql = postgres();
    const pj = createSqlane({ adapter: postgresJsAdapter(sql, { dialect: 'postgres' }) });

    await sql.begin(async (tx) => {
        await pj.enqueue({ connection: tx, lane: job, payload: { orderId: 1 } });
    });
    await pj.enqueue({ connection: sql, lane: job, payload: { orderId: 1 } });

    const db = drizzle({ client: pgPool });
    const dz = createSqlane({ adapter: drizzleAdapter(db, { dialect: 'postgres', notify: true }) });

    await db.transaction(async (tx) => {
        await dz.enqueue({ connection: tx, lane: job, payload: { orderId: 1 } });
    });
    await dz.enqueue({ connection: db, lane: job, payload: { orderId: 1 } });
    drizzleAdapter(drizzle1({ client: pgPool }), { dialect: 'postgres' });
    drizzleAdapter(drizzlePostgresJs(sql), { dialect: 'postgres' });
    drizzleAdapter(drizzleMysql({ client: mysqlPool }), { dialect: 'mysql' });

    const kx = knex({ client: 'pg' });
    const kn = createSqlane({ adapter: knexAdapter(kx, { dialect: 'postgres' }) });

    await kx.transaction(async (trx) => {
        await kn.enqueue({ connection: trx, lane: job, payload: { orderId: 1 } });
    });

    const ky = new Kysely<object>({ dialect: new PostgresDialect({ pool: pgPool }) });
    const ks = createSqlane({ adapter: kyselyAdapter(ky, { dialect: 'postgres' }) });

    await ky.transaction().execute(async (trx) => {
        await ks.enqueue({ connection: trx, lane: job, payload: { orderId: 1 } });
    });

    const sequelize = new Sequelize('postgres://localhost/app');
    const sq = createSqlane({ adapter: sequelizeAdapter(sequelize, { dialect: 'postgres' }) });

    await sequelize.transaction(async (t) => {
        await sq.enqueue({ connection: t, lane: job, payload: { orderId: 1 } });
    });
    await sq.enqueue({ connection: sequelize, lane: job, payload: { orderId: 1 } });

    const dataSource = new DataSource({ type: 'postgres' });
    const to = createSqlane({ adapter: typeOrmAdapter(dataSource, { dialect: 'postgres' }) });

    await dataSource.transaction(async (manager) => {
        await to.enqueue({ connection: manager, lane: job, payload: { orderId: 1 } });
    });

    const orm = await MikroORM.init({ dbName: 'app' });
    const mo = createSqlane({ adapter: mikroOrmAdapter(orm.em, { dialect: 'postgres' }) });

    await orm.em.transactional(async (em) => {
        await mo.enqueue({ connection: em, lane: job, payload: { orderId: 1 } });
    });
}
