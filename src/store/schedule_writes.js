// The writes of `sqlane.schedules` (create, upsert, update): the same steps on every dialect, in the caller's
// transaction (PostgreSQL: under a savepoint; MySQL and MariaDB: a refusal deletes the rows that the call inserted),
// or in a transaction of sqlane's own. The SQL is in <dialect>_schedule_writes.js; what
// each item does to its row is schedule_changes.js. See docs/design.md › Schedules.
import { newRowValues, rowChange } from '../schedule_changes.js';
import { deleteLabels, insertLabels } from './schedule_labels.js';

/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {import('../schedule_fields.js').CheckedItem} CheckedItem */
/** @typedef {import('../schedule_changes.js').StoredSchedule} StoredSchedule */
/** @typedef {import('../schedule_changes.js').RowValues} RowValues */

/**
 * @typedef {object} WriteCall
 * @property {'create' | 'upsert' | 'update'} mode Create and upsert insert the missing rows; update does not.
 * @property {CheckedItem[]} items Valid, of one lane, sorted by id.
 * @property {string | null} notifyChannel PostgreSQL: the NOTIFY of `s:<lane>`, delivered at the commit.
 * @property {(outcomes: Map<string, RowOutcome>) => void} [check] Throws to refuse the call: after the rows are
 *     locked and compared, before any change is written.
 */

/**
 * The rows of a call, locked: the ones that existed, and the ones that the call inserted.
 * @typedef {object} Acquired
 * @property {number} dbNowMs The database time, read once, first: the time of the write.
 * @property {Map<string, StoredSchedule>} existing By id: the rows that existed before the call, as they are.
 * @property {Map<string, RowValues>} created By id: the rows that the call inserted, with their values.
 */

/**
 * The SQL of a dialect.
 * @typedef {object} WriteStatements
 * @property {'mysql' | 'postgres'} family
 * @property {(executor: Executor, p: string, call: WriteCall, valuesOf: (dbNowMs: number) => Map<string, RowValues>)
 *     => Promise<Acquired>} acquire Reads the database time; create and upsert insert the missing rows with
 *     `valuesOf` (never a locking read of a missing key: no gap lock). Every row of the call that exists is then
 *     locked. Update locks only the rows that it finds.
 * @property {(executor: Executor, p: string, changes: { id: string, values: RowValues }[]) => Promise<void>} writeRows
 *     Sorted by id; their definition, next time and due time, and `updated_at`.
 * @property {(executor: Executor, channel: string, message: string) => Promise<void>} [notify]
 * @property {() => void} [writing] Called before the first change is written (MySQL: what a failure undoes).
 */

/**
 * What a write did to the row of an item. `existing`: create found the key (`definedIn` tells by whom); `missing`:
 * update found no row.
 * @typedef {object} RowOutcome
 * @property {'created' | 'updated' | 'unchanged' | 'existing' | 'missing' | 'defined_in_code' | 'invalid'} outcome
 * @property {import('../types.js').ScheduleField[]} changedFields
 * @property {number | null} nextMs The next scheduled time after the write.
 * @property {'code' | 'database' | null} definedIn Of the row found.
 * @property {{ field: string, message: string } | null} problem `invalid`: a given field against the stored ones.
 */

/**
 * @param {Partial<RowOutcome> & Pick<RowOutcome, 'outcome'>} fields
 * @returns {RowOutcome}
 */
function outcomeOf(fields) {
    return { changedFields: [], nextMs: null, definedIn: null, problem: null, ...fields };
}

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
export async function runScheduleWrite(executor, p, statements, call) {
    const { mode, items } = call;
    const { dbNowMs, existing, created } = await statements.acquire(
        executor,
        p,
        call,
        nowMs => new Map(items.map(item => [item.id, newRowValues(item, nowMs)])),
    );
    /** @type {Map<string, RowOutcome>} */
    const outcomes = new Map();
    /** @type {{ id: string, values: RowValues }[]} */
    const changes = [];
    /** @type {import('./schedule_labels.js').LabeledRow[]} The labels whose rows go */
    const labelsGone = [];
    /** @type {import('./schedule_labels.js').LabeledRow[]} The labels whose rows come */
    const labelsAdded = [];

    for (const item of items) {
        const inserted = created.get(item.id);
        const stored = existing.get(item.id);

        if (inserted) {
            labelsAdded.push({ lane: item.lane, key: item.key, labels: inserted.labels });
            outcomes.set(item.id, outcomeOf({ outcome: 'created', nextMs: inserted.nextMs, definedIn: 'database' }));
        } else if (!stored) {
            outcomes.set(item.id, outcomeOf({ outcome: 'missing' }));
        } else if (mode === 'create') {
            outcomes.set(item.id, outcomeOf({ outcome: 'existing', nextMs: stored.nextMs, definedIn: stored.definedIn }));
        } else if (stored.definedIn !== 'database') {
            outcomes.set(item.id, outcomeOf({ outcome: 'defined_in_code', definedIn: stored.definedIn }));
        } else {
            const change = rowChange(item, stored, dbNowMs);

            if (change.problem) {
                outcomes.set(item.id, outcomeOf({ outcome: 'invalid', definedIn: 'database', problem: change.problem }));
            } else if (change.changedFields.length) {
                changes.push({ id: item.id, values: change.values });

                if (change.changedFields.includes('labels')) {
                    labelsGone.push({ lane: item.lane, key: item.key, labels: stored.labels });
                    labelsAdded.push({ lane: item.lane, key: item.key, labels: change.values.labels });
                }

                outcomes.set(item.id, outcomeOf({
                    outcome: 'updated',
                    changedFields: change.changedFields,
                    nextMs: change.values.nextMs,
                    definedIn: 'database',
                }));
            } else {
                // Nothing written: not even updated_at
                outcomes.set(item.id, outcomeOf({ outcome: 'unchanged', nextMs: stored.nextMs, definedIn: 'database' }));
            }
        }
    }

    call.check?.(outcomes);
    statements.writing?.();

    // The label rows of the rows locked or inserted: by primary key, each known to exist or to be missing. Then the
    // changes of the rows, in one statement
    const db = { executor, family: statements.family, p };

    await deleteLabels(db, labelsGone);
    await insertLabels(db, labelsAdded);

    if (changes.length) {
        await statements.writeRows(executor, p, changes);
    }

    // The runners of the lane read its rows again: at the commit
    if ((changes.length || created.size) && call.notifyChannel && statements.notify) {
        await statements.notify(executor, call.notifyChannel, `s:${items[0].lane}`);
    }

    return { dbNowMs, outcomes };
}
