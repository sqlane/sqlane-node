export type Executor = import('../types.js').Executor;
export type Family = 'mysql' | 'postgres';
export type Db = {
    executor: Executor;
    family: Family;
    p: string;
};
export type LabeledRow = {
    lane: string;
    key: string;
    labels: Readonly<Record<string, string>>;
};
/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {'mysql' | 'postgres'} Family */
/** @typedef {{ executor: Executor, family: Family, p: string }} Db */
/** @typedef {{ lane: string, key: string, labels: Readonly<Record<string, string>> }} LabeledRow */
/**
 * @param {string | null | undefined} labelsJson
 * @returns {boolean} The labels hold a label.
 */
export declare function hasLabels(labelsJson: string | null | undefined): boolean;
/**
 * @param {unknown} json The `labels` column, as text; null: none.
 * @returns {Record<string, string>}
 */
export declare function labelsOfJson(json: unknown): Record<string, string>;
export type StoredPause = {
    reason: string;
    pausedAt: number;
};
/**
 * A pause reason as stored in the `pauses` column.
 * @typedef {{ reason: string, pausedAt: number }} StoredPause
 */
/**
 * @param {unknown} json The `pauses` column, as text; null: none.
 * @returns {StoredPause[]} Oldest first.
 */
export declare function pausesOfJson(json: unknown): StoredPause[];
/**
 * Inserts the label rows of these labels: missing, as the locked row of each schedule holds other labels (no locking
 * read of a missing key, no gap lock). PostgreSQL: a row left over takes the value.
 * @param {Db} db `executor`: in the transaction of the write.
 * @param {readonly LabeledRow[]} rows
 * @returns {Promise<void>} No statement when no row has a label.
 */
export declare function insertLabels({ executor, family, p }: Db, rows: readonly LabeledRow[]): Promise<void>;
/**
 * Deletes the label rows of these labels, by primary key: each exists, as the locked row of its schedule holds it.
 * @param {Db} db `executor`: in the transaction of the write.
 * @param {readonly LabeledRow[]} rows
 * @returns {Promise<void>} No statement when no row has a label.
 */
export declare function deleteLabels({ executor, family, p }: Db, rows: readonly LabeledRow[]): Promise<void>;
/**
 * Moves the label rows of these labels to another lane, by primary key (`moveToLane`).
 * @param {Db} db `executor`: in the transaction of the move.
 * @param {readonly LabeledRow[]} rows Their lane: the old one.
 * @param {string} to
 * @returns {Promise<void>}
 */
export declare function moveLabels({ executor, family, p }: Db, rows: readonly LabeledRow[], to: string): Promise<void>;
/**
 * The label rows of code-defined schedules whose definition copy a runner just wrote, rebuilt from their rows: those
 * of the schedules deleted, then those of the `labels` of each row inserted. On the queue's pool (READ COMMITTED: a
 * delete by the schedule takes no gap lock), in the transaction of the copy, which locks the rows.
 * @param {Db} db
 * @param {readonly { id: string }[]} given The id of a schedule's row is `<lane>:<key>`: a lane has no `:`.
 * @returns {Promise<void>}
 */
export declare function rebuildLabels({ executor, family, p }: Db, given: readonly {
    id: string;
}[]): Promise<void>;
