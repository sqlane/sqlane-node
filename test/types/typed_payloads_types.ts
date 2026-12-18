// Type tests of declared payloads, as a TypeScript app writes them: checked by tsc (pnpm typecheck), never run.
import mysql from 'mysql2/promise';
import { expectTypeOf } from 'vitest';
import {
    createRunner,
    createSqlane,
    defineConcurrencyLimit,
    defineHandler,
    defineLane,
    defineRateLimit,
    defineSchedule,
} from '@sqlane/core';
import type {
    EnqueueManyLaneJob,
    EnqueueResult,
    Handler,
    HandlerPayload,
    HandlerResult,
    LaneHandler,
    RunnerLaneStatus,
    Mount,
    Runner,
    RunnerOptions,
    ScheduleDefinition,
    ScheduleOptions,
    RunnerScheduleStatus,
} from '@sqlane/core';
import { mysql2Adapter } from '@sqlane/core/adapter-mysql2';

type Report = { reportId: string; pages?: number };

// A handler written apart
const handler: Handler<Report> = ({ payload }) => payload.reportId;
// A handler written apart for a lane with R
const countPages: Handler<Report, { pages: number }> = async () => ({ pages: 1 });

/** The type tests: never called. */
export async function typedPayloadsTypes() {
    const pool = mysql.createPool({});
    const sqlane = createSqlane({ adapter: mysql2Adapter(pool, { dialect: 'mysql' }) });
    const reportLimit = defineConcurrencyLimit({ name: 'report', max: 1 });
    const buildReport = defineLane<Report>({
        name: 'build_report',
        globalConcurrencyLimits: ({ payload: report }) => [reportLimit.key(report.reportId)],
        timeout: '1m',
    });

    await sqlane.enqueue({ connection: pool, lane: buildReport, payload: { reportId: 'r1' } });
    await sqlane.enqueueMany({ connection: pool, lane: buildReport, jobs: [{ payload: { reportId: 'r1', pages: 2 } }] });
    // enqueueMany with a lane on each job: each payload checked against its own lane
    const sendEmail = defineLane<{ userId: number }>({ name: 'send_email' });
    const untypedLane = defineLane({ name: 'untyped' });

    expectTypeOf(await sqlane.enqueueMany({ connection: pool, jobs: [
        { lane: buildReport, payload: { reportId: 'r1' }, dedupeKey: 'r1' },
        { lane: sendEmail, payload: { userId: 1 }, delay: '1m' },
        { lane: untypedLane, payload: { any: ['json'] } },
    ] })).toEqualTypeOf<EnqueueResult[]>();
    await sqlane.enqueueMany({ connection: pool, jobs: [
        ...['r1', 'r2'].map(reportId => ({ lane: buildReport, payload: { reportId } })),
        ...[1, 2].map(userId => ({ lane: sendEmail, payload: { userId } })),
    ] });
    const prebuilt: EnqueueManyLaneJob<typeof sendEmail> = { lane: sendEmail, payload: { userId: 2 } };
    const mixedJobs: (EnqueueManyLaneJob<typeof sendEmail> | EnqueueManyLaneJob<typeof buildReport>)[] = [prebuilt];

    await sqlane.enqueueMany({ connection: pool, jobs: mixedJobs });
    await sqlane.enqueueMany({ connection: pool, jobs: [] });
    // A bad job of the form with a lane on each job: "No overload matches this call", at each job written inline
    const report1 = { lane: buildReport, payload: { reportId: 'r1' } };

    // @ts-expect-error the payload of send_email: userId is a number
    await sqlane.enqueueMany({ connection: pool, jobs: [report1, { lane: sendEmail, payload: { userId: 'x' } }] });
    // @ts-expect-error the payload of build_report: reportId is required
    await sqlane.enqueueMany({ connection: pool, jobs: [prebuilt, { lane: buildReport, payload: { userId: 1 } }] });
    await sqlane.enqueueMany({
        connection: pool,
        lane: sendEmail,
        // @ts-expect-error a lane at the top and on a job
        jobs: [{ lane: sendEmail, payload: { userId: 1 } }],
    });
    // @ts-expect-error a job without a lane, and none at the top
    await sqlane.enqueueMany({ connection: pool, jobs: [{ payload: { userId: 1 } }] });
    // @ts-expect-error a lane name, not a definition
    await sqlane.enqueueMany({ connection: pool, jobs: [{ lane: 'send_email', payload: { userId: 1 } }] });
    // @ts-expect-error a payload that is not JSON on an untyped lane
    await sqlane.enqueueMany({ connection: pool, jobs: [{ lane: untypedLane, payload: { at: new Date() } }] });
    // @ts-expect-error reportId is required
    await sqlane.enqueue({ connection: pool, lane: buildReport, payload: { pages: 2 } });
    // @ts-expect-error pages is a number
    await sqlane.enqueue({ connection: pool, lane: buildReport, payload: { reportId: 'r1', pages: '2' } });

    defineHandler({
        lane: buildReport,
        handler: ({ payload }) => {
            expectTypeOf(payload).toEqualTypeOf<Report>();
        },
    });

    defineHandler({ lane: buildReport, handler });

    // A typed definition as a failure lane
    defineLane({ name: 'with_failure_lane', failureLane: buildReport });
    // @ts-expect-error a failure lane is a definition, not a name
    defineLane({ name: 'with_failure_name', failureLane: 'build_report' });

    defineLane<Report>({
        name: 'a',
        // @ts-expect-error the payload of globalConcurrencyLimits is a Report
        globalConcurrencyLimits: ({ payload }: { payload: { id: number } }) => [reportLimit.key(payload.id)],
        timeout: '1m',
    });

    const reportApi = defineRateLimit({ name: 'report_api', max: 10, per: '1s' });

    defineLane<Report>({
        name: 'b',
        globalRateLimits: ({ payload: report }) => [reportApi.key(report.reportId, { cost: 1 })],
    });
    defineLane<Report>({
        name: 'c',
        // @ts-expect-error the payload of globalRateLimits is a Report
        globalRateLimits: ({ payload }: { payload: { id: number } }) => [reportApi.key(payload.id)],
    });

    // Without a type argument: as before, any JSON
    const untyped = defineLane({ name: 'untyped' });

    await sqlane.enqueue({ connection: pool, lane: untyped, payload: { anything: [1, 'a'] } });
    defineHandler({
        lane: untyped,
        handler: ({ payload }) => {
            expectTypeOf(payload).toBeAny();
        },
    });

    // sqlane.jobs: a definition types the payload of a list; a name gives any; get takes the type unchecked
    const typedPage = await sqlane.jobs.list({ filter: { lane: buildReport }, includePayload: true });

    expectTypeOf(typedPage.jobs[0].payload).toEqualTypeOf<Report | undefined>();

    const namedPage = await sqlane.jobs.list({ filter: { lane: 'build_report' } });

    expectTypeOf(namedPage.jobs[0].payload).toBeAny();

    const read = await sqlane.jobs.get<Report>({ jobId: 'build_report:r1' });

    expectTypeOf(read?.payload).toEqualTypeOf<Report | undefined>();

    type Page = HandlerPayload<typeof buildReport>;

    // defineHandler: the payload typed by the lane; a lane name is not a lane
    const reportHandler = defineHandler({
        lane: buildReport,
        handler: ({ payload }) => {
            expectTypeOf(payload).toEqualTypeOf<Report>();
        },
        fairShareWeight: 2,
        localConcurrencyLimits: [reportLimit],
    });

    expectTypeOf(reportHandler).toEqualTypeOf<LaneHandler<Report>>();
    defineHandler({ lane: buildReport, handler });
    defineHandler({
        lane: untyped,
        handler: ({ payload }) => {
            expectTypeOf(payload).toBeAny();
        },
    });
    // @ts-expect-error a lane name is not a lane definition
    defineHandler({ lane: 'build_report', handler: () => {} });
    // @ts-expect-error the handler of a Report lane gets a Report
    defineHandler({ lane: buildReport, handler: ({ payload }: { payload: { id: number } }) => payload.id });
    // @ts-expect-error not an option of a handler
    defineHandler({ lane: buildReport, handler, maxAttempts: 3 });

    // defineSchedule: the key is required; the payload typed by the lane, and required with a type
    const daily = defineSchedule({
        lane: buildReport,
        key: 'daily',
        timing: { cron: '0 6 * * *', timeZone: 'Europe/Berlin' },
        payload: { reportId: 'r1' },
    });

    expectTypeOf(daily).toEqualTypeOf<ScheduleDefinition<Report>>();
    expectTypeOf(daily.key).toEqualTypeOf<string>();
    expectTypeOf(daily.payload).toEqualTypeOf<Report>();
    defineSchedule({ lane: untyped, key: 'tick', timing: { every: '1m' }, payload: {} });
    defineSchedule({ lane: untyped, key: 'tick', timing: { every: '1m' }, payload: { any: [1] } });
    // @ts-expect-error the key is required
    defineSchedule({ lane: untyped, timing: { every: '1m' }, payload: {} });
    // @ts-expect-error the payload of a Report lane is required
    defineSchedule({ lane: buildReport, key: 'a', timing: { every: '1m' } });
    // @ts-expect-error the payload is a Report
    defineSchedule({ lane: buildReport, key: 'a', timing: { every: '1m' }, payload: { pages: 2 } });
    // @ts-expect-error a lane name is not a lane definition
    defineSchedule({ lane: 'build_report', key: 'a', timing: { every: '1m' }, payload: {} });
    // @ts-expect-error cron or every, not both
    defineSchedule({ lane: untyped, key: 'a', timing: { every: '1m', cron: '* * * * *' }, payload: {} });
    // @ts-expect-error a payload that is not JSON
    defineSchedule({ lane: untyped, key: 'a', timing: { every: '1m' }, payload: { at: new Date() } });

    // Options built apart, in a variable of the exported type
    const weekly: ScheduleOptions<typeof buildReport, Report> = {
        lane: buildReport,
        key: 'weekly',
        timing: { cron: '0 6 * * 1' },
        payload: { reportId: 'w' },
    };
    const monthly: Omit<ScheduleOptions<typeof buildReport, Report>, 'lane'> = {
        key: 'monthly',
        timing: { cron: '0 6 1 * *' },
        payload: { reportId: 'm' },
    };

    defineSchedule(weekly);
    defineSchedule({ lane: buildReport, ...monthly });

    // The runner of this process
    const runnerOptions: RunnerOptions = { sqlane, localMaxConcurrency: 5 };
    const runner: Runner = createRunner(runnerOptions);
    const mount = runner.mount([reportHandler, daily, defineHandler({ lane: untyped, handler: () => {} })]);

    expectTypeOf(mount).toEqualTypeOf<Mount>();
    expectTypeOf(mount.unmount()).toBeVoid();
    expectTypeOf(runner.getLaneStatus({ lane: buildReport })).toEqualTypeOf<RunnerLaneStatus>();
    expectTypeOf(runner.getLaneStatus({ lane: 'build_report' })).toEqualTypeOf<RunnerLaneStatus>();
    expectTypeOf(runner.getScheduleStatus({ schedule: daily })).toEqualTypeOf<RunnerScheduleStatus>();
    // A schedule by its lane and key, the lane as a definition or a name
    expectTypeOf(runner.getScheduleStatus({ schedule: { lane: buildReport, key: 'daily' } }))
        .toEqualTypeOf<RunnerScheduleStatus>();
    expectTypeOf(runner.getScheduleStatus({ schedule: { lane: 'build_report', key: 'daily' } }))
        .toEqualTypeOf<RunnerScheduleStatus>();
    runner.pauseLocally({ lane: buildReport });
    runner.resumeLocally({ lane: 'build_report' });
    await runner.start();
    expectTypeOf(await runner.drain({ timeout: '1s' })).toEqualTypeOf<{ completed: number; retried: number; failed: number }>();
    await runner.close({ deadline: '5s' });
    // @ts-expect-error a lane definition is not a part: mount its handler
    runner.mount([buildReport]);
    // @ts-expect-error pollInterval is an option of the sqlane
    createRunner({ sqlane, pollInterval: '1s' });

    // The record of a schedule: the payload typed by its lane definition
    const record = await sqlane.schedules.get({ schedule: daily });

    expectTypeOf(record?.payload).toEqualTypeOf<Report | undefined>();

    expectTypeOf<Page>().toEqualTypeOf<Report>();

    // A definition without R: its handler returns anything, as before; with R, its handler returns R
    expectTypeOf<HandlerResult<typeof buildReport>>().toBeUnknown();
    defineHandler({ lane: buildReport, handler: () => new Date() });

    const counted = defineLane<Report, { pages: number }>({ name: 'counted' });

    expectTypeOf<HandlerResult<typeof counted>>().toEqualTypeOf<{ pages: number }>();
    expectTypeOf<HandlerPayload<typeof counted>>().toEqualTypeOf<Report>();
    defineHandler({ lane: counted, handler: ({ payload }) => ({ pages: payload.pages ?? 0 }) });
    // @ts-expect-error the handler of counted returns its pages
    defineHandler({ lane: counted, handler: () => {} });
    defineHandler({ lane: counted, handler: countPages });
    // Handler<P> is still the type of a handler of P: it accepts handlers of any R
    const bareHandler: Handler<Report> = countPages;

    void bareHandler;
}
