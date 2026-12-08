// Scenarios: enqueue in the business transaction; dedupe by dedupeKey; enqueueMany.
import { buildReport, sendEmail } from './jobs.js';
import { reports } from './schema.js';
import { db, sqlane } from './sqlane.js';

/**
 * Orders a report: the report row and its job commit together, or neither does.
 * @param {string} reportId
 * @returns {Promise<boolean>} False: the report was ordered before.
 */
export async function orderReport(reportId) {
    return db.transaction(async (tx) => {
        await tx.insert(reports).values({ id: reportId, status: 'ordered' }).onConflictDoNothing();

        const { created } = await sqlane.enqueue({
            connection: tx,
            lane: buildReport,
            payload: { reportId },
            dedupeKey: reportId, // one job per report while its row exists
            delay: '10s',
        });

        return created;
    });
}

/**
 * Sends a newsletter: one job per recipient, in one INSERT, outside any transaction (the database itself).
 * @param {string[]} emails
 * @returns {Promise<number>} The jobs added.
 */
export async function sendNewsletter(emails) {
    const results = await sqlane.enqueueMany({
        connection: db,
        lane: sendEmail,
        jobs: emails.map(email => ({
            payload: { to: email, template: 'newsletter' },
            dedupeKey: `newsletter-2026-11:${email}`,
        })),
    });

    return results.filter(result => result.created).length;
}
