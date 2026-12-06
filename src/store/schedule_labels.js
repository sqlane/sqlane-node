// The labels and the pause reasons of schedules. Both are stored in the row of the schedule (`labels`, `pauses`: JSON),
// which a write reads under the row's lock; the labels again in `<p>schedule_labels`, one row per label, whose index
// (name, value, lane, key) finds the schedules of a label for `matching` and for the list's filter. Every write of a
// row's labels writes its label rows in the same transaction. See docs/design.md › Schedules.

/** @typedef {import('../types.js').Executor} Executor */
/** @typedef {'mysql' | 'postgres'} Family */
/** @typedef {{ executor: Executor, family: Family, p: string }} Db */
/** @typedef {{ lane: string, key: string, labels: Readonly<Record<string, string>> }} LabeledRow */

/**
 * @param {string | null | undefined} labelsJson
 * @returns {boolean} The labels hold a label.
 */
export function hasLabels(labelsJson) {
    return labelsJson !== null && labelsJson !== undefined && Object.keys(labelsOfJson(labelsJson)).length > 0;
}

/**
 * @param {unknown} json The `labels` column, as text; null: none.
 * @returns {Record<string, string>}
 */
export function labelsOfJson(json) {
    if (json === null || json === undefined) {
        return {};
    }

    const parsed = typeof json === 'string' ? JSON.parse(json) : json;

    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? /** @type {Record<string, string>} */ (parsed)
        : {};
}

/**
 * A pause reason as stored in the `pauses` column.
 * @typedef {{ reason: string, pausedAt: number }} StoredPause
 */

/**
 * @param {unknown} json The `pauses` column, as text; null: none.
 * @returns {StoredPause[]} Oldest first.
 */
export function pausesOfJson(json) {
    if (json === null || json === undefined) {
        return [];
    }

    const parsed = typeof json === 'string' ? JSON.parse(json) : json;

    return Array.isArray(parsed)
        ? parsed.map(pause => ({ reason: String(pause.reason), pausedAt: Number(pause.pausedAt) }))
        : [];
}

/**
 * @param {readonly LabeledRow[]} rows
 * @returns {{ lane: string, key: string, name: string, value: string }[]} One per label, in primary key order.
 */
function labelRowsOf(rows) {
    return rows.flatMap(({ lane, key, labels }) => Object.keys(labels).toSorted()
        .map(name => ({ lane, key, name, value: labels[name] })))
        .toSorted((a, b) => {
            if (a.lane !== b.lane) {
                return a.lane < b.lane ? -1 : 1;
            }

            if (a.key !== b.key) {
                return a.key < b.key ? -1 : 1;
            }

            return a.name < b.name ? -1 : 1;
        });
}

/** Label rows per statement */
const CHUNK = 500;

/**
 * Inserts the label rows of these labels: missing, as the locked row of each schedule holds other labels (no locking
 * read of a missing key, no gap lock). PostgreSQL: a row left over takes the value.
 * @param {Db} db `executor`: in the transaction of the write.
 * @param {readonly LabeledRow[]} rows
 * @returns {Promise<void>} No statement when no row has a label.
 */
export async function insertLabels({ executor, family, p }, rows) {
    const labels = labelRowsOf(rows);

    for (let start = 0; start < labels.length; start += CHUNK) {
        const chunk = labels.slice(start, start + CHUNK);
        const columns = [chunk.map(row => row.lane), chunk.map(row => row.key), chunk.map(row => row.name),
            chunk.map(row => row.value)];

        // oxlint-disable-next-line no-await-in-loop -- in primary key order
        await (family === 'postgres'
            ? executor.query(`
                INSERT INTO ${p}schedule_labels (lane, schedule_key, name, value)
                SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[])
                ON CONFLICT (lane, schedule_key, name) DO UPDATE SET value = EXCLUDED.value
            `, columns)
            : executor.query(`
                INSERT INTO ${p}schedule_labels (lane, schedule_key, name, value)
                VALUES ${chunk.map(() => '(?, ?, ?, ?)').join(', ')}
            `, chunk.flatMap(row => [row.lane, row.key, row.name, row.value])));
    }
}

/**
 * Deletes the label rows of these labels, by primary key: each exists, as the locked row of its schedule holds it.
 * @param {Db} db `executor`: in the transaction of the write.
 * @param {readonly LabeledRow[]} rows
 * @returns {Promise<void>} No statement when no row has a label.
 */
