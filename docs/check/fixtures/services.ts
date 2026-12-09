// Your app's own code, which the examples call: mail, reports, PDFs, an ERP. Declared, not written.
import type { EventEmitter } from 'node:events';

/** Your mail API client: it emits `healthy` when the provider is back */
export declare const mailer: EventEmitter & {
    send: (to: string, options?: { signal?: AbortSignal }) => Promise<void>;
};
export declare const mailApiUrl: string;

/** Your ERP client */
export declare const erp: {
    pushOrder: (orderId: number, options: { signal: AbortSignal }) => Promise<void>;
};
export declare const erpUrl: string;

export declare function sendReceiptEmail(orderId: number, signal?: AbortSignal): Promise<void>;
export declare function emailReceipt(orderId: number): Promise<void>;
export declare function sendDigestEmail(userId: number, scheduledAt?: Date, signal?: AbortSignal): Promise<void>;
export declare function renderReport(params: object, signal?: AbortSignal): Promise<void>;
export declare function renderPdf(
    invoiceId: string,
    options: { onProgress: (percent: number) => void },
): Promise<string>;
export declare function parse(fileUrl: string): Promise<string[]>;
export declare function attachInvoice(orderId: number, pdfUrl: string): Promise<void>;
export declare function markFailed(orderId: number, reason: string): Promise<void>;
export declare function showProgress(correlation: unknown, progress: unknown): void;
export declare function purgeExpiredSessions(): Promise<void>;
export declare function syncAllTenants(): Promise<void>;
export declare function syncTenant(tenantId: number): Promise<void>;
/** Pages the person on call */
export declare function alert(message: string, error: unknown): Promise<void>;
