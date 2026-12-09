// Your app's tables, as Drizzle declares them.
import { boolean, integer, pgTable, serial, smallint, text } from 'drizzle-orm/pg-core';

export const orders = pgTable('orders', {
    id: serial('id').primaryKey(),
    total: integer('total').notNull(),
});

export const reports = pgTable('reports', {
    id: text('id').primaryKey(),
    status: text('status'),
});

export const users = pgTable('users', {
    id: serial('id').primaryKey(),
    email: text('email').notNull(),
    timeZone: text('time_zone').notNull().default('UTC'),
});

export const tenants = pgTable('tenants', {
    id: serial('id').primaryKey(),
    billingMinute: smallint('billing_minute').notNull(),
});

export const subscriptions = pgTable('subscriptions', {
    tenantId: integer('tenant_id').primaryKey(),
    status: text('status', { enum: ['active', 'past_due'] }).notNull(),
});

export const digestSettings = pgTable('digest_settings', {
    userId: integer('user_id').primaryKey(),
    hour: smallint('hour').notNull(),
});

export const notificationSettings = pgTable('notification_settings', {
    userId: integer('user_id').primaryKey(),
    tenantId: integer('tenant_id').notNull(),
    enabled: boolean('enabled').notNull(),
    minute: smallint('minute').notNull(),
    hour: smallint('hour').notNull(),
    weekdayMask: smallint('weekday_mask').notNull(),
    timeZone: text('time_zone').notNull(),
});

export const reportConfigs = pgTable('report_configs', {
    id: serial('id').primaryKey(),
    tenantId: integer('tenant_id').notNull(),
    hour: smallint('hour').notNull(),
    weekday: smallint('weekday').notNull(),
    timeZone: text('time_zone').notNull(),
    format: text('format', { enum: ['pdf', 'csv'] }).notNull(),
    recipients: text('recipients').array().notNull(),
});
