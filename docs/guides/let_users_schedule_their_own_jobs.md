# Let users schedule their own jobs

Each user picks the time of a daily digest, and each tenant picks the day of a weekly report. Each choice is a row of
your app, with one schedule. The schedule commits with its row, pauses and goes with its owner, and a sync repairs
any drift.

This guide assumes you know these sections:

- [Code-defined or database-defined](../learn/schedules.md#code-defined-or-database-defined)
- [Who fires what](../learn/schedules.md#who-fires-what)
- [Time zone (timezone) and daylight saving time](../learn/schedules.md#time-zone-timezone-and-daylight-saving-time)
- [Labels](../learn/schedules.md#labels) and [Pause and resume](../learn/schedules.md#pause-and-resume)

The code uses Drizzle on PostgreSQL. Your app provides the modules of the first imports: a Drizzle instance `db`, its
tables, and your sqlane instance.

**Conventions.** The examples use names that they do not define: `db` is your app's Drizzle database, `tx` a
transaction of it, `sqlane` your sqlane instance and `queuePool` its own pool.
[The examples' vocabulary](../check/global.d.ts) declares each of them.

## Build a schedule from each row

Define the lanes, and one function per kind of schedule that turns a row into a schedule:

```ts
import { defineLane } from '@sqlane/core';
import { notificationSettings, reportConfigs } from './schema.js';

export const sendDigest = defineLane<{ userId: number }>({ name: 'send_digest' });
type ReportPayload = { reportConfigId: number; format: 'pdf' | 'csv'; recipients: string[] };
export const buildReport = defineLane<ReportPayload>({ name: 'build_report' });

// weekday_mask: bit 0 = Sunday … bit 6 = Saturday, to a cron day-of-week list such as '1,3,5'
const maskToCronDays = (mask: number) =>
    [0, 1, 2, 3, 4, 5, 6].filter((day) => mask & (1 << day)).join(',') || '*';

// Each write states every setting that the app owns: upsert keeps a setting that a write omits,
// so a sync never leaves an old value behind.
export const toDigest = (row: typeof notificationSettings.$inferSelect) => ({
    lane: sendDigest,
    key: `user-${row.userId}`,
    timing: {
        cron: `${row.minute} ${row.hour} * * ${maskToCronDays(row.weekdayMask)}`,
        timeZone: row.timeZone,
    },
    payload: { userId: row.userId },
    labels: { tenant: String(row.tenantId), kind: 'digest' },
    catchUp: 'latest',
    overlap: 'allow',
    jitter: null,
}) as const;
export const toReport = (config: typeof reportConfigs.$inferSelect) => ({
    lane: buildReport,
    key: `report-config-${config.id}`,
    timing: { cron: `0 ${config.hour} * * ${config.weekday}`, timeZone: config.timeZone },
    payload: { reportConfigId: config.id, format: config.format, recipients: config.recipients },
    labels: { tenant: String(config.tenantId) },
});
```

The key names the row, so the app finds the schedule of a row without storing its id. The `tenant` label selects
every schedule of a tenant, of any lane.

## Write the schedule with the row

Save the setting and its schedule in one transaction:

```ts
// A user saves the digest setting: the schedule commits with the row, or neither does
export async function saveDigestSetting(setting: typeof notificationSettings.$inferInsert) {
    await db.transaction(async (tx) => {
        const [row] = await tx.insert(notificationSettings).values(setting)
            .onConflictDoUpdate({ target: notificationSettings.userId, set: setting })
            .returning();
        if (row.enabled) {
            await sqlane.schedules.upsert({ connection: tx, schedule: toDigest(row) });
        } else {
            await sqlane.schedules.remove({
                connection: tx,
                schedule: { lane: sendDigest, key: `user-${row.userId}` },
                ifNotFound: 'report',
            });
        }
    });
}
```

`upsert` creates the schedule, or changes it to the new timing. The same values change nothing. A pause stays: see
[Change a schedule](../learn/schedules.md#change-a-schedule).

## Fire the schedules in your workers

A worker fires the database-defined schedules of each lane whose handler it mounts. Mount the handlers before
`runner.start()`:

```ts
import { defineHandler } from '@sqlane/core';
import { runner } from './queue.js';
import { buildReport, sendDigest } from './schedules.js';

runner.mount([
    defineHandler({
        lane: sendDigest,
        // The scheduled time, also when the job runs late
        handler: ({ payload, job, signal }) =>
            sendDigestEmail(payload.userId, job.schedule?.scheduledAt, signal),
    }),
    defineHandler({
        lane: buildReport,
        handler: ({ payload, signal }) => renderReport(payload, signal),
    }),
]);
```

`sendDigestEmail` and `renderReport` are your app's code.

## Delete or pause the schedules with their owner

Change the schedules in the transaction that changes their owner:

```ts
// A tenant closes its account: every schedule of the tenant, of any lane; their waiting jobs
// cancelled
await db.transaction(async (tx) => {
    await tx.delete(tenants).where(eq(tenants.id, 812));
    await sqlane.schedules.remove({
        connection: tx,
        matching: { labels: { tenant: '812' } },
        cancelWaitingJobs: true,
    });
});

// A user deletes a report config that may have no schedule
await db.transaction(async (tx) => {
    await tx.delete(reportConfigs).where(eq(reportConfigs.id, 17));
    await sqlane.schedules.remove({
        connection: tx,
        schedule: { lane: buildReport, key: 'report-config-17' },
        ifNotFound: 'report',
    });
});

// A payment fails: pause every schedule of the tenant with the change of the subscription; resume
// on payment
await db.transaction(async (tx) => {
    await tx.update(subscriptions).set({ status: 'past_due' })
        .where(eq(subscriptions.tenantId, 812));
    await sqlane.schedules.pause({
        connection: tx,
        matching: { labels: { tenant: '812' } },
        reason: 'past_due',
    });
});

// A schedule created while the tenant is past due: created and paused in one transaction
await db.transaction(async (tx) => {
    const [tenant] = await tx.select().from(subscriptions)
        .where(eq(subscriptions.tenantId, 812)).for('share');
    const [config] = await tx.insert(reportConfigs).values({
        tenantId: 812,
        hour: 7,
        weekday: 1,
        timeZone: 'America/Chicago',
        format: 'pdf',
        recipients: [],
    }).returning();
    const schedule = toReport(config);
    await sqlane.schedules.create({ connection: tx, schedule });
    if (tenant.status === 'past_due') {
        await sqlane.schedules.pause({
            connection: tx,
            schedule: { lane: schedule.lane, key: schedule.key },
            reason: 'past_due',
        });
    }
});
```

A pause with `matching` selects the schedules that exist when it runs: a schedule created later starts unpaused, as
in the last transaction above. To clear a pause, resume each of its reasons.

## Sync the schedules from the settings table

A sync makes each user's digest match `notification_settings`, and removes the digests whose row is gone or disabled.
Run it after a change that bypasses your app's code, such as a bulk import or a restore. Pauses and unchanged
schedules stay untouched, and memory stays at one page.

```ts
export async function syncDigests() {
    // 1. Upsert the enabled rows and remove the disabled ones: 1000 rows per transaction, the rows
    //    locked
    let afterUserId = 0;
    for (;;) {
        const rows = await db.transaction(async (tx) => {
            const page = await tx.select().from(notificationSettings)
                .where(gt(notificationSettings.userId, afterUserId))
                .orderBy(asc(notificationSettings.userId)).limit(1000).for('share');
            const enabled = page.filter((row) => row.enabled);
            const disabled = page.filter((row) => !row.enabled);
            if (enabled.length) {
                const schedules = enabled.map(toDigest);
                await sqlane.schedules.upsertMany({ connection: tx, schedules });
            }
            if (disabled.length) {
                await sqlane.schedules.remove({
                    connection: tx,
                    schedules: disabled.map((row) => ({
                        lane: sendDigest,
                        key: `user-${row.userId}`,
                    })),
                    ifNotFound: 'report',
                });
            }
            return page;
        });
        if (rows.length === 0) break;
        afterUserId = rows.at(-1)!.userId;
    }

    // 2. Orphans: digests whose row is gone. Page the lane's database-defined schedules, and remove
    //    those without a row, checked under a lock: a user who enables the digest at that moment
    //    keeps it.
    let params: ScheduleListParams<typeof sendDigest> = {
        filter: { lane: sendDigest, definedIn: 'database' },
        pageSize: 1000,
    };
    for (;;) {
        const page = await sqlane.schedules.list(params);
        // Only the keys that this sync writes: a schedule created by hand in this lane stays
        const digests = page.schedules.filter((schedule) => /^user-\d+$/.test(schedule.key));
        await db.transaction(async (tx) => {
            const userIds = digests.map((schedule) => Number(schedule.key.slice('user-'.length)));
            const rows = userIds.length === 0 ? [] : await tx
                .select({ userId: notificationSettings.userId })
                .from(notificationSettings)
                .where(inArray(notificationSettings.userId, userIds))
                .for('share');
            const alive = new Set(rows.map((row) => `user-${row.userId}`));
            const orphans = digests.filter((schedule) => !alive.has(schedule.key));
            if (orphans.length) {
                await sqlane.schedules.remove({
                    connection: tx,
                    schedules: orphans.map(({ lane, key }) => ({ lane, key })),
                    ifNotFound: 'report',
                });
            }
        });
        if (page.nextCursor === null) break;
        params = { ...params, cursor: page.nextCursor };
    }
}
```

- It touches only `send_digest`, and only database-defined schedules: reports and code-defined schedules are safe.
- A user's save locks the settings row and writes the schedule in the same transaction: the sync waits for it, then
  reads the new row. Two syncs at once write the same values.
- A remove while you page by `'laneAndKey'` never skips or repeats a schedule.
- On MariaDB 11.8, run the sync's transactions in READ COMMITTED, or run one sync at a time and run a transaction
  again when it fails with `ER_CHECKREAD`, as after a deadlock (see [Limits](../learn/schedules.md#limits)). In
  REPEATABLE READ, two syncs at once ran 884 of their 2000 transactions again at a million schedules
  ([Benchmarks](../contributing/benchmarks.md#scale)).
- [Benchmarks](../contributing/benchmarks.md#scale) has its cost at a million schedules.

## The complete code

<details>
<summary>schedules.ts</summary>

```ts [schedules.ts]
import { defineLane, type ScheduleListParams } from '@sqlane/core';
import { asc, eq, gt, inArray } from 'drizzle-orm';
import { db } from './db.js';
import { notificationSettings, reportConfigs, subscriptions, tenants } from './schema.js';
import { sqlane } from './queue.js';

export const sendDigest = defineLane<{ userId: number }>({ name: 'send_digest' });
type ReportPayload = { reportConfigId: number; format: 'pdf' | 'csv'; recipients: string[] };
export const buildReport = defineLane<ReportPayload>({ name: 'build_report' });

// weekday_mask: bit 0 = Sunday … bit 6 = Saturday, to a cron day-of-week list such as '1,3,5'
const maskToCronDays = (mask: number) =>
    [0, 1, 2, 3, 4, 5, 6].filter((day) => mask & (1 << day)).join(',') || '*';

// Each write states every setting that the app owns: upsert keeps a setting that a write omits,
// so a sync never leaves an old value behind.
export const toDigest = (row: typeof notificationSettings.$inferSelect) => ({
    lane: sendDigest,
    key: `user-${row.userId}`,
    timing: {
        cron: `${row.minute} ${row.hour} * * ${maskToCronDays(row.weekdayMask)}`,
        timeZone: row.timeZone,
    },
    payload: { userId: row.userId },
    labels: { tenant: String(row.tenantId), kind: 'digest' },
    catchUp: 'latest',
    overlap: 'allow',
    jitter: null,
}) as const;
export const toReport = (config: typeof reportConfigs.$inferSelect) => ({
    lane: buildReport,
    key: `report-config-${config.id}`,
    timing: { cron: `0 ${config.hour} * * ${config.weekday}`, timeZone: config.timeZone },
    payload: { reportConfigId: config.id, format: config.format, recipients: config.recipients },
    labels: { tenant: String(config.tenantId) },
});

// A user saves the digest setting: the schedule commits with the row, or neither does
export async function saveDigestSetting(setting: typeof notificationSettings.$inferInsert) {
    await db.transaction(async (tx) => {
        const [row] = await tx.insert(notificationSettings).values(setting)
            .onConflictDoUpdate({ target: notificationSettings.userId, set: setting })
            .returning();
        if (row.enabled) {
            await sqlane.schedules.upsert({ connection: tx, schedule: toDigest(row) });
        } else {
            await sqlane.schedules.remove({
                connection: tx,
                schedule: { lane: sendDigest, key: `user-${row.userId}` },
                ifNotFound: 'report',
            });
        }
    });
}

// A tenant closes its account: every schedule of the tenant, of any lane; their waiting jobs
// cancelled
export async function closeTenant(tenantId: number) {
    await db.transaction(async (tx) => {
        await tx.delete(tenants).where(eq(tenants.id, tenantId));
        await sqlane.schedules.remove({
            connection: tx,
            matching: { labels: { tenant: String(tenantId) } },
            cancelWaitingJobs: true,
        });
    });
}

// A user deletes a report config that may have no schedule
export async function deleteReportConfig(id: number) {
    await db.transaction(async (tx) => {
        await tx.delete(reportConfigs).where(eq(reportConfigs.id, id));
        await sqlane.schedules.remove({
            connection: tx,
            schedule: { lane: buildReport, key: `report-config-${id}` },
            ifNotFound: 'report',
        });
    });
}

// A payment fails: pause every schedule of the tenant with the change of the subscription. The
// payment resumes them
export async function setPastDue(tenantId: number, pastDue: boolean) {
    await db.transaction(async (tx) => {
        await tx.update(subscriptions).set({ status: pastDue ? 'past_due' : 'active' })
            .where(eq(subscriptions.tenantId, tenantId));
        const params = {
            connection: tx,
            matching: { labels: { tenant: String(tenantId) } },
            reason: 'past_due',
        };
        await (pastDue ? sqlane.schedules.pause(params) : sqlane.schedules.resume(params));
    });
}

// A schedule created while the tenant is past due: created and paused in one transaction
export async function createReportConfig(values: typeof reportConfigs.$inferInsert) {
    await db.transaction(async (tx) => {
        const [tenant] = await tx.select().from(subscriptions)
            .where(eq(subscriptions.tenantId, values.tenantId)).for('share');
        const [config] = await tx.insert(reportConfigs).values(values).returning();
        const schedule = toReport(config);
        await sqlane.schedules.create({ connection: tx, schedule });
        if (tenant.status === 'past_due') {
            await sqlane.schedules.pause({
                connection: tx,
                schedule: { lane: schedule.lane, key: schedule.key },
                reason: 'past_due',
            });
        }
    });
}

export async function syncDigests() {
    // 1. Upsert the enabled rows and remove the disabled ones: 1000 rows per transaction, the rows
    //    locked
    let afterUserId = 0;
    for (;;) {
        const rows = await db.transaction(async (tx) => {
            const page = await tx.select().from(notificationSettings)
                .where(gt(notificationSettings.userId, afterUserId))
                .orderBy(asc(notificationSettings.userId)).limit(1000).for('share');
            const enabled = page.filter((row) => row.enabled);
            const disabled = page.filter((row) => !row.enabled);
            if (enabled.length) {
                const schedules = enabled.map(toDigest);
                await sqlane.schedules.upsertMany({ connection: tx, schedules });
            }
            if (disabled.length) {
                await sqlane.schedules.remove({
                    connection: tx,
                    schedules: disabled.map((row) => ({
                        lane: sendDigest,
                        key: `user-${row.userId}`,
                    })),
                    ifNotFound: 'report',
                });
            }
            return page;
        });
        if (rows.length === 0) break;
        afterUserId = rows.at(-1)!.userId;
    }

    // 2. Orphans: digests whose row is gone. Page the lane's database-defined schedules, and remove
    //    those without a row, checked under a lock: a user who enables the digest at that moment
    //    keeps it.
    let params: ScheduleListParams<typeof sendDigest> = {
        filter: { lane: sendDigest, definedIn: 'database' },
        pageSize: 1000,
    };
    for (;;) {
        const page = await sqlane.schedules.list(params);
        // Only the keys that this sync writes: a schedule created by hand in this lane stays
        const digests = page.schedules.filter((schedule) => /^user-\d+$/.test(schedule.key));
        await db.transaction(async (tx) => {
            const userIds = digests.map((schedule) => Number(schedule.key.slice('user-'.length)));
            const rows = userIds.length === 0 ? [] : await tx
                .select({ userId: notificationSettings.userId })
                .from(notificationSettings)
                .where(inArray(notificationSettings.userId, userIds))
                .for('share');
            const alive = new Set(rows.map((row) => `user-${row.userId}`));
            const orphans = digests.filter((schedule) => !alive.has(schedule.key));
            if (orphans.length) {
                await sqlane.schedules.remove({
                    connection: tx,
                    schedules: orphans.map(({ lane, key }) => ({ lane, key })),
                    ifNotFound: 'report',
                });
            }
        });
        if (page.nextCursor === null) break;
        params = { ...params, cursor: page.nextCursor };
    }
}
```

</details>
