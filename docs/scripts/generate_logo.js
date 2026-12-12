// The logo of the README and the website, from a font: the wordmark `sqlane` (`sq` in the text colour, `lane` in the
// brand colour) as outlines, in light and dark, and the favicon (the `s` on the brand colour). Outlines need no font
// on the reader's machine. Run: pnpm docs:logo <font file>
//
// The font: Monaspace Xenon Medium (https://github.com/githubnext/monaspace, SIL Open Font License), such as
// MonaspaceXenon-Medium.otf, or its Nerd Font build MonaspiceXeNerdFontMono-Medium.otf: the same letters.
// Writes docs/public/logo_light.svg, logo_dark.svg, favicon.svg, and when ImageMagick is installed,
// apple_touch_icon.png, favicon.ico (16, 32 and 48 px, for browsers that ask for /favicon.ico) and og.png (the picture
// of a link preview).
// The colours are the site's (docs/.vitepress/theme/custom.css).
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
// oxlint-disable-next-line import/default -- a CommonJS package: Node gives its exports as the default only
import opentype from 'opentype.js';

const PUBLIC = join(import.meta.dirname, '../public');
const SIZE = 64;
/** Room around the letters, in the units of SIZE */
const PAD = 4;
const BRAND = '#405e7f';
const THEMES = {
    light: { text: '#1f2328', brand: BRAND },
    dark: { text: '#f0f6fc', brand: '#8c9eb2' },
};
/** The favicon: a square of FAVICON units, with rounded corners, and the `s` FAVICON_LETTER units high */
const FAVICON = 64;
const FAVICON_LETTER = 42;
/** No kerning or substitutions: a monospaced wordmark, and opentype.js lacks some of Monaspace's lookups */
const PLAIN = { kerning: false, features: [] };

/**
 * @param {number} value
 * @returns {string} The value with at most 2 decimals, for the attributes of the SVG.
 */
function round(value) {
    return String(Math.round(value * 100) / 100);
}

/**
 * @param {import('opentype.js').Font} font
 * @returns {Record<keyof typeof THEMES, string>} The SVG of the wordmark in each theme.
 */
function wordmarks(font) {
    const sq = font.getPath('sq', 0, 0, SIZE, PLAIN);
    const lane = font.getPath('lane', font.getAdvanceWidth('sq', SIZE, PLAIN), 0, SIZE, PLAIN);
    const [a, b] = [sq.getBoundingBox(), lane.getBoundingBox()];
    const x = Math.min(a.x1, b.x1) - PAD;
    const y = Math.min(a.y1, b.y1) - PAD;
    const w = Math.max(a.x2, b.x2) + PAD - x;
    const h = Math.max(a.y2, b.y2) + PAD - y;
    const svg = (/** @type {{ text: string, brand: string }} */ colors) =>
        `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.ceil(w)}" height="${Math.ceil(h)}" `
        + `viewBox="${round(x)} ${round(y)} ${round(w)} ${round(h)}" role="img" aria-label="sqlane">\n`
        + '<title>sqlane</title>\n'
        + `<path fill="${colors.text}" d="${sq.toPathData(2)}"/>\n`
        + `<path fill="${colors.brand}" d="${lane.toPathData(2)}"/>\n`
        + '</svg>\n';

    return { light: svg(THEMES.light), dark: svg(THEMES.dark) };
}

/**
 * @param {import('opentype.js').Font} font
 * @returns {string} The SVG of the favicon: the `s`, centred.
 */
function favicon(font) {
    const s = font.getPath('s', 0, 0, SIZE, PLAIN);
    const box = s.getBoundingBox();
    const scale = FAVICON_LETTER / (box.y2 - box.y1);
    const centre = FAVICON / 2;
    const transform = `translate(${centre} ${centre}) scale(${round(scale)}) `
        + `translate(${round(-(box.x1 + box.x2) / 2)} ${round(-(box.y1 + box.y2) / 2)})`;

    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" role="img" aria-label="sqlane">\n'
        + `<rect width="${FAVICON}" height="${FAVICON}" rx="14" fill="${BRAND}"/>\n`
        + `<path fill="#ffffff" transform="${transform}" d="${s.toPathData(2)}"/>\n`
        + '</svg>\n';
}

/**
 * The PNG icon of iOS's home screen, 180 px: ImageMagick renders the favicon, when it is installed.
 * @returns {boolean} Whether it was written.
 */
