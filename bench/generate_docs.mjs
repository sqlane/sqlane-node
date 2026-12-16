// The generated parts of docs/performance_vs_other_libs.md and README.md: the charts (a light and a dark SVG each, in
// docs/images, which the documents show with <picture>; the website turns it into the chart of its theme toggle,
// docs/.vitepress/config.js) and the blocks between `<!-- generated:NAME -->` and
// `<!-- /generated:NAME -->`. The prose around the blocks is written by hand. Run: pnpm bench:generate-docs
//
// Inputs: bench/compare/results.json (the comparison, bench/compare/run.mjs), bench/regression/results.json
// (statements and instructions per operation of sqlane's hot paths, `pnpm bench:regression --save`; optional) and
// bench/compare/linux.dockerfile (the server versions).
// It writes a file only when its content changes: a second run changes nothing.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

/** @typedef {Record<string, any>} Row A row of `perf` in bench/compare/results.json */

const ROOT = join(import.meta.dirname, '..');
const IMAGES = join(ROOT, 'docs/images');
/** The charts as the documents link them on GitHub; the website serves the copy in its own build */
const RAW = 'https://raw.githubusercontent.com/sqlane/sqlane-node/main/docs/images';
const PERF_DOC = join(ROOT, 'docs/performance_vs_other_libs.md');
const README = join(ROOT, 'README.md');
/** The width of a Markdown line, as the hand-written prose: oxfmt keeps it (proseWrap: preserve) */
const WIDTH = 120;

/** The columns of the backends table */
const DIALECTS = /** @type {const} */ ([
    { dialect: 'postgres', name: 'PostgreSQL' },
    { dialect: 'mysql', name: 'MySQL' },
    { dialect: 'mariadb', name: 'MariaDB' },
]);

const compare = readJson(join(ROOT, 'bench/compare/results.json'));
const regression = readRegression(join(ROOT, 'bench/regression/results.json'));
const container = readDockerfile(join(ROOT, 'bench/compare/linux.dockerfile'));

/**
 * @param {string} file
 * @returns {any}
 */
function readJson(file) {
    return JSON.parse(readFileSync(file, 'utf8'));
}

// ---------------------------------------------------------------------------------------------------------------------
// Inputs

/**
 * @typedef {object} Container The versions of the image of the published runs
 * @property {string} debian
 * @property {string} postgresMajor
 * @property {string} postgres
 * @property {string} redis
 */

/**
 * @param {string} file
 * @returns {Container} from its `ARG NAME=value` lines
 */
function readDockerfile(file) {
    /** @type {Record<string, string>} */
    const args = {};

    for (const match of readFileSync(file, 'utf8').matchAll(/^ARG (\w+)=(\S+)/gmu)) {
        args[match[1]] = match[2];
    }

    /**
     * @param {string} name
     * @returns {string}
     */
    const arg = (name) => {
        if (!args[name]) {
            throw new Error(`${relative(ROOT, file)}: no ARG ${name}`);
        }

        return args[name];
    };
    /** @type {Record<string, string>} Debian's code names */
    const debian = { bookworm: '12', trixie: '13', forky: '14' };
    const codename = arg('DEBIAN_IMAGE').replace(/^debian:/u, '').replace(/-slim$/u, '');

    return {
        debian: debian[codename] ?? codename,
        postgresMajor: arg('PG_MAJOR'),
        // 17.11-1.pgdg13+2 → 17.11; 6:8.10.3-1rl1~trixie1 → 8.10.3
        postgres: arg('PG_VERSION').replace(/-.*/u, ''),
        redis: arg('REDIS_VERSION').replace(/^\d+:/u, '').replace(/-.*/u, ''),
    };
}

/**
 * @typedef {object} Regression The instructions per operation of sqlane's hot paths, from
 *     `pnpm bench:regression --save`
 * @property {string | undefined} date
 * @property {string | undefined} machine
 * @property {string[]} servers The versions of the database servers, when the file has them: "PostgreSQL 17.11"…
 * @property {boolean | undefined} kernelCounted
 * @property {Map<string, number>} instructions per `<scenario>/<dialect>`
 * @property {Map<string, number>} statements per `<scenario>/<dialect>`: of the same run, so the two go together
 */

/**
 * The reader of bench/regression/results.json, apart from the rest so that it follows the format of `--save` easily.
 * It takes either shape:
 * - `--save`'s: `{ scenarios: { <scenario>: { databases: { <db>: { instructionsPerOp } } } } }`, `<db>` such as
 *   `postgres` or `postgres-17`, a database with `error` left out; also without the `databases` level;
 * - ab.mjs's raw results: `{ comparisons: [{ scenario, dialect, instructions: { current } }] }`, the working tree.
 * Also `date`; `kernelCounted`; the machine: `machine` (a string, or `{ cpu, cores, memoryGiB, kernel }`), or `cpu`
 * and `cores` at the top; and the servers: `servers` or `versions`, `{ <db>: <SELECT version()> }`.
 * @param {string} file
 * @returns {Regression | null} null when the file doesn't exist
 */
function readRegression(file) {
    if (!existsSync(file)) {
        return null;
    }

    const data = readJson(file);
    /** @type {Map<string, number>} */
    const instructions = new Map();
    /** @type {Map<string, number>} */
    const statements = new Map();
    /**
     * @param {string} scenario
     * @param {string} db
     * @param {any} entry
     */
    const add = (scenario, db, entry) => {
        const dialect = dialectOf(db);
        const value = instructionsOf(entry);

        if (dialect && value !== undefined && !entry?.error) {
            instructions.set(`${scenario}/${dialect}`, value);

            if (typeof entry?.statementsPerOp === 'number') {
                statements.set(`${scenario}/${dialect}`, entry.statementsPerOp);
            }
        }
    };

    for (const entry of Array.isArray(data.comparisons) ? data.comparisons : []) {
        add(entry.scenario, entry.dialect, entry);
    }

    for (const [scenario, value] of Object.entries(data.scenarios ?? {})) {
        const byDb = /** @type {Record<string, any>} */ (value?.databases ?? value ?? {});

        for (const [db, entry] of Object.entries(byDb)) {
            add(scenario, db, entry);
        }
    }

    const machine = typeof data.machine === 'string' ? data.machine : machineName(data.machine ?? data);
    // `SELECT version()`: "PostgreSQL 17.11 on x86_64-pc-linux-gnu, …", "8.4.13", "11.8.9-MariaDB"
    const servers = Object.entries(data.servers ?? data.versions ?? {}).flatMap(([db, version]) => {
        const dialect = dialectOf(db);
        const name = DIALECTS.find(entry => entry.dialect === dialect)?.name;
        const number = /\d+\.\d+(?:\.\d+)?/u.exec(String(version ?? ''))?.[0];

        return name && number ? [`${name} ${number}`] : [];
    });

    return { date: data.date, machine, servers, kernelCounted: data.kernelCounted, instructions, statements };
}

/**
 * @param {any} entry
 * @returns {number | undefined} its instructions per operation
 */
function instructionsOf(entry) {
    if (typeof entry === 'number') {
        return entry;
    }

    const value = entry?.instructionsPerOp ?? entry?.instructions;

    if (typeof value === 'number') {
        return value;
    }

    return typeof value?.current === 'number' ? value.current : undefined;
}

/**
 * @param {string} db `postgres`, `postgres-18`, `mysql-8.4`, `mariadb`…
 * @returns {'postgres' | 'mysql' | 'mariadb' | undefined}
 */
function dialectOf(db) {
    const name = String(db).toLowerCase();

    if (name.startsWith('postgres') || name.startsWith('pg')) {
        return 'postgres';
    }

    if (name.startsWith('mysql')) {
        return 'mysql';
    }

    return name.startsWith('mariadb') ? 'mariadb' : undefined;
}

/**
 * @param {string} cpu as Node.js names it: "AMD Ryzen 5 3600 6-Core Processor"
 * @returns {string} its model: "AMD Ryzen 5 3600"
 */
function cpuModel(cpu) {
    return String(cpu).replaceAll(/\((?:R|TM)\)|\s+CPU\b/gu, '').replace(/\s*@.*$/u, '')
        .replace(/\s+\d+-Core Processor$/u, '').replace(/\s+Processor$/u, '').replaceAll(/\s+/gu, ' ').trim();
}

/**
 * @param {Record<string, any> | undefined} row of the comparison
 * @returns {number | undefined} the CPU time of its worker, producer and database, in % of one core; none without it
 */
function coreShare(row) {
    if (!row || row.disqualified || row.skipped || !(row.seconds > 0)) {
        return undefined;
    }

    const roles = ['worker', 'producer', 'db'].map(role => row[role]?.cpuSeconds);

    return roles.every(value => typeof value === 'number')
        ? sum(/** @type {number[]} */ (roles)) / row.seconds * 100
        : undefined;
}

/**
 * @param {number} n % of one core
 * @returns {string} "0.1%", "5.5%", "36%"; "<0.1%" below 0.05
 */
function ofCore(n) {
    if (n < 0.05) {
        return '<0.1%';
    }

    // 9.96: "10%", not "10.0%"
    return `${n < 9.95 ? n.toFixed(1) : Math.round(n).toLocaleString('en-US')}%`;
}

/**
 * @param {any} machine of results.json
 * @returns {string} what % of one core means, for the subtitles: "of one core of an AMD Ryzen 5 3600"
 */
function coreOf(machine) {
    const model = machine?.cpu ? cpuModel(machine.cpu) : '';

    // "an AMD…", "an Intel…", "an Apple…"
    return model ? `of one core of ${/^(?:[aeiou]|8|11\D|18\D)/iu.test(model) ? 'an' : 'a'} ${model}` : 'of one core';
}

/**
 * @param {any} machine `{ cpu, cores, memoryGiB?, kernel? }`
 * @returns {string | undefined} "AMD Ryzen 5 3600 (6 cores, 12 threads)", with the memory and Linux when given
 */
function machineName(machine) {
    if (!machine?.cpu) {
        return undefined;
    }

    // "AMD Ryzen 5 3600 6-Core Processor": the threads are the CPUs that Node.js sees
    const cores = /(\d+)-Core/u.exec(machine.cpu)?.[1];
    const model = cpuModel(machine.cpu);
    const threads = machine.cores ? `${machine.cores} threads` : '';
    const parts = [model];

    if (cores || threads) {
        parts[0] += ` (${[cores && `${cores} cores`, threads].filter(Boolean).join(', ')})`;
    }

    if (machine.memoryGiB) {
        // The memory that the system reports is a little below the installed size
        const installed = 2 ** Math.round(Math.log2(machine.memoryGiB));

        parts.push(`${Math.abs(installed - machine.memoryGiB) / installed < 0.05 ? installed : machine.memoryGiB} GB`);
    }

    if (machine.kernel && machine.platform === 'linux') {
        parts.push(`Linux ${String(machine.kernel).split('.').slice(0, 2).join('.')}`);
    }

    return parts.join(', ');
}

// ---------------------------------------------------------------------------------------------------------------------
// The tracks of the comparison

/**
 * @typedef {object} Track
 * @property {string} id The library, as results.json names it.
 * @property {'postgres' | 'redis'} dialect
 * @property {string} label In the charts: `*` marks an enqueue after the COMMIT.
 * @property {string} name In the prose and the alt texts.
 * @property {boolean} after It enqueues after the COMMIT, not in the caller's transaction.
 */

/**
 * @type {{ id: string, name: string, versionName?: string, trackName?: string, label?: string }[]} One row per
 *     library, on PostgreSQL, in this order: sqlane, then the others by npm downloads (a fixed order, so the charts
 *     and tables of every run match the hand-written tables of docs/features_vs_other_libs.md). trackName and label:
 *     its track's, when the name alone would read as Redis.
 */
const LIBS = [
    { id: 'sqlane', name: 'sqlane' },
    { id: 'bullmq', name: 'BullMQ', trackName: 'BullMQ on PostgreSQL', label: 'BullMQ (PostgreSQL)' },
    { id: 'pg-boss', name: 'pg-boss' },
    { id: 'graphile-worker', name: 'Graphile Worker' },
    { id: 'boring-node-queue', name: 'Boring Node Queue' },
    { id: 'river', name: 'River', versionName: 'River for JavaScript' },
    { id: 'sidequest', name: 'Sidequest' },
    { id: 'izi-queue', name: 'Izi Queue' },
];

/**
 * @typedef {object} Polling A library whose only wake is a poll: its latency is its poll's.
 * @property {string} poll
 * @property {{ version: string, text: string }} [newer] A later version that wakes otherwise: said while the run has
 *     `version`.
 */

/** @type {Record<string, Polling>} See their adapters in bench/compare/libs */
const POLLING = {
    sidequest: { poll: 'every 100 ms' },
};

/**
 * Why a library's database works hard while idle, where the run's setup explains it (see its adapter).
 * @type {Record<string, (names: number) => string>}
 */
const IDLE_CAUSES = {
    'pg-boss': () => 'runs its 100 slots as 100 workers on its one queue (`localConcurrency`), each polling on its own',
    'river': names => `gives each of the ${names} kinds a queue of its own, each with its own poll`,
    'graphile-worker': names => `gives each of the ${names} tasks a runner of its own, with its own LISTEN connection `
        + 'and poll: 2000 connections',
    'bullmq': names => `gives each of the ${names} names a worker of its own, with its own LISTEN connection and `
        + 'poll: 2000 connections',
    'izi-queue': names => `gives each of the ${names} workers a queue of its own, each polling every 1 s (its `
        + 'default)',
};

/**
 * Why a library runs few jobs per second with a backlog, where its setting explains it (see its adapter).
 * @type {Record<string, string>}
 */
const THROUGHPUT_CAUSES = {
    'izi-queue': 'fetches at most its free slots per poll, every 1 s (its default)',
};

/** The note of the charts with a `*` track */
const AFTER_NOTE = '*: enqueue after the COMMIT, not in the caller\'s transaction.';

/**
 * @param {string} id
 * @returns {string} its version in the run
 */
function versionOf(id) {
    const check = compare.checks.find((/** @type {any} */ entry) => entry.library === id);

    if (!check) {
        throw new Error(`bench/compare/results.json: no version of ${id} in checks`);
    }

    return check.version;
}

/**
 * @param {Row} row
 * @returns {'postgres' | 'redis' | string}
 */
const rowDialect = row => row.dialect ?? 'postgres';

/**
 * @param {string} id
 * @returns {boolean} the library enqueues after the COMMIT (`transactional: false` in its rows)
 */
const enqueuesAfter = id => compare.perf.some((/** @type {Row} */ row) => (
    row.library === id && row.transactional === false
));

/** BullMQ on Redis is in the run: its track comes right before BullMQ on PostgreSQL */
const hasRedis = compare.perf.some((/** @type {Row} */ row) => row.library === 'bullmq' && row.dialect === 'redis');

/** @type {Track[]} The libraries on PostgreSQL in the order of LIBS, BullMQ on Redis before BullMQ on PostgreSQL */
const TRACKS = LIBS.flatMap(({ id, name, trackName, label }) => {
    const after = enqueuesAfter(id);
    /** @type {Track} */
    const track = {
        id,
        dialect: 'postgres',
        label: `${label ?? name}${after ? '*' : ''}`,
        name: trackName ?? name,
        after,
    };

    if (id !== 'bullmq' || !hasRedis) {
        return [track];
    }

    return [{ id, dialect: 'redis', label: `BullMQ (Redis)${after ? '*' : ''}`, name: 'BullMQ on Redis', after }, track];
});

/**
 * @typedef {{ timing?: boolean, processes?: number, names?: number }} RunOptions timing: the run of phase B, one
 *     library at a time; processes: the workers of a schedule run; names: the names (lanes, queues, tasks…), 1000 by
 *     default
 */

/**
 * @param {Track} track
 * @param {string} workload
 * @param {RunOptions} [options]
 * @returns {Row | undefined} the track's run of the workload: with `names` names, or `processes` workers for
 *     schedules
 */
function runOf(track, workload, { timing = false, processes, names = 1000 } = {}) {
    return compare.perf.find((/** @type {Row} */ row) => row.library === track.id && row.workload === workload
        && rowDialect(row) === track.dialect && Boolean(row.timing) === timing
        && (processes === undefined ? row.names === names : row.processes === processes));
}

/**
 * @param {Track} track
 * @param {Row | undefined} row
 * @param {string} workload
 * @returns {Row} the row; a PostgreSQL track must have it
 */
function required(track, row, workload) {
    if (!row) {
        throw new Error(`bench/compare/results.json: no ${workload} run of ${track.id} on ${track.dialect}`);
    }

    return row;
}

// ---------------------------------------------------------------------------------------------------------------------
// Numbers

/**
 * @param {number[]} values
 * @returns {number} their sum
 */
function sum(values) {
    let total = 0;

    for (const value of values) {
        total += value;
    }

    return total;
}

/**
 * @param {number} n millions
 * @returns {string} 1 decimal, 2 below 0.1, none from 100, with a comma from 1000: 3,560
 */
function fixed(n) {
    if (n >= 100) {
        return Math.round(n).toLocaleString('en-US');
    }

    return n.toFixed(n < 0.1 ? 2 : 1);
}

/**
 * @param {number} n
 * @returns {string} 2 decimals below 10, 1 below 100, none above
 */
function precise(n) {
    if (n >= 100) {
        return n.toFixed(0);
    }

    return n.toFixed(n < 10 ? 2 : 1);
}

/**
 * @param {number} ratio
 * @returns {string} 1 decimal below 10, then 2 significant digits: 2.8, 27, 8,500
 */
function times(ratio) {
    if (ratio < 10) {
        return ratio.toFixed(1);
    }

    return Number(ratio.toPrecision(2)).toLocaleString('en-US');
}

/**
 * @param {number} n jobs per second
 * @returns {string} 3 significant digits from 100, with a comma: 66, 613, 12,400
 */
function rate(n) {
    return n < 100 ? n.toFixed(0) : Number(n.toPrecision(3)).toLocaleString('en-US');
}

/**
 * @param {string[]} values sorted
 * @param {string} [unit]
 * @returns {string} "a–b unit", or "a unit" when they are the same
 */
function range(values, unit = '') {
    const [first, last] = [values[0], values.at(-1)];

    return `${first === last ? first : `${first}–${last}`}${unit}`;
}

/**
 * @param {string} noun
 * @returns {string} "a" or "an", by its sound: "an AMD…", "an 11th Gen…"
 */
const article = noun => (/^(?:[aeiou]|8|11\D|18\D)/iu.test(noun) ? 'an' : 'a');

/**
 * @param {number[]} values
 * @returns {number[]} sorted, ascending
 */
const ascending = values => values.toSorted((a, b) => a - b);

/**
 * @param {string} iso
 * @returns {string} "14 November 2026", in UTC
 */
