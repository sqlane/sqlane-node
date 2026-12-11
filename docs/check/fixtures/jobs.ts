// The lanes, limits and code-defined schedules of the examples. Producers and workers import them.
import type { ReplyPayload } from '@sqlane/core';
import {
    defineConcurrencyLimit,
    defineDatabaseScheduleFiring,
    defineLane,
    defineRateLimit,
    defineSchedule,
} from '@sqlane/core';

export const sendEmail = defineLane<{ to: string }>({ name: 'send_email', maxAttempts: 5, timeout: '1m' });
export const sendWelcome = defineLane<{ userId: number }>({ name: 'send_welcome' });
export const sendReceipt = defineLane<{ orderId: number }>({ name: 'send_receipt' });
export const sendDigest = defineLane<{ userId: number }>({ name: 'send_digest' });
export const buildReport = defineLane<{ reportId: string }>({ name: 'build_report', timeout: '5m' });
export const buildExport = defineLane<{ reportId: string }>({ name: 'build_export' });
export const nightlyReport = defineLane({ name: 'nightly_report', timeout: '10m' });
export const nightlyCleanup = defineLane({ name: 'nightly_cleanup' });
export const purgeSessions = defineLane({ name: 'purge_sessions' });
export const syncUser = defineLane<{ userId: number }>({ name: 'sync_user' });
export const syncTenantBilling = defineLane<{ tenantId: number }>({ name: 'sync_tenant_billing' });
export const billingCutover = defineLane({ name: 'billing_cutover' });
export const chargeCard = defineLane<{ orderId: number }>({ name: 'charge_card' });
export const renderInvoice = defineLane<{ invoiceId: string }, { pdfUrl: string }>({ name: 'billing.render_invoice' });
export const renderOrder = defineLane<{ invoiceId: string }, { pdfUrl: string }>({ name: 'shop.render_order' });
export const invoiceRendered = defineLane<ReplyPayload<{ pdfUrl: string }, { orderId: number }>>({
    name: 'shop.invoice_rendered',
});

/** One job of an order at a time, in the whole cluster: a key per order */
export const orderLimit = defineConcurrencyLimit({ name: 'order', max: 1 });
export const syncOrder = defineLane<{ orderId: number }>({
    name: 'sync_order',
    globalConcurrencyLimits: ({ payload }) => [orderLimit.key(payload.orderId)],
    timeout: '2m',
});
export const perCustomer = defineConcurrencyLimit({ name: 'sync_per_customer', max: 2 });
export const githubApi = defineRateLimit({ name: 'github_api', max: 5000, per: '1h', burst: 50 });
/** At most 4 SMTP connections in each process: a local limit */
export const smtp = defineConcurrencyLimit({ name: 'smtp', max: 4 });

export const nightly = defineSchedule({
    lane: buildReport,
    key: 'nightly',
    timing: { cron: '0 3 * * *', timeZone: 'Europe/Berlin' },
    payload: { reportId: 'nightly' },
});
export const billingHourly = defineSchedule({ lane: billingCutover, key: 'hourly', timing: { cron: '0 * * * *' }, payload: {} });
export const digests = defineDatabaseScheduleFiring({ lane: sendDigest });
