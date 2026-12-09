// The diagnostic queries of docs/guides/troubleshooting.md, on each database: every ```sql block of the page runs, as
// it is written, on the databases of its hint (`<!-- sql: postgres, mysql -->`, the line before the block), in a
// read-only transaction, on migrated tables with jobs in them. A change of the schema that breaks a query fails here.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, inject, test } from 'vitest';
import { createSqlane, defineLane } from '../../src/index.js';
import { createTestAdapter } from './helpers/test_adapter.js';
import { connectTestDatabase } from '../support/test_database.js';

const PAGE = new URL('../../docs/guides/troubleshooting.md', import.meta.url);
/** The table prefix of the queries, as the page writes them */
const PAGE_PREFIX = 'sqlane_';
const FAMILIES = ['postgres', 'mysql'];

/** @type {Record<'mysql' | 'postgres', { lock: string, unlock: string }>} The migration lock, held by the test */
const LOCK_SQL = {
    mysql: { lock: 'SELECT GET_LOCK(?, 0)', unlock: 'SELECT RELEASE_LOCK(?)' },
    postgres: { lock: 'SELECT pg_advisory_lock(hashtext($1))', unlock: 'SELECT pg_advisory_unlock(hashtext($1))' },
};

/**
 * @typedef {object} SqlBlock
 * @property {number} line The line of the opening fence, from 1.
 * @property {string[]} families The databases of its hint: `postgres`, `mysql` (MySQL and MariaDB).
 * @property {string} sql
 */

/**
 * The SQL code blocks of a Markdown text. Each needs a hint on the last non-empty line before its fence.
 * @param {string} markdown
 * @returns {SqlBlock[]}
 */
function sqlBlocks(markdown) {
    const lines = markdown.split('\n');
    /** @type {SqlBlock[]} */
    const blocks = [];

    for (let index = 0; index < lines.length; index++) {
        if (lines[index].trim() !== '```sql') {
            continue;
        }

        let before = index - 1;

        while (before >= 0 && lines[before].trim() === '') {
            before--;
        }

        const hint = /^<!-- sql: ([a-z, ]+) -->$/u.exec(lines[before]?.trim() ?? '');

        if (!hint) {
            throw new Error(`${PAGE.pathname}:${index + 1}: a sql block without <!-- sql: postgres, mysql --> before it`);
        }

        const families = hint[1].split(',').map(family => family.trim());

        for (const family of families) {
            if (!FAMILIES.includes(family)) {
                throw new Error(`${PAGE.pathname}:${index + 1}: unknown database "${family}" in the hint`);
            }
        }

        const end = lines.indexOf('```', index + 1);

        blocks.push({ line: index + 1, families, sql: lines.slice(index + 1, end).join('\n') });
        index = end;
    }

    return blocks;
}

const blocks = sqlBlocks(readFileSync(PAGE, 'utf8'));
/** The SQL of the tests on this database: MariaDB runs that of MySQL */
const familyHere = inject('databaseDialect') === 'postgres' ? 'postgres' : 'mysql';
const blocksHere = blocks.filter(({ families }) => families.includes(familyHere));

/** @type {import('../support/test_database.js').TestDatabaseConnection} */
let database;
/** @type {import('./helpers/test_adapter.js').TestAdapter} */
let testAdapter;
/** @type {import('../../src/types.js').Sqlane<any>} */
let sqlane;
const dueLane = defineLane({ name: 'troubleshooting_due' });
const pausedLane = defineLane({ name: 'troubleshooting_paused' });

beforeAll(async () => {
    database = await connectTestDatabase();
    testAdapter = createTestAdapter();
    sqlane = createSqlane({ adapter: testAdapter.adapter, tablePrefix: database.tablePrefix });
    await sqlane.schema.migrate();
    await sqlane.enqueue({ connection: testAdapter.pool, lane: dueLane, payload: {} });
    await sqlane.lanes.pauseGlobally({ connection: testAdapter.pool, lane: pausedLane });
});

afterAll(async () => {
    await sqlane?.close();
    await testAdapter?.close();
    await database?.close();
});

/**
 * Runs a query of the page on the tables of the test, in a read-only transaction that it rolls back.
 * @param {string} sql
 * @returns {Promise<Record<string, unknown>[]>}
 */
async function runReadOnly(sql) {
    await database.query('START TRANSACTION READ ONLY');

    try {
        return await database.query(sql.replaceAll(PAGE_PREFIX, database.tablePrefix));
    } finally {
        await database.query('ROLLBACK');
    }
}

/**
 * @param {string} text
 * @returns {SqlBlock[]} The blocks of this database whose SQL has the text.
 */
function blocksWith(text) {
    return blocksHere.filter(({ sql }) => sql.includes(text));
}

test('the page has queries for each database', () => {
    for (const family of FAMILIES) {
        expect(blocks.filter(({ families }) => families.includes(family)).length).toBeGreaterThan(0);
    }
});

describe.each(blocksHere.map(block => [block.line, block]))('the query at line %i', (_line, block) => {
    test('runs read-only on this database', async () => {
        await expect(runReadOnly(block.sql)).resolves.toBeInstanceOf(Array);
    });
});

test('the due jobs of each lane list the lane of a due job', async () => {
    const [block] = blocksWith('AS due');
    const rows = await runReadOnly(block.sql);

    expect(rows.map(row => ({ lane: row.lane, due: Number(row.due) }))).toContainEqual({ lane: dueLane.name, due: 1 });
});

test('the paused lanes list a globally paused lane', async () => {
    const [block] = blocksWith('paused_lanes');
    const rows = await runReadOnly(block.sql);

    expect(rows.map(row => row.lane)).toStrictEqual([pausedLane.name]);
});

test('the holder of the migration lock is found while a session holds it', async () => {
    const [block] = [...blocksWith('IS_USED_LOCK'), ...blocksWith('advisory')];
    const lockName = `${database.tablePrefix}migrations`;

    await database.query(LOCK_SQL[database.family].lock, [lockName]);

    try {
        expect((await runReadOnly(block.sql)).length).toBeGreaterThan(0);
    } finally {
        await database.query(LOCK_SQL[database.family].unlock, [lockName]);
    }
});
