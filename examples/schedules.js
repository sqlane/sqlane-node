// Scenarios: cron and repeatable jobs. The schedules are defined next to their lane (jobs.js); the runner of a
// process fires those that it mounts (worker.js). Their handlers, and the admin side here.
import { defineHandler } from '@sqlane/core';
import { nightlyReport, syncTenant } from './jobs.js';
import { sqlane } from './sqlane.js';

export const scheduleHandlers = [
    defineHandler(nightlyReport, async ({ job, signal }) => {
        // The scheduled time, also when the job runs late: the day of the report. A job added by hand has none
        const day = job.schedule?.scheduledAt ?? new Date();

        await fetch(`https://reports.example.com/nightly?day=${day.toISOString()}`, { method: 'POST', signal });
    }),
    defineHandler(syncTenant, async ({ payload, signal }) => {
        await fetch(`https://erp.example.com/tenants/${payload.tenantId}/sync`, { method: 'POST', signal });
    }),
];

/**
 * The schedules in the database: their next scheduled time and their last job, for every process, page by page.
 * @returns {Promise<void>}
 */
export async function printSchedules() {
    let cursor = null;

    do {
        // oxlint-disable-next-line no-await-in-loop -- one page after the other
        const page = await sqlane.schedules.list({ limit: 100, cursor });

        for (const schedule of page.schedules) {
            console.log(schedule.lane, schedule.key, schedule.nextScheduledAt?.toISOString(), schedule.lastJob?.status);
        }

        cursor = page.nextCursor;
    } while (cursor !== null);
}
