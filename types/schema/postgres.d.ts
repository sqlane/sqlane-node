/** The group of a job, for the order of the turns: the jobs without one are the last group (printable ASCII) */
export declare const LINE_GROUP = "COALESCE(fair_group, chr(127) COLLATE \"C\")";
/** The limit keys of a job as a number: a job past its maxStalls has none (its claim fails it) */
export declare const LINE = "CASE WHEN stalls > max_stalls THEN 0::bigint\n    ELSE COALESCE(hash_array_extended(limit_keys, 0), 0) # COALESCE(jsonb_hash_extended(rate_limits, 0), 0) END";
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
