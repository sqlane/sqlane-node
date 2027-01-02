import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { TEST_DATABASES } from '../test/support/databases.js';

test('CI runs all integration tests of each database', () => {
    const workflow = readFileSync(new URL('../.github/workflows/tests.yml', import.meta.url), 'utf8');
    /** @type {Record<string, string[]>} */
    const shards = {};

    for (const [, database, shard] of workflow.matchAll(/\{ database: (\S+), shard: (\S+) \}/g)) {
        (shards[database] ??= []).push(shard);
    }

    expect(Object.keys(shards).toSorted()).toStrictEqual(TEST_DATABASES.map(({ name }) => name).toSorted());

    for (const list of Object.values(shards)) {
        expect(list).toStrictEqual(list.map((_, i) => `${i + 1}/${list.length}`));
    }
});
