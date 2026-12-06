import { describe, expect, test } from 'vitest';
import { InvalidOptionsError } from './errors.js';
import { createJobsApi, decodeCursor, encodeCursor, isPossibleJobId } from './jobs_api.js';

/**
 * @param {unknown} parts
 * @returns {string} A cursor built by hand.
 */
function cursorOf(parts) {
    return Buffer.from(JSON.stringify(parts)).toString('base64url');
}

const CURSOR = {
    lane: /** @type {string | null} */ ('build_report'),
    replyLane: /** @type {string | null} */ (null),
    scheduleKey: /** @type {string | null} */ (null),
    statuses: /** @type {const} */ (['pending', 'failed']),
    enqueuedAtMs: 1_763_500_000_123,
    id: 'build_report:r1',
};

/**
 * A cursor that decodes to the bytes of a valid one, but that encodeCursor never writes.
 * @param {'extra' | 'bits'} kind `extra`: one more character after a cursor of a length that is a multiple of 4.
 *     `bits`: the unused low bits of the last character of a cursor whose length is not.
 * @returns {string}
 */
function nonCanonical(kind) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

    for (let n = 0; n < 8; n++) {
        const cursor = encodeCursor({ ...CURSOR, id: `build_report:${'r'.repeat(n + 1)}` });

        if (kind === 'extra' && cursor.length % 4 === 0) {
            return `${cursor}A`;
        }

        if (kind === 'bits' && cursor.length % 4 !== 0) {
            const last = alphabet.indexOf(cursor.at(-1) ?? '');

            return cursor.slice(0, -1) + alphabet[last + 1];
        }
    }

    throw new Error('nonCanonical: no cursor of the needed length');
}

