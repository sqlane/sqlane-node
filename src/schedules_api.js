// The writes of `sqlane.schedules`: create, upsert, update and their …Many. Each call checks all its items in JS
// first, then runs in the caller's transaction under a savepoint (a rejected call writes nothing and leaves the
// transaction usable), or in a short transaction of sqlane's own on a pool. Then the runners of the lane read it again:
// PostgreSQL NOTIFY at the commit, or a hint. The SQL is in store/<dialect>_schedule_writes.js. See docs/design.md ›
// Schedules.
import {
    InvalidOptionsError,
    ScheduleAlreadyExistsError,
    ScheduleDefinedInCodeError,
    ScheduleNotFoundError,
} from './errors.js';
import { withSchemaError } from './global_pauses.js';
import { shown } from './jobs_api.js';
import { checkItems, checkItemShape, checkItemsShape, invalidScheduleError } from './schedule_fields.js';
import { underSavepoint } from './store/savepoint.js';
import { isQuickRetryError } from './transient_error.js';
import { checkConnection, checkObject } from './validate.js';

/** Tries of a write in a transaction of sqlane's own, on a deadlock or a serialization failure */
const MAX_OWN_TRIES = 3;

/** @typedef {import('./types.js').ScheduleWriteResult} ScheduleWriteResult */
/** @typedef {import('./types.js').InvalidScheduleField} InvalidScheduleField */
/** @typedef {import('./store/schedule_writes.js').RowOutcome} RowOutcome */

/**
 * @typedef {object} WriteSpec
 * @property {string} where `schedules.create`
 * @property {'create' | 'upsert' | 'update'} mode
 * @property {boolean} many
 * @property {readonly string[]} names The fields of the params.
 */

/**
 * @typedef {object} ScheduleWritesParams
 * @property {import('./store/store.js').Store} store
 * @property {import('./types.js').Adapter<any>} adapter
 * @property {import('./defaults.js').ResolvedDefaults} defaults
 * @property {number} maxPayloadBytes
 * @property {string | null} notifyChannel
 * @property {import('./hint_channel.js').HintChannel} hintChannel
 * @property {() => import('./sqlane_internals.js').AttachedRunner | null} attached
 * @property {(operation: string, error: unknown) => void} reportError
 */

/** @type {Record<string, WriteSpec>} */
const SPECS = {
    create: { where: 'schedules.create', mode: 'create', many: false, names: ['connection', 'schedule', 'ifExists'] },
    createMany: {
        where: 'schedules.createMany',
        mode: 'create',
        many: true,
        names: ['connection', 'schedules', 'ifExists', 'ifInvalid'],
    },
    upsert: { where: 'schedules.upsert', mode: 'upsert', many: false, names: ['connection', 'schedule'] },
    upsertMany: { where: 'schedules.upsertMany', mode: 'upsert', many: true, names: ['connection', 'schedules', 'ifInvalid'] },
    update: { where: 'schedules.update', mode: 'update', many: false, names: ['connection', 'schedule', 'ifNotFound'] },
    updateMany: {
        where: 'schedules.updateMany',
        mode: 'update',
        many: true,
        names: ['connection', 'schedules', 'ifNotFound', 'ifInvalid'],
    },
};

/**
 * @param {unknown} value
 * @param {string} name
 * @param {readonly string[]} allowed The first is the default.
 * @param {string} where
 * @returns {string}
 */
function choiceOf(value, name, allowed, where) {
    if (value === undefined) {
        return allowed[0];
    }

    if (typeof value !== 'string' || !allowed.includes(value)) {
        throw new InvalidOptionsError(`${where}: "${name}" must be ${allowed.map(item => `'${item}'`).join(' or ')}, got ${
            shown(value)}`);
    }

    return value;
}

/**
 * @param {string} lane
 * @param {string} key
 * @param {Partial<ScheduleWriteResult>} fields
 * @returns {ScheduleWriteResult}
 */
function resultOf(lane, key, fields) {
    return {
        lane,
        key,
        outcome: 'unchanged',
        changedFields: [],
        nextScheduledAt: null,
        invalidFields: [],
        ...fields,
    };
}

/**
 * @param {readonly { lane: string, key: string }[]} schedules
 * @returns {string}
 */
function namesOf(schedules) {
    const shownNames = schedules.slice(0, 3).map(({ key }) => JSON.stringify(key)).join(', ');

    return `${shownNames}${schedules.length > 3 ? ` (and ${schedules.length - 3} more)` : ''} of lane "${
        schedules[0].lane}"`;
}

