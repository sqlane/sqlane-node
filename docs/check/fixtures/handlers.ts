// The handlers of a worker process, and its runner.
import { defineHandler, type Handler } from '@sqlane/core';
import { buildReport, chargeCard, nightlyReport, sendEmail } from './jobs.js';
import { mailer, renderReport } from './services.js';

export { runner } from './worker.js';

export const sendEmailHandler = defineHandler({
    lane: sendEmail,
    handler: ({ payload, signal }) => mailer.send(payload.to, { signal }),
});

/** The handler function of build_report */
export declare const buildReportHandler: Handler<{ reportId: string }>;

/** The handler function of charge_card */
export declare const chargeCardHandler: Handler<{ orderId: number }>;

export const handlers = [
    sendEmailHandler,
    defineHandler({ lane: buildReport, handler: buildReportHandler }),
    defineHandler({ lane: chargeCard, handler: chargeCardHandler }),
    defineHandler({ lane: nightlyReport, handler: () => renderReport({ reportId: 'nightly' }) }),
];
