// The code blocks of the docs (README.md and docs/**/*.md) compile against the package's types, fit the page, and stay
// copies of the files they show:
// - Each `ts` and `js` block type-checks with the repo's tsc and the root node_modules, as a module of its own. The
//   blocks of a page share a folder: a block titled `ts [jobs.ts]`, or whose first line is `// jobs.ts`, is the file
//   jobs.ts, which the others import as `./jobs.js`. A block takes the names that it does not define from
//   docs/check/global.d.ts, the docs' vocabulary (`sqlane`, `db`, `sendEmail`…), and from the exports of
//   `@sqlane/core` and its adapters. The modules that a block imports but no block of its page shows (`./db.js`,
//   `./jobs.js`…) are in docs/check/fixtures/; a block of the page of the same name takes their place.
// - Each line of a code block, in any language, is at most 100 columns: a wider line scrolls on the website. A line of
//   one word, such as a URL or a value to copy, may be wider.
// - An HTML comment on the line before a block, which GitHub and the website do not show, says what else to check:
//   <!-- check: signature -->        Each declaration of the block, `name(params: P): R`, `sqlane.jobs.get(…): R`,
//                                    `type X = …`, `interface X {…}` or `class X extends Y {…}`, is mutually
//                                    assignable with the export of that name, or with the member of `Sqlane<C>`,
//                                    `Runner`, `Mount` or `HandlerContext<any, R>` (`setProgress(…)`). `import type`
//                                    lines before them name the types of other modules.
//   <!-- check: fields of X -->      Each line `name: T` or `name?: T` of the block is that field of the type X.
//   <!-- check: prelude=<name> -->   The block starts with docs/check/preludes/<name>.ts: the names of a library
//                                    other than Drizzle, such as `knex` for `prelude=knex`.
//   <!-- check: skip (reason) -->    Not type-checked, for the reason given, such as code of an older major.
//   <!-- embed: path#region -->      The block is a copy of the lines between `// #region <region>` and
//                                    `// #endregion` in a file of the repository, or of the whole file without
//                                    `#region`. `--fix` copies them again.
// The upgrade guides to older majors (docs/migrations/<N>.md, N below the package's major) show the API of that major:
// their blocks are not type-checked.
// Usage: node scripts/check_doc_blocks.js [--fix]
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
/** The blocks as files: inside the package, so that `@sqlane/core` and the root node_modules resolve */
const CACHE = join(ROOT, 'node_modules/.cache/sqlane/doc_blocks');
const CHECK = 'docs/check';
const FIXTURES = `${CHECK}/fixtures`;
const PRELUDES = `${CHECK}/preludes`;
/** The copy of docs/check/global.d.ts in CACHE */
const GLOBAL = 'check/global.ts';
export const WIDTH = 100;

/**
 * @typedef {object} Block A fenced code block of a Markdown file.
 * @property {number} line The 1-based line of its first line of code.
 * @property {string} lang The language of its info string: `ts`, `sh`, or empty.
 * @property {string | undefined} title The file name of its info string: `jobs.ts` for `ts [jobs.ts]`.
 * @property {string[]} code Its lines, without the indentation of its fence.
 * @property {string} indent The indentation of its fence.
 * @property {string | undefined} check The value of a `<!-- check: … -->` before it: `signature`, `skip (…)`.
 * @property {string | undefined} embed The value of an `<!-- embed: … -->` before it: `examples/worker.js#handlers`.
 */

/**
 * @typedef {object} Problem
 * @property {number} line The 1-based line in the Markdown file.
 * @property {string} message
 */

/**
 * @param {string} text Markdown.
 * @returns {Block[]} Its fenced code blocks, with the hints of the HTML comments right before them.
 */
