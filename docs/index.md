---
layout: home
title: sqlane

hero:
  text: Background jobs that commit with your data
  tagline: A job queue for Node.js in your PostgreSQL, MySQL or MariaDB database. Enqueue in the transaction you already have. No Redis.
  actions:
    - theme: brand
      text: Quick start
      link: /quick-start
    - theme: alt
      text: API reference
      link: /api
    - theme: alt
      text: GitHub
      link: https://github.com/sqlane/sqlane-node

features:
  - title: Atomic enqueue
    details: A rollback removes the job with your data; a commit hands it to a worker. Workers never see a job before its data.
    link: /api#sqlaneenqueue
    linkText: The enqueue reference
  - title: Your driver or ORM
    details: mysql2, pg, postgres.js, Knex, Kysely, Drizzle, Prisma, Sequelize, TypeORM and MikroORM.
    link: /adapters
    linkText: The adapters
  - title: Schedules in code or in your database
    details: Cron in a time zone, or an interval. One job per scheduled time across the cluster, with catch-up and jitter.
    link: /learn/schedules
    linkText: How schedules work
  - title: Concurrency and rate limits
    details: Per key, across the cluster or per process. Several limits on one job; a flood on one key never blocks the others.
    link: /learn/limits-and-fair-share
    linkText: How limits work
  - title: Fair share
    details: A backlog of one lane or one tenant never starves the others; weights tune the shares.
    link: /learn/limits-and-fair-share#fair-groups
    linkText: How fair groups work
  - title: Cheap when idle
    details: One query per poll covers all lanes, and NOTIFY or any pub/sub wakes workers within milliseconds.
    link: /performance-vs-other-libs
    linkText: The measurements
---

<!-- The tour of the home page: one feature per section, its code beside a few lines of text (theme/custom.css,
.sqlane-feature). Each code block type-checks (scripts/check_doc_blocks.js) and is at most 78 columns: it fits the
code column at 1200 px. -->

<section class="sqlane-feature">
<div class="sqlane-feature-text">

## Several limits on one job, across the cluster

A job can wait on a concurrency limit per customer, a cap for the whole lane and a rate limit per API token, all at
once. sqlane counts them in your database, so they hold across every worker process.

- **Keys from the payload:** `perCustomer.key(id)` gives each customer its own count.
- **Global or local:** global limits count in the database, local ones in one process.
- **Rate limited upstream?** Throw `RateLimitedError`: that key pauses, and no attempt is used.

Of [eight Node.js queues](features_vs_other_libs.md#capabilities), only sqlane puts several limit keys on one job.

[How limits work →](learn/limits_and_fair_share.md)

</div>
<div class="sqlane-feature-code">

```ts
const perCustomer = defineConcurrencyLimit({ name: 'per_customer', max: 2 });
const allSyncs = defineConcurrencyLimit({ name: 'all_syncs', max: 50 });
const storeApi = defineRateLimit({ name: 'store_api', max: 40, per: '1s' });

export const syncStore = defineLane<{ customerId: number, store: string }>({
    name: 'sync_store',
    timeout: '5m',
    // Counted in the database, across every worker process
    globalConcurrencyLimits: ({ payload }) => [
        perCustomer.key(payload.customerId), // 2 at once per customer
        allSyncs, // 50 at once in all
    ],
    globalRateLimits: ({ payload }) => [
        storeApi.key(payload.store), // 40 calls a second per store
    ],
});

// Counted in this process only: 4 parsers per worker
const parsers = defineConcurrencyLimit({ name: 'parsers', max: 4 });

export const syncStoreHandler = defineHandler({
    lane: syncStore,
    localConcurrencyLimits: [parsers],
    handler: async ({ payload, signal }) => {
        const url = `https://${payload.store}.example.com/orders`;
        const response = await fetch(url, { signal });
        if (response.status === 429) {
            // Pauses this store's key for 30 s; the attempt is not used
            throw new RateLimitedError({
                retryAfter: '30s',
                limit: storeApi.key(payload.store),
            });
        }
    },
});
```

</div>
</section>

<section class="sqlane-feature">
<div class="sqlane-feature-text">

## Fair share between tenants

One tenant enqueues 100,000 emails, another enqueues 2. With a fair group, the second tenant's emails go out next,
not after the backlog.

- **One line:** `fairGroup` names the group of each job.
- **Between lanes too:** each lane gets a share of a runner's capacity, set by `fairShareWeight`.

[How fair groups work →](learn/limits_and_fair_share.md#fair-groups)

</div>
<div class="sqlane-feature-code">

```ts
export const sendNewsletter = defineLane<{ tenantId: string, to: string }>({
    name: 'send_newsletter',
    // Due jobs take turns between tenants
    fairGroup: ({ payload }) => payload.tenantId,
});

const runner = createRunner({ sqlane, localMaxConcurrency: 20 });

runner.mount([
    defineHandler({
        lane: sendNewsletter,
        handler: ({ payload, signal }) => mailer.send(payload.to, { signal }),
    }),
    defineHandler({
        lane: buildReport,
        // Reports get 3 of the runner's slots for each newsletter slot
        fairShareWeight: 3,
        handler: ({ payload, signal }) => renderReport(payload, signal),
    }),
]);

await runner.start();
```

</div>
</section>

<section class="sqlane-feature">
<div class="sqlane-feature-text">

## Each outcome of a job is a line of code

A handler returns to complete the job, or throws to say what comes next: retry after the backoff, retry after a wait
it chooses, or stop. A job that fails for good becomes a job of its failure lane, in the same transaction.

- **Backoff:** exponential, fixed, a list of waits, or a function of the error.
- **Timeout:** aborts `signal`, which `fetch` and most drivers take.

[How a handler ends →](api.md#how-a-handler-ends)

</div>
<div class="sqlane-feature-code">

```ts
export const chargeFailed = defineLane<FailedJobPayload>({
    name: 'charge_failed',
});

