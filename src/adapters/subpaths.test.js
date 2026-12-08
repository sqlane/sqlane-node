import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import * as drizzle from '@sqlane/core/adapter-drizzle';
import * as knex from '@sqlane/core/adapter-knex';
import * as kysely from '@sqlane/core/adapter-kysely';
import * as mikroOrm from '@sqlane/core/adapter-mikro-orm';
import * as mysql2 from '@sqlane/core/adapter-mysql2';
import * as pg from '@sqlane/core/adapter-pg';
import * as postgresJs from '@sqlane/core/adapter-postgres-js';
import * as prisma from '@sqlane/core/adapter-prisma';
import * as sequelize from '@sqlane/core/adapter-sequelize';
import * as typeorm from '@sqlane/core/adapter-typeorm';

const ROOT = join(import.meta.dirname, '../..');
/** @type {{ exports: Record<string, { types: string, default: string }> }} */
const PACKAGE = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

/**
 * Each subpath, its module, and the names of its declarations: the factory, its options, its connection type, and the
 * input types of its signature (decision 2.8). The internals of the adapters (`knexDriverOf`, `ToExecutor`, the
 * `Executor` of knex and Kysely, the TypeORM helpers) are not among them.
 * @type {[string, Record<string, unknown>, string[]][]}
 */
const SUBPATHS = [
    ['./adapter-mysql2', mysql2, ['Mysql2AdapterOptions', 'Mysql2Connection', 'mysql2Adapter']],
    ['./adapter-pg', pg, ['PgAdapterOptions', 'PgConnection', 'pgAdapter']],
    ['./adapter-postgres-js', postgresJs,
        ['PostgresJsAdapterOptions', 'PostgresJsConnection', 'PostgresJsSql', 'postgresJsAdapter']],
    ['./adapter-knex', knex, ['Knex', 'KnexAdapterOptions', 'KnexConnection', 'KnexTransaction', 'knexAdapter']],
    ['./adapter-kysely', kysely,
        ['Kysely', 'KyselyAdapterOptions', 'KyselyConnection', 'KyselyTransaction', 'kyselyAdapter']],
    ['./adapter-drizzle', drizzle, ['DrizzleAdapterOptions', 'DrizzleConnection', 'DrizzleDatabase', 'drizzleAdapter']],
    ['./adapter-prisma', prisma, ['PrismaAdapterOptions', 'PrismaClientLike', 'PrismaConnection', 'prismaAdapter']],
    ['./adapter-sequelize', sequelize, ['SequelizeAdapterOptions', 'SequelizeConnection', 'SequelizeLike',
        'SequelizeTransactionLike', 'sequelizeAdapter']],
    ['./adapter-typeorm', typeorm, ['TypeOrmAdapterOptions', 'TypeOrmConnection', 'typeOrmAdapter']],
    ['./adapter-mikro-orm', mikroOrm,
        ['EntityManagerLike', 'MikroOrmAdapterOptions', 'MikroOrmConnection', 'mikroOrmAdapter']],
];

/**
 * @param {string} subpath
 * @returns {string[]} The names that the declarations of the subpath export, sorted.
 */
function declaredNames(subpath) {
    const text = readFileSync(join(ROOT, PACKAGE.exports[subpath].types), 'utf8');

    expect(text).not.toMatch(/^export (?:\*|\{)/mu);

    return [...text.matchAll(/^export (?:declare )?(?:type|function|const|class|interface) ([\w$]+)/gmu)]
        .map(match => match[1]).toSorted();
}

test('each adapter subpath is in the exports of package.json, and only these', () => {
    expect(Object.keys(PACKAGE.exports).filter(key => key !== '.').toSorted())
        .toStrictEqual(SUBPATHS.map(([subpath]) => subpath).toSorted());
});

test.each(SUBPATHS)('%s exports only its factory at runtime', (...[, module, names]) => {
    const factories = names.filter(name => /^[a-z]/u.test(name));

    expect(Object.keys(module)).toStrictEqual(factories);
    expect(module[factories[0]]).toStrictEqual(expect.any(Function));
});

test.each(SUBPATHS)('%s declares exactly its factory, options and connection types', (...[subpath, , names]) => {
    expect(declaredNames(subpath)).toStrictEqual(names.toSorted());
});

test('knexDriverOf is not exported by the knex subpath', () => {
    expect(knex).not.toHaveProperty('knexDriverOf');
    expect(declaredNames('./adapter-knex')).not.toContain('knexDriverOf');
});

/**
 * The adapters with options of their own: the subpath, the internal type of these options, and the default that the doc
 * of each one names. The declarations carry these docs (an editor's hover).
 * @type {[string, string, Record<string, string>][]}
 */
const OWN_OPTIONS = [
    ['./adapter-pg', 'PgOwnOptions', { notify: 'Default: false.', prepare: 'Default: true.' }],
    ['./adapter-postgres-js', 'PostgresJsOwnOptions', { notify: 'Default: false.' }],
    ['./adapter-drizzle', 'DrizzleOwnOptions', { notify: 'Default: false.' }],
    ['./adapter-knex', 'KnexOwnOptions', { prepare: 'Default: false.' }],
    ['./adapter-sequelize', 'SequelizeOwnOptions', { prepare: 'Default: false.' }],
    ['./adapter-mikro-orm', 'MikroOrmOwnOptions', { prepare: 'Default: false.' }],
];

test.each(OWN_OPTIONS)('%s: the declarations document each option of %s', (subpath, typeName, defaults) => {
    const declarations = readFileSync(join(ROOT, PACKAGE.exports[subpath].types), 'utf8');
    const internal = readFileSync(join(ROOT, 'types/adapters/adapter_types.d.ts'), 'utf8');
    const [, body] = /** @type {RegExpExecArray} */ (
        new RegExp(`^export type ${typeName} = \\{\\n(.*?)^\\};`, 'msu').exec(internal)
    );
    const docs = Object.fromEntries([...body.matchAll(/\/\*\*(.*?)\*\/\s*(\w+)\?: boolean;/gsu)]
        .map(([, doc, name]) => [name, doc.replaceAll(/\s*\*\s*/gu, ' ').trim()]));

    expect(declarations).toMatch(new RegExp(`^export type \\w+AdapterOptions = .* & ${typeName};$`, 'mu'));
    expect(Object.keys(docs).toSorted()).toStrictEqual(Object.keys(defaults).toSorted());

    for (const [name, text] of Object.entries(defaults)) {
        expect(docs[name]).toContain(text);
    }
});
