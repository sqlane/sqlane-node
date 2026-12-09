// The names that the code examples of the docs use without defining them: the vocabulary of the examples. The check
// of the code blocks (scripts/check_doc_blocks.js) type-checks each block with these names in scope, as the examples
// mean them; each has a real type, never `any`. It also puts in scope every export of `@sqlane/core` and of its
// adapters (`defineLane`, `pgAdapter`, `JobStatus`…). The modules that the examples import (`./db.js`,
// `./schema.js`, `./jobs.js`…) are in fixtures/. The examples use Drizzle on PostgreSQL; the names of the other
// libraries, which a block takes with `<!-- check: prelude=<library> -->`, are in preludes/.
import type { Adapter, LaneHandler, Mount, Runner } from '@sqlane/core';
import type { Pool as MysqlPool } from 'mysql2/promise';
import type { Pool, PoolClient } from 'pg';
import type { Logger } from 'pino';
import type * as Db from './fixtures/db.js';
import type * as Handlers from './fixtures/handlers.js';
import type * as Http from './fixtures/http.js';
import type * as Jobs from './fixtures/jobs.js';
import type * as Orders from './fixtures/orders.js';
import type * as Schedules from './fixtures/schedules.js';
import type * as Schema from './fixtures/schema.js';
import type * as Services from './fixtures/services.js';
import type * as Queue from './fixtures/sqlane.js';

declare global {
    // Your app's database: Drizzle over a pg pool, on PostgreSQL (fixtures/db.ts, fixtures/schema.ts)
    const db: typeof Db.db;
    /** A transaction of `db.transaction(async (tx) => …)` */
    const tx: Db.Transaction;
    const pool: Pool;
    const appPool: Pool;
    /** A client of your app's pool, after BEGIN */
    const client: PoolClient;
    const orders: typeof Schema.orders;
    const reports: typeof Schema.reports;
    const users: typeof Schema.users;
    const tenants: typeof Schema.tenants;
    const subscriptions: typeof Schema.subscriptions;
    const digestSettings: typeof Schema.digestSettings;
    const notificationSettings: typeof Schema.notificationSettings;
    const reportConfigs: typeof Schema.reportConfigs;
    const eq: typeof import('drizzle-orm').eq;
    const gt: typeof import('drizzle-orm').gt;
    const asc: typeof import('drizzle-orm').asc;
    const inArray: typeof import('drizzle-orm').inArray;

    // Your sqlane instance, its adapter and its pool; a runner (fixtures/sqlane.ts, fixtures/worker.ts)
    const sqlane: typeof Queue.sqlane;
    const adapter: Adapter<Queue.AnyConnection>;
    const queuePool: Pool;
    const runner: Runner;
    /** The runner of a service that stays up, which fires the database-defined schedules */
    const schedulerRunner: Runner;
    /** The sqlane instance of other services, and their pool: a client enqueues to their lanes */
    const services: typeof Queue.sqlane;
    const servicesPool: Pool;

    /** The queue's own pool on MySQL; the other libraries' names are in preludes/ */
    const queueMysqlPool: MysqlPool;

    // The lanes, limits and schedules (fixtures/jobs.ts)
    const sendEmail: typeof Jobs.sendEmail;
    const sendWelcome: typeof Jobs.sendWelcome;
    const sendReceipt: typeof Jobs.sendReceipt;
    const sendDigest: typeof Jobs.sendDigest;
    const buildReport: typeof Jobs.buildReport;
    const buildExport: typeof Jobs.buildExport;
    const nightlyReport: typeof Jobs.nightlyReport;
    const nightlyCleanup: typeof Jobs.nightlyCleanup;
    const purgeSessions: typeof Jobs.purgeSessions;
    const syncUser: typeof Jobs.syncUser;
    const syncOrder: typeof Jobs.syncOrder;
    const syncTenantBilling: typeof Jobs.syncTenantBilling;
    const billingCutover: typeof Jobs.billingCutover;
    const chargeCard: typeof Jobs.chargeCard;
    const renderInvoice: typeof Jobs.renderInvoice;
    const renderOrder: typeof Jobs.renderOrder;
    const invoiceRendered: typeof Jobs.invoiceRendered;
    const orderLimit: typeof Jobs.orderLimit;
    const perCustomer: typeof Jobs.perCustomer;
    const githubApi: typeof Jobs.githubApi;
    const smtp: typeof Jobs.smtp;
    const nightly: typeof Jobs.nightly;
    const billingHourly: typeof Jobs.billingHourly;
    /** The schedule items of a user's settings (fixtures/schedules.ts) */
    const toDigest: typeof Schedules.toDigest;
    const toReport: typeof Schedules.toReport;

    // The handlers (fixtures/handlers.ts)
    const handlers: typeof Handlers.handlers;
    const buildReportHandler: typeof Handlers.buildReportHandler;
    const chargeCardHandler: typeof Handlers.chargeCardHandler;
    /** The settings of your mail handler */
    type EmailConfig = { from: string };
    /** The handler of send_email, built from its settings */
    function makeEmailHandler(config: EmailConfig): LaneHandler<{ to: string }>;
    const nextConfig: EmailConfig;
    let emailMount: Mount;

    // Your app's own code (fixtures/services.ts), its HTTP server (Express) and its logger (pino)
    const mailer: typeof Services.mailer;
    const mailApiUrl: string;
    const erp: typeof Services.erp;
    const erpUrl: string;
    const sendReceiptEmail: typeof Services.sendReceiptEmail;
    const emailReceipt: typeof Services.emailReceipt;
    const sendDigestEmail: typeof Services.sendDigestEmail;
    const renderReport: typeof Services.renderReport;
    const renderPdf: typeof Services.renderPdf;
    const parse: typeof Services.parse;
    const attachInvoice: typeof Services.attachInvoice;
    const markFailed: typeof Services.markFailed;
    const showProgress: typeof Services.showProgress;
    const purgeExpiredSessions: typeof Services.purgeExpiredSessions;
    const syncAllTenants: typeof Services.syncAllTenants;
    const syncTenant: typeof Services.syncTenant;
    const alert: typeof Services.alert;
    const orderReport: typeof Orders.orderReport;
    const app: typeof Http.app;
    const logger: Logger;

    // Values of the request at hand
    const user: typeof Schema.users.$inferSelect;
    /** Users just signed up */
    const newUsers: (typeof Schema.users.$inferSelect)[];
    const userId: number;
    const email: string;
    const orderId: number;
    const invoiceId: string;
    const jobId: string;
    const jobIds: string[];

    // Tests (Vitest)
    const beforeAll: typeof import('vitest').beforeAll;
    const afterAll: typeof import('vitest').afterAll;
    const test: typeof import('vitest').test;
    const expect: typeof import('vitest').expect;
}
