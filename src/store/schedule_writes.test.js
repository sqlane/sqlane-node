import { describe, expect, test } from 'vitest';
import { resolveDefaults } from '../defaults.js';
import { defineLane } from '../define_lane.js';
import { newRowValues } from '../schedule_changes.js';
import { checkItems } from '../schedule_fields.js';
import { runScheduleWrite } from './schedule_writes.js';

const report = defineLane({ name: 'report' });
const NOW = Date.parse('2026-03-10T06:30:00Z');

/**
 * @param {Record<string, unknown>[]} given
 * @param {boolean} [full]
 * @returns {import('../schedule_fields.js').CheckedItem[]}
 */
function itemsOf(given, full = true) {
    return /** @type {import('../schedule_fields.js').CheckedItem[]} */ (checkItems(
        given.map(fields => ({ lane: report, timing: full ? { every: '1h' } : undefined, payload: full ? {} : undefined,
            ...fields })),
        { where: 'w', full, laneName: !full, defaults: resolveDefaults(), maxPayloadBytes: 1024 },
    ).items).toSorted((a, b) => (a.id < b.id ? -1 : 1));
}

/**
 * A fake dialect: the rows as `rows` holds them; the missing ones inserted by create and upsert.
 * @param {Record<string, Partial<import('../schedule_changes.js').StoredSchedule>>} rows By key.
 * @returns {{ statements: import('./schedule_writes.js').WriteStatements, writes: unknown[][], notified: string[] }}
 */
function fakeDialect(rows) {
    /** @type {unknown[][]} */
    const writes = [];
    /** @type {string[]} */
    const notified = [];

    return {
        writes,
        notified,
        statements: {
            family: 'postgres',
            acquire: async (_executor, _p, call, valuesOf) => {
                const existing = new Map();
                const created = new Map();
                const values = call.mode === 'update' ? new Map() : valuesOf(NOW);

                for (const item of call.items) {
                    const row = rows[item.key];

                    if (row) {
                        existing.set(item.id, {
                            ...newRowValues({ ...itemsOf([{ key: item.key }])[0] }, NOW - 1000),
                            id: item.id,
                            lane: item.lane,
                            key: item.key,
                            definedIn: 'database',
                            paused: false,
                            ...row,
                        });
                    } else if (call.mode !== 'update') {
                        created.set(item.id, values.get(item.id));
                    }
                }

                return { dbNowMs: NOW, existing, created };
            },
            writeRows: async (_executor, _p, changes) => {
                writes.push(changes.map(({ id }) => id));
            },
            notify: async (_executor, channel, message) => {
                notified.push(`${channel} ${message}`);
            },
        },
    };
}

/**
 * @param {import('./schedule_writes.js').WriteStatements} statements
 * @param {'create' | 'upsert' | 'update'} mode
 * @param {import('../schedule_fields.js').CheckedItem[]} items
 * @returns {Promise<Record<string, unknown>>} The outcome of each key.
 */
async function write(statements, mode, items) {
    const { outcomes } = await runScheduleWrite(/** @type {any} */ ({}), 'sqlane_', statements,
        { mode, items, notifyChannel: 'sqlane_ready' });

    return Object.fromEntries([...outcomes].map(([id, { outcome, changedFields, definedIn }]) => [id.slice(7), {
        outcome,
        changedFields,
        definedIn,
    }]));
}

describe('runScheduleWrite: the outcome of each row', () => {
    test('create: created, or existing with its kind; nothing changed, nothing notified but the created', async () => {
        const { statements, writes, notified } = fakeDialect({ b: {}, c: { definedIn: 'code' } });

        await expect(write(statements, 'create', itemsOf([{ key: 'a' }, { key: 'b' }, { key: 'c' }]))).resolves.toStrictEqual({
            a: { outcome: 'created', changedFields: [], definedIn: 'database' },
            b: { outcome: 'existing', changedFields: [], definedIn: 'database' },
            c: { outcome: 'existing', changedFields: [], definedIn: 'code' },
        });
        expect(writes).toStrictEqual([]);
        expect(notified).toStrictEqual(['sqlane_ready s:report']);
    });

    test('upsert: created, updated (one write of the changed rows), unchanged, defined_in_code', async () => {
        const { statements, writes, notified } = fakeDialect({ b: {}, c: { definedIn: 'code' }, d: {} });
        const items = itemsOf([{ key: 'a' }, { key: 'b', payload: 2 }, { key: 'c' }, { key: 'd' }]);

        await expect(write(statements, 'upsert', items)).resolves.toMatchObject({
            a: { outcome: 'created' },
            b: { outcome: 'updated', changedFields: ['payload'] },
            c: { outcome: 'defined_in_code' },
            d: { outcome: 'unchanged', changedFields: [] },
        });
        expect(writes).toStrictEqual([['report:b']]);
        expect(notified).toHaveLength(1);
    });

    test('update: missing, unchanged; nothing written nor notified when nothing changed', async () => {
        const { statements, writes, notified } = fakeDialect({ b: {} });

        await expect(write(statements, 'update', itemsOf([{ key: 'a' }, { key: 'b', catchUp: 'latest' }], false))).resolves
            .toMatchObject({ a: { outcome: 'missing' }, b: { outcome: 'unchanged' } });
        expect({ writes, notified }).toStrictEqual({ writes: [], notified: [] });
    });

    test('update: a field against the stored ones is invalid (an every below the stored jitter)', async () => {
        const { statements } = fakeDialect({ a: { jitterMs: 1_800_000 } });

        await expect(write(statements, 'update', itemsOf([{ key: 'a', timing: { every: '10m' } }], false))).resolves
            .toMatchObject({ a: { outcome: 'invalid' } });
    });
});
