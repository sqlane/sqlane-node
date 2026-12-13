// The logo of the README and the website, from a font: the wordmark `sqlane` as outlines, in light and dark, in
// mid-tones for the README, and the favicon. The tail of the `q` runs on as a lane under `lane`, where jobs of
// different sizes wait; the amber one, at the front, is being served. `sq` is in the text colour, `lane` in the brand
// colour: SQL and lanes. The favicon is the `q`, its tail and the served job on the brand colour. Outlines need no
// font on the reader's machine.
// Run: pnpm docs:logo <font file>
//
// The font: Manrope Bold (https://github.com/googlefonts/manrope, SIL Open Font License), such as
// static/Manrope-Bold.ttf from Google Fonts' download of Manrope.
// Writes docs/public/logo_light.svg, logo_dark.svg, logo_readme.svg, favicon.svg, and when ImageMagick is installed,
// apple_touch_icon.png, favicon.ico (16, 32 and 48 px, for browsers that ask for /favicon.ico) and og.png (the picture
// of a link preview).
// The colours are the site's (docs/.vitepress/theme/custom.css), and amber for the served job.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
// oxlint-disable-next-line import/default -- a CommonJS package: Node gives its exports as the default only
import opentype from 'opentype.js';

const PUBLIC = join(import.meta.dirname, '../public');
/** The size of the letters; every length below is in its units, with y down from the baseline */
const SIZE = 64;
/** Room around the wordmark */
const PAD = 4;
/** The letter spacing, in em */
const TRACKING = -0.01;
const BRAND = '#405e7f';
const AMBER = '#f59e0b';
const THEMES = {
    light: { text: '#1f2328', brand: BRAND, job: '#8c9eb2', served: AMBER },
    dark: { text: '#e2e2dc', brand: '#8c9eb2', job: '#5d7692', served: AMBER },
    // One logo for light and dark pages, at least 4:1 on white and on GitHub's dark (#0d1117): the README shows one
    // picture, as a <picture> follows the system's theme, not GitHub's, and npm shows both of a #gh-*-mode-only pair
    readme: { text: '#6e7781', brand: '#5d7692', job: '#8c9eb2', served: AMBER },
};
/**
 * The lane: the height of its centre line, its thickness, and the radii of the turn from the `q`'s stem into it. The
 * `q` is cut at Q_CUT, and the tail starts a little above, to overlap it.
 */
const LANE = { y: 12, thickness: 6.6, outerRadius: 10, innerRadius: 3 };
const Q_CUT = 2.5;
const TAIL_START = 1;
/** Where the tail ends and the jobs start, past the `l`; the gap between jobs; their lengths, in proportion */
const TAIL_END = 4;
const JOBS_START = 8.5;
const JOB_GAP = 4.5;
const JOB_SIZES = [5.5, 1.7, 2.8];
/** The favicon's tail and job, from the right of the `q`'s stem: the end of the tail, the start and end of the job */
const ICON_LANE = { tailEnd: 6, jobStart: 11, jobEnd: 24 };
/** The favicon: a square of FAVICON units, with rounded corners, and the mark fit in a square of FAVICON_MARK */
const FAVICON = 64;
const FAVICON_MARK = 40;
/** The handle of a cubic Bézier: 0.55 draws a quarter circle; the turn uses a softer 0.6 */
const CIRCLE = 0.5523;
const TURN = 0.6;

/**
 * @param {number} value
 * @returns {string} The value with at most 2 decimals, for the attributes of the SVG.
 */
function round(value) {
    return String(Math.round(value * 100) / 100);
}

/**
 * @param {...number} xy x and y pairs
 * @returns {string} The points, for the path data of the SVG.
 */
function points(...xy) {
    const pairs = [];

    for (let i = 0; i < xy.length; i += 2) {
        pairs.push(`${round(xy[i])} ${round(xy[i + 1])}`);
    }

    return pairs.join(' ');
}

/** @typedef {import('opentype.js').PathCommand} Command */

/**
 * @param {Command[]} commands
 * @returns {string} The path data of the commands.
 */
