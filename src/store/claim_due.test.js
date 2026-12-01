import { describe, expect, test } from 'vitest';
import * as mariadbWorker from './mariadb_worker.js';
import * as mysqlWorker from './mysql_worker.js';

/** @typedef {{ sql: string, params: readonly unknown[] }} Sent */

/**
 * @param {string} id
 * @param {string | null} payload Null: the statement did not see it.
 * @param {string | null} [replyLane] The lane of its reply address.
 * @returns {Record<string, unknown>} A row of the claim statement (MariaDB reads payload_found from the payload).
 */
function lockedRow(id, payload, replyLane = null) {
    return {
        id,
        lane: 'a',
        run_at_ms: 1000,
        attempts: 0,
        max_attempts: 3,
        stalls: 0,
        max_stalls: 1,
        created_at_ms: 1000,
        has_keys: 0,
        waited_ms: 5,
        nowms: 1005,
        payload,
        payload_found: payload === null ? 0 : 1,
        reply_lane: replyLane,
    };
}

/**
 * Claims through a fake executor: the claim statement gives `rows`, a read of payloads gives `payloads`.
 * @param {typeof mysqlWorker.claimDue} claimDue
 * @param {Record<string, unknown>[]} rows
 * @param {Record<string, string>} payloads By id, as JSON: what a new statement sees.
 * @param {(locked: import('./store.js').StartableJob[]) => import('./store.js').StartableJob[]} [choose] The choice by
 *     share among the locked rows; all of them by default.
 * @returns {Promise<{ result: import('./store.js').ClaimDueResult, sent: Sent[] }>}
 */
async function claimWith(claimDue, rows, payloads, choose = locked => locked) {
    /** @type {Sent[]} */
    const sent = [];
    const result = await claimDue({
        query: async (sql, params) => {
            sent.push({ sql, params });

            if (sql.includes('SKIP LOCKED')) {
                return rows;
            }

            if (sql.includes('FROM sqlane_payloads WHERE')) {
                return params.filter(id => String(id) in payloads)
                    .map(id => ({ id, payload: payloads[String(id)] }));
            }

            return [];
        },
        run: async () => 0,
    }, 'sqlane_', {
        requests: [{ name: 'a', maxJobs: 5, running: 0, weight: 1, limits: [], tie: 0 }],
        limitRooms: [],
        free: 10,
        lockToken: 'T',
        lockedBy: 'test:T',
        leaseMs: 60_000,
        choose,
    });

    return { result, sent };
}

describe.each([
    ['mysql', mysqlWorker.claimDue],
    ['mariadb', mariadbWorker.claimDue],
])('%s', (_, claimDue) => {
    test('a job locked without its payload: the claim reads it again, in a new statement of the transaction', async () => {
        // The enqueue of j2 committed after the statement's read view: its job row is locked, its payload read as NULL
        const { result, sent } = await claimWith(
            claimDue,
            [lockedRow('j1', '{"n":1}'), lockedRow('j2', null), lockedRow('j3', null)],
            { j1: '{"n":1}', j2: '{"n":2}' },
        );

        expect(result.jobs.map(job => [job.id, job.payload])).toStrictEqual([
            ['j1', { found: true, payload: { n: 1 } }],
            ['j2', { found: true, payload: { n: 2 } }],
            ['j3', { found: false, payload: undefined }],
        ]);

        const reads = sent.filter(({ sql }) => sql.includes('FROM sqlane_payloads WHERE'));

        expect(reads.map(({ params }) => params)).toStrictEqual([['j2', 'j3']]);
        expect(sent.findIndex(({ sql }) => sql.includes('FROM sqlane_payloads WHERE')))
            .toBeLessThan(sent.findIndex(({ sql }) => sql.includes('UPDATE sqlane_jobs')));
    });

    test('a job locked without its payload that the choice does not take: not read again', async () => {
        const { result, sent } = await claimWith(
            claimDue,
            [lockedRow('j1', '{"n":1}'), lockedRow('j2', null), lockedRow('j3', null)],
            { j2: '{"n":2}', j3: '{"n":3}' },
            locked => locked.slice(0, 2),
        );

        expect(result.jobs.map(job => [job.id, job.payload])).toStrictEqual([
            ['j1', { found: true, payload: { n: 1 } }],
            ['j2', { found: true, payload: { n: 2 } }],
        ]);
        expect(sent.filter(({ sql }) => sql.includes('FROM sqlane_payloads WHERE')).map(({ params }) => params))
            .toStrictEqual([['j2']]);
    });

    test('every payload seen: no second read', async () => {
        const { result, sent } = await claimWith(claimDue, [lockedRow('j1', '{"n":1}'), lockedRow('j2', '{"n":2}')], {});

        expect(result.jobs.map(job => job.payload.found)).toStrictEqual([true, true]);
        // The claim, the update, the probe
        expect(sent).toHaveLength(3);
        expect(sent.some(({ sql }) => sql.includes('FROM sqlane_payloads WHERE'))).toBe(false);
    });

    test('the claim reads jobs.reply_lane: the lane of the address, or null', async () => {
        const { result, sent } = await claimWith(
            claimDue,
            [lockedRow('j1', '{"n":1}', 'done'), lockedRow('j2', '{"n":2}')],
            {},
        );

        expect(result.jobs.map(job => [job.id, job.replyLane])).toStrictEqual([['j1', 'done'], ['j2', null]]);
        expect(sent[0].sql).toContain('j.reply_lane');
    });
});

/**
 * The statements of a claim of one locked job.
 * @param {typeof mariadbWorker.claimDue} claimDue
 * @param {{ snapshotIsolationOff?: boolean }} [options]
 * @returns {Promise<Sent[]>}
 */
async function sentBy(claimDue, options) {
    /** @type {Sent[]} */
    const sent = [];

    await claimDue({
        query: async (sql, params) => {
            sent.push({ sql, params });

            return sql.includes('SKIP LOCKED') ? [lockedRow('j1', '{"n":1}')] : [];
        },
        run: async () => 0,
    }, 'sqlane_', {
        requests: [{ name: 'a', maxJobs: 5, running: 0, weight: 1, limits: [], tie: 0 }],
        limitRooms: [],
        free: 10,
        lockToken: 'T',
        lockedBy: 'test:T',
        leaseMs: 60_000,
        choose: locked => locked,
    }, options);

    return sent;
}

describe('the snapshot isolation of the MariaDB claim statement', () => {
    test('MariaDB: the claim statement, and only it, turns innodb_snapshot_isolation off from 10.11.8', async () => {
        const sent = await sentBy(mariadbWorker.claimDue);

        expect(mariadbWorker.SNAPSHOT_ISOLATION_OFF)
            .toBe('/*M!101108 SET STATEMENT innodb_snapshot_isolation = OFF FOR */ ');
        expect(sent[0].sql.startsWith(mariadbWorker.SNAPSHOT_ISOLATION_OFF)).toBe(true);
        expect(sent[0].sql).toContain('FOR UPDATE SKIP LOCKED');
        expect(sent.slice(1).some(({ sql }) => sql.includes('innodb_snapshot_isolation'))).toBe(false);
    });

    test('MariaDB, snapshotIsolationOff: false: no prefix', async () => {
        const sent = await sentBy(mariadbWorker.claimDue, { snapshotIsolationOff: false });

        expect(sent.some(({ sql }) => sql.includes('innodb_snapshot_isolation'))).toBe(false);
    });

    test('MySQL: no prefix', async () => {
        const sent = await sentBy(mysqlWorker.claimDue);

        expect(sent.some(({ sql }) => sql.includes('innodb_snapshot_isolation'))).toBe(false);
    });
});
