import { expect, test } from 'vitest';
import { brokenLinks, newestTag, notFoundPage, parseVersions } from './build_site.js';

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

test('the root 404 page knows the listed majors, the newest first', () => {
    expect(notFoundPage([12, 11])).toContain('const majors = [12,11];');
});
