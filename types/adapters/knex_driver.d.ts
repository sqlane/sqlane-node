/**
 * The driver of a knex instance, and the dialects that it can run.
 * @param {import('knex').Knex} knex
 * @param {string} where The adapter, for the error.
 * @returns {{ driverName: 'mysql2' | 'mariadb' | 'pg', dialects: import('../types.js').Dialect[] }}
 */
export declare function knexDriverOf(knex: import('knex').Knex, where: string): {
    driverName: 'mysql2' | 'mariadb' | 'pg';
    dialects: import('../types.js').Dialect[];
};
