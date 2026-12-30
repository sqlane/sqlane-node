/** The settings of an enqueued job: `EnqueueSettings` */
export declare const ENQUEUE_OPTION_NAMES: string[];
export type NewJob = {
    /**
     * `<lane>:<dedupeKey>`, or a ULID.
     */
    id: string;
    hasJobId: boolean;
    lane: string;
    payloadJson: string;
    /**
     * Its global limits: sorted by key, without
     * duplicates.
     */
    limits: readonly import('./concurrency_keys.js').GlobalLimit[];
    /**
     * Its lane has fair groups and global limits (limit_turns.js).
     */
    takesTurns?: boolean;
    /**
     * Its global rate limits: sorted by key,
     * without duplicates. At most 10 keys with `limits`.
     */
    rateLimits: readonly import('./rate_keys.js').GlobalRateLimit[];
    maxAttempts: number;
    maxStalls: number;
    completedRetentionMs: number;
    failedRetentionMs: number;
    /**
     * From the DB clock at insert. 0 with `runAt`.
     */
    delayMs: number;
    runAt: Date | null;
    /**
     * Its fair group, from the definition's `fairGroup`; null: none.
     */
    fairGroup: string | null;
    /**
     * Its reply address, from `replyTo`; null: none.
     */
    reply: ReplyAddress | null;
};
export type ReplyAddress = {
    /**
     * The reply lane.
     */
    lane: string;
    correlationJson: string;
    /**
     * The job the client enqueued: kept through forwarding.
     */
    requestJobId: string;
    requestLane: string;
    /**
     * The replies added so far.
     */
    replyCount: number;
    /**
     * Of the reply job: from the reply lane's definition, then the defaults.
     */
    maxAttempts: number;
    /**
     * Of the reply job.
     */
    maxStalls: number;
    /**
     * Of the reply job.
     */
    completedRetentionMs: number;
    /**
     * Of the reply job.
     */
    failedRetentionMs: number;
};
export type JobSettings = {
    maxAttempts: number;
    maxStalls: number;
    completedRetentionMs: number;
    failedRetentionMs: number;
};
export type NewJobParams = {
    lane: string;
    /**
     * Its options: over the defaults.
     */
    definition: import('./types.js').LaneDefinition;
    defaults: import('./defaults.js').ResolvedDefaults;
    payload: unknown;
    options: import('./types.js').EnqueueSettings | undefined;
    maxPayloadBytes: number;
    /**
     * The prefix of its errors, e.g. `enqueueMany("convert"): jobs[2]`. Default:
     * `enqueue("<lane>")`.
     */
    where?: string;
    /**
     * The scheduled time of a schedule: the job gets its
     * dedupe key, which an enqueue cannot give (its prefix is reserved). For the scheduler. `runNow`: the ULID of a
     * run-now job instead (`schedules.runNow`).
     */
    slot?: {
        at: number;
        key: string;
        runNow?: string;
    };
};
/**
 * Checks an enqueue and computes the job to insert: options, then the definition, then the defaults.
 * @param {NewJobParams} params
 * @returns {NewJob}
 */
export declare function buildNewJob({ lane, definition, defaults, payload, options, maxPayloadBytes, where, slot, }: NewJobParams): NewJob;
