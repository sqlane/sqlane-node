import { expect, test } from 'vitest';
import { DESCRIPTION_LENGTH, describePage } from './describe_page.js';

test('the first paragraph, without its headings, links and code marks', () => {
    const markdown = '# Title\n\n> A note.\n\nThe [queue](api.md#queue) runs `jobs`.\n\nMore.';

    expect(describePage(markdown)).toBe('The queue runs jobs.');
});

test('straight double quotes become typographic, so that they do not end the attribute of the meta tag', () => {
    expect(describePage('sqlane 9.0 renames the "job name" to the lane: a 6" pipe.')).toBe(
        'sqlane 9.0 renames the “job name” to the lane: a 6” pipe.',
    );
});

test('whole sentences up to the length; a first sentence that is too long is cut at a word', () => {
    const sentence = `${'word '.repeat(10).trim()}.`;

    expect(describePage(`${sentence} ${sentence} ${sentence} ${sentence}`)).toBe(`${sentence} ${sentence} ${sentence}`);

    const long = describePage(`${'word '.repeat(50).trim()}.`);

    expect(long).toMatch(/^word( word)*…$/u);
    expect(long?.length).toBeLessThanOrEqual(DESCRIPTION_LENGTH);
});

test('a page without a paragraph has no description', () => {
    expect(describePage('# Title\n\n- a list\n\n| a | table |')).toBeUndefined();
});
