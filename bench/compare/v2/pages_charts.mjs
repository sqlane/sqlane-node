// The charts of the benchmark pages (pages.mjs) as plain SVG strings, no chart library, and their HTML for a page.
//
// Every chart comes in four files: wide and narrow (a phone), in the site's light and dark theme. The libraries are
// the rows in the order of LIBS; sqlane's row has a bold name and a tinted band, in greys like the rest: no colour
// marks a library. Every scale is linear from 0. Each chart has the stamp of its pass at its foot.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { esc, LIBS, SHORT_REASON } from './pages_data.mjs';

const FONT = 'system-ui, -apple-system, Segoe UI, Roboto, sans-serif';
/** The two themes of the site: the dark one takes the colours of docs/.vitepress/theme/custom.css */
export const THEMES = {
    light: {
        surface: '#ffffff', border: '#e2e2e3', ink: '#1f1f1f', ink2: '#5c5f66', grid: '#ececec', axis: '#c4c4c4',
        other: '#a8a8a8', band: '#f4f4f5',
        /** The levels of a level chart, lowest first, and the colour of the text on each (4.5:1 at least) */
        ramp: ['#f2f2f2', '#e4e4e4', '#d2d2d2', '#bcbcbc', '#a2a2a2', '#8c8c8c'],
        rampInk: Array.from({ length: 6 }, () => '#1f1f1f'),
        /** The parts of a stacked bar: database or Redis, workers, app adding jobs */
        seg: ['#55585e', '#93969c', '#c9cbcf'],
    },
    dark: {
        surface: '#21252b', border: '#383e4a', ink: '#e2e2dc', ink2: '#9da5b4', grid: '#2e333c', axis: '#4a5160',
        other: '#6f7684', band: '#2b3039',
        // Steps of about 10 L* from near the surface, lighter for a higher rate: dark text on the lighter half, where
        // the light text would fall under 4.5:1; the jump from L* 42 to 60 skips the greys that neither text reads on
        ramp: ['#31353b', '#474b51', '#5f6369', '#8d9197', '#aaaeb4', '#c8ccd2'],
        rampInk: ['#e2e2dc', '#e2e2dc', '#e2e2dc', '#1a1c20', '#1a1c20', '#1a1c20'],
        seg: ['#c5c9d0', '#8a919c', '#59606c'],
    },
};

/** @typedef {typeof THEMES.light} Theme */

/**
 * The sizes of the text and marks: the wide chart shows at about 0.9 of its size beside the outline, the narrow one at
 * about 0.95 on a phone
 */
export const WIDE = { text: 14, note: 12.5, title: 17, sub: 13, barH: 15, cellH: 24 };
export const NARROW = { text: 13, note: 12, title: 16, sub: 12.5, barH: 13, cellH: 20 };

/** @typedef {typeof WIDE} Sizes */

/**
 * A rough width of a text in the system sans, enough to place and wrap labels.
 *
 * @param {string} s
 * @param {number} size
 * @returns {number}
 */
