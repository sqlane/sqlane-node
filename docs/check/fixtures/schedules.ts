// The schedule items of a user's settings, as docs/guides/let_users_schedule_their_own_jobs.md builds them.
import { defineLane, type ScheduleOptions } from '@sqlane/core';
import { sendDigest } from './jobs.js';
import type { notificationSettings, reportConfigs } from './schema.js';

/** The reports that users configure: a lane apart from build_report, whose payload names one report */
export const buildConfiguredReport = defineLane<{
    reportConfigId: number;
    format: 'pdf' | 'csv';
    recipients: string[];
}>({ name: 'build_configured_report' });

/** The digest schedule of a row of notification settings */
export declare const toDigest: (
    row: typeof notificationSettings.$inferSelect,
) => ScheduleOptions<typeof sendDigest> & { lane: typeof sendDigest; key: string };

/** The schedule of a report config */
export declare const toReport: (
    config: typeof reportConfigs.$inferSelect,
) => ScheduleOptions<typeof buildConfiguredReport> & { lane: typeof buildConfiguredReport; key: string };
