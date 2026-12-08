import { expect, test } from 'vitest';
import { OWN_KEYS } from './dialect.js';

/**
 * @import { DrizzleOwnOptions, KnexOwnOptions, MikroOrmOwnOptions, PgOwnOptions, PostgresJsOwnOptions,
 *     SequelizeOwnOptions } from './adapter_types.js'
 */

/**
 * `true` when A and B are the same union of keys, else `false`: a list that misses or adds a key fails typecheck.
 * @template A, B
 * @typedef {[A] extends [B] ? ([B] extends [A] ? true : false) : false} SameKeys
 */

/** @type {SameKeys<keyof PgOwnOptions, typeof OWN_KEYS.pg[number]>} */
const pg = true;
/** @type {SameKeys<keyof PostgresJsOwnOptions, typeof OWN_KEYS.postgresJs[number]>} */
const postgresJs = true;
/** @type {SameKeys<keyof DrizzleOwnOptions, typeof OWN_KEYS.drizzle[number]>} */
const drizzle = true;
/** @type {SameKeys<keyof KnexOwnOptions, typeof OWN_KEYS.knex[number]>} */
const knex = true;
/** @type {SameKeys<keyof SequelizeOwnOptions, typeof OWN_KEYS.sequelize[number]>} */
const sequelize = true;
/** @type {SameKeys<keyof MikroOrmOwnOptions, typeof OWN_KEYS.mikroOrm[number]>} */
const mikroOrm = true;

test('the own option keys of each adapter are those of its <Lib>OwnOptions (checked by typecheck)', () => {
    expect([pg, postgresJs, drizzle, knex, sequelize, mikroOrm]).toStrictEqual([true, true, true, true, true, true]);
    expect(OWN_KEYS).toStrictEqual({
        pg: ['notify', 'prepare'],
        postgresJs: ['notify'],
        drizzle: ['notify'],
        knex: ['prepare'],
        sequelize: ['prepare'],
        mikroOrm: ['prepare'],
    });
});
