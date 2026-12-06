// Declaration emit of exported definitions, as a service package exports them for its clients: compiled with
// `declaration` as an outside package by scripts/check_declaration_emit.js (pnpm typecheck), never run. Each inferred
// type must be nameable from '@sqlane/core'.
import mysql from 'mysql2/promise';
import {
    createRunner,
    createSqlane,
    defineConcurrencyLimit,
    defineHandler,
    defineLane,
    defineRateLimit,
    defineSchedule,
} from '@sqlane/core';
import type { ConcurrencyLimit, RateLimit, Runner, Sqlane } from '@sqlane/core';
import { mysql2Adapter } from '@sqlane/core/adapter-mysql2';
import type { Mysql2Connection } from '@sqlane/core/adapter-mysql2';

type Target = { url: string };

// Inferred: lanes, handlers and schedules, the definitions that clients import
export const renderInvoice = defineLane<{ invoiceId: string }, Target>({ name: 'render_invoice' });
export const plain = defineLane({ name: 'plain' });
export const renderInvoiceHandler = defineHandler(renderInvoice, async ({ payload }) => ({ url: payload.invoiceId }));
export const plainHandler = defineHandler(plain, async () => {}, { fairShareWeight: 2 });
export const schedule = defineSchedule(renderInvoice, {
    key: 'k',
    timing: { cron: '* * * * *' },
    payload: { invoiceId: 'k' },
});

// Annotated: an inferred limit, instance or runner still names types.d.ts or sqlane.d.ts (TS2883)
export const limit: ConcurrencyLimit = defineConcurrencyLimit({ name: 'limit', max: 1 });
export const rate: RateLimit = defineRateLimit({ name: 'rate', max: 1, per: '1s' });
export const sqlane: Sqlane<Mysql2Connection> = createSqlane({
    adapter: mysql2Adapter(mysql.createPool({}), { dialect: 'mysql' }),
});
export const runner: Runner = createRunner(sqlane);
