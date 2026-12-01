import { describe, expect, test } from 'vitest';
import { FatalJobError } from './errors.js';
import { toErrorJson } from './error_json.js';
import { addReplies, addressOf, buildReplyPayload, completeWithReplies, jobEndsOf } from './reply_payload.js';

/** @type {Extract<import('./reply_payload.js').JobAddress, { found: true }>} */
const ADDRESS = {
    jobId: 'job-1',
    found: true,
    replyLane: 'convert_done',
    correlationJson: '{"userId": 7}',
    requestJobId: 'convert:k',
    requestLane: 'convert',
    replyCount: 2,
    maxAttempts: 3,
    maxStalls: 1,
    completedRetentionMs: 1000,
    failedRetentionMs: 2000,
};

describe('addressOf', () => {
    const ROW = {
        id: 'job-1', replylane: 'convert_done', correlation: '{"userId": 7}', requestid: 'convert:k',
        requestlane: 'convert', replies: 2, attempts: 3, stalls: 1, keepcompleted: 1000, keepfailed: 2000,
    };

    test('maps the columns of a row', () => {
        expect(addressOf(ROW)).toStrictEqual(ADDRESS);
    });

    test('numbers as bigints (Prisma) or strings (MySQL) become numbers', () => {
        expect(addressOf({ ...ROW, replies: 2n, attempts: '3', stalls: 1n, keepcompleted: '1000', keepfailed: 2000n }))
            .toStrictEqual(ADDRESS);
    });

    test('the correlation stays text; a driver that parsed it gets its JSON back', () => {
        expect(addressOf({ ...ROW, correlation: 'null' })).toMatchObject({ correlationJson: 'null' });
        expect(addressOf({ ...ROW, correlation: '"text"' })).toMatchObject({ correlationJson: '"text"' });
        expect(addressOf({ ...ROW, correlation: { userId: 7 } })).toMatchObject({ correlationJson: '{"userId":7}' });
    });

    test('a job without its address row: found false', () => {
        const missing = Object.fromEntries(Object.keys(ROW).map(key => [key, null]));

        expect(addressOf({ ...missing, id: 'job-1' })).toStrictEqual({ jobId: 'job-1', found: false });
    });
});

describe('buildReplyPayload', () => {
    test('a result: the correlation and the result spliced as JSON text', () => {
        const json = buildReplyPayload(ADDRESS, 3, { outcome: 'result', resultJson: '{"url":"s3://x","size":1}' });

        expect(json).toBe('{"requestJob":{"id":"convert:k","lane":"convert"},"correlation":{"userId": 7},'
            + '"replyNumber":3,"outcome":"result","result":{"url":"s3://x","size":1}}');
        expect(JSON.parse(json)).toStrictEqual({
            requestJob: { id: 'convert:k', lane: 'convert' },
            correlation: { userId: 7 },
            replyNumber: 3,
            outcome: 'result',
            result: { url: 's3://x', size: 1 },
        });
    });

    test('a handler that returned undefined: result null', () => {
        expect(JSON.parse(buildReplyPayload(ADDRESS, 1, { outcome: 'result', resultJson: undefined })))
            .toMatchObject({ outcome: 'result', result: null });
    });

    test('a JSON null correlation, a scalar result', () => {
        expect(JSON.parse(buildReplyPayload(
            { ...ADDRESS, correlationJson: 'null' },
            1,
            { outcome: 'result', resultJson: '"done"' },
        ))).toMatchObject({ correlation: null, result: 'done' });
    });

    test('an error: name, message and code, never the stack', () => {
        const error = Object.assign(new Error('boom'), { code: 'E_BOOM' });
        const errorJson = toErrorJson(error);

        expect(errorJson.stack).toBeTypeOf('string');
        expect(JSON.parse(buildReplyPayload(ADDRESS, 1, { outcome: 'error', error: errorJson }))).toStrictEqual({
            requestJob: { id: 'convert:k', lane: 'convert' },
            correlation: { userId: 7 },
            replyNumber: 1,
            outcome: 'error',
            error: { name: 'Error', message: 'boom', code: 'E_BOOM' },
        });
    });

    test('the details of a FatalJobError are kept', () => {
        const error = new FatalJobError('bad input', { details: { field: 'invoiceId', reasons: ['empty'] } });
        const payload = JSON.parse(buildReplyPayload(ADDRESS, 1, { outcome: 'error', error: toErrorJson(error) }));

        expect(payload.error).toStrictEqual({
            name: 'FatalJobError',
            message: 'bad input',
            code: 'FATAL_JOB',
            details: { field: 'invoiceId', reasons: ['empty'] },
        });
    });

    test('an error without code or details has no such keys', () => {
        const payload = JSON.parse(buildReplyPayload(ADDRESS, 1, {
            outcome: 'error',
            error: { name: 'StalledError', message: 'stalled' },
        }));

        expect(payload.error).toStrictEqual({ name: 'StalledError', message: 'stalled' });
    });
});

