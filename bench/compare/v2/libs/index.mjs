// The libraries of the comparison, by id, in the order of the page (sqlane first). Each module loads only when a
// process uses it: a library's dependencies stay out of the others' processes.

/** @type {Record<string, () => Promise<import('./common.mjs').Adapter>>} */
export const LIBS = {
    'sqlane': async () => (await import('./sqlane.mjs')).adapter,
    'bullmq-redis': async () => (await import('./bullmq.mjs')).redisAdapter,
    'bullmq-pg': async () => (await import('./bullmq.mjs')).postgresAdapter,
    'pg-boss': async () => (await import('./pg_boss.mjs')).adapter,
    'graphile-worker': async () => (await import('./graphile_worker.mjs')).adapter,
    'river': async () => (await import('./river.mjs')).adapter,
    'sidequest': async () => (await import('./sidequest.mjs')).adapter,
    'boring-node-queue': async () => (await import('./boring_node_queue.mjs')).adapter,
};
