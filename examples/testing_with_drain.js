// Scenario: test the app with drain(), without start(); the job of a schedule's lane, added by hand.
import { expect, test } from 'vitest';
import { orderReport } from './enqueue_in_transaction.js';
import { nightlyReport } from './jobs.js';
import { scheduleHandlers } from './schedules.js';
import { db, sqlane } from './sqlane.js';
import { runner, workerParts } from './worker.js';

test('an ordered report is built', async () => {
    runner.mount(workerParts);
    await orderReport('report-1');

    const { completed, failed } = await runner.drain({ timeout: '10s', includeDelayed: true });

    expect({ completed, failed }).toStrictEqual({ completed: 1, failed: 0 });
});

test('the nightly report runs', async () => {
    runner.mount(scheduleHandlers);
    await sqlane.enqueue({ connection: db, lane: nightlyReport, payload: {} });

    await expect(runner.drain()).resolves.toMatchObject({ completed: 1, failed: 0 });
});