/**
 * The results of a call from the outcomes of its rows, or the error that rejects it.
 * @param {WriteSpec} spec
 * @param {{ ifExists: string, ifNotFound: string, ifInvalid: string }} options
 * @param {import('./schedule_fields.js').CheckedItems} checked
 * @param {Map<string, RowOutcome>} outcomes By id: the valid items.
 * @returns {{ results: ScheduleWriteResult[], error: Error | null }}
 */
function decide(spec, options, checked, outcomes) {
    const { where, mode, many } = spec;
    /** @type {ScheduleWriteResult[]} */
    const results = [];
    /** @type {{ lane: string, key: string, definedIn: 'code' | 'database' }[]} */
    const existing = [];
    /** @type {{ lane: string, key: string }[]} */
    const missing = [];
    /** @type {{ lane: string, key: string }[]} */
    const inCode = [];
    /** @type {InvalidScheduleField[]} */
    const invalid = [];

    for (const [index, item] of checked.items.entries()) {
        if (!item) {
            const fields = checked.invalid[index];
            const key = fields[0].key ?? '';

            results.push(resultOf(checked.lane, key, { outcome: 'invalid', invalidFields: fields }));
            continue;
        }

        const { lane, key } = item;
        const row = /** @type {RowOutcome} */ (outcomes.get(item.id));
        const nextScheduledAt = row.nextMs === null ? null : new Date(row.nextMs);

        switch (row.outcome) {
            case 'created':
            case 'unchanged':
                results.push(resultOf(lane, key, { outcome: row.outcome, nextScheduledAt }));
                break;
            case 'updated':
                results.push(resultOf(lane, key, { outcome: 'updated', changedFields: row.changedFields, nextScheduledAt }));
                break;
            case 'existing':
                existing.push({ lane, key, definedIn: /** @type {'code' | 'database'} */ (row.definedIn) });
                results.push(resultOf(lane, key, { outcome: 'kept_existing', nextScheduledAt }));
                break;
            case 'missing':
                missing.push({ lane, key });
                results.push(resultOf(lane, key, { outcome: 'not_found' }));
                break;
            case 'defined_in_code':
                inCode.push({ lane, key });
                results.push(resultOf(lane, key, { outcome: 'defined_in_code' }));
                break;
            default: {
                const problem = /** @type {{ field: string, message: string }} */ (row.problem);
                const field = { itemIndex: index, key, field: problem.field, message: problem.message };

                invalid.push(field);
                results.push(resultOf(lane, key, { outcome: 'invalid', invalidFields: [field] }));
            }
        }
    }

    if (invalid.length && (!many || options.ifInvalid === 'throw')) {
        return { results, error: invalidScheduleError(where, invalid) };
    }

    if (mode === 'create' && existing.length && options.ifExists === 'throw') {
        return {
            results,
            error: new ScheduleAlreadyExistsError(`${where}: the lane has a schedule with the key ${namesOf(existing)}: `
                + 'ifExists: \'keep\' leaves it as it is', { schedules: existing }),
        };
    }

    // A single write of a definition refuses a code-defined key; a …Many reports it
    if (inCode.length && !many) {
        return {
            results,
            error: new ScheduleDefinedInCodeError(`${where}: the schedule ${namesOf(inCode)} is defined in code: `
                + 'change its defineSchedule() and deploy', { schedules: inCode }),
        };
    }

    if (missing.length && options.ifNotFound === 'throw') {
        return {
            results,
            error: new ScheduleNotFoundError(`${where}: no schedule ${namesOf(missing)}: ifNotFound: 'report' `
                + 'reports it', { schedules: missing }),
        };
    }

    return { results, error: null };
}

/**
 * After a write that changed a lane's rows: the runners of the lane read it again. PostgreSQL NOTIFY came in the
 * transaction; else a hint, after the commit when the adapter knows it.
 * @param {Pick<ScheduleWritesParams, 'adapter' | 'notifyChannel' | 'hintChannel' | 'attached' | 'reportError'>} params
 * @returns {(connection: unknown, lane: string, owned: boolean) => void} `owned`: the write ran in a transaction of
 *     sqlane's own: committed.
 */
export function createScheduleWake({ adapter, notifyChannel, hintChannel, attached, reportError }) {
    return (connection, lane, owned) => {
        /**
         * @param {boolean} committed
         */
        const work = (committed) => {
            try {
                attached()?.onScheduleWrite(lane, committed);

                if (!notifyChannel) {
                    hintChannel.publish(`s:${lane}`);
                }
            } catch (error) {
                reportError('after_commit', error);
            }
        };

        if (owned) {
            work(true);

            return;
        }

        let hooked = false;

        try {
            hooked = adapter.afterCommit?.(/** @type {any} */ (connection), () => work(true)) ?? false;
        } catch (error) {
            reportError('after_commit', error);
        }

        if (!hooked) {
            work(false);
        }
    };
}