export const charge = defineLane<{ orderId: number }>({
    name: 'charge',
    maxAttempts: 8,
    timeout: '30s', // aborts the handler's signal
    backoff: { type: 'exponential', delay: '10s', maxDelay: '1h' },
    failureLane: chargeFailed, // gets the job once it fails for good
});

export const handlers = [
    defineHandler({
        lane: charge,
        handler: async ({ payload, signal }) => {
            const response = await fetch(`${erpUrl}/charges`, {
                method: 'POST',
                body: JSON.stringify(payload),
                signal,
            });
            // Stop now: a retry cannot help
            if (response.status === 402) {
                throw new FatalJobError('Card declined');
            }
            // Retry after a wait of your choice
            if (response.status === 503) {
                throw new RetryJobError('Down', { delay: '2m' });
            }
            // Retry after the backoff
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
        },
    }),
    defineHandler({
        lane: chargeFailed,
        handler: ({ payload }) =>
            alert(`Job ${payload.job.id} failed`, payload.error),
    }),
];
```

</div>
</section>

<section class="sqlane-feature">
<div class="sqlane-feature-text">

## Typed replies between services

A service declares what its handler returns. A client that enqueues a job gets the result as a job of its own lane,
typed, with retries, and never lost.

- **Progress:** `setProgress` shows how far a running job is, through `jobs.get`.
- **Pipelines:** `forwardReply` hands the reply to the next step.

[How replies work →](learn/replies_and_progress.md)

</div>
<div class="sqlane-feature-code">

```ts
// Billing service: the lane declares the handler's result
export const renderPdfInvoice = defineLane<
    { invoiceId: string },
    { pdfUrl: string }
>({ name: 'billing.render_pdf_invoice' });

defineHandler({
    lane: renderPdfInvoice,
    handler: async ({ payload, setProgress }) => {
        const pdfUrl = await renderPdf(payload.invoiceId, {
            onProgress: percent => setProgress({ percent }),
        });
        return { pdfUrl };
    },
});

// Shop service: a lane for the replies, and its own data in them
const pdfRendered = defineLane<
    ReplyPayload<{ pdfUrl: string }, { orderId: number }>
>({ name: 'shop.pdf_rendered' });

await services.enqueue({
    connection: servicesPool,
    lane: renderPdfInvoice,
    payload: { invoiceId },
    replyTo: { lane: pdfRendered, correlation: { orderId } },
});

defineHandler({
    lane: pdfRendered,
    handler: async ({ payload }) => {
        const { orderId } = payload.correlation;
        if (payload.outcome === 'result') {
            await attachInvoice(orderId, payload.result.pdfUrl);
        } else {
            await markFailed(orderId, payload.error.message);
        }
    },
});
```

</div>
</section>

<section class="sqlane-feature">
<div class="sqlane-feature-text">

## Schedules in code, or one per user in your database

A schedule in code ships with your app. A schedule in the database is one that your app writes at run time, such as
the digest time a user picks. It commits with the user's settings, or not at all.

- **One job per scheduled time** across the cluster, however many runners fire it.
- **The same object** in both: move a schedule by copy and paste.

[How schedules work →](learn/schedules.md)

</div>
<div class="sqlane-feature-code">

```ts
// In code: deployed with the app
export const nightlyExport = defineSchedule({
    lane: buildExport,
    key: 'nightly',
    timing: { cron: '0 3 * * *', timeZone: 'Europe/Berlin' },
    payload: { reportId: 'nightly' },
    // No new job while last night's still runs
    overlap: 'prevent',
});

// In the database: the user's choice, with their settings
await db.transaction(async (tx) => {
    await tx.insert(digestSettings).values({ userId, hour: 8 });
    await sqlane.schedules.create({
        connection: tx,
        schedule: {
            lane: sendDigest,
            key: `user:${userId}`,
            timing: { cron: '0 8 * * *', timeZone: user.timeZone },
            payload: { userId },
        },
    });
});
```

</div>
</section>

<section class="sqlane-feature">
<div class="sqlane-feature-text">

## Run it from your code

Every question an on-call engineer asks has a method: which keys hold jobs back, what failed, how far a job is. A
pause stops a lane in every process and holds across deploys.

- **Admin pages and alerts** call the same API, with no dashboard to run.
- **In your transaction:** bulk changes take a `connection`, like `enqueue`.

[Monitor queues and alert →](guides/monitor_queues_and_alert_on_stuck_jobs.md)

</div>
<div class="sqlane-feature-code">

```ts
// Which customers wait on their limit, worst first
const { keys } = await sqlane.jobs.keyStats({ limit: perCustomer });
for (const entry of keys) {
    if (entry.type === 'concurrency' && entry.blocked > 100) {
        await alert(`Customer ${entry.key} has a backlog`, entry);
    }
}

// The ERP is down: no process starts its jobs, across deploys
await sqlane.lanes.pauseGlobally({ connection: queuePool, lane: syncOrder });

// It is back: resume, and run again what failed meanwhile
await sqlane.lanes.resumeGlobally({ connection: queuePool, lane: syncOrder });
await sqlane.jobs.retry({
    connection: queuePool,
    matching: { lane: syncOrder },
});

// The failed jobs, for an admin page
const { jobs, nextCursor } = await sqlane.jobs.list({
    filter: { lane: syncOrder, status: 'failed' },
    pageSize: 50,
});
```

</div>
</section>
