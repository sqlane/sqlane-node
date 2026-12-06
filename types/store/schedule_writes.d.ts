export type Executor = import('../types.js').Executor;
export type CheckedItem = import('../schedule_fields.js').CheckedItem;
export type StoredSchedule = import('../schedule_changes.js').StoredSchedule;
export type RowValues = import('../schedule_changes.js').RowValues;
export type WriteCall = {
    /**
     * Create and upsert insert the missing rows; update does not.
     */
    mode: 'create' | 'upsert' | 'update';
    /**
     * Valid, of one lane, sorted by id.
     */
    items: CheckedItem[];
    /**
     * PostgreSQL: the NOTIFY of `s:<lane>`, delivered at the commit.
     */
    notifyChannel: string | null;
    /**
     * Throws to refuse the call: after the rows are
     * locked and compared, before any change is written.
     */
    check?: (outcomes: Map<string, RowOutcome>) => void;
};
export type Acquired = {
    /**
     * The database time, read once, first: the time of the write.
     */
    dbNowMs: number;
    /**
     * By id: the rows that existed before the call, as they are.
     */
    existing: Map<string, StoredSchedule>;
    /**
     * By id: the rows that the call inserted, with their values.
     */
    created: Map<string, RowValues>;
};
export type WriteStatements = {
    family: 'mysql' | 'postgres';
    /**
     * Reads the database time; create and upsert insert the missing rows with
     * `valuesOf` (never a locking read of a missing key: no gap lock). Every row of the call that exists is then
     * locked. Update locks only the rows that it finds.
     */
    acquire: (executor: Executor, p: string, call: WriteCall, valuesOf: (dbNowMs: number) => Map<string, RowValues>) => Promise<Acquired>;
    /**
     *     Sorted by id; their definition, next time and due time, and `updated_at`.
     */
    writeRows: (executor: Executor, p: string, changes: {
        id: string;
        values: RowValues;
    }[]) => Promise<void>;
    notify?: (executor: Executor, channel: string, message: string) => Promise<void>;
    /**
     * Called before the first change is written (MySQL: what a failure undoes).
     */
    writing?: () => void;
};
export type RowOutcome = {
    outcome: 'created' | 'updated' | 'unchanged' | 'existing' | 'missing' | 'defined_in_code' | 'invalid';
    changedFields: import('../types.js').ScheduleField[];
    /**
     * The next scheduled time after the write.
     */
    nextMs: number | null;
    /**
     * Of the row found.
     */
    definedIn: 'code' | 'database' | null;
    /**
     * `invalid`: a given field against the stored ones.
     */
    problem: {
        field: string;
        message: string;
    } | null;
};
/**
 * Writes the items of a call: inserts the missing rows (create, upsert), changes the stored database-defined rows
 * whose given fields differ (upsert, update), and leaves the rest as they are. `call.check` decides from the outcomes
 * whether the call throws, before the changes are written: then only the inserts are to undo.
 * @param {Executor} executor In a transaction.
 * @param {string} p
 * @param {WriteStatements} statements
 * @param {WriteCall} call
 * @returns {Promise<{ dbNowMs: number, outcomes: Map<string, RowOutcome> }>} By id.
 */
export declare function runScheduleWrite(executor: Executor, p: string, statements: WriteStatements, call: WriteCall): Promise<{
    dbNowMs: number;
    outcomes: Map<string, RowOutcome>;
}>;