export function parseBlocks(text) {
    const lines = text.split('\n');
    /** @type {Block[]} */
    const blocks = [];

    for (let index = 0; index < lines.length; index++) {
        const open = /^(?<indent> *)(?<fence>`{3,}|~{3,})(?<info>[^`]*)$/u.exec(lines[index])?.groups;

        if (!open) {
            continue;
        }

        const close = new RegExp(`^ *${open.fence[0]}{${open.fence.length},}\\s*$`, 'u');
        const end = lines.findIndex((line, at) => at > index && close.test(line));
        const last = end === -1 ? lines.length : end;
        /** @type {Record<string, string>} */
        const hints = {};

        // The comments right before the fence, with at most one blank line between them and the fence
        for (let at = index - 1; at >= 0; at--) {
            const hint = /^ *<!--\s*(?<key>check|embed):\s*(?<value>.*?)\s*-->\s*$/u.exec(lines[at])?.groups;

            if (hint) {
                hints[hint.key] = hint.value;
            } else if (lines[at].trim() !== '' || at !== index - 1) {
                break;
            }
        }

        blocks.push({
            line: index + 2,
            lang: /^\s*(?<lang>[\w-]*)/u.exec(open.info)?.groups?.lang ?? '',
            title: /\[(?<title>[^\]]+)\]/u.exec(open.info)?.groups?.title,
            code: lines.slice(index + 1, last)
                .map(line => (line.startsWith(open.indent) ? line.slice(open.indent.length) : line.trimStart())),
            indent: open.indent,
            check: hints.check,
            embed: hints.embed,
        });
        index = last;
    }

    return blocks;
}

/**
 * @param {Block[]} blocks
 * @returns {Problem[]} The lines of code wider than WIDTH columns, with the indentation of their fence, except a
 *     line of one word.
 */
export function wideLines(blocks) {
    return blocks.flatMap(block => block.code.flatMap((code, offset) => {
        const width = [...code].length + block.indent.length;

        // One word, such as a URL or a value to copy, has no place to wrap
        return width > WIDTH && /\s/u.test(code.trim())
            ? [{ line: block.line + offset, message: `${width} columns, over ${WIDTH}: wrap the line` }]
            : [];
    }));
}

/**
 * @param {string} source A file of the repository.
 * @param {string | undefined} region The name of a region, `// #region <name>` … `// #endregion`; none: the file.
 * @returns {string[]} The lines of the region or the file, without the lines that open or close a region, and
 *     without their common indentation.
 */
