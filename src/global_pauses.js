// `sqlane.lanes.pauseGlobally()` / `resumeGlobally()`, `lanes.stats()` and `lanes.fairGroupStats()`: the pauses of
// lanes for every process, stored in the database, and the counts of the lanes. A runner reads the pauses in its claims
// (store/pauses.js). No runner needed. See docs/design.md › Global pauses. The pauses of schedules are
// schedules_bulk.js.
import { isScheduleDefinition } from './define_schedule.js';
import { InvalidParamsError, SchemaNotReadyError } from './errors.js';
import { isLaneDefinition } from './local_settings.js';
import { isRateKey } from './rate_keys.js';
import { isScheduleKey } from './schedule.js';
import { shown } from './jobs_api.js';
import { schemaErrorOf, withSchemaError } from './schema_error.js';
import { isMissingColumnError } from './transient_error.js';
import { checkedLaneName } from './lane_names.js';
import { checkConnection, checkNoExtraArguments, checkObject, isPlainObject } from './validate.js';

/**
 * A resume in the caller's transaction, whose commit the adapter cannot tell: the unblocks of its blocked jobs run
 * again at these times, when the commit can have happened
 */
const RESUME_RECHECKS_MS = [1000, 5000];

/**
 * The params of `lanes.pauseGlobally()` and `resumeGlobally()`.
 * @param {unknown} params `{ connection, lane }`: both required.
 * @param {number} extra The count of the arguments after the params.
 * @param {string} where
 * @returns {{ name: string, connection: unknown }} The name of the lane, and the connection.
 */
function laneParamsOf(params, extra, where) {
    const scope = { where, ErrorClass: InvalidParamsError };

    // Positional (lane, options), or a lane passed bare
    if (extra > 0 || typeof params === 'string' || isLaneDefinition(params)) {
        throw new InvalidParamsError(`${where}: takes one object, { connection, lane }, not (lane, options)`);
    }

    const { connection, lane } = checkObject(params, ['connection', 'lane'], 'params', scope);

    checkConnection(connection, scope);

    return { name: checkedLaneName(lane, where, '"lane"'), connection };
}

/**
 * A schedule given to a read: a definition, or its lane and key.
 * @param {unknown} schedule
 * @param {string} where
 * @returns {{ id: string, lane: string, key: string }} `id`: the primary key of its row, `<lane>:<key>`.
 */
export function scheduleOf(schedule, where) {
    if (!isScheduleDefinition(schedule) && (!isPlainObject(schedule) || isLaneDefinition(schedule))) {
        throw new InvalidParamsError(`${where}: "schedule" must be a schedule definition or { lane, key }`);
    }

    const given = isScheduleDefinition(schedule)
        ? schedule
        : checkObject(schedule, ['lane', 'key'], 'fields of "schedule"', { where, ErrorClass: InvalidParamsError });
    const lane = checkedLaneName(given.lane, where, '"lane"');

    if (!isScheduleKey(given.key)) {
        throw new InvalidParamsError(`${where}: "key" must have 1 to 64 printable ASCII characters, without spaces at `
            + 'the ends');
    }

    return { id: `${lane}:${given.key}`, lane, key: given.key };
}

/**
 * @typedef {object} GlobalPausesParams
 * @property {import('./store/store.js').Store} store
 * @property {import('./types.js').Adapter<any>} adapter
 * @property {() => import('./sqlane_internals.js').AttachedRunner | null} attached The runner of this process.
 * @property {import('./hint_channel.js').HintChannel} hintChannel
 * @property {(keys: string[]) => Promise<void>} unblockKeys Never rejects.
 * @property {(operation: import('./types.js').ErrorOperation, error: unknown) => void} reportError
 * @property {() => boolean} isClosed The sqlane is closed: no unblock after it.
 */

/**
 * @param {GlobalPausesParams} params
 * @returns {{
 *     lanes: Pick<import('./sqlane.js').SqlaneLanes, 'pauseGlobally' | 'resumeGlobally' | 'stats' | 'fairGroupStats'>,
 * }}
 */
