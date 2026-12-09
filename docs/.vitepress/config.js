// The website node.sqlane.com: the docs of the package of this checkout. scripts/build_site.js builds each major of
// docs/versions.json, from its newest tag, into /v<major>/, and passes these variables. They are a contract that every
// tagged version of this file keeps, because the build of main builds the tags with their own config:
// - SQLANE_DOCS_BASE: the path of this build, such as `/v12/`. Default `/`, for `pnpm dev`.
// - SQLANE_DOCS_VERSIONS: the majors of the version switcher, newest first, as JSON: `[12, 11]`. Default: this major.
// - SQLANE_DOCS_REF: the git tag or commit of this build, for links to the files of the repository and the `degit`
//   command of the quick start. Default `main`.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import footnote from 'markdown-it-footnote';
import llmstxt, { copyOrDownloadAsMarkdownButtons } from 'vitepress-plugin-llms';
import { describePage } from './describe_page.js';
import monokaiAlt from './monokai_alt.js';

/** @typedef {import('vitepress').DefaultTheme} DefaultTheme */

const REPOSITORY = 'https://github.com/sqlane/sqlane-node';
const SITE = 'https://node.sqlane.com';
const SRC_DIR = fileURLToPath(new URL('..', import.meta.url));
/**
 * Markdown of docs/ that is not a page of the site: links to it go to GitHub. snippets/ holds parts of pages that the
 * theme imports, such as the code of the home page's hero.
 */
const NOT_PAGES = ['contributing/**', 'for_agents/**', 'snippets/**', 'README.md'];

const { version } = JSON.parse(readFileSync(resolve(SRC_DIR, '../package.json'), 'utf8'));
const major = Number(version.split('.')[0]);
const base = process.env.SQLANE_DOCS_BASE ?? '/';
/** @type {number[]} */
const versions = process.env.SQLANE_DOCS_VERSIONS ? JSON.parse(process.env.SQLANE_DOCS_VERSIONS) : [major];
const ref = process.env.SQLANE_DOCS_REF ?? 'main';

/**
 * @param {string} path A path relative to docs/.
 * @returns {boolean} Whether the path is a page of the site.
 */
function isPage(path) {
    return (
        path.endsWith('.md')
        && !path.startsWith('../')
        && !NOT_PAGES.some(glob => (glob.endsWith('/**') ? path.startsWith(glob.slice(0, -2)) : path === glob))
    );
}

/**
 * The anchor of a heading as GitHub makes it (github-slugger): `` `sqlane.enqueue` `` → `sqlaneenqueue`, not
 * VitePress's `sqlane-enqueue`. The documents, the README and the JSDoc of types/ link to these anchors, and they also
 * read on GitHub. Duplicates get `-1`, `-2` from markdown-it-anchor, as on GitHub.
 *
 * @param {string} text The text of the heading, without its Markdown.
 * @returns {string} The anchor.
 */
function githubSlug(text) {
    return text
        .toLowerCase()
        .replaceAll(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, '')
        .replaceAll(' ', '-');
}

/**
 * Points a relative link to a file that is not a page (`../src/cron.js`, `contributing/benchmarks.md`,
 * `../CHANGELOG.md`) at that file on GitHub, at the ref of this build. The documents link to files of the repository
 * so that they also read well on GitHub. A link to a page takes the page's URL, which is kebab-case (`rewrites`):
 * `features_vs_other_libs.md#cron` → `features-vs-other-libs.md#cron`, and VitePress drops the `.md`.
 *
 * @param {import('vitepress').MarkdownRenderer} md
 */
