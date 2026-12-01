// A service package exports its definitions (`export const convert = defineLane<P, R>(…)`) for its clients, and builds
// its declarations (`declaration`, or `composite` in a monorepo). Each inferred type must then be nameable from
// '@sqlane/core': a type of types/types.d.ts or types/sqlane.d.ts, outside the exports of the package, fails with
// TS2883. Inside this repo TypeScript names it by a relative path, so this compiles test/types/declaration_types.ts as
// an outside package: in a temporary folder, with @sqlane/core in its node_modules (a link to this repo).
// Usage: node scripts/check_declaration_emit.js
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const dir = mkdtempSync(join(tmpdir(), 'sqlane-declaration-'));

try {
    for (const [name, target] of [
        ['@sqlane/core', ROOT],
        ['@types/node', join(ROOT, 'node_modules/@types/node')],
        ['mysql2', join(ROOT, 'node_modules/mysql2')],
    ]) {
        mkdirSync(join(dir, 'node_modules', name, '..'), { recursive: true });
        symlinkSync(target, join(dir, 'node_modules', name), 'dir');
    }

    copyFileSync(join(ROOT, 'test/types/declaration_types.ts'), join(dir, 'index.ts'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'service', type: 'module' }));
    writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({
        compilerOptions: {
            strict: true,
            target: 'ES2024',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            types: ['node'],
            declaration: true,
            emitDeclarationOnly: true,
            outDir: 'out',
        },
        files: ['index.ts'],
    }));

    const { status } = spawnSync(join(ROOT, 'node_modules/.bin/tsc'), ['-p', dir], { stdio: 'inherit' });

    process.exitCode = status ?? 1;
} finally {
    rmSync(dir, { recursive: true, force: true });
}
