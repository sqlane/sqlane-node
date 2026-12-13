// Builds the website node.sqlane.com into site/, which GitHub Pages serves (.github/workflows/docs.yml):
// - /v<major>/: the docs of each major of docs/versions.json, built from its newest release tag with the VitePress of
//   that tag (docs/.vitepress), so a page shows what that major does. A major is published as long as it is listed.
// - /: a path without a listed major goes to the newest one, with its `#anchor`: /<page> and /latest/<page> are pages
//   that send there (`/api` → `/v12/api`), one per page of the newest major, and 404.html sends the others (`/v9/api`).
//   The domain is a setting of the repository (Pages), not a CNAME file: a deploy from a workflow ignores that file.
// - Each page of each major names its page in the newest major as canonical, or itself when the newest has none, so
//   search engines rank the newest docs, not an older major's copy of the same page.
// Usage: node scripts/build_site.js [--working-tree | --newest-from-head] (`pnpm site:build`)
// --working-tree builds this checkout, uncommitted changes included, as its own major instead of the tags: the check of
// a pull request. It also checks the relative links of the pages (the links of the Markdown), and that each anchor of
// docs/check/anchors.txt still exists, which the tags are not held to. To write the docs, `pnpm docs:dev` serves this
// checkout's docs with live reload.
// --newest-from-head builds the newest major from this checkout's commit, and the others from their tags: a deploy of
// main's docs before their release ("Run workflow" in docs.yml, source main). The newest is checked as with
// --working-tree.
import { execFileSync } from 'node:child_process';
import {
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const OUT = join(ROOT, 'site');
const DOMAIN = 'node.sqlane.com';
/** The anchors that must not disappear, in docs/ */
const ANCHORS = 'check/anchors.txt';
const DOCS_ON_GITHUB = 'https://github.com/sqlane/sqlane-node/blob/main/docs';
/**
 * The pages that left the site, and where their URLs now send, with their `#anchor`: GitHub makes the same anchors. The
 * design is for contributors, so it reads on GitHub; a link to node.sqlane.com/design#leases-and-stalls keeps working.
 * The upgrade guides read there too, from the Upgrading page: the READMEs of older versions on npm link their pages.
 *
 * @type {Record<string, string>}
 */
export const MOVED_PAGES = {
    design: `${DOCS_ON_GITHUB}/design.md`,
    ...Object.fromEntries(
        [5, 6, 7, 8, 9, 10, 11, 12].map(to => [`migrations/${to}`, `${DOCS_ON_GITHUB}/migrations/${to}.md`]),
    ),
};

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string, env?: Record<string, string> }} [options]
 * @returns {string} The output of the command, trimmed.
 */
function run(command, args, { cwd = ROOT, env } = {}) {
    return execFileSync(command, args, {
        cwd,
        encoding: 'utf8',
        // The child's env replaces the whole env: PATH and the others come along
        // oxlint-disable-next-line node/no-process-env
        env: { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'inherit'],
    }).trim();
}

/**
 * @param {unknown} value The contents of docs/versions.json.
 * @returns {number[]} The listed majors, newest first.
 */
export function parseVersions(value) {
    const majors = /** @type {{ majors?: unknown }} */ (value)?.majors;

    if (!Array.isArray(majors) || majors.length === 0 || !majors.every(m => Number.isSafeInteger(m) && m > 0)) {
        throw new Error('docs/versions.json: { "majors": [...] } with at least one major, such as { "majors": [12] }');
    }

    return [...new Set(/** @type {number[]} */ (majors))].toSorted((a, b) => b - a);
}

/**
 * @param {string} tag A release tag, such as `v12.3.1`.
 * @returns {number[]} Its major, minor and patch.
 */
function parts(tag) {
    return tag.slice(1).split('.').map(Number);
}

/**
 * @param {string[]} tags The git tags.
 * @param {number} major
 * @returns {string | undefined} The newest release tag of the major (`v12.3.1`); prereleases do not count.
 */
export function newestTag(tags, major) {
    return tags
        .filter(tag => /^v\d+\.\d+\.\d+$/u.test(tag) && parts(tag)[0] === major)
        .toSorted((a, b) => {
            const [x, y] = [parts(a), parts(b)];

            return y[0] - x[0] || y[1] - x[1] || y[2] - x[2];
        })[0];
}

/**
 * @param {number[]} majors The listed majors, newest first.
 * @param {string[]} tags The git tags.
 * @param {{ major: number, ref: string }} [head] The checkout's major and commit, when it builds the newest major
 *     (--newest-from-head).
 * @returns {{ major: number, ref: string, head: boolean }[]} What each major is built from: its newest release tag, or
 *     the checkout.
 */
