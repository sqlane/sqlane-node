import { afterAll, beforeAll, describe, expect, inject, test } from 'vitest';
import { createSqlane, defineLane } from '../../src/index.js';
import { buildReplyPayload } from '../../src/reply_payload.js';
import * as mariadbReplies from '../../src/store/mariadb_replies.js';
import * as mysqlReplies from '../../src/store/mysql_replies.js';
import * as postgresReplies from '../../src/store/postgres_replies.js';
import { createMonotonicUlid } from '../../src/ulid.js';
import { createTestAdapter } from './helpers/test_adapter.js';
import { connectTestDatabase } from '../support/test_database.js';

/** @typedef {import('../../src/reply_payload.js').JobAddress} JobAddress */
/** @typedef {Extract<JobAddress, { found: true }>} FoundAddress */
/** @typedef {import('../../src/reply_payload.js').ReplyJob} ReplyJob */

const convertDone = defineLane({ name: 'convert_done', maxAttempts: 7, maxStalls: 2, retention: { completed: '2m' } });
const convert = defineLane({ name: 'convert' });
const newId = createMonotonicUlid();
const isPostgres = inject('databaseDialect') === 'postgres';
/** An earlier created_at of an address row */
const EARLIER = isPostgres ? 'created_at - interval \'1 second\'' : 'created_at - INTERVAL 1 SECOND';

/** @type {import('../support/test_database.js').TestDatabaseConnection} */
let database;
/** @type {import('./helpers/test_adapter.js').TestAdapter} */
let testAdapter;
/** @type {import('../../src/types.js').Sqlane<any>} */
let sqlane;
/** @type {typeof postgresReplies | typeof mysqlReplies} */
let replies;
/** @type {string} */
let p;

beforeAll(async () => {
    database = await connectTestDatabase();
    testAdapter = createTestAdapter();
    p = database.tablePrefix;
    sqlane = createSqlane({
        adapter: testAdapter.adapter,
        tablePrefix: p,
        defaults: { retention: { failed: '3d' } },
    });
    await sqlane.schema.migrate();
    replies = { postgres: postgresReplies, mysql: mysqlReplies, mariadb: mariadbReplies }[database.dialect];
});

afterAll(async () => {
    await testAdapter?.close();
    await database?.close();
});

/**
 * @param {string} sql With `$1`, `$2` … placeholders.
 * @returns {string} In the placeholders of the database.
 */
function sqlOf(sql) {
    return database.family === 'postgres' ? sql : sql.replaceAll(/\$\d+/gu, '?');
}

/**
 * @template T
 * @param {(executor: import('../../src/types.js').Executor) => Promise<T>} func
 * @returns {Promise<T>} In a READ COMMITTED transaction of the queue's pool.
 */
function inQueue(func) {
    return testAdapter.adapter.queueTransaction(func);
}

/**
 * Enqueues a job with an address to convert_done, and claims it by SQL.
 * @param {{ correlation?: any, status?: string }} [options] status: default `running`.
 * @returns {Promise<{ id: string, lockToken: string }>}
 */
async function addressedJob({ correlation = { userId: 7 }, status = 'running' } = {}) {
    const { id } = await sqlane.enqueue({
        connection: testAdapter.pool,
        lane: convert,
        payload: { n: 1 },
        replyTo: { lane: convertDone, correlation },
    });
    const lockToken = newId();

    await database.query(sqlOf(`UPDATE ${p}jobs SET status = $1, lock_token = $2 WHERE id = $3`), [
        status,
        lockToken,
        id,
    ]);

    return { id, lockToken };
}

/**
 * @param {string} id
 * @returns {Promise<Record<string, unknown> | undefined>} The job, its payload as parsed JSON, its address's count.
 */