export async function deleteLabels({ executor, family, p }, rows) {
    const labels = labelRowsOf(rows);

    for (let start = 0; start < labels.length; start += CHUNK) {
        const chunk = labels.slice(start, start + CHUNK);

        // oxlint-disable-next-line no-await-in-loop -- in primary key order
        await (family === 'postgres'
            ? executor.query(`
                DELETE FROM ${p}schedule_labels
                 WHERE (lane, schedule_key, name) IN (SELECT * FROM unnest($1::text[], $2::text[], $3::text[]))
            `, [chunk.map(row => row.lane), chunk.map(row => row.key), chunk.map(row => row.name)])
            : executor.query(`
                DELETE FROM ${p}schedule_labels
                 WHERE (lane, schedule_key, name) IN (${chunk.map(() => '(?, ?, ?)').join(', ')})
            `, chunk.flatMap(row => [row.lane, row.key, row.name])));
    }
}

/**
 * Moves the label rows of these labels to another lane, by primary key (`moveToLane`).
 * @param {Db} db `executor`: in the transaction of the move.
 * @param {readonly LabeledRow[]} rows Their lane: the old one.
 * @param {string} to
 * @returns {Promise<void>}
 */
export async function moveLabels({ executor, family, p }, rows, to) {
    const labels = labelRowsOf(rows);

    for (let start = 0; start < labels.length; start += CHUNK) {
        const chunk = labels.slice(start, start + CHUNK);

        // oxlint-disable-next-line no-await-in-loop -- in primary key order
        await (family === 'postgres'
            ? executor.query(`
                UPDATE ${p}schedule_labels SET lane = $4
                 WHERE (lane, schedule_key, name) IN (SELECT * FROM unnest($1::text[], $2::text[], $3::text[]))
            `, [chunk.map(row => row.lane), chunk.map(row => row.key), chunk.map(row => row.name), to])
            : executor.query(`
                UPDATE ${p}schedule_labels SET lane = ?
                 WHERE (lane, schedule_key, name) IN (${chunk.map(() => '(?, ?, ?)').join(', ')})
            `, [to, ...chunk.flatMap(row => [row.lane, row.key, row.name])]));
    }
}

/**
 * The label rows of code-defined schedules whose definition copy a runner just wrote, rebuilt from their rows: those
 * of the schedules deleted, then those of the `labels` of each row inserted. On the queue's pool (READ COMMITTED: a
 * delete by the schedule takes no gap lock), in the transaction of the copy, which locks the rows.
 * @param {Db} db
 * @param {readonly { id: string }[]} given The id of a schedule's row is `<lane>:<key>`: a lane has no `:`.
 * @returns {Promise<void>}
 */
export async function rebuildLabels({ executor, family, p }, given) {
    if (!given.length) {
        return;
    }

    const sorted = given.map(({ id }) => {
        const at = id.indexOf(':');

        return { id, lane: id.slice(0, at), key: id.slice(at + 1) };
    }).toSorted((a, b) => (a.id < b.id ? -1 : 1));

    if (family === 'postgres') {
        await executor.query(`
            DELETE FROM ${p}schedule_labels
             WHERE (lane, schedule_key) IN (SELECT * FROM unnest($1::text[], $2::text[]))
        `, [sorted.map(row => row.lane), sorted.map(row => row.key)]);
        await executor.query(`
            INSERT INTO ${p}schedule_labels (lane, schedule_key, name, value)
            SELECT s.lane, s.key, l.key, l.value
              FROM ${p}schedules s CROSS JOIN LATERAL jsonb_each_text(s.labels) AS l
             WHERE s.id = ANY($1::text[]) AND jsonb_typeof(s.labels) = 'object'
             ORDER BY 1, 2, 3
            ON CONFLICT DO NOTHING
        `, [sorted.map(row => row.id)]);

        return;
    }

    await executor.query(`
        DELETE FROM ${p}schedule_labels WHERE (lane, schedule_key) IN (${sorted.map(() => '(?, ?)').join(', ')})
    `, sorted.flatMap(row => [row.lane, row.key]));
    await executor.query(`
        INSERT IGNORE INTO ${p}schedule_labels (lane, schedule_key, name, value)
        SELECT s.lane, s.\`key\`, l.name, JSON_UNQUOTE(JSON_EXTRACT(s.labels, CONCAT('$."', l.name, '"')))
          FROM ${p}schedules s FORCE INDEX (PRIMARY)
         CROSS JOIN JSON_TABLE(JSON_KEYS(s.labels), '$[*]' COLUMNS (name VARCHAR(64) PATH '$')) AS l
         WHERE s.id IN (${sorted.map(() => '?').join(', ')}) AND s.labels IS NOT NULL
    `, sorted.map(row => row.id));
}
