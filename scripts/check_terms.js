// The docs use the words of the glossary (docs/learn/glossary.md): its table gives each term the words that the docs do
// not use for it, in the column "Not". This check rejects those words in the prose of README.md and docs/: code blocks
// and inline code do not count. Skipped: the glossary itself, and the upgrade guides (docs/migrations/), which name old
// words on purpose. A word matches whole, in any case, with an optional plural `s`, across a line break too.
// Usage: node scripts/check_terms.js
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export const GLOSSARY = 'docs/learn/glossary.md';

/** @typedef {{ term: string, not: string[] }} TermRule A term of the glossary, and the words that the docs avoid */

/**
 * @param {string} line A row of a Markdown table.
 * @returns {string[]} Its cells, trimmed; `\|` does not split.
 */
function cells(line) {
    return line.trim().replace(/^\|/u, '').replace(/\|$/u, '').split(/(?<!\\)\|/u).map(cell => cell.trim());
}

/**
 * @param {string} text The glossary: a table with the columns Term, Meaning and Not.
 * @returns {TermRule[]} Its rows; the words of Not are separated by commas.
 */
export function parseGlossary(text) {
    const lines = text.split('\n');
    const header = lines.findIndex(line => /^\|\s*Term\s*\|/u.test(line));

    if (header === -1) {
        throw new Error(`${GLOSSARY}: no table with the columns | Term | Meaning | Not |`);
    }

    const columns = cells(lines[header]);
    const termAt = columns.indexOf('Term');
    const notAt = columns.indexOf('Not');

    if (notAt === -1) {
        throw new Error(`${GLOSSARY}: the table has no column Not`);
    }

    /** @type {TermRule[]} */
    const rules = [];

    // The header, then the delimiter row, then the rows until the first line that is not a row
    for (const line of lines.slice(header + 2)) {
        if (!line.startsWith('|')) {
            break;
        }

        const row = cells(line);
        const not = (row[notAt] ?? '').split(',').map(word => word.trim()).filter(Boolean);

        rules.push({ term: row[termAt], not });
    }

    return rules;
}

/**
 * @param {string} match
 * @returns {string} Spaces in place of its characters, but its line breaks.
 */
function blank(match) {
    return match.replaceAll(/[^\n]/gu, ' ');
}

/**
 * @param {string} text Markdown.
 * @returns {string} The same text, with code blocks, inline code and HTML comments blanked: same length, same lines.
 */
function prose(text) {
    return text
        .replaceAll(/^ *(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ *\1[^\n]*$/gmu, blank)
        .replaceAll(/<!--[\s\S]*?-->/gu, blank)
        .replaceAll(/(`+)[^`][\s\S]*?\1/gu, blank);
}

/**
 * @param {string} word Words separated by spaces, such as `rate key`.
 * @returns {RegExp} The word whole, in any case, with an optional plural `s`; any white space between its parts.
 */
function wordPattern(word) {
    const parts = word.split(/\s+/u).map(part => part.replaceAll(/[$()*+.?[\\\]^{|}]/gu, String.raw`\$&`));

    return new RegExp(String.raw`\b${parts.join(String.raw`\s+`)}s?\b`, 'giu');
}

/**
 * @param {string} text Markdown.
 * @param {TermRule[]} rules
 * @returns {{ line: number, word: string, term: string }[]} Each avoided word in the prose, with its 1-based line.
 */
export function findAvoidedWords(text, rules) {
    const source = prose(text);
    const found = [];

    for (const { term, not } of rules) {
        for (const word of not) {
            for (const match of source.matchAll(wordPattern(word))) {
                const line = source.slice(0, match.index).split('\n').length;

                found.push({ line, word: match[0].replaceAll(/\s+/gu, ' '), term });
            }
        }
    }

    return found.toSorted((a, b) => a.line - b.line);
}

/**
 * @returns {string[]} README.md and the Markdown of docs/ that git tracks or would add, without the skipped files.
 */
function checkedFiles() {
    const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'README.md', 'docs/'], {
        encoding: 'utf8',
    });

    return [...new Set(files.split('\n'))].filter(file => file.endsWith('.md') && file !== GLOSSARY
        && !file.startsWith('docs/migrations/') && !file.includes('node_modules/'));
}

if (process.argv[1] === import.meta.filename) {
    const rules = parseGlossary(readFileSync(GLOSSARY, 'utf8'));
    let count = 0;

    for (const file of checkedFiles()) {
        for (const { line, word, term } of findAvoidedWords(readFileSync(file, 'utf8'), rules)) {
            process.stderr.write(`${file}:${line}: "${word}": say "${term}" (${GLOSSARY})\n`);
            count++;
        }
    }

    process.exitCode = count ? 1 : 0;
}