function appleTouchIcon() {
    try {
        execFileSync('magick', [
            '-background', 'none', '-density', '384', join(PUBLIC, 'favicon.svg'),
            '-resize', '180x180', '-strip', '-define', 'png:compression-level=9', '-colors', '64',
            join(PUBLIC, 'apple_touch_icon.png'),
        ]);

        return true;
    } catch {
        return false;
    }
}

/**
 * The ICO favicon, 16, 32 and 48 px: ImageMagick renders the favicon, when it is installed. Browsers ask for
 * /favicon.ico whatever the page links, and older ones, such as older Safari, show no SVG favicon.
 * scripts/build_site.js also copies it to the root of the site.
 * @returns {boolean} Whether it was written.
 */
function faviconIco() {
    try {
        execFileSync('magick', [
            '-background', 'none', '-density', '384', join(PUBLIC, 'favicon.svg'),
            '-define', 'icon:auto-resize=48,32,16', join(PUBLIC, 'favicon.ico'),
        ]);

        return true;
    } catch {
        return false;
    }
}

/** The picture of a link preview (og:image, docs/.vitepress/config.js): its size, and its lines of text */
const OG = { width: 1200, height: 630 };
const OG_LINES = [
    { text: 'Background jobs that commit with your data', size: 38, y: 420, colour: THEMES.light.text },
    { text: 'A job queue for Node.js in PostgreSQL, MySQL or MariaDB', size: 26, y: 478, colour: '#59636e' },
];

/**
 * @param {import('opentype.js').Font} font
 * @returns {string} The SVG of the link preview: the wordmark over the tagline, centred, in outlines.
 */
function ogSvg(font) {
    const size = 168;
    const sq = font.getPath('sq', 0, 0, size, PLAIN);
    const laneX = font.getAdvanceWidth('sq', size, PLAIN);
    const markWidth = laneX + font.getAdvanceWidth('lane', size, PLAIN);
    const markX = (OG.width - markWidth) / 2;
    const mark = `translate(${round(markX)} 300)`;
    const lane = font.getPath('lane', laneX, 0, size, PLAIN);
    const lines = OG_LINES.map(({ text, size: lineSize, y, colour }) => {
        const x = (OG.width - font.getAdvanceWidth(text, lineSize, PLAIN)) / 2;

        return `<path fill="${colour}" d="${font.getPath(text, x, y, lineSize, PLAIN).toPathData(2)}"/>`;
    });

    return `<svg xmlns="http://www.w3.org/2000/svg" width="${OG.width}" height="${OG.height}" `
        + `viewBox="0 0 ${OG.width} ${OG.height}">\n`
        + `<rect width="${OG.width}" height="${OG.height}" fill="#ffffff"/>\n`
        + `<rect y="${OG.height - 12}" width="${OG.width}" height="12" fill="${BRAND}"/>\n`
        + `<g transform="${mark}">\n`
        + `<path fill="${THEMES.light.text}" d="${sq.toPathData(2)}"/>\n`
        + `<path fill="${THEMES.light.brand}" d="${lane.toPathData(2)}"/>\n`
        + '</g>\n'
        + `${lines.join('\n')}\n`
        + '</svg>\n';
}

/**
 * The PNG of a link preview: ImageMagick renders ogSvg, when it is installed.
 * @param {import('opentype.js').Font} font
 * @returns {boolean} Whether it was written.
 */
function ogImage(font) {
    try {
        execFileSync('magick', [
            'svg:-', '-strip', '-define', 'png:compression-level=9', '-colors', '64', join(PUBLIC, 'og.png'),
        ], { input: ogSvg(font) });

        return true;
    } catch {
        return false;
    }
}

const [file] = process.argv.slice(2);

if (!file) {
    throw new Error('Usage: pnpm docs:logo <font file>, such as MonaspaceXenon-Medium.otf');
}

// oxlint-disable-next-line import/no-named-as-default-member -- the named export is not there at run time (above)
const font = opentype.parse(readFileSync(file).buffer);
const marks = wordmarks(font);

writeFileSync(join(PUBLIC, 'logo_light.svg'), marks.light);
writeFileSync(join(PUBLIC, 'logo_dark.svg'), marks.dark);
writeFileSync(join(PUBLIC, 'favicon.svg'), favicon(font));
const png = appleTouchIcon() && faviconIco() && ogImage(font);

process.stdout.write(`logo_light.svg, logo_dark.svg, favicon.svg${png ? ', apple_touch_icon.png, favicon.ico, og.png' : ''} in docs/public\n`);

if (!png) {
    process.stdout.write('apple_touch_icon.png, favicon.ico and og.png unchanged: install ImageMagick (magick) to render them\n');
}