export function buildSources(majors, tags, head) {
    if (head && head.major !== majors[0]) {
        throw new Error(`the checkout is major ${head.major}, not the newest of docs/versions.json (${majors[0]}): `
            + 'list its major there, or build from the tags');
    }

    return majors.map((major) => {
        if (major === head?.major) {
            return { major, ref: head.ref, head: true };
        }

        const tag = newestTag(tags, major);

        if (!tag) {
            throw new Error(`no release tag v${major}.x.y: remove ${major} from docs/versions.json`);
        }

        return { major, ref: tag, head: false };
    });
}

/** The links of the 404 page: paths in a major's docs, which every listed major has, and their text */
const NOT_FOUND_LINKS = [
    ['', 'Docs home'],
    ['quick-start', 'Quick start'],
    ['api', 'API reference'],
];

/**
 * @param {number[]} majors The listed majors, newest first.
 * @returns {string} The 404.html of the root. GitHub Pages serves it for every missing path, of every major: a path
 * without a listed major goes to the same path in the newest one, and a missing page of a listed major links its home,
 * a few of its pages, and a new issue that names the missing path. It looks like the docs: their logo, their colours,
 * and the colour theme that the docs' toggle chose (VitePress keeps it in localStorage).
 */
export function notFoundPage(majors) {
    const links = NOT_FOUND_LINKS
        .map(([path, text]) => `<li><a data-path="${path}" href="/v${majors[0]}/${path}">${text}</a></li>`)
        .join('\n');

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Page not found | sqlane</title>
<link rel="icon" href="/favicon.ico" sizes="32x32">
<link rel="icon" type="image/svg+xml" href="/v${majors[0]}/favicon.svg">
<script>
(() => {
    const majors = ${JSON.stringify(majors)};
    const { pathname, search, hash } = window.location;
    const match = /^\\/v(\\d+)(\\/.*)?$/u.exec(pathname);

    if (match && majors.includes(Number(match[1]))) {
        window.sqlaneHome = '/v' + match[1] + '/';
    } else {
        window.location.replace('/v' + majors[0] + (match ? match[2] ?? '/' : pathname) + search + hash);
    }

    let theme = 'auto';

    try {
        theme = localStorage.getItem('vitepress-theme-appearance') || 'auto';
    } catch {}

    if (theme === 'dark' || (theme !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches)) {
        document.documentElement.classList.add('dark');
    }
})();
</script>
<style>
/* The colours of the site: docs/.vitepress/theme/custom.css */
:root { --bg: #ffffff; --bg-soft: #f6f6f7; --text-1: #1f2328; --text-2: #57606a; --border: #e2e2e3; --brand: #405e7f; }
.dark { --bg: #21252b; --bg-soft: #2c313a; --text-1: #e2e2dc; --text-2: #9da5b4; --border: #383e4a; --brand: #8c9eb2; }
html { color-scheme: light; background: var(--bg); }
html.dark { color-scheme: dark; }
body { margin: 0; font: 16px/1.6 system-ui, sans-serif; color: var(--text-1); }
header { padding: 18px 32px; border-bottom: 1px solid var(--border); }
header img { display: block; height: 36px; }
.dark .light-only, html:not(.dark) .dark-only { display: none; }
main { max-width: 40rem; margin: 15vh auto; padding: 0 24px; }
.code { margin: 0; font: 600 14px/1 ui-monospace, monospace; color: var(--brand); }
h1 { margin: 12px 0 8px; font-size: 32px; line-height: 1.25; letter-spacing: -0.02em; }
p { margin: 0; color: var(--text-2); }
ul { display: flex; flex-wrap: wrap; gap: 12px; margin: 32px 0; padding: 0; list-style: none; }
ul a { display: block; padding: 6px 16px; border: 1px solid var(--border); border-radius: 20px; background: var(--bg-soft);
    color: var(--text-1); font-size: 14px; font-weight: 500; text-decoration: none; }
ul a:hover { border-color: var(--brand); }
ul li:first-child a { border-color: #405e7f; background: #405e7f; color: #ffffff; }
.report { font-size: 14px; }
.report a { color: var(--brand); }
</style>
</head>
<body>
<header>
<a data-path="" href="/v${majors[0]}/" aria-label="sqlane docs home">
<img class="light-only" src="/v${majors[0]}/logo_light.svg" alt="sqlane">
<img class="dark-only" src="/v${majors[0]}/logo_dark.svg" alt="sqlane">
</a>
</header>
<main>
<p class="code">404</p>
<h1>Page not found</h1>
<p>This page is not in this version of the docs. It may have moved, or the link may have a typo.</p>
<ul>
${links}
</ul>
<p class="report">Did a link in the docs or the README lead here?
<a id="report" href="https://github.com/sqlane/sqlane-node/issues/new">Report it on GitHub</a>.</p>
</main>
<script>
if (window.sqlaneHome) {
    for (const link of document.querySelectorAll('a[data-path]')) link.href = window.sqlaneHome + link.dataset.path;
}

document.getElementById('report').href += '?title=' + encodeURIComponent('Broken link: ' + window.location.pathname)
    + '&body=' + encodeURIComponent('This URL answered 404: ' + window.location.href + '\\nIt was linked from: ');
</script>
</body>
</html>
`;
}

/**
 * @param {string} target A path of the site, such as `/v12/api` or `/v12/`, or a URL of another site.
 * @returns {string} A page that sends its visitor to the target, with the query and the `#anchor` of its own URL. A
 * meta refresh alone would drop the anchor; it stays as the fallback without JavaScript.
 */
export function redirectPage(target) {
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>sqlane</title>
<link rel="canonical" href="${target.startsWith('/') ? `https://${DOMAIN}${target}` : target}">
<meta http-equiv="refresh" content="0; url=${target}">
<script>window.location.replace(${JSON.stringify(target)} + window.location.search + window.location.hash);</script>
</head>
<body><a href="${target}">sqlane docs</a></body>
</html>
`;
}

/**
 * @param {string} page The path of an HTML file in a build: `api.html`, `index.html`, `learn/job-lifecycle.html`.
 * @returns {string} Its URL in the build, without the base: `api`, ``, `learn/job-lifecycle`.
 */
function routeOf(page) {
    return page.replace(/(^|\/)index\.html$/u, '$1').replace(/\.html$/u, '');
}

/**
 * @param {string} html A page.
 * @param {string} url Its canonical URL.
 * @returns {string} The page with that canonical: in place of its own, or at the end of its head.
 */
export function withCanonical(html, url) {
    const tag = `<link rel="canonical" href="${url}">`;
    const own = /<link rel="canonical"[^>]*>/u;

    return own.test(html) ? html.replace(own, tag) : html.replace('</head>', `${tag}</head>`);
}

/**
 * @param {Map<string, string>} pages The HTML of each page of a build, by its path in the build (`api.html`).
 * @param {string} base The path of the build, such as `/v12/`.
 * @param {{ relative?: boolean }} [options] relative: also check the relative links (`./api#sqlaneenqueue`,
 * `../design`), which are the links of the Markdown. VitePress checks that their Markdown file exists, but not that
 * the URL it writes leads there: `features_vs_other_libs.md` became `./features_vs_other_libs`, a 404, as the page is
 * at `features-vs-other-libs`.
 * @returns {string[]} The internal links whose page or anchor does not exist, as `page → link`. VitePress checks the
 * pages of the links in Markdown, but not their anchors, nor the links of the theme.
 */
export function brokenLinks(pages, base, { relative = false } = {}) {
    /** @type {Map<string, Set<string>>} */
    const ids = new Map();

    for (const [page, html] of pages) {
        ids.set(page, new Set(Array.from(html.matchAll(/\sid="([^"]+)"/gu), match => decodeEntities(match[1]))));
    }

    const broken = [];

    for (const [page, html] of pages) {
        const url = new URL(`${base}${routeOf(page)}`, `https://${DOMAIN}`);

        for (const [, raw] of html.matchAll(/\shref="([^"]+)"/gu)) {
            const href = decodeEntities(raw);

            if (/^[a-z]+:|^\/\//iu.test(href) || (/^[^/#]/u.test(href) && !relative)) {
                continue;
            }

            const resolved = /^[^/#]/u.test(href) ? new URL(href, url) : undefined;
            const [path, hash] = resolved
                ? [decodeURIComponent(resolved.pathname), resolved.hash.slice(1)]
                : href.split('#');

            if ((path !== '' && !path.startsWith(base)) || /\.\w+$/u.test(path)) {
                continue;
            }

            const route = path === '' ? page : path.slice(base.length);
            const target = [route, `${route}.html`, `${route}${route === '' || route.endsWith('/') ? '' : '/'}index.html`]
                .find(candidate => ids.has(candidate));

            if (!target || (hash && !ids.get(target)?.has(decodeURIComponent(hash)))) {
                broken.push(`${page} → ${href}`);
            }
        }
    }

    return [...new Set(broken)];
}

/**
 * @param {string} text The keep-list of anchors (docs/check/anchors.txt): one `<page>#<anchor>` per line; a line
 *     starting with `#` and a blank line are comments.
 * @returns {string[]} Its entries, such as `api#sqlaneenqueue`.
 */
export function parseAnchors(text) {
    return text.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#'));
}

/**
 * @param {Map<string, string>} pages The HTML of each page of a build, by its path in the build (`api.html`).
 * @param {string[]} anchors The entries of the keep-list, such as `api#sqlaneenqueue`.
 * @returns {string[]} The entries whose page has no element with that id: a heading or an `<a id>`. Not the entries of
 *     a page of MOVED_PAGES: its URL sends to GitHub with the anchor, and GitHub makes the same anchors.
 */
export function missingAnchors(pages, anchors) {
    return anchors.filter((entry) => {
        const [route, id] = entry.split('#');

        if (Object.hasOwn(MOVED_PAGES, route)) {
            return false;
        }

        const html = pages.get(route === '' ? 'index.html' : `${route}.html`) ?? pages.get(`${route}/index.html`);

        return !html || !Array.from(html.matchAll(/\sid="([^"]+)"/gu), match => decodeEntities(match[1])).includes(id);
    });
}

/**
 * @param {string} text An attribute value of HTML.
 * @returns {string} The value with its entities decoded.
 */
function decodeEntities(text) {
    return text
        .replaceAll('&amp;', '&')
        .replaceAll('&quot;', '"')
        .replaceAll('&#39;', '\'')
        .replaceAll('&lt;', '<')
        .replaceAll('&gt;', '>');
}

/**
 * @param {string} dir A folder.
 * @param {string} [prefix] The path of the folder in the build.
 * @returns {Map<string, string>} The HTML files under the folder, by their path in it.
 */
function readPages(dir, prefix = '') {
    /** @type {Map<string, string>} */
    const pages = new Map();

    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = `${prefix}${entry.name}`;

        if (entry.isDirectory() && entry.name !== 'assets') {
            for (const [sub, html] of readPages(join(dir, entry.name), `${path}/`)) {
                pages.set(sub, html);
            }
        } else if (entry.name.endsWith('.html')) {
            pages.set(path, readFileSync(join(dir, entry.name), 'utf8'));
        }
    }

    return pages;
}

/**
 * Builds the docs of one checkout into site/v<major>/.
 *
 * @param {{ dir: string, major: number, majors: number[], ref: string, relative?: boolean }} build relative: also
 *     check the relative links (brokenLinks) and the anchors of the keep-list (missingAnchors)
 */
function buildMajor({ dir, major, majors, ref, relative = false }) {
    const docs = join(dir, 'docs');

    if (!existsSync(join(docs, '.vitepress'))) {
        throw new Error(`${ref} has no website (docs/.vitepress): remove ${major} from docs/versions.json`);
    }

    run('pnpm', ['install', '--frozen-lockfile'], { cwd: docs });

    const out = join(OUT, `v${major}`);

    run('pnpm', ['exec', 'vitepress', 'build', '--outDir', out], {
        cwd: docs,
        env: {
            SQLANE_DOCS_BASE: `/v${major}/`,
            SQLANE_DOCS_VERSIONS: JSON.stringify(majors),
            SQLANE_DOCS_REF: ref,
        },
    });

    const pages = readPages(out);
    const broken = brokenLinks(pages, `/v${major}/`, { relative });

    if (broken.length > 0) {
        throw new Error(`v${major} (${ref}): ${broken.length} broken links:\n${broken.join('\n')}`);
    }

    const missing = relative ? missingAnchors(pages, parseAnchors(readFileSync(join(docs, ANCHORS), 'utf8'))) : [];

    if (missing.length > 0) {
        throw new Error(`v${major} (${ref}): ${missing.length} anchors of docs/${ANCHORS} are gone; keep each with `
            + `<a id="…"></a>:\n${missing.join('\n')}`);
    }

    process.stdout.write(`v${major}: built from ${ref}\n`);
}

/**
 * Writes /<page> and /latest/<page> for each page of the newest major: pages that send there, with the `#anchor`. The
 * README and the JSDoc link `node.sqlane.com/api#sqlaneenqueue`: such a path answers 200 and lands on its heading,
 * where the 404 page would answer 404 first. Nothing is written when the newest major was not built (--working-tree
 * of another major).
 *
 * @param {number} latest The newest listed major.
 */
function writeRedirects(latest) {
    const dir = join(OUT, `v${latest}`);

    if (!existsSync(dir)) {
        return;
    }

    for (const page of readPages(dir).keys()) {
        if (page === '404.html') {
            continue;
        }

        const html = redirectPage(`/v${latest}/${routeOf(page)}`);

        for (const file of [...(page === 'index.html' ? [] : [page]), `latest/${page}`]) {
            mkdirSync(dirname(join(OUT, file)), { recursive: true });
            writeFileSync(join(OUT, file), html);
        }
    }
}

/**
 * Gives each page of each built major its canonical URL: the same page in the newest major, or itself when the newest
 * major has no such page. An older major is built from its tag, whose config cannot know a newer major, so the
 * canonical is set here, after all the builds.
 *
 * @param {number[]} majors The listed majors, the newest first.
 */
function writeCanonicals(majors) {
    const newestDir = join(OUT, `v${majors[0]}`);
    const newestPages = existsSync(newestDir) ? new Set(readPages(newestDir).keys()) : new Set();

    for (const major of majors) {
        const dir = join(OUT, `v${major}`);

        if (!existsSync(dir)) {
            continue;
        }

        for (const [page, html] of readPages(dir)) {
            if (page === '404.html') {
                continue;
            }

            const target = newestPages.has(page) ? majors[0] : major;

            writeFileSync(join(dir, page), withCanonical(html, `https://${DOMAIN}/v${target}/${routeOf(page)}`));
        }
    }
}

/**
 * Writes /<page>, /latest/<page> and /v<newest>/<page> for each page of MOVED_PAGES that the newest major does not
 * have: pages that send to its new home. A tag built before the page moved still has the page, which stays.
 *
 * @param {number} latest The newest listed major.
 */
function writeMovedPages(latest) {
    for (const [page, target] of Object.entries(MOVED_PAGES)) {
        if (existsSync(join(OUT, `v${latest}`, `${page}.html`))) {
            continue;
        }

        for (const file of [`${page}.html`, `latest/${page}.html`, `v${latest}/${page}.html`]) {
            mkdirSync(dirname(join(OUT, file)), { recursive: true });
            writeFileSync(join(OUT, file), redirectPage(target));
        }
    }
}

/** @returns {{ major: number, ref: string }} The major of this checkout's package.json, and its commit. */
function checkout() {
    const { version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

    return { major: Number(version.split('.')[0]), ref: run('git', ['rev-parse', 'HEAD']) };
}

function main() {
    const workingTree = process.argv.includes('--working-tree');
    const newestFromHead = process.argv.includes('--newest-from-head');
    const majors = parseVersions(JSON.parse(readFileSync(join(ROOT, 'docs/versions.json'), 'utf8')));

    if (workingTree && newestFromHead) {
        throw new Error('--working-tree or --newest-from-head, not both');
    }

    rmSync(OUT, { recursive: true, force: true });
    mkdirSync(OUT, { recursive: true });

    if (workingTree) {
        buildMajor({ dir: ROOT, majors, ...checkout(), relative: true });
    } else {
        const tags = run('git', ['tag', '--list', 'v*']).split('\n');
        const worktrees = mkdtempSync(join(tmpdir(), 'sqlane-site-'));

        try {
            for (const { major, ref, head } of buildSources(majors, tags, newestFromHead ? checkout() : undefined)) {
                if (head) {
                    buildMajor({ dir: ROOT, major, majors, ref, relative: true });
                    continue;
                }

                const dir = join(worktrees, `v${major}`);

                run('git', ['worktree', 'add', '--detach', '--quiet', dir, ref]);

                try {
                    buildMajor({ dir, major, majors, ref });
                } finally {
                    run('git', ['worktree', 'remove', '--force', dir]);
                }
            }
        } finally {
            rmSync(worktrees, { recursive: true, force: true });
        }
    }

    writeFileSync(join(OUT, 'index.html'), redirectPage(`/v${majors[0]}/`));
    writeFileSync(join(OUT, '404.html'), notFoundPage(majors));
    writeCanonicals(majors);
    writeRedirects(majors[0]);
    writeMovedPages(majors[0]);
    writeFileSync(join(OUT, 'robots.txt'), `Sitemap: https://${DOMAIN}/v${majors[0]}/sitemap.xml\n`);
    // Browsers ask for /favicon.ico, at the root, whatever a page links. From this checkout: older tags lack it.
    copyFileSync(join(ROOT, 'docs/public/favicon.ico'), join(OUT, 'favicon.ico'));
}

if (process.argv[1] === import.meta.filename) {
    main();
}
