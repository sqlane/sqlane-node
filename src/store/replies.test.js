import { describe, expect, test } from 'vitest';
import { insertReplyJobs as insertMariadb } from './mariadb_replies.js';
import { insertReplyJobs as insertMysql } from './mysql_replies.js';
import { insertReplyJobs as insertPostgres } from './postgres_replies.js';

/** @typedef {import('../reply_payload.js').ReplyJob} ReplyJob */

/**
 * @param {string} jobId
 * @param {string} [payloadJson]
 * @returns {ReplyJob}
 */
function replyOf(jobId, payloadJson = '{}') {
    return {
        jobId,
        replyJobId: `r_${jobId}`,
        address: {
            jobId, found: true, replyLane: 'done', correlationJson: 'null', requestJobId: jobId, requestLane: 'a',
            replyCount: 0, maxAttempts: 3, maxStalls: 1, completedRetentionMs: 0, failedRetentionMs: 0,
        },
        payloadJson,
    };
}

/**
 * An executor that records its statements and throws at the ones that `failAt` names.
 * @param {(sql: string, index: number) => unknown} failAt The error of the statement; undefined: it runs.
 * @returns {{ executor: import('../types.js').Executor, sent: { sql: string, params: readonly unknown[] }[] }}
 */
function recordingExecutor(failAt) {
    /** @type {{ sql: string, params: readonly unknown[] }[]} */
    const sent = [];
    /**
     * @param {string} sql
     * @param {readonly unknown[]} params
     */
    const send = async (sql, params) => {
        sent.push({ sql, params });

        const error = failAt(sql, sent.length - 1);

        if (error !== undefined) {
            throw error;
        }
    };

    return {
        sent,
        executor: {
            query: async (sql, params) => {
                await send(sql, params);

                return [];
            },
            run: async (sql, params) => {
                await send(sql, params);

                return 0;
            },
        },
    };
}

const OPTIONS = { enqueueToken: 't', updateAddress: true };
const deadlock = () => Object.assign(new Error('deadlock'), { errno: 1213, code: 'ER_LOCK_DEADLOCK' });
const prismaConflict = () => Object.assign(new Error('write conflict'), { code: 'P2034' });
const refusal = () => Object.assign(new Error('too long'), { errno: 1406, code: 'ER_DATA_TOO_LONG' });

/**
 * @param {number} at
 * @param {unknown} error
 * @returns {(sql: string, index: number) => unknown} Fails the statement of that index.
 */
const failingAt = (at, error) => (_sql, index) => (index === at ? error : undefined);

/**
 * @param {RegExp} pattern
 * @param {unknown} error
 * @returns {(sql: string, index: number) => unknown} Fails the statements that match.
 */
const failingWhere = (pattern, error) => sql => (pattern.test(sql) ? error : undefined);

/**
 * @param {unknown} error
 * @returns {(sql: string, index: number) => unknown} The batch refused at its payloads (the 2nd statement); then the
 *     payloads of the first single reply fail with the error.
 */
const failingAfterRefusal = error => (sql, index) => {
    if (index === 1) {
        return refusal();
    }

    return index > 1 && /INSERT INTO q_payloads/.test(sql) ? error : undefined;
};

/**
 * @param {string} sql
 * @returns {string} Its verb and its table (`DELETE q_jobs`); the PostgreSQL insert as `insert`; else the statement.
 */
function summaryOfOne(sql) {
    if (/WITH input/.test(sql)) {
        return 'insert';
    }

    const table = /\bq_\w+/.exec(sql);

    return table ? `${sql.trim().split(/\s+/)[0]} ${table[0]}` : sql;
}

/**
 * @param {{ sql: string }[]} sent
 * @returns {string[]}
 */
const summaryOf = sent => sent.map(({ sql }) => summaryOfOne(sql));

describe.each([
    ['MySQL', insertMysql],
    ['MariaDB', insertMariadb],
])('%s: insertReplyJobs', (_, insertReplyJobs) => {
    test.each([
        ['a deadlock', deadlock],
        ['a Prisma conflict', prismaConflict],
    ])('%s in the batch: thrown, no clean-up, no retry', async (_name, transient) => {
        const error = transient();
        const { executor, sent } = recordingExecutor(failingAt(1, error));

        await expect(insertReplyJobs(executor, 'q_', [replyOf('a'), replyOf('b')], OPTIONS)).rejects.toBe(error);
        // The jobs INSERT, then the payloads INSERT that failed: nothing more
        expect(summaryOf(sent)).toStrictEqual([
            'INSERT q_jobs',
            'INSERT q_payloads',
        ]);
    });

    test('a deadlock in a single reply, after a refused batch: thrown, nothing more', async () => {
        const error = deadlock();
        const { executor, sent } = recordingExecutor(failingAfterRefusal(error));

        await expect(insertReplyJobs(executor, 'q_', [replyOf('a'), replyOf('b')], OPTIONS)).rejects.toBe(error);

        const last = sent.at(-1);

        expect(last?.sql).toMatch(/INSERT INTO q_payloads/);
        expect(last?.params).toStrictEqual(['r_a', '{}']);
        // The batch: its 2 inserts, the 2 deletes of its clean-up; reply a: its 2 inserts. No delete after the deadlock
        expect(summaryOf(sent)).toStrictEqual([
            'INSERT q_jobs', 'INSERT q_payloads', 'DELETE q_jobs', 'DELETE q_payloads', 'INSERT q_jobs',
            'INSERT q_payloads',
        ]);
    });

    test('a chunk holds at most 4 MiB of payloads: a larger reply goes alone', async () => {
        const big = `"${'x'.repeat(3 * 1024 * 1024)}"`;
        const { executor, sent } = recordingExecutor(() => undefined);
        const result = await insertReplyJobs(executor, 'q_', [
            replyOf('a', big), replyOf('b', big), replyOf('c'), replyOf('d', `"${'x'.repeat(5 * 1024 * 1024)}"`),
        ], OPTIONS);
        const payloadInserts = sent.filter(({ sql }) => /INSERT INTO q_payloads/.test(sql));

        expect(result.added.map(reply => reply.jobId)).toStrictEqual(['a', 'b', 'c', 'd']);
        // a; b with c; d alone
        expect(payloadInserts.map(({ params }) => params.filter((_param, index) => index % 2 === 0)))
            .toStrictEqual([['r_a'], ['r_b', 'r_c'], ['r_d']]);
    });
});

describe('PostgreSQL: insertReplyJobs', () => {
    test.each(/** @type {const} */ ([
        ['batch', ['SAVEPOINT sqlane_reply', 'insert']],
        ['each', ['SAVEPOINT sqlane_reply', 'insert']],
        ['none', ['insert']],
    ]))('a deadlock in mode %s: thrown, no rollback to the savepoint, no retry', async (savepoints, expected) => {
        const error = Object.assign(new Error('deadlock detected'), { code: '40P01' });
        const { executor, sent } = recordingExecutor(failingWhere(/WITH input/, error));

        await expect(insertPostgres(executor, 'q_', [replyOf('a'), replyOf('b')], { ...OPTIONS, savepoints }))
            .rejects.toBe(error);
        expect(summaryOf(sent)).toStrictEqual(expected);
    });
});