export function textW(s, size) {
    let w = 0;

    for (const ch of String(s)) {
        if (/[0-9]/u.test(ch)) {
            w += 0.58;
        } else if (/[,.:;\s'()]/u.test(ch)) {
            w += 0.28;
        } else if (/[A-Z]/u.test(ch)) {
            w += 0.68;
        } else if (/[mw]/u.test(ch)) {
            w += 0.84;
        } else if (/[ilj]/u.test(ch)) {
            w += 0.26;
        } else if (ch === '✕' || ch === '×') {
            w += 0.7;
        } else {
            w += 0.54;
        }
    }

    return w * size;
}

/**
 * @param {string} text
 * @param {number} width
 * @param {number} size
 * @returns {string[]} The text in lines no wider than width.
 */
export function wrap(text, width, size) {
    const lines = [''];

    for (const word of text.split(' ')) {
        const line = lines.at(-1) ? `${lines.at(-1)} ${word}` : word;

        if (lines.at(-1) && textW(line, size) > width) {
            lines.push(word);
        } else {
            lines[lines.length - 1] = line;
        }
    }

    return lines;
}

/**
 * A bar from the baseline: square there, 4 px round at its end.
 *
 * @param {{ x: number, y: number, len: number, h: number, fill: string }} box Its start, length, height and colour.
 * @returns {string}
 */
export function bar({ x, y, len, h, fill }) {
    const r = Math.min(4, len / 2, h / 2);

    return `<path d="M${x},${y}h${len - r}a${r},${r} 0 0 1 ${r},${r}v${h - 2 * r}a${r},${r} 0 0 1 -${r},${r}h-${len - r}z" fill="${fill}"/>`;
}

/**
 * A stacked bar: a segment per part, in the grey of the part, a line of the surface between them.
 *
 * @param {number[]} lens The lengths of the parts.
 * @param {{ x: number, y: number }} start The bar's start.
 * @param {Theme} t
 * @param {Sizes} z
 * @returns {{ s: string, len: number }} The bar, and its length.
 */
export function stack(lens, start, t, z) {
    const last = lens.findLastIndex(l => l > 0);
    const { x, y } = start;
    let s = '';
    let len = 0;

    for (const [i, l] of lens.entries()) {
        if (l <= 0) {
            continue;
        }

        s += i === last
            ? bar({ x: x + len, y, len: l, h: z.barH, fill: t.seg[i] })
            : `<rect x="${x + len}" y="${y}" width="${l}" height="${z.barH}" fill="${t.seg[i]}"/>`;

        if (i > 0 && len >= 2 && l >= 2) {
            s += `<line x1="${x + len}" x2="${x + len}" y1="${y}" y2="${y + z.barH}" stroke="${t.surface}"/>`;
        }

        len += l;
    }

    return { s, len };
}

/**
 * @param {{ title: string, sub: string }} chart
 * @param {{ W: number, top: number }} box The width of the chart and the top of the title.
 * @param {Theme} t
 * @param {Sizes} z
 * @returns {{ s: string, y: number }} The title and the subtitle, wrapped, and the y under them.
 */
export function heading(chart, box, t, z) {
    const { W } = box;
    let y = box.top;
    let s = '';

    for (const line of wrap(chart.title, W - 32, z.title)) {
        y += z.title + 4;
        s += `<text x="16" y="${y}" font-size="${z.title}" font-weight="700" fill="${t.ink}">${esc(line)}</text>`;
    }

    y += 2;

    for (const line of wrap(chart.sub, W - 32, z.sub)) {
        y += z.sub + 5;
        s += `<text x="16" y="${y}" font-size="${z.sub}" fill="${t.ink2}">${esc(line)}</text>`;
    }

    return { s, y };
}

/**
 * @param {string[]} labels
 * @param {{ x: number, y: number, W: number }} at The left, the baseline and the width of the chart.
 * @param {Theme} t
 * @param {Sizes} z
 * @returns {{ s: string, y: number }} The swatches of the parts of a stacked bar, wrapped, and the last baseline.
 */
export function legend(labels, at, t, z) {
    let s = '';
    let x = at.x;
    let { y } = at;

    for (const [i, label] of labels.entries()) {
        const w = 17 + textW(label, z.note) + 18;

        if (x > at.x && x + w > at.W - 16) {
            x = at.x;
            y += z.note + 8;
        }

        s += `<rect x="${x}" y="${y - 10}" width="12" height="12" rx="2" fill="${t.seg[i]}"/>`;
        s += `<text x="${x + 17}" y="${y}" font-size="${z.note}" fill="${t.ink2}">${esc(label)}</text>`;
        x += w;
    }

    return { s, y };
}

/**
 * @param {{ W: number, H: number, body: string }} doc The size of the chart and its marks.
 * @param {{ title: string, alt: string, stamp: string }} chart
 * @param {Theme} t
 * @param {Sizes} z
 * @returns {string} The SVG file: the frame, the title for screen readers and the stamp of the pass.
 */
export function svgDoc({ W, H, body }, chart, t, z) {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="t d" font-family="${FONT}" style="font-variant-numeric:tabular-nums">
<title id="t">${esc(chart.title)}</title>
<desc id="d">${esc(chart.alt)}</desc>
<rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="10" fill="${t.surface}" stroke="${t.border}"/>
${body}
<text x="${W - 16}" y="${H - 12}" font-size="${z.note - 1}" text-anchor="end" fill="${t.ink2}">${esc(chart.stamp)}</text>
</svg>
`;
}

/**
 * @param {{ top: number, rowH: number, x: number, W: number, size: number, lines?: boolean }} box The top of the
 * rows, their height, the left of the names, the width of the chart, the size of the names, and whether lines part
 * the rows (by default).
 * @param {Theme} t
 * @returns {string} The names of the libraries, sqlane's row tinted.
 */
export function rowLabels(box, t) {
    const { top, rowH, x, W, size, lines = true } = box;
    let s = `<rect x="8" y="${top}" width="${W - 16}" height="${rowH}" rx="6" fill="${t.band}"/>`;

    for (const [r, { id, name }] of LIBS.entries()) {
        const y = top + r * rowH;

        if (r > 0 && lines) {
            s += `<line x1="16" x2="${W - 16}" y1="${y}" y2="${y}" stroke="${t.grid}"/>`;
        }

        s += `<text x="${x}" y="${y + rowH / 2 + 4.5}" font-size="${size}" font-weight="${id === 'sqlane' ? 700 : 400}" `
            + `fill="${t.ink}">${esc(name)}</text>`;
    }

    return s;
}

// ---- the grid: libraries × columns (lane counts, rates) ----

/**
 * @typedef {import('./pages_data.mjs').Cell} Cell
 */

/**
 * @typedef {object} Chart
 * @property {string} file Its name, without the variant.
 * @property {string} title
 * @property {string} sub The unit, what is measured, and which way is better.
 * @property {string[]} cols The heads of the columns.
 * @property {Cell[][]} cells Libraries × columns.
 * @property {'bar' | 'level' | 'stack'} kind A bar per cell, a grey level per tested rate, or a bar stacked by part.
 * @property {(v: number) => string} format
 * @property {number[]} [levels] The tested rates of a level chart, lowest first: its grey ramp.
 * @property {string[]} [legend] The parts of a stacked chart.
 * @property {boolean} [perColumn] A scale of its own in each column, not one for the chart.
 * @property {number} [clip] The end of the scale, where a few values are far over the others: their bars stop at it,
 *     cut by a break, and their numbers are written as usual.
 * @property {number} [valueRoom] The room after the longest bar for its number.
 * @property {string} stamp Who, when, which version.
 * @property {string} alt
 */

/**
 * @typedef {object} CellBox Where a cell goes.
 * @property {boolean} sq Whether the row is sqlane's.
 * @property {number} x0 The cell's left.
 * @property {number} yMid
 * @property {number} w The cell's width.
 * @property {number} max The largest value of its scale.
 * @property {number} room The room after a bar for its number.
 */

/**
 * @param {Chart} chart
 * @param {number} [c] A column: its scale, when the chart has one per column.
 * @returns {number} The largest value of the scale.
 */
function maxOf(chart, c) {
    if (chart.clip) {
        return chart.clip;
    }

    const cells = c === undefined || !chart.perColumn ? chart.cells.flat() : chart.cells.map(row => row[c]);

    return Math.max(...cells.filter(x => x.kind === 'value').map(x => x.value));
}

/**
 * @param {Chart} chart
 * @param {Sizes} z
 * @returns {number} The room after the longest bar for its number.
 */
function roomOf(chart, z) {
    if (chart.valueRoom) {
        return chart.valueRoom;
    }

    const labels = chart.cells.flat().filter(x => x.kind === 'value').map(x => chart.format(x.value));

    return Math.max(...labels.map(l => textW(l, z.text))) + 12;
}

/**
 * Draws one cell.
 *
 * @param {Chart} chart
 * @param {Cell} cell
 * @param {CellBox} box
 * @param {{ t: Theme, z: Sizes }} look The theme and the sizes.
 * @returns {string}
 */
function drawCell(chart, cell, box, look) {
    const { sq, x0, yMid, w, max, room } = box;
    const { t, z } = look;
    const weight = sq ? 700 : 400;

    // On one line, in the size of the notes: a failure's reason in a word or two where the cell is too narrow for it
    if (cell.kind === 'failed' || cell.kind === 'behind') {
        const fits = (/** @type {string} */ s) => textW(s, z.note) <= w - 8;
        const full = cell.kind === 'failed' ? `✕ ${cell.text}` : cell.text;
        const words = fits(full) || cell.kind !== 'failed' ? full : `✕ ${SHORT_REASON[cell.text] ?? cell.text}`;

        if (!fits(words)) {
            throw new Error(`${chart.file}: "${words}" does not fit its cell`);
        }

        return `<text x="${x0 + 5}" y="${yMid + 4.5}" font-size="${z.note}" fill="${t.ink2}">${esc(words)}</text>`;
    }

    const label = chart.format(cell.value);

    if (chart.kind === 'level') {
        const level = chart.levels?.indexOf(cell.value) ?? -1;
        const cw = Math.min(w - 8, 116);

        if (level < 0) {
            throw new Error(`${chart.file}: ${cell.value} is not a tested rate`);
        }

        return `<rect x="${x0}" y="${yMid - z.cellH / 2}" width="${cw}" height="${z.cellH}" rx="4" fill="${t.ramp[level]}"/>`
            + `<text x="${x0 + cw / 2}" y="${yMid + 5}" font-size="${z.text}" font-weight="${sq ? 700 : 500}" text-anchor="middle" fill="${t.rampInk[level]}">${esc(label)}</text>`;
    }

    const end = w - 8 - room;
    const scale = end / max;
    const cut = chart.clip !== undefined && cell.value > chart.clip;
    const y = yMid - z.barH / 2;
    let len = 0;
    let mark = '';

    if (chart.kind === 'stack') {
        // A cut bar: its parts in order, up to the end of the scale
        let before = 0;
        const lens = (cell.parts ?? []).map((p) => {
            const l = cut ? Math.max(0, Math.min(p * scale, end - before)) : p * scale;

            before += l;
            return l;
        });
        const drawn = stack(lens, { x: x0, y }, t, z);

        mark = drawn.s;
        len = drawn.len;
    } else {
        len = cut ? end : Math.max(2, cell.value * scale);
        mark = bar({ x: x0, y, len, h: z.barH, fill: t.other });
    }

    if (cut) {
        const h = z.barH + 4;

        mark += `<path d="M${x0 + len - 14},${y + z.barH + 2}l5,-${h}m4,${h}l5,-${h}" stroke="${t.surface}" stroke-width="2.5" fill="none"/>`;
    }

    if (x0 + len + 5 + textW(label, z.text) > x0 + w + 2) {
        throw new Error(`${chart.file}: the number ${label} does not fit its cell`);
    }

    return `${mark}<text x="${x0 + len + 5}" y="${yMid + 5}" font-size="${z.text}" font-weight="${weight}" fill="${t.ink}">${esc(label)}</text>`;
}

/**
 * Libraries as rows, the columns side by side.
 *
 * @param {Chart} chart
 * @param {Theme} t
 * @returns {string}
 */
export function wide(chart, t) {
    const z = WIDE;
    const W = 680;
    const LABEL_W = 160;
    const ROW_H = 34;
    const COL_W = (W - 32 - LABEL_W) / chart.cols.length;
    const head = heading(chart, { W, top: 8 }, t, z);
    let s = head.s;
    let y = head.y;

    if (chart.legend) {
        const keys = legend(chart.legend, { x: 16, y: y + 24, W }, t, z);

        s += keys.s;
        y = keys.y;
    }

    const top = y + 40;
    const room = roomOf(chart, z);

    s += rowLabels({ top, rowH: ROW_H, x: 16, W, size: z.text }, t);

    for (const [c, label] of chart.cols.entries()) {
        s += `<text x="${16 + LABEL_W + c * COL_W + 2}" y="${top - 10}" font-size="${z.text - 0.5}" font-weight="600" fill="${t.ink2}">${esc(label)}</text>`;
    }

    for (const r of LIBS.keys()) {
        for (const c of chart.cols.keys()) {
            const box = {
                sq: r === 0, x0: 16 + LABEL_W + c * COL_W + 2, yMid: top + r * ROW_H + ROW_H / 2, w: COL_W,
                max: maxOf(chart, c), room,
            };

            s += drawCell(chart, chart.cells[r][c], box, { t, z });
        }
    }

    if (chart.kind !== 'level') {
        for (const c of chart.cols.keys()) {
            const x = 16 + LABEL_W + c * COL_W + 2;

            s += `<line x1="${x}" x2="${x}" y1="${top + 3}" y2="${top + LIBS.length * ROW_H - 3}" stroke="${t.axis}"/>`;
        }
    }

    return svgDoc({ W, H: Math.ceil(top + LIBS.length * ROW_H + 34), body: s }, chart, t, z);
}

/**
 * For a phone: a block per column, one under the other, each with the libraries as rows.
 *
 * @param {Chart} chart
 * @param {Theme} t
 * @returns {string}
 */
export function narrow(chart, t) {
    const z = NARROW;
    const W = 360;
    const LABEL_W = 144;
    const ROW_H = 24;
    const room = roomOf(chart, z);
    const head = heading(chart, { W, top: 8 }, t, z);
    let s = head.s;
    let y = head.y + 8;

    if (chart.legend) {
        const keys = legend(chart.legend, { x: 16, y: y + 14, W }, t, z);

        s += keys.s;
        y = keys.y + 6;
    }

    for (const [c, label] of chart.cols.entries()) {
        y += 26;
        s += `<text x="16" y="${y - 8}" font-size="${z.text}" font-weight="700" fill="${t.ink2}">${esc(label)}</text>`;
        s += rowLabels({ top: y, rowH: ROW_H, x: 16, W, size: z.text - 0.5, lines: false }, t);

        for (const r of LIBS.keys()) {
            const box = {
                sq: r === 0, x0: 16 + LABEL_W, yMid: y + r * ROW_H + ROW_H / 2, w: W - 32 - LABEL_W, room,
                max: maxOf(chart, c),
            };

            s += drawCell(chart, chart.cells[r][c], box, { t, z });
        }

        if (chart.kind !== 'level') {
            s += `<line x1="${16 + LABEL_W}" x2="${16 + LABEL_W}" y1="${y + 3}" y2="${y + LIBS.length * ROW_H - 3}" stroke="${t.axis}"/>`;
        }

        y += LIBS.length * ROW_H + 6;
    }

    return svgDoc({ W, H: Math.ceil(y + 30), body: s }, chart, t, z);
}

// ---- the files and their HTML ----

/**
 * @param {string} svg
 * @returns {{ W: number, H: number }} The size it declares.
 */
const sizeOf = (svg) => {
    const [, W, H] = /width="(\d+)" height="(\d+)"/u.exec(svg) ?? [];

    return { W: Number(W), H: Number(H) };
};

/**
 * @typedef {object} Folder Where a page's charts go.
 * @property {string} dir Its folder on disk.
 * @property {string} url The same folder from the page's Markdown file: relative, so that the images show on GitHub
 *     as on the site, where VitePress bundles them.
 */

/**
 * Empties a folder of charts.
 *
 * @param {Folder} folder
 */
export function resetFolder(folder) {
    rmSync(folder.dir, { recursive: true, force: true });
    mkdirSync(folder.dir, { recursive: true });
}

/**
 * Writes the four SVGs of a chart (wide and narrow, light and dark).
 *
 * @param {Folder} folder
 * @param {{ file: string, alt: string }} chart
 * @param {{ wide: (chart: any, t: Theme) => string, narrow: (chart: any, t: Theme) => string }} [draw] The drawings of
 *     the wide and the narrow variant; the grid's by default.
 * @returns {string} Its HTML for the page: the image of the site's theme (custom.css hides the other; on GitHub, the
 *     `#gh-…-mode-only` of its URL), the narrow one on a phone.
 */
export function writeChart(folder, chart, draw) {
    const { wide: drawWide, narrow: drawNarrow } = draw ?? { wide, narrow };
    const pictures = Object.entries(THEMES).map(([theme, t]) => {
        const svgW = drawWide(chart, t);
        const svgN = drawNarrow(chart, t);
        const w = sizeOf(svgW);
        const n = sizeOf(svgN);

        if (svgW.includes('·') || svgN.includes('·')) {
            throw new Error(`${chart.file}: a chart has a "·"`);
        }

        writeFileSync(resolve(folder.dir, `${chart.file}_${theme}.svg`), svgW);
        writeFileSync(resolve(folder.dir, `${chart.file}_narrow_${theme}.svg`), svgN);
        return `<picture class="${theme}-only">`
            + `<source media="(max-width: 640px)" srcset="${folder.url}/${chart.file}_narrow_${theme}.svg" width="${n.W}" height="${n.H}">`
            + `<img src="${folder.url}/${chart.file}_${theme}.svg#gh-${theme}-mode-only" width="${w.W}" height="${w.H}" loading="lazy" decoding="async" alt="${esc(chart.alt)}">`
            + '</picture>';
    });

    return `<div class="sqlane-chart">\n${pictures.join('\n')}\n</div>`;
}

// ---- the idle chart of the short page: CPU by part, and network, side by side ----

/**
 * @typedef {object} IdleChart
 * @property {string} file
 * @property {string} title
 * @property {string} sub
 * @property {import('./pages_data.mjs').IdleCell[]} cells A cell per library, in the order of LIBS.
 * @property {string[]} parts The parts of the CPU.
 * @property {(v: number) => string} pct
 * @property {(v: number) => string} bytes
 * @property {string} stamp
 * @property {string} alt
 */

/** The titles of the two panels */
const IDLE_PANELS = {
    cpu: { title: 'CPU', sub: '% of one core. Lower is better.' },
    net: { title: 'Network', sub: 'kB per second between the workers and the database or Redis. Lower is better.' },
};

/**
 * The bars of a panel: CPU stacked by part, network as one bar, each on its own linear scale.
 *
 * @param {IdleChart} chart
 * @param {{ kind: 'cpu' | 'net', x: number, w: number, top: number, rowH: number }} box The panel, its left, its width,
 *     the top of its first row and the rows' height.
 * @param {Theme} t
 * @param {Sizes} z
 * @returns {string}
 */
function idleBars(chart, box, t, z) {
    const { kind, x, w, top, rowH } = box;
    const ok = chart.cells.filter(c => c.kind === 'value');
    const of = (/** @type {{ total: number, net: number }} */ c) => (kind === 'cpu' ? c.total : c.net);
    const format = kind === 'cpu' ? chart.pct : chart.bytes;
    const max = Math.max(...ok.map(of));
    const room = Math.max(...ok.map(c => textW(format(of(c)), z.text))) + 10;
    const scale = (w - room) / max;
    let s = '';

    for (const [r, cell] of chart.cells.entries()) {
        const yMid = top + r * rowH + rowH / 2;
        const y = yMid - z.barH / 2;
        const weight = r === 0 ? 700 : 400;

        if (cell.kind === 'failed') {
            s += `<text x="${x + 5}" y="${yMid + 4.5}" font-size="${z.note}" fill="${t.ink2}">${esc(`✕ ${cell.text}`)}</text>`;
            continue;
        }

        let len = 0;

        if (kind === 'cpu') {
            const drawn = stack(cell.parts.map(p => p * scale), { x, y }, t, z);

            s += drawn.s;
            len = drawn.len;
        } else if (cell.net > 0) {
            len = Math.max(1, cell.net * scale);
            s += bar({ x, y, len, h: z.barH, fill: t.other });
        }

        s += `<text x="${x + len + 5}" y="${yMid + 5}" font-size="${z.text}" font-weight="${weight}" fill="${t.ink}">`
            + `${esc(format(of(cell)))}</text>`;
    }

    return `${s}<line x1="${x}" x2="${x}" y1="${top + 3}" y2="${top + chart.cells.length * rowH - 3}" stroke="${t.axis}"/>`;
}

/**
 * @param {'cpu' | 'net'} kind
 * @param {{ x: number, w: number, y: number }} box The left, the width and the top.
 * @param {Theme} t
 * @param {Sizes} z
 * @returns {{ s: string, y: number }} The title and unit of a panel, wrapped, and the y under them.
 */
function idlePanelHead(kind, box, t, z) {
    const { x, w, y } = box;
    const { title, sub } = IDLE_PANELS[kind];
    let s = `<text x="${x}" y="${y + z.text}" font-size="${z.text}" font-weight="700" fill="${t.ink}">${esc(title)}</text>`;
    let yy = y + z.text;

    for (const line of wrap(sub, w, z.note)) {
        yy += z.note + 5;
        s += `<text x="${x}" y="${yy}" font-size="${z.note}" fill="${t.ink2}">${esc(line)}</text>`;
    }

    return { s, y: yy };
}

/**
 * The two panels side by side, sharing the names.
 *
 * @param {IdleChart} chart
 * @param {Theme} t
 * @returns {string}
 */
export function idleWide(chart, t) {
    const z = WIDE;
    const W = 680;
    const LABEL_W = 164;
    const ROW_H = 34;
    const GAP = 28;
    const cpuX = 16 + LABEL_W;
    const cpuW = 240;
    const netX = cpuX + cpuW + GAP;
    const netW = W - 16 - netX;
    const head = heading(chart, { W, top: 8 }, t, z);
    const keys = legend(chart.parts, { x: 16, y: head.y + 24, W }, t, z);
    const cpuHead = idlePanelHead('cpu', { x: cpuX, w: cpuW, y: keys.y + 18 }, t, z);
    const netHead = idlePanelHead('net', { x: netX, w: netW, y: keys.y + 18 }, t, z);
    const top = Math.max(cpuHead.y, netHead.y) + 12;
    const s = [
        head.s,
        keys.s,
        cpuHead.s,
        netHead.s,
        rowLabels({ top, rowH: ROW_H, x: 16, W, size: z.text }, t),
        idleBars(chart, { kind: 'cpu', x: cpuX, w: cpuW, top, rowH: ROW_H }, t, z),
        idleBars(chart, { kind: 'net', x: netX, w: netW, top, rowH: ROW_H }, t, z),
    ].join('');

    return svgDoc({ W, H: Math.ceil(top + LIBS.length * ROW_H + 34), body: s }, chart, t, z);
}

/**
 * For a phone: the CPU panel, the network one under it.
 *
 * @param {IdleChart} chart
 * @param {Theme} t
 * @returns {string}
 */
export function idleNarrow(chart, t) {
    const z = NARROW;
    const W = 360;
    const LABEL_W = 140;
    const ROW_H = 24;
    const head = heading(chart, { W, top: 8 }, t, z);
    const keys = legend(chart.parts, { x: 16, y: head.y + 22, W }, t, z);
    let y = keys.y;
    let s = `${head.s}${keys.s}`;

    for (const kind of /** @type {const} */ (['cpu', 'net'])) {
        const ph = idlePanelHead(kind, { x: 16, w: W - 32, y: y + 14 }, t, z);
        const top = ph.y + 10;

        s += ph.s + rowLabels({ top, rowH: ROW_H, x: 16, W, size: z.text - 0.5 }, t)
            + idleBars(chart, { kind, x: 16 + LABEL_W, w: W - 32 - LABEL_W, top, rowH: ROW_H }, t, z);
        y = top + LIBS.length * ROW_H + 6;
    }

    return svgDoc({ W, H: Math.ceil(y + 30), body: s }, chart, t, z);
}
