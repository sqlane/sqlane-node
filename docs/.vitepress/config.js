// The website node.sqlane.com: the docs of the package of this checkout. scripts/build_site.js builds each major of
// docs/versions.json, from its newest tag, into /v<major>/, and passes these variables. They are a contract that every
// tagged version of this file keeps, because the build of main builds the tags with their own config:
// - SQLANE_DOCS_BASE: the path of this build, such as `/v12/`. Default `/`, for `pnpm dev`.
// - SQLANE_DOCS_VERSIONS: the majors of the version switcher, newest first, as JSON: `[12, 11]`. Default: this major.
// - SQLANE_DOCS_REF: the git tag or commit of this build, for links to the files of the repository. Default `main`.
import { readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import monokaiAlt from './monokai_alt.js';

const REPOSITORY = 'https://github.com/sqlane/sqlane-node';
const SRC_DIR = fileURLToPath(new URL('..', import.meta.url));
/** Markdown of docs/ that is not a page of the site: links to it go to GitHub */
const NOT_PAGES = ['contributing/**', 'for_agents/**', 'README.md'];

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
 * so that they also read well on GitHub.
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

            if (!isPage(target)) {
                const fromRoot = relative(resolve(SRC_DIR, '..'), resolve(SRC_DIR, target));

                token.attrSet('href', `${REPOSITORY}/blob/${ref}/${fromRoot}${hash ? `#${hash}` : ''}`);
            }
        }
    });
}

/**
 * @typedef {import('vitepress').DefaultTheme.Config & { sqlane: { major: number, versions: number[] } }} ThemeConfig
 * The default theme's config, with what the version switcher (theme/version_switcher.vue) shows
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
        theme: { light: 'github-light', dark: monokaiAlt },
        config: repositoryLinks,
        anchor: { slugify: githubSlug },
    },
    sitemap: { hostname: `https://node.sqlane.com${base}` },
    themeConfig: {
        logo: { light: '/logo_light.svg', dark: '/logo_dark.svg', alt: 'sqlane' },
        siteTitle: false,
        sqlane: { major, versions },
        nav: [
            { text: 'Quick start', link: '/quick-start' },
            { text: 'API', link: '/api' },
            { text: 'Adapters', link: '/adapters' },
            {
                text: 'More',
                items: [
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
                    { text: 'Performance vs other libs', link: '/performance-vs-other-libs' },
                ],
            },
            {
                text: 'Reference',
                items: [
                    { text: 'API', link: '/api' },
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
        outline: { level: [2, 3] },
        search: { provider: 'local' },
        socialLinks: [
            { icon: 'github', link: REPOSITORY },
            { icon: 'npm', link: 'https://www.npmjs.com/package/@sqlane/core' },
        ],
        editLink: { pattern: `${REPOSITORY}/edit/main/docs/:path`, text: 'Edit this page on GitHub' },
        footer: { message: 'Released under the MIT license.' },
    },
};

export default config;
