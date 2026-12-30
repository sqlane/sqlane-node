// Scenarios: a producer-only process (a script, another service): no runner, so it runs no job and fires no
// schedule.
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { createSqlane } from '@sqlane/core';
import { drizzleAdapter } from '@sqlane/core/adapter-drizzle';
import { sendEmail } from './jobs.js';

const pool = new Pool({ connectionString: 'postgres://app@localhost/app', max: 2 });

// Without a listener, pg ends the process when a connection is lost
pool.on('error', console.error);
pool.on('connect', client => client.on('error', console.error));

const db = drizzle({ client: pool });

// No runner: this process only adds jobs. notify wakes the workers of the other processes.
const sqlane = createSqlane({ adapter: drizzleAdapter(db, { dialect: 'postgres', notify: true }) });

/**
 * Re-sends the emails of the given users. The definition of the lane, imported from the module of the lanes, gives
 * the options of the jobs; the options of an item override them.
 * @param {string[]} userIds
 * @returns {Promise<void>}
 */
export async function resendWelcomeEmails(userIds) {
    await sqlane.enqueueMany({
        connection: db,
        lane: sendEmail,
        jobs: userIds.map(userId => ({
            payload: { to: userId, template: 'welcome' },
            maxAttempts: 3,
        })),
    });
}