/**
 * @param {ScheduleWritesParams} params
 * @returns {Pick<import('./sqlane.js').SqlaneSchedules, 'create' | 'createMany' | 'upsert' | 'upsertMany' | 'update'
 *     | 'updateMany'>}
 */
export function createScheduleWrites({
    store,
    adapter,
    defaults,
    maxPayloadBytes,
    notifyChannel,
    hintChannel,
    attached,
    reportError,
}) {
    const wake = createScheduleWake({ adapter, notifyChannel, hintChannel, attached, reportError });

    /**
     * @param {WriteSpec} spec
     * @param {unknown} params
     * @returns {Promise<ScheduleWriteResult[]>}
     */
    async function write(spec, params) {
        const { where, mode, many } = spec;
        const scope = { where, ErrorClass: InvalidOptionsError };
        const given = checkObject(params, spec.names, 'params', scope);

        checkConnection(given.connection, scope);

        const options = {
            ifExists: choiceOf(given.ifExists, 'ifExists', ['throw', 'keep'], where),
            ifNotFound: choiceOf(given.ifNotFound, 'ifNotFound', ['throw', 'report'], where),
            ifInvalid: choiceOf(given.ifInvalid, 'ifInvalid', ['throw', 'report'], where),
        };
        const items = many
            ? checkItemsShape(given.schedules, where, 'schedules')
            : [checkItemShape(given.schedule, where)];
        const checked = checkItems(items, {
            where,
            full: mode !== 'update',
            laneName: mode === 'update',
            defaults,
            maxPayloadBytes,
        });
        const invalid = checked.invalid.flat();

        if (invalid.length && (!many || options.ifInvalid === 'throw')) {
            throw invalidScheduleError(where, invalid);
        }

        const valid = checked.items.filter(item => item !== null).toSorted((a, b) => (a.id < b.id ? -1 : 1));

        if (!valid.length) {
            return decide(spec, options, checked, new Map()).results;
        }

        const connection = /** @type {any} */ (given.connection);
        /** @type {{ results: ScheduleWriteResult[], error: Error | null, changed: boolean }} */
        let decided = { results: [], error: null, changed: false };
        /** @type {import('./store/schedule_writes.js').WriteCall} */
        const call = {
            mode,
            items: valid,
            notifyChannel,
            // The decision, before any change is written: a refusal throws, and the call's inserts are undone
            check: (outcomes) => {
                const changed = [...outcomes.values()]
                    .some(row => row.outcome === 'created' || row.outcome === 'updated');

                decided = { ...decide(spec, options, checked, outcomes), changed };

                if (decided.error) {
                    throw decided.error;
                }
            },
        };
        /**
         * @param {import('./types.js').Executor} executor
         * @returns {Promise<void>}
         */
        const run = async (executor) => {
            await store.writeSchedules(executor, call);
        };
        const isRefusal = (/** @type {unknown} */ error) => error === decided.error;
        let owned = false;

        await withSchemaError(where, async () => {
            for (let tries = 1; ; tries++) {
                const ownRun = adapter.poolTransaction?.(connection, run) ?? null;

                if (!ownRun) {
                    break;
                }

                owned = true;

                try {
                    // oxlint-disable-next-line no-await-in-loop -- one try after the other
                    await ownRun;

                    return;
                } catch (error) {
                    if (isRefusal(error) || !isQuickRetryError(error) || tries >= MAX_OWN_TRIES) {
                        throw error;
                    }
                }
            }

            // The caller's transaction. MySQL and MariaDB: no savepoint (a driver may refuse SAVEPOINT); a refusal is
            // decided before any change is written, and the write deletes the rows it inserted. PostgreSQL: under a
            // savepoint, as a failed statement aborts the transaction
            if (adapter.dialect !== 'postgres') {
                await adapter.inTransaction(connection, run);

                return;
            }

            const error = await adapter.inTransaction(connection, executor => underSavepoint(executor, 'sqlane_schedules',
                run));

            if (error) {
                throw error;
            }
        });

        if (decided.changed) {
            wake(connection, checked.lane, owned);
        }

        return decided.results;
    }

    return {
        create: async params => (await write(SPECS.create, params))[0],
        createMany: params => write(SPECS.createMany, params),
        upsert: async params => (await write(SPECS.upsert, params))[0],
        upsertMany: params => write(SPECS.upsertMany, params),
        update: async params => (await write(SPECS.update, params))[0],
        updateMany: params => write(SPECS.updateMany, params),
    };
}
