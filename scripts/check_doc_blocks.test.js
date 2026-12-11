import { describe, expect, test } from 'vitest';
import {
    fileNameOf,
    mapErrors,
    moduleFile,
    pageFolder,
    parseBlocks,
    realTypeOf,
    regionOf,
    showsThisMajor,
    signatureFile,
    wideLines,
} from './check_doc_blocks.js';

describe('parseBlocks', () => {
    test('each fence: its language, title, code, indentation and the hints right before it', () => {
        const markdown = [
            '# Page',
            '',
            '<!-- check: signature -->',
            '```ts',
            'defineLane(options: LaneOptions): LaneDefinition',
            '```',
            '',
            '<!-- embed: examples/hello_world.ts#hero -->',
            '',
            '```ts [jobs.ts]',
            'export const a = 1;',
            '```',
            '',
            '- A list item:',
            '',
            '    ```sh',
            '    pnpm add @sqlane/core',
            '    ```',
        ].join('\n');

        expect(parseBlocks(markdown)).toStrictEqual([
            {
                line: 5,
                lang: 'ts',
                title: undefined,
                code: ['defineLane(options: LaneOptions): LaneDefinition'],
                indent: '',
                check: 'signature',
                embed: undefined,
            },
            {
                line: 11,
                lang: 'ts',
                title: 'jobs.ts',
                code: ['export const a = 1;'],
                indent: '',
                check: undefined,
                embed: 'examples/hello_world.ts#hero',
            },
            {
                line: 17,
                lang: 'sh',
                title: undefined,
                code: ['pnpm add @sqlane/core'],
                indent: '    ',
                check: undefined,
                embed: undefined,
            },
        ]);
    });

    test('a hint before text, or two blank lines before the fence, is not the block\'s', () => {
        const markdown = ['<!-- check: skip (old) -->', 'Text.', '```ts', 'a;', '```', '', '<!-- check: signature -->',
            '', '', '```ts', 'b;', '```'].join('\n');

        expect(parseBlocks(markdown).map(block => block.check)).toStrictEqual([undefined, undefined]);
    });

    test('a longer fence holds a shorter one', () => {
        const markdown = ['````md', '```ts', 'a;', '```', '````'].join('\n');

        expect(parseBlocks(markdown)).toHaveLength(1);
        expect(parseBlocks(markdown)[0].code).toStrictEqual(['```ts', 'a;', '```']);
    });
});

/**
 * @param {string[]} code
 * @param {string} [indent]
 * @returns {import('./check_doc_blocks.js').Block} A block at line 10.
 */
const block = (code, indent = '') => ({ line: 10, lang: 'ts', title: undefined, code, indent, check: undefined,
    embed: undefined });

describe('wideLines', () => {
    test('a line over 100 columns, with the indentation of the fence; code points, not UTF-16 units', () => {
        expect(wideLines([block(['a '.repeat(50), `${'a '.repeat(50)}b`, '😀 '.repeat(33)])])).toStrictEqual([
            { line: 11, message: '101 columns, over 100: wrap the line' },
        ]);
        expect(wideLines([block(['a '.repeat(49), 'a '.repeat(48)], '    ')])).toStrictEqual([
            { line: 10, message: '102 columns, over 100: wrap the line' },
        ]);
    });

    test('a line of one word, such as a URL, has no place to wrap', () => {
        expect(wideLines([block([`https://example.com/${'a'.repeat(100)}`])])).toStrictEqual([]);
    });
});

describe('regionOf', () => {
    const source = [
        '// The file',
        '// #region readme',
        'const a = 1;',
        '// #region hero',
        'if (a) {',
        '    run();',
        '}',
        '// #endregion',
        'start();',
        '// #endregion',
        '',
    ].join('\n');

    test('the lines of a region, without the markers of the regions inside it', () => {
        expect(regionOf(source, 'readme')).toStrictEqual(['const a = 1;', 'if (a) {', '    run();', '}', 'start();']);
    });

    test('a nested region', () => {
        expect(regionOf(source, 'hero')).toStrictEqual(['if (a) {', '    run();', '}']);
    });

    test('no region: the whole file, without the markers', () => {
        expect(regionOf(source, undefined))
            .toStrictEqual(['// The file', 'const a = 1;', 'if (a) {', '    run();', '}', 'start();']);
    });

    test('an indented region loses its common indentation', () => {
        expect(regionOf('function f() {\n    // #region body\n    a();\n        b();\n    // #endregion\n}\n', 'body'))
            .toStrictEqual(['a();', '    b();']);
    });

    test('an unknown region: an error', () => {
        expect(() => regionOf(source, 'missing')).toThrow('no region "missing"');
    });
});

describe('realTypeOf', () => {
    const exports = new Map([['defineLane', '@sqlane/core'], ['pgAdapter', '@sqlane/core/adapter-pg']]);

    test('an export, of its module', () => {
        expect(realTypeOf('defineLane', exports)).toBe('typeof import("@sqlane/core").defineLane');
        expect(realTypeOf('pgAdapter', exports)).toBe('typeof import("@sqlane/core/adapter-pg").pgAdapter');
    });

    test('a member of an instance, a runner, a mount or the handler context', () => {
        expect(realTypeOf('sqlane.jobs.get', exports)).toBe('import(\'@sqlane/core\').Sqlane<C>["jobs"]["get"]');
        expect(realTypeOf('runner.mount', exports)).toBe('import(\'@sqlane/core\').Runner["mount"]');
        expect(realTypeOf('setProgress', exports)).toBe('import(\'@sqlane/core\').HandlerContext<any, R>["setProgress"]');
    });

    test('an unknown name: none', () => {
        expect(realTypeOf('defineJob', exports)).toBeUndefined();
        expect(realTypeOf('sqlane', exports)).toBeUndefined();
    });
});