function repositoryLinks(md) {
    md.core.ruler.push('sqlane_repository_links', (state) => {
        const file = state.env?.path;

        if (typeof file !== 'string') {
            return;
        }

        for (const token of state.tokens.flatMap(block => [block, ...(block.children ?? [])])) {
            const href = token.type === 'link_open' ? token.attrGet('href') : null;

            if (!href || /^(?:[a-z]+:|\/|#)/iu.test(href)) {
                continue;
            }

            const [path, hash = ''] = href.split('#');
            const target = relative(SRC_DIR, resolve(dirname(file), decodeURI(path)));

            if (isPage(target)) {
                token.attrSet('href', `${path.replaceAll('_', '-')}${hash ? `#${hash}` : ''}`);
            } else {
                const fromRoot = relative(resolve(SRC_DIR, '..'), resolve(SRC_DIR, target));

                token.attrSet('href', `${REPOSITORY}/blob/${ref}/${fromRoot}${hash ? `#${hash}` : ''}`);
            }
        }
    });
}

/** The raw URL of a file of docs/ on GitHub, at any ref, as bench/generate_docs.mjs links the charts */
const RAW_DOCS = /^https:\/\/raw\.githubusercontent\.com\/sqlane\/sqlane-node\/[^/]+\/docs\/(?<file>[^"]+)$/u;

/**
 * Shows each chart of the performance page in the colours of the site's theme toggle. The documents show a chart as a
 * <picture> with a dark <source> (bench/generate_docs.mjs), which follows the system's colour scheme, not the toggle,
 * and GitHub keeps that. Here it becomes two <img>, one per theme, and custom.css hides the other theme's. Each takes
 * the SVG of this build (Vite bundles `./images/…`), and links to the full-size SVG at the ref of this build, for
 * narrow screens.
 *
 * @param {import('vitepress').MarkdownRenderer} md
 */
function themePictures(md) {
    md.core.ruler.push('sqlane_theme_pictures', (state) => {
        const file = state.env?.path;

        if (typeof file !== 'string') {
            return;
        }

        for (const token of state.tokens) {
            if (token.type !== 'html_block' || !token.content.startsWith('<picture>')) {
                continue;
            }

            const dark = RAW_DOCS.exec(/<source [^>]*srcset="([^"]+)"/u.exec(token.content)?.[1] ?? '')?.groups?.file;
            const img = /<img ([^>]*)src="([^"]+)"([^>]*)>/u.exec(token.content);
            const light = RAW_DOCS.exec(img?.[2] ?? '')?.groups?.file;

            if (!dark || !img || !light) {
                continue;
            }

            const attributes = `${img[1]}${img[3]}`.trim();
            const html = (/** @type {string} */ theme, /** @type {string} */ path) => {
                const local = relative(dirname(file), resolve(SRC_DIR, path));

                return `<a class="${theme}-only" href="https://raw.githubusercontent.com/sqlane/sqlane-node/${ref}/docs/${path}" `
                    + `target="_blank" rel="noreferrer"><img ${attributes} loading="lazy" src="./${local}"></a>`;
            };

            token.content = `<p class="sqlane-chart">${html('light', light)}${html('dark', dark)}</p>\n`;
        }
    });
}

/** The symbols of the comparison tables, with the words that a screen reader says instead of their emoji names */
const SYMBOLS = { '✅': 'yes', '❌': 'no', '🟠': 'partly' };
const SYMBOL = /([✅❌🟠])/u;

/**
 * Labels the symbols of the comparison tables (✅ ❌ 🟠): a screen reader says "yes", not "check mark button".
 *
 * @param {import('vitepress').MarkdownRenderer} md
 */
function symbolLabels(md) {
    md.core.ruler.push('sqlane_symbol_labels', (state) => {
        for (const block of state.tokens) {
            if (!block.children?.some(token => token.type === 'text' && SYMBOL.test(token.content))) {
                continue;
            }

            block.children = block.children.flatMap((token) => {
                if (token.type !== 'text' || !SYMBOL.test(token.content)) {
                    return [token];
                }

                return token.content.split(SYMBOL).filter(Boolean).map((part) => {
                    const label = SYMBOLS[/** @type {keyof typeof SYMBOLS} */ (part)];
                    const piece = new state.Token(label ? 'html_inline' : 'text', '', 0);

                    piece.content = label ? `<span role="img" aria-label="${label}">${part}</span>` : part;

                    return piece;
                });
            });
        }
    });
}

/**
 * Lets inline code wrap after a dot on narrow screens, `sqlane.schedules.` / `create`, instead of inside a word.
 *
 * @param {import('vitepress').MarkdownRenderer} md
 */
function codeBreaks(md) {
    const render = md.renderer.rules.code_inline;

    md.renderer.rules.code_inline = (...args) => (render?.(...args) ?? '').replaceAll(/(?<=\w)\.(?=\w)/gu, '.<wbr>');
}

/**
 * GitHub's footnotes (`❌[^7]`), as GitHub renders them: the number, without brackets.
 *
 * @param {import('vitepress').MarkdownRenderer} md
 */
function footnotes(md) {
    md.use(footnote);
    md.renderer.rules.footnote_caption = (tokens, index) => String(tokens[index].meta.id + 1);
}

/**
 * The text of a page for the local search. The upgrade guides of older majors are left out: their headings name the
 * same functions as the API reference, and outranked it ("enqueueMany", "prisma"). The guide to this major stays.
 *
 * @param {string} src The Markdown of the page.
 * @param {{ relativePath: string }} env The page: its path in docs/, such as `migrations/9.md`.
 * @param {import('vitepress').MarkdownRenderer} md
 * @returns {string} Its HTML, or nothing to leave it out of the search.
 */
function searchText(src, env, md) {
    const guide = /^migrations\/(\d+)\.md$/u.exec(env.relativePath);

    return guide && Number(guide[1]) < major ? '' : md.render(src, env);
}

/** @returns {string[]} The upgrade guides to the majors before this one, such as `migrations/9.md` */
function olderUpgradeGuides() {
    return readdirSync(resolve(SRC_DIR, 'migrations'))
        .filter(file => /^\d+\.md$/u.test(file) && Number.parseInt(file, 10) < major)
        .map(file => `migrations/${file}`);
}

/**
 * @param {DefaultTheme.SidebarItem[]} items
 * @returns {DefaultTheme.SidebarItem[]} The items without the links to a section of a page (`/api#types`).
 */
function pageLinks(items) {
    return items
        .filter(item => !item.link?.includes('#'))
        .map(({ items: children, ...item }) => {
            const pages = children && pageLinks(children);

            return pages?.length ? Object.assign(item, { items: pages }) : item;
        });
}

/**
 * Pins the `npx degit` command of the quick start to the ref of this build: `…/examples/quick_start#v12.0.1`. A page of
 * the site then gets the app of the release that it documents, not the app of `main`, which may use an API that is not
 * on npm yet. On GitHub and in `pnpm dev`, the command gets `main`.
 *
 * @param {import('vitepress').MarkdownRenderer} md
 */
function pinnedDegit(md) {
    if (ref === 'main') {
        return;
    }

    md.core.ruler.push('sqlane_pinned_degit', (state) => {
        for (const token of state.tokens) {
            if (token.type === 'fence') {
                // `degit sqlane/sqlane-node/examples/quick_start ` → `…/quick_start#<ref> `; a ref given already stays
                token.content = token.content.replaceAll(/(degit sqlane\/sqlane-node\/[^\s#]+)(?=\s)/gu, `$1#${ref}`);
            }
        }
    });
}

/**
 * Shows the file name of a code block, `` ```ts [jobs.ts] ``, as the one tab of a code group. VitePress shows such a
 * title only inside a `::: code-group`, which GitHub does not render; GitHub shows the block and ignores the `[…]`.
 *
 * @param {import('vitepress').MarkdownRenderer} md
 */
function codeTitles(md) {
    const fence = md.renderer.rules.fence;

    if (!fence) {
        return;
    }

    md.renderer.rules.fence = (...args) => {
        const [tokens, idx, , env] = args;
        const token = tokens[idx];
        const title = /\[([^\]]+)\]/u.exec(token.info)?.[1];
        const before = tokens.slice(0, idx);
        const inGroup = before.filter(t => t.type === 'container_code-group_open').length
            > before.filter(t => t.type === 'container_code-group_close').length;

        if (!title || inGroup) {
            return fence(...args);
        }

        env.sqlaneCodeTitles = (env.sqlaneCodeTitles ?? 0) + 1;
        const id = `code-title-${env.sqlaneCodeTitles}`;
        const label = md.utils.escapeHtml(title);

        token.info = `${token.info} active`; // a code group shows only the block marked active
        return `<div class="vp-code-group"><div class="tabs"><input type="radio" name="group-${id}" id="tab-${id}" checked>`
            + `<label data-title="${label}" for="tab-${id}">${label}</label></div><div class="blocks">${fence(...args)}</div></div>`;
    };
}

/**
 * Draws a code block of language `mermaid` as a diagram, as GitHub does: theme/mermaid_diagram.vue, which shows the
 * source until mermaid has loaded.
 *
 * @param {import('vitepress').MarkdownRenderer} md
 */
function mermaidDiagrams(md) {
    const fence = md.renderer.rules.fence;

    md.renderer.rules.fence = (tokens, index, ...rest) =>
        tokens[index].info.trim() === 'mermaid'
            ? `<MermaidDiagram graph="${encodeURIComponent(tokens[index].content)}" />\n`
            : (fence?.(tokens, index, ...rest) ?? '');
}

/**
 * @typedef {import('vitepress').DefaultTheme.Config & {
 *     sqlane: { major: number, versions: number[], repository: string },
 * }} ThemeConfig The default theme's config, with what the version switcher (theme/version_switcher.vue) shows, and
 *     the repository, for the link that reports a problem with a page (theme/report_problem.vue)
 */

/** @type {import('vitepress').UserConfig<ThemeConfig>} */
const config = {
    title: 'sqlane',
    description: 'Background jobs that commit with your data: a job queue for Node.js in PostgreSQL, MySQL or MariaDB',
    lang: 'en-US',
    base,
    cleanUrls: true,
    lastUpdated: false,
    srcExclude: NOT_PAGES,
    // File names are snake_case (ls-lint); URLs are kebab-case
    rewrites: page => page.replaceAll('_', '-'),
    head: [
        ['meta', { name: 'theme-color', content: '#1f2328' }],
        ['link', { rel: 'icon', type: 'image/svg+xml', href: `${base}favicon.svg` }],
        ['link', { rel: 'apple-touch-icon', href: `${base}apple_touch_icon.png` }],
    ],
    markdown: {
        // github-light-default, not github-light: its keywords reach 4.5:1 on the code background
        theme: { light: 'github-light-default', dark: monokaiAlt },
        config: (md) => {
            repositoryLinks(md);
            themePictures(md);
            symbolLabels(md);
            codeBreaks(md);
            footnotes(md);
            pinnedDegit(md);
            codeTitles(md);
            mermaidDiagrams(md);
            // "Copy page" under the title, with "View as Markdown" and "Open in ChatGPT / Claude"
            md.use(copyOrDownloadAsMarkdownButtons);
        },
        anchor: { slugify: githubSlug },
    },
    // The description of a page, for search results and link previews: its first paragraph. Pages have no front
    // matter, so that they read as they are on GitHub.
    transformPageData(pageData, { siteConfig }) {
        if (pageData.description || pageData.frontmatter.layout === 'home') {
            return;
        }

        const description = describePage(readFileSync(resolve(siteConfig.srcDir, pageData.filePath), 'utf8'));

        return description ? { description } : undefined;
    },
    // The card of a link in a chat or a post: title, description, and the logo with the tagline (public/og.png)
    transformHead({ pageData, title, description }) {
        const page = pageData.relativePath.replace(/(?:^|\/)index\.md$|\.md$/u, '');

        return [
            ['meta', { property: 'og:type', content: 'website' }],
            ['meta', { property: 'og:site_name', content: 'sqlane' }],
            ['meta', { property: 'og:title', content: title }],
            ['meta', { property: 'og:description', content: description }],
            ['meta', { property: 'og:url', content: `${SITE}${base}${page}` }],
            ['meta', { property: 'og:image', content: `${SITE}${base}og.png` }],
            ['meta', { property: 'og:image:width', content: '1200' }],
            ['meta', { property: 'og:image:height', content: '630' }],
            ['meta', { name: 'twitter:card', content: 'summary_large_image' }],
        ];
    },
    sitemap: { hostname: `${SITE}${base}` },
    vite: {
        // The docs for coding agents, under the base of this build: llms.txt (the pages, in the order of the sidebar),
        // llms-full.txt (all of them in one file, without the upgrade guides of older majors) and a Markdown copy of
        // each page (`api.md`). The home page is in them: it says why sqlane and when it fits.
        plugins: [
            llmstxt({
                title: 'sqlane',
                ignoreFiles: NOT_PAGES,
                ignoreFilesPerOutput: { llmsFullTxt: olderUpgradeGuides() },
                excludeIndexPage: false,
                // The sidebar without its links to sections (`/api#types`): llms.txt lists pages
                sidebar: sidebar => sidebar && pageLinks(/** @type {DefaultTheme.SidebarItem[]} */ (sidebar)),
            }),
        ],
    },
    themeConfig: {
        logo: { light: '/logo_light.svg', dark: '/logo_dark.svg', alt: 'sqlane' },
        siteTitle: false,
        sqlane: { major, versions, repository: REPOSITORY },
        nav: [
            { text: 'Quick start', link: '/quick-start' },
            { text: 'API', link: '/api' },
            { text: 'Adapters', link: '/adapters' },
            { text: 'Troubleshooting', link: '/guides/troubleshooting' },
            { text: `Upgrade to ${major}`, link: `/migrations/${major}` },
            {
                text: 'More',
                items: [
                    { text: 'Features vs other libs', link: '/features-vs-other-libs' },
                    { text: 'Performance vs other libs', link: '/performance-vs-other-libs' },
                    { text: 'Changelog', link: `${REPOSITORY}/blob/${ref}/CHANGELOG.md` },
                    { text: 'Contributing', link: `${REPOSITORY}/blob/${ref}/CONTRIBUTING.md` },
                    // For coding agents: the pages as Markdown (vite.plugins)
                    { text: 'llms.txt', link: '/llms.txt' },
                ],
            },
        ],
        sidebar: [
            {
                text: 'Introduction',
                items: [
                    { text: 'Quick start', link: '/quick-start' },
                    { text: 'Features vs other libs', link: '/features-vs-other-libs' },
                    { text: 'Performance vs other libs', link: '/performance-vs-other-libs' },
                ],
            },
            {
                text: 'Learn',
                items: [
                    { text: 'How sqlane works', link: '/learn/how-sqlane-works' },
                    { text: 'Lanes, enqueue and runners', link: '/learn/lanes-enqueue-and-runners' },
                    { text: 'Job lifecycle', link: '/learn/job-lifecycle' },
                    { text: 'Limits and fair share', link: '/learn/limits-and-fair-share' },
                    { text: 'Schedules', link: '/learn/schedules' },
                    { text: 'Replies and progress', link: '/learn/replies-and-progress' },
                    { text: 'Glossary', link: '/learn/glossary' },
                ],
            },
            {
                text: 'Guides',
                items: [
                    { text: 'Troubleshooting', link: '/guides/troubleshooting' },
                    { text: 'Production checklist', link: '/guides/production-checklist' },
                    { text: 'Run workers in a separate process', link: '/guides/run-workers-in-a-separate-process' },
                    {
                        text: 'Test code that enqueues and handles jobs',
                        link: '/guides/test-code-that-enqueues-and-handles-jobs',
                    },
                    { text: 'Let users schedule their own jobs', link: '/guides/let-users-schedule-their-own-jobs' },
                    {
                        text: 'Move a code-defined schedule to the database',
                        link: '/guides/move-a-code-defined-schedule-to-the-database',
                    },
                    { text: 'Build an admin page', link: '/guides/build-an-admin-page' },
                    {
                        text: 'Monitor queues and alert on stuck jobs',
                        link: '/guides/monitor-queues-and-alert-on-stuck-jobs',
                    },
                ],
            },
            {
                text: 'Reference',
                items: [
                    {
                        // The sections of the long API page, which the outline only shows one screen of
                        text: 'API',
                        link: '/api',
                        collapsed: false,
                        items: [
                            { text: 'Definitions', link: '/api#definitions' },
                            { text: 'sqlane instance', link: '/api#sqlane-instance' },
                            { text: 'sqlane runner', link: '/api#sqlane-runner' },
                            { text: 'Types', link: '/api#types' },
                            { text: 'Errors', link: '/api#errors' },
                            { text: 'Events', link: '/api#events' },
                            { text: 'Adapter factories', link: '/api#adapters' },
                        ],
                    },
                    { text: 'Adapters', link: '/adapters' },
                ],
            },
            {
                text: 'Internals',
                items: [{ text: 'Design', link: '/design' }],
            },
            {
                text: 'Upgrading',
                collapsed: true,
                items: [12, 11, 10, 9, 8, 7, 6, 5]
                    .filter(to => to <= major)
                    .map(to => ({ text: `${to - 1}.x → ${to}.0`, link: `/migrations/${to}` })),
            },
        ],
        // Down to h4: the API page's entries such as Backoff, The handler context and `sqlane.jobs.retry`
        outline: { level: [2, 4] },
        search: {
            provider: 'local',
            options: {
                // A match in a heading ranks above one in the text, so that a search for a name lands on its entry
                miniSearch: { searchOptions: { boost: { title: 4, titles: 2, text: 1 }, fuzzy: 0.2, prefix: true } },
                _render: searchText,
            },
        },
        socialLinks: [
            { icon: 'github', link: REPOSITORY },
            { icon: 'npm', link: 'https://www.npmjs.com/package/@sqlane/core' },
        ],
        editLink: { pattern: `${REPOSITORY}/edit/main/docs/:path`, text: 'Edit this page on GitHub' },
        footer: { message: 'Released under the MIT license.' },
    },
};

export default config;
