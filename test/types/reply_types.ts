// Type tests of replies and progress, as a TypeScript app writes them: checked by tsc (pnpm typecheck), never run.
import mysql from 'mysql2/promise';
import { expectTypeOf } from 'vitest';
import { createSqlane, defineHandler, defineLane } from '@sqlane/core';
import type {
    EnqueueSettings,
    JobSettings,
    EnqueueResult,
    ForwardedReply,
    Handler,
    HandlerContext,
    HandlerPayload,
    HandlerResult,
    HandlerReturn,
    JobError,
    JobFilter,
    JobRecord,
    JobScope,
    JsonValue,
    LaneDefinition,
    ReplyPayload,
    ReplyResult,
} from '@sqlane/core';
import { mysql2Adapter } from '@sqlane/core/adapter-mysql2';

type A = { a: number };
type B = { b: string };
type Target = { pdfUrl: string };

// A handler written apart: Handler<P, R>
const typedHandler: Handler<{ invoiceId: string }, Target> = async () => ({ pdfUrl: 'x' });

/** The type tests: never called. */
export async function replyTypes() {
    const pool = mysql.createPool({});
    const sqlane = createSqlane({ adapter: mysql2Adapter(pool, { dialect: 'mysql' }) });

    // ---- Lanes: R inferred from defineLane<P, R>
    const renderInvoice = defineLane<{ invoiceId: string }, Target>({ name: 'billing.render_invoice' });
    const untyped = defineLane<{ invoiceId: string }>({ name: 'svc.untyped' });
    const voidLane = defineLane<{ to: string }, void>({ name: 'svc.void' });
    const svcA = defineLane<{ x: number }, A>({ name: 'svc.a' });
    const svcB = defineLane<{ x: number }, B>({ name: 'svc.b' });
    const svcAB = defineLane<{ x: number }, A | B>({ name: 'svc.ab' });
    const svcAOrNull = defineLane<{ x: number }, A | null>({ name: 'svc.a_or_null' });

    expectTypeOf<HandlerResult<typeof renderInvoice>>().toEqualTypeOf<Target>();
    expectTypeOf<HandlerResult<typeof untyped>>().toBeUnknown();
    expectTypeOf<HandlerResult<typeof voidLane>>().toEqualTypeOf<void>();
    expectTypeOf<HandlerResult<'billing.render_invoice'>>().toBeUnknown();
    expectTypeOf<HandlerPayload<typeof renderInvoice>>().toEqualTypeOf<{ invoiceId: string }>();
    // A definition with R is still a LaneDefinition, as failure lane too
    expectTypeOf(renderInvoice).toMatchTypeOf<LaneDefinition>();
    defineLane({ name: 'with_failure_lane', failureLane: renderInvoice });

    // ---- Reply lanes of the client
    const invoiceRendered = defineLane<ReplyPayload<Target, { orderId: number }>>({ name: 'shop.invoice_rendered' });
    const nullCorrelation = defineLane<ReplyPayload<Target>>({ name: 'shop.null_correlation' });
    const optionalCorrelation = defineLane<ReplyPayload<Target, { orderId: number } | null>>({ name: 'shop.optional' });
    const wrongResult = defineLane<ReplyPayload<{ other: number }, { orderId: number }>>({ name: 'shop.wrong' });
    const untypedReply = defineLane({ name: 'shop.untyped' });
    const replyVoid = defineLane<ReplyPayload<void>>({ name: 'shop.void' });
    const replyNull = defineLane<ReplyPayload<null>>({ name: 'shop.null' });
    const replyUndefined = defineLane<ReplyPayload<undefined>>({ name: 'shop.undefined' });
    const replyA = defineLane<ReplyPayload<A, { id: number }>>({ name: 'shop.a' });
    const replyAB = defineLane<ReplyPayload<A | B, { id: number }>>({ name: 'shop.ab' });
    const replyDate = defineLane<ReplyPayload<A, { at: Date }>>({ name: 'shop.date' });
    const plain = defineLane<{ x: number }>({ name: 'shop.plain' });

    // ---- enqueueMany with a lane on each job: the reply lane and its correlation checked per job
    await sqlane.enqueueMany({ connection: pool, jobs: [
        { lane: renderInvoice, payload: { invoiceId: 's' }, replyTo: { lane: invoiceRendered, correlation: { orderId: 1 } } },
        { lane: plain, payload: { x: 1 } },
    ] });
    // @ts-expect-error orderId is a number
    await sqlane.enqueueMany({ connection: pool, jobs: [{ lane: plain, payload: { x: 1 } }, { lane: renderInvoice, payload: { invoiceId: 's' }, replyTo: { lane: invoiceRendered, correlation: { orderId: 'x' } } }] });
    // @ts-expect-error the reply lane's result is not the lane's
    await sqlane.enqueueMany({ connection: pool, jobs: [{ lane: plain, payload: { x: 1 } }, { lane: renderInvoice, payload: { invoiceId: 's' }, replyTo: { lane: wrongResult, correlation: { orderId: 1 } } }] });

    // ---- enqueue: Correlation required
    await sqlane.enqueue({
        connection: pool,
        lane: renderInvoice,
        payload: { invoiceId: 's' },
        dedupeKey: 'shop:1',
        replyTo: { lane: invoiceRendered, correlation: { orderId: 1 } },
    });
    // @ts-expect-error the correlation is required: its type is not nullable
    await sqlane.enqueue({ connection: pool, lane: renderInvoice, payload: { invoiceId: 's' }, replyTo: { lane: invoiceRendered } });
    // @ts-expect-error orderId is a number
    await sqlane.enqueue({ connection: pool, lane: renderInvoice, payload: { invoiceId: 's' }, replyTo: { lane: invoiceRendered, correlation: { orderId: 'x' } } });

    // Correlation optional: null by default, or nullable
    await sqlane.enqueue({ connection: pool, lane: renderInvoice, payload: { invoiceId: 's' }, replyTo: { lane: nullCorrelation } });
    await sqlane.enqueue({ connection: pool, lane: renderInvoice, payload: { invoiceId: 's' }, replyTo: { lane: optionalCorrelation } });
    await sqlane.enqueue({
        connection: pool,
        lane: renderInvoice,
        payload: { invoiceId: 's' },
        replyTo: { lane: optionalCorrelation, correlation: { orderId: 1 } },
    });
    // No reply
    await sqlane.enqueue({ connection: pool, lane: renderInvoice, payload: { invoiceId: 's' }, replyTo: null });
    await sqlane.enqueue({ connection: pool, lane: renderInvoice, payload: { invoiceId: 's' }, delay: '5s' });

    // Correlation any (an untyped reply lane): any JSON, never a bigint or a Date
    interface Correlation { orderId: number; note?: string }
    const correlation = { orderId: 1 } as Correlation;

    await sqlane.enqueue({ connection: pool, lane: renderInvoice, payload: { invoiceId: 's' }, replyTo: { lane: untypedReply } });
    await sqlane.enqueue({ connection: pool, lane: renderInvoice, payload: { invoiceId: 's' }, replyTo: { lane: untypedReply, correlation: { a: [1] } } });
    await sqlane.enqueue({ connection: pool, lane: renderInvoice, payload: { invoiceId: 's' }, replyTo: { lane: untypedReply, correlation } });
    // @ts-expect-error a bigint is not JSON
    await sqlane.enqueue({ connection: pool, lane: renderInvoice, payload: { invoiceId: 's' }, replyTo: { lane: untypedReply, correlation: 1n } });
    // @ts-expect-error a Date is not JSON
    await sqlane.enqueue({ connection: pool, lane: renderInvoice, payload: { invoiceId: 's' }, replyTo: { lane: untypedReply, correlation: { at: new Date() } } });
    // A typed Correlation that is not JSON: the lane compiles, no enqueue can use it
    await sqlane.enqueue({
        connection: pool,
        lane: svcA,
        payload: { x: 1 },
        // @ts-expect-error a Date is not JSON
        replyTo: { lane: replyDate, correlation: { at: new Date() } },
    });

    // ---- enqueue: R of the reply lane must match R of the job's lane
    // @ts-expect-error the reply lane's R is not the lane's R
    await sqlane.enqueue({ connection: pool, lane: renderInvoice, payload: { invoiceId: 's' }, replyTo: { lane: wrongResult, correlation: { orderId: 1 } } });
    // @ts-expect-error a lane without R accepts no typed reply lane
    await sqlane.enqueue({ connection: pool, lane: untyped, payload: { invoiceId: 's' }, replyTo: { lane: invoiceRendered, correlation: { orderId: 1 } } });
    // A lane without R accepts an untyped reply lane
    await sqlane.enqueue({ connection: pool, lane: untyped, payload: { invoiceId: 's' }, replyTo: { lane: untypedReply, correlation: 1 } });
    // @ts-expect-error a lane that is not a reply lane
    await sqlane.enqueue({ connection: pool, lane: renderInvoice, payload: { invoiceId: 's' }, replyTo: { lane: plain } });
    // One reply lane for two services: a union R
    await sqlane.enqueue({
        connection: pool,
        lane: svcA,
        payload: { x: 1 },
        replyTo: { lane: replyAB, correlation: { id: 1 } },
    });
    await sqlane.enqueue({
        connection: pool,
        lane: svcB,
        payload: { x: 1 },
        replyTo: { lane: replyAB, correlation: { id: 1 } },
    });
    await sqlane.enqueue({
        connection: pool,
        lane: svcAB,
        payload: { x: 1 },
        // @ts-expect-error a reply lane narrower than the lane's R
        replyTo: { lane: replyA, correlation: { id: 1 } },
    });
    // R = void: a reply lane of void, null or undefined; no typed result
    await sqlane.enqueue({ connection: pool, lane: voidLane, payload: { to: 'a' }, replyTo: { lane: replyVoid } });
    await sqlane.enqueue({ connection: pool, lane: voidLane, payload: { to: 'a' }, replyTo: { lane: replyNull } });
    await sqlane.enqueue({ connection: pool, lane: voidLane, payload: { to: 'a' }, replyTo: { lane: replyUndefined } });
    // @ts-expect-error a void lane has no result for a typed reply lane
    await sqlane.enqueue({ connection: pool, lane: voidLane, payload: { to: 'a' }, replyTo: { lane: replyA, correlation: { id: 1 } } });

    // ---- The bare EnqueueSettings accepts any typed replyTo; inline settings are checked
    const bare: EnqueueSettings = { replyTo: { lane: wrongResult, correlation: { orderId: 1 } } };

    await sqlane.enqueue({ connection: pool, lane: renderInvoice, payload: { invoiceId: 's' }, ...bare });

    const withoutReply: JobSettings & { dedupeKey?: string } = { dedupeKey: 'a', delay: '1s' };

    await sqlane.enqueue({ connection: pool, lane: renderInvoice, payload: { invoiceId: 's' }, ...withoutReply });
    // @ts-expect-error delay or runAt, not both
    const both: EnqueueSettings = { delay: '1s', runAt: new Date() };

    // ---- enqueueMany: items with and without replyTo; one reply lane type per call
    await sqlane.enqueueMany({
        connection: pool,
        lane: renderInvoice,
        jobs: [
            { payload: { invoiceId: 'a' }, replyTo: { lane: invoiceRendered, correlation: { orderId: 1 } } },
            { payload: { invoiceId: 'b' } },
            { payload: { invoiceId: 'c' }, dedupeKey: 'c' },
        ],
    });
    await sqlane.enqueueMany({
        connection: pool,
        lane: renderInvoice,
        jobs: [
            { payload: { invoiceId: 'a' }, replyTo: { lane: untypedReply, correlation: { id: 1 } } },
            { payload: { invoiceId: 'b' }, replyTo: { lane: untypedReply, correlation: { id: 2, note: 'x' } } },
            { payload: { invoiceId: 'c' } },
        ],
    });
    await sqlane.enqueueMany({
        connection: pool,
        lane: renderInvoice,
        jobs: [
            {
                payload: { invoiceId: 'a' },
                // @ts-expect-error orderId is a number
                replyTo: { lane: invoiceRendered, correlation: { orderId: 'x' } },
            },
        ],
    });
    await sqlane.enqueueMany({
        connection: pool,
        lane: renderInvoice,
        jobs: [
            {
                payload: { invoiceId: 'a' },
                // @ts-expect-error the reply lane's R is not the lane's R
                replyTo: { lane: wrongResult, correlation: { orderId: 1 } },
            },
        ],
    });
    await sqlane.enqueueMany({
        connection: pool,
        lane: renderInvoice,
        jobs: [
            {
                payload: { invoiceId: 'a' },
                // @ts-expect-error a bigint is not JSON
                replyTo: { lane: untypedReply, correlation: 1n },
            },
        ],
    });
    // Two reply lanes of different Correlation: one call per reply lane type
    await sqlane.enqueueMany({
        connection: pool,
        lane: svcA,
        jobs: [
            { payload: { x: 1 }, replyTo: { lane: replyA, correlation: { id: 1 } } },
            {
                payload: { x: 1 },
                // @ts-expect-error the first item's reply lane fixes Correlation
                replyTo: { lane: replyDate, correlation: { at: new Date() } },
            },
        ],
    });

    // ---- Handlers: HandlerReturn
    defineHandler({ lane: renderInvoice, handler: async () => ({ pdfUrl: 'x' }) });
    defineHandler({ lane: renderInvoice, handler: () => ({ pdfUrl: 'x' }) });
    // @ts-expect-error pdfUrl is a string
    defineHandler({ lane: renderInvoice, handler: async () => ({ pdfUrl: 1 }) });
    // @ts-expect-error a lane with R returns it
    defineHandler({ lane: renderInvoice, handler: async () => {} });
    // R = void: returns nothing
    defineHandler({ lane: voidLane, handler: async () => {} });
    defineHandler({ lane: voidLane, handler: () => undefined });
    // @ts-expect-error a void lane returns nothing
    defineHandler({ lane: voidLane, handler: async () => ({ a: 1 }) });
    // A lane without R: any value, as today
    defineHandler({ lane: untyped, handler: async () => new Date() });
    defineHandler({ lane: untyped, handler: () => 1n });
    // R = X | null: return null for "nothing"
    defineHandler({ lane: svcAOrNull, handler: async () => null });
    defineHandler({ lane: svcAOrNull, handler: async () => ({ a: 1 }) });
    // A union R
    defineHandler({ lane: svcAB, handler: async ({ payload }) => (payload.x > 0 ? { a: 1 } : { b: 'x' }) });
    // @ts-expect-error a Date is not JSON
    defineHandler({ lane: defineLane<{}, { at: Date }>({ name: 'svc.date' }), handler: async () => ({ at: new Date() }) });

    expectTypeOf<HandlerReturn<unknown>>().toBeUnknown();
    expectTypeOf<HandlerReturn<any>>().toBeUnknown();
    expectTypeOf<HandlerReturn<void>>().toEqualTypeOf<void | ForwardedReply<void>>();
    expectTypeOf<HandlerReturn<undefined>>().toEqualTypeOf<void | ForwardedReply<undefined>>();
    expectTypeOf<HandlerReturn<A | null>>().toEqualTypeOf<{ a: number } | null | ForwardedReply<A | null>>();

    // ---- The context: setProgress
    defineHandler({
        lane: renderInvoice,
        handler: ({ setProgress }) => {
            setProgress({ percent: 50 });
            setProgress('half');
            // @ts-expect-error a Date is not JSON
            setProgress(new Date());
            // @ts-expect-error a bigint is not JSON
            setProgress({ done: 1n });

            return { pdfUrl: 'x' };
        },
    });

    // ---- forwardReply: the next lane's R must be this lane's R
    const loadRows = defineLane<{ rows: string[] }, Target>({ name: 'import.load_rows' });
    const otherResult = defineLane<{ rows: string[] }, { other: string }>({ name: 'import.other' });
    const untypedNext = defineLane<{ rows: string[] }>({ name: 'import.untyped' });
    const anyNext = defineLane<{ rows: string[] }, any>({ name: 'import.any' });

    defineHandler({
        lane: renderInvoice,
        handler: async ({ forwardReply }) => forwardReply({ lane: loadRows, payload: { rows: [] } }),
    });
    defineHandler({
        lane: renderInvoice,
        handler: async ({ forwardReply }) => {
            const forwarded = await forwardReply({ lane: loadRows, payload: { rows: [] }, delay: '1s', maxAttempts: 2 });

            expectTypeOf(forwarded).toEqualTypeOf<ForwardedReply<Target>>();
            expectTypeOf(forwarded.nextJob).toEqualTypeOf<EnqueueResult>();

            return forwarded;
        },
    });
    defineHandler({
        lane: renderInvoice,
        handler: async ({ forwardReply }) => forwardReply({
            // @ts-expect-error the next lane's R is not this lane's R
            lane: otherResult,
            payload: { rows: [] },
        }),
    });
    defineHandler({
        lane: renderInvoice,
        handler: async ({ forwardReply }) => forwardReply({
            // @ts-expect-error a next lane without R
            lane: untypedNext,
            payload: { rows: [] },
        }),
    });
    defineHandler({
        lane: renderInvoice,
        handler: async ({ forwardReply }) => forwardReply({ lane: anyNext, payload: { rows: [] } }),
    });
    defineHandler({
        lane: renderInvoice,
        // @ts-expect-error rows is a list
        handler: async ({ forwardReply }) => forwardReply({ lane: loadRows, payload: { rows: 1 } }),
    });
    defineHandler({
        lane: svcA,
        // @ts-expect-error a wider next R
        handler: async ({ forwardReply }) => forwardReply({ lane: svcAB, payload: { x: 1 } }),
    });
    defineHandler({
        lane: svcAB,
        handler: async ({ forwardReply }) => forwardReply({ lane: svcA, payload: { x: 1 } }),
    });
    defineHandler({
        lane: voidLane,
        handler: async ({ forwardReply }) => forwardReply({
            lane: defineLane<{}, void>({ name: 'svc.void2' }),
            payload: {},
        }),
    });
    // A lane without R forwards to any lane
    defineHandler({
        lane: untyped,
        handler: async ({ forwardReply }) => forwardReply({ lane: loadRows, payload: { rows: [] } }),
    });
    defineHandler({
        lane: renderInvoice,
        handler: async ({ forwardReply }) => {
            // @ts-expect-error no dedupeKey: the forward derives its own
            await forwardReply({ lane: loadRows, payload: { rows: [] }, dedupeKey: 'a' });
            // @ts-expect-error no replyTo: the address moves
            await forwardReply({ lane: loadRows, payload: { rows: [] }, replyTo: null });
            // @ts-expect-error no connection: the forward never joins a transaction
            await forwardReply({ lane: loadRows, payload: { rows: [] }, connection: pool });

            return { pdfUrl: 'x' };
        },
    });

    const forwardOptions: JobSettings = { runAt: new Date() };
    // @ts-expect-error delay or runAt, not both
    const forwardBoth: JobSettings = { delay: '1s', runAt: new Date() };

    // A ForwardedReply of another R is refused
    const forwardedB = {} as ForwardedReply<B>;

    // @ts-expect-error a ForwardedReply of another R
    defineHandler({ lane: svcA, handler: async () => forwardedB });
    // @ts-expect-error only forwardReply() creates one
    const madeByHand: ForwardedReply<A> = { nextJob: { id: 'a', created: true } };

    // ---- A handler written apart: Handler<P, R>; the bare Handler<P> still accepts it
    const bareHandler: Handler<{ invoiceId: string }> = typedHandler;

    defineHandler({ lane: renderInvoice, handler: typedHandler });
    // A bare handler, R any: unchecked, as for a wrapper's handler
    defineHandler({ lane: renderInvoice, handler: bareHandler });
    defineHandler({ lane: untyped, handler: bareHandler });
    defineHandler({
        lane: renderInvoice,
        // @ts-expect-error a handler of another R
        handler: ((async () => ({ other: 1 })) as Handler<{ invoiceId: string }, { other: number }>),
    });
    expectTypeOf<HandlerContext<{ invoiceId: string }, Target>['payload']>().toEqualTypeOf<{ invoiceId: string }>();

    // ---- The reply handler: shared fields, then a switch on outcome
    defineHandler({
        lane: invoiceRendered,
        handler: async ({ payload }) => {
            expectTypeOf(payload.correlation).toEqualTypeOf<{ orderId: number }>();
            expectTypeOf(payload.requestJob).toEqualTypeOf<{ id: string; lane: string }>();
            expectTypeOf(payload.replyNumber).toBeNumber();

            switch (payload.outcome) {
                case 'result':
                    expectTypeOf(payload.result).toEqualTypeOf<Target>();
                    break;
                case 'error':
                    expectTypeOf(payload.error).toEqualTypeOf<JobError>();
                    expectTypeOf(payload.error.details).toEqualTypeOf<JsonValue | undefined>();
                    break;
                default:
                    expectTypeOf(payload).toBeNever();
            }
        },
    });
    defineHandler({
        lane: untypedReply,
        handler: ({ payload }) => {
            expectTypeOf(payload).toBeAny();
        },
    });

    // ReplyResult: null for nothing, any for untyped, never undefined
    expectTypeOf<ReplyResult<void>>().toEqualTypeOf<null>();
    expectTypeOf<ReplyResult<undefined>>().toEqualTypeOf<null>();
    expectTypeOf<ReplyResult<any>>().toBeAny();
    expectTypeOf<ReplyResult<A | null>>().toEqualTypeOf<A | null>();
    expectTypeOf<ReplyResult<A | undefined>>().toEqualTypeOf<A>();
    expectTypeOf<ReplyPayload['correlation']>().toEqualTypeOf<null>();
    // R = X | undefined refuses a bare return: declare X | null
    // @ts-expect-error a bare return on R = A | undefined
    defineHandler({ lane: defineLane<{}, A | undefined>({ name: 'svc.a_or_undefined' }), handler: async () => {} });

    // ---- Reading jobs: replyTo and progress
    const read = await sqlane.jobs.get({ jobId: 'billing.render_invoice:shop:1' });

    if (read?.replyTo) {
        expectTypeOf(read.replyTo.type).toEqualTypeOf<'lane'>();
        expectTypeOf(read.replyTo.correlation).toEqualTypeOf<JsonValue>();
        expectTypeOf(read.replyTo.requestJob).toEqualTypeOf<{ id: string; lane: string }>();
        expectTypeOf(read.replyTo.forwardedToJobId).toEqualTypeOf<string | null>();
        expectTypeOf(read.replyTo.lastReplyJobId).toEqualTypeOf<string | null>();
    }

    expectTypeOf<JobRecord['progress']>().toEqualTypeOf<{ value: JsonValue; updatedAt: Date } | null>();

    // ---- The replyLane filter: with a lane, or across lanes (payloads any)
    const byLane = await sqlane.jobs.list({
        filter: { lane: renderInvoice, replyLane: invoiceRendered },
        includePayload: true,
    });

    expectTypeOf(byLane.jobs[0].payload).toEqualTypeOf<{ invoiceId: string } | undefined>();

    const byReplyLane = await sqlane.jobs.list({ filter: { replyLane: invoiceRendered, status: 'running' } });

    expectTypeOf(byReplyLane.jobs[0].payload).toBeAny();
    await sqlane.jobs.list({ filter: { replyLane: 'shop.invoice_rendered' } });
    // @ts-expect-error a lane or a reply lane
    await sqlane.jobs.list({ filter: {} });
    // @ts-expect-error a lane or a reply lane, with a status too
    await sqlane.jobs.list({ filter: { status: 'running' } });

    const filter: JobFilter = { replyLane: invoiceRendered };

    await sqlane.jobs.cancel({ connection: pool, matching: { replyLane: invoiceRendered } });
    await sqlane.jobs.remove({
        connection: pool,
        matching: { lane: renderInvoice, replyLane: 'shop.invoice_rendered', status: 'pending' },
    });
    await sqlane.jobs.retry({ mode: 'batches', matching: { replyLane: invoiceRendered }, budget: 'one_more' });
    await sqlane.jobs.rerun({ connection: pool, matching: filter });
    // @ts-expect-error jobIds with a reply lane in matching: ids or matching, not both
    await sqlane.jobs.cancel({ connection: pool, jobIds: ['a'], matching: { replyLane: invoiceRendered } });

    const scope: JobScope = { replyLane: invoiceRendered, lane: undefined };

    await sqlane.jobs.cancel({ connection: pool, matching: scope });

    // ---- The instance options
    createSqlane({ adapter: mysql2Adapter(pool, { dialect: 'mysql' }), progressInterval: '1s', maxProgressBytes: 1024 });
    // @ts-expect-error maxProgressBytes is a number
    createSqlane({ adapter: mysql2Adapter(pool, { dialect: 'mysql' }), maxProgressBytes: '1kb' });

    void [both, forwardOptions, forwardBoth, madeByHand];
}

