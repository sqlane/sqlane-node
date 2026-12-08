// The driver under a knex instance: for the knex adapter and the MikroORM adapter (MikroORM 6 runs on knex). Internal,
// not in the `exports` of package.json.
import { ConfigError } from '../errors.js';

/**
 * The driver of a knex instance, and the dialects that it can run.
 * @param {import('knex').Knex} knex
 * @param {string} where The adapter, for the error.
 * @returns {{ driverName: 'mysql2' | 'mariadb' | 'pg', dialects: import('../types.js').Dialect[] }}
 */
export function knexDriverOf(knex, where) {
    const client = /** @type {{ dialect?: unknown, driverName?: unknown, acquireConnection?: unknown } | undefined} */ (
        knex?.client
    );

    if (typeof knex?.transaction !== 'function' || typeof client?.acquireConnection !== 'function') {
        throw new ConfigError(`${where}: expects a knex instance (knex 3)`);
    }

    if (client.dialect === 'mysql' && client.driverName === 'mysql2') {
        return { driverName: 'mysql2', dialects: ['mysql', 'mariadb'] };
    }

    // The mariadb client of knex (and of MikroORM 6): MariaDB, on the callback API of the mariadb driver
    if (client.dialect === 'mysql' && client.driverName === 'mariadb') {
        return { driverName: 'mariadb', dialects: ['mariadb'] };
    }

    if (client.dialect === 'postgresql' && client.driverName === 'pg') {
        return { driverName: 'pg', dialects: ['postgres'] };
    }

    throw new ConfigError(
        `${where}: the client of knex must be "mysql2", "mariadb" or "pg", not ${JSON.stringify(client.driverName ?? null)}`,
    );
}
