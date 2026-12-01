import { describe, expect, test } from 'vitest';
import { InvalidOptionsError } from './errors.js';
import { checkBulk } from './jobs_bulk.js';

describe('checkBulk', () => {
    test('ids: distinct, in the order of their first appearance; impossible ids apart', () => {
        expect(checkBulk('cancel', { jobIds: ['b', 'a', 'b', ' bad', 'é'] }, undefined)).toMatchObject({
            ids: ['b', 'a', ' bad', 'é'],
            filter: null,
            mode: 'atomic',
            strict: false,
            includeAffectedJobIds: false,
            budget: 'reset',
            connection: undefined,
        });
    });

    test('1000 distinct ids, with duplicates: accepted; 1001 distinct: rejected', () => {
        const ids = Array.from({ length: 1000 }, (_, n) => `j:${n}`);

        expect(checkBulk('remove', { jobIds: [...ids, ...ids] }, {}).ids).toHaveLength(1000);
        expect(() => checkBulk('remove', { jobIds: [...ids, 'j:x'] }, {})).toThrow(InvalidOptionsError);
    });

    test('a filter: the definition or the name; the statuses that the operation accepts, its default without', () => {
        expect(checkBulk('retry', { lane: 'ping' }, {}).filter).toStrictEqual({ lane: 'ping', replyLane: null, statuses: ['failed'] });
        expect(checkBulk('rerun', { lane: 'ping' }, {}).filter)
            .toStrictEqual({ lane: 'ping', replyLane: null, statuses: ['completed'] });
        expect(checkBulk('cancel', { lane: { name: 'ping' } }, {}).filter)
            .toStrictEqual({ lane: 'ping', replyLane: null, statuses: ['pending', 'blocked'] });
        expect(checkBulk('remove', { lane: 'ping' }, {}).filter)
            .toStrictEqual({ lane: 'ping', replyLane: null, statuses: ['pending', 'blocked', 'completed', 'failed'] });
        expect(checkBulk('remove', { lane: 'ping', status: ['failed', 'pending'] }, {}).filter)
            .toStrictEqual({ lane: 'ping', replyLane: null, statuses: ['pending', 'failed'] });
        expect(checkBulk('cancel', { lane: 'ping', status: 'blocked', jobIds: undefined }, {}).filter)
            .toStrictEqual({ lane: 'ping', replyLane: null, statuses: ['blocked'] });
    });

    test('a filter with a reply lane: with a lane, or alone; a definition or a name', () => {
        expect(checkBulk('retry', { lane: 'step', replyLane: { name: 'report_built' } }, {}).filter)
            .toStrictEqual({ lane: 'step', replyLane: 'report_built', statuses: ['failed'] });
        expect(checkBulk('cancel', { replyLane: 'report_built', status: 'blocked' }, { mode: 'batches' }))
            .toMatchObject({ ids: null, filter: { lane: null, replyLane: 'report_built', statuses: ['blocked'] } });
        expect(checkBulk('remove', { lane: undefined, replyLane: 'report_built', jobIds: undefined }, {}).filter)
            .toStrictEqual({ lane: null, replyLane: 'report_built', statuses: ['pending', 'blocked', 'completed', 'failed'] });
    });

    test.each([
        ['neither kind', {}, 'jobs.cancel: the selector takes "jobIds", or a filter with "lane" or "replyLane", not both'],
        ['jobIds and a lane', { jobIds: ['a'], lane: 'ping' },
            'jobs.cancel: the selector takes "jobIds", or a filter with "lane" or "replyLane", not both'],
        ['jobIds and a reply lane', { jobIds: ['a'], replyLane: 'ping' },
            'jobs.cancel: "replyLane" is for a filter, not for "jobIds"'],
        ['jobIds, a lane and a reply lane', { jobIds: ['a'], lane: 'ping', replyLane: 'pong' },
            'jobs.cancel: "replyLane" is for a filter, not for "jobIds"'],
        ['a bad reply lane', { replyLane: 'Bad Name' },
            'jobs.cancel: "replyLane" must be a lane definition or a name matching /^[a-z][a-z0-9_.-]{0,127}$/'],
        ['a reply lane of null', { lane: 'ping', replyLane: null },
            'jobs.cancel: "replyLane" must be a lane definition or a name matching /^[a-z][a-z0-9_.-]{0,127}$/'],
        ['a reply lane and running', { replyLane: 'ping', status: 'running' },
            'jobs.cancel: "status" takes pending, blocked; it does not change running jobs'],
    ])('the message of %s', (_, selector, message) => {
        expect(() => checkBulk('cancel', /** @type {any} */ (selector), {})).toThrow(new InvalidOptionsError(message));
    });

    test('options: budget, mode, strict, includeAffectedJobIds; undefined counts as absent', () => {
        expect(checkBulk('retry', { jobIds: ['a'] }, {
            budget: 'one_more',
            strict: true,
            includeAffectedJobIds: true,
            connection: undefined,
            mode: undefined,
        })).toMatchObject({ budget: 'one_more', strict: true, includeAffectedJobIds: true, mode: 'atomic' });
        expect(checkBulk('cancel', { lane: 'ping' }, { mode: 'batches', strict: false, connection: undefined }))
            .toMatchObject({ mode: 'batches', strict: false });
    });

    test.each([
        ['neither kind', 'cancel', {}, {}],
        ['both kinds', 'cancel', { jobIds: ['a'], lane: 'ping' }, {}],
        ['jobIds with status', 'cancel', { jobIds: ['a'], status: 'pending' }, {}],
        ['a selector that is not an object', 'cancel', null, {}],
        ['an unknown selector field', 'cancel', { lane: 'ping', order: undefined }, {}],
        ['empty jobIds', 'cancel', { jobIds: [] }, {}],
        ['jobIds that is not an array', 'cancel', { jobIds: 'a' }, {}],
        ['a non-string id', 'cancel', { jobIds: ['a', 1] }, {}],
        // oxlint-disable-next-line no-sparse-arrays -- a hole: Array#some skips it
        ['a hole in the ids', 'cancel', { jobIds: [, 'a'] }, {}],
        ['a bad lane name', 'cancel', { lane: 'Bad Name' }, {}],
        ['an unknown status', 'cancel', { lane: 'ping', status: 'done' }, {}],
        ['a BigInt status', 'cancel', { lane: 'ping', status: 1n }, {}],
        ['duplicate statuses', 'remove', { lane: 'ping', status: ['failed', 'failed'] }, {}],
        ['running for cancel', 'cancel', { lane: 'ping', status: 'running' }, {}],
        ['completed for retry', 'retry', { lane: 'ping', status: 'completed' }, {}],
        ['pending for retry', 'retry', { lane: 'ping', status: ['failed', 'pending'] }, {}],
        ['failed for rerun', 'rerun', { lane: 'ping', status: 'failed' }, {}],
        ['pending for rerun', 'rerun', { lane: 'ping', status: ['completed', 'pending'] }, {}],
        ['running for remove', 'remove', { lane: 'ping', status: 'running' }, {}],
        ['options that are not an object', 'cancel', { jobIds: ['a'] }, 'atomic'],
        ['an unknown option', 'cancel', { jobIds: ['a'] }, { sort: undefined }],
        ['budget on cancel', 'cancel', { jobIds: ['a'] }, { budget: 'reset' }],
        ['budget on rerun', 'rerun', { jobIds: ['a'] }, { budget: 'reset' }],
        ['a bad budget', 'retry', { jobIds: ['a'] }, { budget: 'all' }],
        ['a bad mode', 'cancel', { jobIds: ['a'] }, { mode: 'fast' }],
        ['a BigInt mode', 'cancel', { jobIds: ['a'] }, { mode: 1n }],
        ['a bad strict', 'cancel', { jobIds: ['a'] }, { strict: 'yes' }],
        ['a bad includeAffectedJobIds', 'cancel', { jobIds: ['a'] }, { includeAffectedJobIds: 1 }],
        ['batches with jobIds', 'cancel', { jobIds: ['a'] }, { mode: 'batches' }],
        ['batches with a connection', 'cancel', { lane: 'ping' }, { mode: 'batches', connection: {} }],
        ['batches with strict', 'cancel', { lane: 'ping' }, { mode: 'batches', strict: true }],
        ['strict with a filter', 'cancel', { lane: 'ping' }, { strict: true }],
        ['strict with a reply lane', 'cancel', { replyLane: 'ping' }, { strict: true }],
        ['a reply lane with jobIds', 'retry', { jobIds: ['a'], replyLane: 'ping' }, {}],
        ['a reply lane definition without a name', 'retry', { replyLane: {} }, {}],
    ])('rejects %s', (_, operation, selector, options) => {
        const call = /** @type {any} */ (checkBulk);

        expect(() => call(operation, selector, options))
            .toThrow(InvalidOptionsError);
    });

    test('the messages name the method', () => {
        expect(() => checkBulk('retry', { lane: 'ping', status: 'pending' }, {})).toThrow(/^jobs\.retry: /);
        expect(() => checkBulk('remove', { jobIds: [] }, {})).toThrow(/^jobs\.remove: /);
        expect(() => checkBulk('rerun', { lane: 'ping', status: 'failed' }, {})).toThrow(/^jobs\.rerun: /);
        expect(() => checkBulk('rerun', { jobIds: ['a'] }, { budget: 'reset' })).toThrow(/^jobs\.rerun: /);
    });
});
