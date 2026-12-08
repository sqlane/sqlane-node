// The lane definitions, their limits and their code-defined schedules: imported by producers and workers. Pure: no
// handler code.
import { defineConcurrencyLimit, defineLane, defineRateLimit, defineSchedule } from '@sqlane/core';

export const reportFailed = defineLane({
    name: 'report_failed',
});

export const buildReport = defineLane({
    name: 'build_report',
    maxAttempts: 5,
    backoff: { type: 'exponential', delay: '5s', maxDelay: '1h', jitter: 0.2 },
    retention: { completed: '1h', failed: '30d' },
    failureLane: reportFailed,
    timeout: '5m',
});

/** One job of an order at a time, in the whole cluster: a key per order */
export const order = defineConcurrencyLimit({ name: 'order', max: 1 });

export const syncOrder = defineLane({
    name: 'sync_order',
    globalConcurrencyLimits: ({ payload }) => [order.key(payload.orderId)],
    timeout: '2m', // a job with global limits needs a timeout
});

/** At most 100 calls a second to the mail API, in the whole cluster: one every 10 ms, or 20 at once after a pause */
export const mailApi = defineRateLimit({ name: 'mail_api', max: 100, per: '1s', burst: 20 });

export const sendEmail = defineLane({
    name: 'send_email',
    maxAttempts: 10,
    backoff: { type: 'fixed', delay: '30s' },
    globalRateLimits: () => [mailApi], // no timeout needed: a rate limit holds nothing while the job runs
});

export const nightlyReport = defineLane({ name: 'nightly_report', timeout: '10m' });
export const syncTenant = defineLane({ name: 'sync_tenant', timeout: '1m' });
export const sendDigest = defineLane({ name: 'send_digest', timeout: '1m' });

// At 03:00 in Berlin, every day. A time missed while no runner ran is added once, late, within a day
// (catchUp: 'latest', the default).
export const nightly = defineSchedule({
    lane: nightlyReport,
    key: 'nightly',
    timing: { cron: '0 3 * * *', timeZone: 'Europe/Berlin' },
    payload: {},
});

// Every 15 minutes, per tenant: a key per schedule. A time is dropped while the previous job is not done, and the
// jobs of the tenants spread over 5 minutes.
export const tenantSyncs = [41, 42].map(tenantId => defineSchedule({
    lane: syncTenant,
    key: `tenant-${tenantId}`,
    timing: { every: '15m' },
    payload: { tenantId },
    labels: { tenant: String(tenantId) },
    overlap: 'prevent',
    jitter: '5m',
}));
