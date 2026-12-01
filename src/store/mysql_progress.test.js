import { expect, test } from 'vitest';
import { progressChunksOf } from './mysql_progress.js';

/**
 * @param {string} id
 * @param {number} bytes
 * @returns {import('./store.js').ProgressItem}
 */
const item = (id, bytes) => ({ id, lockToken: 't', valueJson: 'x'.repeat(bytes) });

test('chunks of at most 500 runs', () => {
    const items = Array.from({ length: 1001 }, (_, at) => item(String(at), 1));

    expect(progressChunksOf(items).map(chunk => chunk.length)).toStrictEqual([500, 500, 1]);
});

test('chunks of at most 4 MiB of values; a larger value goes alone', () => {
    const mib = 1024 * 1024;
    const chunks = progressChunksOf([item('a', 3 * mib), item('b', 3 * mib), item('c', 1), item('d', 5 * mib)]);

    expect(chunks.map(chunk => chunk.map(({ id }) => id))).toStrictEqual([['a'], ['b', 'c'], ['d']]);
});

test('no run: no chunk', () => {
    expect(progressChunksOf([])).toStrictEqual([]);
});