function pathData(commands) {
    return commands.map((c) => {
        switch (c.type) {
            case 'M':
            case 'L': return c.type + points(c.x, c.y);
            case 'Q': return `Q${points(c.x1, c.y1, c.x, c.y)}`;
            case 'C': return `C${points(c.x1, c.y1, c.x2, c.y2, c.x, c.y)}`;
            default: return 'Z';
        }
    }).join('');
}

/**
 * Lays out the text glyph by glyph, with the font's kerning: opentype.js's own layout mangles some of Manrope's
 * letters, through lookups it does not fully read.
 * @param {import('opentype.js').Font} font
 * @param {string} text
 * @param {number} size
 * @param {number} tracking The letter spacing, in em
 * @returns {{ paths: import('opentype.js').Path[], width: number }} The path of each letter, and the text's width.
 */
function layout(font, text, size, tracking) {
    const scale = size / font.unitsPerEm;
    const glyphs = [...text].map(char => font.charToGlyph(char));
    const paths = [];
    let x = 0;

    for (const [i, glyph] of glyphs.entries()) {
        paths.push(glyph.getPath(x, 0, size));
        x += glyph.advanceWidth * scale;

        if (i < glyphs.length - 1) {
            x += font.getKerningValue(glyph, glyphs[i + 1]) * scale + tracking * size;
        }
    }

    return { paths, width: x };
}

/**
 * @param {Command[]} commands The `q`
 * @returns {{ left: number, right: number }} The sides of its stem: the points below the baseline.
 */
function stem(commands) {
    const xs = commands.filter(c => c.type !== 'Z' && c.y > 3).map(c => c.x);

    return { left: Math.min(...xs), right: Math.max(...xs) };
}

/**
 * @param {Command[]} commands The `q`
 * @returns {Command[]} The `q` without its descender: every point below Q_CUT moved up to it.
 */
function cutDescender(commands) {
    return commands.map((command) => {
        const cut = { ...command };

        for (const y of ['y', 'y1', 'y2']) {
            if (cut[y] !== undefined && cut[y] > Q_CUT) {
                cut[y] = Q_CUT;
            }
        }

        return cut;
    });
}

/**
 * @param {number} x The right end of the straight part
 * @param {number} r The radius
 * @returns {string} A half circle to the right, from the top of the lane to its bottom.
 */
function rightCap(x, r) {
    const [top, bottom] = [LANE.y - r, LANE.y + r];

    return `C${points(x + CIRCLE * r, top, x + r, LANE.y - CIRCLE * r, x + r, LANE.y)}`
        + `C${points(x + r, LANE.y + CIRCLE * r, x + CIRCLE * r, bottom, x, bottom)}`;
}

/**
 * @param {{ left: number, right: number }} sides The `q`'s stem
 * @param {number} end The right end of the tail, its round cap included
 * @returns {string} The path data of the tail: down the stem, a round turn, and along the lane.
 */
function tail({ left, right }, end) {
    const r = LANE.thickness / 2;
    const [top, bottom] = [LANE.y - r, LANE.y + r];
    const { innerRadius: ri, outerRadius: ro } = LANE;

    return `M${points(right, TAIL_START)}L${points(right, top - ri)}`
        + `C${points(right, top - ri + TURN * ri, right + ri - TURN * ri, top, right + ri, top)}`
        + `L${points(end - r, top)}${rightCap(end - r, r)}`
        + `L${points(left + ro, bottom)}`
        + `C${points(left + ro - TURN * ro, bottom, left, bottom - TURN * ro, left, bottom - ro)}`
        + `L${points(left, TAIL_START)}Z`;
}

/**
 * @param {number} start
 * @param {number} end
 * @returns {string} The path data of a job: a pill on the lane, from start to end.
 */
function job(start, end) {
    const r = LANE.thickness / 2;
    const [top, bottom] = [LANE.y - r, LANE.y + r];

    return `M${points(start + r, top)}L${points(end - r, top)}${rightCap(end - r, r)}L${points(start + r, bottom)}`
        + `C${points(start + r - CIRCLE * r, bottom, start, LANE.y + CIRCLE * r, start, LANE.y)}`
        + `C${points(start, LANE.y - CIRCLE * r, start + r - CIRCLE * r, top, start + r, top)}Z`;
}

/**
 * @typedef {{ text: string, brand: string, job: string, served: string }} Colours
 * @typedef {{ paths: [keyof Colours, string][], box: { x1: number, y1: number, x2: number, y2: number } }} Mark
 */

