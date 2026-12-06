// The jobs of schedules at chosen scheduled times, without waiting for them: through the store, as a runner adds
// them. For the tests of the reads, the overlap and the time zones.
import { scheduleEntryOf } from '../../../src/define_schedule.js';
import { createEnqueuer } from '../../../src/enqueue.js';
import { buildNewJob } from '../../../src/new_job.js';
import { DEFAULT_DECISION_LIMITS } from '../../../src/schedule_decision.js';
import { latestTime } from '../../../src/schedule_timing.js';
import { candidateOf } from '../../../src/scheduler.js';
import { internalsOf } from '../../../src/sqlane_internals.js';
import { insertUnfinished } from '../../../src/store/schedule_unfinished.js';

/**
 * Adds the job of a scheduled time as the fire would (its id, its payload, due now), without its row: no decision.
 * Its row of an unfinished job too.
 * @template C
 * @param {import('../../../src/types.js').Sqlane<C>} sqlane
 * @param {import('../../../src/types.js').ScheduleDefinition<any>} schedule
 * @param {{ at?: Date, connection?: C }} [options] `at`: default the latest scheduled time.
 * @returns {Promise<import('../../../src/types.js').EnqueueResult>}
 */
export async function addScheduledJob(sqlane, schedule, { at, connection } = {}) {
    const internals = internalsOf(sqlane, 'test');
    const entry = scheduleEntryOf(schedule);
    const enqueuer = createEnqueuer({
        adapter: internals.adapter,
        tablePrefix: internals.tablePrefix,
        defaults: internals.defaults,
        maxPayloadBytes: internals.maxPayloadBytes,
        notifyChannel: null,
    });
    const slotMs = at?.getTime() ?? /** @type {number} */ (latestTime(entry.timing, Date.now()));
    const newJob = buildNewJob({
        lane: entry.lane,
        definition: schedule.lane,
        defaults: internals.defaults,
        payload: entry.payload,
        options: undefined,
        maxPayloadBytes: internals.maxPayloadBytes,
        slot: { at: slotMs, key: entry.key },
    });
    const result = await enqueuer.insertOne(connection, newJob);
    const family = internals.adapter.dialect === 'postgres' ? 'postgres' : 'mysql';

    await insertUnfinished(internals.adapter.queue, family, internals.tablePrefix, [result.id]);

    return result;
}

/**
 * Fires scheduled times of a registered schedule as a runner would: one fire each, in the order given.
 * @param {import('../../../src/types.js').Sqlane<any>} sqlane
 * @param {import('../../../src/types.js').ScheduleDefinition<any>} schedule
 * @param {number[]} slots
 * @returns {Promise<import('../../../src/store/fire_slots.js').FireResult[]>}
 */
export async function fireTimes(sqlane, schedule, slots) {
    const { store, defaults, maxPayloadBytes } = internalsOf(sqlane, 'test');
    const entry = scheduleEntryOf(schedule);
    const results = [];

    for (const slot of slots) {
        // oxlint-disable-next-line no-await-in-loop -- one fire after the other
        results.push(await store.fireSlots({
            candidates: [candidateOf(entry, slot)],
            buildJob: (candidate, late) => buildNewJob({
                lane: entry.lane,
                definition: schedule.lane,
                defaults,
                payload: entry.payload,
                options: late ? {} : { runAt: new Date(candidate.due) },
                maxPayloadBytes,
                slot: { at: candidate.slot, key: entry.key },
            }),
            notifyChannel: null,
            now: Date.now,
            limits: DEFAULT_DECISION_LIMITS,
        }));
    }

    return results;
}

/**
 * Registers a schedule: its row (created now) and its coverage.
 * @param {import('../../../src/types.js').Sqlane<any>} sqlane
 * @param {import('../../../src/types.js').ScheduleDefinition<any>[]} schedules
 * @returns {Promise<import('../../../src/store/store.js').ScheduleRead>}
 */
export function registerSchedules(sqlane, schedules) {
    return internalsOf(sqlane, 'test').store.registerSchedules(schedules.map(scheduleEntryOf), Date.now);
}
