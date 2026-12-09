import { defineConfig } from 'vitest/config';
import { TEST_DATABASES } from './test/support/databases.js';

// oxlint-disable-next-line node/no-process-env -- the opt-in of the scale tests, and their databases
const { SQLANE_SCALE, SQLANE_SCALE_DATABASES } = process.env;

export default defineConfig({
    test: {
        passWithNoTests: true,
        coverage: {
            provider: 'v8',
            include: ['src/**/*.js'],
            exclude: ['src/**/*.test.js'],
        },
        projects: [
            {
                extends: true,
                test: {
                    name: 'unit',
                    include: [
                        'src/**/*.test.js',
                        'bench/regression/*.test.js',
                        'scripts/*.test.js',
                        'docs/.vitepress/*.test.js',
                    ],
                },
            },
            // One project per database: the same integration tests run against each one, in its own container
            ...TEST_DATABASES.map(({ name, dialect }) => ({
                extends: true,
                test: {
                    name: `integration:${name}`,
                    include: ['test/integration/**/*.test.js'],
                    globalSetup: ['test/support/global_setup.js'],
                    provide: { databaseName: name, databaseDialect: dialect },
                    hookTimeout: 30_000,
                    // Most tests create and migrate their own tables: 5 s (the default) ran out on a loaded CI runner,
                    // where a test that takes 0.5 s alone took over 5 s
                    testTimeout: 15_000,
                },
            })),
            // The scale tests (test/scale): a million schedules on each database, by hand before a release
            // (`pnpm test:scale`), never in `pnpm test` or CI. One database after the other (`--no-file-parallelism`),
            // or those of SQLANE_SCALE_DATABASES (`postgres-18,mysql-8.4`). The data on disk: it does not fit a tmpfs.
            ...SQLANE_SCALE === '1'
                ? TEST_DATABASES.filter(({ name }) => !SQLANE_SCALE_DATABASES
                    || SQLANE_SCALE_DATABASES.split(',').includes(name)).map(({ name, dialect }) => ({
                        extends: true,
                        test: {
                            name: `scale:${name}`,
                            include: ['test/scale/**/*.test.js'],
                            globalSetup: ['test/support/global_setup.js'],
                            provide: { databaseName: name, databaseDialect: dialect, databaseInMemory: false },
                            hookTimeout: 600_000,
                            // A hang fails in 30 minutes; each test takes a few at 1M rows
                            testTimeout: 30 * 60_000,
                        },
                    }))
                : [],
        ],
    },
});
