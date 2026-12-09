// The README on npm links to the docs of its own version. The README on main links to `main`, and npm shows the README
// of the published tarball: without this, the README of 7.0.0 on npm would send its readers to the docs of main.
// `prepack` points the links at the tag of the version (`v7.0.1`), or at the commit for a prerelease (a preview), and
// the links to the website at the docs of its major (`https://node.sqlane.com/v7/`); `postpack` puts the README back.
// Usage: node scripts/pin_readme_links.js prepack | postpack
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

const REPOSITORY = 'sqlane/sqlane-node';
const README = 'README.md';
const SITE = 'https://node.sqlane.com';
/** The README as it is in git, during a pack. In `node_modules`: npm never packs it (it packs any `README*` file) */
const BACKUP_DIR = 'node_modules/.cache/sqlane';
const BACKUP = `${BACKUP_DIR}/README.md`;

/**
 * @param {string} version The version of the package.
 * @param {string} commit The commit that is packed.
 * @returns {string} The tag of a release (`v7.0.1`); the commit of a prerelease, which has no tag.
 */
export function refOf(version, commit) {
    return /^\d+\.\d+\.\d+$/u.test(version) ? `v${version}` : commit;
}

/**
 * @param {string} version The version of the package.
 * @returns {string | null} The path of the docs of a release's major on the website (`v7`); `null` for a prerelease,
 * whose major may have no docs there yet: its links go to the newest major.
 */
export function siteVersionOf(version) {
    return /^\d+\.\d+\.\d+$/u.test(version) ? `v${version.split('.')[0]}` : null;
}

/**
 * @param {string} text The README.
 * @param {string} ref A tag or a commit.
 * @param {string | null} [siteVersion] The major's path on the website, such as `v7`.
 * @returns {string} The README whose links to the files of `main` point at the ref, and whose links to the website
 * point at the major. The CI badge keeps `main`.
 */
export function pinLinks(text, ref, siteVersion = null) {
    const pinned = text
        .replaceAll(`github.com/${REPOSITORY}/blob/main/`, `github.com/${REPOSITORY}/blob/${ref}/`)
        .replaceAll(`github.com/${REPOSITORY}/tree/main/`, `github.com/${REPOSITORY}/tree/${ref}/`)
        .replaceAll(`raw.githubusercontent.com/${REPOSITORY}/main/`, `raw.githubusercontent.com/${REPOSITORY}/${ref}/`);

    // `https://node.sqlane.com/api` and `https://node.sqlane.com`, not a link that names its major already
    return siteVersion
        ? pinned.replaceAll(/https:\/\/node\.sqlane\.com(?!\/v\d+\/)(?:\/|(?=[)\s"]|$))/gu, `${SITE}/${siteVersion}/`)
        : pinned;
}

function restore() {
    if (existsSync(BACKUP)) {
        renameSync(BACKUP, README);
    }
}

function prepack() {
    // A pack that failed before its postpack: the README is the pinned one
    restore();

    const text = readFileSync(README, 'utf8');
    const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    mkdirSync(BACKUP_DIR, { recursive: true });
    writeFileSync(BACKUP, text);
    writeFileSync(README, pinLinks(text, refOf(version, commit), siteVersionOf(version)));
}

if (process.argv[1] === import.meta.filename) {
    const command = process.argv[2];

    if (command === 'prepack') {
        prepack();
    } else if (command === 'postpack') {
        restore();
    } else {
        throw new Error('usage: node scripts/pin_readme_links.js prepack | postpack');
    }
}
