// Scenarios: cron and repeatable jobs, in code and in the database. The code-defined schedules are defined next to
// their lane (jobs.js), and the runner of a process fires those that it mounts (worker.js). The database-defined
// ones, a digest per user, are written by the app in its own transactions; the runners that mount the handler of
// their lane fire them. Their handlers, and the admin side here.
import { defineHandler } from '@sqlane/core';
import { nightlyReport, sendDigest, syncTenant } from './jobs.js';
import { db, sqlane } from './sqlane.js';

export const scheduleHandlers = [
    defineHandler({
        lane: nightlyReport,
        handler: async ({ job, signal }) => {
            // The scheduled time, also when the job runs late: the day of the report. A job added by hand has none
            const day = job.schedule?.scheduledAt ?? new Date();

            await fetch(`https://reports.example.com/nightly?day=${day.toISOString()}`, { method: 'POST', signal });
        },
    }),
    defineHandler({
        lane: syncTenant,
        handler: async ({ payload, signal }) => {
            await fetch(`https://erp.example.com/tenants/${payload.tenantId}/sync`, { method: 'POST', signal });
        },
    }),
    defineHandler({
        lane: sendDigest,
        handler: async ({ payload, signal }) => {
            await fetch(`https://mail.example.com/digests/${payload.userId}`, { method: 'POST', signal });
        },
    }),
];

/**
 * A user picks the hour of the daily digest: the schedule commits with the setting, or not at all. A second call
 * changes the stored schedule; the same values change nothing.
 * @param {{ userId: number, tenantId: number, hour: number, timeZone: string }} setting
 * @returns {Promise<Date | null>} The next scheduled time, to show to the user.
 */
export function saveDigestSetting({ userId, tenantId, hour, timeZone }) {
    return db.transaction(async (tx) => {
        // … write the setting to the app's own table with tx …
        const { nextScheduledAt } = await sqlane.schedules.upsert({
            connection: tx,
            schedule: {
                lane: sendDigest,
                key: `user-${userId}`,
                timing: { cron: `0 ${hour} * * *`, timeZone },
                payload: { userId },
                labels: { tenant: String(tenantId) },
                jitter: '5m', // the digests of one hour spread over 5 minutes
            },
        });

        return nextScheduledAt;
    });
}

/**
 * A tenant's payment fails: every schedule of the tenant, in code or in the database, of any lane, stops; a pause
 * for another reason, such as a user's holiday, stays after the resume.
 * @param {number} tenantId
 * @param {boolean} paused
 * @returns {Promise<number>} How many schedules changed.
 */
export async function setTenantPastDue(tenantId, paused) {
    const params = { connection: db, matching: { labels: { tenant: String(tenantId) } }, reason: 'past_due' };
    const { affectedCount } = paused ? await sqlane.schedules.pause(params) : await sqlane.schedules.resume(params);

    return affectedCount;
}

/**
 * A user deletes the account: the digest goes, with its waiting job.
 * @param {number} userId
 * @returns {Promise<void>}
 */
export async function removeDigest(userId) {
    await sqlane.schedules.remove({
        connection: db,
        schedule: { lane: sendDigest, key: `user-${userId}` },
        ifNotFound: 'report',
        cancelWaitingJobs: true,
    });
}

/**
 * The schedules in the database, of both kinds: their next scheduled time, their last job and why they do not fire,
 * for every process, page by page.
 * @returns {Promise<void>}
 */
export async function printSchedules() {
    let cursor = null;

    do {
        /** @type {import('@sqlane/core').SchedulePage} */
        // oxlint-disable-next-line no-await-in-loop -- one page after the other
        const page = await sqlane.schedules.list({ pageSize: 100, cursor });

        for (const schedule of page.schedules) {
            console.log(schedule.definedIn, schedule.lane, schedule.key, schedule.nextScheduledAt?.toISOString(),
                schedule.lastJob?.status, schedule.failedJobsInARow, schedule.firingProblem?.reason);
        }

        cursor = page.nextCursor;
    } while (cursor !== null);
}
