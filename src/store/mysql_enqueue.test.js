import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { insertJobsMariadb } from './mariadb_enqueue.js';
import { insertJobsMysql } from './mysql_enqueue.js';

/** @type {import('../new_job.js').NewJob} */
const JOB = {
    id: 'a', hasJobId: false, lane: 'a', payloadJson: '{}', limits: [], rateLimits: [], maxAttempts: 1, maxStalls: 0,
    completedRetentionMs: 0, failedRetentionMs: 0, delayMs: 0, runAt: null, fairGroup: null, reply: null,
};

/** @type {import('../new_job.js').ReplyAddress} */
const REPLY = {
    lane: 'a_done', correlationJson: '{"k":1}', requestJobId: 'a', requestLane: 'a', replyCount: 0, maxAttempts: 3,
    maxStalls: 2, completedRetentionMs: 10, failedRetentionMs: 20,
};

/**
 * @param {typeof insertJobsMysql} insertJobs
 * @param {import('../new_job.js').NewJob[]} jobs
 * @param {string[]} created The ids that the SELECT finds.
 * @returns {Promise<{ sql: string, params: readonly unknown[] }[]>} The statements that the insert sent.
 */
async function capture(insertJobs, jobs, created) {
    /** @type {{ sql: string, params: readonly unknown[] }[]} */
    const sent = [];

    await insertJobs({
        query: async (sql, params) => {
            sent.push({ sql, params });

            return /^\s*SELECT/.test(sql) ? created.map(id => ({ id, created_us: 1_700_000_000_123_000n })) : [];
        },
        run: async () => 0,
    }, 'sqlane_', jobs, 't');

    return sent;
}

describe.each([
    ['MySQL', insertJobsMysql, 'e4499029c7a35506b7c354175c46476ca7907c3354f92f10b683269746b5edc0'],
    ['MariaDB', insertJobsMariadb, '5c805ecbeea05cb2e100a24b3e8a1616893d95c65417273f7f042acbee61e298'],
])('%s', (_, insertJobs, hash) => {
    test('the statements without addresses are pinned: those of 10.x', async () => {
        const sent = await capture(insertJobs, [JOB, { ...JOB, id: 'b' }], ['a']);

        // Changed on purpose? Measure with `pnpm bench:regression`, then pin the new hash.
        expect(sent).toHaveLength(3);
        expect(createHash('sha256').update(sent.map(({ sql }) => sql).join('\n;\n')).digest('hex')).toBe(hash);
    });

    test('a job without the reply key (undefined): no address, the statements of 10.x', async () => {
        const { reply: _reply, ...withoutReply } = JOB;
        const noReplyKey = /** @type {import('../new_job.js').NewJob} */ (/** @type {unknown} */ (withoutReply));
        const sent = await capture(insertJobs, [noReplyKey, { ...JOB, id: 'b' }], ['a']);

        expect(sent).toHaveLength(3);
        expect(createHash('sha256').update(sent.map(({ sql }) => sql).join('\n;\n')).digest('hex')).toBe(hash);
    });

    test('with an address: the column of the jobs, their created_at, one more INSERT for the created ones', async () => {
        const sent = await capture(insertJobs, [{ ...JOB, reply: REPLY }, { ...JOB, id: 'b' }, { ...JOB, id: 'c',
            reply: { ...REPLY, requestJobId: 'c' } }], ['a', 'b']);

        expect(sent).toHaveLength(4);
        expect(sent[0].sql).toMatch(/updated_at, reply_lane\)/);
        expect(sent[0].params.filter((_param, index) => index % 12 === 11)).toStrictEqual(['a_done', null, 'a_done']);
        expect(sent[1].sql).toMatch(/SELECT id, TIMESTAMPDIFF\(MICROSECOND, '1970-01-01', created_at\) AS created_us/);
        expect(sent[3].sql).toMatch(/INSERT INTO sqlane_replies \(/);
        // c was not created (a duplicate): no address row
        expect(sent[3].params).toStrictEqual(['a', 'a_done', '{"k":1}', 'a', 'a', 0, 3, 2, 10, 20, '1700000000123000']);
    });
});