// ---- Handlers built or wrapped by hand

// A hand-built handler context needs setProgress and forwardReply; with them it compiles
export async function contextByHand(lane: LaneDefinition<{ id: string }>) {
    const handler = defineHandler({ lane, handler: () => {} });
    const job = {} as HandlerContext['job'];
    const signal = new AbortController().signal;

    // @ts-expect-error setProgress and forwardReply are missing
    await handler.handler({ payload: { id: 'a' }, job, signal });
    await handler.handler({
        payload: { id: 'a' },
        job,
        signal,
        setProgress: () => {},
        forwardReply: async () => { throw new Error('not in this test'); },
    });
}

// A generic wrapper with a handler of its own fails; fn typed Handler<HandlerPayload<J>> and passed on compiles
export function wrappers<J extends LaneDefinition>(lane: J, fn: Handler<HandlerPayload<J>>) {
    defineHandler({
        lane,
        // @ts-expect-error HandlerReturn<HandlerResult<J>> stays deferred for a generic J
        handler: async (context) => {
            await fn(context);
        },
    });
    defineHandler({ lane, handler: fn });
}

// The other way out: the lane typed LaneDefinition<P> instead of a generic J
export function wrapperOfPayload<P>(lane: LaneDefinition<P>, fn: Handler<HandlerPayload<LaneDefinition<P>>>) {
    defineHandler({
        lane,
        handler: async (context) => {
            await fn(context);
        },
    });
}