function day(iso) {
    const options = /** @type {const} */ ({ day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

    return new Date(iso).toLocaleDateString('en-GB', options);
}

// ---------------------------------------------------------------------------------------------------------------------
// Charts

/**
 * @typedef {object} Bar
 * @property {Track} track
 * @property {number[]} parts The stacked segments; none: a row with a note instead of a bar (another unit).
 * @property {string} value The text after the bar.
 * @property {string} alt The value in the alt text.
 */

/**
 * @typedef {object} Chart
 * @property {string} name The files: `<name>_light.svg`, `<name>_dark.svg`.
 * @property {string} title
 * @property {string} subtitle
 * @property {string[]} [legend] The series of the stacked parts.
 * @property {string} unit Of the axis.
 * @property {string} alt The start of the alt text, before the values.
 * @property {Bar[]} bars
 * @property {string} [note] The note of a `*` track, AFTER_NOTE by default.
 */

// Colors for the light page of GitHub and the site (#ffffff), and the dark page of the site (#21252b,
// docs/.vitepress/theme/custom.css): on GitHub's darker #0d1117, the dark chart is a card. The series pass the palette
// checks on both pages. The first series is the brand: #405e7f, and its dark-mode tint.
const THEMES = {
    light: {
        page: '#ffffff',
        text: '#1f2328',
        muted: '#59636e',
        grid: '#e1e0d9',
        axis: '#c3c2b7',
        series: ['#405e7f', '#eb6834', '#1baf7a'],
        // The other libraries' lines, next to sqlane's
        other: '#8c959f',
    },
    dark: {
        page: '#21252b',
        text: '#f0f6fc',
        muted: '#9198a1',
        grid: '#343a45',
        axis: '#4b5263',
        series: ['#798ea5', '#d95926', '#199e70'],
        other: '#7d8590',
    },
};

/** The palette index of each series, so a series has one color in every chart */
const SERIES = { Worker: 0, Workers: 0, Producer: 1, Database: 2 };

/** The width of the plot and its texts; the page adds PAD around it */
const W = 720;
/** The margin inside the page's background, which every SVG has: a viewer may ignore <picture> (npm shows the light) */
const PAD = 16;
/** The width of a character of 14 px text, on average: room for the labels, and the values after the bars */
const CHAR_W = 7.8;
/** Room for the longest label, "BullMQ (PostgreSQL)*" */
const LABEL_W = 166;
const X0 = LABEL_W + 8;
const ROW = 36;
const BAR = 18;
const SVG_NS = 'http://www.w3.org/2000/svg';
const FONT = `font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif"`;

/**
 * @param {string} text
 * @returns {string} for XML and HTML text and attributes: `&`, `<`, `>` and `"` escaped
 */
function escape(text) {
    return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

/**
 * @param {number} max
 * @returns {number[]} round axis ticks from 0 to at least max
 */
function ticks(max) {
    const raw = max / 4;
    const mag = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 2.5, 5, 10].map(m => m * mag).find(s => s >= raw) ?? 10 * mag;
    const out = [];

    for (let v = 0; v < max + step; v += step) {
        out.push(Math.round(v * 1000) / 1000);
    }

    return out;
}

/**
 * @param {number[]} values the totals of the bars
 * @returns {number} the end of the axis: past the largest, unless it dwarfs the others; its bar then stops at the edge
 */
function axisMax(values) {
    const [first, second] = ascending(values).toReversed();

    return second !== undefined && first > 4 * second ? second * 1.15 : first;
}

/**
 * A bar from x to x + w, square at its start, with a rounded end when `round` is set.
 * @param {{ x: number, y: number, w: number, color: string, round: boolean }} bar
 * @returns {string} an SVG element
 */
function barShape({ x, y, w, color, round }) {
    const width = Math.max(w, 2);
    const r = round ? Math.min(4, width / 2) : 0;

    if (r === 0) {
        return `<rect x="${x}" y="${y}" width="${width.toFixed(1)}" height="${BAR}" fill="${color}"/>`;
    }

    const e = x + width;
    const s = (e - r).toFixed(1);
    const arc = `A${r},${r} 0 0 1`;
    const d = `M${x},${y}H${s}${arc} ${e.toFixed(1)},${y + r}V${y + BAR - r}${arc} ${s},${y + BAR}H${x}Z`;

    return `<path d="${d}" fill="${color}"/>`;
}

/**
 * @param {Chart} chart
 * @returns {{ top: number, note: string, width: number, height: number }} where the plot starts, the note under it
 *     (empty: none), and the size of the SVG, which the <img> also states: the page keeps the chart's room before it
 *     loads, so a link to a heading below it lands there
 */
function frame({ legend, bars, note = AFTER_NOTE }) {
    const top = legend ? 90 : 68;
    const shown = bars.some(bar => bar.track.after) ? note : '';
    const height = top + (bars.length * ROW) + (shown ? 52 : 30) + (2 * PAD);

    return { top, note: shown, width: W + (2 * PAD), height };
}

/**
 * @param {Chart} chart
 * @param {keyof typeof THEMES} theme
 * @returns {string} the SVG document
 */
function svg(chart, theme) {
    const { title, subtitle, legend, bars, unit } = chart;
    const c = THEMES[theme];
    /**
     * @param {number} part
     * @returns {string} The color of the part's series.
     */
    const color = part => c.series[legend ? SERIES[/** @type {keyof typeof SERIES} */ (legend[part])] : 0];
    const drawn = bars.filter(bar => bar.parts.length);
    const tk = ticks(axisMax(drawn.map(bar => sum(bar.parts))));
    const end = /** @type {number} */ (tk.at(-1));
    // The plot ends where the longest value after a bar, and the unit after the last tick, still fit
    const room = Math.max(...drawn.map(bar => bar.value.length * CHAR_W), 22 + (unit.length * 6.5));
    const x1 = W - Math.ceil(room) - 12;
    const scale = (/** @type {number} */ v) => ((x1 - X0) * Math.min(v, end)) / end;
    const { top, note, width: pageW, height: pageH } = frame(chart);
    const plotH = bars.length * ROW;
    const out = [
        `<svg xmlns="${SVG_NS}" width="${pageW}" height="${pageH}" viewBox="0 0 ${pageW} ${pageH}" ${FONT} role="img" `
        + `aria-label="${escape(title)}">`,
        `<title>${escape(title)}</title>`,
        `<rect width="${pageW}" height="${pageH}" rx="6" fill="${c.page}"/>`,
        `<g transform="translate(${PAD} ${PAD})">`,
        `<text x="0" y="22" font-size="18" font-weight="600" fill="${c.text}">${escape(title)}</text>`,
        `<text x="0" y="46" font-size="14" fill="${c.muted}">${escape(subtitle)}</text>`,
    ];
    let lx = 0;

    for (const [i, name] of (legend ?? []).entries()) {
        out.push(
            `<rect x="${lx}" y="61" width="11" height="11" rx="2" fill="${color(i)}"/>`,
            `<text x="${lx + 16}" y="71" font-size="13" fill="${c.muted}">${escape(name)}</text>`,
        );
        lx += 16 + (name.length * 7.5) + 18;
    }

    for (const t of tk) {
        const x = (X0 + scale(t)).toFixed(1);

        out.push(
            `<line x1="${x}" y1="${top - 4}" x2="${x}" y2="${top + plotH}" stroke="${t === 0 ? c.axis : c.grid}"/>`,
            `<text x="${x}" y="${top + plotH + 19}" font-size="12" fill="${c.muted}" text-anchor="middle">`
            + `${t.toLocaleString('en-US')}</text>`,
        );
    }

    out.push(`<text x="${x1 + 22}" y="${top + plotH + 19}" font-size="12" fill="${c.muted}">${escape(unit)}</text>`);

    if (note) {
        out.push(`<text x="0" y="${top + plotH + 44}" font-size="13" fill="${c.muted}">${escape(note)}</text>`);
    }

    for (const [i, bar] of bars.entries()) {
        const y = top + (i * ROW) + ((ROW - BAR) / 2);
        const bold = bar.track.id === 'sqlane' ? ' font-weight="600"' : '';
        const label = `x="${LABEL_W}" y="${y + 14}" font-size="14" fill="${c.text}" text-anchor="end"${bold}`;

        out.push(`<text ${label}>${escape(bar.track.label)}</text>`);

        let x = X0;
        // The bar's total so far: a segment ends at the end of the axis, however far the total goes past it
        let total = 0;

        for (const [j, v] of bar.parts.entries()) {
            const more = bar.parts.slice(j + 1).some(part => part > 0);
            // Past the end, or at it with more to come
            const cut = total + v > end || (total + v === end && more);
            const w = cut ? scale(end) - scale(total) : scale(v);
            const last = !more || cut;

            total += v;

            // A segment of 0 draws nothing; one that starts at the end, after a cut, neither
            if (w <= 0) {
                if (cut) {
                    break;
                }

                continue;
            }

            // A 2px gap between stacked segments
            out.push(barShape({ x, y, w: last ? w : Math.max(w - 2, 1), color: color(j), round: last && !cut }));
            x += w;

            // A bar cut at the end of the axis: two slashes in the page color mark the break
            if (cut) {
                for (const dx of [16, 9]) {
                    const at = `M${(x - dx).toFixed(1)},${y + BAR + 2}l6,${-(BAR + 4)}`;

                    out.push(`<path d="${at}" stroke="${c.page}" stroke-width="2.5"/>`);
                }

                break;
            }
        }

        // A row without a bar: its value is a note, in another unit
        const ink = bar.parts.length ? c.text : c.muted;
        const vx = (bar.parts.length ? Math.max(x, X0 + 2) + 6 : X0).toFixed(1);

        out.push(`<text x="${vx}" y="${y + 14}" font-size="14" fill="${ink}"${bold}>${escape(bar.value)}</text>`);
    }

    out.push('</g>', '</svg>');

    return `${out.join('\n')}\n`;
}

/**
 * @param {Chart} chart
 * @returns {string} its alt text, escaped for an HTML attribute
 */
function altText({ alt, bars }) {
    const values = bars.map(bar => `${bar.track.name} ${bar.alt}${bar.track.after ? ' (after the commit)' : ''}`);

    return escape(`${alt}: ${values.join(', ')}`);
}

/**
 * @param {Chart} chart
 * @returns {string} the <picture> of the chart, light and dark
 */
function picture(chart) {
    const { width, height } = frame(chart);

    return [
        '<picture>',
        `  <source media="(prefers-color-scheme: dark)" srcset="${RAW}/${chart.name}_dark.svg">`,
        `  <img alt="${altText(chart)}" width="${width}" height="${height}" src="${RAW}/${chart.name}_light.svg">`,
        '</picture>',
    ].join('\n');
}

const pg = `PostgreSQL ${container.postgresMajor}`;

/**
 * @param {any} machine a part of `machines`
 * @returns {string} "1 ms round trip", or "no network delay" without netem
 */
function roundTrip(machine) {
    return machine?.latency ? `${machine.latency.roundTripMs} ms round trip` : 'no network delay';
}

const jobsTrip = roundTrip(compare.machines.perf);
const cronTrip = roundTrip(compare.machines.cron);
const throughputTrip = roundTrip(compare.machines.throughput);
const mega = (/** @type {number} */ n) => n / 1e6;
const kilo = (/** @type {number} */ n) => n / 1e3;

/**
 * @param {string} workload
 * @param {(track: Track, row: Row) => Omit<Bar, 'track'>} bar
 * @param {RunOptions} [options]
 * @returns {Bar[]} a bar per track: every library on PostgreSQL, BullMQ on Redis when the run has it
 */
function barsOf(workload, bar, options) {
    return TRACKS.flatMap((track) => {
        const row = runOf(track, workload, options);

        if (track.dialect !== 'postgres' && !row) {
            return [];
        }

        return [{ track, ...bar(track, required(track, row, workload)) }];
    });
}

/** @type {Chart} */
const cpuChart = {
    name: 'perf_cpu_per_job',
    title: 'CPU instructions per job, steady load',
    subtitle: `${pg}, ${jobsTrip}, 20 jobs/s over 1000 names.`,
    legend: ['Worker', 'Producer', 'Database'],
    unit: 'M instr.',
    alt: `CPU instructions per job at steady load on PostgreSQL with a ${jobsTrip}`,
    bars: barsOf('steady', (_, row) => {
        const parts = [row.worker, row.producer, row.db].map(p => mega(p.instructions) / row.completed);

        return { parts, value: `${fixed(sum(parts))} M`, alt: `${fixed(sum(parts))} M` };
    }),
};

/** @type {Chart} */
const statementsChart = {
    name: 'perf_statements',
    title: 'SQL statements per job, steady load',
    subtitle: `${pg}, each statement a ${jobsTrip}; without the business INSERT.`,
    unit: 'statements',
    alt: `SQL statements per job at steady load on PostgreSQL, each statement a ${jobsTrip}, without the business `
        + 'INSERT',
    bars: barsOf('steady', (track, row) => {
        // Redis commands aren't statements: no bar on the same axis, the number as a note. Nor round trips: most run
        // inside its Lua scripts, whose calls are the EVALSHAs
        if (track.dialect === 'redis') {
            const commands = Math.round(row.redisCommands / row.completed);
            const evalsha = row.redisByCommand?.evalsha;
            const scripts = evalsha ? `${Math.round(evalsha / row.completed)} Lua script calls` : 'Lua scripts';

            return {
                parts: [],
                value: `${commands} Redis commands, most inside ${scripts}: another unit`,
                alt: `${commands} Redis commands, most inside ${scripts}${evalsha ? ' (EVALSHA)' : ''}`,
            };
        }

        const statements = row.queueStatements / row.completed;

        return { parts: [statements], value: statements.toFixed(1), alt: statements.toFixed(1) };
    }),
};

/** @type {Chart} */
const idleChart = {
    name: 'perf_idle',
    title: 'CPU instructions per second, idle',
    subtitle: `${pg}, 1000 names, no jobs${TRACKS.some(track => coreShare(runOf(track, 'idle')) !== undefined)
        ? `; %: CPU time ${coreOf(compare.machines.perf)}`
        : ''}.`,
    legend: ['Worker', 'Producer', 'Database'],
    unit: 'M/s',
    alt: 'Worker, producer and database instructions per second while idle with 1000 names on PostgreSQL',
    bars: barsOf('idle', (_, row) => {
        // A library whose names share the worker's slots: no run, no bar
        if (row.disqualified) {
            return { parts: [], value: 'disqualified: one name can take every slot', alt: 'disqualified' };
        }

        // On Redis, the database is Redis and the PostgreSQL of the business table
        const parts = [row.worker, row.producer, row.db].map(p => mega(p.instructions) / row.seconds);
        const total = fixed(sum(parts));
        const share = coreShare(row);
        const core = share === undefined ? '' : ` · ${ofCore(share)}`;

        return {
            parts,
            value: `${total} M/s${core}`,
            alt: `${total} M/s${share === undefined ? '' : ` (${ofCore(share)} of one core)`}: worker ${fixed(parts[0])}, `
                + `producer ${fixed(parts[1])}, database ${fixed(parts[2])}`,
        };
    }),
};

/** @type {Chart} */
const latencyChart = {
    name: 'perf_latency',
    title: 'From enqueue to handler start, median',
    subtitle: `${pg}, ${jobsTrip}, steady load, one library at a time.`,
    unit: 'ms',
    alt: `Time from enqueue to handler start on PostgreSQL with a ${jobsTrip}, one library at a time, p50 and p99`,
    bars: barsOf('steady', (_, row) => ({
        parts: [row.latencyP50Ms],
        value: `${row.latencyP50Ms} ms · p99 ${row.latencyP99Ms} ms`,
        alt: `${row.latencyP50Ms} ms, p99 ${row.latencyP99Ms} ms`,
    }), { timing: true }),
};

/** @type {Chart} */
const cronChart = {
    name: 'perf_cron',
    title: 'CPU instructions per fired schedule slot, 3 workers',
    subtitle: `${pg}, ${cronTrip}, 1000 schedules due every minute.`,
    legend: ['Workers', 'Database'],
    unit: 'M instr.',
    alt: 'CPU instructions per fired slot of 1000 schedules due every minute, 3 worker processes, on PostgreSQL '
        + `with a ${cronTrip}`,
    bars: barsOf('cron-fire', (_, row) => {
        // The CPU window holds one slot of each schedule per minute
        const slots = (row.schedules * row.seconds) / 60;
        const parts = [row.worker, row.db].map(p => mega(p.instructions) / slots);

        return { parts, value: `${fixed(sum(parts))} M`, alt: `${fixed(sum(parts))} M` };
    }, { processes: 3 }),
};

/** The throughput's rows, when the results have them (`--only throughput`, or a default run) */
const throughputRows = compare.perf.filter((/** @type {Row} */ row) => row.workload === 'throughput');
/** The backlog of the throughput runs: the same in each */
const backlogs = [...new Set(throughputRows.map((/** @type {Row} */ row) => row.backlog))];

if (backlogs.length > 1) {
    throw new Error(`bench/compare/results.json: throughput runs with backlogs of ${backlogs.join(', ')} jobs: run `
        + 'them again with one');
}

const [backlog] = backlogs;

/** @type {Chart | null} Higher is better */
const throughputChart = throughputRows.length
    ? {
            name: 'perf_throughput',
            title: 'Jobs per second, one worker',
            subtitle: `${pg}, ${throughputTrip}, a backlog of ${backlog.toLocaleString('en-US')} jobs of one name, `
                + '8 slots.',
            unit: 'jobs/s',
            alt: 'Jobs per second of one worker with 8 slots, empty handlers, a backlog of '
                + `${backlog.toLocaleString('en-US')} jobs of one name, on PostgreSQL, ${throughputTrip}`,
            bars: barsOf('throughput', (_, row) => ({
                parts: [row.jobsPerSecond],
                // The backlog ran out before the end of the window: at least this many
                value: `${row.drained ? '≥ ' : ''}${rate(row.jobsPerSecond)} jobs/s`,
                alt: `${row.drained ? 'at least ' : ''}${rate(row.jobsPerSecond)}`,
            }), { names: 1 }),
        }
    : null;

/**
 * @param {number} n milliseconds
 * @returns {string} 1 decimal below 10, none from 10
 */
const ms = n => n.toFixed(n < 10 ? 1 : 0);

/** The rows of phase B have the time of each enqueue call (perf.mjs notes it): sqlane's at least */
const enqueueMeasured = typeof runOf(TRACKS[0], 'steady', { timing: true })?.enqueueP50Ms === 'number';

/** @type {Chart | null} The time that an enqueue call takes: in the caller's transaction, or after it (`*`) */
const enqueueChart = enqueueMeasured
    ? {
            name: 'perf_enqueue',
            title: 'Time an enqueue adds to your transaction, median',
            subtitle: `${pg}, ${jobsTrip}, steady load, one library at a time.`,
            unit: 'ms',
            alt: `Time of one enqueue call in the caller's transaction on PostgreSQL with a ${jobsTrip}, one library at `
                + 'a time, p50 and p99',
            note: '*: enqueue after the COMMIT, on its own connection: this time is not inside the caller\'s '
                + 'transaction.',
            bars: barsOf('steady', (_, row) => (typeof row.enqueueP50Ms === 'number'
                ? {
                        parts: [row.enqueueP50Ms],
                        value: `${ms(row.enqueueP50Ms)} ms · p99 ${ms(row.enqueueP99Ms)} ms`,
                        alt: `${ms(row.enqueueP50Ms)} ms, p99 ${ms(row.enqueueP99Ms)} ms`,
                    }
                : { parts: [], value: 'not measured', alt: 'not measured' }), { timing: true }),
        }
    : null;

const CHARTS = [
    cpuChart, statementsChart, idleChart, latencyChart, cronChart, ...throughputChart ? [throughputChart] : [],
    ...enqueueChart ? [enqueueChart] : [],
];

// ---------------------------------------------------------------------------------------------------------------------
// Plots: lines, rows of dots and small multiples, for the parts that a bar per library cannot show

/** @typedef {typeof THEMES.light} Theme */

/**
 * @typedef {object} Plot
 * @property {string} name The files: `<name>_light.svg`, `<name>_dark.svg`.
 * @property {string} title
 * @property {string} subtitle
 * @property {string} alt The whole alt text.
 * @property {number} height Below PLOT_Y.
 * @property {(c: Theme) => string[]} draw Its elements, from PLOT_Y down.
 */

/**
 * @param {Track} track
 * @returns {string} its label in a plot: without the `*` of an enqueue after the COMMIT, which no plot is about
 */
const plain = track => track.label.replace(/\*$/u, '');

/** @type {(value: number | null) => string} a latency in ms, with thousands separators */
const latencyMs = value => (value === null ? '—' : Math.round(value).toLocaleString('en-US'));

/** @type {(seconds: number) => string} "5 min", or "10 s" below a minute */
const span = seconds => (seconds < 60 ? `${seconds} s` : `${Math.round(seconds / 60)} min`);

/**
 * @param {Row | undefined} row
 * @param {string} field
 * @returns {boolean} the row has the number
 */
const has = (row, field) => typeof row?.[field] === 'number';

/**
 * @param {Row} row
 * @param {string[]} roles
 * @returns {number} the bytes that the processes sent to the lane's servers and received from them
 */
const networkBytes = (row, roles) => sum(roles.map(role => (row[`${role}SentBytes`] ?? 0)
    + (row[`${role}ReceivedBytes`] ?? 0)));

/** @type {(n: number) => string} kB per second in Mbit/s */
const mbits = n => (n * 8 / 1000).toFixed(1);

/** Where a plot starts: under the title and the subtitle */
const PLOT_Y = 60;
/** A line of a plot's note: 13 px text in the plot's width */
const NOTE_CHARS = 100;

/**
 * @param {number} value
 * @returns {string} a coordinate, at most one decimal
 */
const px = value => String(Math.round(value * 10) / 10);

/**
 * @param {number} x
 * @param {number} y
 * @param {string} content
 * @param {string} attributes such as ` font-size="12" fill="…"`
 * @returns {string} an SVG <text>
 */
const svgText = (x, y, content, attributes) => `<text x="${px(x)}" y="${px(y)}"${attributes}>${escape(content)}</text>`;

/**
 * @param {number} value a power of ten
 * @returns {string} "100", "10k", "1M"
 */
function short(value) {
    if (value >= 1e6) {
        return `${value / 1e6}M`;
    }

    return value >= 1e3 ? `${value / 1e3}k` : String(value);
}

/**
 * @param {number[]} values all positive
 * @param {number} [every] a tick every this many decades
 * @returns {{ ticks: number[], at: (value: number, from: number, to: number) => number }} the decades around the
 *     values, and the place of a value between two coordinates
 */
function logAxis(values, every = 1) {
    // log10 of 0 or less: no decade to start from, and the ticks' loop would never end
    if (values.some(value => !(value > 0) || !Number.isFinite(value))) {
        throw new Error(`a log axis takes positive values, not ${values.find(value => !(value > 0) || !Number.isFinite(value))}`);
    }

    const low = Math.floor(Math.log10(Math.min(...values)) / every) * every;
    const high = Math.max(Math.ceil(Math.log10(Math.max(...values)) / every) * every, low + every);
    const marks = [];

    for (let exponent = low; exponent <= high; exponent += every) {
        marks.push(10 ** exponent);
    }

    return { ticks: marks, at: (value, from, to) => from + ((to - from) * (Math.log10(value) - low) / (high - low)) };
}

/**
 * @param {number[]} values all 0 or more
 * @returns {{ ticks: number[], at: (value: number, from: number, to: number) => number }} round ticks from 0, and the
 *     place of a value between two coordinates
 */
function linearAxis(values) {
    const all = ticks(Math.max(...values));
    const end = /** @type {number} */ (all.at(-1));

    return { ticks: all, at: (value, from, to) => from + ((to - from) * value / end) };
}

/**
 * @param {number[]} ys the wanted places of labels
 * @param {number} gap the least room between two
 * @param {number} min
 * @param {number} max
 * @returns {number[]} the places, in the same order, moved apart as little as the gap needs, within min and max
 */
function separate(ys, gap, min, max) {
    const order = ys.map((y, index) => ({ y: Math.min(Math.max(y, min), max), index })).toSorted((a, b) => a.y - b.y);

    for (let k = 1; k < order.length; k++) {
        order[k].y = Math.max(order[k].y, order[k - 1].y + gap);
    }

    for (let k = order.length - 1; k >= 0; k--) {
        order[k].y = Math.min(order[k].y, k === order.length - 1 ? max : order[k + 1].y - gap);
    }

    // More labels than room: they overlap at the top rather than run into the titles
    for (const entry of order) {
        entry.y = Math.max(entry.y, min);
    }

    const out = ys.map(() => 0);

    for (const { y, index } of order) {
        out[index] = y;
    }

    return out;
}

/**
 * @param {string} note
 * @returns {string[]} its lines, at most NOTE_CHARS each
 */
function noteLines(note) {
    const lines = [''];

    for (const word of note.split(' ')) {
        const line = /** @type {string} */ (lines.at(-1));

        if (line && line.length + 1 + word.length > NOTE_CHARS) {
            lines.push(word);
        } else {
            lines[lines.length - 1] = line ? `${line} ${word}` : word;
        }
    }

    return note ? lines : [];
}

/**
 * @param {Plot} plot
 * @param {keyof typeof THEMES} theme
 * @returns {string} the SVG document, with the page and the titles of the bar charts
 */
function plotSvg(plot, theme) {
    const c = THEMES[theme];
    const [pageW, pageH] = [W + (2 * PAD), PLOT_Y + plot.height + (2 * PAD)];

    return `${[
        `<svg xmlns="${SVG_NS}" width="${pageW}" height="${pageH}" viewBox="0 0 ${pageW} ${pageH}" ${FONT} role="img" `
        + `aria-label="${escape(plot.title)}">`,
        `<title>${escape(plot.title)}</title>`,
        `<rect width="${pageW}" height="${pageH}" rx="6" fill="${c.page}"/>`,
        `<g transform="translate(${PAD} ${PAD})">`,
        `<text x="0" y="22" font-size="18" font-weight="600" fill="${c.text}">${escape(plot.title)}</text>`,
        `<text x="0" y="46" font-size="14" fill="${c.muted}">${escape(plot.subtitle)}</text>`,
        ...plot.draw(c),
        '</g>',
        '</svg>',
    ].join('\n')}\n`;
}

/**
 * @param {Plot} plot
 * @returns {string} the <picture> of the plot, light and dark
 */
function plotPicture(plot) {
    const [width, height] = [W + (2 * PAD), PLOT_Y + plot.height + (2 * PAD)];

    return [
        '<picture>',
        `  <source media="(prefers-color-scheme: dark)" srcset="${RAW}/${plot.name}_dark.svg">`,
        `  <img alt="${escape(plot.alt)}" width="${width}" height="${height}" src="${RAW}/${plot.name}_light.svg">`,
        '</picture>',
    ].join('\n');
}

/**
 * @typedef {object} Line
 * @property {Track} track
 * @property {(number | undefined)[]} values One per x; none: no point there.
 * @property {string} value After its label, at its last point.
 * @property {(Row | undefined)[]} [rows] Its rows, one per x.
 * @property {number} [off] The x where it leaves the plot: a dashed rise from its last point to a × above the top
 *     tick, and its label at the top of the labels.
 */

/**
 * A line per library over a few x values, evenly apart, each labeled right of the last x, at the height of its last
 * point: sqlane's in the brand color, the others' in gray.
 * @param {{ name: string, title: string, subtitle: string, alt: string, xs: string[], xTitle: string, unit: string,
 *     log: boolean, lines: Line[], note?: string }} options
 * @returns {Plot | null} null without anything to draw
 */
function linePlot({ name, title, subtitle, alt, xs, xTitle, unit, log, lines, note = '' }) {
    if (!lines.length || xs.length < 2) {
        return null;
    }

    const top = 24;
    const plotH = 300;
    const left = 64;
    const labels = lines.map(line => `${plain(line.track)} ${line.value}`);
    const right = W - Math.ceil(Math.max(...labels.map(label => label.length)) * 7.4) - 14;
    const notes = noteLines(note);
    const values = lines.flatMap(line => line.values.filter(value => value !== undefined));
    const axis = log ? logAxis(/** @type {number[]} */ (values)) : linearAxis(/** @type {number[]} */ (values));
    const [y0, y1] = [PLOT_Y + top, PLOT_Y + top + plotH];
    const xAt = (/** @type {number} */ index) => left + 16 + ((right - left - 32) * index / (xs.length - 1));
    const yAt = (/** @type {number} */ value) => axis.at(value, y1, y0);
    // Where a line that left the plot ends: above the top tick, which it didn't reach
    const above = y0 - 14;

    return {
        name, title, subtitle, alt, height: top + plotH + 48 + (notes.length * 18),
        draw: (c) => {
            const out = [svgText(0, PLOT_Y + 10, unit, ` font-size="12" fill="${c.muted}"`)];

            for (const tick of axis.ticks) {
                const y = px(yAt(tick));

                out.push(
                    `<line x1="${left}" y1="${y}" x2="${px(right)}" y2="${y}" stroke="${tick === axis.ticks[0] ? c.axis : c.grid}"/>`,
                    svgText(left - 8, yAt(tick) + 4, log ? short(tick) : tick.toLocaleString('en-US'),
                        ` font-size="12" fill="${c.muted}" text-anchor="end"`),
                );
            }

            for (const [index, x] of xs.entries()) {
                out.push(svgText(xAt(index), y1 + 19, x, ` font-size="12" fill="${c.muted}" text-anchor="middle"`));
            }

            out.push(svgText((left + right) / 2, y1 + 40, xTitle, ` font-size="13" fill="${c.muted}" text-anchor="middle"`));

            for (const [index, line] of notes.entries()) {
                out.push(svgText(0, y1 + 62 + (index * 18), line, ` font-size="13" fill="${c.muted}"`));
            }

            // sqlane last: on top of the others
            const order = lines.toSorted((a, b) => Number(a.track.id === 'sqlane') - Number(b.track.id === 'sqlane'));

            for (const line of order) {
                const ours = line.track.id === 'sqlane';
                const color = ours ? c.series[0] : c.other;
                const points = line.values.flatMap((value, index) => (value === undefined
                    ? []
                    : [`${px(xAt(index))},${px(yAt(value))}`]));
                // A missing x breaks the line: no segment across it
                /** @type {string[][]} */
                const runs = [[]];

                for (const [index, value] of line.values.entries()) {
                    if (value === undefined) {
                        runs.push([]);
                    } else {
                        /** @type {string[]} */ (runs.at(-1)).push(`${px(xAt(index))},${px(yAt(value))}`);
                    }
                }

                for (const run of runs.filter(segment => segment.length > 1)) {
                    out.push(`<polyline points="${run.join(' ')}" fill="none" stroke="${color}" `
                        + `stroke-width="${ours ? 3 : 1.5}" stroke-linejoin="round"/>`);
                }

                for (const point of points) {
                    const [x, y] = point.split(',');

                    out.push(`<circle cx="${x}" cy="${y}" r="${ours ? 4 : 3}" fill="${color}"/>`);
                }

                if (line.off !== undefined) {
                    const last = /** @type {number} */ (line.values.findLast(value => value !== undefined));
                    const from = line.values.findLastIndex(value => value !== undefined);

                    out.push(
                        `<line x1="${px(xAt(from))}" y1="${px(yAt(last))}" x2="${px(xAt(line.off))}" y2="${above}" `
                        + `stroke="${color}" stroke-width="1.5" stroke-dasharray="4 3"/>`,
                        `<path d="M${px(xAt(line.off) - 4)},${above - 4}l8,8m0,-8l-8,8" stroke="${color}" stroke-width="2"/>`,
                    );
                }
            }

            // The labels right of the last x, apart: each at the height of its line's last point, or at the top when it
            // left the plot; of those, the one that left at the last x on top, next to its ×
            const ys = separate(lines.map(line => (line.off === undefined
                ? yAt(/** @type {number} */ (line.values.findLast(value => value !== undefined)))
                : above + ((xs.length - 1 - line.off) / xs.length))), 15,
            lines.some(line => line.off !== undefined) ? above : y0, y1);

            for (const [index, line] of lines.entries()) {
                const ours = line.track.id === 'sqlane';
                const style = ours ? ` font-weight="600" fill="${c.series[0]}"` : ` fill="${c.text}"`;

                const end = line.values.findLastIndex(value => value !== undefined);

                // A line that stops before the last x, still in the plot: a dotted lead from its end to its label
                if (line.off === undefined && end < xs.length - 1) {
                    out.push(`<line x1="${px(xAt(end) + 6)}" y1="${px(yAt(/** @type {number} */ (line.values[end])))}" `
                        + `x2="${px(xAt(xs.length - 1) + 4)}" y2="${px(ys[index])}" stroke="${c.other}" stroke-dasharray="1 3"/>`);
                }

                out.push(svgText(xAt(xs.length - 1) + 10, ys[index] + 4, labels[index], ` font-size="13"${style}`));
            }

            return out;
        },
    };
}

/**
 * @typedef {object} DotRow
 * @property {Track} track
 * @property {{ value: number, hollow?: boolean }[]} dots None: a row with a note instead.
 * @property {string} value After the last dot, or the note.
 */

/**
 * A row per library with one dot, or two joined (a before and an after), on a shared axis.
 * @param {{ name: string, title: string, subtitle: string, alt: string, rows: DotRow[], log: boolean, unit: string,
 *     legend?: { name: string, hollow: boolean }[], note?: string, extent?: number[],
 *     marks?: { value: number, label: string }[] }} options The axis spans the dots, `extent` and `marks`: dashed
 *     lines across the rows, each labeled above them.
 * @returns {Plot | null} null without anything to draw
 */
function dotPlot({ name, title, subtitle, alt, rows, log, unit, legend, note = '', extent = [], marks = [] }) {
    if (!rows.some(row => row.dots.length)) {
        return null;
    }

    const top = legend || marks.length ? 34 : 8;
    const plotH = rows.length * ROW;
    const notes = noteLines(note);
    const values = [
        ...extent, ...marks.map(mark => mark.value), ...rows.flatMap(row => row.dots.map(dot => dot.value)),
    ];
    const axis = log ? logAxis(values) : linearAxis(values);
    const room = Math.max(...rows.map(row => row.value.length * CHAR_W), 22 + (unit.length * 6.5));
    const x1 = W - Math.ceil(room) - 18;
    const xAt = (/** @type {number} */ value) => axis.at(value, X0 + 8, x1);
    const y0 = PLOT_Y + top;

    return {
        name, title, subtitle, alt, height: top + plotH + 30 + (notes.length * 18),
        draw: (c) => {
            const out = [];
            let lx = 0;

            for (const entry of legend ?? []) {
                out.push(
                    `<circle cx="${lx + 6}" cy="${PLOT_Y + 10}" r="5" fill="${entry.hollow ? c.page : c.series[0]}" `
                    + `stroke="${c.series[0]}" stroke-width="2"/>`,
                    svgText(lx + 16, PLOT_Y + 15, entry.name, ` font-size="13" fill="${c.muted}"`),
                );
                lx += 16 + (entry.name.length * 7.5) + 18;
            }

            for (const tick of axis.ticks) {
                const x = px(xAt(tick));

                out.push(
                    `<line x1="${x}" y1="${y0 - 4}" x2="${x}" y2="${y0 + plotH}" stroke="${tick === axis.ticks[0] && !log ? c.axis : c.grid}"/>`,
                    svgText(xAt(tick), y0 + plotH + 19, log ? short(tick) : tick.toLocaleString('en-US'),
                        ` font-size="12" fill="${c.muted}" text-anchor="middle"`),
                );
            }

            out.push(svgText(x1 + 22, y0 + plotH + 19, unit, ` font-size="12" fill="${c.muted}"`));

            // The first mark's label left of its line, the others' right of theirs: two marks a decade apart don't meet
            for (const [index, mark] of marks.entries()) {
                const x = xAt(mark.value);

                out.push(
                    `<line x1="${px(x)}" y1="${y0 - 4}" x2="${px(x)}" y2="${y0 + plotH}" stroke="${c.muted}" stroke-dasharray="4 3"/>`,
                    svgText(index ? x + 4 : x - 4, PLOT_Y + 15, mark.label,
                        ` font-size="12" fill="${c.muted}" text-anchor="${index ? 'start' : 'end'}"`),
                );
            }

            for (const [index, line] of notes.entries()) {
                out.push(svgText(0, y0 + plotH + 44 + (index * 18), line, ` font-size="13" fill="${c.muted}"`));
            }

            for (const [index, row] of rows.entries()) {
                const y = y0 + (index * ROW) + (ROW / 2);
                const bold = row.track.id === 'sqlane' ? ' font-weight="600"' : '';
                const xs = row.dots.map(dot => xAt(dot.value));

                out.push(svgText(LABEL_W, y + 5, plain(row.track), ` font-size="14" fill="${c.text}" text-anchor="end"${bold}`));

                if (xs.length > 1) {
                    out.push(`<line x1="${px(Math.min(...xs))}" y1="${px(y)}" x2="${px(Math.max(...xs))}" y2="${px(y)}" `
                        + `stroke="${c.series[0]}" stroke-width="2"/>`);
                }

                for (const [k, dot] of row.dots.entries()) {
                    out.push(`<circle cx="${px(xs[k])}" cy="${px(y)}" r="6" fill="${dot.hollow ? c.page : c.series[0]}" `
                        + `stroke="${c.series[0]}" stroke-width="2"/>`);
                }

                // A note: clear of the axis's first line
                const vx = xs.length ? Math.max(...xs) + 14 : X0 + 16;

                // A note crosses the grid: a halo in the page color keeps it legible
                const halo = ` stroke="${c.page}" stroke-width="4" paint-order="stroke"`;
                const ink = xs.length ? ` fill="${c.text}"` : ` fill="${c.muted}"${halo}`;

                // Over a mark's dashed line: a box in the page color under the value
                if (marks.length && xs.length) {
                    out.push(`<rect x="${px(vx - 3)}" y="${px(y - 9)}" width="${px((row.value.length * CHAR_W) + 6)}" `
                        + `height="18" fill="${c.page}"/>`);
                }

                out.push(svgText(vx, y + 5, row.value, ` font-size="14"${ink}${bold}`));
            }

            return out;
        },
    };
}

/**
 * @typedef {object} Panel
 * @property {Track} track
 * @property {number[][]} points [x, y]
 * @property {string} value In its header, at the right: its last.
 */

/**
 * A small plot per library, three in a row, on shared axes.
 * @param {{ name: string, title: string, subtitle: string, alt: string, panels: Panel[], xEnd: number,
 *     xUnit: string, unit: string, log: boolean }} options
 * @returns {Plot | null} null without anything to draw
 */
function panelsPlot({ name, title, subtitle, alt, panels, xEnd, xUnit, unit, log }) {
    if (!panels.length) {
        return null;
    }

    const columns = 3;
    const [left, gap, header, plotH, below] = [40, 20, 22, 80, 26];
    const width = (W - left - ((columns - 1) * gap)) / columns;
    const rowH = header + plotH + below;
    const rows = Math.ceil(panels.length / columns);
    const values = panels.flatMap(panel => panel.points.map(point => point[1]));
    const axis = log ? logAxis(values, 3) : linearAxis(values);
    const xTicks = [0, xEnd / 2, xEnd];

    return {
        name, title, subtitle, alt, height: 20 + (rows * rowH),
        draw: (c) => {
            const out = [svgText(0, PLOT_Y + 10, unit, ` font-size="12" fill="${c.muted}"`)];

            for (const [index, panel] of panels.entries()) {
                const [column, row] = [index % columns, Math.floor(index / columns)];
                const x0 = left + (column * (width + gap));
                const y0 = PLOT_Y + 20 + (row * rowH) + header;
                const xAt = (/** @type {number} */ x) => x0 + ((width - 4) * x / xEnd);
                const yAt = (/** @type {number} */ y) => axis.at(y, y0 + plotH, y0);
                const ours = panel.track.id === 'sqlane';

                out.push(
                    svgText(x0, y0 - 8, plain(panel.track), ` font-size="13" fill="${c.text}"${ours ? ' font-weight="600"' : ''}`),
                    svgText(x0 + width, y0 - 8, panel.value, ` font-size="12" fill="${c.muted}" text-anchor="end"`),
                );

                for (const tick of axis.ticks) {
                    const y = px(yAt(tick));

                    out.push(`<line x1="${px(x0)}" y1="${y}" x2="${px(x0 + width)}" y2="${y}" `
                        + `stroke="${tick === axis.ticks[0] ? c.axis : c.grid}"/>`);

                    if (column === 0) {
                        out.push(svgText(x0 - 6, yAt(tick) + 4, log ? short(tick) : tick.toLocaleString('en-US'),
                            ` font-size="11" fill="${c.muted}" text-anchor="end"`));
                    }
                }

                for (const tick of xTicks) {
                    let anchor = tick === 0 ? 'start' : 'middle';

                    if (tick === xEnd) {
                        anchor = 'end';
                    }

                    out.push(svgText(xAt(tick), y0 + plotH + 15, `${tick}${tick === xEnd ? ` ${xUnit}` : ''}`,
                        ` font-size="11" fill="${c.muted}" text-anchor="${anchor}"`));
                }

                const color = ours ? c.series[0] : c.other;
                const points = panel.points.map(([x, y]) => `${px(xAt(x))},${px(yAt(y))}`);

                out.push(`<polyline points="${points.join(' ')}" fill="none" stroke="${color}" stroke-width="2" `
                    + 'stroke-linejoin="round"/>');

                const last = points.at(-1)?.split(',');

                if (last) {
                    out.push(`<circle cx="${last[0]}" cy="${last[1]}" r="3" fill="${color}"/>`);
                }
            }

            return out;
        },
    };
}

/**
 * The workers: jobs per second of 1 to 8 worker processes, a line per library.
 * @returns {Plot | null} null before run.mjs measured them
 */
function workersPlot() {
    const setup = compare.machines.workers;

    if (!setup) {
        return null;
    }

    const counts = /** @type {number[]} */ (setup.counts);
    const lines = TRACKS.flatMap((track) => {
        const rows = counts.map(processes => runOf(track, 'workers', { processes }));
        const last = rows.findLast(Boolean);

        if (!last) {
            return [];
        }

        return [{ track, rows, values: rows.map(row => row?.jobsPerSecond),
            value: `${rate(last.jobsPerSecond)}${last.drained ? '+' : ''}/s` }];
    });

    return linePlot({
        name: 'perf_workers',
        title: `Jobs per second, ${counts[0]} to ${counts.at(-1)} worker processes`,
        subtitle: `${pg}, one backlog of ${setup.backlog.toLocaleString('en-US')} jobs, ${setup.concurrency} slots per `
            + 'worker, each library alone.',
        alt: `Jobs per second of ${counts.join(', ')} worker processes on one backlog: ${lines.map(line => `${line.track.name} `
            + `${line.rows.map(row => (row ? `${rate(row.jobsPerSecond)}${row.drained ? '+' : ''}` : '—')).join(' → ')}`)
            .join(', ')}`,
        xs: counts.map(String), xTitle: `Worker processes${counts.every((count, index) => !index || count === 2 * counts[index - 1])
            ? ' (each twice the one before)'
            : ''}`, unit: 'jobs/s', log: false, lines,
    });
}

/**
 * @param {Row | undefined} row of the idle
 * @returns {number | undefined} the millions of instructions per second of its processes; none when not run
 */
function idlePerSecond(row) {
    return !row || row.disqualified || row.skipped
        ? undefined
        : (sum(['worker', 'producer', 'db'].map(role => instructionsOf(row[role]) ?? 0)) / row.seconds / 1e6) || undefined;
}

/**
 * Idle at each count of names: the instructions per second of all the processes, a line per library.
 * @returns {Plot | null} null before run.mjs measured them
 */
function namesPlot() {
    const counts = /** @type {number[] | undefined} */ (compare.machines.names?.counts);

    if (!counts) {
        return null;
    }

    const all = ascending([...counts, 1000]);
    /** @type {Line[]} */
    const lines = [];
    /** @type {string[][]} */
    const [stopped, disqualified] = [[], []];
    /** @type {number[]} the shares of one core at each line's end */
    const shares = [];

    for (const track of TRACKS) {
        const rows = all.map(names => runOf(track, 'idle', { names }));
        const values = rows.map(idlePerSecond);
        const end = values.findLastIndex(value => value !== undefined);

        if (end === -1) {
            disqualified.push(track.name);
            continue;
        }

        const share = coreShare(rows[end]);

        lines.push({ track, rows, values, value: `${fixed(/** @type {number} */ (values[end]))} M/s${
            share === undefined ? '' : ` · ${ofCore(share)}`}` });

        if (share !== undefined) {
            shares.push(share);
        }

        if (values.at(-1) === undefined) {
            stopped.push(track.name);
        }
    }

    /**
     * @param {Line} line
     * @returns {string} for the alt text: its share of one core at its last count, when measured
     */
    const coreAtEnd = (line) => {
        const end = line.values.findLastIndex(value => value !== undefined);
        const share = coreShare(line.rows?.[end]);

        return share === undefined
            ? ''
            : ` (${ofCore(share)} of one core at ${all[end].toLocaleString('en-US')} names)`;
    };
    const most = /** @type {number} */ (all.at(-1)).toLocaleString('en-US');
    const above100 = shares.some(share => share > 100) ? '; above 100%, more than one core' : '';
    const left = [
        ...shares.length ? [`%: CPU time ${coreOf(compare.machines.names)}${above100}.`] : [],
        ...stopped.length ? [`Not run at ${most} names (too many connections): ${stopped.join(', ')}.`] : [],
        ...disqualified.length ? [`Disqualified: ${disqualified.join(', ')}.`] : [],
    ];

    return linePlot({
        name: 'perf_idle_names',
        title: 'Idle: CPU instructions per second, by the number of names',
        subtitle: `${pg}, ${jobsTrip}, no jobs; the worker, the producer and the database.`,
        alt: `Instructions per second while idle with ${all.map(count => count.toLocaleString('en-US')).join(', ')} names: ${
            lines.map(line => `${line.track.name} ${line.values.map(value => (value === undefined ? '—' : fixed(value)))
                .join(' → ')} M${coreAtEnd(line)}`).join(', ')}. ${
            left.join(' ')}`.trim(),
        xs: all.map(count => count.toLocaleString('en-US')), xTitle: 'Names (a log scale on both axes)',
        unit: 'M instr./s', log: true, lines, note: left.join(' '),
    });
}

/**
 * The noisy neighbor: the p99 of the other names, quiet and with the burst.
 * @returns {Plot | null} null before run.mjs measured them
 */
function noisyPlot() {
    const setup = compare.machines.names;

    if (!setup) {
        return null;
    }

    const rows = TRACKS.flatMap((track) => {
        const [quiet, noisy] = [runOf(track, 'quiet'), runOf(track, 'noisy')];

        if (!quiet || !noisy) {
            return [];
        }

        if (quiet.disqualified || noisy.disqualified) {
            return [{ track, dots: [], value: 'disqualified' }];
        }

        return [{
            track,
            // A log axis: 1 ms at the least
            dots: [
                { value: Math.max(quiet.latencyP99Ms, 1), hollow: true },
                { value: Math.max(noisy.latencyP99Ms, 1) },
            ],
            value: `${latencyMs(quiet.latencyP99Ms)} → ${latencyMs(noisy.latencyP99Ms)} ms${
                quiet.keptUp && noisy.keptUp ? '' : ' (behind)'}`,
        }];
    });

    return dotPlot({
        name: 'perf_noisy_neighbor',
        title: 'A noisy neighbor: the p99 of the other names',
        subtitle: `${pg}, ${setup.rate} jobs/s on the other names; then ${setup.burst.toLocaleString('en-US')} jobs `
            + 'on one name.',
        alt: `p99 of the other names, quiet and with a burst on one name: ${rows.map(row => `${row.track.name} `
            + `${row.value}`).join(', ')}`,
        rows, log: true, unit: 'ms', legend: [{ name: 'Quiet', hollow: true }, { name: 'With the burst', hollow: false }],
    });
}

/**
 * The kill: when the killed worker's jobs ran again.
 * @returns {Plot | null} null before run.mjs measured it
 */
function killPlot() {
    const setup = compare.machines.resilience;

    if (!setup) {
        return null;
    }

    const drain = setup.killDrainSeconds ?? 300;
    const rows = TRACKS.flatMap((track) => {
        const row = runOf(track, 'resilience-kill');

        if (!row || row.error) {
            return [];
        }

        if (!row.inFlight) {
            return [{ track, dots: [], value: 'no jobs in flight' }];
        }

        // All of them ran again: when the last one did
        if (row.rerunSeconds !== null && row.rerunSeconds !== undefined && !row.notRerun) {
            return [{ track, dots: [{ value: row.rerunSeconds }], value: `${row.rerunSeconds.toFixed(0)} s` }];
        }

        return [{ track, dots: [], value: row.notRerun === row.inFlight
            ? `not run again in ${drain} s`
            : `${row.notRerun} of ${row.inFlight} not run again in ${drain} s` }];
    });

    return dotPlot({
        name: 'perf_kill_rerun',
        title: 'kill -9: when the killed worker\'s jobs ran again',
        subtitle: `${pg}, the worker killed ${setup.eventSeconds + (setup.warmupSeconds ?? 5)} s into the load; `
            + 'each library\'s own lease.',
        alt: `Seconds until the jobs of a worker killed with kill -9 ran again: ${rows.map(row => `${row.track.name} `
            + `${row.value}`).join(', ')}`,
        rows, log: false, unit: 's', extent: [0, drain],
    });
}

/**
 * @param {number} value in ms
 * @returns {string} "6 ms", or from 10 s "811 s"
 */
const duration = value => (value < 10_000
    ? `${latencyMs(value)} ms`
    : `${Math.round(value / 1000).toLocaleString('en-US')} s`);

/**
 * @param {number[][]} points [x, y], at least one
 * @returns {number} the last y
 */
const lastOf = points => /** @type {number[]} */ (points.at(-1))[1];

/**
 * The soak: a small plot per library of its storage, or of its p99, over the hour.
 * @param {'storage' | 'p99'} metric
 * @returns {Plot | null} null before run.mjs measured it
 */
function soakPlot(metric) {
    const setup = compare.machines.soak;

    if (!setup) {
        return null;
    }

    const minutes = (setup.soakSeconds ?? setup.seconds) / 60;
    const panels = TRACKS.flatMap((track) => {
        const row = runOf(track, 'soak');

        if (!row) {
            return [];
        }

        const behind = row.keptUp ? '' : ', behind';

        if (metric === 'storage') {
            const points = (row.storage ?? []).filter((/** @type {Row} */ entry) => Number.isFinite(entry.bytes))
                .map((/** @type {Row} */ entry) => [entry.seconds / 60, entry.bytes / 1e6]);

            return points.length ? [{ track, points, value: `${lastOf(points).toFixed(0)} MB${behind}` }] : [];
        }

        const points = (row.progress ?? []).flatMap((/** @type {Row} */ entry, /** @type {number} */ index) => (
            Number.isFinite(entry.latencyP99Ms)
                ? [[(index + 1) * setup.everySeconds / 60, Math.max(entry.latencyP99Ms, 1)]]
                : []));

        return points.length ? [{ track, points, value: `${duration(lastOf(points))}${behind}` }] : [];
    });
    const storage = metric === 'storage';

    return panelsPlot({
        name: storage ? 'perf_soak_storage' : 'perf_soak_p99',
        title: storage ? `Storage over ${minutes} minutes` : `p99 over ${minutes} minutes`,
        subtitle: `${pg}, ${setup.rate} jobs/s on ${setup.names.toLocaleString('en-US')} names, ${storage
            ? 'the database\'s files (Redis: its memory)'
            : `the p99 of each ${span(setup.everySeconds)}, a log scale`}.`,
        alt: `${storage ? 'Storage' : 'p99 latency'} every ${span(setup.everySeconds)} of a ${minutes}-minute soak: `
            + `${panels.map(panel => `${panel.track.name} ${panel.points.map((/** @type {number[]} */ point) => (storage
                ? point[1].toFixed(0)
                : latencyMs(point[1]))).join(' → ')} ${storage ? 'MB' : 'ms'}${panel.value.endsWith('behind') ? ', behind' : ''}`)
                .join(', ')}`,
        panels, xEnd: minutes, xUnit: 'min', unit: storage ? 'MB' : 'ms', log: !storage,
    });
}

/**
 * @param {Track} track
 * @param {number} backlogPerName
 * @returns {Row | undefined} the track's run of the lanes with that backlog on each name
 */
function lanesRun(track, backlogPerName) {
    return compare.perf.find((/** @type {Row} */ row) => row.library === track.id && row.workload === 'lanes'
        && rowDialect(row) === track.dialect && row.backlogPerName === backlogPerName);
}

/**
 * The lanes, at the largest backlog: a small plot per library of its waiting jobs, or of the p99 of the new jobs,
 * over the run.
 * @param {'waiting' | 'p99'} metric
 * @returns {Plot | null} null before run.mjs measured them
 */
function lanesPlot(metric) {
    const setup = compare.machines.lanes;

    if (!setup) {
        return null;
    }

    const sizes = /** @type {number[]} */ (setup.backlogs);
    const backlogPerName = Math.max(...sizes);
    const minutes = setup.laneSeconds / 60;
    const waiting = metric === 'waiting';
    const panels = TRACKS.flatMap((track) => {
        const row = lanesRun(track, backlogPerName);

        if (!row?.intervals) {
            return [];
        }

        /** @type {Row[]} */
        const parts = row.intervals;

        if (waiting) {
            // From the backlog at the start; at least 1 on the log scale, as the jobs in flight make it a few dozen
            const points = [[0, row.backlog], ...parts.map(part => [part.seconds / 60, Math.max(part.waiting, 1)])];

            return [{
                track, points,
                value: row.drainedAtSeconds === null
                    ? `${short(Math.max(lastOf(points), 0))} left`
                    : `empty at ${span(row.drainedAtSeconds)}`,
            }];
        }

        const points = parts.flatMap(part => (Number.isFinite(part.latencyP99Ms)
            ? [[part.seconds / 60, Math.max(part.latencyP99Ms, 1)]]
            : []));

        return points.length ? [{ track, points, value: duration(lastOf(points)) }] : [];
    });

    return panelsPlot({
        name: waiting ? 'perf_lanes_waiting' : 'perf_lanes_p99',
        title: waiting
            ? `${backlogPerName.toLocaleString('en-US')} jobs waiting on each of ${setup.lanes} lanes`
            : `p99 of the new jobs, behind ${backlogPerName.toLocaleString('en-US')} per lane`,
        subtitle: `${pg}, ${setup.workers} workers, ${setup.rate.toLocaleString('en-US')} new jobs/s, ${waiting
            ? 'the jobs waiting at the end of each'
            : 'enqueue to start, the p99 of each'} ${span(setup.everySeconds)}, a log scale.`,
        alt: `${waiting ? 'Waiting jobs' : 'p99 latency of the new jobs'} every ${span(setup.everySeconds)} of `
            + `${minutes} minutes, ${backlogPerName.toLocaleString('en-US')} jobs per lane to start with: `
            + `${panels.map(panel => `${panel.track.name} ${panel.points.map((/** @type {number[]} */ point) => (waiting
                ? short(point[1])
                : latencyMs(point[1]))).join(' → ')}${waiting ? '' : ' ms'}`).join(', ')}`,
        panels, xEnd: minutes, xUnit: 'min', unit: waiting ? 'jobs' : 'ms', log: true,
    });
}

/**
 * The load: the p99 of the realistic job at each rate, a line per library that ends where it fell behind.
 * @returns {Plot | null} null before run.mjs measured it
 */
function loadPlot() {
    const setup = compare.machines.load;
    /** @type {Row[]} */
    const rows = compare.perf.filter((/** @type {Row} */ row) => row.workload.startsWith('load-')
        && row.handler === 'realistic');

    if (!setup || !rows.length) {
        return null;
    }

    const rates = /** @type {number[]} */ (setup.rates ?? ascending([...new Set(rows.map(row => row.rate))]));
    /** @type {Line[]} */
    const lines = [];
    /** @type {string[]} */
    const never = [];

    for (const track of TRACKS) {
        const runs = rates.map(offered => rows.find(row => row.library === track.id && rowDialect(row) === track.dialect
            && row.rate === offered));

        if (!runs.some(Boolean)) {
            continue;
        }

        // Behind the load, its latency only says how long the window was: the line ends before
        const behind = runs.findIndex(row => row && !row.keptUp);
        const values = runs.map((row, index) => (row && (behind === -1 || index < behind)
            && Number.isFinite(row.latencyP99Ms)
            ? Math.max(row.latencyP99Ms, 1)
            : undefined));
        const last = values.findLastIndex(value => value !== undefined);

        if (last === -1) {
            // Behind from the first rate; without a p99 anywhere, nothing to say
            if (behind === 0) {
                never.push(track.name);
            }

            continue;
        }

        lines.push(behind === -1
            ? { track, rows: runs, values, value: `${latencyMs(/** @type {Row} */ (runs[last]).latencyP99Ms)} ms` }
            : { track, rows: runs, values, off: behind, value: `behind at ${rates[behind].toLocaleString('en-US')}/s` });
    }

    const ratio = rates[1] / rates[0];
    const note = [
        ...lines.some(line => line.off !== undefined)
            ? ['×: the rate where a library fell behind the load, and its latency grew with the window.']
            : [],
        ...never.length ? [`Behind at every rate: ${never.join(', ')}.`] : [],
    ].join(' ');

    return linePlot({
        name: 'perf_load_p99',
        title: 'p99 of a realistic job, by the rate',
        subtitle: `${pg}, ${roundTrip(setup)}, ${(setup.names ?? 1000).toLocaleString('en-US')} names, ${
            setup.handlers?.realistic ?? 50} slots; enqueue to handler `
            + 'start, a log scale.',
        alt: `p99 from enqueue to handler start of a realistic job at ${rates.join(', ')} jobs per second: ${lines.map(line => (
            `${line.track.name} ${line.values.map((value, index) => {
                if (value !== undefined) {
                    return `${latencyMs(value)} ms`;
                }

                return line.off !== undefined && index >= line.off ? 'behind' : '—';
            }).join(' → ')}`
        )).join(', ')}.${never.length ? ` Behind at every rate: ${never.join(', ')}.` : ''}`,
        xs: rates.map(offered => offered.toLocaleString('en-US')),
        xTitle: `Jobs per second${rates.every((offered, index) => !index || offered === ratio * rates[index - 1])
            ? ` (each ${ratio} times the one before)`
            : ''}`,
        unit: 'ms', log: true, lines, note,
    });
}

/**
 * Idle with 1000 names: the connections of the worker and the producer, a row per library.
 * @returns {Plot | null} null before perf.mjs counted them
 */
function connectionsPlot() {
    const rows = TRACKS.flatMap((track) => {
        const row = runOf(track, 'idle');

        if (row?.disqualified) {
            return [{ track, dots: [], value: 'disqualified' }];
        }

        if (!has(row, 'workerConnections') || !has(row, 'producerConnections')) {
            return [];
        }

        const { workerConnections: worker, producerConnections: producer } = /** @type {Row} */ (row);

        return [{
            // A log axis: 1 at the least
            track, dots: [{ value: Math.max(worker + producer, 1) }],
            value: `${(worker + producer).toLocaleString('en-US')} (${worker.toLocaleString('en-US')} + ${
                producer.toLocaleString('en-US')})${track.dialect === 'redis' ? ' to Redis' : ''}`,
        }];
    });

    return dotPlot({
        name: 'perf_idle_connections',
        title: 'Connections, idle with 1000 names',
        subtitle: `${pg}, no jobs; worker + producer connections, a log scale.`,
        alt: `Connections of the worker and the producer while idle with 1000 names: ${rows.map(row => `${row.track.name} `
            + `${row.value}`).join(', ')}`,
        rows, log: true, unit: 'conn.',
    });
}

/** Links to the database, in Mbit/s */
const LINKS = [[100, '100 Mbit/s link'], [1000, '1 Gbit/s link']];

/**
 * Idle with 1000 names: the network of the worker and the producer, a row per library, next to the links.
 * @returns {Plot | null} null before perf.mjs counted the bytes
 */
function idleNetworkPlot() {
    const rows = TRACKS.flatMap((track) => {
        const row = runOf(track, 'idle');

        if (row?.disqualified) {
            return [{ track, dots: [], value: 'disqualified' }];
        }

        if (!has(row, 'workerSentBytes')) {
            return [];
        }

        const perSecond = kilo(networkBytes(/** @type {Row} */ (row), ['worker', 'producer'])) / /** @type {Row} */ (row)
            .seconds;

        return [{
            track,
            // A log axis: 0.01 kB/s at the least
            dots: [{ value: Math.max(perSecond, 0.01) }],
            value: `${fixed(perSecond)} kB/s${perSecond >= 100 ? ` (${mbits(perSecond)} Mbit/s)` : ''}`,
        }];
    });

    return dotPlot({
        name: 'perf_idle_network',
        title: 'Network, idle with 1000 names',
        subtitle: `${pg}, no jobs; the worker and the producer, sent and received, a log scale.`,
        alt: `Network of the worker and the producer while idle with 1000 names: ${rows.map(row => `${row.track.name} `
            + `${row.value}`).join(', ')}. For scale, a 100 Mbit/s link carries 12,500 kB/s`,
        rows, log: true, unit: 'kB/s',
        marks: LINKS.map(([mbit, label]) => ({ value: /** @type {number} */ (mbit) * 1000 / 8, label: String(label) })),
    });
}

// ---------------------------------------------------------------------------------------------------------------------
// Markdown

/**
 * @param {string} text
 * @param {string} [first] The prefix of the first line, such as `- `; the others get as many spaces.
 * @returns {string} the text wrapped at WIDTH. A line never starts with a word that Markdown would read as a list
 *     item, a heading or a quote, nor with a unit, which stays with its number, nor with the number of a p50 or p99.
 */
function wrap(text, first = '') {
    const indent = ' '.repeat(first.length);
    /** @type {string[]} The words; a word that can't start a line is joined to the one before it */
    const words = [];

    for (const word of text.split(' ')) {
        if (words.length && (/^(?:[-+*>#]|\d+[.)]|(?:M|ms|s|GB|M\/s)[.,;:)]?)$/u.test(word)
            || /(?:^|\()p\d\d$/u.test(/** @type {string} */ (words.at(-1))))) {
            words[words.length - 1] += ` ${word}`;
        } else {
            words.push(word);
        }
    }

    const lines = [];
    let line = first + words[0];

    for (const word of words.slice(1)) {
        if (line.length + 1 + word.length > WIDTH) {
            lines.push(line);
            line = indent + word;
        } else {
            line += ` ${word}`;
        }
    }

    lines.push(line);

    return lines.join('\n');
}

/**
 * @param {string[][]} rows the header first
 * @returns {string} a Markdown table, aligned as oxfmt aligns it
 */
function table(rows) {
    const widths = rows[0].map((_, column) => Math.max(3, ...rows.map(row => row[column].length)));
    /**
     * @param {string[]} row
     * @returns {string}
     */
    const line = row => `| ${row.map((cell, column) => cell.padEnd(widths[column])).join(' | ')} |`;

    return [line(rows[0]), line(widths.map(width => '-'.repeat(width))), ...rows.slice(1).map(line)].join('\n');
}

/**
 * @param {Chart} chart
 * @returns {Map<string, Bar>} its bars, by `<library>/<dialect>`
 */
const barsBy = chart => new Map(chart.bars.map(bar => [`${bar.track.id}/${bar.track.dialect}`, bar]));

/**
 * @param {Chart} chart
 * @returns {{ sqlane: number, others: number[], redis: number | undefined }} the totals: sqlane's, the other
 *     libraries' on PostgreSQL, and BullMQ's on Redis
 */
function totals(chart) {
    const bars = barsBy(chart);
    const total = (/** @type {string} */ key) => {
        const bar = bars.get(key);

        return bar?.parts.length ? sum(bar.parts) : undefined;
    };

    return {
        sqlane: /** @type {number} */ (total('sqlane/postgres')),
        // A bar without parts has no number: a disqualified run
        others: chart.bars
            .filter(bar => bar.track.dialect === 'postgres' && bar.track.id !== 'sqlane' && bar.parts.length)
            .map(bar => sum(bar.parts)),
        redis: total('bullmq/redis'),
    };
}

/**
 * @returns {string} the sentence under the CPU chart
 */
function cpuText() {
    const { sqlane, others, redis } = totals(cpuChart);
    const ratios = ascending(others).map(value => times(value / sqlane));
    let text = `On PostgreSQL, the other libraries use ${range(ratios)}× as many instructions per job as sqlane `
        + `(${fixed(sqlane)} M).`;

    if (redis !== undefined) {
        text += ` BullMQ on Redis uses ${fixed(redis)} M (${times(redis / sqlane)}×), after the commit.`;
    }

    return text;
}

/**
 * @returns {string} the sentence under the statements chart
 */
function statementsText() {
    const { sqlane, others } = totals(statementsChart);
    const redis = barsBy(statementsChart).get('bullmq/redis');
    let text = `sqlane runs ${sqlane.toFixed(1)} statements per job, the others `
        + `${range(ascending(others).map(value => value.toFixed(1)))}`;

    if (redis) {
        text += `; BullMQ on Redis, per job: ${redis.alt}`;
    }

    return `${text}.`;
}

/**
 * @returns {string} the sentence under the idle chart
 */
function idleText() {
    const { sqlane, others, redis } = totals(idleChart);
    const above = ascending(others.filter(value => value >= sqlane));
    // Those that work less than sqlane: named, not given as a ratio below 1×
    const below = idleChart.bars
        .filter(({ track, parts }) => (
            track.dialect === 'postgres' && track.id !== 'sqlane' && parts.length && sum(parts) < sqlane
        ))
        .map(({ track, parts }) => `${track.name} (${fixed(sum(parts))} M)`);
    const [sqlaneWorker, sqlaneProducer, sqlaneDb] = /** @type {Bar} */ (barsBy(idleChart).get('sqlane/postgres')).parts;
    const sqlaneShare = coreShare(runOf(/** @type {Track} */ (TRACKS.find(track => track.id === 'sqlane')), 'idle'));
    let text = `sqlane's worker, producer and database use ${fixed(sqlane)} M instructions per second together${
        sqlaneShare === undefined ? '' : `, ${ofCore(sqlaneShare)} of one core`} (worker `
        + `${fixed(sqlaneWorker)} M, producer ${fixed(sqlaneProducer)} M, database ${fixed(sqlaneDb)} M); the other `
        + 'libraries\' '
        + `${range(above.map(fixed), ' M')} (${range(above.map(value => times(value / sqlane)))}×)`;

    text += below.length ? `, except ${and(below)}, which ${below.length > 1 ? 'use' : 'uses'} less.` : '.';

    if (redis !== undefined) {
        text += ` BullMQ on Redis: ${fixed(redis)} M, its worker, producer and Redis.`;
    }

    const out = disqualifiedIdle();

    if (out.length) {
        text += ` Disqualified, as one name's jobs can take every slot: `
            + `${and(out.map(({ track, reason }) => `${track.name} (${reason})`))}. So 100 long jobs of one name would `
            + 'keep the short jobs of all the others waiting.';
    }

    const causes = idleChart.bars.flatMap(({ track, parts }) => {
        const cause = track.dialect === 'postgres' && parts.length ? IDLE_CAUSES[track.id] : undefined;
        const row = /** @type {Row} */ (runOf(track, 'idle'));

        return cause ? [`${track.name} (${fixed(sum(parts))} M) ${cause(row.names)}`] : [];
    });

    if (causes.length) {
        text += ` ${causes.join('; ')}.`;
    }

    return text;
}

/**
 * The connections that each process holds while idle: a table, as the footprint's of the steady load.
 * @returns {string}
 */
function idleConnections() {
    const rows = TRACKS.flatMap((track) => {
        const row = runOf(track, 'idle');

        if (!row || row.disqualified) {
            return [];
        }

        // On Redis: its connections to Redis
        const unit = (/** @type {number | undefined} */ n) => (n === undefined
            ? '—'
            : `${n.toLocaleString('en-US')}${track.dialect === 'redis' ? ' to Redis' : ''}`);

        return [[track.name, unit(row.workerConnections), unit(row.producerConnections)]];
    });

    return table([['Library', 'Idle worker connections', 'Idle producer connections'], ...rows]);
}

/**
 * @returns {{ track: Track, reason: string }[]} the tracks out of the idle run: their names share the worker's slots
 */
function disqualifiedIdle() {
    return TRACKS.flatMap((track) => {
        const reason = runOf(track, 'idle')?.disqualified;

        return reason ? [{ track, reason }] : [];
    });
}

/**
 * @param {string[]} names
 * @returns {string} "a", "a and b", "a, b and c"
 */
function and(names) {
    return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/**
 * @returns {string} the sentences under the latency chart: each library against sqlane, then those that only poll
 */
function latencyText() {
    const rows = latencyChart.bars.map(bar => ({
        track: bar.track,
        row: /** @type {Row} */ (runOf(bar.track, 'steady', { timing: true })),
    }));
    const sqlane = /** @type {Row} */ (rows.find(({ track }) => track.id === 'sqlane')?.row);
    const others = rows.filter(({ track }) => track.id !== 'sqlane');
    const woken = others.filter(({ track }) => !POLLING[track.id]);
    const polling = others.filter(({ track }) => POLLING[track.id]);
    /** @type {Map<string, { names: string[], p50: number, p99: number }>} Those with the same times, fastest first */
    const groups = new Map();

    for (const { track, row } of woken.toSorted((a, b) => (
        a.row.latencyP50Ms - b.row.latencyP50Ms || a.row.latencyP99Ms - b.row.latencyP99Ms
    ))) {
        const [p50, p99] = [row.latencyP50Ms, row.latencyP99Ms];
        const group = groups.get(`${p50}/${p99}`) ?? { names: /** @type {string[]} */ ([]), p50, p99 };

        group.names.push(track.name);
        groups.set(`${p50}/${p99}`, group);
    }

    const against = [...groups.values()].map(({ names, p50, p99 }) => {
        const many = names.length > 1;
        const gap = p50 - sqlane.latencyP50Ms;

        if (gap === 0) {
            return `${and(names)} tie${many ? '' : 's'} (p99 ${p99} ms)`;
        }

        const verb = `${many ? 'are' : 'is'} ${Math.abs(gap)} ms ${gap < 0 ? 'faster' : 'slower'} (${p50} ms`;

        // A tail far above the median: the number that matters
        return p99 >= 10 * p50
            ? `${and(names)} ${verb}), but ${many ? 'their' : 'its'} p99 is ${p99} ms`
            : `${and(names)} ${verb}, p99 ${p99} ms)`;
    });
    let text = `sqlane: p50 ${sqlane.latencyP50Ms} ms, p99 ${sqlane.latencyP99Ms} ms. Against it at p50: `
        + `${against.join('; ')}.`;

    if (polling.length) {
        const names = polling.map(({ track }) => {
            const { newer } = POLLING[track.id];

            return newer?.version === versionOf(track.id) ? `${track.name} ${newer.version}` : track.name;
        });
        const polls = polling.map(({ track, row }) => {
            const { poll, newer } = POLLING[track.id];
            const later = newer?.version === versionOf(track.id) ? `; ${newer.text}` : '';

            return `${poll} (p50 ${row.latencyP50Ms} ms, p99 ${row.latencyP99Ms} ms${later})`;
        });

        text += polling.length === 1
            ? ` ${names[0]} only polls, ${polls[0]}.`
            : ` ${and(names)} only poll: ${polling.map(({ track }, index) => `${track.name} ${polls[index]}`).join('; ')}.`;
    }

    return text;
}

/**
 * @returns {string} the sentence under the schedules chart
 */
function schedulesText() {
    const { sqlane, others, redis } = totals(cronChart);
    const ratios = ascending(others).map(value => times(value / sqlane));
    let text = `With 3 workers, the other libraries use ${range(ratios)}× as many instructions per fired slot as `
        + `sqlane (${fixed(sqlane)} M)`;

    if (redis !== undefined) {
        text += `; BullMQ on Redis uses ${fixed(redis)} M (${times(redis / sqlane)}×)`;
    }

    return `${text}.`;
}

/**
 * The sentences under the throughput chart, where more is better: sqlane's rate, the libraries that run more (sqlane
 * not the fastest, said plainly), about as many (within 5%) and fewer, then the tracks whose backlog ran out.
 * @param {Chart} chart
 * @returns {string}
 */
function throughputText(chart) {
    const rows = chart.bars.map(({ track }) => ({
        track,
        row: /** @type {Row} */ (runOf(track, 'throughput', { names: 1 })),
    }));
    const sqlaneRow = /** @type {Row} */ (rows.find(({ track }) => track.id === 'sqlane')?.row);
    const sqlane = sqlaneRow.jobsPerSecond;
    const others = rows.filter(({ track }) => track.id !== 'sqlane')
        .map(({ track, row }) => ({ track, row, ratio: row.jobsPerSecond / sqlane }))
        .toSorted((a, b) => b.ratio - a.ratio);
    const faster = others.filter(({ ratio }) => ratio > 1.05);
    const same = others.filter(({ ratio }) => ratio >= 0.95 && ratio <= 1.05);
    const slower = others.filter(({ ratio }) => ratio < 0.95);
    const sentences = [`sqlane runs ${rate(sqlane)} jobs per second.`];

    if (faster.length) {
        const list = faster.map(({ track, row, ratio }, index) => (
            index
                ? `${track.name} ${rate(row.jobsPerSecond)} (${times(ratio)}×)`
                : `${track.name} runs ${rate(row.jobsPerSecond)} (${times(ratio)}× as many)`
        ));

        sentences.push(`It is not the fastest: ${and(list)}.`);
    } else if (!same.length) {
        sentences.push('No other library runs more.');
    }

    if (same.length) {
        const list = same.map(({ track, row }) => `${track.name} (${rate(row.jobsPerSecond)})`);

        sentences.push(`${and(list)} ${same.length > 1 ? 'run' : 'runs'} about as many, within 5%`
            + `${faster.length ? '' : '; no other library runs more'}.`);
    }

    if (slower.length) {
        const list = slower.map(({ track, row }) => `${track.name} ${rate(row.jobsPerSecond)}`);
        const ratios = ascending(slower.map(({ ratio }) => 1 / ratio)).map(times);

        sentences.push(`The others run fewer: ${and(list)}, so sqlane runs ${range(ratios)}× as many.`);
    }

    const causes = slower.flatMap(({ track }) => (
        track.dialect === 'postgres' && THROUGHPUT_CAUSES[track.id] ? [`${track.name} ${THROUGHPUT_CAUSES[track.id]}`] : []
    ));

    if (causes.length) {
        sentences.push(`${causes.join('; ')}.`);
    }

    // The backlog ran out before the end of the window: the rate of its jobs, up to the last, is a lower bound
    const drained = rows.filter(({ row }) => row.drained);

    if (drained.length) {
        const list = drained.map(({ track, row }) => `${track.name} (${row.seconds.toFixed(1)} s)`);
        const window = compare.machines.throughput?.windowSeconds;

        sentences.push(`The backlog of ${backlog.toLocaleString('en-US')} jobs ran out before the end of the `
            + `${window ? `${window} s ` : ''}window for ${and(list)}: ${drained.length > 1
                ? 'their numbers are lower bounds'
                : 'its number is a lower bound'}.`);
    }

    return sentences.join(' ');
}

/**
 * The sentences under the enqueue chart: sqlane's time in the caller's transaction, the libraries that take less
 * (sqlane not the lowest, said plainly), as long (the same in the chart) and more, then those that enqueue after the
 * COMMIT.
 * @param {Chart} chart
 * @returns {string}
 */
function enqueueText(chart) {
    const rows = chart.bars.filter(bar => bar.parts.length).map(({ track }) => ({
        track,
        row: /** @type {Row} */ (runOf(track, 'steady', { timing: true })),
    }));
    const sqlane = /** @type {Row} */ (rows.find(({ track }) => track.id === 'sqlane')?.row);
    const inside = rows.filter(({ track }) => track.id !== 'sqlane' && !track.after)
        .toSorted((a, b) => a.row.enqueueP50Ms - b.row.enqueueP50Ms);
    // As the chart shows them: the same text is a tie
    const shown = (/** @type {Row} */ row) => Number(ms(row.enqueueP50Ms));
    const less = inside.filter(({ row }) => shown(row) < shown(sqlane));
    const same = inside.filter(({ row }) => shown(row) === shown(sqlane));
    const more = inside.filter(({ row }) => shown(row) > shown(sqlane));
    const times50 = (/** @type {Row} */ row) => `${ms(row.enqueueP50Ms)} ms, p99 ${ms(row.enqueueP99Ms)} ms`;
    const sentences = [`In the caller's transaction, sqlane's enqueue takes ${ms(sqlane.enqueueP50Ms)} ms at p50, p99 `
        + `${ms(sqlane.enqueueP99Ms)} ms.`];

    if (less.length) {
        sentences.push(`It is not the lowest: ${and(less.map(({ track, row }) => `${track.name} (${times50(row)})`))} `
            + `${less.length > 1 ? 'take' : 'takes'} less.`);
    }

    if (same.length) {
        sentences.push(`${and(same.map(({ track, row }) => `${track.name} (p99 ${ms(row.enqueueP99Ms)} ms)`))} `
            + `${same.length > 1 ? 'take' : 'takes'} as long.`);
    }

    if (more.length) {
        const list = more.map(({ track, row }) => (
            `${track.name} ${times50(row)} (${ms(shown(row) - shown(sqlane))} ms more)`
        ));

        sentences.push(`${less.length || same.length ? 'The others take' : 'The other libraries take'} longer: `
            + `${list.join('; ')}.`);
    }

    const after = rows.filter(({ track }) => track.after);

    if (after.length) {
        const list = after.map(({ track, row }) => `${track.name} ${times50(row)}`);

        sentences.push(`After the \`COMMIT\`, on ${after.length > 1 ? 'their' : 'its'} own connection, so not inside the `
            + `caller's transaction, nor atomic with it: ${list.join('; ')}.`);
    }

    return sentences.join(' ');
}

/**
 * @param {number} n megabytes
 * @returns {string}
 */
const mb = n => n.toFixed(0);

/**
 * The connections and the memory of each library at the steady load (phase A): a table, and the ranges under it.
 * @returns {string} empty when the results have neither (before perf.mjs noted them)
 */
function footprint() {
    const rows = TRACKS.flatMap((track) => {
        const row = runOf(track, 'steady');

        return row ? [{ track, row }] : [];
    });

    if (!rows.some(({ row }) => has(row, 'workerConnections') || has(row, 'workerPeakRssMB'))) {
        return '';
    }

    /**
     * @param {Row} row
     * @param {string} field
     * @param {(n: number) => string} [format]
     * @returns {string}
     */
    const cell = (row, field, format = String) => (has(row, field) ? format(row[field]) : '—');
    const header = ['Library', 'Worker connections', 'Producer connections', 'Worker peak memory (MB)'];
    const lines = rows.map(({ track, row }) => {
        // On Redis: its connections to Redis
        const unit = (/** @type {number} */ n) => (track.dialect === 'redis' ? `${n} to Redis` : String(n));

        return [
            track.name, cell(row, 'workerConnections', unit), cell(row, 'producerConnections', unit),
            cell(row, 'workerPeakRssMB', mb),
        ];
    });
    const sqlane = rows.find(({ track }) => track.id === 'sqlane')?.row;
    const others = rows.filter(({ track }) => track.id !== 'sqlane' && track.dialect === 'postgres').map(({ row }) => row);
    /**
     * @param {string} field
     * @param {(n: number) => string} [format]
     * @returns {string} the range of the other libraries on PostgreSQL
     */
    const spanOf = (field, format = String) => range(ascending(others.filter(row => has(row, field))
        .map(row => row[field])).map(format));
    const parts = [];

    if (has(sqlane, 'workerConnections') && others.some(row => has(row, 'workerConnections'))) {
        parts.push(`sqlane's worker holds ${sqlane?.workerConnections} connections to PostgreSQL, the other libraries' `
            + `${spanOf('workerConnections')}`);
    }

    if (has(sqlane, 'producerConnections') && others.some(row => has(row, 'producerConnections'))) {
        parts.push(`sqlane's producer ${sqlane?.producerConnections} besides the business transactions', theirs `
            + `${spanOf('producerConnections')}`);
    }

    if (has(sqlane, 'workerPeakRssMB') && others.some(row => has(row, 'workerPeakRssMB'))) {
        parts.push(`sqlane's worker peaks at ${mb(sqlane?.workerPeakRssMB)} MB of memory, the others' at `
            + `${spanOf('workerPeakRssMB', mb)} MB`);
    }

    return [table([header, ...lines]), ...parts.length ? [wrap(`${parts.join('; ')}.`)] : []].join('\n\n');
}

/**
 * @param {Row} row
 * @returns {number | null} the bytes of the write log: the WAL, and on Redis the append-only file too; null when
 *     Redis rewrote its file in the window
 */
const logBytes = row => (row.aofBytes === null ? null : row.walBytes + (row.aofBytes ?? 0));

/**
 * @param {number | null | undefined} n
 * @param {(n: number) => string} [format]
 * @returns {string} n formatted, or a dash without it
 */
const cellOf = (n, format = fixed) => (typeof n === 'number' && Number.isFinite(n) ? format(n) : '—');
/** @type {(n: number) => string} whole bytes, with a comma */
const wholeBytes = n => Math.round(n).toLocaleString('en-US');

/**
 * The network per job at the steady load: the worker's and the producer's, a bar per library.
 * @returns {Chart | null} null before perf.mjs counted the bytes
 */
function networkChartOf() {
    if (!compare.perf.some((/** @type {Row} */ row) => row.workload === 'steady' && has(row, 'workerSentBytes'))) {
        return null;
    }

    return {
        name: 'perf_network_per_job',
        title: 'Network per job, steady load',
        subtitle: `${pg}, ${jobsTrip}, 20 jobs/s over 1000 names; sent and received.`,
        legend: ['Worker', 'Producer'],
        unit: 'kB',
        alt: `Network bytes per job of the worker and the producer at steady load on PostgreSQL with a ${jobsTrip}`,
        bars: barsOf('steady', (_, row) => {
            if (!has(row, 'workerSentBytes')) {
                return { parts: [], value: 'not counted', alt: 'not counted' };
            }

            const parts = ['worker', 'producer'].map(role => kilo(networkBytes(row, [role])) / row.completed);
            const total = fixed(sum(parts));

            return { parts, value: `${total} kB`, alt: `${total} kB: worker ${fixed(parts[0])}, producer ${fixed(parts[1])}` };
        }),
    };
}

/**
 * The network and the disk of each library: per job at the steady load, per waiting job of the throughput's backlog,
 * and per second idle with 1000 names. Two tables, each after its chart, and the ranges under them.
 * @param {string} steadyPicture before the first table: empty for none
 * @param {string} idlePicture before the second
 * @returns {string} empty before run.mjs measured them
 */
function networkAndDisk(steadyPicture, idlePicture) {
    const rows = TRACKS.flatMap((track) => {
        const steady = runOf(track, 'steady');

        return steady
            ? [{ track, steady, idle: runOf(track, 'idle'), queued: runOf(track, 'throughput', { names: 1 }) }]
            : [];
    });

    if (!rows.some(({ steady }) => has(steady, 'walBytes'))) {
        return '';
    }

    const perJob = rows.map(({ track, steady, queued }) => {
        const jobs = steady.completed;
        const log = has(steady, 'walBytes') ? logBytes(steady) : null;

        return {
            track,
            network: has(steady, 'workerSentBytes') ? kilo(networkBytes(steady, ['worker', 'producer'])) / jobs : null,
            log: log === null ? null : kilo(log) / jobs,
            dead: has(steady, 'rowChanges') ? steady.rowChanges / jobs : null,
            storage: queued && has(queued, 'queueBytes') ? queued.queueBytes / queued.backlog : null,
        };
    });
    const idle = rows.map(({ track, idle: row }) => {
        const log = row && has(row, 'walBytes') ? logBytes(row) : null;

        return {
            track,
            row,
            network: row && has(row, 'workerSentBytes')
                ? kilo(networkBytes(row, ['worker', 'producer'])) / row.seconds
                : null,
            log: row && log !== null ? kilo(log) / row.seconds : null,
        };
    });
    const steadyTable = table([
        ['Library', 'Network per job (kB)', 'Write log per job (kB)', 'Dead rows per job', 'Storage per waiting job (B)'],
        ...perJob.map(({ track, network, log, dead, storage }) => [
            track.name, cellOf(network), cellOf(log), cellOf(dead, n => n.toFixed(1)),
            `${cellOf(storage, wholeBytes)}${track.dialect === 'redis' && storage !== null ? ' of memory' : ''}`,
        ]),
    ]);
    const idleTable = table([
        ['Library', 'Idle network (kB/s)', 'Idle write log (kB/s)'],
        ...idle.map(({ track, row, network, log }) => (row?.disqualified
            ? [track.name, 'disqualified', '']
            : [track.name, cellOf(network), cellOf(log)])),
    ]);
    const sqlane = perJob.find(({ track }) => track.id === 'sqlane');
    const others = perJob.filter(({ track }) => track.id !== 'sqlane');
    /**
     * @param {'network' | 'log' | 'dead' | 'storage'} field
     * @param {(n: number) => string} format
     * @returns {string} the range of the other libraries
     */
    const spanOf = (field, format) => range(ascending(/** @type {number[]} */ (others.map(entry => entry[field])
        .filter(n => typeof n === 'number' && Number.isFinite(n)))).map(format));
    const parts = [];

    if (sqlane?.network !== null && sqlane?.network !== undefined) {
        parts.push(`Per job, sqlane's worker and producer exchange ${fixed(sqlane.network)} kB with the database, the `
            + `other libraries' ${spanOf('network', fixed)} kB`);
    }

    if (sqlane?.log !== null && sqlane?.log !== undefined) {
        parts.push(`sqlane writes ${fixed(sqlane.log)} kB to the write log, the others ${spanOf('log', fixed)} kB`);
    }

    if (sqlane?.dead !== null && sqlane?.dead !== undefined) {
        parts.push(`sqlane leaves ${sqlane.dead.toFixed(1)} dead rows, the others on PostgreSQL `
            + `${spanOf('dead', n => n.toFixed(1))}`);
    }

    const loudest = idle.filter(entry => entry.network !== null).toSorted((a, b) => /** @type {number} */ (b.network)
        - /** @type {number} */ (a.network))[0];
    const idleSqlane = idle.find(({ track }) => track.id === 'sqlane');
    let text = parts.length ? `${parts.join('; ')}.` : '';

    if (loudest && idleSqlane?.network !== null && idleSqlane?.network !== undefined) {
        text += ` Idle with 1000 names, ${loudest.track.name}'s processes exchange ${mbits(
            /** @type {number} */ (loudest.network),
        )} Mbit/s with their database, sqlane's ${fixed(idleSqlane.network)} kB/s.`;
    }

    return [steadyPicture, steadyTable, idlePicture, idleTable, ...text ? [wrap(text.trim())] : []].filter(Boolean)
        .join('\n\n');
}

/**
 * @param {Row} row
 * @returns {number} the instructions per job of its processes, in millions
 */
const cpuPerJob = row => sum(['worker', 'producer', 'db'].map(role => instructionsOf(row[role]) ?? 0)) / 1e6
    / row.completed;
/** @type {(row: Row) => number} the kB that a run's processes exchanged with its servers, per job */
const networkPerJob = row => kilo(networkBytes(row, ['worker', 'producer'])) / row.completed;

/**
 * @param {Row} row
 * @returns {number | null} the kB of the write log per job
 */
function logPerJob(row) {
    const bytes = logBytes(row);

    return bytes === null ? null : kilo(bytes) / row.completed;
}

/** @type {(values: (number | null)[]) => string} the values of a cell, apart */
const cellsOf = values => values.map(value => cellOf(value)).join(' / ');

/**
 * @param {Row | undefined} row of the load
 * @returns {string} its latencies and its instructions per job; how fast it ran when behind the load
 */
function loadCell(row) {
    if (!row) {
        return '—';
    }

    return row.keptUp
        ? `${row.latencyP50Ms} / ${row.latencyP99Ms} ms, ${fixed(cpuPerJob(row))} M`
        : `behind: ${rate(row.completed / row.seconds)}/s`;
}

/** The jobs of a name that run at once, in the idle and noisy runs (run.mjs IDLE_NAME_CONCURRENCY) */
const IDLE_NAME_LIMIT = 4;
/** The payload workloads of run.mjs, and the size of each payload in kB */
const PAYLOADS = /** @type {const} */ ([['payload-1k', 1], ['payload-100k', 100]]);

/**
 * The steady load with payloads of 1 kB and 100 kB: the network, the write log and the CPU per job of each library,
 * next to its steady run's, and how many times a payload crosses the network and reaches the write log.
 * @returns {string} empty before run.mjs measured them
 */
function payloadSizes() {
    const rows = TRACKS.flatMap((track) => {
        const runs = [runOf(track, 'steady'), ...PAYLOADS.map(([workload]) => runOf(track, workload))];

        return runs.every(Boolean) ? [{ track, runs: /** @type {Row[]} */ (runs) }] : [];
    });

    if (!rows.length) {
        return '';
    }

    const body = table([
        ['Library', 'Network per job (kB)', 'Write log per job (kB)', 'CPU instructions per job (M)'],
        ...rows.map(({ track, runs }) => [
            `${track.name}${runs.every(row => row.keptUp !== false) ? '' : ' (behind)'}`,
            cellsOf(runs.map(networkPerJob)), cellsOf(runs.map(logPerJob)), cellsOf(runs.map(cpuPerJob)),
        ]),
    ]);
    // Each 100 kB payload: the kB above the steady run's, per 100 kB
    const [, [, largest]] = PAYLOADS;
    const copies = rows.map(({ track, runs: [steady, , big] }) => {
        const [steadyLog, bigLog] = [logPerJob(steady), logPerJob(big)];

        return {
            track,
            network: (networkPerJob(big) - networkPerJob(steady)) / largest,
            log: steadyLog === null || bigLog === null ? null : (bigLog - steadyLog) / largest,
        };
    });
    const sqlane = copies.find(({ track }) => track.id === 'sqlane');
    const others = copies.filter(({ track }) => track.id !== 'sqlane');
    /** @type {(field: 'network' | 'log') => string} */
    const spanOf = field => range(ascending(/** @type {number[]} */ (others.map(entry => entry[field])
        .filter(n => typeof n === 'number' && Number.isFinite(n)))).map(n => n.toFixed(1)));

    if (!sqlane) {
        return body;
    }

    let text = `With sqlane, each ${largest} kB payload crosses the network ${sqlane.network.toFixed(1)} times, with the `
        + `other libraries ${spanOf('network')} times`;

    if (sqlane.log !== null) {
        text += `; it reaches the write log ${sqlane.log.toFixed(1)} times, ${spanOf('log')} times with the others`;
    }

    const rewrote = rows.some(({ runs }) => runs.some(row => logBytes(row) === null))
        ? ' —: Redis rewrote its append-only file in the window, which leaves its growth unknown.'
        : '';

    return `${body}\n\n${wrap(`Each cell: no payload / 1 kB / 100 kB.${rewrote} ${text}.`)}`;
}

/**
 * The load: each library at each rate of run.mjs, with the empty job and the realistic one, and the realistic job
 * alone.
 * @returns {string} empty before run.mjs measured them
 */
function underLoad() {
    /** @type {Row[]} */
    const rows = compare.perf.filter((/** @type {Row} */ row) => row.workload.startsWith('load-'));

    if (!rows.length) {
        return '';
    }

    const rates = /** @type {number[]} */ (compare.machines.load?.rates
        ?? ascending([...new Set(rows.map(row => row.rate))]));
    /** @type {(track: Track, handler: string, offered: number) => Row | undefined} */
    const find = (track, handler, offered) => rows.find(row => row.library === track.id
        && rowDialect(row) === track.dialect && row.handler === handler && row.rate === offered);
    /** @type {(handler: string) => string} */
    const tableOf = handler => table([
        ['Library', ...rates.map(offered => `${offered.toLocaleString('en-US')} jobs/s`)],
        ...TRACKS.filter(track => rates.some(offered => find(track, handler, offered)))
            .map(track => [track.name].concat(rates.map(offered => loadCell(find(track, handler, offered))))),
    ]);
    const parts = [`Empty jobs, ${compare.machines.load?.handlers?.empty ?? 8} slots:`, tableOf('empty'),
        `Realistic jobs, ${compare.machines.load?.handlers?.realistic ?? 50} slots:`, tableOf('realistic')];
    const { work } = compare;

    // The job's own instructions: in its process, and in the database for its upsert
    const workWorker = instructionsOf(work?.worker);
    const workDb = instructionsOf(work?.db);

    if (work && workWorker !== undefined && workDb !== undefined) {
        const repeats = Number(compare.machines.load?.repeats ?? 1);

        parts.push(wrap(`Each cell: enqueue to handler start, p50 / p99, and the CPU instructions per job of the worker, `
            + `the producer and the database${repeats > 1 ? `, the medians of ${repeats} runs` : ''}. The realistic job alone, without a queue, takes ${work.msPerJob.toFixed(1)} `
            + `ms, ${fixed(workWorker / work.jobs / 1e6)} M instructions in its process and `
            + `${fixed(workDb / work.jobs / 1e6)} M in the database: its rows count those too.`));
    }

    return parts.join('\n\n');
}

/**
 * @param {Row | undefined} row of idle
 * @returns {string} its instructions per second of all its processes, and its connections; why it sat out
 */
function idleCell(row) {
    if (!row) {
        return '—';
    }

    if (row.disqualified) {
        return 'disqualified';
    }

    if (row.skipped) {
        return 'too many connections';
    }

    const perSecond = sum(['worker', 'producer', 'db'].map(role => instructionsOf(row[role]) ?? 0)) / row.seconds / 1e6;

    const share = coreShare(row);

    return `${fixed(perSecond)} M/s${share === undefined ? '' : ` (${ofCore(share)})`}, `
        + `${(row.workerConnections ?? 0) + (row.producerConnections ?? 0)}`;
}

/**
 * Idle at each count of names: phase A's 1000 and the names part's.
 * @returns {string} empty before run.mjs measured them
 */
function namesSweep() {
    const counts = /** @type {number[]} */ (compare.machines.names?.counts);

    if (!counts) {
        return '';
    }

    const all = ascending([...counts, 1000]);
    const body = table([
        ['Library', ...all.map(count => `${count.toLocaleString('en-US')} names`)],
        ...TRACKS.map(track => [track.name].concat(all.map(names => idleCell(runOf(track, 'idle', { names }))))),
    ]);
    const skipped = TRACKS.flatMap((track) => {
        const row = runOf(track, 'idle', { names: Math.max(...all) });

        return row?.skipped ? [`${track.name}: ${row.skipped}`] : [];
    });

    return [
        body,
        wrap(`Each cell: the CPU instructions per second of the worker, the producer and the database, ${
            TRACKS.some(track => all.some(names => coreShare(runOf(track, 'idle', { names })) !== undefined))
                ? `their CPU time in % ${coreOf(compare.machines.names)}, `
                : ''}and the connections of the worker and the producer.`),
        ...skipped.length
            ? [wrap(`Not run at ${Math.max(...all).toLocaleString('en-US')} names: ${skipped.join('; ')}.`)]
            : [],
    ].join('\n\n');
}

/**
 * @param {Row | undefined} row of the noisy neighbor or its quiet run
 * @returns {string} its latencies
 */
function latenciesOf(row) {
    if (!row) {
        return '—';
    }

    if (row.disqualified) {
        return 'disqualified';
    }

    return `${row.latencyP50Ms} / ${row.latencyP99Ms} ms${row.keptUp ? '' : ' (behind)'}`;
}

/**
 * @param {Row | undefined} row of the noisy neighbor
 * @returns {string} the burst's jobs that it ran per second
 */
const burstRate = row => (row && !row.disqualified
    // The worker's own window, which counted them: run.mjs's readings span a little more
    ? rate(row.burstCompleted / Number(compare.machines.names?.windowSeconds ?? row.seconds))
    : '');

/**
 * The noisy neighbor: the latencies of the other names' jobs, without and with the burst of one name.
 * @returns {string} empty before run.mjs measured them
 */
function noisyNeighbor() {
    const setup = compare.machines.names;

    if (!setup) {
        return '';
    }

    const body = table([
        ['Library', 'Other names, quiet: p50 / p99', 'With the burst: p50 / p99', 'Burst jobs run per second'],
        ...TRACKS.flatMap((track) => {
            const [quiet, noisy] = [runOf(track, 'quiet'), runOf(track, 'noisy')];

            return quiet || noisy ? [[track.name, latenciesOf(quiet), latenciesOf(noisy), burstRate(noisy)]] : [];
        }),
    ]);

    return `${body}\n\n${wrap(`Enqueue to handler start of the ${setup.rate} jobs per second of the other names, in `
        + `a window of ${setup.windowSeconds} s. At most ${IDLE_NAME_LIMIT} jobs of a name run at once: the burst's `
        + `${setup.burst.toLocaleString('en-US')} jobs of ${setup.burstWaitMs} ms each can run at most `
        + `${IDLE_NAME_LIMIT * 1000 / setup.burstWaitMs} per second.`)}`;
}

/**
 * @param {Row} row of the resilience
 * @param {string[]} fields
 * @returns {string[]} its cells, or its error in the first and dashes
 */
function resilienceCells(row, fields) {
    if (row.error) {
        return [`failed: ${row.error.split('\n')[0].slice(0, 80)}`, ...fields.slice(1).map(() => '')];
    }

    return fields.map((field) => {
        if (field === 'latency') {
            return row.latencyP50Ms === null ? '—' : `${row.latencyP50Ms} / ${row.latencyP99Ms} ms`;
        }

        // No worker exited: none of their jobs in flight
        const value = field === 'notRerun' && row.workerRestarts === 0 && !('inFlight' in row) ? 0 : row[field];

        if (value === null || value === undefined) {
            return '—';
        }

        return field.endsWith('Seconds') ? `${value.toFixed(1)} s` : String(value);
    });
}

/**
 * @param {string} scenario
 * @param {string[]} header
 * @param {string[]} fields
 * @returns {string} the table of a scenario of the resilience
 */
function resilienceTable(scenario, header, fields) {
    return table([
        ['Library', ...header],
        ...TRACKS.flatMap((track) => {
            const row = runOf(track, `resilience-${scenario}`);

            return row ? [[track.name, ...resilienceCells(row, fields)]] : [];
        }),
    ]);
}

/**
 * The resilience: the database restart, the worker killed, and PgBouncer in transaction mode.
 * @param {string} [killChart] the kill's chart, before its table
 * @returns {string} empty before run.mjs measured them
 */
function resilience(killChart = '') {
    const setup = compare.machines.resilience;

    if (!setup) {
        return '';
    }

    return [
        `The database server restarts ${setup.eventSeconds + (setup.warmupSeconds ?? 5)} s into the load:`,
        resilienceTable('restart', ['Lost', 'Ran twice', 'Rows without their job', 'Longest pause', 'Worker restarts',
            'Their jobs in flight, not run again', 'Failed sends'], ['lost', 'duplicates', 'orphans', 'pauseSeconds',
            'workerRestarts', 'notRerun', 'failed']),
        `The worker is killed (kill -9) ${setup.eventSeconds + (setup.warmupSeconds ?? 5)} s into the load, while jobs `
        + `of ${setup.killJobMs} ms `
        + 'run, and starts again at once:',
        ...killChart ? [killChart] : [],
        resilienceTable(
            'kill',
            ['Jobs in flight', 'Ran again after', `Not run again in ${setup.killDrainSeconds ?? 300} s`, 'Lost', 'Ran twice'],
            ['inFlight', 'rerunSeconds', 'notRerun', 'lost', 'duplicates'],
        ),
        wrap('Through PgBouncer in transaction mode, which gives a connection to a client for one transaction only: a '
            + 'LISTEN does not stay, so a library that wakes on NOTIFY waits for its poll instead (every 5 s here, or '
            + 'its own default):'),
        resilienceTable('pgbouncer', ['Lost', 'p50 / p99', 'Worker restarts', 'Failed sends'],
            ['lost', 'latency', 'workerRestarts', 'failed']),
    ].join('\n\n');
}

/**
 * @param {Row | undefined} row of the workers
 * @returns {string} its jobs per second and its instructions per job
 */
function workersCell(row) {
    if (!row) {
        return '—';
    }

    const perJob = sum(['worker', 'db'].map(role => instructionsOf(row[role]) ?? 0)) / row.completed / 1e6;

    return `${rate(row.jobsPerSecond)}${row.drained ? '+' : ''}/s, ${fixed(perJob)} M`;
}

/**
 * The workers: jobs per second of 1 to 8 worker processes on one backlog.
 * @returns {string} empty before run.mjs measured them
 */
function scaleOut() {
    const setup = compare.machines.workers;

    if (!setup) {
        return '';
    }

    const counts = /** @type {number[]} */ (setup.counts);
    const body = table([
        ['Library', ...counts.map(count => `${count} ${count === 1 ? 'worker' : 'workers'}`)],
        ...TRACKS.flatMap((track) => {
            const rows = counts.map(processes => runOf(track, 'workers', { processes }));

            return rows.some(Boolean) ? [[track.name].concat(rows.map(workersCell))] : [];
        }),
    ]);

    // The workers share the machine's threads with the database: how far they scale depends on them
    const machine = machineName({ cpu: setup.cpu, cores: setup.cores });

    return `${body}\n\n${wrap(`Each cell: the jobs per second of all the workers, ${setup.concurrency} slots each, on a `
        + `backlog of ${setup.backlog.toLocaleString('en-US')} jobs, and the CPU instructions per job of the workers and `
        + `the database. +: the backlog ran out in the window, a lower bound.${machine ? ` On an ${machine}.` : ''}`)}`;
}

/**
 * @param {Row | undefined} row of the sweep
 * @returns {string} its jobs per second, or why it has none
 */
function sweepCell(row) {
    if (!row) {
        return '—';
    }

    if (row.disqualified) {
        return 'disqualified';
    }

    if (row.skipped) {
        return 'too many connections';
    }

    if (row.error) {
        return 'failed';
    }

    return `${rate(row.jobsPerSecond)}${row.drained ? '+' : ''}/s`;
}

/**
 * @param {number[]} counts
 * @param {number[]} workerCounts
 * @param {(track: Track, names: number, workers: number) => Row | undefined} find
 * @returns {string} The sweep's note of the libraries left out, after a blank line; empty without any
 */
function sweepDisqualified(counts, workerCounts, find) {
    const out = TRACKS.flatMap((track) => {
        const reason = counts.flatMap(count => workerCounts.map(workers => find(track, count, workers)?.disqualified))
            .find(Boolean);

        return reason ? [`${track.name}: ${reason}`] : [];
    });

    return out.length ? `\n\n${wrap(`Disqualified: ${out.join('; ')}.`)}` : '';
}

/**
 * The throughput by lanes: jobs per second of one backlog over 1 to 1000 lanes, with 1 and 4 workers.
 * @returns {string} empty before run.mjs measured it
 */
function sweep() {
    const setup = compare.machines.sweep;

    if (!setup) {
        return '';
    }

    if (!setup.backlogPerWorker) {
        throw new Error('the sweep in results.json is from before its backlog per worker: rerun --only sweep');
    }

    const counts = /** @type {number[]} */ (setup.lanes);
    const workerCounts = /** @type {number[]} */ (setup.workers);
    /** @type {(track: Track, names: number, workers: number) => Row | undefined} */
    const find = (track, names, workers) => compare.perf.find((/** @type {Row} */ row) => row.library === track.id
        && row.workload === 'sweep' && rowDialect(row) === track.dialect && row.names === names
        && row.workers === workers);
    const body = table([
        ['Library', ...counts.map(count => `${count.toLocaleString('en-US')} ${count === 1 ? 'lane' : 'lanes'}`)],
        ...TRACKS.flatMap((track) => {
            const rows = counts.map(count => workerCounts.map(workers => find(track, count, workers)));

            // A label the same for each worker count, once: `disqualified`, not `disqualified / disqualified`
            const cells = rows.map((pair) => {
                const texts = pair.map(sweepCell);

                return texts.every(text => text === texts[0]) && !/\d/u.test(texts[0]) ? texts[0] : texts.join(' / ');
            });

            return rows.flat().some(Boolean) ? [[track.name, ...cells]] : [];
        }),
    ]);
    const machine = machineName({ cpu: setup.cpu, cores: setup.cores });

    return `${body}\n\n${wrap(`Each cell: the jobs per second of ${and(workerCounts.map(String))} workers, empty jobs, `
        + `on a backlog of `
        + `${setup.backlogPerWorker.toLocaleString('en-US')} jobs per worker spread over the lanes, enqueued to the `
        + `lanes in turn; each worker `
        + `${setup.concurrency} slots, and a lane's limit as high, so that only the number of lanes changes. Read every `
        + `${span(setup.everySeconds)} of a ${span(setup.sweepSeconds)} window: from the first reading at half `
        + `the median or more (before, the library starts) to the end of the backlog. +: the backlog ran out within `
        + `a reading or two: the rate of them all, the start included, a lower bound. `
        + `Too many connections: the library's connections at that many lanes would pass the server's limit. `
        + `Graphile Worker starts its runners, one per lane, one after another: at 1000 lanes, it took about 45 `
        + `minutes, and most of them started after the window.${machine ? ` On an ${machine}.` : ''}`)}${
        sweepDisqualified(counts, workerCounts, find)}`;
}

/** @type {(n: number) => string} bytes in MB */
const megabytes = n => `${(n / 1e6).toFixed(1)} MB`;

/**
 * The soak: each library's storage, dead rows and latencies through an hour at the soak's rate.
 * @returns {string} empty before run.mjs measured them
 */
function soak() {
    const setup = compare.machines.soak;

    if (!setup) {
        return '';
    }

    // A reading's part of the soak: 5 min of the hour
    const part = span(setup.everySeconds);
    const body = table([
        ['Library', `Storage, after ${part} → end`, 'Dead rows, most', 'Autovacuum runs', `p99, first → last ${part}`,
            'Worker memory, first → last'],
        ...TRACKS.flatMap((track) => {
            const row = runOf(track, 'soak');

            if (!row) {
                return [];
            }

            const { storage = [], progress = [] } = row;
            // The readings that worked: a failed one has no bytes
            const read = storage.filter((/** @type {Row} */ entry) => Number.isFinite(entry.bytes));
            const [first, last] = [read[0], read.at(-1)];
            const [early, late] = [progress[0], progress.at(-1)];
            const dead = storage.map((/** @type {Row} */ entry) => entry.deadRows).filter(Number.isFinite);

            return [[
                `${track.name}${row.keptUp ? '' : ' (behind)'}`,
                first && last ? `${megabytes(first.bytes)} → ${megabytes(last.bytes)}` : '—',
                dead.length ? Math.max(...dead).toLocaleString('en-US') : '—',
                String(last?.autovacuums ?? '—'),
                early && late ? `${latencyMs(early.latencyP99Ms)} → ${latencyMs(late.latencyP99Ms)} ms` : '—',
                early && late ? `${Math.round(early.rssMB)} → ${Math.round(late.rssMB)} MB` : '—',
            ]];
        }),
    ]);

    return `${body}\n\n${wrap(`${setup.rate} jobs per second on the ${setup.names} names for `
        + `${span(setup.soakSeconds ?? setup.seconds)}, all the libraries at once, each with a server of its own. `
        + `Read every ${part}: the storage (PostgreSQL's files of the database, Redis's memory), the dead rows and the `
        + `autovacuum runs of the queue's tables; the worker's latencies and memory of each ${part}.`)}`;
}

/**
 * @param {Row | undefined} row of the lanes
 * @param {number} expected the jobs that the producers should have sent
 * @returns {string} when its backlog ran out, and the p99 of the new jobs at the end
 */
function lanesCell(row, expected) {
    if (!row) {
        return '—';
    }

    if (row.disqualified) {
        return 'disqualified';
    }

    if (row.error) {
        return 'failed';
    }

    // The producers could not send at the rate: the library's enqueue, in its business transaction
    const sent = row.enqueued < 0.95 * expected ? `, sent ${rate(row.enqueued / row.seconds)}/s` : '';

    // Behind a backlog that is not gone, the new jobs may not start at all
    const latencies = row.steadyStarted
        ? `${latencyMs(row.latencyP50Ms)} / ${latencyMs(row.latencyP99Ms)} ms`
        : 'no new job started';

    return `${row.drainedAtSeconds === null ? 'not empty' : `**${row.drainedAtSeconds} s**`}, ${latencies}${sent}`;
}

/**
 * The lanes: for each backlog per lane, when it ran out and the latencies of the new jobs in the last minute.
 * @returns {string} empty before run.mjs measured them
 */
function manyLanes() {
    const setup = compare.machines.lanes;

    if (!setup) {
        return '';
    }

    const sizes = /** @type {number[]} */ (setup.backlogs);
    const expected = setup.rate * setup.laneSeconds;
    const body = table([
        ['Library', ...sizes.map(size => `${size.toLocaleString('en-US')} per lane`)],
        ...TRACKS.flatMap((track) => {
            const rows = sizes.map(size => lanesRun(track, size));

            return rows.some(Boolean) ? [[track.name, ...rows.map(row => lanesCell(row, expected))]] : [];
        }),
    ]);
    const out = TRACKS.flatMap((track) => {
        const reason = sizes.map(size => lanesRun(track, size)?.disqualified).find(Boolean);

        return reason ? [`${track.name}: ${reason}`] : [];
    });
    const machine = machineName({ cpu: setup.cpu, cores: setup.cores });

    return [
        body,
        wrap(`Each cell: the time until the backlog ran out (not empty: jobs of it still waited at the end), and the `
            + `p50 / p99 of the new jobs, enqueue to start, in the last minute. ${setup.lanes} lanes, each with its `
            + `backlog to start with; ${setup.producers} producers send ${setup.rate.toLocaleString('en-US')} new jobs `
            + `per second to the lanes in turn, each in a transaction with a business row, for ${span(setup.laneSeconds)}; `
            + `${setup.workers} workers run the realistic job, at most ${setup.nameConcurrency} jobs of a lane and `
            + `${setup.concurrency} in all in each worker (BullMQ, Graphile Worker, River and Izi Queue have no cap across `
            + `lanes: up to ${setup.lanes * setup.nameConcurrency} in each worker). No ANALYZE or VACUUM but autovacuum's. Sent: the producers `
            + `fell behind the rate.${machine ? ` On an ${machine}.` : ''}`),
        ...out.length ? [wrap(`Disqualified: ${out.join('; ')}.`)] : [],
    ].join('\n\n');
}

/**
 * @param {number[]} values
 * @returns {number} how far apart they are: (largest − smallest) / smallest; 0 for fewer than 2
 */
function spread(values) {
    const sorted = ascending(values.filter(Number.isFinite));

    return sorted.length < 2 || !sorted[0] ? 0 : (/** @type {number} */ (sorted.at(-1)) - sorted[0]) / sorted[0];
}

/**
 * @param {number} ratio
 * @returns {string} a percentage, rounded up: "4%", "0.3%" below 1%
 */
function percent(ratio) {
    const value = ratio * 100;

    // Up, so "at most" holds; less a hair, so 4.0000001 stays 4
    return value < 1 ? `${(Math.ceil((value * 10) - 1e-9) / 10).toFixed(1)}%` : `${Math.ceil(value - 1e-9)}%`;
}

/**
 * @param {any} sample a run of a row's `samples`
 * @param {string[]} roles
 * @returns {number} the instructions of the roles in the run
 */
const sampleInstructions = (sample, roles) => sum(roles.map(role => sample[role] ?? 0));

/**
 * @param {string} workload
 * @param {(sample: any, row: Row) => number} value of a run: a sample of the row
 * @param {(a: number[]) => number} measure of the values of a track's runs
 * @param {RunOptions} [options]
 * @returns {{ track: Track, value: number } | undefined} the track whose runs differ most, by measure; none without
 *     a track of 2 runs or more
 */
function widest(workload, value, measure, options) {
    /** @type {{ track: Track, value: number } | undefined} */
    let found;

    for (const track of TRACKS) {
        const row = runOf(track, workload, options);
        const samples = /** @type {any[]} */ (row?.samples ?? []);

        if (row && samples.length > 1) {
            const candidate = { track, value: measure(samples.map(sample => value(sample, row))) };

            if (!found || candidate.value > found.value) {
                found = candidate;
            }
        }
    }

    return found;
}

/**
 * @param {number} n
 * @returns {string} "one", or the number
 */
function countOf(n) {
    return n === 1 ? 'one' : String(n);
}

/**
 * The runs of the jobs and the schedules, and how far apart the runs of a library are: from the `samples` of the rows.
 * A results.json of one run each (no `repeats`) says so, as before.
 * @returns {string} an item of the conditions
 */
function runsText() {
    const jobs = compare.machines.perf?.repeats ?? 1;
    // Before phase B had a count of its own, it ran as many times as phase A
    const timing = compare.machines.perf?.timingRepeats ?? jobs;
    const cron = compare.machines.cron?.repeats ?? 1;
    // Without throughput rows: as before they existed
    const throughput = throughputRows.length ? compare.machines.throughput?.repeats ?? 1 : timing;

    if (jobs < 2 && cron < 2 && timing < 2 && throughput < 2) {
        return '**One run:** differences of about 10% are noise.';
    }

    const count = jobs === cron && jobs === timing && jobs === throughput
        ? `${jobs} of each`
        : `${jobs} of each workload for the instructions and statements, ${countOf(timing)} for the latencies, `
            + `${throughputRows.length ? `${countOf(throughput)} for the throughput, ` : ''}${countOf(cron)} for the `
            + 'schedules';
    /** @type {[string, ReturnType<typeof widest>][]} */
    const apart = [];

    if (jobs > 1) {
        apart.push(
            ['in instructions per job', widest('steady', sample => (
                sampleInstructions(sample, ['worker', 'producer', 'db']) / sample.completed
            ), spread)],
            // The worker, the producer and the database, as the idle chart counts them
            ['in idle instructions per second', widest('idle', (sample, row) => (
                sampleInstructions(sample, ['worker', 'producer', 'db']) / (sample.seconds ?? row.seconds)
            ), spread)],
        );
    }

    if (throughputRows.length && throughput > 1) {
        apart.push(['in jobs per second', widest('throughput', sample => sample.jobsPerSecond, spread, { names: 1 })]);
    }

    if (cron > 1) {
        apart.push(['in instructions per schedule slot', widest('cron-fire', (sample, row) => (
            sampleInstructions(sample, ['worker', 'db']) / (sample.seconds ?? row.seconds)
        ), spread, { processes: 3 })]);
    }

    const parts = apart.flatMap(([what, found]) => (
        found ? [`${percent(found.value)} ${what} (${found.track.name})`] : []
    ));
    let text = `**Runs:** ${count}; the numbers of several runs are medians.`;

    if (parts.length) {
        text += ` The runs of a library differ by at most ${and(parts)}`;
    }

    const latency = timing > 1
        ? widest('steady', sample => sample.latencyP50Ms, values => Math.max(...values) - Math.min(...values), {
                timing: true,
            })
        : undefined;

    if (latency) {
        const by = latency.value ? `by at most ${latency.value} ms (${latency.track.name})` : 'by less than 1 ms';

        text += parts.length ? `; their p50 latencies ${by}` : ` The p50 latencies of a library's runs differ ${by}`;
    }

    return parts.length || latency ? `${text}.` : text;
}

/**
 * @returns {string} the conditions of the run, as a list
 */
function conditions() {
    const { machines, dates } = compare;
    const perf = machines.perf;
    const machine = machineName(perf) ?? 'unknown machine';
    /**
     * @param {Record<string, string>} [own] The dates of the parts of a library measured in a run of its own.
     * @returns {string[]} The days of the rows.
     */
    const daysOf = (own = {}) => [...new Set(['perf', throughputRows.length && 'throughput', 'cron']
        .flatMap(part => (part && (own[part] ?? dates[part])) || []).map(day))];
    const runDays = daysOf();
    // sqlane: the checkout of the run, which the date names; its package.json version is the last release, not the code
    const versions = LIBS.map(({ id, name, versionName }) => (id === 'sqlane'
        ? `sqlane (measured on ${and(daysOf(dates.libraries?.sqlane))})`
        : `${versionName ?? name} ${versionOf(id)}`));
    // `bench:vs-other-libs --libs`: the rows of these libraries come from a run of their own
    /** The parts that the conditions date, and what their rows are */
    const DATED = { perf: 'jobs', throughput: 'throughput', cron: 'schedules' };
    const ownRuns = Object.entries(dates.libraries ?? {}).flatMap(([id, own]) => {
        // Only the dated parts that it ran on its own: its other rows come from the run of all
        const parts = Object.keys(DATED).filter(part => own[part] && (part !== 'throughput' || throughputRows.length));

        if (!parts.length) {
            return [];
        }

        const later = parts.every(part => !dates[part] || own[part] > dates[part]);
        const ownDays = [...new Set(parts.map(part => day(own[part])))];
        const mainDays = [...new Set(parts.map(part => day(dates[part])))];
        const when = ownDays.join(', ') === mainDays.join(', ') ? 'the same day' : `on ${and(ownDays)}`;
        const run = later ? 'a later run' : 'another run';
        const name = LIBS.find(lib => lib.id === id)?.name ?? id;
        const rows = parts.length === Object.keys(DATED).length
            ? `**${name}'s rows**`
            : `**${name}'s ${and(parts.map(part => DATED[/** @type {keyof typeof DATED} */ (part)]))} rows**`;

        return [`${rows} come from ${run} than those of the other libraries, ${when}, on the same machine, with the `
            + 'same procedure.'];
    });
    const parallel = [...new Set([machines.perf.parallel, machines.cron.parallel])];
    const latency = perf.latency
        ? `${perf.latency.oneWayMs} ms each way on the container's loopback (netem), so each round trip between a `
        + `process and its database takes ${perf.latency.roundTripMs} ms.`
        : 'none added: the round trips are those of the loopback.';
    const counted = perf.kernelCounted
        ? 'user and kernel instructions'
        : 'user-space instructions only (the kernel is not counted)';
    const items = [
        `**Measured** on ${and(runDays)}, on ${article(machine)} ${machine}. The databases and the `
        + 'libraries run in one container ([linux.dockerfile](../bench/compare/linux.dockerfile)): '
        + `Debian ${container.debian}, Node.js ${compare.node.replace(/^v/u, '')}, PostgreSQL ${container.postgres} `
        + `and Redis ${container.redis}.`,
        `**Versions:** ${versions.join(', ')}.`,
        ...ownRuns,
        `**Network:** ${latency}`,
        '**Workers:** one worker process with 8 concurrent jobs; pg-boss has its slots per queue, so up to 8 per job '
        + 'name.',
        `**Instructions** are ${counted} of every process of a library and of its database. They come from up to `
        + `${parallel[0]} runs at once${parallel.length > 1 ? ` (the schedules: ${parallel[1]})` : ''}; times come `
        + 'from one library at a time.',
        runsText(),
        '**BullMQ on Redis** syncs its append-only file every second (`appendfsync everysec`), so a crash can lose up '
        + 'to a second of jobs.',
    ];

    return items.map(item => wrap(item, '- ')).join('\n');
}

/**
 * The rows of the backends table, in order: one operation of each scenario of `pnpm bench:regression`
 * (bench/regression/ab.mjs), at its steady load. Statements and instructions come from the same run, so they describe
 * the same operation. The statement-only scenarios of bench/regression/scenarios.mjs (`pnpm bench:statements`) have no
 * row.
 * @type {Record<string, string>}
 */
const HOT_PATHS = {
    enqueue: '`enqueue`, in a transaction of its own',
    enqueue_many: '`enqueueMany` of 100 jobs',
    run: 'A job: its enqueue, claim, run and completion, over 1000 lanes',
    idle: 'A second of a worker with 1000 lanes and no job',
    global_limits: 'A job with one of 100 keys of a global limit of 1: its enqueue, claim, run and completion',
    global_rate_limits:
        'A job with one of 100 keys of a global rate limit of 1/s: its enqueue, claim, run and completion',
    schedule: 'A schedule firing, one of 1000 `every: \'10s\'` schedules',
    reply: 'A job enqueued with `replyTo` and its reply job: the enqueue, the claims, runs and completions of both',
};

/**
 * @returns {string} sqlane on each backend: a table, and where its numbers come from
 */
function backends() {
    const names = Object.keys(HOT_PATHS);
    const measured = new Set([...(regression?.instructions.keys() ?? [])].map(key => key.slice(0, key.lastIndexOf('/'))));
    const unknown = [...measured].filter(name => !HOT_PATHS[name]);

    if (unknown.length) {
        throw new Error(`bench/regression/results.json has scenarios without a row in HOT_PATHS: ${unknown.join(', ')}`);
    }

    // The servers of the run, "PostgreSQL 17.11"…; the family alone when the file has no version
    const servers = DIALECTS.map(({ dialect, name }) => ({
        dialect,
        title: regression?.servers.find(server => server.startsWith(`${name} `)) ?? name,
    }));
    /**
     * @param {string} scenario
     * @param {string} dialect
     * @returns {string} "statements · instructions" per operation
     */
    const cell = (scenario, dialect) => {
        const statements = regression?.statements.get(`${scenario}/${dialect}`);
        const instructions = regression?.instructions.get(`${scenario}/${dialect}`);

        if (statements === undefined || instructions === undefined) {
            return '—';
        }

        return `${statements < 1 ? statements.toFixed(3) : statements.toFixed(2)} · ${precise(mega(instructions))} M`;
    };
    const rows = names.map(scenario => (
        [HOT_PATHS[scenario]].concat(servers.map(({ dialect }) => cell(scenario, dialect)))
    ));
    const header = ['Per operation: statements · instructions', ...servers.map(server => server.title)];
    let source = 'Statements and CPU instructions of the sqlane processes and the database server, under steady load '
        + '(`pnpm bench:regression`), without network delay';

    if (regression) {
        const when = regression.date ? `, ${day(regression.date)}` : '';
        const on = regression.machine ? `, on ${article(regression.machine)} ${regression.machine}` : '';
        const user = regression.kernelCounted === false ? ', user space only' : '';
        // A scenario newer than the run: its row shows —
        const missing = rows.some(row => row.includes('—')) ? '; —: not measured yet' : '';

        source += `${when}${on}${user}${missing}.`;
    } else {
        source += '; —: not measured yet.';
    }

    return [table([header, ...rows]), wrap(source)].join('\n\n');
}

/**
 * @param {number[]} values
 * @param {(n: number) => string} format
 * @returns {string} "a–b", lowest first
 */
const spanOf = (values, format) => range(ascending(values).map(format));
/**
 * @param {number} n
 * @returns {string} n with a thousands separator
 */
const thousands = n => n.toLocaleString('en-US');

/**
 * @param {{ others: number[], redis: number | undefined }} totals of a chart
 * @returns {number[]} the other libraries' on PostgreSQL, and BullMQ's on Redis when the run has it
 */
const withRedis = ({ others, redis }) => (redis === undefined ? others : [...others, redis]);

/**
 * The README's performance summary: sqlane next to the range of the other queues, one row per measure, throughput
 * included, which sqlane doesn't win. The charts stay on the performance page.
 * @returns {string}
 */
function readme() {
    const others = LIBS.length - 1;
    const steady = latencyChart.bars.map(({ track }) => ({
        track,
        row: /** @type {Row} */ (runOf(track, 'steady', { timing: true })),
    }));
    const sqlaneSteady = /** @type {Row} */ (steady.find(({ track }) => track.id === 'sqlane')?.row);
    const otherSteady = steady.filter(({ track }) => track.id !== 'sqlane').map(({ row }) => row);
    const cpu = totals(cpuChart);
    const statements = totals(statementsChart);
    const idle = totals(idleChart);
    const idleShares = TRACKS.map(track => ({ track, share: coreShare(runOf(track, 'idle')) }));
    const sqlaneIdleShare = idleShares.find(({ track }) => track.id === 'sqlane')?.share;
    // The bars of the M/s range: each needs its share, or the % range would cover fewer libraries
    const ranged = idleChart.bars.filter(({ track, parts }) => track.id !== 'sqlane' && parts.length);
    const otherIdleShares = ranged.map(({ track }) => idleShares.find(entry => entry.track === track)?.share);
    const idleCore = sqlaneIdleShare !== undefined && otherIdleShares.length > 0
        && otherIdleShares.every(share => share !== undefined);
    const idleRange = idleCore ? spanOf(/** @type {number[]} */ (otherIdleShares), n => ofCore(n).slice(0, -1)) : '';
    const p50s = otherSteady.map(row => row.latencyP50Ms);
    const p99s = otherSteady.map(row => row.latencyP99Ms);
    const rows = [
        ['CPU instructions per job', `**${fixed(cpu.sqlane)} M**`, `${spanOf(withRedis(cpu), fixed)} M`],
        ['SQL statements per job ¹', `**${statements.sqlane.toFixed(1)}**`, spanOf(statements.others, n => n.toFixed(1))],
        [
            `Idle CPU, all processes, 1000 names${disqualifiedIdle().length ? ' ²' : ''}`,
            `**${fixed(idle.sqlane)} M/s${idleCore ? ` · ${ofCore(/** @type {number} */ (sqlaneIdleShare))}` : ''}**`,
            `${spanOf(withRedis(idle), fixed)} M/s${idleCore ? ` · ${idleRange}%` : ''}`,
        ],
        [
            'Enqueue to handler start, p50 / p99',
            `**${sqlaneSteady.latencyP50Ms} / ${sqlaneSteady.latencyP99Ms} ms**`,
            `${spanOf(p50s, thousands)} / ${spanOf(p99s, thousands)} ms`,
        ],
    ];
    const notes = [
        `${pg}, ${jobsTrip}, empty handlers.${idleCore ? ` %: CPU time ${coreOf(compare.machines.perf)}.` : ''} `
        + `Lower is better${throughputChart ? ', except jobs per second' : ''}.`,
        '¹ The queues on PostgreSQL. BullMQ on Redis runs Redis commands, not SQL.',
    ];
    const out = disqualifiedIdle();

    if (out.length) {
        notes.push(`² Each name runs at most 4 jobs at once, so one name's long jobs never hold the others' slots. `
            + `${and(out.map(({ track }) => track.name))} cannot limit a name, so ${out.length > 1 ? 'they are' : 'it is'} `
            + 'left out.');
    }

    if (throughputChart) {
        const throughput = throughputChart.bars.map(({ track }) => ({
            track,
            row: /** @type {Row} */ (runOf(track, 'throughput', { names: 1 })),
        }));
        const sqlane = /** @type {Row} */ (throughput.find(({ track }) => track.id === 'sqlane')?.row);
        const otherRates = throughput.filter(({ track }) => track.id !== 'sqlane').map(({ row }) => row.jobsPerSecond);
        const drained = throughput.filter(({ row }) => row.drained).map(({ track }) => track.name);

        const mark = out.length ? '³' : '²';

        rows.push([
            `Jobs per second, one worker with 8 slots${drained.length ? ` ${mark}` : ''}`,
            `**${rate(sqlane.jobsPerSecond)}**`,
            spanOf(otherRates, rate),
        ]);

        if (drained.length) {
            notes.push(`${mark} The backlog of ${backlog.toLocaleString('en-US')} jobs ran out before the end of the run `
                + `for ${and(drained)}, so ${drained.length > 1 ? 'their rates are lower bounds' : 'its rate is a lower bound'}.`);
        }
    }

    return [
        table([['', 'sqlane', `${others} other queues`], ...rows]),
        ...notes.map(note => wrap(note)),
    ].join('\n\n');
}

/**
 * @param {Chart} chart
 * @param {string} text
 * @returns {string} the chart and the sentence under it
 */
const section = (chart, text) => `${picture(chart)}\n\n${wrap(text)}`;

// ---------------------------------------------------------------------------------------------------------------------
// Output

/**
 * Writes the file if its content changes.
 * @param {string} file
 * @param {string} content
 * @returns {boolean} it changed
 */
function update(file, content) {
    if (existsSync(file) && readFileSync(file, 'utf8') === content) {
        return false;
    }

    writeFileSync(file, content);

    return true;
}

/**
 * Rewrites the content between each pair of markers; the text outside them stays.
 * @param {string} file
 * @param {Record<string, string>} blocks by marker name
 * @returns {boolean} the file changed
 */
function fill(file, blocks) {
    let text = readFileSync(file, 'utf8');
    const name = relative(ROOT, file);

    for (const [marker, content] of Object.entries(blocks)) {
        const open = `<!-- generated:${marker} -->`;
        const close = `<!-- /generated:${marker} -->`;
        const start = text.indexOf(open);
        const end = text.indexOf(close);

        if (start === -1 || end === -1 || end < start) {
            throw new Error(`${name}: the markers ${open} … ${close} are missing or out of order`);
        }

        // An empty block: the two markers, one blank line apart
        text = `${text.slice(0, start + open.length)}\n\n${content ? `${content}\n\n` : ''}${text.slice(end)}`;
    }

    // A marker that nothing fills would stay empty
    const unknown = [...text.matchAll(/<!-- generated:([\w-]+) -->/gu)]
        .map(match => match[1])
        .filter(marker => !(marker in blocks));

    if (unknown.length) {
        throw new Error(`${name}: no content for the markers ${unknown.join(', ')}`);
    }

    return update(file, text);
}

mkdirSync(IMAGES, { recursive: true });

const plots = {
    names: namesPlot(), noisy: noisyPlot(), kill: killPlot(), workers: workersPlot(), soakStorage: soakPlot('storage'),
    soakP99: soakPlot('p99'), load: loadPlot(), connections: connectionsPlot(), idleNetwork: idleNetworkPlot(),
    lanesWaiting: lanesPlot('waiting'), lanesP99: lanesPlot('p99'),
};
const networkChart = networkChartOf();

if (networkChart) {
    CHARTS.push(networkChart);
}

/** @type {Plot[]} */
const PLOTS = Object.values(plots).filter(plot => plot !== null);
/**
 * @param {Plot | null} plot
 * @param {string} rest the block's text after it
 * @returns {string} the plot's picture before the text; the text alone without the plot
 */
const withPlot = (plot, rest) => (plot && rest ? `${plotPicture(plot)}\n\n${rest}` : rest);
const written = new Set();
let changed = 0;

for (const chart of CHARTS) {
    for (const theme of /** @type {const} */ (['light', 'dark'])) {
        const file = `${chart.name}_${theme}.svg`;

        written.add(file);
        changed += Number(update(join(IMAGES, file), svg(chart, theme)));
    }
}

for (const plot of PLOTS) {
    for (const theme of /** @type {const} */ (['light', 'dark'])) {
        const file = `${plot.name}_${theme}.svg`;

        written.add(file);
        changed += Number(update(join(IMAGES, file), plotSvg(plot, theme)));
    }
}

// The perf_ charts are this script's: one that it no longer draws is referenced nowhere
for (const file of readdirSync(IMAGES)) {
    if (/^perf_.*\.svg$/u.test(file) && !written.has(file)) {
        rmSync(join(IMAGES, file));
        console.log(`removed docs/images/${file}`);
        changed++;
    }
}

changed += Number(fill(PERF_DOC, {
    conditions: conditions(),
    cpu: section(cpuChart, cpuText()),
    statements: section(statementsChart, statementsText()),
    idle: `${section(idleChart, idleText())}\n\n${withPlot(plots.connections, idleConnections())}`,
    latency: section(latencyChart, latencyText()),
    // Empty without throughput rows
    throughput: throughputChart ? section(throughputChart, throughputText(throughputChart)) : '',
    // Empty without the enqueue's times, the connections and the memory (results.json before they were measured)
    enqueue: enqueueChart ? section(enqueueChart, enqueueText(enqueueChart)) : '',
    footprint: footprint(),
    network_and_disk: networkAndDisk(networkChart ? picture(networkChart) : '',
        plots.idleNetwork ? plotPicture(plots.idleNetwork) : ''),
    payload: payloadSizes(),
    load: withPlot(plots.load, underLoad()),
    names: withPlot(plots.names, namesSweep()),
    noisy: withPlot(plots.noisy, noisyNeighbor()),
    resilience: resilience(plots.kill ? plotPicture(plots.kill) : ''),
    workers: withPlot(plots.workers, scaleOut()),
    soak: withPlot(plots.soakStorage, withPlot(plots.soakP99, soak())),
    lanes: withPlot(plots.lanesWaiting, withPlot(plots.lanesP99, manyLanes())),
    sweep: sweep(),
    schedules: section(cronChart, schedulesText()),
    backends: backends(),
}));
changed += Number(fill(README, { readme: readme() }));

console.log(`${changed} file(s) changed; ${(CHARTS.length + PLOTS.length) * 2} charts in docs/images${regression
    ? ''
    : '; no bench/regression/results.json: the instructions of the backends table are —'}`);
