// Type tests of replies and progress, as a TypeScript app writes them: checked by tsc (pnpm typecheck), never run.
import mysql from 'mysql2/promise';
import { expectTypeOf } from 'vitest';
import { createSqlane, defineHandler, defineLane } from '@sqlane/core';
import type {
    EnqueueOptions,
    EnqueueOptionsWithoutReply,
    EnqueueResult,
    ForwardedReply,
    ForwardReplyOptions,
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

    // ---- enqueue: Correlation required
    await sqlane.enqueue(pool, renderInvoice, { invoiceId: 's' }, {
        dedupeKey: 'shop:1',
        replyTo: { lane: invoiceRendered, correlation: { orderId: 1 } },
    });
    // @ts-expect-error the correlation is required: its type is not nullable
    await sqlane.enqueue(pool, renderInvoice, { invoiceId: 's' }, { replyTo: { lane: invoiceRendered } });
    // @ts-expect-error orderId is a number
    await sqlane.enqueue(pool, renderInvoice, { invoiceId: 's' }, { replyTo: { lane: invoiceRendered, correlation: { orderId: 'x' } } });

    // Correlation optional: null by default, or nullable
    await sqlane.enqueue(pool, renderInvoice, { invoiceId: 's' }, { replyTo: { lane: nullCorrelation } });
    await sqlane.enqueue(pool, renderInvoice, { invoiceId: 's' }, { replyTo: { lane: optionalCorrelation } });
    await sqlane.enqueue(pool, renderInvoice, { invoiceId: 's' }, {
        replyTo: { lane: optionalCorrelation, correlation: { orderId: 1 } },
    });
    // No reply
    await sqlane.enqueue(pool, renderInvoice, { invoiceId: 's' }, { replyTo: null });
    await sqlane.enqueue(pool, renderInvoice, { invoiceId: 's' }, { delay: '5s' });

    // Correlation any (an untyped reply lane): any JSON, never a bigint or a Date
    interface Correlation { orderId: number; note?: string }
    const correlation = { orderId: 1 } as Correlation;

    await sqlane.enqueue(pool, renderInvoice, { invoiceId: 's' }, { replyTo: { lane: untypedReply } });
    await sqlane.enqueue(pool, renderInvoice, { invoiceId: 's' }, { replyTo: { lane: untypedReply, correlation: { a: [1] } } });
    await sqlane.enqueue(pool, renderInvoice, { invoiceId: 's' }, { replyTo: { lane: untypedReply, correlation } });
    // @ts-expect-error a bigint is not JSON
    await sqlane.enqueue(pool, renderInvoice, { invoiceId: 's' }, { replyTo: { lane: untypedReply, correlation: 1n } });
    // @ts-expect-error a Date is not JSON
    await sqlane.enqueue(pool, renderInvoice, { invoiceId: 's' }, { replyTo: { lane: untypedReply, correlation: { at: new Date() } } });
    // A typed Correlation that is not JSON: the lane compiles, no enqueue can use it
    // @ts-expect-error a Date is not JSON
    await sqlane.enqueue(pool, svcA, { x: 1 }, { replyTo: { lane: replyDate, correlation: { at: new Date() } } });

    // ---- enqueue: R of the reply lane must match R of the job's lane
    // @ts-expect-error the reply lane's R is not the lane's R
    await sqlane.enqueue(pool, renderInvoice, { invoiceId: 's' }, { replyTo: { lane: wrongResult, correlation: { orderId: 1 } } });
    // @ts-expect-error a lane without R accepts no typed reply lane
    await sqlane.enqueue(pool, untyped, { invoiceId: 's' }, { replyTo: { lane: invoiceRendered, correlation: { orderId: 1 } } });
    // A lane without R accepts an untyped reply lane
    await sqlane.enqueue(pool, untyped, { invoiceId: 's' }, { replyTo: { lane: untypedReply, correlation: 1 } });
    // @ts-expect-error a lane that is not a reply lane
    await sqlane.enqueue(pool, renderInvoice, { invoiceId: 's' }, { replyTo: { lane: plain } });
    // One reply lane for two services: a union R
    await sqlane.enqueue(pool, svcA, { x: 1 }, { replyTo: { lane: replyAB, correlation: { id: 1 } } });
    await sqlane.enqueue(pool, svcB, { x: 1 }, { replyTo: { lane: replyAB, correlation: { id: 1 } } });
    // @ts-expect-error a reply lane narrower than the lane's R
    await sqlane.enqueue(pool, svcAB, { x: 1 }, { replyTo: { lane: replyA, correlation: { id: 1 } } });
    // R = void: a reply lane of void, null or undefined; no typed result
    await sqlane.enqueue(pool, voidLane, { to: 'a' }, { replyTo: { lane: replyVoid } });
    await sqlane.enqueue(pool, voidLane, { to: 'a' }, { replyTo: { lane: replyNull } });
    await sqlane.enqueue(pool, voidLane, { to: 'a' }, { replyTo: { lane: replyUndefined } });
    // @ts-expect-error a void lane has no result for a typed reply lane
    await sqlane.enqueue(pool, voidLane, { to: 'a' }, { replyTo: { lane: replyA, correlation: { id: 1 } } });

    // ---- The bare EnqueueOptions accepts any typed replyTo; inline options are checked
    const bare: EnqueueOptions = { replyTo: { lane: wrongResult, correlation: { orderId: 1 } } };

    await sqlane.enqueue(pool, renderInvoice, { invoiceId: 's' }, bare);

    const withoutReply: EnqueueOptionsWithoutReply = { dedupeKey: 'a', delay: '1s' };

    await sqlane.enqueue(pool, renderInvoice, { invoiceId: 's' }, withoutReply);
    // @ts-expect-error delay or runAt, not both
    const both: EnqueueOptions = { delay: '1s', runAt: new Date() };

    // ---- enqueueMany: items with and without replyTo; one reply lane type per call
    await sqlane.enqueueMany(pool, renderInvoice, [
        { payload: { invoiceId: 'a' }, options: { replyTo: { lane: invoiceRendered, correlation: { orderId: 1 } } } },
        { payload: { invoiceId: 'b' } },
        { payload: { invoiceId: 'c' }, options: { dedupeKey: 'c' } },
    ]);
    await sqlane.enqueueMany(pool, renderInvoice, [
        { payload: { invoiceId: 'a' }, options: { replyTo: { lane: untypedReply, correlation: { id: 1 } } } },
        { payload: { invoiceId: 'b' }, options: { replyTo: { lane: untypedReply, correlation: { id: 2, note: 'x' } } } },
        { payload: { invoiceId: 'c' } },
    ]);
    await sqlane.enqueueMany(pool, renderInvoice, [
        // @ts-expect-error orderId is a number
        { payload: { invoiceId: 'a' }, options: { replyTo: { lane: invoiceRendered, correlation: { orderId: 'x' } } } },
    ]);
    await sqlane.enqueueMany(pool, renderInvoice, [
        // @ts-expect-error the reply lane's R is not the lane's R
        { payload: { invoiceId: 'a' }, options: { replyTo: { lane: wrongResult, correlation: { orderId: 1 } } } },
    ]);
    await sqlane.enqueueMany(pool, renderInvoice, [
        // @ts-expect-error a bigint is not JSON
        { payload: { invoiceId: 'a' }, options: { replyTo: { lane: untypedReply, correlation: 1n } } },
    ]);
    // Two reply lanes of different Correlation: one call per reply lane type
    await sqlane.enqueueMany(pool, svcA, [
        { payload: { x: 1 }, options: { replyTo: { lane: replyA, correlation: { id: 1 } } } },
        // @ts-expect-error the first item's reply lane fixes Correlation
        { payload: { x: 1 }, options: { replyTo: { lane: replyDate, correlation: { at: new Date() } } } },
    ]);

    // ---- Handlers: HandlerReturn
    defineHandler(renderInvoice, async () => ({ pdfUrl: 'x' }));
    defineHandler(renderInvoice, () => ({ pdfUrl: 'x' }));
    // @ts-expect-error pdfUrl is a string
    defineHandler(renderInvoice, async () => ({ pdfUrl: 1 }));
    // @ts-expect-error a lane with R returns it
    defineHandler(renderInvoice, async () => {});
    // R = void: returns nothing
    defineHandler(voidLane, async () => {});
    defineHandler(voidLane, () => undefined);
    // @ts-expect-error a void lane returns nothing
    defineHandler(voidLane, async () => ({ a: 1 }));
    // A lane without R: any value, as today
    defineHandler(untyped, async () => new Date());
    defineHandler(untyped, () => 1n);
    // R = X | null: return null for "nothing"
    defineHandler(svcAOrNull, async () => null);
    defineHandler(svcAOrNull, async () => ({ a: 1 }));
    // A union R
    defineHandler(svcAB, async ({ payload }) => (payload.x > 0 ? { a: 1 } : { b: 'x' }));
    // @ts-expect-error a Date is not JSON
    defineHandler(defineLane<{}, { at: Date }>({ name: 'svc.date' }), async () => ({ at: new Date() }));

    expectTypeOf<HandlerReturn<unknown>>().toBeUnknown();
    expectTypeOf<HandlerReturn<any>>().toBeUnknown();
    expectTypeOf<HandlerReturn<void>>().toEqualTypeOf<void | ForwardedReply<void>>();
    expectTypeOf<HandlerReturn<undefined>>().toEqualTypeOf<void | ForwardedReply<undefined>>();
    expectTypeOf<HandlerReturn<A | null>>().toEqualTypeOf<{ a: number } | null | ForwardedReply<A | null>>();

    // ---- The context: setProgress
    defineHandler(renderInvoice, ({ setProgress }) => {
        setProgress({ percent: 50 });
        setProgress('half');
        // @ts-expect-error a Date is not JSON
        setProgress(new Date());
        // @ts-expect-error a bigint is not JSON
        setProgress({ done: 1n });

        return { pdfUrl: 'x' };
    });

    // ---- forwardReply: the next lane's R must be this lane's R
    const loadRows = defineLane<{ rows: string[] }, Target>({ name: 'import.load_rows' });
    const otherResult = defineLane<{ rows: string[] }, { other: string }>({ name: 'import.other' });
    const untypedNext = defineLane<{ rows: string[] }>({ name: 'import.untyped' });
    const anyNext = defineLane<{ rows: string[] }, any>({ name: 'import.any' });

    defineHandler(renderInvoice, async ({ forwardReply }) => forwardReply(loadRows, { rows: [] }));
    defineHandler(renderInvoice, async ({ forwardReply }) => {
        const forwarded = await forwardReply(loadRows, { rows: [] }, { delay: '1s', maxAttempts: 2 });

        expectTypeOf(forwarded).toEqualTypeOf<ForwardedReply<Target>>();
        expectTypeOf(forwarded.nextJob).toEqualTypeOf<EnqueueResult>();

        return forwarded;
    });
    // @ts-expect-error the next lane's R is not this lane's R
    defineHandler(renderInvoice, async ({ forwardReply }) => forwardReply(otherResult, { rows: [] }));
    // @ts-expect-error a next lane without R
    defineHandler(renderInvoice, async ({ forwardReply }) => forwardReply(untypedNext, { rows: [] }));
    defineHandler(renderInvoice, async ({ forwardReply }) => forwardReply(anyNext, { rows: [] }));
    // @ts-expect-error rows is a list
    defineHandler(renderInvoice, async ({ forwardReply }) => forwardReply(loadRows, { rows: 1 }));
    // @ts-expect-error a wider next R
    defineHandler(svcA, async ({ forwardReply }) => forwardReply(svcAB, { x: 1 }));
    defineHandler(svcAB, async ({ forwardReply }) => forwardReply(svcA, { x: 1 }));
    defineHandler(voidLane, async ({ forwardReply }) => forwardReply(defineLane<{}, void>({ name: 'svc.void2' }), {}));
    // A lane without R forwards to any lane
    defineHandler(untyped, async ({ forwardReply }) => forwardReply(loadRows, { rows: [] }));
    defineHandler(renderInvoice, async ({ forwardReply }) => {
        // @ts-expect-error no dedupeKey: the forward derives its own
        await forwardReply(loadRows, { rows: [] }, { dedupeKey: 'a' });
        // @ts-expect-error no replyTo: the address moves
        await forwardReply(loadRows, { rows: [] }, { replyTo: null });
        // @ts-expect-error no connection: the forward never joins a transaction
        await forwardReply(loadRows, { rows: [] }, { connection: pool });

        return { pdfUrl: 'x' };
    });

    const forwardOptions: ForwardReplyOptions = { runAt: new Date() };
    // @ts-expect-error delay or runAt, not both
    const forwardBoth: ForwardReplyOptions = { delay: '1s', runAt: new Date() };

    // A ForwardedReply of another R is refused
    const forwardedB = {} as ForwardedReply<B>;

    // @ts-expect-error a ForwardedReply of another R
    defineHandler(svcA, async () => forwardedB);
    // @ts-expect-error only forwardReply() creates one
    const madeByHand: ForwardedReply<A> = { nextJob: { id: 'a', created: true } };

    // ---- A handler written apart: Handler<P, R>; the bare Handler<P> still accepts it
    const bareHandler: Handler<{ invoiceId: string }> = typedHandler;

    defineHandler(renderInvoice, typedHandler);
    // A bare handler, R any: unchecked, as for a wrapper's handler
    defineHandler(renderInvoice, bareHandler);
    defineHandler(untyped, bareHandler);
    // @ts-expect-error a handler of another R
    defineHandler(renderInvoice, ((async () => ({ other: 1 })) as Handler<{ invoiceId: string }, { other: number }>));
    expectTypeOf<HandlerContext<{ invoiceId: string }, Target>['payload']>().toEqualTypeOf<{ invoiceId: string }>();

    // ---- The reply handler: shared fields, then a switch on outcome
    defineHandler(invoiceRendered, async ({ payload }) => {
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
    });
    defineHandler(untypedReply, ({ payload }) => {
        expectTypeOf(payload).toBeAny();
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
    defineHandler(defineLane<{}, A | undefined>({ name: 'svc.a_or_undefined' }), async () => {});

    // ---- Reading jobs: replyTo and progress
    const read = await sqlane.jobs.get('billing.render_invoice:shop:1');

    if (read?.replyTo) {
        expectTypeOf(read.replyTo.type).toEqualTypeOf<'lane'>();
        expectTypeOf(read.replyTo.correlation).toEqualTypeOf<JsonValue>();
        expectTypeOf(read.replyTo.requestJob).toEqualTypeOf<{ id: string; lane: string }>();
        expectTypeOf(read.replyTo.forwardedToJobId).toEqualTypeOf<string | null>();
        expectTypeOf(read.replyTo.lastReplyJobId).toEqualTypeOf<string | null>();
    }

    expectTypeOf<JobRecord['progress']>().toEqualTypeOf<{ value: JsonValue; updatedAt: Date } | null>();

    // ---- The replyLane filter: with a lane, or across lanes (payloads any)
    const byLane = await sqlane.jobs.list(
        { lane: renderInvoice, replyLane: invoiceRendered },
        { includePayload: true },
    );

    expectTypeOf(byLane.jobs[0].payload).toEqualTypeOf<{ invoiceId: string } | undefined>();

    const byReplyLane = await sqlane.jobs.list({ replyLane: invoiceRendered, status: 'running' });

    expectTypeOf(byReplyLane.jobs[0].payload).toBeAny();
    await sqlane.jobs.list({ replyLane: 'shop.invoice_rendered' });
    // @ts-expect-error a lane or a reply lane
    await sqlane.jobs.list({});
    // @ts-expect-error a lane or a reply lane, with a status too
    await sqlane.jobs.list({ status: 'running' });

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

// ---- The two TypeScript breaks of 11.0, as docs/migrations/11.md lists them

// A context built by hand lacks setProgress and forwardReply; with them it compiles
export async function contextByHand(lane: LaneDefinition<{ id: string }>) {
    const handler = defineHandler(lane, () => {});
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
    // @ts-expect-error HandlerReturn<HandlerResult<J>> stays deferred for a generic J
    defineHandler(lane, async (context) => {
        await fn(context);
    });
    defineHandler(lane, fn);
}

// The other way out: the lane typed LaneDefinition<P> instead of a generic J
export function wrapperOfPayload<P>(lane: LaneDefinition<P>, fn: Handler<HandlerPayload<LaneDefinition<P>>>) {
    defineHandler(lane, async (context) => {
        await fn(context);
    });
}