describe('cursors', () => {
    test('decode gives back what encode wrote: opaque base64url', () => {
        const cursor = encodeCursor(CURSOR);

        expect(cursor).toMatch(/^[\w-]+$/);
        expect(decodeCursor(cursor)).toStrictEqual(CURSOR);
        expect(decodeCursor(encodeCursor({ ...CURSOR, statuses: null }))).toStrictEqual({ ...CURSOR, statuses: null });
    });

    test('the longest cursor: two names of 128, an id of 255 and a key of 64 escaped characters, every status', () => {
        const name = 'a'.repeat(128);
        const cursor = {
            lane: name,
            replyLane: name,
            scheduleKey: '"'.repeat(64),
            statuses: /** @type {const} */ (['pending', 'blocked', 'running', 'completed', 'failed']),
            enqueuedAtMs: Date.UTC(9999, 11, 31, 23, 59, 59, 999),
            id: '"'.repeat(255),
        };
        const encoded = encodeCursor(cursor);

        expect(encoded).toHaveLength(1304);
        expect(decodeCursor(encoded)).toStrictEqual(cursor);
    });

    test('a reply lane: a 6th part, only when set; the lane may then be null', () => {
        const plain = JSON.parse(Buffer.from(encodeCursor(CURSOR), 'base64url').toString('utf8'));

        // A cursor without a reply lane is the one of 10.x: 5 parts
        expect(plain).toStrictEqual([1, 'build_report', ['pending', 'failed'], CURSOR.enqueuedAtMs, CURSOR.id]);

        for (const cursor of [
            { ...CURSOR, replyLane: 'report_built' },
            { ...CURSOR, lane: null, replyLane: 'report_built' },
        ]) {
            const encoded = encodeCursor(cursor);

            expect(JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))).toHaveLength(6);
            expect(decodeCursor(encoded)).toStrictEqual(cursor);
        }
    });

    test('a schedule key: a 7th part, only when set; the 6th is then null without a reply lane', () => {
        for (const [cursor, sixth] of /** @type {const} */ ([
            [{ ...CURSOR, scheduleKey: 'daily' }, null],
            [{ ...CURSOR, replyLane: 'report_built', scheduleKey: 'daily' }, 'report_built'],
        ])) {
            const encoded = encodeCursor(cursor);
            const parts = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));

            expect(parts.slice(5)).toStrictEqual([sixth, 'daily']);
            expect(decodeCursor(encoded)).toStrictEqual(cursor);
        }
    });

    test.each([
        ['not a string', 42],
        ['not base64 JSON', 'nonsense'],
        ['not an array', cursorOf({ version: 1 })],
        ['another version', cursorOf([2, 'build_report', null, 0, 'build_report:r1'])],
        ['fewer fields', cursorOf([1, 'build_report', null, 0])],
        ['a bad reply lane', cursorOf([1, 'build_report', null, 0, 'build_report:r1', 'Bad Name'])],
        ['a null reply lane', cursorOf([1, 'build_report', null, 0, 'build_report:r1', null])],
        ['no lane and no reply lane', cursorOf([1, null, null, 0, 'build_report:r1'])],
        ['more fields', cursorOf([1, 'build_report', null, 0, 'build_report:r1', 'report_built', 'daily', 'extra'])],
        ['a bad schedule key', cursorOf([1, 'build_report', null, 0, 'build_report:r1', null, ' daily'])],
        ['a schedule key without a lane', cursorOf([1, null, null, 0, 'build_report:r1', null, 'daily'])],
        ['a bad lane name', cursorOf([1, 'Bad Name', null, 0, 'build_report:r1'])],
        ['an unknown status', cursorOf([1, 'build_report', ['done'], 0, 'build_report:r1'])],
        ['statuses out of order', cursorOf([1, 'build_report', ['failed', 'pending'], 0, 'build_report:r1'])],
        ['an empty set of statuses', cursorOf([1, 'build_report', [], 0, 'build_report:r1'])],
        ['a time before 1970', cursorOf([1, 'build_report', null, -1, 'build_report:r1'])],
        ['a time after 9999', cursorOf([1, 'build_report', null, Date.UTC(10_000, 0), 'build_report:r1'])],
        ['a time that is not an integer', cursorOf([1, 'build_report', null, 1.5, 'build_report:r1'])],
        ['an id that cannot exist', cursorOf([1, 'build_report', null, 0, 'build_report:é'])],
        // Buffer decodes base64url leniently: each of these would decode as the valid cursor
        ['a valid cursor and "!!"', `${encodeCursor(CURSOR)}!!`],
        ['a valid cursor and a space', `${encodeCursor(CURSOR)} `],
        ['a space and a valid cursor', ` ${encodeCursor(CURSOR)}`],
        ['a valid cursor and "="', `${encodeCursor(CURSOR)}=`],
        ['a valid cursor with a newline', `${encodeCursor(CURSOR).slice(0, 8)}\n${encodeCursor(CURSOR).slice(8)}`],
        ['"+" in place of "-"', encodeCursor({ ...CURSOR, id: 'build_report:~~~~~~' }).replaceAll('-', '+')],
        // Not as encodeCursor writes it: the same bytes after a lenient decode
        ['a valid cursor and one more character', nonCanonical('extra')],
        ['a valid cursor with the unused bits of its last character set', nonCanonical('bits')],
        // Valid JSON, padded with spaces: only the length rejects it
        ['more than 1400 characters', Buffer.from(`[1, "build_report", null, 0, "build_report:r1"${' '.repeat(1010)}]`)
            .toString('base64url')],
    ])('decode rejects %s', (_, cursor) => {
        expect(() => decodeCursor(cursor)).toThrow(InvalidOptionsError);
    });
});

describe('list: unknown fields', () => {
    test.each([
        ['in the filter', { lane: 'build_report', sort: undefined }, undefined],
        ['in the options', { lane: 'build_report' }, { order: undefined }],
        ['with a reply lane', { replyLane: 'report_built', sort: undefined }, undefined],
    ])('an unknown field set to undefined rejects %s', async (_, filter, options) => {
        const jobs = createJobsApi(/** @type {any} */ ({}), /** @type {any} */ (null));

        await expect(jobs.list(/** @type {any} */ (filter), /** @type {any} */ (options)))
            .rejects.toBeInstanceOf(InvalidOptionsError);
    });
});

describe('list: arguments whose message cannot be JSON', () => {
    /** @type {any[]} */
    const circular = ['pending'];

    circular.push(circular);

    test.each([
        ['a BigInt limit', { lane: 'build_report' }, { limit: 10n }],
        ['a BigInt status', { lane: 'build_report', status: 1n }, {}],
        ['a circular list of statuses', { lane: 'build_report', status: circular }, {}],
    ])('%s rejects with an InvalidOptionsError', async (_, filter, options) => {
        const jobs = createJobsApi(/** @type {any} */ ({}), /** @type {any} */ (null));

        await expect(jobs.list(/** @type {any} */ (filter), /** @type {any} */ (options)))
            .rejects.toBeInstanceOf(InvalidOptionsError);
    });
});

