// The values that vitest.config.js and global_setup.js give to the integration tests (`inject()`)
// oxlint-disable-next-line import/no-unassigned-import -- the import makes this file augment the module
import 'vitest';

declare module 'vitest' {
    export interface ProvidedContext {
        databaseName: string;
        databaseDialect: 'mysql' | 'mariadb' | 'postgres';
        databaseUrl: string;
        /** The data on a tmpfs (default `true`); the scale tests keep it on disk (vitest.config.js) */
        databaseInMemory?: boolean;
        /** PostgreSQL only: a role whose sessions default to REPEATABLE READ (global_setup.js) */
        repeatableReadUrl: string;
    }
}