async function readJob(id) {
    const payload = database.family === 'postgres' ? 'pl.payload::text' : 'CAST(pl.payload AS CHAR)';
    const due = database.family === 'postgres' ? 'j.run_at <= clock_timestamp()' : 'j.run_at <= UTC_TIMESTAMP(3)';
    const [row] = await database.query(sqlOf(`
        SELECT j.lane, j.status, j.max_attempts, j.max_stalls, j.completed_retention_ms, j.failed_retention_ms,
               j.reply_lane, j.fair_group, j.limit_keys, j.rate_limits, j.attempts, j.enqueue_token,
               ${due} AS due, ${payload} AS payload
          FROM ${p}jobs j LEFT JOIN ${p}payloads pl ON pl.id = j.id
         WHERE j.id = $1
    `), [id]);

    return row && {
        ...row,
        max_attempts: Number(row.max_attempts),
        max_stalls: Number(row.max_stalls),
        completed_retention_ms: Number(row.completed_retention_ms),
        failed_retention_ms: Number(row.failed_retention_ms),
        attempts: Number(row.attempts),
        due: Boolean(Number(row.due)),
        payload: row.payload === null ? null : JSON.parse(String(row.payload)),
    };
}

/**
 * @param {string} id
 * @returns {Promise<{ replyCount: number, lastReplyJobId: unknown }>}
 */
async function readAddress(id) {
    const [row] = await database.query(
        sqlOf(`SELECT reply_count, last_reply_job_id FROM ${p}replies WHERE id = $1`),
        [id],
    );

    return { replyCount: Number(row.reply_count), lastReplyJobId: row.last_reply_job_id };
}

/**
 * @param {readonly string[]} ids
 * @returns {Promise<number>} The jobs and payloads rows of the ids.
 */
async function countRows(ids) {
    const list = ids.map((_, index) => `$${index + 1}`).join(', ');
    const [jobs] = await database.query(sqlOf(`SELECT count(*) AS n FROM ${p}jobs WHERE id IN (${list})`), [...ids]);
    const [payloads] = await database.query(
        sqlOf(`SELECT count(*) AS n FROM ${p}payloads WHERE id IN (${list})`),
        [...ids],
    );

    return Number(jobs.n) + Number(payloads.n);
}

/**
 * @param {JobAddress} address
 * @param {Partial<FoundAddress>} [change]
 * @returns {ReplyJob} A reply with a result.
 */
function replyOf(address, change = {}) {
    if (!address.found) {
        throw new Error('no address');
    }

    const found = { ...address, ...change };

    return {
        jobId: address.jobId,
        replyJobId: newId(),
        address: found,
        payloadJson: buildReplyPayload(found, found.replyCount + 1, { outcome: 'result', resultJson: '{"ok":true}' }),
    };
}

/**
 * @param {string} id
 * @returns {Promise<void>} Rejects: another transaction holds the job row.
 */
async function lockNowait(id) {
    const connection = await testAdapter.connect();

    try {
        await connection.begin();
        await connection.raw.query(
            sqlOf(`SELECT id FROM ${p}jobs WHERE id = $1 FOR UPDATE NOWAIT`),
            [id],
        );
        await connection.rollback();
    } finally {
        connection.release();
    }
}

/**
 * @param {readonly string[]} ids
 * @returns {Promise<JobAddress[]>} Locked and read in a transaction of its own.
 */
function lockAddresses(ids) {
    return inQueue(executor => replies.lockAddresses(executor, p, { ids }));
}

