// The description of a page (config.js, transformPageData): its first paragraph, read from the Markdown

/** The longest description of a page: what a search result shows */
export const DESCRIPTION_LENGTH = 160;

/**
 * @param {string} markdown A page.
 * @returns {string | undefined} The text of its first paragraph, as the description of the page: its first sentences,
 * up to DESCRIPTION_LENGTH characters. Straight double quotes become typographic ones: VitePress writes the
 * description into `<meta name="description" content="…">` as is, where a `"` would end the attribute. `&quot;` would
 * not do: og:description escapes it again.
 */
export function describePage(markdown) {
    const paragraph = markdown
        .split(/\n\s*\n/u)
        .map(block => block.trim())
        .find(block => block && !/^(?:#|<|```|\||>|[-*+] |\d+\. |!\[)/u.test(block));

    if (!paragraph) {
        return undefined;
    }

    const sentences = paragraph
        .replaceAll(/\[([^\]]*)\]\([^)]*\)/gu, '$1')
        .replaceAll(/[`*]/gu, '')
        .replaceAll(/"([^"]*)"/gu, '“$1”')
        .replaceAll('"', '”')
        .replaceAll(/\s+/gu, ' ')
        .split(/(?<=[.!?]) /u);
    let description = sentences[0];

    for (const sentence of sentences.slice(1)) {
        if (`${description} ${sentence}`.length > DESCRIPTION_LENGTH) {
            break;
        }

        description += ` ${sentence}`;
    }

    return description.length > DESCRIPTION_LENGTH
        ? `${description.slice(0, DESCRIPTION_LENGTH - 1).replace(/\s+\S*$/u, '')}…`
        : description;
}
