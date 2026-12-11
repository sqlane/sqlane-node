import { expect, test } from 'vitest';
import { headingNames, missingExports } from './check_api_exports.js';

test('the names of the headings: their code spans, not those of the text or of code blocks', () => {
    const markdown = [
        '# API reference',
        '',
        '### `sqlane.jobs.retry`, `rerun`, `cancel` and `remove`',
        '',
        'Text that names `defineLane`.',
        '',
        '```md',
        '### `inFence`',
        '```',
        '',
        '#### `setProgress`',
    ].join('\n');

    expect([...headingNames(markdown)]).toStrictEqual(['sqlane.jobs.retry', 'rerun', 'cancel', 'remove', 'setProgress']);
});

test('an export without a heading of its name', () => {
    const exportsBySubpath = { '@sqlane/core': ['defineLane', 'createSqlane'], '@sqlane/core/adapter-pg': ['pgAdapter'] };

    expect(missingExports(exportsBySubpath, new Set(['defineLane']))).toStrictEqual([
        'docs/api.md: no heading for `createSqlane`, a runtime export of @sqlane/core: add one, such as ### `createSqlane`',
        'docs/api.md: no heading for `pgAdapter`, a runtime export of @sqlane/core/adapter-pg: add one, such as ### '
        + '`pgAdapter`',
    ]);
});