export function regionOf(source, region) {
    let lines = source.replace(/\n$/u, '').split('\n');

    if (region) {
        const start = lines.findIndex(line => line.trim() === `// #region ${region}`);
        let depth = 0;
        const end = lines.findIndex((line, at) => {
            if (at > start && /^\s*\/\/ #region\b/u.test(line)) {
                depth++;
            } else if (at > start && /^\s*\/\/ #endregion\b/u.test(line)) {
                depth--;
            }

            return depth < 0;
        });

        if (start === -1 || end === -1) {
            throw new Error(`no region "${region}", from \`// #region ${region}\` to \`// #endregion\``);
        }

        lines = lines.slice(start + 1, end);
    }

    lines = lines.filter(line => !/^\s*\/\/ #(?:end)?region\b/u.test(line));

    const indent = Math.min(...lines.filter(line => line.trim()).map(line => line.length - line.trimStart().length));

    return Number.isFinite(indent) ? lines.map(line => line.slice(indent)) : lines;
}

/**
 * @param {string} text
 * @param {number} from The index of an opening bracket.
 * @returns {number} The index of its closing bracket: `()`, `{}`, `<>` and `[]` nest; the `>` of `=>` is no bracket.
 */
function closingOf(text, from) {
    let depth = 0;

    for (let index = from; index < text.length; index++) {
        const char = text[index];

        if ('({[<'.includes(char)) {
            depth++;
        } else if (')}]'.includes(char) || (char === '>' && text[index - 1] !== '=')) {
            depth--;

            if (depth === 0) {
                return index;
            }
        }
    }

    return -1;
}

/**
 * @param {string} name What a signature declares: `defineLane`, `sqlane.jobs.get`, `runner.mount`, `setProgress`.
 * @param {Map<string, string>} exports The module of each runtime export: `defineLane` → `@sqlane/core`,
 *     `pgAdapter` → `@sqlane/core/adapter-pg`.
 * @returns {string | undefined} The type of the real one, in TypeScript; none for an unknown name. An instance's
 *     connection type is `C`.
 */
export function realTypeOf(name, exports) {
    const [head, ...path] = name.split('.');
    const members = path.map(part => `[${JSON.stringify(part)}]`).join('');
    /** @type {Record<string, string>} */
    const owners = {
        sqlane: 'import(\'@sqlane/core\').Sqlane<C>',
        runner: 'import(\'@sqlane/core\').Runner',
        mount: 'import(\'@sqlane/core\').Mount',
    };

    if (owners[head] && path.length > 0) {
        return `${owners[head]}${members}`;
    }

    if (path.length === 0 && exports.has(head)) {
        return `typeof import(${JSON.stringify(exports.get(head))}).${head}`;
    }

    if (path.length === 0 && ['setProgress', 'forwardReply'].includes(head)) {
        return `import('@sqlane/core').HandlerContext<any, R>[${JSON.stringify(head)}]`;
    }

    return undefined;
}

/**
 * @typedef {object} CheckFile A block as TypeScript, and where its lines come from.
 * @property {string[]} lines
 * @property {number[]} origins The 0-based line of the block of each line.
 * @property {{ offset: number, message: string }[]} problems Found without tsc, by the 0-based line of the block.
 */

/**
 * What a signature check needs: `C`, the connection type of an instance, and `R`, the result type of a handler,
 * which a signature names as the real one does; and `__As<T, U>`, which is U if T and U are the same type, else T.
 * `const x: __As<Real, Doc> = doc` fails where Doc is not assignable to Real, unless they are the same: TypeScript
 * cannot relate some generic functions that are the same, such as `<V>(value: V & NoInfer<Jsonable<V>>) => void`.
 */
const SIGNATURE_HELPERS = 'declare const __connection: unique symbol; type C = { readonly [__connection]: true }; '
    + 'declare const __result: unique symbol; type R = { readonly [__result]: true }; '
    + 'type __Same<T, U> = (<X>() => X extends T ? 1 : 2) extends (<X>() => X extends U ? 1 : 2) ? true : false; '
    + 'type __As<T, U> = __Same<T, U> extends true ? U : T;';

/**
 * @param {string} real A type, in TypeScript.
 * @param {string} doc Another.
 * @returns {string} A statement that compiles only if the two are mutually assignable.
 */
function mutual(real, doc) {
    return `{ const a: __As<${real}, ${doc}> = null! as ${doc}; const b: __As<${doc}, ${real}> = null! as ${real}; `
        + 'void a; void b; }';
}

/**
 * Turns a signature block into TypeScript that compiles only if each of its declarations is mutually assignable with
 * the real one. Each declaration keeps its lines, so that an error points at it; the checks follow the block.
 *
 * @param {string[]} code The lines of the block.
 * @param {Map<string, string>} exports The module of each runtime export.
 * @param {Set<string>} types The names of the types that `@sqlane/core` exports.
 * @param {string} [fieldsOf] The type whose fields the block shows (`check: fields of X`), if any.
 * @returns {CheckFile}
 */
export function signatureFile(code, exports, types, fieldsOf) {
    const lines = [...code];
    /** @type {{ line: string, origin: number }[]} */
    const checks = [];
    /** @type {{ offset: number, message: string }[]} */
    const problems = [];
    const declares = /^(?:(?:type|interface|class)\s+\w|[\w$]+(?:\.[\w$]+)*\s*[<(]|[\w$]+\??\s*:)/u;
    const starts = lines.flatMap((line, offset) => (declares.test(line) ? [offset] : []));
    /**
     * @param {number} position
     * @returns {number} The last line of the declaration at the position in starts.
     */
    const lastLine = position => ((starts[position + 1] ?? lines.length) - 1);
    /** @type {Map<string, { doc: string, origin: number, real: string }>} */
    const functions = new Map();
    /** @type {string[]} */
    const fields = [];
    // Before the first declaration: `import type` lines, for the names of other packages, and comments
    let inImport = false;

    for (const line of lines.slice(0, starts[0] ?? lines.length)) {
        const text = line.trim();

        if (!inImport && text && !/^(?:\/\/|import type )/u.test(text)) {
            problems.push({
                offset: 0,
                message: 'a signature block starts with a declaration, after its `import type` lines',
            });
            break;
        }

        inImport = (inImport || text.startsWith('import type ')) && !text.endsWith(';');
    }

    for (const [position, offset] of starts.entries()) {
        const line = lines[offset];
        const declaration = /^(?<kind>type|interface|class)\s+(?<name>\w+)(?<rest>.*)$/u.exec(line)?.groups;
        const doc = `__Doc${offset}`;

        if (declaration) {
            const { kind, name, rest } = declaration;

            if (!types.has(name)) {
                problems.push({ offset, message: `${kind} ${name}: @sqlane/core exports no type of that name` });
                continue;
            }

            const close = rest.startsWith('<') ? closingOf(rest, 0) : -1;
            const params = close === -1 ? '' : rest.slice(0, close + 1);
            const args = params && `<${splitTop(params.slice(1, -1)).map(param => param.trim().split(/[\s=]/u)[0]).join(', ')}>`;
            const real = `import('@sqlane/core').${name}`;

            lines[offset] = `${kind === 'class' ? 'declare class' : kind} ${doc}${rest}`;
            checks.push({
                line: kind === 'class'
                    ? `${mutual(`typeof ${real}`, `typeof ${doc}`)} ${mutual(real, doc)}`
                    : `function ${doc}Check${params}() ${mutual(`${real}${args}`, `${doc}${args}`)}`,
                origin: offset,
            });
            continue;
        }

        const field = /^(?<name>[\w$]+)\??\s*:/u.exec(line)?.groups;

        if (field) {
            if (fieldsOf) {
                fields.push(field.name);
            } else {
                problems.push({ offset, message: `${field.name}: a field; name its type: \`check: fields of <Type>\`` });
            }

            continue;
        }

        const signature = /^(?<name>[\w$]+(?:\.[\w$]+)*)(?<rest>\s*[<(].*)$/u.exec(line)?.groups;
        const real = signature && realTypeOf(signature.name, exports);

        if (!signature || !real) {
            problems.push({
                offset,
                message: `${signature?.name ?? line.trim()}: no export of @sqlane/core, nor a member of Sqlane, Runner, `
                    + 'Mount or HandlerContext',
            });
            continue;
        }

        const name = functions.get(signature.name)?.doc ?? `__doc${offset}`;

        lines[offset] = `declare function ${name}${signature.rest}`;
        lines[lastLine(position)] = lines[lastLine(position)]
            .replace(/^(?<code>.*?);?(?<comment>\s*\/\/.*)?$/u, '$<code>;$<comment>');

        if (!functions.has(signature.name)) {
            functions.set(signature.name, { doc: name, origin: offset, real });
        }
    }

    // One check per function, after all its declarations: several declarations of one name are its overloads
    for (const { doc, origin, real } of functions.values()) {
        checks.push({ line: mutual(real, `typeof ${doc}`), origin });
    }

    if (fields.length > 0 && fieldsOf) {
        const real = `Pick<import('@sqlane/core').${fieldsOf}, ${fields.map(name => JSON.stringify(name)).join(' | ')}>`;
        const first = starts.find(offset => /^[\w$]+\??\s*:/u.test(lines[offset])) ?? 0;

        lines[first] = `type __Fields = { ${lines[first]}`;
        lines[lines.length - 1] = `${lines.at(-1)} };`;
        checks.push({ line: mutual(real, '__Fields'), origin: first });
    }

    return {
        lines: [SIGNATURE_HELPERS, ...lines, ...checks.map(check => check.line), 'export {};'],
        origins: [0, ...lines.map((_, offset) => offset), ...checks.map(check => check.origin), lines.length - 1],
        problems,
    };
}

/**
 * @param {string} list Type parameters, without their brackets.
 * @returns {string[]} Each parameter: split at the commas outside brackets.
 */
function splitTop(list) {
    const parts = [];
    let start = 0;
    let depth = 0;

    for (let index = 0; index < list.length; index++) {
        if ('({[<'.includes(list[index])) {
            depth++;
        } else if (')}]'.includes(list[index]) || (list[index] === '>' && list[index - 1] !== '=')) {
            depth--;
        } else if (list[index] === ',' && depth === 0) {
            parts.push(list.slice(start, index));
            start = index + 1;
        }
    }

    return [...parts, list.slice(start)];
}

/**
 * @param {string[]} code The lines of a block of code.
 * @returns {CheckFile} The block as a module: with `export {}` unless it imports or exports.
 */
export function moduleFile(code) {
    const isModule = code.some(line => /^\s*(?:import|export)\b(?!\s*\()/u.test(line));

    return {
        lines: isModule ? code : [...code, 'export {};'],
        origins: isModule ? code.map((_, offset) => offset) : [...code.map((_, offset) => offset), code.length - 1],
        problems: [],
    };
}

/**
 * @param {string} file A Markdown file of the repository: `README.md`, `docs/learn/schedules.md`.
 * @returns {string} The folder of its blocks: `readme`, `learn/schedules`.
 */
export function pageFolder(file) {
    return file === 'README.md' ? 'readme' : file.replace(/^docs\//u, '').replace(/\.md$/u, '');
}

/**
 * @param {string} file A Markdown file of the repository.
 * @param {number} major The major of the package.
 * @returns {boolean} Whether its blocks show the API of this major, so that they type-check: all but the upgrade
 *     guides to older majors.
 */
export function showsThisMajor(file, major) {
    const guide = /^docs\/migrations\/(?<major>\d+)\.md$/u.exec(file)?.groups;

    return !guide || Number(guide.major) >= major;
}

/**
 * @param {string} output What tsc printed: `path(line,col): error TSxxxx: message`, `error TSxxxx: message` for an
 *     error of no file, such as one of the tsconfig, and indented lines that go on.
 * @param {(path: string, line: number) => { file: string, line: number } | undefined} locate The Markdown line of a
 *     line of a generated file.
 * @returns {string[]} The errors, at the lines of the Markdown files.
 */
export function mapErrors(output, locate) {
    /** @type {string[]} */
    const errors = [];

    for (const line of output.split('\n')) {
        const error = /^(?<path>[^(]+)\((?<line>\d+),(?<column>\d+)\): (?<message>.*)$/u.exec(line)?.groups;

        if (error) {
            const at = locate(resolve(ROOT, error.path), Number(error.line));

            errors.push(at ? `${at.file}:${at.line}: ${error.message}` : line);
        } else if (/^error TS\d+:/u.test(line)) {
            errors.push(line);
        } else if (line.trim() && errors.length > 0) {
            errors[errors.length - 1] += `\n${line}`;
        }
    }

    return errors;
}

/**
 * @returns {Promise<Map<string, string>>} The module of each runtime export of each entry point of package.json:
 *     `defineLane` → `@sqlane/core`, `pgAdapter` → `@sqlane/core/adapter-pg`.
 */
export async function runtimeExports() {
    const { name, exports } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    /** @type {Map<string, string>} */
    const found = new Map();

    const entries = Object.entries(exports);
    const modules = await Promise.all(entries.map(([, entry]) => import(resolve(ROOT, entry.default))));

    for (const [index, [path]] of entries.entries()) {
        for (const key of Object.keys(modules[index])) {
            found.set(key, `${name}${path.slice(1)}`);
        }
    }

    return found;
}

/**
 * @returns {Promise<Set<string>>} The runtime exports of `@sqlane/core` that are classes, such as the errors.
 */
async function runtimeClasses() {
    const module = await import(resolve(ROOT, 'src/index.js'));

    return new Set(Object.keys(module).filter(name => typeof module[name] === 'function'
        && Function.prototype.toString.call(module[name]).startsWith('class')));
}

/**
 * @returns {Set<string>} The names of the types of `@sqlane/core`: types/index.d.ts and the types it re-exports with
 *     `export *`. The names of classes are types too.
 */
export function typeExports() {
    const names = new Set();
    /** @param {string} file */
    const read = (file) => {
        const text = readFileSync(join(ROOT, 'types', file), 'utf8');

        for (const match of text.matchAll(/^export (?:declare )?(?:type|interface|class|function|const) (\w+)/gmu)) {
            names.add(match[1]);
        }

        for (const match of text.matchAll(/^export (?:type )?\{([^}]*)\}/gmu)) {
            for (const name of match[1].split(',').map(part => part.trim().split(/\s+as\s+/u).at(-1)).filter(Boolean)) {
                names.add(name);
            }
        }

        for (const match of text.matchAll(/^export \* from '\.\/(.+)\.js';/gmu)) {
            read(`${match[1]}.d.ts`);
        }
    };

    read('index.d.ts');

    return names;
}

/**
 * @returns {string[]} README.md and the Markdown of docs/ that git tracks or would add.
 */
function markdownFiles() {
    const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'README.md', 'docs/'], {
        cwd: ROOT,
        encoding: 'utf8',
    });

    return [...new Set(files.split('\n'))].filter(file => file.endsWith('.md') && !file.includes('node_modules/')
        && existsSync(join(ROOT, file)));
}

/**
 * @param {Block} block
 * @param {boolean} fix
 * @returns {{ problems: string[], code?: string[] }} What differs from the embedded file; with fix, the code to write.
 */
function checkEmbed(block, fix) {
    const [path, region] = /** @type {string} */ (block.embed).split('#');
    const file = join(ROOT, path);

    if (!existsSync(file)) {
        return { problems: [`embed: no file ${path}`] };
    }

    let expected;

    try {
        expected = regionOf(readFileSync(file, 'utf8'), region);
    } catch (error) {
        return { problems: [`embed: ${path}: ${/** @type {Error} */ (error).message}`] };
    }

    if (expected.join('\n') === block.code.join('\n')) {
        return { problems: [] };
    }

    if (fix) {
        return { problems: [], code: expected };
    }

    const offset = expected.findIndex((line, at) => line !== block.code[at]);

    return {
        problems: [`embed: differs from ${block.embed} at its line ${offset + 1}: run \`node scripts/check_doc_blocks.js --fix\``],
    };
}

/**
 * @param {Map<string, string>} exports The module of each runtime export.
 * @param {Set<string>} classes The runtime exports that are classes: a type too.
 * @returns {string} A module that puts in scope each runtime export, and each type of `@sqlane/core` with
 *     its type parameters, as the docs use them without an import.
 */
export function exportsFile(exports, classes) {
    const lines = [...exports].map(([name, module]) => `    const ${name}: typeof import('${module}').${name};`);

    for (const [name, params] of typeDeclarations()) {
        const args = params && `<${splitTop(params.slice(1, -1)).map(param => param.trim().split(/[\s=]/u)[0]).join(', ')}>`;

        lines.push(`    type ${name}${params} = import('@sqlane/core').${name}${args};`);
    }

    for (const name of classes) {
        if (!lines.some(line => line.startsWith(`    type ${name}<`) || line.startsWith(`    type ${name} `))) {
            lines.push(`    type ${name} = import('${exports.get(name)}').${name};`);
        }
    }

    return `// The exports of @sqlane/core and its adapters, in scope (scripts/check_doc_blocks.js)\ndeclare global {\n`
        + `${lines.join('\n')}\n}\n\nexport {};\n`;
}

/**
 * @returns {Map<string, string>} Each type of `@sqlane/core` that types/ declares as `export type X<…> =` or
 *     `export interface X<…>`, with its type parameters (`<P = any, R = unknown>`, or empty).
 */
function typeDeclarations() {
    /** @type {Map<string, string>} */
    const found = new Map();
    /** @param {string} file */
    const read = (file) => {
        const text = readFileSync(join(ROOT, 'types', file), 'utf8');

        for (const match of text.matchAll(/^export (?:type|interface) (\w+)(?=[<\s=])/gmu)) {
            const at = match.index + match[0].length;
            const close = text[at] === '<' ? closingOf(text, at) : -1;

            found.set(match[1], close === -1 ? '' : text.slice(at, close + 1));
        }

        for (const match of text.matchAll(/^export \* from '\.\/(.+)\.js';/gmu)) {
            read(`${match[1]}.d.ts`);
        }
    };

    read('index.d.ts');

    return found;
}

/**
 * @param {string[]} code The lines of a block.
 * @param {string | undefined} title The file name of its info string.
 * @returns {string | undefined} Its file name: the title, or a first line such as `// jobs.ts`.
 */
export function fileNameOf(code, title) {
    return title ?? /^\/\/ (?<name>[\w./-]+\.[jt]s)$/u.exec(code[0] ?? '')?.groups?.name;
}

async function main() {
    const fix = process.argv.includes('--fix');
    const { version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    const major = Number(version.split('.')[0]);
    const exports = await runtimeExports();
    const classes = await runtimeClasses();
    const types = typeExports();
    /** @type {string[]} */
    const problems = [];
    /** @type {Map<string, { file: string, block: Block, origins: number[] }>} */
    const generated = new Map();

    rmSync(CACHE, { recursive: true, force: true });
    mkdirSync(CACHE, { recursive: true });
    // exports.ts and global.ts, not .d.ts: skipLibCheck, which the tsconfig of the repo sets, would hide their errors,
    // and a name whose type is an error is `any`, which no block can misuse
    writeFileSync(join(CACHE, 'exports.ts'), exportsFile(exports, classes));
    // A copy of docs/check: docs/ is a package of its own, where `@sqlane/core` does not resolve
    cpSync(join(ROOT, CHECK), join(CACHE, 'check'), { recursive: true });
    renameSync(join(CACHE, 'check/global.d.ts'), join(CACHE, GLOBAL));

    for (const file of markdownFiles()) {
        const text = readFileSync(join(ROOT, file), 'utf8');
        const blocks = parseBlocks(text);
        const folder = join(CACHE, pageFolder(file));
        /** @type {{ block: Block, code: string[] }[]} */
        const fixes = [];
        /** @type {Map<string, string>} */
        const files = new Map();

        for (const { line, message } of wideLines(blocks)) {
            problems.push(`${file}:${line}: ${message}`);
        }

        for (const block of blocks) {
            /**
             * @param {string} message
             * @param {number} [offset] The 0-based line in the block.
             */
            const report = (message, offset = 0) => {
                problems.push(`${file}:${block.line + offset}: ${message}`);
            };

            if (block.embed) {
                const embed = checkEmbed(block, fix);

                for (const message of embed.problems) {
                    report(message);
                }

                if (embed.code) {
                    fixes.push({ block, code: embed.code });
                }
            }

            if (!['ts', 'js'].includes(block.lang) || !showsThisMajor(file, major)) {
                continue;
            }

            const check = block.check ?? '';
            const fieldsOf = /^fields of (?<type>[\w<>, ]+)$/u.exec(check)?.groups?.type;
            const prelude = /^prelude=(?<name>\w+)$/u.exec(check)?.groups?.name;

            if (/^skip\b/u.test(check)) {
                if (!/^skip \(.+\)$/u.test(check)) {
                    report('check: skip needs a reason: `<!-- check: skip (the 11.x API) -->`');
                }

                continue;
            }

            if (check && check !== 'signature' && !fieldsOf && !prelude) {
                report(`check: unknown "${check}": signature, fields of <Type>, prelude=<name> or skip (<reason>)`);
                continue;
            }

            const name = fileNameOf(block.code, block.title) ?? `L${block.line}.${block.lang}`;

            if (files.has(name)) {
                report(`two blocks are ${name} on this page`);
                continue;
            }

            if ((check === 'signature' || fieldsOf) && block.lang !== 'ts') {
                report(`check: ${check} needs a \`ts\` block`);
                continue;
            }

            /** @type {CheckFile} */
            let result;

            if (prelude) {
                const path = join(ROOT, PRELUDES, `${prelude}.ts`);

                if (!existsSync(path)) {
                    report(`check: no prelude ${PRELUDES}/${prelude}.ts`);
                    continue;
                }

                const before = readFileSync(path, 'utf8').replace(/\n$/u, '').split('\n');

                result = moduleFile([...before, ...block.code]);
                result.origins = result.origins.map(origin => Math.max(0, origin - before.length));
            } else {
                result = check ? signatureFile(block.code, exports, types, fieldsOf) : moduleFile(block.code);
            }

            for (const { offset, message } of result.problems) {
                report(message, offset);
            }

            files.set(name, `${result.lines.join('\n')}\n`);
            generated.set(join(folder, name), { file, block, origins: result.origins });
        }

        // The shared fixtures first: a block of the page with the same name takes their place
        if (files.size > 0) {
            cpSync(join(ROOT, FIXTURES), folder, { recursive: true });
        }

        for (const [name, content] of files) {
            mkdirSync(dirname(join(folder, name)), { recursive: true });
            writeFileSync(join(folder, name), content);
        }

        if (fixes.length > 0) {
            const lines = text.split('\n');

            for (const { block, code } of fixes.toReversed()) {
                lines.splice(block.line - 1, block.code.length, ...code.map(line => (line ? `${block.indent}${line}` : line)));
            }

            writeFileSync(join(ROOT, file), lines.join('\n'));
            process.stdout.write(`${file}: copied ${fixes.length} embedded blocks\n`);
        }
    }

    const tsconfig = {
        extends: join(ROOT, 'tsconfig.json'),
        compilerOptions: { noEmit: true, allowJs: true, checkJs: true, types: ['node'] },
        files: [join(CACHE, GLOBAL), join(CACHE, 'exports.ts'), ...generated.keys()],
        include: [],
    };

    writeFileSync(join(CACHE, 'tsconfig.json'), JSON.stringify(tsconfig, null, 4));

    let output = '';
    /** @type {string | undefined} Why tsc failed: what it printed, or why it did not run */
    let failure;

    try {
        execFileSync(join(ROOT, 'node_modules/.bin/tsc'), ['-p', join(CACHE, 'tsconfig.json'), '--pretty', 'false'], {
            cwd: ROOT,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
        });
    } catch (error) {
        const { stdout, stderr } = /** @type {{ stdout?: string, stderr?: string }} */ (error);

        output = stdout ?? '';
        failure = [stdout, stderr].filter(text => text?.trim()).join('\n').trim() || String(error);
    }

    const errors = mapErrors(output, (path, line) => {
        const source = generated.get(path);

        if (source) {
            return { file: source.file, line: source.block.line + (source.origins[line - 1] ?? 0) };
        }

        // docs/check, or a copy of a fixture or a prelude in the folder of a page: reported once, at its own path
        const copy = relative(CACHE, path);

        if (copy === GLOBAL) {
            return { file: `${CHECK}/global.d.ts`, line };
        }

        if (copy.startsWith('check/')) {
            return { file: `${CHECK}/${copy.slice('check/'.length)}`, line };
        }

        const page = [...generated.values()].map(({ file }) => join(CACHE, pageFolder(file)))
            .find(folder => path.startsWith(`${folder}/`));
        const name = page ? relative(page, path) : '';
        const own = name && [FIXTURES, PRELUDES].find(dir => existsSync(join(ROOT, dir, name)));

        return own ? { file: `${own}/${name}`, line } : undefined;
    });

    // A failure with no error of a file, such as a crash or a missing tsc, fails the check too
    problems.push(...errors, ...(failure !== undefined && errors.length === 0 ? [`tsc failed: ${failure}`] : []));

    const unique = [...new Set(problems)];

    for (const problem of unique) {
        process.stderr.write(`${problem}\n`);
    }

    process.stdout.write(`${generated.size} blocks type-checked; ${unique.length} problems\n`);
    process.exitCode = unique.length > 0 ? 1 : 0;
}

if (process.argv[1] === import.meta.filename) {
    // oxlint-disable-next-line node/no-top-level-await -- a script that Node runs, never a module that code requires
    await main();
}
