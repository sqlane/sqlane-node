// Your app's code that enqueues: it orders a report.
import { buildReport } from './jobs.js';
import { reports } from './schema.js';
import { db, sqlane } from './sqlane.js';

export async function orderReport(reportId: string) {
    await db.transaction(async (tx) => {
        await tx.insert(reports).values({ id: reportId, status: 'ordered' });
        await sqlane.enqueue({ connection: tx, lane: buildReport, payload: { reportId } });
    });
}
