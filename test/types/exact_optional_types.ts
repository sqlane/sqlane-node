// Type tests under `exactOptionalPropertyTypes`, as an app with that option writes them: checked by tsc
// (test/types/tsconfig.exact_optional.json, in `pnpm typecheck` and the hooks), never run. Without the option, an
// optional field accepts `undefined` whatever its type says, so only this config can catch a missing `| undefined`.
import mysql from 'mysql2/promise';
import { createSqlane, defineLane, defineSchedule, nextScheduledTimes } from '@sqlane/core';
import type { EnqueueManyJob, EnqueueParams, ForwardReplyParams, HandlerContext } from '@sqlane/core';
import { mysql2Adapter } from '@sqlane/core/adapter-mysql2';

/** The type tests: never called. */
export async function exactOptionalTypes() {
    const cursor = undefined as string | undefined;
    const nextCursor = null as string | null;
    const pool = mysql.createPool({});
    const sqlane = createSqlane({ adapter: mysql2Adapter(pool, { dialect: 'mysql' }) });

    // A field set to undefined counts as absent
    await sqlane.jobs.list({
        filter: { lane: 'build_report', status: undefined },
        pageSize: undefined,
        cursor: undefined,
        includePayload: undefined,
    });
    await sqlane.jobs.list({ filter: { lane: 'build_report' }, cursor });
    // The nextCursor of a page, as it comes: null on the last page
    await sqlane.jobs.list({ filter: { lane: 'build_report' }, cursor: nextCursor });
    await sqlane.jobs.list({ filter: { lane: 'build_report' }, cursor: null });

    // The bulk methods: a field set to undefined counts as absent
    await sqlane.jobs.retry({
        connection: pool,
        jobIds: ['a'],
        matching: undefined,
        budget: undefined,
        mode: undefined,
        ifIgnored: undefined,
        includeAffectedJobIds: undefined,
    });
    await sqlane.jobs.rerun({
        connection: pool,
        jobIds: ['a'],
        matching: undefined,
        mode: undefined,
        ifIgnored: undefined,
        includeAffectedJobIds: undefined,
    });
    await sqlane.jobs.cancel({
        connection: pool,
        matching: { lane: 'build_report', status: undefined },
        jobIds: undefined,
        ifIgnored: undefined,
    });
    await sqlane.jobs.remove({ mode: 'batches', connection: undefined, matching: { lane: 'build_report' } });
    // replyLane: undefined with a lane; status: undefined with a replyLane
    await sqlane.jobs.list({ filter: { lane: 'build_report', replyLane: undefined } });
    await sqlane.jobs.list({ filter: { replyLane: 'shop.replies', status: undefined, lane: undefined } });
    await sqlane.jobs.cancel({
        connection: pool,
        matching: { replyLane: 'shop.replies', status: undefined, lane: undefined },
    });

    // keyStats and fairGroupStats: a param set to undefined counts as absent
    await sqlane.jobs.keyStats({ limit: undefined, type: undefined, top: undefined, orderBy: undefined });
    await sqlane.lanes.fairGroupStats({ lane: 'convert', top: undefined, orderBy: undefined });

    // defineSchedule, nextScheduledTimes and schedules.list: an option set to undefined counts as absent
    const tick = defineSchedule({
        lane: defineLane({ name: 'tick' }),
        key: 'a',
        timing: { every: '1m' },
        labels: undefined,
        catchUp: undefined,
        overlap: undefined,
        jitter: undefined,
        payload: {},
    });

    nextScheduledTimes({ timing: tick.timing, count: undefined, after: undefined });
    await sqlane.schedules.list({
        filter: undefined,
        pageSize: undefined,
        cursor: undefined,
        includePayload: undefined,
    });

    // The writes that select schedules: an option set to undefined counts as absent
    await sqlane.schedules.remove({ mode: 'batches', connection: undefined, matching: { lane: 'tick', labels: undefined,
        definedIn: undefined }, ifNotFound: undefined, allowCodeDefined: undefined, cancelWaitingJobs: undefined });
    await sqlane.schedules.pause({ connection: pool, schedule: tick, schedules: undefined, matching: undefined,
        ifNotFound: undefined, reason: 'ops' });

    // enqueue, enqueueMany and forwardReply take one object
    const sendEmail = defineLane<{ userId: number }>({ name: 'send_email' });
    const cleanup = defineLane({ name: 'cleanup' });
    const job: EnqueueManyJob<typeof sendEmail> = { payload: { userId: 3 }, maxAttempts: 5 };
    const params: EnqueueParams<typeof pool, typeof cleanup> = { connection: pool, lane: cleanup, payload: {} };

    await sqlane.enqueue({ connection: pool, lane: sendEmail, payload: { userId: 1 }, dedupeKey: 'w-1', delay: '5m' });
    await sqlane.enqueue({ connection: pool, lane: cleanup, payload: {}, replyTo: null });
    await sqlane.enqueue({ connection: pool, lane: sendEmail, ...job });
    await sqlane.enqueue(params);
    await sqlane.enqueueMany({
        connection: pool,
        lane: sendEmail,
        jobs: [{ payload: { userId: 1 }, dedupeKey: 'u-1' }, { payload: { userId: 2 }, runAt: new Date() }, job],
    });
    await sqlane.enqueueMany({ connection: pool, lane: cleanup, jobs: [{ payload: { a: 1 } }, { payload: { b: 'x' } }] });

    // enqueue, enqueueMany: a setting set to undefined counts as absent
    const maybeKey = undefined as string | undefined;

    await sqlane.enqueue({ connection: pool, lane: sendEmail, payload: { userId: 1 }, dedupeKey: maybeKey });
    await sqlane.enqueue({
        connection: pool,
        lane: cleanup,
        payload: {},
        delay: undefined,
        runAt: undefined,
        maxAttempts: undefined,
        maxStalls: undefined,
        retention: undefined,
        globalConcurrencyLimits: undefined,
        globalRateLimits: undefined,
        dedupeKey: undefined,
        replyTo: undefined,
    });
    await sqlane.enqueue({ connection: pool, lane: cleanup, payload: {}, runAt: new Date(), delay: undefined });
    await sqlane.enqueueMany({
        connection: pool,
        lane: sendEmail,
        jobs: [
            { payload: { userId: 1 }, dedupeKey: undefined, delay: undefined },
            { payload: { userId: 2 }, dedupeKey: maybeKey },
        ],
    });
    // @ts-expect-error delay with runAt: still one or the other
    await sqlane.enqueue({ connection: pool, lane: cleanup, payload: {}, runAt: new Date(), delay: '1s' });
}

// A handler's forwardReply under exactOptionalPropertyTypes: never called
export async function exactOptionalForward(context: HandlerContext) {
    const next = defineLane<{ rows: number }>({ name: 'next' });
    const forward: ForwardReplyParams<typeof next> = { lane: next, payload: { rows: 1 }, runAt: new Date() };

    await context.forwardReply({ lane: next, payload: { rows: 2 }, delay: '1s', maxAttempts: 2 });
    await context.forwardReply(forward);
    // A setting set to undefined counts as absent
    await context.forwardReply({ lane: next, payload: { rows: 3 }, delay: undefined, maxAttempts: undefined });
}
