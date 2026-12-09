# Move a code-defined schedule to the database

A global hourly `sync_billing` becomes one schedule per tenant, each at the tenant's own minute. The move happens
during a rolling deploy, with no hour synced twice and none missed.

This guide assumes you know these sections:

- [Code-defined or database-defined](../learn/schedules.md#code-defined-or-database-defined), and
  [Code-defined and database-defined together](../learn/schedules.md#code-defined-and-database-defined-together)
- [Pause and resume](../learn/schedules.md#pause-and-resume)
- [Deploys](../learn/schedules.md#deploys)

The code uses Drizzle. Your app provides the modules of the first imports: a Drizzle instance `db`, its tables, and
your sqlane instance and runner.

**Conventions.** The examples use names that they do not define: `db` is your app's Drizzle database, `tx` a
transaction of it, `sqlane` your sqlane instance and `queuePool` its own pool.
[The examples' vocabulary](../check/global.d.ts) declares each of them.

## Release N: add the new lanes and a cutover job

Release N still mounts the code-defined schedule. It adds the handlers of the new lanes, and a cutover job that
switches from the old schedule to the new ones in one transaction:

```ts
import { defineHandler, defineLane, defineSchedule } from '@sqlane/core';
import { db } from './db.js';
import { runner, sqlane } from './queue.js';

// The lane of the global hourly sync and its handler, already in production
export const syncBilling = defineLane({ name: 'sync_billing' });
// Your code
export const syncBillingHandler = defineHandler({
    lane: syncBilling,
    handler: () => syncAllTenants(),
});
export const billingHourly = defineSchedule({
    lane: syncBilling,
    key: 'hourly',
    timing: { cron: '0 * * * *' },
    payload: {},
});

// The new lane: one job per tenant
export const syncTenantBilling = defineLane<{ tenantId: number }>({ name: 'sync_tenant_billing' });
export const syncTenantBillingHandler = defineHandler({
    lane: syncTenantBilling,
    handler: ({ payload }) => syncTenant(payload.tenantId), // your code
});

// The switch: pause the old schedule and resume the new ones, in one transaction
export const billingCutover = defineLane({ name: 'billing_cutover' });
export const billingCutoverHandler = defineHandler({
    lane: billingCutover,
    handler: () => db.transaction(async (tx) => {
        await sqlane.schedules.pause({
            connection: tx,
            schedule: billingHourly,
            reason: 'replaced',
        });
        await sqlane.schedules.resume({
            connection: tx,
            matching: { lane: syncTenantBilling },
            reason: 'cutover',
        });
    }),
});

runner.mount([syncBillingHandler, syncTenantBillingHandler, billingCutoverHandler, billingHourly]);
```

## During the rollout: create the tenants' schedules, paused

Create one schedule per tenant, 1000 per transaction. Each one starts paused, so the old hourly sync stays the only
one that runs:

```ts
import { tenants } from './schema.js';

// Items in arrays of at most `size`: the bulk calls take 1 to 1000
const chunks = <T>(items: T[], size: number) => Array.from(
    { length: Math.ceil(items.length / size) },
    (_, index) => items.slice(index * size, (index + 1) * size),
);

const allTenants = await db.select().from(tenants);
for (const chunk of chunks(allTenants, 1000)) {
    const schedules = chunk.map((tenant) => ({
        lane: syncTenantBilling,
        key: `tenant-${tenant.id}`,
        timing: { cron: `${tenant.billingMinute} * * * *` },
        payload: { tenantId: tenant.id },
        labels: { tenant: String(tenant.id) },
    }));
    await db.transaction(async (tx) => {
        await sqlane.schedules.createMany({ connection: tx, ifExists: 'keep', schedules });
        await sqlane.schedules.pause({
            connection: tx,
            schedules: schedules.map(({ lane, key }) => ({ lane, key })),
            reason: 'cutover',
        });
    });
}
```

`ifExists: 'keep'` makes the step safe to run again.

## After the rollout: switch at the end of an hour

Enqueue the cutover job for the last seconds of an hour, after the hour's global sync started:

```ts
await sqlane.enqueue({
    connection: db,
    lane: billingCutover,
    payload: {},
    runAt: new Date('2026-12-07T10:59:30Z'),
});
```

10:00 ran once, globally. 11:00 does not run globally. Each tenant's first job comes at its minute in 11:xx, because a
resume starts from the resume. Every runner, of the old release or the new, obeys the pause of the switch.

## After release N+1: remove the old schedule

Release N+1 no longer mounts `billingHourly`. Once it runs everywhere, remove the old schedule's row:

```ts
await sqlane.schedules.remove({ connection: db, schedule: billingHourly, allowCodeDefined: true });
```

## The complete code

<details>
<summary>billing.ts, release N</summary>

```ts
import { defineHandler, defineLane, defineSchedule } from '@sqlane/core';
import { db } from './db.js';
import { runner, sqlane } from './queue.js';
import { tenants } from './schema.js';

// The lane of the global hourly sync and its handler, already in production
export const syncBilling = defineLane({ name: 'sync_billing' });
// Your code
export const syncBillingHandler = defineHandler({
    lane: syncBilling,
    handler: () => syncAllTenants(),
});
export const billingHourly = defineSchedule({
    lane: syncBilling,
    key: 'hourly',
    timing: { cron: '0 * * * *' },
    payload: {},
});

// The new lane: one job per tenant
export const syncTenantBilling = defineLane<{ tenantId: number }>({ name: 'sync_tenant_billing' });
export const syncTenantBillingHandler = defineHandler({
    lane: syncTenantBilling,
    handler: ({ payload }) => syncTenant(payload.tenantId), // your code
});

// The switch: pause the old schedule and resume the new ones, in one transaction
export const billingCutover = defineLane({ name: 'billing_cutover' });
export const billingCutoverHandler = defineHandler({
    lane: billingCutover,
    handler: () => db.transaction(async (tx) => {
        await sqlane.schedules.pause({
            connection: tx,
            schedule: billingHourly,
            reason: 'replaced',
        });
        await sqlane.schedules.resume({
            connection: tx,
            matching: { lane: syncTenantBilling },
            reason: 'cutover',
        });
    }),
});

runner.mount([syncBillingHandler, syncTenantBillingHandler, billingCutoverHandler, billingHourly]);

// Items in arrays of at most `size`: the bulk calls take 1 to 1000
const chunks = <T>(items: T[], size: number) => Array.from(
    { length: Math.ceil(items.length / size) },
    (_, index) => items.slice(index * size, (index + 1) * size),
);

// During the rollout: the schedules of the tenants, created paused
export async function createTenantSchedules() {
    const allTenants = await db.select().from(tenants);
    for (const chunk of chunks(allTenants, 1000)) {
        const schedules = chunk.map((tenant) => ({
            lane: syncTenantBilling,
            key: `tenant-${tenant.id}`,
            timing: { cron: `${tenant.billingMinute} * * * *` },
            payload: { tenantId: tenant.id },
            labels: { tenant: String(tenant.id) },
        }));
        await db.transaction(async (tx) => {
            await sqlane.schedules.createMany({ connection: tx, ifExists: 'keep', schedules });
            await sqlane.schedules.pause({
                connection: tx,
                schedules: schedules.map(({ lane, key }) => ({ lane, key })),
                reason: 'cutover',
            });
        });
    }
}

// After the rollout: the switch, in the last seconds of an hour
export async function scheduleCutover(at: Date) {
    await sqlane.enqueue({ connection: db, lane: billingCutover, payload: {}, runAt: at });
}

// After release N+1, which no longer mounts billingHourly
export async function removeHourlySchedule() {
    await sqlane.schedules.remove({
        connection: db,
        schedule: billingHourly,
        allowCodeDefined: true,
    });
}
```

</details>