/**
 * @param {import('opentype.js').Font} font
 * @returns {{ wordmark: Mark, icon: Mark }} The wordmark, and the favicon's mark: the `q`, its tail and the served
 *     job. Each path names its colour.
 */
function marks(font) {
    const { paths } = layout(font, 'sqlane', SIZE, TRACKING);
    const [s, q, l, a, n, e] = paths;
    const sides = stem(q.commands);
    const qCut = pathData(cutDescender(q.commands));
    const [lBox, eBox] = [l.getBoundingBox(), e.getBoundingBox()];
    let total = 0;

    for (const size of JOB_SIZES) {
        total += size;
    }

    const unit = (eBox.x2 - lBox.x2 - JOBS_START - JOB_GAP * (JOB_SIZES.length - 1)) / total;
    let x = lBox.x2 + JOBS_START;
    const jobs = JOB_SIZES.map((size, i) => {
        const d = job(x, x + size * unit);
        x += size * unit + JOB_GAP;

        return /** @type {[keyof Colours, string]} */ ([i === JOB_SIZES.length - 1 ? 'served' : 'job', d]);
    });
    const qBox = q.getBoundingBox();
    /** All but the `q`, whose descender is cut */
    const others = [s, l, a, n, e].map(path => path.getBoundingBox());
    const letters = [qBox, ...others];

    return {
        wordmark: {
            paths: [
                ['text', pathData(s.commands) + qCut + tail(sides, lBox.x2 + TAIL_END)],
                ['brand', [l, a, n, e].map(path => pathData(path.commands)).join('')],
                ...jobs,
            ],
            box: {
                x1: Math.min(...letters.map(box => box.x1)),
                y1: Math.min(...letters.map(box => box.y1)),
                x2: Math.max(...letters.map(box => box.x2)),
                y2: Math.max(LANE.y + LANE.thickness / 2, ...others.map(box => box.y2)),
            },
        },
        icon: {
            paths: [
                ['text', qCut + tail(sides, sides.right + ICON_LANE.tailEnd)],
                ['served', job(sides.right + ICON_LANE.jobStart, sides.right + ICON_LANE.jobEnd)],
            ],
            box: { x1: qBox.x1, y1: qBox.y1, x2: sides.right + ICON_LANE.jobEnd, y2: LANE.y + LANE.thickness / 2 },
        },
    };
}

/**
 * @param {Mark} mark
 * @param {Colours} colours
 * @returns {string} The mark's paths, one per colour.
 */
function paint(mark, colours) {
    return mark.paths.map(([colour, d]) => `<path fill="${colours[colour]}" d="${d}"/>`).join('\n');
}

/**
 * @param {Mark} wordmark
 * @returns {Record<keyof typeof THEMES, string>} The SVG of the wordmark in each theme.
 */
function wordmarks(wordmark) {
    const { box } = wordmark;
    const [x, y] = [box.x1 - PAD, box.y1 - PAD];
    const [w, h] = [box.x2 + PAD - x, box.y2 + PAD - y];
    const svg = (/** @type {Colours} */ colours) =>
        `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.ceil(w)}" height="${Math.ceil(h)}" `
        + `viewBox="${round(x)} ${round(y)} ${round(w)} ${round(h)}" role="img" aria-label="sqlane">\n`
        + '<title>sqlane</title>\n'
        + `${paint(wordmark, colours)}\n`
        + '</svg>\n';

    return { light: svg(THEMES.light), dark: svg(THEMES.dark), readme: svg(THEMES.readme) };
}

/**
 * @param {Mark} icon
 * @returns {string} The SVG of the favicon: the mark in white and amber, centred on the brand colour.
 */
