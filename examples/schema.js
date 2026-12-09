// The app's tables, as Drizzle declares them.
import { integer, pgTable, serial, text } from 'drizzle-orm/pg-core';

export const reports = pgTable('reports', {
    id: text('id').primaryKey(),
    status: text('status').notNull(),
});

export const orders = pgTable('orders', {
    id: serial('id').primaryKey(),
    total: integer('total').notNull(),
});