describe('lockAddresses', () => {
    test('reads the address of each job that holds one, in the order of the ids; a job without one is left out', async () => {
        const first = await addressedJob({ correlation: { userId: 7, tags: ['a'] } });
        const second = await addressedJob({ correlation: null });
        const { id: plain } = await sqlane.enqueue({ connection: testAdapter.pool, lane: convert, payload: { n: 2 } });

        const addresses = await lockAddresses([second.id, plain, first.id, 'missing']);

        expect(addresses.map(address => address.jobId)).toStrictEqual([first.id, second.id].toSorted());
        expect(addresses.find(address => address.jobId === first.id)).toStrictEqual({
            jobId: first.id,
            found: true,
            replyLane: 'convert_done',
            correlationJson: expect.any(String),
            requestJobId: first.id,
            requestLane: 'convert',
            replyCount: 0,
            maxAttempts: 7,
            maxStalls: 2,
            completedRetentionMs: 120_000,
            failedRetentionMs: 3 * 86_400_000,
        });

        const [firstAddress, secondAddress] = [first.id, second.id]
            .map(id => /** @type {FoundAddress} */ (addresses.find(address => address.jobId === id)));

        expect(JSON.parse(firstAddress.correlationJson)).toStrictEqual({ userId: 7, tags: ['a'] });
        expect(secondAddress.correlationJson).toBe('null');
    });

    test('no ids: no statement', async () => {
        await expect(replies.lockAddresses({
            query: () => Promise.reject(new Error('sent')),
            run: () => Promise.reject(new Error('sent')),
        }, p, { ids: [] })).resolves.toStrictEqual([]);
    });

    test('with lock tokens: a job with another token is left out', async () => {
        const owned = await addressedJob();
        const lost = await addressedJob();

        const addresses = await inQueue(executor => replies.lockAddresses(executor, p, {
            ids: [owned.id, lost.id],
            lockTokens: [owned.lockToken, newId()],
        }));

        expect(addresses.map(address => address.jobId)).toStrictEqual([owned.id]);
    });

    test('with statuses: a job in another status is left out', async () => {
        const pending = await addressedJob({ status: 'pending' });
        const blocked = await addressedJob({ status: 'blocked' });
        const completed = await addressedJob({ status: 'completed' });

        const addresses = await inQueue(executor => replies.lockAddresses(executor, p, {
            ids: [pending.id, blocked.id, completed.id],
            statuses: ['pending', 'blocked'],
        }));

        expect(addresses.map(address => address.jobId)).toStrictEqual([pending.id, blocked.id].toSorted());
    });

    test('with lock tokens and statuses', async () => {
        const running = await addressedJob();
        const other = await addressedJob({ status: 'pending' });

        const addresses = await inQueue(executor => replies.lockAddresses(executor, p, {
            ids: [running.id, other.id],
            lockTokens: [running.lockToken, other.lockToken],
            statuses: ['running'],
        }));

        expect(addresses.map(address => address.jobId)).toStrictEqual([running.id]);
    });

    test('a job whose address row was deleted: found false', async () => {
        const { id } = await addressedJob();

        await database.query(sqlOf(`DELETE FROM ${p}replies WHERE id = $1`), [id]);

        await expect(lockAddresses([id])).resolves.toStrictEqual([{ jobId: id, found: false }]);
    });

    test('the address row of an earlier job with the same id does not match', async () => {
        const { id } = await addressedJob();

        await database.query(sqlOf(`UPDATE ${p}replies SET created_at = ${EARLIER} WHERE id = $1`), [id]);

        await expect(lockAddresses([id])).resolves.toStrictEqual([{ jobId: id, found: false }]);
    });

    test('ids across chunks of 500', async () => {
        const items = Array.from({ length: 600 }, (_, n) => ({
            payload: { n },
            replyTo: { lane: convertDone, correlation: n },
        }));
        const results = await sqlane.enqueueMany({ connection: testAdapter.pool, lane: convert, jobs: items });
        const ids = results.map(result => result.id);

        const addresses = await lockAddresses(ids.toReversed());

        expect(addresses.map(address => address.jobId)).toStrictEqual(ids.toSorted());
        expect(addresses.every(address => address.found)).toBe(true);
    });

    test('the job rows stay locked until the transaction ends', async () => {
        const { id } = await addressedJob();

        await inQueue(async (executor) => {
            await replies.lockAddresses(executor, p, { ids: [id] });

            // The job row is held: another transaction cannot lock it
            await expect(lockNowait(id)).rejects.toThrow(/lock/iu);
        });
        await expect(lockNowait(id)).resolves.toBeUndefined();
    });

    test.runIf(!isPostgres)(
        'MySQL, MariaDB: the plan reads both tables by their primary key',
        async () => {
            const { id, lockToken } = await addressedJob();
            /** @type {{ sql: string, params: readonly unknown[] }[]} */
            const sent = [];

            await inQueue(executor => replies.lockAddresses({
                query: (sql, params) => {
                    sent.push({ sql, params });

                    return executor.query(sql, params);
                },
                run: executor.run,
            }, p, { ids: [id], lockTokens: [lockToken], statuses: ['running'] }));

            expect(sent).toHaveLength(1);

            const plan = await database.query(`EXPLAIN ${sent[0].sql}`, [...sent[0].params]);

            expect(plan.map(row => [row.table, row.key])).toStrictEqual([['j', 'PRIMARY'], ['r', 'PRIMARY']]);
        },
    );
});

