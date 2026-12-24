// The website node.sqlane.com: the docs of the package of this checkout. scripts/build_site.js builds each major of
// docs/versions.json, from its newest tag, the newest into / and the others into /v<major>/, and passes these
// variables. They are a contract that every tagged version of this file keeps, because the build of main builds the
// tags with their own config:
// - SQLANE_DOCS_BASE: the path of this build: `/` for the newest major, `/v11/` for an older one. Default `/`.
// - SQLANE_DOCS_VERSIONS: the majors of the version switcher, newest first, as JSON: `[12, 11]`. Default: this major.
// - SQLANE_DOCS_REF: the git tag or commit of this build, for links to the files of the repository and the `degit`
//   command of the quick start. Default `main`.
import { readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import footnote from 'markdown-it-footnote';
import { describePage } from './describe_page.js';
import monokaiAlt from './monokai_alt.js';

const REPOSITORY = 'https://github.com/sqlane/sqlane-node';
const SITE = 'https://node.sqlane.com';
const SRC_DIR = fileURLToPath(new URL('..', import.meta.url));
/**
 * Markdown of docs/ that is not a page of the site: links to it go to GitHub. design.md is for contributors: it reads
 * on GitHub, and scripts/build_site.js sends the old URLs of its page there. snippets/ holds parts of pages that the
 * theme imports, such as the code of the home page's hero.
 */
/** Not pages: links to them go to GitHub. The upgrade guides are read there, from the Upgrading page */
const NOT_PAGES = ['contributing/**', 'for_agents/**', 'migrations/**', 'snippets/**', 'README.md', 'design.md'];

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

/**
 * The pages of the Learn and Guides groups: in the sidebar, and in the top nav as menus. So that the nav fits beside
 * the GitHub link at 1280 px, Troubleshooting is the first guide there, not an entry of its own.
 */
const LEARN = [
    { text: 'How sqlane works', link: '/learn/how-sqlane-works' },
    { text: 'Lanes, enqueue and runners', link: '/learn/lanes-enqueue-and-runners' },
    { text: 'Job lifecycle', link: '/learn/job-lifecycle' },
    { text: 'Limits and fair share', link: '/learn/limits-and-fair-share' },
    { text: 'Schedules', link: '/learn/schedules' },
    { text: 'Replies and progress', link: '/learn/replies-and-progress' },
    { text: 'Glossary', link: '/learn/glossary' },
];

const GUIDES = [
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
];

/**
 * The structured data of the home page (schema.org, JSON-LD): the site's name for search results, which otherwise show
 * the domain, and what sqlane is.
 *
 * @param {string} summary The description of the home page.
 * @returns {string} The JSON of its `<script type="application/ld+json">`.
 */
function homeData(summary) {
    return JSON.stringify({
        '@context': 'https://schema.org',
        '@graph': [
            { '@type': 'WebSite', 'name': 'sqlane', 'url': `${SITE}${base}` },
            {
                '@type': 'SoftwareSourceCode',
                'name': 'sqlane',
                'description': summary,
                'url': `${SITE}${base}`,
                'codeRepository': REPOSITORY,
                'programmingLanguage': 'TypeScript',
                'runtimePlatform': 'Node.js',
                'license': 'https://opensource.org/licenses/MIT',
            },
        ],
    });
}

/**
 * The datasets of pages (schema.org Dataset), by the page's file in docs/ (its path before `rewrites`): the full
 * benchmark report's, written with the page by bench/compare/v2/pages.mjs, from the data. Its URLs are relative: a path
 * of the repository, or of the site.
 *
 * @type {Record<string, Record<string, any>>}
 */
const DATASETS = JSON.parse(readFileSync(resolve(SRC_DIR, '.vitepress/datasets.json'), 'utf8'));

/**
 * @param {Record<string, any>} dataset A page's dataset, its URLs relative.
 * @param {string} page The page's URL path, without the base.
 * @returns {string} The JSON of its `<script type="application/ld+json">`: the URLs absolute, a file of the repository
 *     at the ref of this build.
 */
function datasetData(dataset, page) {
    const absolute = (/** @type {string} */ path) => (path.startsWith('/')
        ? `${SITE}${base}${path.slice(1)}`
        : `https://raw.githubusercontent.com/sqlane/sqlane-node/${ref}/${path}`);

    return JSON.stringify({
        ...dataset,
        url: `${SITE}${base}${page}`,
        distribution: dataset.distribution
            .map((/** @type {Record<string, any>} */ d) => ({ ...d, contentUrl: absolute(d.contentUrl) })),
    });
}

/**
 * The pages that moved within the site, by their file in docs/, and the path they now send to. The file stays, a line
 * that links the new page, so that a link to it on GitHub still leads there; on the site its head sends the visitor
 * on (a meta refresh, in dev too) and names the new page as canonical. It is not in the sitemap.
 *
 * @type {Record<string, string>}
 */
const FORWARDS = { 'performance_vs_other_libs.md': '/benchmark' };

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
        // The colour of the browser's bar: the page's background, in the system's theme
        ['meta', { name: 'theme-color', media: '(prefers-color-scheme: light)', content: '#ffffff' }],
        ['meta', { name: 'theme-color', media: '(prefers-color-scheme: dark)', content: '#21252b' }],
        // The ICO for browsers without SVG favicons; sizes="32x32" keeps the others on the SVG
        ['link', { rel: 'icon', href: `${base}favicon.ico`, sizes: '32x32' }],
        ['link', { rel: 'icon', type: 'image/svg+xml', href: `${base}favicon.svg` }],
        ['link', { rel: 'apple-touch-icon', href: `${base}apple_touch_icon.png` }],
    ],
    markdown: {
        // github-light-default, not github-light: its keywords reach 4.5:1 on the code background
        theme: { light: 'github-light-default', dark: monokaiAlt },
        config: (md) => {
            repositoryLinks(md);
            symbolLabels(md);
            codeBreaks(md);
            footnotes(md);
            pinnedDegit(md);
            codeTitles(md);
            mermaidDiagrams(md);
        },
        anchor: { slugify: githubSlug },
    },
    // The description of a page, for search results and link previews: its first paragraph. Pages have no front
    // matter, so that they read as they are on GitHub.
    // A title that names sqlane (`sqlane vs BullMQ, …`, `Node.js job queue benchmark: sqlane vs …`) has no ` | sqlane`
    // after it.
    transformPageData(pageData, { siteConfig }) {
        const titleTemplate = /\bsqlane\b/u.test(pageData.title) ? { titleTemplate: false } : {};
        const forward = FORWARDS[pageData.filePath];

        if (forward) {
            const head = [
                ['meta', { 'http-equiv': 'refresh', 'content': `0; url=${base}${forward.slice(1)}` }],
                ['link', { rel: 'canonical', href: `${SITE}${base}${forward.slice(1)}` }],
                ['meta', { name: 'robots', content: 'noindex' }],
            ];

            return { frontmatter: { ...pageData.frontmatter, head: [...(pageData.frontmatter.head ?? []), ...head] } };
        }

        if (pageData.description || pageData.frontmatter.layout === 'home') {
            return titleTemplate;
        }

        const description = describePage(readFileSync(resolve(siteConfig.srcDir, pageData.filePath), 'utf8'));

        return { ...titleTemplate, ...(description ? { description } : {}) };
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
            ...(pageData.frontmatter.layout === 'home' ? [['script', { type: 'application/ld+json' }, homeData(description)]] : []),
            ...(DATASETS[pageData.filePath]
                ? [['script', { type: 'application/ld+json' }, datasetData(DATASETS[pageData.filePath], page)]]
                : []),
        ];
    },
    sitemap: {
        hostname: `${SITE}${base}`,
        // A page that sends on (FORWARDS) is not a page of its own
        transformItems: items => items.filter(item => !Object.keys(FORWARDS)
            .some(file => item.url === file.replace(/\.md$/u, '').replaceAll('_', '-'))),
    },
    themeConfig: {
        logo: { light: '/logo_light.svg', dark: '/logo_dark.svg', alt: 'sqlane' },
        siteTitle: false,
        sqlane: { major, versions, repository: REPOSITORY },
        nav: [
            { text: 'Quick start', link: '/quick-start' },
            { text: 'Learn', items: LEARN },
            { text: 'Guides', items: GUIDES },
            { text: 'API', link: '/api' },
            { text: 'Adapters', link: '/adapters' },
            { text: 'Upgrade', link: '/upgrading' },
            {
                text: 'More',
                items: [
                    { text: 'Features vs other libs', link: '/features-vs-other-libs' },
                    { text: 'Benchmark', link: '/benchmark' },
                    { text: 'Changelog', link: `${REPOSITORY}/blob/${ref}/CHANGELOG.md` },
                    { text: 'Contributing', link: `${REPOSITORY}/blob/${ref}/CONTRIBUTING.md` },
                ],
            },
        ],
        sidebar: [
            {
                text: 'Introduction',
                items: [
                    { text: 'Quick start', link: '/quick-start' },
                    { text: 'Features vs other libs', link: '/features-vs-other-libs' },
                    {
                        text: 'Benchmark',
                        link: '/benchmark',
                        items: [{ text: 'Full report', link: '/benchmark-full' }],
                    },
                ],
            },
            { text: 'Learn', items: LEARN },
            { text: 'Guides', items: GUIDES },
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
                    { text: 'Upgrading', link: '/upgrading' },
                ],
            },
        ],
        // Down to h4: the API page's entries such as Backoff, The handler context and `sqlane.jobs.retry`
        outline: { level: [2, 4] },
        search: {
            provider: 'local',
            options: {
                // A match in a heading ranks above one in the text, so that a search for a name lands on its entry
                miniSearch: { searchOptions: { boost: { title: 4, titles: 2, text: 1 }, fuzzy: 0.2, prefix: true } },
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
