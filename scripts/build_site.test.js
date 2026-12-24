import { expect, test } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import {
    baseOf,
    brokenLinks,
    buildSources,
    isForward,
    missingAnchors,
    newestTag,
    notFoundPage,
    parseAnchors,
    parseVersions,
    MOVED_PAGES,
    redirectPage,
    withCanonical,
} from './build_site.js';

test('the majors of docs/versions.json, newest first, once each', () => {
    expect(parseVersions({ majors: [11, 12, 11] })).toStrictEqual([12, 11]);
});

test.each([{}, { majors: [] }, { majors: ['12'] }, { majors: [0] }, null])('invalid versions: %j', (value) => {
    expect(() => parseVersions(value)).toThrow('docs/versions.json');
});

test('the newest release tag of a major: prereleases and other majors do not count', () => {
    const tags = ['v12.0.0', 'v12.10.0', 'v12.9.3', 'v12.11.0-next.0', 'v13.0.0', 'v1.2.0', 'docs'];

    expect(newestTag(tags, 12)).toBe('v12.10.0');
    expect(newestTag(tags, 1)).toBe('v1.2.0');
    expect(newestTag(tags, 11)).toBeUndefined();
});

test('build sources: each major from its newest release tag', () => {
    expect(buildSources([12, 11], ['v12.1.0', 'v12.0.0', 'v11.4.2'])).toStrictEqual([
        { major: 12, ref: 'v12.1.0', head: false },
        { major: 11, ref: 'v11.4.2', head: false },
    ]);
});

test('build sources: the newest major from the checkout, which needs no tag; the others from their tags', () => {
    expect(buildSources([13, 12], ['v12.1.0'], { major: 13, ref: 'abc123' })).toStrictEqual([
        { major: 13, ref: 'abc123', head: true },
        { major: 12, ref: 'v12.1.0', head: false },
    ]);
});

test('build sources: the checkout builds only the newest listed major', () => {
    expect(() => buildSources([12, 11], ['v12.1.0', 'v11.4.2'], { major: 11, ref: 'abc123' })).toThrow(
        'the checkout is major 11, not the newest of docs/versions.json (12)',
    );
    expect(() => buildSources([12], ['v12.1.0'], { major: 13, ref: 'abc123' })).toThrow('not the newest');
});

test('build sources: a listed major without a release tag', () => {
    expect(() => buildSources([12, 11], ['v12.1.0'])).toThrow('no release tag v11.x.y');
});

test('broken links: a missing page or anchor of the build; other builds, files and sites are not checked', () => {
    const pages = new Map([
        [
            'api.html',
            [
                '<h2 id="sqlaneenqueue"></h2>',
                '<a href="#sqlaneenqueue">this page</a>',
                '<a href="/v12/design#leases-and-stalls">other page</a>',
                '<a href="/v12/">home</a>',
                '<a href="/v12/migrations/12#renamed">nested page</a>',
                '<a href="#missing">missing anchor</a>',
                '<a href="/v12/design#missing">missing anchor of another page</a>',
                '<a href="/v12/missing">missing page</a>',
                '<a href="/v11/api#anything">another major</a>',
                '<a href="/v12/logo_light.svg">a file</a>',
                '<a href="https://github.com/sqlane/sqlane-node#x">another site</a>',
            ].join(''),
        ],
        ['design.html', '<h2 id="leases-and-stalls"></h2>'],
        ['migrations/12.html', '<h2 id="renamed"></h2>'],
        ['index.html', ''],
    ]);

    expect(brokenLinks(pages, '/v12/')).toStrictEqual([
        'api.html → #missing',
        'api.html → /v12/design#missing',
        'api.html → /v12/missing',
    ]);
});

test('broken links: relative links, the links of the Markdown, only when asked', () => {
    const pages = new Map([
        [
            'api.html',
            [
                '<a href="./design#leases-and-stalls">page and anchor</a>',
                '<a href="./design#missing">missing anchor</a>',
                '<a href="./features_vs_other_libs#cron">snake_case: not the URL of the page</a>',
                '<a href="./images/chart.svg">a file</a>',
            ].join(''),
        ],
        ['design.html', '<h2 id="leases-and-stalls"></h2>'],
        ['features-vs-other-libs.html', '<h2 id="cron"></h2>'],
        ['migrations/12.html', '<a href="../api">up</a><a href="./11">missing sibling</a><a href="../">home</a>'],
        ['index.html', '<a href="./features-vs-other-libs#cron">kebab-case</a>'],
    ]);

    expect(brokenLinks(pages, '/v12/')).toStrictEqual([]);
    expect(brokenLinks(pages, '/v12/', { relative: true })).toStrictEqual([
        'api.html → ./design#missing',
        'api.html → ./features_vs_other_libs#cron',
        'migrations/12.html → ./11',
    ]);
});

test('a redirect page keeps the query and the anchor of its URL, with a meta refresh as the fallback', () => {
    const html = redirectPage('/api');

    expect(html).toContain('window.location.replace("/api" + window.location.search + window.location.hash);');
    expect(html).toContain('<meta http-equiv="refresh" content="0; url=/api">');
    expect(html).toContain('<link rel="canonical" href="https://node.sqlane.com/api">');
});