describe('insertReplyJobs', () => {
    test('adds the reply jobs, due at once, with their payloads, and counts them on the addresses', async () => {
        const first = await addressedJob();
        const second = await addressedJob({ correlation: 'c' });
        const enqueueToken = newId();

        const result = await inQueue(async (executor) => {
            const addresses = await replies.lockAddresses(executor, p, { ids: [first.id, second.id] });
            const replyJobs = addresses.map(address => replyOf(address));

            return replies.insertReplyJobs(executor, p, replyJobs, { enqueueToken, updateAddress: true });
        });

        expect(result.notAdded).toStrictEqual([]);
        expect(result.added.map(reply => reply.jobId).toSorted()).toStrictEqual([first.id, second.id].toSorted());

        /** @type {Map<string, unknown>} */
        const correlations = new Map(/** @type {[string, unknown][]} */ ([[first.id, { userId: 7 }], [second.id, 'c']]));

        for (const reply of result.added) {
            // oxlint-disable-next-line no-await-in-loop -- reads in order
            await expect(readJob(reply.replyJobId)).resolves.toStrictEqual({
                lane: 'convert_done',
                status: 'pending',
                max_attempts: 7,
                max_stalls: 2,
                completed_retention_ms: 120_000,
                failed_retention_ms: 3 * 86_400_000,
                reply_lane: null,
                fair_group: null,
                limit_keys: null,
                rate_limits: null,
                attempts: 0,
                enqueue_token: enqueueToken,
                due: true,
                payload: {
                    requestJob: { id: reply.jobId, lane: 'convert' },
                    correlation: correlations.get(reply.jobId),
                    replyNumber: 1,
                    outcome: 'result',
                    result: { ok: true },
                },
            });
            // oxlint-disable-next-line no-await-in-loop -- reads in order
            await expect(readAddress(reply.jobId)).resolves
                .toStrictEqual({ replyCount: 1, lastReplyJobId: reply.replyJobId });
        }
    });

    test('a second reply of the same address: replyNumber 2', async () => {
        const { id } = await addressedJob();
        const write = () => inQueue(async (executor) => {
            const [address] = await replies.lockAddresses(executor, p, { ids: [id] });

            return replies.insertReplyJobs(executor, p, [replyOf(address)], {
                enqueueToken: newId(),
                updateAddress: true,
            });
        });

        await write();
        const { added: [second] } = await write();

        await expect(readJob(second.replyJobId)).resolves.toMatchObject({ payload: { replyNumber: 2 } });
        await expect(readAddress(id)).resolves.toStrictEqual({ replyCount: 2, lastReplyJobId: second.replyJobId });
    });

    test('updateAddress false: the address is not counted', async () => {
        const { id } = await addressedJob();

        const { added: [reply] } = await inQueue(async (executor) => {
            const [address] = await replies.lockAddresses(executor, p, { ids: [id] });

            return replies.insertReplyJobs(executor, p, [replyOf(address)], {
                enqueueToken: newId(),
                updateAddress: false,
            });
        });

        await expect(readJob(reply.replyJobId)).resolves.toMatchObject({ status: 'pending' });
        await expect(readAddress(id)).resolves.toStrictEqual({ replyCount: 0, lastReplyJobId: null });
    });

    test('40 replies of 1 MiB in one call: all added (MySQL, MariaDB: statements below max_allowed_packet)',
        async () => {
            /** @type {{ id: string, lockToken: string }[]} */
            const jobs = [];

            for (let count = 0; count < 40; count++) {
                // oxlint-disable-next-line no-await-in-loop -- one test connection
                jobs.push(await addressedJob());
            }

            const resultJson = JSON.stringify('x'.repeat(1024 * 1024));

            const result = await inQueue(async (executor) => {
                const addresses = await replies.lockAddresses(executor, p, { ids: jobs.map(job => job.id) });
                const replyJobs = addresses.map((address) => {
                    const reply = replyOf(address);

                    reply.payloadJson = buildReplyPayload(reply.address, 1, { outcome: 'result', resultJson });

                    return reply;
                });

                return replies.insertReplyJobs(executor, p, replyJobs, { enqueueToken: newId(), updateAddress: true });
            });

            expect(result.notAdded).toStrictEqual([]);
            expect(result.added).toHaveLength(40);
            await expect(countRows(result.added.map(reply => reply.replyJobId))).resolves.toBe(80);
        }, 60_000);

    test('no replies: no statement', async () => {
        await expect(replies.insertReplyJobs({
            query: () => Promise.reject(new Error('sent')),
            run: () => Promise.reject(new Error('sent')),
        }, p, [], { enqueueToken: newId(), updateAddress: true })).resolves.toStrictEqual({ added: [], notAdded: [] });
    });

    test('600 replies across chunks of 500', async () => {
        const items = Array.from({ length: 600 }, (_, n) => ({
            payload: { n },
            replyTo: { lane: convertDone, correlation: n },
        }));
        const ids = (await sqlane.enqueueMany({ connection: testAdapter.pool, lane: convert, jobs: items }))
            .map(item => item.id);

        const result = await inQueue(async (executor) => {
            const addresses = await replies.lockAddresses(executor, p, { ids });

            return replies.insertReplyJobs(executor, p, addresses.map(address => replyOf(address)), {
                enqueueToken: newId(),
                updateAddress: true,
            });
        });

        expect(result.added).toHaveLength(600);
        await expect(countRows(result.added.map(reply => reply.replyJobId))).resolves.toBe(1200);

        const [row] = await database.query(sqlOf(`
            SELECT count(*) AS n FROM ${p}replies r JOIN ${p}jobs j ON j.id = r.last_reply_job_id
             WHERE r.reply_count = 1 AND j.lane = 'convert_done'
        `));

        expect(Number(row.n)).toBeGreaterThanOrEqual(600);
    });

    /** @type {[string, { address?: Partial<FoundAddress>, payloadJson?: string, postgresError: RegExp }][]} */
    const refusals = [
        // Refused by the INSERT of the jobs
        ['a reply lane over 128 characters', { address: { replyLane: 'x'.repeat(129) }, postgresError: /too long/u }],
        // Refused by the INSERT of the payloads: the job row of the reply is written first
        ['a payload that is not JSON', { payloadJson: '{not json', postgresError: /json/u }],
    ];

    describe.each(refusals)('a refused reply: %s', (_, refusal) => {
        /**
         * @param {JobAddress} address
         * @returns {ReplyJob} A reply that the database refuses.
         */
        function refusedReply(address) {
            const reply = replyOf(address, refusal.address ?? {});

            return refusal.payloadJson ? { ...reply, payloadJson: refusal.payloadJson } : reply;
        }

        /**
         * Two jobs with an address, one reply each: the second is refused.
         * @param {import('../../src/types.js').Executor} executor
         * @param {{ good: string, bad: string }} ids
         * @returns {Promise<ReplyJob[]>}
         */
        async function repliesOf(executor, { good, bad }) {
            const addresses = await replies.lockAddresses(executor, p, { ids: [good, bad] });
            /**
             * @param {string} id
             * @returns {JobAddress}
             */
            const addressOfJob = id => /** @type {JobAddress} */ (addresses.find(address => address.jobId === id));

            return [replyOf(addressOfJob(good)), refusedReply(addressOfJob(bad))];
        }

        test('nothing of it is written; the other reply is added; the transaction stays usable', async () => {
            const good = await addressedJob();
            const bad = await addressedJob();
            /** @type {ReplyJob[]} */
            let sent = [];

            const result = await inQueue(async (executor) => {
                sent = await repliesOf(executor, { good: good.id, bad: bad.id });

                const inserted = await replies.insertReplyJobs(executor, p, sent, {
                    enqueueToken: newId(),
                    updateAddress: true,
                });

                // Usable: a later statement of the same transaction runs and commits
                await executor.run(
                    sqlOf(`UPDATE ${p}jobs SET status = 'completed', lock_token = NULL WHERE id = $1`),
                    [good.id],
                );

                return inserted;
            });

            expect(result.added.map(reply => reply.jobId)).toStrictEqual([good.id]);
            expect(result.notAdded.map(({ reply }) => reply.jobId)).toStrictEqual([bad.id]);
            expect(result.notAdded[0].error).toBeInstanceOf(Error);
            await expect(countRows([sent[1].replyJobId])).resolves.toBe(0);
            await expect(readJob(sent[0].replyJobId)).resolves.toMatchObject({ status: 'pending' });
            await expect(readAddress(good.id)).resolves
                .toStrictEqual({ replyCount: 1, lastReplyJobId: sent[0].replyJobId });
            await expect(readAddress(bad.id)).resolves.toStrictEqual({ replyCount: 0, lastReplyJobId: null });
            await expect(readJob(good.id)).resolves.toMatchObject({ status: 'completed' });
        });

        test('alone: refused, nothing written', async () => {
            const bad = await addressedJob();
            /** @type {ReplyJob[]} */
            let sent = [];

            const result = await inQueue(async (executor) => {
                const [address] = await replies.lockAddresses(executor, p, { ids: [bad.id] });

                sent = [refusedReply(address)];

                return replies.insertReplyJobs(executor, p, sent, { enqueueToken: newId(), updateAddress: true });
            });

            expect(result.added).toStrictEqual([]);
            expect(result.notAdded).toHaveLength(1);
            await expect(countRows([sent[0].replyJobId])).resolves.toBe(0);
            await expect(readAddress(bad.id)).resolves.toStrictEqual({ replyCount: 0, lastReplyJobId: null });
        });

        test.runIf(isPostgres)('PostgreSQL, savepoints "each": the same result', async () => {
            const good = await addressedJob();
            const bad = await addressedJob();

            const result = await inQueue(async executor => postgresReplies.insertReplyJobs(
                executor,
                p,
                await repliesOf(executor, { good: good.id, bad: bad.id }),
                { enqueueToken: newId(), updateAddress: true, savepoints: 'each' },
            ));

            expect(result.added.map(reply => reply.jobId)).toStrictEqual([good.id]);
            expect(result.notAdded.map(({ reply }) => reply.jobId)).toStrictEqual([bad.id]);
        });

        test.runIf(isPostgres)('PostgreSQL, savepoints "none": the error is thrown, the transaction rolls back', async () => {
            const good = await addressedJob();
            const bad = await addressedJob();
            /** @type {ReplyJob[]} */
            let sent = [];

            await expect(inQueue(async (executor) => {
                sent = await repliesOf(executor, { good: good.id, bad: bad.id });

                return postgresReplies.insertReplyJobs(executor, p, sent, {
                    enqueueToken: newId(),
                    updateAddress: true,
                    savepoints: 'none',
                });
            })).rejects.toThrow(refusal.postgresError);
            await expect(countRows(sent.map(reply => reply.replyJobId))).resolves.toBe(0);
            await expect(readAddress(good.id)).resolves.toStrictEqual({ replyCount: 0, lastReplyJobId: null });
        });
    });
});