describe('addReplies', () => {
    const error = { name: 'Error', message: 'broken' };
    /** @type {import('./reply_payload.js').ReplyOutcome} */
    const outcome = { outcome: 'error', error };

    test('one reply job per found address, numbered after its count; a missing address row is refused unwritten',
        async () => {
            const ids = ['R1', 'R2'];
            /** @type {import('./reply_payload.js').ReplyJob[][]} */
            const inserted = [];
            const results = await addReplies([
                { address: ADDRESS, heldLane: 'convert_done', outcome },
                { address: { jobId: 'job-2', found: false }, heldLane: 'other_done', outcome },
            ], async (replies) => {
                inserted.push(replies);

                return { added: replies, notAdded: [] };
            }, () => /** @type {string} */ (ids.shift()));

            expect(inserted).toStrictEqual([[{
                jobId: 'job-1',
                replyJobId: 'R1',
                address: ADDRESS,
                payloadJson: buildReplyPayload(ADDRESS, 3, outcome),
            }]]);
            expect(results.get('job-1')).toStrictEqual({ added: true, replyLane: 'convert_done', replyJobId: 'R1' });
            expect(results.get('job-2')).toStrictEqual({
                added: false,
                replyLane: 'other_done',
                error: new Error('sqlane: the reply address of job "job-2" is missing'),
            });
        });

    test('a reply that the database refused: not added, with its error', async () => {
        const refusal = new Error('refused');
        const results = await addReplies([{ address: ADDRESS, heldLane: 'convert_done', outcome }],
            async replies => ({ added: [], notAdded: replies.map(reply => ({ reply, error: refusal })) }),
            () => 'R1');

        expect(results.get('job-1')).toStrictEqual({ added: false, replyLane: 'convert_done', error: refusal });
    });
});

describe('jobEndsOf', () => {
    const error = { name: 'Error', message: 'broken' };

    test('a job that holds an address, with a reply: its address locked, an error outcome', async () => {
        /** @type {string[][]} */
        const locked = [];

        await expect(jobEndsOf({ id: 'job-1', reply_lane: 'convert_done' }, { error }, async (ids) => {
            locked.push(ids);

            return [ADDRESS];
        })).resolves.toStrictEqual([{ address: ADDRESS, heldLane: 'convert_done', outcome: { outcome: 'error', error } }]);
        expect(locked).toStrictEqual([['job-1']]);
    });

    test.each([
        ['no reply', { id: 'job-1', reply_lane: 'convert_done' }, null],
        ['no address held', { id: 'job-1', reply_lane: null }, { error }],
    ])('%s: none, nothing locked', async (_name, row, reply) => {
        await expect(jobEndsOf(row, reply, () => {
            throw new Error('locked');
        })).resolves.toStrictEqual([]);
    });
});

describe('completeWithReplies', () => {
    const INVALID = { name: 'InvalidResultError', message: 'not JSON', code: 'INVALID_RESULT' };

    test('locks the addresses of the jobs with a reply by their tokens, completes all, writes the lastError of the '
        + 'invalid results that it locked, then their replies; a job not locked gets none', async () => {
        /** @type {unknown[][]} */
        const calls = [];
        const jobs = [
            { id: 'a', lockToken: 'ta', reply: { heldLane: 'convert_done', outcome: { outcome: 'result', resultJson: '1' } } },
            { id: 'b', lockToken: 'tb' },
            { id: 'c', lockToken: 'tc', reply: { heldLane: 'convert_done', outcome: { outcome: 'error', error: INVALID } } },
            { id: 'd', lockToken: 'td', reply: { heldLane: 'convert_done', outcome: { outcome: 'error', error: INVALID } } },
        ];
        const result = await completeWithReplies(/** @type {any[]} */ (jobs), {
            lockAddresses: async (filter) => {
                calls.push(['lock', filter]);

                // d lost its lease
                return [{ ...ADDRESS, jobId: 'a' }, { ...ADDRESS, jobId: 'c' }];
            },
            complete: async (all) => {
                calls.push(['complete', all.map(job => job.id)]);

                return 3;
            },
            setLastErrors: async (errors) => {
                calls.push(['lastErrors', errors]);
            },
            insert: async (replies) => {
                calls.push(['insert', replies.map(reply => [reply.jobId, JSON.parse(reply.payloadJson).replyNumber])]);

                return { added: replies, notAdded: [] };
            },
            newId: () => 'r',
        });

        expect(calls).toStrictEqual([
            ['lock', { ids: ['a', 'c', 'd'], lockTokens: ['ta', 'tc', 'td'] }],
            ['complete', ['a', 'b', 'c', 'd']],
            ['lastErrors', [{ id: 'c', errorJson: JSON.stringify(INVALID) }]],
            ['insert', [['a', 3], ['c', 3]]],
        ]);
        expect(result).toStrictEqual({
            changed: 3,
            replies: new Map([
                ['a', { added: true, replyLane: 'convert_done', replyJobId: 'r' }],
                ['c', { added: true, replyLane: 'convert_done', replyJobId: 'r' }],
            ]),
        });
    });

    test('no invalid result locked: no lastError write', async () => {
        /** @type {string[]} */
        const calls = [];

        await completeWithReplies([
            { id: 'a', lockToken: 'ta', reply: { heldLane: 'convert_done', outcome: { outcome: 'error', error: INVALID } } },
        ], {
            lockAddresses: async () => [],
            complete: async () => 0,
            setLastErrors: async () => {
                calls.push('lastErrors');
            },
            insert: async () => ({ added: [], notAdded: [] }),
            newId: () => 'r',
        });
        expect(calls).toStrictEqual([]);
    });
});
