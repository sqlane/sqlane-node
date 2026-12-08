// The `ErrorOperation` union of the declarations is exactly the set of operations that src/ emits in `error` events:
// a new emit site, or a renamed one, fails here until the union (and docs/api.md › Events) has it.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';

const SRC = import.meta.dirname;

/** @returns {string} The text of every module of src/, but the tests. */
function sources() {
    return readdirSync(SRC, { recursive: true, encoding: 'utf8' })
        .filter(file => file.endsWith('.js') && !file.endsWith('.test.js'))
        .map(file => readFileSync(join(SRC, file), 'utf8'))
        .join('\n');
}

/**
 * The emit sites: the helpers that make an `error` event of their first argument (`reportError` of the runner, of the
 * sqlane and of the parts that get it; `warn` of the job runs; `every` of the maintenance), and the events built in
 * place.
 * @returns {string[]} The operations, sorted, once each.
 */
function emittedOperations() {
    const text = sources();
    const calls = [...text.matchAll(/\b(?:reportError|warn|every)\(\s*'([a-z_]+)'/gu)].map(match => match[1]);
    const events = [...text.matchAll(/\{\s*type: 'error',\s*operation: '([a-z_]+)'/gu)].map(match => match[1]);

    return [...new Set([...calls, ...events])].toSorted();
}

/** @returns {string[]} The members of `ErrorOperation` in types/types.d.ts, sorted. */
function declaredOperations() {
    const declarations = readFileSync(join(SRC, '../types/types.d.ts'), 'utf8');
    const union = /^export type ErrorOperation = ([^;]+);/mu.exec(declarations);

    expect(union).not.toBeNull();

    const members = /** @type {RegExpExecArray} */ (union)[1];

    return [...members.matchAll(/'([a-z_]+)'/gu)].map(match => match[1]).toSorted();
}

test('ErrorOperation has every operation that src/ emits, and only those', () => {
    expect(emittedOperations()).toHaveLength(28);
    expect(declaredOperations()).toStrictEqual(emittedOperations());
});