test('a redirect page to another site takes that URL as its canonical', () => {
    const html = redirectPage('https://github.com/sqlane/sqlane-node/blob/main/docs/design.md');

    expect(html).toContain('<link rel="canonical" href="https://github.com/sqlane/sqlane-node/blob/main/docs/design.md">');
});

test('the upgrade guides that were pages send to their files on GitHub', () => {
    expect(MOVED_PAGES['migrations/12']).toBe('https://github.com/sqlane/sqlane-node/blob/main/docs/migrations/12.md');
    expect(MOVED_PAGES['migrations/5']).toBe('https://github.com/sqlane/sqlane-node/blob/main/docs/migrations/5.md');
});

test('a page gets its canonical at the end of its head, or in place of its own', () => {
    const url = 'https://node.sqlane.com/v12/api';

    expect(withCanonical('<head><title>API</title></head>', url))
        .toBe('<head><title>API</title><link rel="canonical" href="https://node.sqlane.com/v12/api"></head>');
    expect(withCanonical('<head><link rel="canonical" href="https://node.sqlane.com/v11/api"></head>', url))
        .toBe('<head><link rel="canonical" href="https://node.sqlane.com/v12/api"></head>');
});

test('a page that sends on is one with a meta refresh', () => {
    expect(isForward('<head><meta http-equiv="refresh" content="0; url=/benchmark"></head>')).toBe(true);
    expect(isForward('<head><title>API</title></head>')).toBe(false);
});

test('the root 404 page knows the listed majors, the newest first', () => {
    expect(notFoundPage([12, 11])).toContain('const majors = [12,11];');
});

test('the newest major is at the root, at URLs that stay; an older one under its major', () => {
    expect(baseOf(12, [12, 11])).toBe('/');
    expect(baseOf(11, [12, 11])).toBe('/v11/');
});

test('the root 404 page links pages of the newest major, which its script points at the major of the URL', () => {
    const html = notFoundPage([12, 11]);

    expect(html).toContain('<a data-path="quick-start" href="/quick-start">Quick start</a>');
    expect(html).toContain('<img class="dark-only" src="/logo_dark.svg" alt="sqlane">');
    expect(html).toContain('<link rel="icon" href="/favicon.ico" sizes="32x32">');
});

/**
 * @param {string} pathname The missing path that GitHub Pages answered with the 404 page.
 * @returns {{ replaced?: string, home?: string }} Where the page's first script sent the visitor, or the home of the
 *     major that its links point at.
 */
function visit404(pathname) {
    const script = /<script>([\s\S]*?)<\/script>/u.exec(notFoundPage([12, 11]))?.[1] ?? '';
    /** @type {{ replaced?: string, home?: string }} */
    const result = {};
    const window = {
        location: { pathname, search: '?q', hash: '#h', replace: (/** @type {string} */ url) => { result.replaced = url; } },
    };

    runInNewContext(script, {
        window,
        localStorage: { getItem: () => null },
        matchMedia: () => ({ matches: false }),
        document: { documentElement: { classList: { add() {} } } },
    });
    result.home = /** @type {{ sqlaneHome?: string }} */ (window).sqlaneHome;

    return result;
}

test('the root 404 page sends a path of the newest or an unlisted major to the root, and keeps an older one', () => {
    expect(visit404('/v12/api')).toStrictEqual({ replaced: '/api?q#h', home: undefined });
    expect(visit404('/v12')).toStrictEqual({ replaced: '/?q#h', home: undefined });
    expect(visit404('/v9/api')).toStrictEqual({ replaced: '/api?q#h', home: undefined });
    expect(visit404('/v11/gone')).toStrictEqual({ home: '/v11/' });
    expect(visit404('/gone')).toStrictEqual({ home: undefined });
});

test('the keep-list of anchors: one page#anchor per line; comments and blank lines skipped', () => {
    expect(parseAnchors('# Append only\n\napi#sqlaneenqueue\n  quick-start#2-install  \n')).toStrictEqual([
        'api#sqlaneenqueue',
        'quick-start#2-install',
    ]);
});

test('missing anchors: a heading or an <a id> keeps an anchor; a missing id or page does not', () => {
    const pages = new Map([
        ['api.html', '<h3 id="sqlaneenqueue" tabindex="-1"></h3><p><a id="lease_lost"></a>lease_lost</p>'],
        ['migrations/12.html', '<h2 id="renamed"></h2>'],
        ['guides/index.html', '<h1 id="guides"></h1>'],
        ['index.html', '<h2 id="status"></h2>'],
    ]);

    expect(missingAnchors(pages, [
        'api#sqlaneenqueue',
        'api#lease_lost',
        'migrations/12#renamed',
        'guides#guides',
        'index#status',
        'api#gone',
        'removed-page#anything',
        'migrations/11#moved-to-github',
    ])).toStrictEqual(['api#gone', 'removed-page#anything']);
});

test('the keep-list of docs/check/anchors.txt: well formed, each entry once', () => {
    const anchors = parseAnchors(readFileSync(new URL('../docs/check/anchors.txt', import.meta.url), 'utf8'));

    expect(anchors.filter(entry => !/^[a-z0-9/-]+#[^\s#]+$/u.test(entry))).toStrictEqual([]);
    expect(new Set(anchors).size).toBe(anchors.length);
});
