// Type tests under `exactOptionalPropertyTypes`, as an app with that option writes them: checked by tsc
// (test/types/tsconfig.exact_optional.json, in `pnpm typecheck` and the hooks), never run. Without the option, an
// optional field accepts `undefined` whatever its type says, so only this config can catch a missing `| undefined`.
import mysql from 'mysql2/promise';
import { createSqlane, defineLane, defineSchedule, nextScheduledTimes } from '@sqlane/core';
import { mysql2Adapter } from '@sqlane/core/adapter-mysql2';

/** The type tests: never called. */
export async function exactOptionalTypes() {
    const cursor = undefined as string | undefined;
    const nextCursor = null as string | null;
    const pool = mysql.createPool({});
    const sqlane = createSqlane({ adapter: mysql2Adapter(pool, { dialect: 'mysql' }) });

    // A field set to undefined counts as absent
    await sqlane.jobs.list(
        { lane: 'build_report', status: undefined },
        { limit: undefined, cursor: undefined, includePayload: undefined },
    );
    await sqlane.jobs.list({ lane: 'build_report' }, { cursor });
    // The nextCursor of a page, as it comes: null on the last page
    await sqlane.jobs.list({ lane: 'build_report' }, { cursor: nextCursor });
    await sqlane.jobs.list({ lane: 'build_report' }, { cursor: null });

    // The bulk methods: a field set to undefined counts as absent
    await sqlane.jobs.retry({
        connection: pool,
        jobIds: ['a'],
        matching: undefined,
        budget: undefined,
        mode: undefined,
        strict: undefined,
        includeAffectedJobIds: undefined,
    });
    await sqlane.jobs.rerun({
        connection: pool,
        jobIds: ['a'],
        matching: undefined,
        mode: undefined,
        strict: undefined,
        includeAffectedJobIds: undefined,
    });
    await sqlane.jobs.cancel({
        connection: pool,
        matching: { lane: 'build_report', status: undefined },
        jobIds: undefined,
    });
    await sqlane.jobs.remove({ mode: 'batches', connection: undefined, matching: { lane: 'build_report' } });
    // replyLane: undefined with a lane; status: undefined with a replyLane
    await sqlane.jobs.list({ lane: 'build_report', replyLane: undefined });
    await sqlane.jobs.list({ replyLane: 'shop.replies', status: undefined, lane: undefined });
    await sqlane.jobs.cancel({
        connection: pool,
        matching: { replyLane: 'shop.replies', status: undefined, lane: undefined },
    });

    // keyStats: an option set to undefined counts as absent
    await sqlane.jobs.keyStats({ limit: undefined, type: undefined, orderBy: undefined });

    // defineSchedule, nextScheduledTimes and schedules.list: an option set to undefined counts as absent
    const tick = defineSchedule(defineLane({ name: 'tick' }), {
        key: 'a', timing: { every: '1m' }, labels: undefined, catchUp: undefined, overlap: undefined, jitter: undefined,
    });

    nextScheduledTimes({ timing: tick.timing, count: undefined, after: undefined });
    await sqlane.schedules.list({ filter: undefined, limit: undefined, cursor: undefined, includePayload: undefined });

    // The writes that select schedules: an option set to undefined counts as absent
    await sqlane.schedules.remove({ mode: 'batches', connection: undefined, matching: { lane: 'tick', labels: undefined,
        definedIn: undefined }, ifNotFound: undefined, allowCodeDefined: undefined, cancelWaitingJobs: undefined });
    await sqlane.schedules.pause({ connection: pool, schedule: tick, schedules: undefined, matching: undefined,
        ifNotFound: undefined, reason: 'ops' });
}