export function createGlobalPauses({ store, adapter, attached, hintChannel, unblockKeys, reportError, isClosed }) {
    /**
     * The blocked jobs of a resumed lane, whose keys may have room or quota now (a pause took no room and no quota).
     * @param {string} lane
     * @returns {Promise<void>} Never rejects: an error is reported.
     */
    async function unblockLane(lane) {
        // The paused lanes of the last probe of this process list it still: the reads check in SQL until the next probe
        // (the delete of its pause may not have committed yet)
        store.forgetPausedLanes();

        try {
            const keys = await store.blockedKeysOfLane(lane);
            const slotKeys = keys.filter(key => !isRateKey(key));
            const rateKeys = keys.filter(isRateKey);
            const runner = attached();

            if (slotKeys.length) {
                await unblockKeys(slotKeys);
            }

            if (rateKeys.length && runner?.isBusy()) {
                // Its timer: the unblock now, then the next ones while blocked jobs are left
                for (const key of rateKeys) {
                    runner.armRateWake(key, 0);
                }
            } else if (rateKeys.length) {
                // No runner that runs here: one unblock; the jobs left wait for the sweep of a runner
                await store.unblockRates(rateKeys);
            }
        } catch (error) {
            reportError('resume', error);
        }
    }

    /**
     * After a resume: its blocked jobs, then this process and the others claim the lane.
     * @param {string} lane
     * @param {boolean} committed False: the caller's commit is to come, and the adapter cannot tell when.
     * @returns {Promise<void>} Never rejects.
     */
    async function afterResume(lane, committed) {
        await unblockLane(lane);

        if (committed) {
            attached()?.wake([lane]);
        } else {
            // As an enqueue in a transaction: re-probes until the lane shows, and the unblocks once more, after the
            // commit can have happened
            attached()?.onEnqueued([lane]);
            for (const delayMs of RESUME_RECHECKS_MS) {
                setTimeout(() => {
                    if (!isClosed()) {
                        void unblockLane(lane);
                    }
                }, delayMs).unref();
            }
        }

        // Unconditional: this process may start the lane, the others too
        hintChannel.publish(lane);
    }

    /**
     * Runs the work of a resume after the commit of the connection when the adapter knows it, else at once.
     * @param {unknown} connection
     * @param {string} lane
     * @returns {Promise<void>} When the work ends, if it runs during the call: a pool, committed already, or a commit
     *     that the adapter cannot tell. At once when it waits for the caller's commit.
     */
    async function resumeAfterCommit(connection, lane) {
        let hooked = false;
        /** @type {Promise<void> | null} */
        let running = null;
        let during = true;

        try {
            hooked = adapter.afterCommit?.(/** @type {any} */ (connection), () => {
                const work = afterResume(lane, true);

                if (during) {
                    running = work;
                }
            }) ?? false;
        } catch (error) {
            reportError('after_commit', error);
        }

        during = false;

        if (running) {
            await running;
        } else if (!hooked) {
            await afterResume(lane, false);
        }
    }

    return {
        lanes: {
            pauseGlobally: async (params, ...extra) => {
                const { name, connection } = laneParamsOf(params, extra.length, 'lanes.pauseGlobally()');

                await withSchemaError('lanes.pauseGlobally()', () => store.pauseLane(name, connection));
            },
            resumeGlobally: async (params, ...extra) => {
                const where = 'lanes.resumeGlobally()';
                const { name, connection } = laneParamsOf(params, extra.length, where);

                // Not paused: nothing to unblock nor to wake
                if (await withSchemaError(where, () => store.resumeLane(name, connection))) {
                    await resumeAfterCommit(connection, name);
                }
            },
            fairGroupStats: async (params, ...extra) => {
                const where = 'lanes.fairGroupStats()';

                // A lane passed bare, positional (lane, options), or not an object
                if (extra.length || !isPlainObject(params) || isLaneDefinition(params)) {
                    throw new InvalidParamsError(`${where}: takes one object: lanes.fairGroupStats({ lane, top, `
                        + 'orderBy })');
                }

                if ('limit' in params) {
                    throw new InvalidParamsError(`${where}: the count is "top": lanes.fairGroupStats({ lane, top })`);
                }

                const { lane, top = 100, orderBy = 'oldestDue' } = checkObject(params, ['lane', 'top', 'orderBy'],
                    'params', { where, ErrorClass: InvalidParamsError });
                const name = checkedLaneName(lane, where, '"lane"');

                if (!Number.isSafeInteger(top) || /** @type {number} */ (top) < 1
                    || /** @type {number} */ (top) > 1000) {
                    throw new InvalidParamsError(`${where}: "top" must be an integer from 1 to 1000, got ${shown(top)}`);
                }

                if (orderBy !== 'oldestDue' && orderBy !== 'pending') {
                    throw new InvalidParamsError(`${where}: "orderBy" must be 'oldestDue' or 'pending', got ${
                        shown(orderBy)}`);
                }

                try {
                    return await store.fairGroupStats({ lane: name, top: /** @type {number} */ (top), orderBy });
                } catch (error) {
                    // A missing column: the fair groups of 0011_fair_groups. Another missing object: the schema
                    throw isMissingColumnError(error)
                        ? new SchemaNotReadyError(`${where}: the fair groups need the migration 0011_fair_groups: run `
                            + 'schema.migrate()', { reason: 'missing_migrations', cause: error })
                        : schemaErrorOf(where, error);
                }
            },
            stats: (...extra) => withSchemaError('lanes.stats()', async () => {
                checkNoExtraArguments(extra.length, 'lanes.stats(): takes no argument', InvalidParamsError);

                const [stats, paused] = await Promise.all([store.getStats(), store.readPausedLanes()]);
                const pausedNames = new Set(paused);
                const listed = new Set(stats.map(row => row.lane));
                const withPause = stats.map(row => Object.assign(row, { pausedGlobally: pausedNames.has(row.lane) }));
                const withoutJobs = paused.filter(lane => !listed.has(lane)).map(lane => ({
                    lane,
                    pending: 0,
                    blocked: 0,
                    due: 0,
                    running: 0,
                    stuck: 0,
                    failed: 0,
                    completed: 0,
                    oldestDueAgeMs: null,
                    pausedGlobally: true,
                }));

                return { lanes: [...withPause, ...withoutJobs].toSorted((a, b) => (a.lane < b.lane ? -1 : 1)) };
            }),
        },
    };
}
