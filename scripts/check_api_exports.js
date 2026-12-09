// Every runtime export of the package, of each subpath of package.json `exports`, has a heading of its own in
// docs/api.md: a heading that names it as code, such as ### `defineLane` or ### `pgAdapter`. A new export without
// one fails, so that the reference never misses a function, a class or a constant.
// Usage: node scripts/check_api_exports.js
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const API = 'docs/api.md';

/**
 * @param {string} markdown
 * @returns {Set<string>} The code spans of the headings, such as `sqlane.jobs.retry` and `rerun` of
 *     ### `sqlane.jobs.retry`, `rerun`, `cancel` and `remove`. A fenced code block has no heading.
 */
export function headingNames(markdown) {
    /** @type {Set<string>} */
    const names = new Set();
    let fence = '';

    for (const line of markdown.split('\n')) {
        const marker = /^\s*(?<fence>`{3,}|~{3,})/u.exec(line)?.groups?.fence;

        if (marker && (!fence || marker.startsWith(fence))) {
            fence = fence ? '' : marker;
        } else if (!fence && /^#{1,6} /u.test(line)) {
            for (const [, name] of line.matchAll(/`([^`]+)`/gu)) {
                names.add(name);
            }
        }
    }

    return names;
}

/**
 * @param {Record<string, string[]>} exportsBySubpath The names of the runtime exports, by subpath of the package.
 * @param {Set<string>} headings The names that the headings of the reference show.
 * @returns {string[]} A message for each export without a heading.
 */
export function missingExports(exportsBySubpath, headings) {
    return Object.entries(exportsBySubpath).flatMap(([subpath, names]) => names
        .filter(name => !headings.has(name))
        .map(name => `${API}: no heading for \`${name}\`, a runtime export of ${subpath}: add one, such as ### \`${name}\``));
}

/**
 * @returns {Promise<Record<string, string[]>>} The names of the runtime exports of each subpath of the package, from
 *     an import of its `default` entry.
 */
async function runtimeExports() {
    const { name, exports } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    /** @type {Record<string, string[]>} */
    const found = {};

    const entries = Object.entries(exports);
    const modules = await Promise.all(entries.map(([, entry]) => import(resolve(ROOT, entry.default))));

    for (const [index, [subpath]] of entries.entries()) {
        found[`${name}${subpath.slice(1)}`] = Object.keys(modules[index]);
    }

    return found;
}

async function main() {
    const exportsBySubpath = await runtimeExports();
    const problems = missingExports(exportsBySubpath, headingNames(readFileSync(join(ROOT, API), 'utf8')));

    for (const problem of problems) {
        process.stderr.write(`${problem}\n`);
    }

    const count = Object.values(exportsBySubpath).flat().length;

    process.stdout.write(`${count} runtime exports; ${problems.length} without a heading in ${API}\n`);
    process.exitCode = problems.length > 0 ? 1 : 0;
}

if (process.argv[1] === import.meta.filename) {
    // oxlint-disable-next-line node/no-top-level-await -- a script that Node runs, never a module that code requires
    await main();
}