function favicon(icon) {
    const { box } = icon;
    const scale = FAVICON_MARK / Math.max(box.x2 - box.x1, box.y2 - box.y1);
    const centre = FAVICON / 2;
    const transform = `translate(${centre} ${centre}) scale(${round(scale)}) `
        + `translate(${round(-(box.x1 + box.x2) / 2)} ${round(-(box.y1 + box.y2) / 2)})`;

    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" role="img" aria-label="sqlane">\n'
        + `<rect width="${FAVICON}" height="${FAVICON}" rx="14" fill="${BRAND}"/>\n`
        + `<g transform="${transform}">\n${paint(icon, { ...THEMES.light, text: '#ffffff' })}\n</g>\n`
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

/** The picture of a link preview (og:image, docs/.vitepress/config.js): its size, the wordmark's width and top, and
 *  the lines of text, by their baselines */
const OG = { width: 1200, height: 630, markWidth: 600, markTop: 128 };
const OG_LINES = [
    { text: 'Background jobs that commit with your data', size: 40, y: 430, colour: THEMES.light.text },
    { text: 'A job queue for Node.js in PostgreSQL, MySQL or MariaDB', size: 26, y: 482, colour: '#59636e' },
];

/**
 * @param {import('opentype.js').Font} font
 * @param {Mark} wordmark
 * @returns {string} The SVG of the link preview: the wordmark over the tagline, centred, in outlines.
 */
function ogSvg(font, wordmark) {
    const { box } = wordmark;
    const scale = OG.markWidth / (box.x2 - box.x1);
    const mark = `translate(${round((OG.width - OG.markWidth) / 2 - box.x1 * scale)} `
        + `${round(OG.markTop - box.y1 * scale)}) scale(${Math.round(scale * 1000) / 1000})`;
    const lines = OG_LINES.map(({ text, size, y, colour }) => {
        const { paths, width } = layout(font, text, size, 0);
        const x = (OG.width - width) / 2;
        const d = paths.map(path =>
            pathData(path.commands.map(c => ({
                ...c,
                ...(c.type === 'Z' ? {} : { x: c.x + x, y: c.y + y }),
                ...(c.x1 === undefined ? {} : { x1: c.x1 + x, y1: c.y1 + y }),
                ...(c.x2 === undefined ? {} : { x2: c.x2 + x, y2: c.y2 + y }),
            })))).join('');

        return `<path fill="${colour}" d="${d}"/>`;
    });

    return `<svg xmlns="http://www.w3.org/2000/svg" width="${OG.width}" height="${OG.height}" `
        + `viewBox="0 0 ${OG.width} ${OG.height}">\n`
        + `<rect width="${OG.width}" height="${OG.height}" fill="#ffffff"/>\n`
        + `<rect y="${OG.height - 12}" width="${OG.width}" height="12" fill="${BRAND}"/>\n`
        + `<g transform="${mark}">\n${paint(wordmark, THEMES.light)}\n</g>\n`
        + `${lines.join('\n')}\n`
        + '</svg>\n';
}

/**
 * The PNG of a link preview: ImageMagick renders ogSvg, when it is installed.
 * @param {import('opentype.js').Font} font
 * @param {Mark} wordmark
 * @returns {boolean} Whether it was written.
 */
function ogImage(font, wordmark) {
    try {
        execFileSync('magick', [
            'svg:-', '-strip', '-define', 'png:compression-level=9', '-colors', '64', join(PUBLIC, 'og.png'),
        ], { input: ogSvg(font, wordmark) });

        return true;
    } catch {
        return false;
    }
}

const [file] = process.argv.slice(2);

if (!file) {
    throw new Error('Usage: pnpm docs:logo <font file>, such as Manrope-Bold.ttf');
}

// oxlint-disable-next-line import/no-named-as-default-member -- the named export is not there at run time (above)
const font = opentype.parse(readFileSync(file).buffer);
const { wordmark, icon } = marks(font);
const logos = wordmarks(wordmark);

writeFileSync(join(PUBLIC, 'logo_light.svg'), logos.light);
writeFileSync(join(PUBLIC, 'logo_dark.svg'), logos.dark);
writeFileSync(join(PUBLIC, 'logo_readme.svg'), logos.readme);
writeFileSync(join(PUBLIC, 'favicon.svg'), favicon(icon));
const png = appleTouchIcon() && faviconIco() && ogImage(font, wordmark);

process.stdout.write(`logo_light.svg, logo_dark.svg, logo_readme.svg, favicon.svg${png ? ', apple_touch_icon.png, favicon.ico, og.png' : ''} in docs/public\n`);

if (!png) {
    process.stdout.write('apple_touch_icon.png, favicon.ico and og.png unchanged: install ImageMagick (magick) to render them\n');
}