test('the bulk methods: the operation, the params, and the count of the arguments after them', async () => {
    /** @type {unknown[][]} */
    const calls = [];
    const jobs = createJobsApi(/** @type {any} */ ({}), async (...args) => {
        calls.push(args);

        return { affectedCount: 0, ignoredJobs: [] };
    });
    const params = { connection: {}, jobIds: ['a'] };
    const anyJobs = /** @type {any} */ (jobs);

    await jobs.retry(params);
    await jobs.rerun(params);
    await jobs.cancel(params);
    await jobs.remove(params);
    await anyJobs.cancel({ jobIds: ['a'] }, { connection: {} });
    expect(calls).toStrictEqual([
        ['retry', params, 0],
        ['rerun', params, 0],
        ['cancel', params, 0],
        ['remove', params, 0],
        ['cancel', { jobIds: ['a'] }, 1],
    ]);
});

test.each([
    ['', false],
    ['build_report:r1', true],
    ['build_report:r1 ', false],
    [' build_report:r1', false],
    ['build_report:é', false],
    [`build_report:${'x'.repeat(242)}`, true],
    [`build_report:${'x'.repeat(243)}`, false],
])('isPossibleJobId(%j): %s', (id, expected) => {
    expect(isPossibleJobId(id)).toBe(expected);
});

/**
 * @returns {{ jobs: ReturnType<typeof createJobsApi>, calls: any[] }} The API over a store that records the calls of
 *     listJobs; each page has one job, and a next page.
 */
function withListStore() {
    /** @type {any[]} */
    const calls = [];
    const store = {
        listJobs: async (/** @type {unknown} */ params) => {
            calls.push(params);

            return { jobs: [], last: { enqueuedAtMs: 1000, id: 'step:j1' } };
        },
    };

    return { jobs: createJobsApi(/** @type {any} */ (store), /** @type {any} */ (null)), calls };
}

describe('list: the reply lane', () => {
    test('with a lane, or alone; a definition or a name; its cursor continues only its filter', async () => {
        const { jobs, calls } = withListStore();
        const both = await jobs.list({ lane: 'step', replyLane: { name: 'report_built' } });
        const alone = await jobs.list({ replyLane: 'report_built', status: 'running' });
        const plain = await jobs.list({ lane: 'step', replyLane: undefined });

        expect(calls.map(({ lane, replyLane, statuses }) => ({ lane, replyLane, statuses }))).toStrictEqual([
            { lane: 'step', replyLane: 'report_built', statuses: null },
            { lane: null, replyLane: 'report_built', statuses: ['running'] },
            { lane: 'step', replyLane: null, statuses: null },
        ]);

        await jobs.list({ lane: 'step', replyLane: 'report_built' }, { cursor: both.nextCursor });
        await jobs.list({ replyLane: 'report_built', status: 'running' }, { cursor: alone.nextCursor });
        expect(calls.slice(3).map(call => call.after)).toStrictEqual([
            { enqueuedAtMs: 1000, id: 'step:j1' },
            { enqueuedAtMs: 1000, id: 'step:j1' },
        ]);

        for (const [filter, cursor] of /** @type {[any, string | null][]} */ ([
            [{ lane: 'step' }, both.nextCursor],
            [{ replyLane: 'report_built' }, both.nextCursor],
            [{ lane: 'step', replyLane: 'other' }, both.nextCursor],
            [{ replyLane: 'report_built' }, alone.nextCursor],
            [{ lane: 'step', replyLane: 'report_built', status: 'running' }, alone.nextCursor],
            [{ lane: 'step', replyLane: 'report_built' }, plain.nextCursor],
        ])) {
            // oxlint-disable-next-line no-await-in-loop -- one after the other
            await expect(jobs.list(filter, { cursor })).rejects
                .toThrow('jobs.list: "cursor" is the cursor of a list with another filter');
        }
    });

    test.each([
        ['neither lane nor reply lane', {}, /"lane" must be a lane definition or a name/],
        ['a reply lane of undefined', { replyLane: undefined }, /"lane" must be a lane definition or a name/],
        ['a bad reply lane name', { replyLane: 'Bad Name' }, /"replyLane" must be a lane definition or a name/],
        ['a bad reply lane definition', { lane: 'step', replyLane: { name: 1 } },
            /"replyLane" must be a lane definition or a name/],
        ['a reply lane of null', { replyLane: null }, /"replyLane" must be a lane definition or a name/],
        ['a bad lane with a reply lane', { lane: 'Bad Name', replyLane: 'report_built' },
            /"lane" must be a lane definition or a name/],
    ])('%s rejects with an InvalidOptionsError', async (_, filter, message) => {
        const { jobs, calls } = withListStore();
        const call = jobs.list(/** @type {any} */ (filter));

        await expect(call).rejects.toBeInstanceOf(InvalidOptionsError);
        await expect(call).rejects.toThrow(message);
        expect(calls).toStrictEqual([]);
    });
});

