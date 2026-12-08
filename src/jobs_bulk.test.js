import { describe, expect, test } from 'vitest';
import { InvalidParamsError } from './errors.js';
import { checkBulk } from './jobs_bulk.js';

/** A connection: the checks do not look into it */
const connection = { pool: true };

describe('checkBulk', () => {
    test('ids: distinct, in the order of their first appearance; impossible ids apart', () => {
        expect(checkBulk('cancel', { connection, jobIds: ['b', 'a', 'b', ' bad', 'é'] })).toMatchObject({
            ids: ['b', 'a', ' bad', 'é'],
            filter: null,
            mode: 'atomic',
            ifIgnored: 'report',
            includeAffectedJobIds: false,
            budget: 'reset',
            connection,
        });
    });

    test('1000 distinct ids, with duplicates: accepted; 1001 distinct: rejected', () => {
        const ids = Array.from({ length: 1000 }, (_, n) => `j:${n}`);

        expect(checkBulk('remove', { connection, jobIds: [...ids, ...ids] }).ids).toHaveLength(1000);
        expect(() => checkBulk('remove', { connection, jobIds: [...ids, 'j:x'] })).toThrow(InvalidParamsError);
    });

    test('matching: the definition or the name; the statuses that the operation accepts, its default without', () => {
        /**
         * @param {'retry' | 'rerun' | 'cancel' | 'remove'} operation
         * @param {object} matching
         * @returns {unknown} The filter of the call.
         */
        const filterOf = (operation, matching) => checkBulk(operation, { connection, matching }).filter;

        expect(filterOf('retry', { lane: 'ping' }))
            .toStrictEqual({ lane: 'ping', replyLane: null, statuses: ['failed'] });
        expect(filterOf('rerun', { lane: 'ping' }))
            .toStrictEqual({ lane: 'ping', replyLane: null, statuses: ['completed'] });
        expect(filterOf('cancel', { lane: { name: 'ping' } }))
            .toStrictEqual({ lane: 'ping', replyLane: null, statuses: ['pending', 'blocked'] });
        expect(filterOf('remove', { lane: 'ping' }))
            .toStrictEqual({ lane: 'ping', replyLane: null, statuses: ['pending', 'blocked', 'completed', 'failed'] });
        expect(filterOf('remove', { lane: 'ping', status: ['failed', 'pending'] }))
            .toStrictEqual({ lane: 'ping', replyLane: null, statuses: ['pending', 'failed'] });
        expect(checkBulk('cancel', { connection, matching: { lane: 'ping', status: 'blocked' }, jobIds: undefined }))
            .toMatchObject({ ids: null, filter: { lane: 'ping', replyLane: null, statuses: ['blocked'] } });
    });

    test('matching with a reply lane: with a lane, or alone; a definition or a name', () => {
        const reply = { name: 'report_built' };

        expect(checkBulk('retry', { connection, matching: { lane: 'step', replyLane: reply } }).filter)
            .toStrictEqual({ lane: 'step', replyLane: 'report_built', statuses: ['failed'] });
        expect(checkBulk('cancel', { mode: 'batches', matching: { replyLane: 'report_built', status: 'blocked' } }))
            .toMatchObject({ ids: null, filter: { lane: null, replyLane: 'report_built', statuses: ['blocked'] } });
        expect(checkBulk('remove', { connection, matching: { lane: undefined, replyLane: 'report_built' } }).filter)
            .toStrictEqual({ lane: null, replyLane: 'report_built', statuses: ['pending', 'blocked', 'completed', 'failed'] });
    });

    test('batches: matching, without a connection; a connection of undefined counts as absent', () => {
        expect(checkBulk('cancel', { mode: 'batches', matching: { lane: 'ping' } }))
            .toMatchObject({ mode: 'batches', connection: undefined, filter: { lane: 'ping' } });
        const absent = { connection: undefined, ifIgnored: undefined };

        expect(checkBulk('cancel', { mode: 'batches', matching: { lane: 'ping' }, ...absent }))
            .toMatchObject({ mode: 'batches', ifIgnored: 'report' });
    });

    test('atomic: explicit or by default, with a connection', () => {
        expect(checkBulk('cancel', { connection, mode: 'atomic', matching: { lane: 'ping' } }))
            .toMatchObject({ mode: 'atomic', connection });
        expect(checkBulk('cancel', { connection, mode: undefined, jobIds: ['a'] })).toMatchObject({ mode: 'atomic' });
    });

    test('budget, ifIgnored, includeAffectedJobIds; undefined counts as absent', () => {
        expect(checkBulk('retry', {
            connection,
            jobIds: ['a'],
            budget: 'one_more',
            ifIgnored: 'throw',
            includeAffectedJobIds: true,
            mode: undefined,
            matching: undefined,
        })).toMatchObject({ budget: 'one_more', ifIgnored: 'throw', includeAffectedJobIds: true, mode: 'atomic' });
        expect(checkBulk('cancel', { connection, jobIds: ['a'], ifIgnored: 'report' })).toMatchObject({ ifIgnored: 'report' });
        expect(checkBulk('cancel', { connection, jobIds: ['a'], ifIgnored: undefined })).toMatchObject({ ifIgnored: 'report' });
    });

    const required = 'a client in your transaction, or a pool; or mode: \'batches\' with "matching", on sqlane\'s own '
        + 'pool';

    test.each([
        ['params that are not an object', undefined, 'jobs.cancel: params must be an object'],
        ['an array', [{ jobIds: ['a'] }], 'jobs.cancel: params must be an object'],
        ['an unknown param', { connection, jobIds: ['a'], order: 'id' }, 'jobs.cancel: unknown params: order'],
        ['a filter at the top level', { lane: 'ping', status: 'blocked' },
            'jobs.cancel: move "lane", "status" into "matching": { connection, matching: { lane, status } }'],
        ['a reply lane beside jobIds', { connection, jobIds: ['a'], replyLane: 'ping' },
            'jobs.cancel: move "replyLane" into "matching": { connection, matching: { replyLane } }'],
        ['an unknown param of undefined', { connection, jobIds: ['a'], sort: undefined },
            'jobs.cancel: unknown params: sort'],
        ['neither jobIds nor matching', { connection }, 'jobs.cancel: takes "jobIds" or "matching": one of them'],
        ['both jobIds and matching', { connection, jobIds: ['a'], matching: { lane: 'ping' } },
            'jobs.cancel: takes "jobIds" or "matching": one of them'],
        ['no connection', { jobIds: ['a'] }, `jobs.cancel: "connection" is required: ${required}`],
        ['a connection of undefined', { connection: undefined, matching: { lane: 'ping' } },
            `jobs.cancel: "connection" is required: ${required}`],
        ['a connection of null', { connection: null, jobIds: ['a'] },
            `jobs.cancel: "connection" is required: ${required}`],
        ['atomic without a connection', { mode: 'atomic', matching: { lane: 'ping' } },
            `jobs.cancel: "connection" is required: ${required}`],
        ['batches with jobIds', { mode: 'batches', jobIds: ['a'] },
            'jobs.cancel: mode \'batches\' takes "matching", not "jobIds"'],
        ['batches with a connection', { mode: 'batches', connection, matching: { lane: 'ping' } },
            'jobs.cancel: mode \'batches\' runs on sqlane\'s own pool: it takes no "connection"'],
        ['matching that is not an object', { connection, matching: 'ping' },
            'jobs.cancel: "matching" must be an object'],
        ['an unknown field of matching', { connection, matching: { lane: 'ping', key: 'k' } },
            'jobs.cancel: unknown fields of "matching": key'],
        ['an empty matching', { connection, matching: {} }, 'jobs.cancel: "matching" needs "lane" or "replyLane"'],
        ['matching with a status only', { connection, matching: { status: 'pending' } },
            'jobs.cancel: "matching" needs "lane" or "replyLane"'],
        ['a bad reply lane', { connection, matching: { replyLane: 'Bad Name' } },
            'jobs.cancel: "replyLane" must be a lane definition or a name matching /^[a-z][a-z0-9_.-]{0,127}$/'],
        ['a reply lane of null', { connection, matching: { lane: 'ping', replyLane: null } },
            'jobs.cancel: "replyLane" must be a lane definition or a name matching /^[a-z][a-z0-9_.-]{0,127}$/'],
        ['a reply lane and running', { connection, matching: { replyLane: 'ping', status: 'running' } },
            'jobs.cancel: "status" takes pending, blocked; it does not change running jobs'],
        ['ifIgnored with matching', { connection, matching: { lane: 'ping' }, ifIgnored: 'throw' },
            'jobs.cancel: "ifIgnored" is for "jobIds": "matching" reports no ignored job'],
        ['ifIgnored: \'report\' with matching', { mode: 'batches', matching: { lane: 'ping' }, ifIgnored: 'report' },
            'jobs.cancel: "ifIgnored" is for "jobIds": "matching" reports no ignored job'],
        ['a bad ifIgnored', { connection, jobIds: ['a'], ifIgnored: true },
            'jobs.cancel: "ifIgnored" must be \'report\' or \'throw\', got true'],
    ])('the message of %s', (_, params, message) => {
        expect(() => checkBulk('cancel', params)).toThrow(new InvalidParamsError(message));
    });

    test.each([
        ['empty jobIds', 'cancel', { connection, jobIds: [] }],
        ['jobIds that is not an array', 'cancel', { connection, jobIds: 'a' }],
        ['a non-string id', 'cancel', { connection, jobIds: ['a', 1] }],
        // oxlint-disable-next-line no-sparse-arrays -- a hole: Array#some skips it
        ['a hole in the ids', 'cancel', { connection, jobIds: [, 'a'] }],
        ['a bad lane name', 'cancel', { connection, matching: { lane: 'Bad Name' } }],
        ['a lane of null', 'cancel', { connection, matching: { lane: null } }],
        ['an unknown status', 'cancel', { connection, matching: { lane: 'ping', status: 'done' } }],
        ['a BigInt status', 'cancel', { connection, matching: { lane: 'ping', status: 1n } }],
        ['duplicate statuses', 'remove', { connection, matching: { lane: 'ping', status: ['failed', 'failed'] } }],
        ['running for cancel', 'cancel', { connection, matching: { lane: 'ping', status: 'running' } }],
        ['completed for retry', 'retry', { connection, matching: { lane: 'ping', status: 'completed' } }],
        ['pending for retry', 'retry', { connection, matching: { lane: 'ping', status: ['failed', 'pending'] } }],
        ['failed for rerun', 'rerun', { connection, matching: { lane: 'ping', status: 'failed' } }],
        ['pending for rerun', 'rerun', { connection, matching: { lane: 'ping', status: ['completed', 'pending'] } }],
        ['running for remove', 'remove', { connection, matching: { lane: 'ping', status: 'running' } }],
        ['budget on cancel', 'cancel', { connection, jobIds: ['a'], budget: 'reset' }],
        ['budget on rerun', 'rerun', { connection, jobIds: ['a'], budget: 'reset' }],
        ['a bad budget', 'retry', { connection, jobIds: ['a'], budget: 'all' }],
        ['a bad mode', 'cancel', { connection, jobIds: ['a'], mode: 'fast' }],
        ['a BigInt mode', 'cancel', { connection, jobIds: ['a'], mode: 1n }],
        ['a bad ifIgnored', 'cancel', { connection, jobIds: ['a'], ifIgnored: 'yes' }],
        ['a bad includeAffectedJobIds', 'cancel', { connection, jobIds: ['a'], includeAffectedJobIds: 1 }],
        ['batches with ifIgnored', 'cancel', { mode: 'batches', matching: { lane: 'ping' }, ifIgnored: 'throw' }],
        ['ifIgnored with a reply lane', 'cancel', { connection, matching: { replyLane: 'ping' }, ifIgnored: 'throw' }],
        ['a reply lane definition without a name', 'retry', { connection, matching: { replyLane: {} } }],
    ])('rejects %s', (_, operation, params) => {
        const call = /** @type {any} */ (checkBulk);

        expect(() => call(operation, params)).toThrow(InvalidParamsError);
    });

    test('a positional (selector, options) call: a second argument rejects, whatever the first', () => {
        expect(() => checkBulk('cancel', { connection, jobIds: ['a'] }, 1)).toThrow(new InvalidParamsError(
            'jobs.cancel: takes one object, { connection, jobIds } or { connection, matching }, '
            + 'not (selector, options)',
        ));
    });

    test('the messages name the method', () => {
        expect(() => checkBulk('retry', { connection, matching: { lane: 'ping', status: 'pending' } }))
            .toThrow(/^jobs\.retry: /);
        expect(() => checkBulk('remove', { connection, jobIds: [] })).toThrow(/^jobs\.remove: /);
        expect(() => checkBulk('rerun', { connection, matching: { lane: 'ping', status: 'failed' } }))
            .toThrow(/^jobs\.rerun: /);
        expect(() => checkBulk('rerun', { connection, jobIds: ['a'], budget: 'reset' })).toThrow(/^jobs\.rerun: /);
        expect(() => checkBulk('retry', { jobIds: ['a'] })).toThrow(/^jobs\.retry: "connection" is required/);
    });
});
