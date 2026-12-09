# Replies and progress

A job can report its end to the one who enqueued it: give it a reply address with the `replyTo` option of
[`enqueue`](../api.md#sqlaneenqueue). When the job ends, sqlane adds a reply job to the reply lane, in the same
transaction as the end. The client runs that lane's handler, so a result arrives as a job, with retries, and never gets
lost.

**Conventions.** The examples use names that they do not define: `db` is your app's Drizzle database, `tx` a
transaction of it, `sqlane` your sqlane instance and `queuePool` its own pool.
[The examples' vocabulary](../check/global.d.ts) declares each of them.

## Set up a reply lane

The service declares its result type `R` on its lane. The client defines a reply lane of
[`ReplyPayload<R, Correlation>`](../api.md#replypayload), where `Correlation` is the type of its own data:

```ts
// Service: a lane definition that clients import
export const renderInvoice = defineLane<{ invoiceId: string }, { pdfUrl: string }>({
    name: 'billing.render_invoice',
});

defineHandler({
    lane: renderInvoice,
    handler: async ({ payload, setProgress }) => {
        const pdfUrl = await renderPdf(payload.invoiceId, {
            onProgress: percent => setProgress({ percent }),
        });
        return { pdfUrl };
    },
});

// Client
const invoiceRendered = defineLane<ReplyPayload<{ pdfUrl: string }, { orderId: number }>>({
    name: 'shop.invoice_rendered',
});

const { id } = await services.enqueue({
    connection: servicesPool,
    lane: renderInvoice,
    payload: { invoiceId },
    dedupeKey: `shop:${orderId}`,
    // Required: the correlation type is not nullable
    replyTo: { lane: invoiceRendered, correlation: { orderId } },
});

defineHandler({
    lane: invoiceRendered,
    handler: async ({ payload }) => {
        const { correlation } = payload; // shared fields: read them before the switch
        switch (payload.outcome) {
            case 'result': return attachInvoice(correlation.orderId, payload.result.pdfUrl);
            case 'error': return markFailed(correlation.orderId, payload.error.message);
            default: return markFailed(correlation.orderId, 'unknown outcome');
        }
    },
});
```

## When a job replies

A job that holds a reply address adds one reply job each time it ends:

| The job                                                  | Reply                                                            |
| -------------------------------------------------------- | ---------------------------------------------------------------- |
| completes                                                | `result`; `error` with `InvalidResultError` for an invalid value |
| fails for good, for any cause                            | `error`; and a failure job, when the lane has a `failureLane`    |
| is cancelled by `jobs.cancel`                            | `error` with `JobCancelledError`                                 |
| is removed by `jobs.remove` while `pending` or `blocked` | `error` with `JobRemovedError`                                   |
| is removed when finished, or cleaned up                  | none                                                             |
| has forwarded its address                                | none: the next step replies                                      |

### Rules

- **Any cause** of a final failure: no attempts left, `FatalJobError`, a stall past `maxStalls`, a missing payload.
- **Again after `retry` and `rerun`.** They keep the address, so the next end replies again: a client may get `error`,
  then `result`, for one `requestJob.id`.
- **Order.** Reply jobs retry, so they may run out of order. Keep the reply with the highest `replyNumber` per
  `requestJob.id`.
- **Same transaction** as the one that ends the job, or as the call of `jobs.cancel` or `jobs.remove`, which may be
  yours.
- **A refused reply.** If the database refuses the reply job, the job still ends, with a warning, a `reply_not_added`
  [event](../api.md#events) and an `error` event (operation `reply_job`); from `jobs.cancel` and `jobs.remove`, the
  events come only after the commit of a transaction that sqlane owns.
- **Same tables.** The reply job goes to the tables of the job's instance. Mount the reply lane's handler in a runner
  on the same database and `tablePrefix`. A client of another database runs a second sqlane instance over the
  service's tables; its business transaction is atomic with the enqueue only on that database.
- **The reply job's options.** `maxAttempts`, `maxStalls` and `retention` come from the reply lane's definition and
  the client instance's `defaults`, taken at the request's enqueue: the service's runner does not have the client's
  definition. For the same reason, a reply lane may not have global limits or a fair group. `maxPayloadBytes` does
  not apply to a reply job.
- **`correlation`** comes back as the same JSON value. On PostgreSQL, the keys of an object may come back in another
  order, as in a payload.

## Pipelines

A step that hands its work to another lane calls [`forwardReply`](../api.md#forwardreply): the reply address
moves to the next job, in one transaction with its enqueue. The last step replies once, with the first job as
`requestJob`, and `replyNumber` goes on across the steps.

## Find a client's jobs

`jobs.list({ filter: { replyLane } })` lists the jobs that reply to a lane, in every
lane of a service's pipeline; the bulk methods take the same filter as `matching`. `JobRecord.replyTo` shows a job's
address.

## Progress

A handler calls [`setProgress`](../api.md#setprogress); `JobRecord.progress` shows the latest written value while
the job runs.

```ts
// Every running step
const { jobs } = await services.jobs.list({
    filter: { replyLane: invoiceRendered, status: 'running' },
});
for (const job of jobs) {
    if (job.progress) showProgress(job.replyTo?.correlation, job.progress.value);
}

// Every waiting job
await services.jobs.cancel({ connection: servicesPool, matching: { replyLane: invoiceRendered } });
```