describe('list: the schedule key', () => {
    test('with a lane; its cursor continues only its filter', async () => {
        const { jobs, calls } = withListStore();
        const page = await jobs.list({ lane: 'step', scheduleKey: 'eu:daily' });

        expect(calls[0]).toMatchObject({ lane: 'step', replyLane: null, scheduleKey: 'eu:daily' });
        await jobs.list({ lane: 'step', scheduleKey: 'eu:daily' }, { cursor: page.nextCursor });
        expect(calls[1]).toMatchObject({ scheduleKey: 'eu:daily', after: { enqueuedAtMs: 1000, id: 'step:j1' } });
        await expect(jobs.list({ lane: 'step' }, { cursor: page.nextCursor })).rejects
            .toThrow('jobs.list: "cursor" is the cursor of a list with another filter');
        await expect(jobs.list({ lane: 'step', scheduleKey: 'other' }, { cursor: page.nextCursor })).rejects
            .toThrow('jobs.list: "cursor" is the cursor of a list with another filter');
    });

    test.each([
        ['no lane', { replyLane: 'report_built', scheduleKey: 'daily' }],
        ['an empty key', { lane: 'step', scheduleKey: '' }],
        ['a key of 65 characters', { lane: 'step', scheduleKey: 'k'.repeat(65) }],
        ['a number', { lane: 'step', scheduleKey: 7 }],
    ])('%s: an InvalidOptionsError', async (_, filter) => {
        const { jobs, calls } = withListStore();

        await expect(jobs.list(/** @type {any} */ (filter))).rejects.toThrow('"scheduleKey" must be the key of a schedule');
        expect(calls).toStrictEqual([]);
    });
});

/**
 * @returns {{ jobs: ReturnType<typeof createJobsApi>, calls: unknown[] }} The API over a store that records the calls
 *     of keyStats.
 */
function withStore() {
    /** @type {unknown[]} */
    const calls = [];
    const store = {
        keyStats: async (/** @type {unknown} */ params) => {
            calls.push(params);

            return { keys: [], truncated: false };
        },
    };

    return { jobs: createJobsApi(/** @type {any} */ (store), /** @type {any} */ (null)), calls };
}

describe('keyStats: options', () => {
    test('the defaults: 100 keys, every type, ordered by the blocked jobs', async () => {
        const { jobs, calls } = withStore();

        await jobs.keyStats();
        await jobs.keyStats({ limit: undefined, type: undefined, orderBy: undefined });
        await jobs.keyStats({ limit: 3, type: 'concurrency', orderBy: 'held' });
        expect(calls).toStrictEqual([
            { limit: 100, type: null, orderBy: 'blocked' },
            { limit: 100, type: null, orderBy: 'blocked' },
            { limit: 3, type: 'concurrency', orderBy: 'held' },
        ]);
    });

    test.each([
        ['an unknown option', { unknown: 1 }],
        ['an unknown option set to undefined', { unknown: undefined }],
        ['a limit of 0', { limit: 0 }],
        ['a limit of 1001', { limit: 1001 }],
        ['a fractional limit', { limit: 1.5 }],
        ['a string limit', { limit: '5' }],
        ['a BigInt limit', { limit: 10n }],
        ['an unknown type', { type: 'mutex' }],
        ['a type of null', { type: null }],
        ['an unknown order', { orderBy: 'age' }],
        ['the held order of rate keys', { type: 'rate', orderBy: 'held' }],
        ['null', null],
        ['a string', 'x'],
    ])('%s rejects with an InvalidOptionsError', async (_, options) => {
        const { jobs, calls } = withStore();

        await expect(jobs.keyStats(/** @type {any} */ (options))).rejects.toBeInstanceOf(InvalidOptionsError);
        expect(calls).toStrictEqual([]);
    });
});
