/** The group of a job, for the order of the turns: the jobs without one are the last group (printable ASCII) */
export declare const LINE_GROUP = "COALESCE(fair_group, chr(127) COLLATE \"C\")";
/**
 * @param {string} p The table prefix.
 * @returns {import('../migrations.js').Migration[]}
 */
export declare function postgresMigrations(p: string): import('../migrations.js').Migration[];
/**
 * @param {string} p
 * @returns {string}
 */
export declare function postgresMigrationsTable(p: string): string;
