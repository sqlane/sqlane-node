// The mounts of a runner: the handlers and the schedules that this process runs, added and removed at runtime. A
// mount is checked whole, then added whole; its unmount removes it whole. A claim or a fire in flight completes with
// the parts it began with, and the jobs that run keep their handler.
import { isLaneHandler } from './define_handler.js';
import { isScheduleDefinition, scheduleEntryOf } from './define_schedule.js';
import { isDatabaseScheduleFiring } from './define_schedule_firing.js';
import { ConfigError } from './errors.js';

/** @typedef {import('./types.js').LaneDefinition} LaneDefinition */
/** @typedef {import('./registry.js').HandlerEntry} HandlerEntry */
/** @typedef {import('./schedule.js').ScheduleEntry} ScheduleEntry */
/**
 * The runner of the mounts: told of the lanes that it handles from now on, and of those that it no longer handles.
 * @typedef {{ added: (entries: readonly HandlerEntry[]) => void, removed: (entries: readonly HandlerEntry[]) => void }}
 *     MountTarget
 */

/**
 * @typedef {object} MountHandle
 * @property {() => void} unmount Sync, idempotent.
 * @property {readonly HandlerEntry[]} entries Its handlers.
 * @property {readonly ScheduleEntry[]} schedules Its schedules.
 */

/**
 * @typedef {object} Mounts
 * @property {(parts: unknown, where?: string) => MountHandle} mount
 */

/**
 * @param {object} params
 * @param {import('./registry.js').Registry} params.registry
 * @param {import('./scheduler.js').Scheduler} params.scheduler
 * @param {MountTarget} params.runner
 * @param {Pick<import('./schedule_firing.js').DatabaseFirings, 'add' | 'remove'>} params.firing The fire of the
 *     database-defined schedules: of the lanes of the handlers and of the firing parts.
 * @returns {Mounts}
 */
export function createMounts({ registry, scheduler, runner, firing }) {
    /** @type {Map<string, { definition: LaneDefinition, count: number }>} The definitions of the mounts, by name */
    const definitions = new Map();

    /**
     * @param {string} name
     * @returns {LaneDefinition | null} The definition that this process knows by the name.
     */
    function knownDefinition(name) {
        return definitions.get(name)?.definition ?? null;
    }

    /**
     * Throws a ConfigError when a definition has the name of another one that this process knows.
     * @param {readonly LaneDefinition[]} given
     * @param {string} where
     */
    function checkDefinitions(given, where) {
        /** @type {Map<string, LaneDefinition>} */
        const seen = new Map();

        for (const definition of given) {
            const other = seen.get(definition.name) ?? knownDefinition(definition.name);

            if (other && other !== definition) {
                throw new ConfigError(`${where}: two different definitions of the lane "${definition.name}"`);
            }

            seen.set(definition.name, definition);
        }
    }

    /**
     * @param {readonly LaneDefinition[]} given
     * @param {1 | -1} step
     */
    function count(given, step) {
        for (const definition of given) {
            const held = definitions.get(definition.name) ?? { definition, count: 0 };

            held.count += step;

            if (held.count > 0) {
                definitions.set(definition.name, held);
            } else {
                definitions.delete(definition.name);
            }
        }
    }

    /** @type {Mounts['mount']} */
    function mount(parts, where = 'mount()') {
        if (!Array.isArray(parts)) {
            throw new ConfigError(`${where}: the parts must be an array of handlers, schedules and schedule firings`);
        }

        /** @type {import('./types.js').LaneHandler[]} */
        const handlers = [];
        /** @type {import('./types.js').ScheduleDefinition[]} */
        const schedules = [];
        /** @type {import('./types.js').DatabaseScheduleFiring[]} */
        const firings = [];

        for (const part of parts) {
            if (isLaneHandler(part)) {
                handlers.push(part);
            } else if (isScheduleDefinition(part)) {
                schedules.push(part);
            } else if (isDatabaseScheduleFiring(part)) {
                firings.push(part);
            } else {
                throw new ConfigError(`${where}: a part must be a handler from defineHandler(), a schedule from `
                    + 'defineSchedule() or a firing from defineDatabaseScheduleFiring()');
            }
        }

        /** @type {Set<string>} */
        const ids = new Set();

        for (const { lane, key } of schedules) {
            const id = `${lane.name}:${key}`;

            if (scheduler.has(id) || ids.has(id)) {
                throw new ConfigError(`${where}: the schedule "${key}" of lane "${lane.name}" is mounted here already`);
            }

            ids.add(id);
        }

        /** @type {LaneDefinition[]} */
        const used = [];

        for (const { lane } of [...handlers, ...schedules, ...firings]) {
            used.push(lane);

            // defineLane() refuses a failure lane with a failure lane of its own
            if (lane.failureLane) {
                used.push(lane.failureLane);
            }
        }

        checkDefinitions(used, where);

        /** @type {import('./registry.js').EntrySpec[]} */
        const specs = handlers.map(({ lane, handler, ...settings }) => ({
            name: lane.name,
            definition: lane,
            handler,
            settings,
            where: `${where}: the handler of "${lane.name}"`,
        }));

        registry.check(specs);

        const scheduleEntries = schedules.map((schedule) => {
            const entry = scheduleEntryOf(schedule);

            scheduler.check(entry, `${where}: the schedule "${entry.key}" of lane "${entry.lane}"`);

            return entry;
        });

        // Checked: added whole
        count(used, 1);

        const entries = registry.addEntries(specs);

        runner.added(entries);

        for (const entry of scheduleEntries) {
            scheduler.add(entry);
        }

        // A handler of a lane fires its database-defined schedules too
        const fired = [...handlers, ...firings].map(({ lane }) => lane);

        for (const lane of fired) {
            firing.add(lane);
        }

        let mounted = true;

        return {
            entries,
            schedules: scheduleEntries,
            unmount: () => {
                if (!mounted) {
                    return;
                }

                mounted = false;
                registry.remove(entries);
                runner.removed(entries);

                for (const entry of scheduleEntries) {
                    scheduler.remove(entry);
                }

                for (const lane of fired) {
                    firing.remove(lane);
                }

                count(used, -1);
            },
        };
    }

    return { mount };
}
