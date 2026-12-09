import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { findAvoidedWords, GLOSSARY, parseGlossary } from './check_terms.js';

const glossary = `# Glossary

Intro.

| Term      | Meaning                                  | Not                       |
| --------- | ---------------------------------------- | ------------------------- |
| lane      | A named kind of job, \`a \\| b\`.          |                           |
| limit key | What a global limit counts by.           | rate key, concurrency key |

After the table.
`;

const rules = parseGlossary(glossary);

describe('parseGlossary', () => {
    test('each row: its term and the words of Not; an escaped pipe does not split a cell', () => {
        expect(rules).toStrictEqual([
            { term: 'lane', not: [] },
            { term: 'limit key', not: ['rate key', 'concurrency key'] },
        ]);
    });

    test('no table: an error', () => {
        expect(() => parseGlossary('# Glossary\n\nNo table.\n')).toThrow('no table');
    });

    test('docs/learn/glossary.md has terms, some with words of Not', () => {
        const terms = parseGlossary(readFileSync(GLOSSARY, 'utf8'));

        expect(terms.map(({ term }) => term)).toContain('limit key');
        expect(terms.find(({ term }) => term === 'limit key')?.not).toContain('rate key');
    });
});

describe('findAvoidedWords', () => {
    test('whole words, any case, plural, across a line break', () => {
        const text = 'Rate key one.\nTwo rate keys.\nA concurrency\nkey here.\nA separate key, no rate.\n';

        expect(findAvoidedWords(text, rules)).toStrictEqual([
            { line: 1, word: 'Rate key', term: 'limit key' },
            { line: 2, word: 'rate keys', term: 'limit key' },
            { line: 3, word: 'concurrency key', term: 'limit key' },
        ]);
    });

    test('part of a longer word or phrase: no match', () => {
        expect(findAvoidedWords('A rate limit key, a corporate keyboard, the rate keyed.\n', rules)).toStrictEqual([]);
    });

    test('code blocks, inline code and HTML comments do not count; lines stay right after them', () => {
        const text = [
            '```ts',
            '// the rate key',
            '```',
            'The `rate key` in code. <!-- a rate key -->',
            '~~~',
            'rate key',
            '~~~',
            'A rate key.',
        ].join('\n');

        expect(findAvoidedWords(text, rules)).toStrictEqual([{ line: 8, word: 'rate key', term: 'limit key' }]);
    });
});
