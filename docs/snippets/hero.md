<!-- The code beside the title of the website's home page (docs/.vitepress/theme/index.js). At most 60 columns: it fits
the hero's right half. The quick start builds it into an app. -->

<!-- embed: examples/hello_world.ts#hero -->

```ts
// The order and its job commit together, or not at all
await db.transaction(async (tx) => {
    const [order] = await tx.insert(orders)
        .values({ total: 42 }).returning();
    await sqlane.enqueue({
        connection: tx,
        lane: sendReceipt,
        payload: { orderId: order.id },
    });
});

// After the commit, a worker runs the job
runner.mount([defineHandler({
    lane: sendReceipt,
    handler: ({ payload }) => emailReceipt(payload.orderId),
})]);
```