describe('signatureFile', () => {
    const exports = new Map([['defineLane', '@sqlane/core']]);
    const types = new Set(['LaneOptions', 'Hint']);

    test('a function: a declaration, then a check that it and the real one are mutually assignable', () => {
        const { lines, origins, problems } = signatureFile(
            ['defineLane<P>(', '    options: LaneOptions<P>,', '): LaneDefinition<P>'],
            exports,
            types,
        );

        expect(problems).toStrictEqual([]);
        expect(lines.slice(1, 4)).toStrictEqual([
            'declare function __doc0<P>(',
            '    options: LaneOptions<P>,',
            '): LaneDefinition<P>;',
        ]);
        expect(lines[4]).toContain('__As<typeof import("@sqlane/core").defineLane, typeof __doc0>');
        expect(origins.slice(1, 5)).toStrictEqual([0, 1, 2, 0]);
    });

    test('several lines of one name: its overloads, checked once', () => {
        const { lines } = signatureFile(['defineLane(a: string): void', 'defineLane(a: number): void'], exports, types);

        expect(lines.filter(line => line.startsWith('declare function __doc0'))).toHaveLength(2);
        expect(lines.filter(line => line.includes('typeof __doc0>'))).toHaveLength(1);
    });

    test('a type of the package, with its type parameters', () => {
        const { lines, problems } = signatureFile(['type LaneOptions<P = any> = { name: string };'], exports, types);

        expect(problems).toStrictEqual([]);
        expect(lines[1]).toBe('type __Doc0<P = any> = { name: string };');
        expect(lines[2]).toContain('function __Doc0Check<P = any>()');
        expect(lines[2]).toContain('import(\'@sqlane/core\').LaneOptions<P>');
    });

    test('`import type` lines may come first', () => {
        const { problems } = signatureFile(
            ['import type {', '    Pool,', '} from \'pg\';', '', 'defineLane(pool: Pool): void'],
            exports,
            types,
        );

        expect(problems).toStrictEqual([]);
    });

    test('problems: code before the first declaration, an unknown name, a field without its type', () => {
        expect(signatureFile(['const a = 1;', 'defineLane(): void'], exports, types).problems[0].message)
            .toContain('starts with a declaration');
        expect(signatureFile(['defineJob(): void'], exports, types).problems[0].message)
            .toContain('defineJob: no export of @sqlane/core');
        expect(signatureFile(['type Unknown = {};'], exports, types).problems[0].message)
            .toContain('exports no type of that name');
        expect(signatureFile(['onEvent?: () => void'], exports, types).problems[0].message)
            .toContain('check: fields of <Type>');
    });

    test('fields of a type: picked from the real one', () => {
        const { lines, problems } = signatureFile(['adapter: Adapter<C>', 'onEvent?: () => void'], exports, types,
            'SqlaneOptions<C>');

        expect(problems).toStrictEqual([]);
        expect(lines[1]).toBe('type __Fields = { adapter: Adapter<C>');
        expect(lines.at(-2)).toContain('Pick<import(\'@sqlane/core\').SqlaneOptions<C>, "adapter" | "onEvent">');
    });
});

test('moduleFile: a block without import or export becomes a module', () => {
    expect(moduleFile(['const a = 1;']).lines).toStrictEqual(['const a = 1;', 'export {};']);
    expect(moduleFile(['import { a } from \'./a.js\';']).lines).toStrictEqual(['import { a } from \'./a.js\';']);
    expect(moduleFile(['await import(\'./a.js\');']).lines).toStrictEqual(['await import(\'./a.js\');', 'export {};']);
});

test('pageFolder: the folder of the blocks of a page', () => {
    expect(pageFolder('README.md')).toBe('readme');
    expect(pageFolder('docs/learn/schedules.md')).toBe('learn/schedules');
});

test('showsThisMajor: the upgrade guides to older majors are not type-checked', () => {
    expect(showsThisMajor('docs/api.md', 12)).toBe(true);
    expect(showsThisMajor('docs/migrations/12.md', 12)).toBe(true);
    expect(showsThisMajor('docs/migrations/11.md', 12)).toBe(false);
});

test('fileNameOf: the title, or a first line that names the file', () => {
    expect(fileNameOf(['const a = 1;'], 'jobs.ts')).toBe('jobs.ts');
    expect(fileNameOf(['// alerts.ts', 'const a = 1;'], undefined)).toBe('alerts.ts');
    expect(fileNameOf(['// Alerts of the app', 'const a = 1;'], undefined)).toBeUndefined();
});

test('mapErrors: each error at its Markdown line, with the lines that go on; an error of no file as it is', () => {
    const output = [
        'node_modules/.cache/x/api/L10.ts(3,5): error TS2322: Type \'string\' is not assignable to type \'number\'.',
        '  The expected type comes from here.',
        'elsewhere.ts(1,1): error TS1005: \';\' expected.',
        'error TS5083: Cannot read file \'tsconfig.json\'.',
    ].join('\n');
    const located = mapErrors(output, (path, line) => [{ file: 'docs/api.md', line: line + 9 }]
        .find(() => path.endsWith('L10.ts')));

    expect(located).toStrictEqual([
        'docs/api.md:12: error TS2322: Type \'string\' is not assignable to type \'number\'.\n'
        + '  The expected type comes from here.',
        'elsewhere.ts(1,1): error TS1005: \';\' expected.',
        'error TS5083: Cannot read file \'tsconfig.json\'.',
    ]);
});
