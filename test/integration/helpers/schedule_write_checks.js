import { setTimeout as sleep } from 'node:timers/promises';
import { expect, vi } from 'vitest';
import { defineDatabaseScheduleFiring } from '../../../src/define_schedule_firing.js';
import { ScheduleAlreadyExistsError, ScheduleNotFoundError } from '../../../src/errors.js';
import { runnerOf, testLane } from '../../support/runners.js';

/**
 * @param {string} key
 * @param {Record<string, unknown>} [fields]
 * @returns {any} An item of the lane `schedule_check`.
 */
const item = (key, fields = {}) => ({ lane: testLane('schedule_check'), key, timing: { every: '1h' }, payload: { key },
    ...fields });

/**
 * The writes of sqlane.schedules through an adapter: on its pool (a transaction of sqlane's own), and in its
 * transaction, where a refused write (no savepoint on MySQL and MariaDB, one on PostgreSQL, which a driver may run
 * itself) writes nothing and leaves the transaction usable. A committed write fires; a rolled-back one does not.
 * @param {import('../../../src/types.js').Sqlane<any>} sqlane Migrated; its runner not started.
 * @param {unknown} pool A connection that the adapter takes as a pool: the app's instance.
 * @param {(func: (transaction: any) => Promise<void>) => Promise<void>} inTransaction Runs func in a transaction of
 *     the app's library, then commits it; rolls it back when func throws.
 * @returns {Promise<void>}
 */
export async function checkScheduleWrites(sqlane, pool, inTransaction) {
    const lane = testLane('schedule_check');
    const get = (/** @type {string} */ key) => sqlane.schedules.get({ schedule: { lane: 'schedule_check', key } });
    const keys = async () => (await sqlane.schedules.list({ filter: { lane } })).schedules.map(({ key }) => key);

    await expect(sqlane.schedules.create({ connection: pool, schedule: item('a', { labels: { team: 'x' } }) }))
        .resolves.toMatchObject({ outcome: 'created' });
    await inTransaction(async (transaction) => {
        await expect(sqlane.schedules.create({ connection: transaction, schedule: item('b') })).resolves
            .toMatchObject({ outcome: 'created' });
        // Refused: the new key c is not written, the transaction goes on
        await expect(sqlane.schedules.createMany({ connection: transaction, schedules: [item('c'), item('a')] }))
            .rejects.toThrow(ScheduleAlreadyExistsError);
        await expect(sqlane.schedules.updateMany({ connection: transaction,
            schedules: [{ lane, key: 'a', payload: 'x' }, { lane, key: 'z' }] })).rejects.toThrow(ScheduleNotFoundError);
        await expect(sqlane.schedules.upsert({ connection: transaction, schedule: item('a', { payload: 'y' }) }))
            .resolves.toMatchObject({ outcome: 'updated', changedFields: ['payload'] });
    });
    await expect(keys()).resolves.toStrictEqual(['a', 'b']);
    await expect(get('a')).resolves.toMatchObject({ payload: 'y', labels: { team: 'x' } });

    // pause, resume, remove, runNow, moveToLane: a refusal leaves the transaction usable, the rest commits with it
    const runNowJobs = async () => (await sqlane.jobs.list({ filter: { lane, scheduleKey: 'a' } })).jobs.length;
    const moved = testLane('schedule_moved');

    await inTransaction(async (transaction) => {
        await expect(sqlane.schedules.pause({ connection: transaction, reason: 'ops',
            schedules: [{ lane, key: 'a' }, { lane, key: 'z' }] })).rejects.toThrow(ScheduleNotFoundError);
        await expect(sqlane.schedules.runNow({ connection: transaction, schedule: { lane, key: 'z' } }))
            .rejects.toThrow(ScheduleNotFoundError);
        await expect(sqlane.schedules.pause({ connection: transaction, reason: 'ops',
            matching: { lane, labels: { team: 'x' } } })).resolves.toStrictEqual({ matchedCount: 1, affectedCount: 1,
            notFound: [] });
        await expect(sqlane.schedules.runNow({ connection: transaction, schedule: { lane, key: 'a' } })).resolves
            .toMatchObject({ id: expect.stringMatching(/^schedule_check:schedule:a:run_now:[0-9A-Z]{26}$/) });
        await expect(sqlane.schedules.remove({ connection: transaction, schedule: { lane, key: 'b' } })).resolves
            .toMatchObject({ matchedCount: 1, affectedCount: 1 });
    });
    await expect(get('a')).resolves.toMatchObject({ paused: true, pauses: [{ reason: 'ops' }] });
    await expect(get('b')).resolves.toBeNull();
    await expect(runNowJobs()).resolves.toBe(1);

    // Rolled back: nothing
    await expect(inTransaction(async (transaction) => {
        await sqlane.schedules.resume({ connection: transaction, schedule: { lane, key: 'a' }, reason: 'ops' });
        await sqlane.schedules.runNow({ connection: transaction, schedule: { lane, key: 'a' } });
        await expect(sqlane.schedules.moveToLane({ connection: transaction, from: lane, to: moved })).resolves
            .toMatchObject({ movedCount: 1 });
        throw new Error('rollback');
    })).rejects.toThrow('rollback');
    await expect(get('a')).resolves.toMatchObject({ paused: true });
    await expect(runNowJobs()).resolves.toBe(1);
    await expect(sqlane.schedules.list({ filter: { lane: moved } })).resolves.toMatchObject({ schedules: [] });

    // Fired once committed; a rolled-back write fires nothing
    const runner = runnerOf(sqlane);

    runner.mount([defineDatabaseScheduleFiring({ lane })]);
    await runner.start();
    await expect(inTransaction(async (transaction) => {
        await sqlane.schedules.create({ connection: transaction, schedule: item('gone', { timing: { every: '1s' } }) });
        throw new Error('rollback');
    })).rejects.toThrow('rollback');
    await inTransaction(async (transaction) => {
        await sqlane.schedules.create({ connection: transaction, schedule: item('tick', { timing: { every: '1s' } }) });
    });
    await vi.waitFor(async () => {
        expect((await sqlane.jobs.list({ filter: { lane, scheduleKey: 'tick' } })).jobs.length).toBeGreaterThan(0);
    }, { timeout: 6000, interval: 50 });
    await sleep(1200);
    await expect(get('gone')).resolves.toBeNull();
    await expect(sqlane.jobs.list({ filter: { lane, scheduleKey: 'gone' } })).resolves.toMatchObject({ jobs: [] });
}
