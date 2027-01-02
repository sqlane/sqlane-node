import type { IsAny, JobEventFields, ScheduleDefinitionSettings } from './internal_types.js';
export type Duration = string | number;
export type Jsonable<T> = T extends string | number | boolean | null ? T : T extends undefined | bigint | symbol | Function | Date | RegExp | Map<any, any> | Set<any> ? never : T extends readonly (infer U)[] ? readonly Jsonable<U>[] : T extends object ? {
    [K in keyof T]: Jsonable<T[K]>;
} : never;
export type JsonValue = string | number | boolean | null | JsonValue[] | {
    [key: string]: JsonValue;
};
export type ExponentialBackoff = {
    /**
     * `delay × 2^(attempt − 1)`, at most `maxDelay`.
     */
    type: 'exponential';
    /**
     * The base wait.
     */
    delay: Duration;
    /**
     * The longest wait: at least `delay`.
     */
    maxDelay?: Duration;
    /**
     * 0–1: the delay is `delay × (1 − jitter × random())`. Default: 0.2.
     */
    jitter?: number;
};
export type FixedBackoff = {
    /**
     * The wait is always `delay`.
     */
    type: 'fixed';
    /**
     * The wait.
     */
    delay: Duration;
    /**
     * 0–1. Default: 0.2.
     */
    jitter?: number;
};
export type ListBackoff = {
    /**
     * The waits, in order.
     */
    type: 'list';
    /**
     * The waits after attempts 1, 2, 3…: at least one entry; `0` is allowed.
     */
    delays: readonly Duration[];
    /**
     * 0–1. Default: 0.2.
     */
    jitter?: number;
};
export type BackoffRule = ExponentialBackoff | FixedBackoff | ListBackoff;
export type BackoffContext<P = any> = {
    /**
     * The payload, as the handler got it.
     */
    payload: P;
    /**
     * The job, as the handler got it: `job.attempt` is the attempt that failed, 1 for the first.
     */
    job: JobInfo;
    /**
     * What the attempt failed with, as the `retried` event's `error`: what the handler threw, or
     * a `JobTimeoutError`.
     */
    error: unknown;
};
export type BackoffFunction<P = any> = (context: Readonly<BackoffContext<P>>) => Duration;
export type Backoff<P = any> = BackoffRule | BackoffFunction<P>;
export type BackoffDelayParams = {
    /**
     * An `'exponential'`, `'fixed'` or `'list'` rule; not a function.
     */
    rule: BackoffRule;
    /**
     * The attempt that failed: an integer, 1 for the first. In a backoff function:
     * `job.attempt`.
     */
    attempt: number;
};
export type Retention = {
    /**
     * Default: `'1h'`.
     */
    completed?: Duration;
    /**
     * Default: `'30d'`.
     */
    failed?: Duration;
};
export type LaneOptions<P = any> = {
    /**
     * Matches `^[a-z][a-z0-9_.-]{0,127}$`.
     */
    name: string;
    /**
     * The runs of a job before it fails for good. Default: 3. Set at enqueue; a
     * `one_more` retry changes it.
     */
    maxAttempts?: number;
    /**
     * The stalls (a lost lease, a crashed process) that a job survives. Default: 2. Set at
     * enqueue; a `one_more` retry changes it.
     */
    maxStalls?: number;
    /**
     * The wait before the next attempt: a rule, or a function. Default:
     * `{ type: 'exponential', delay: '5s', maxDelay: '1h', jitter: 0.2 }`.
     */
    backoff?: Backoff<P>;
    /**
     * How long a finished job is kept. Default: `{ completed: '1h', failed: '30d' }`.
     */
    retention?: Retention;
    /**
     * Aborts the handler's `signal` after it. No default. A job with global concurrency
     * limits needs one.
     */
    timeout?: Duration;
    /**
     * Limits that the whole cluster counts, per key. Sync, from the context only; at enqueue.
     */
    globalConcurrencyLimits?: (context: {
        payload: P;
    }) => readonly (ConcurrencyLimit | ConcurrencyLimitKey)[];
    /**
     * Rate limits that
     * the whole cluster counts, per key: the starts of jobs. Sync, from the context only; at enqueue. At most 10 keys
     * with the global concurrency limits.
     */
    globalRateLimits?: (context: {
        payload: P;
    }) => readonly (RateLimit | RateLimitKey)[];
    /**
     * The fair group of a job, such as its
     * customer: the groups of the lane take turns, so one with many jobs does not hold back the others. Sync, from
     * the context only; at enqueue. 1–255 printable ASCII characters, without spaces at the ends; null or undefined: no
     * group. Needs the migration `0011_fair_groups`. With global limits, the limits hold in all processes and the
     * groups take turns within them: that needs the migration `0015_limit_turns` too.
     */
    fairGroup?: (context: {
        payload: P;
    }) => string | null | undefined;
    /**
     * Gets a job, the failure job, when a job fails for good: by the definition in
     * the process that fails the job. It has no failure lane of its own.
     */
    failureLane?: LaneDefinition;
};
/** @import { IsAny, JobEventFields, ScheduleDefinitionSettings } from './internal_types.js' */
/**
 * A duration: non-negative safe integer milliseconds, or decimal quantities with lowercase units in descending
 * order (`w`, `d`, `h`, `m`, `s`, `ms`), each at most once: `'500ms'`, `'4m30s'`, `'1d 1h 1ms'`.
 * Spaces may separate components; quantity and unit must be adjacent. Strings are rounded to milliseconds.
 * @typedef {string | number} Duration
 */
/**
 * The JSON form of T: T itself if it is JSON, else a type that T does not match. Optional fields and interfaces pass;
 * a `Date`, a `Map`, a `Set`, a function, a `bigint` or a class instance with methods does not.
 * @template T
 * @typedef {T extends string | number | boolean | null ? T
 *     : T extends undefined | bigint | symbol | Function | Date | RegExp | Map<any, any> | Set<any> ? never
 *     : T extends readonly (infer U)[] ? readonly Jsonable<U>[]
 *     : T extends object ? { [K in keyof T]: Jsonable<T[K]> }
 *     : never} Jsonable
 */
/**
 * A JSON value as sqlane reads it back: a reply's correlation, a progress value, an error's details.
 * @typedef {string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }} JsonValue
 */
/**
 * @typedef {object} ExponentialBackoff
 * @property {'exponential'} type `delay × 2^(attempt − 1)`, at most `maxDelay`.
 * @property {Duration} delay The base wait.
 * @property {Duration} [maxDelay] The longest wait: at least `delay`.
 * @property {number} [jitter] 0–1: the delay is `delay × (1 − jitter × random())`. Default: 0.2.
 */
/**
 * @typedef {object} FixedBackoff
 * @property {'fixed'} type The wait is always `delay`.
 * @property {Duration} delay The wait.
 * @property {number} [jitter] 0–1. Default: 0.2.
 */
/**
 * After attempt n: `delays[n − 1]`; once the list runs out, its last entry.
 * @typedef {object} ListBackoff
 * @property {'list'} type The waits, in order.
 * @property {readonly Duration[]} delays The waits after attempts 1, 2, 3…: at least one entry; `0` is allowed.
 * @property {number} [jitter] 0–1. Default: 0.2.
 */
/**
 * A backoff rule: an object with a `type`. Each gets `jitter` 0.2 unless it sets one.
 * @typedef {ExponentialBackoff | FixedBackoff | ListBackoff} BackoffRule
 */
/**
 * The argument of a backoff function: the attempt that failed.
 * @template [P=any]
 * @typedef {object} BackoffContext
 * @property {P} payload The payload, as the handler got it.
 * @property {JobInfo} job The job, as the handler got it: `job.attempt` is the attempt that failed, 1 for the first.
 * @property {unknown} error What the attempt failed with, as the `retried` event's `error`: what the handler threw, or
 *     a `JobTimeoutError`.
 */
/**
 * Returns the wait before the next attempt, used as is: no jitter. A number is rounded to the millisecond before it is
 * checked. Synchronous. Called when an attempt fails, the job has attempts left, and the handler gave no valid wait of
 * its own. If it throws, or returns a value that is not a Duration (a negative number, `NaN`, `Infinity`, a string such
 * as `'soon'`, `undefined`, `null`, a promise), the job retries after the instance's default backoff, with a warning
 * and an `error` event (operation `'backoff'`).
 * @template [P=any]
 * @typedef {(context: Readonly<BackoffContext<P>>) => Duration} BackoffFunction
 */
/**
 * The wait after a failed attempt: a rule, or a function.
 * @template [P=any] The payload a function gets: the lane's in `defineLane`, `any` in `defaults`.
 * @typedef {BackoffRule | BackoffFunction<P>} Backoff
 */
/**
 * The params of `backoffDelay`.
 * @typedef {object} BackoffDelayParams
 * @property {BackoffRule} rule An `'exponential'`, `'fixed'` or `'list'` rule; not a function.
 * @property {number} attempt The attempt that failed: an integer, 1 for the first. In a backoff function:
 *     `job.attempt`.
 */
/**
 * How long a finished job is kept. It is also the dedupe window of its `dedupeKey`.
 * @typedef {object} Retention
 * @property {Duration} [completed] Default: `'1h'`.
 * @property {Duration} [failed] Default: `'30d'`.
 */
/**
 * The options of a lane, shared by its producers and workers: what a job is. A definition overrides the `defaults` of
 * the sqlane.
 * @template [P=any] The payload: `defineLane<{ reportId: string }>(…)` types `enqueue`, `defineHandler`,
 *     `defineSchedule`, `globalConcurrencyLimits` and `globalRateLimits`.
 * @typedef {object} LaneOptions
 * @property {string} name Matches `^[a-z][a-z0-9_.-]{0,127}$`.
 * @property {number} [maxAttempts] The runs of a job before it fails for good. Default: 3. Set at enqueue; a
 *     `one_more` retry changes it.
 * @property {number} [maxStalls] The stalls (a lost lease, a crashed process) that a job survives. Default: 2. Set at
 *     enqueue; a `one_more` retry changes it.
 * @property {Backoff<P>} [backoff] The wait before the next attempt: a rule, or a function. Default:
 *     `{ type: 'exponential', delay: '5s', maxDelay: '1h', jitter: 0.2 }`.
 * @property {Retention} [retention] How long a finished job is kept. Default: `{ completed: '1h', failed: '30d' }`.
 * @property {Duration} [timeout] Aborts the handler's `signal` after it. No default. A job with global concurrency
 *     limits needs one.
 * @property {(context: { payload: P }) => readonly (ConcurrencyLimit | ConcurrencyLimitKey)[]}
 *     [globalConcurrencyLimits] Limits that the whole cluster counts, per key. Sync, from the context only; at enqueue.
 * @property {(context: { payload: P }) => readonly (RateLimit | RateLimitKey)[]} [globalRateLimits] Rate limits that
 *     the whole cluster counts, per key: the starts of jobs. Sync, from the context only; at enqueue. At most 10 keys
 *     with the global concurrency limits.
 * @property {(context: { payload: P }) => string | null | undefined} [fairGroup] The fair group of a job, such as its
 *     customer: the groups of the lane take turns, so one with many jobs does not hold back the others. Sync, from
 *     the context only; at enqueue. 1–255 printable ASCII characters, without spaces at the ends; null or undefined: no
 *     group. Needs the migration `0011_fair_groups`. With global limits, the limits hold in all processes and the
 *     groups take turns within them: that needs the migration `0015_limit_turns` too.
 * @property {LaneDefinition} [failureLane] Gets a job, the failure job, when a job fails for good: by the definition in
 *     the process that fails the job. It has no failure lane of its own.
 */
declare const laneResultType: unique symbol;
export type LaneDefinition<P = any, R = unknown> = Readonly<LaneOptions<P>> & {
    readonly [laneResultType]?: R;
};
export type DeclaredPayload<J> = IsAny<J> extends true ? never : J extends LaneDefinition<infer P> ? (IsAny<P> extends true ? never : P) : never;
export type PayloadField<J, P = JsonValue> = [DeclaredPayload<J>] extends [never] ? {
    payload: P;
} & NoInfer<{
    payload: Jsonable<P>;
}> : {
    payload: NoInfer<DeclaredPayload<J> & Jsonable<DeclaredPayload<J>>>;
};
export type HandlerPayload<J> = [DeclaredPayload<J>] extends [never] ? any : DeclaredPayload<J>;
export type HandlerResult<J> = J extends LaneDefinition<any, infer R> ? R : unknown;
export type JobSettings = {
    maxAttempts?: number | undefined;
    maxStalls?: number | undefined;
    retention?: Retention | undefined;
    globalConcurrencyLimits?: readonly (ConcurrencyLimit | ConcurrencyLimitKey)[] | undefined;
    globalRateLimits?: readonly (RateLimit | RateLimitKey)[] | undefined;
} & ({
    delay?: Duration | undefined;
    runAt?: undefined;
} | {
    runAt: Date;
    delay?: undefined;
});
export type EnqueueSettings<R = any, Correlation = any, V = Correlation> = JobSettings & {
    dedupeKey?: string | undefined;
    replyTo?: ReplyTo<R, Correlation, V> | null | undefined;
};
export type EnqueueParams<C, J extends LaneDefinition, P = JsonValue, Correlation = any, V = Correlation> = {
    connection: C;
    lane: J;
} & PayloadField<J, P> & EnqueueSettings<HandlerResult<J>, Correlation, V>;
export type EnqueueManyJob<J extends LaneDefinition, P = JsonValue, Correlation = any, V = Correlation> = PayloadField<J, P> & EnqueueSettings<HandlerResult<J>, Correlation, V>;
export type EnqueueManyParams<C, J extends LaneDefinition, P = JsonValue, Correlation = any, V = Correlation> = {
    connection: C;
    lane: J;
    jobs: readonly (([DeclaredPayload<J>] extends [never] ? {
        payload: JsonValue | Partial<Record<string, JsonValue>> | (P & NoInfer<Jsonable<P>>);
    } : {
        payload: NoInfer<DeclaredPayload<J> & Jsonable<DeclaredPayload<J>>>;
    }) & EnqueueSettings<HandlerResult<J>, Correlation, V>)[];
};
export type EnqueueManyLaneJob<J extends LaneDefinition = LaneDefinition, P = JsonValue, Correlation = any, V = Correlation> = {
    lane: J;
} & PayloadField<J, P> & EnqueueSettings<HandlerResult<J>, Correlation, V>;
export type EnqueueManyLaneJobCheck<Job> = Job extends {
    lane: infer J extends LaneDefinition;
} ? {
    lane: J;
} & ([DeclaredPayload<J>] extends [never] ? {
    payload: Jsonable<Job extends {
        payload: infer P;
    } ? P : never>;
} : {
    payload: DeclaredPayload<J> & Jsonable<DeclaredPayload<J>>;
}) & EnqueueSettings<HandlerResult<J>, ReplyCorrelationOf<Job>, Job extends {
    replyTo?: {
        correlation?: infer V;
    } | null;
} ? V : ReplyCorrelationOf<Job>> : {
    lane: LaneDefinition;
};
export type ReplyCorrelationOf<Job> = Job extends {
    replyTo?: {
        lane: LaneDefinition<infer RP>;
    } | null;
} ? (IsAny<RP> extends true ? any : RP extends {
    correlation: infer Correlation;
} ? Correlation : any) : any;
export type EnqueueManyLanesParams<C, Jobs extends readonly {
    lane: LaneDefinition;
}[]> = {
    connection: C;
    lane?: undefined;
    jobs: Jobs & NoInfer<{ [K in keyof Jobs]: EnqueueManyLaneJobCheck<Jobs[K]>; }>;
};
export type ReplyTo<R, Correlation = null, V = Correlation> = {
    lane: LaneDefinition<ReplyPayload<R, Correlation>>;
} & (IsAny<Correlation> extends true ? {
    correlation?: V;
} & NoInfer<{
    correlation?: Jsonable<V>;
}> : null extends Correlation ? {
    correlation?: NoInfer<Jsonable<Correlation>>;
} : {
    correlation: NoInfer<Jsonable<Correlation>>;
});
export type ReplyPayload<R = any, Correlation = null> = {
    requestJob: {
        id: string;
        lane: string;
    };
    correlation: Correlation;
    replyNumber: number;
} & ({
    outcome: 'result';
    result: ReplyResult<R>;
} | {
    outcome: 'error';
    error: JobError;
});
export type ReplyResult<R> = IsAny<R> extends true ? any : [R] extends [void | undefined] ? null : Exclude<R, void | undefined>;
export type EnqueueResult = {
    /**
     * The job id: `<lane>:<dedupeKey>`, a new ULID without a `dedupeKey`, or the id of a schedule's
     * job (`schedules.runNow`: `<lane>:schedule:<key>:run_now:<ULID>`).
     */
    id: string;
    /**
     * True only when this call added the job. In `enqueueMany`, the first item with a dedupe
     * key adds the job, later items with the same key get false. Always true for `runNow`: its id has a new ULID.
     */
    created: boolean;
};
export type JobInfo = {
    /**
     * The job id.
     */
    id: string;
    /**
     * The lane.
     */
    lane: string;
    /**
     * 1 for the first run.
     */
    attempt: number;
    /**
     * The most attempts of this job: set at enqueue; a `one_more` retry changes it.
     */
    maxAttempts: number;
    /**
     * The time of the enqueue.
     */
    enqueuedAt: Date;
    /**
     * Its global concurrency limits and keys, with their
     * maxes, in lock order (by the full key `<limit>:<key>`).
     */
    globalConcurrencyLimits: readonly JobConcurrencyLimit[];
    /**
     * The schedule that added the job, from its id. Null: not a job of a schedule.
     */
    schedule: JobSchedule | null;
    /**
     * The job's due time, as stored: its place in line. A retry, a release, a stall,
     * `drain({ includeDelayed })`, `jobs.retry()` and `jobs.rerun()` set it; a block on a key, its unblock and a
     * `RateLimitedError` on a global rate key keep it. So the start delay, `startedAt − runAt`, includes the time on a
     * key and a rate-limited run. From the app's clock with the `runAt` option, until the first of these sets it.
     */
    runAt: Date;
    /**
     * The start of this run, by the database clock, as `JobRecord.startedAt` shows it.
     */
    startedAt: Date;
    /**
     * Its fair group (the lane's `fairGroup` at enqueue), whatever path claimed it.
     * Null: none.
     */
    fairGroup: string | null;
};
export type HandlerContext<P = any, R = any> = {
    /**
     * As JSON gives it back.
     */
    payload: P;
    /**
     * The job: its id, lane, attempt, slot and keys.
     */
    job: JobInfo;
    /**
     * Aborted with a `JobTimeoutError`, a `LeaseLostError` or a `ShutdownError`.
     */
    signal: AbortSignal;
    /**
     * Sets the latest progress of this run; the
     * latest value wins. Synchronous; never throws. JSON, at most `maxProgressBytes`: another value is dropped, with an
     * `error` event.
     */
    setProgress: <V>(value: V & NoInfer<Jsonable<V>>) => void;
    /**
     * Enqueues the next step of a pipeline and moves this job's reply
     * address to it: the next step replies, this job does not. The next lane's R must be this lane's R; return its
     * result from the handler. A job without a reply address just enqueues the next step. A short transaction of its
     * own on the queue's pool; resolves once it has committed. A second call of the run throws an
     * `InvalidParamsError`; its other errors are ordinary handler errors.
     */
    forwardReply: <J extends LaneDefinition<any, R>, P_1 = JsonValue>(params: ForwardReplyParams<J, P_1>) => Promise<ForwardedReply<R>>;
};
export type HandlerReturn<R> = unknown extends R ? unknown : ([R] extends [void | undefined] ? void : Jsonable<R>) | ForwardedReply<R>;
export type Handler<P = any, R = any> = (context: HandlerContext<P, R>) => HandlerReturn<R> | Promise<HandlerReturn<R>>;
export type ForwardReplyParams<J extends LaneDefinition, P = JsonValue> = {
    lane: J;
} & PayloadField<J, P> & JobSettings;
/**
 * The result of `defineLane()`. Frozen.
 * @template [P=any] The payload. `any`: not declared; `enqueue` then checks only that the payload is JSON.
 * @template [R=unknown] What the lane's handler returns, carried by a reply: `defineLane<P, R>(…)`. In the type only.
 *     `unknown`: not declared; a typed reply lane is then refused, as a client needs the service to declare R.
 * @typedef {Readonly<LaneOptions<P>> & { readonly [laneResultType]?: R }} LaneDefinition
 */
/**
 * The payload that a lane definition declares; `never` for a name or a definition without one, and for `any` (as in
 * `ScheduleOptions<any>`: an untyped lane).
 * @template J
 * @typedef {IsAny<J> extends true ? never : J extends LaneDefinition<infer P> ? (IsAny<P> extends true ? never : P)
 *     : never} DeclaredPayload
 */
/**
 * The payload field of a job, required for every lane: a typed lane takes its declared payload, an untyped lane any
 * JSON value (write `payload: {}` when there is nothing to send). On an untyped lane P is inferred from each item, so
 * the items of one `*Many` call may have different shapes; each is checked as JSON.
 * @template J The lane definition.
 * @template [P=JsonValue] The payload of an untyped lane.
 * @typedef {[DeclaredPayload<J>] extends [never] ? { payload: P } & NoInfer<{ payload: Jsonable<P> }>
 *     : { payload: NoInfer<DeclaredPayload<J> & Jsonable<DeclaredPayload<J>>> }} PayloadField
 */
/**
 * The payload that a handler gets: the declared one, else `any`.
 * @template J
 * @typedef {[DeclaredPayload<J>] extends [never] ? any : DeclaredPayload<J>} HandlerPayload
 */
/**
 * What the handler of a lane definition returns: its R, else `unknown`.
 * @template J
 * @typedef {J extends LaneDefinition<any, infer R> ? R : unknown} HandlerResult
 */
/**
 * The settings of one job: its start time, `delay` or `runAt` (not both), and its overrides of the lane's settings. A
 * fragment of the params of `enqueue`, of each job of `enqueueMany` and of `forwardReply`. A setting set to
 * `undefined` counts as absent.
 * @typedef {{
 *     maxAttempts?: number | undefined,
 *     maxStalls?: number | undefined,
 *     retention?: Retention | undefined,
 *     globalConcurrencyLimits?: readonly (ConcurrencyLimit | ConcurrencyLimitKey)[] | undefined,
 *     globalRateLimits?: readonly (RateLimit | RateLimitKey)[] | undefined,
 * } & ({ delay?: Duration | undefined, runAt?: undefined } | { runAt: Date, delay?: undefined })} JobSettings
 *     `maxAttempts`, `maxStalls`: override the definition's for this job; a `one_more` retry changes them.
 *     `retention`: overrides the definition's retention for this job, field by field. `globalConcurrencyLimits`,
 *     `globalRateLimits`: replace the global limits of the definition; `[]` clears them, and is the only value for a
 *     lane with a `fairGroup` but without global limits. `delay`: counted from the
 *     database clock at the insert. `runAt`: a `Date`, from the app's clock.
 */
/**
 * The settings of an enqueued job: `JobSettings`, `dedupeKey` and `replyTo`. `dedupeKey`: 1–120 printable ASCII
 * characters, not starting with `schedule:`; the job id is then `<lane>:<dedupeKey>`, and a job with this id is added
 * once while its row exists. `replyTo`: where the job's end is sent; null or absent, no reply. The defaults are `any`,
 * so this bare type accepts any typed `replyTo`; the params given inline to `enqueue` are fully checked.
 * @template [R=any] The result of the job's lane.
 * @template [Correlation=any] The correlation of the reply lane.
 * @template [V=Correlation] The given correlation, checked as JSON when `Correlation` is `any`.
 * @typedef {JobSettings & { dedupeKey?: string | undefined, replyTo?: ReplyTo<R, Correlation, V> | null | undefined }}
 *     EnqueueSettings
 */
/**
 * The params of `sqlane.enqueue()`: `connection`, `lane`, `payload` and the job's settings, side by side. `connection`,
 * `lane`, `payload`, `jobs`, `mode` and every `if…` key are call-level keys, never job settings. `connection`: your
 * transaction, or a connection in one, of the adapter's library; or a pool. Required: `undefined` or `null` is an
 * `InvalidParamsError`.
 * @template C The connections of the adapter.
 * @template {LaneDefinition} J The lane definition.
 * @template [P=JsonValue] The payload of an untyped lane.
 * @template [Correlation=any] The correlation of the reply lane.
 * @template [V=Correlation] The given correlation, checked as JSON when `Correlation` is `any`.
 * @typedef {{ connection: C, lane: J } & PayloadField<J, P> & EnqueueSettings<HandlerResult<J>, Correlation, V>}
 *     EnqueueParams
 */
/**
 * A job of `enqueueMany`: the params of `enqueue` without `connection` and `lane`. It spreads into an `enqueue` call
 * unchanged: `enqueue({ connection, lane, ...job })`.
 * @template {LaneDefinition} J The lane definition.
 * @template [P=JsonValue] The payload of an untyped lane.
 * @template [Correlation=any] The correlation of the reply lane.
 * @template [V=Correlation] The given correlation, checked as JSON when `Correlation` is `any`.
 * @typedef {PayloadField<J, P> & EnqueueSettings<HandlerResult<J>, Correlation, V>} EnqueueManyJob
 */
/**
 * The params of `sqlane.enqueueMany()` with one lane at the top for all its jobs. All jobs of one call share one reply
 * lane type: make one call per reply lane type. For jobs of several lanes, see `EnqueueManyLanesParams`.
 *
 * A job is an `EnqueueManyJob`, but on an untyped lane its payload is `P` or any JSON value (an object's fields may be
 * `undefined`: JSON drops them). TypeScript infers one `P` for all jobs, and does not unite payloads of different kinds
 * (`1` and `'x'`) nor the jobs of a prebuilt array (`[{ payload: { a: 1 } }, { payload: { b: 'x' } }]`, typed with
 * `b?: undefined` and `a?: undefined`): the jobs that do not fit `P` are checked as JSON, as on an untyped lane.
 * Written out, not as a union with `EnqueueManyJob`: a union would keep a wrapper generic over the lane (`jobs:
 * readonly EnqueueManyJob<J>[]`) from inferring `P`; and only with exported names, so that a declaration can name it.
 * @template C The connections of the adapter.
 * @template {LaneDefinition} J The lane definition.
 * @template [P=JsonValue] The payload of an untyped lane.
 * @template [Correlation=any] The correlation of the reply lane.
 * @template [V=Correlation] The given correlation, checked as JSON when `Correlation` is `any`.
 * @typedef {{
 *     connection: C,
 *     lane: J,
 *     jobs: readonly (([DeclaredPayload<J>] extends [never]
 *         ? { payload: JsonValue | Partial<Record<string, JsonValue>> | (P & NoInfer<Jsonable<P>>) }
 *         : { payload: NoInfer<DeclaredPayload<J> & Jsonable<DeclaredPayload<J>>> })
 *         & EnqueueSettings<HandlerResult<J>, Correlation, V>)[],
 * }} EnqueueManyParams
 */
/**
 * A job of `enqueueMany` with its own lane: the params of `enqueue` without `connection`. It spreads into an `enqueue`
 * call unchanged: `enqueue({ connection, ...job })`. An array of jobs of several lanes: a union, such as
 * `(EnqueueManyLaneJob<typeof a> | EnqueueManyLaneJob<typeof b>)[]`.
 * @template {LaneDefinition} [J=LaneDefinition] The lane definition.
 * @template [P=JsonValue] The payload of an untyped lane.
 * @template [Correlation=any] The correlation of the reply lane.
 * @template [V=Correlation] The given correlation, checked as JSON when `Correlation` is `any`.
 * @typedef {{ lane: J } & PayloadField<J, P> & EnqueueSettings<HandlerResult<J>, Correlation, V>} EnqueueManyLaneJob
 */
/**
 * What a job of `EnqueueManyLanesParams` must be, from the type inferred for it: an `EnqueueManyLaneJob` of its own
 * lane, with the payload and the reply address checked against that lane. On an untyped lane its payload is checked as
 * JSON.
 * @template Job The inferred type of the job.
 * @typedef {Job extends { lane: infer J extends LaneDefinition }
 *     ? { lane: J }
 *         & ([DeclaredPayload<J>] extends [never]
 *             ? { payload: Jsonable<Job extends { payload: infer P } ? P : never> }
 *             : { payload: DeclaredPayload<J> & Jsonable<DeclaredPayload<J>> })
 *         & EnqueueSettings<HandlerResult<J>, ReplyCorrelationOf<Job>,
 *             Job extends { replyTo?: { correlation?: infer V } | null } ? V : ReplyCorrelationOf<Job>>
 *     : { lane: LaneDefinition }} EnqueueManyLaneJobCheck
 */
/**
 * The correlation that the reply lane of a job declares; `any` for none.
 * @template Job
 * @typedef {Job extends { replyTo?: { lane: LaneDefinition<infer RP> } | null }
 *     ? (IsAny<RP> extends true ? any : RP extends { correlation: infer Correlation } ? Correlation : any)
 *     : any} ReplyCorrelationOf
 */
/**
 * The params of `sqlane.enqueueMany()` with a lane on each job, and none at the top: jobs of several lanes in one
 * call. Each job is checked against its own lane: its payload, its settings, its reply address. `Jobs` is inferred
 * from the call.
 * @template C The connections of the adapter.
 * @template {readonly { lane: LaneDefinition }[]} Jobs The inferred jobs.
 * @typedef {{
 *     connection: C,
 *     lane?: undefined,
 *     jobs: Jobs & NoInfer<{ [K in keyof Jobs]: EnqueueManyLaneJobCheck<Jobs[K]> }>,
 * }} EnqueueManyLanesParams
 */
/**
 * Where a job's end is sent: the client's reply lane, and the client's data returned unchanged in each reply.
 * `correlation` is required unless the reply lane's `Correlation` allows null (or is `any`).
 * @template R The result of the job's lane: the reply lane's R must match it.
 * @template [Correlation=null] The correlation of the reply lane.
 * @template [V=Correlation] The given correlation, checked as JSON when `Correlation` is `any`.
 * @typedef {{ lane: LaneDefinition<ReplyPayload<R, Correlation>> } & (IsAny<Correlation> extends true
 *     ? { correlation?: V } & NoInfer<{ correlation?: Jsonable<V> }>
 *     : null extends Correlation ? { correlation?: NoInfer<Jsonable<Correlation>> }
 *     : { correlation: NoInfer<Jsonable<Correlation>> })} ReplyTo `lane`: a definition of the same tables (database
 *     and `tablePrefix`), without global limits or a fair group, not the job's own lane. `correlation`: JSON, at most
 *     4 KiB; default null.
 */
/**
 * The payload of a reply job: a reply lane is `defineLane<ReplyPayload<R, Correlation>>(…)`. `outcome` may gain
 * members in a minor version: read the shared fields before a `switch` on it, and give it a `default` branch.
 * @template [R=any] The result of the job's lane.
 * @template [Correlation=null] The client's data.
 * @typedef {{ requestJob: { id: string, lane: string }, correlation: Correlation, replyNumber: number } & (
 *     | { outcome: 'result', result: ReplyResult<R> }
 *     | { outcome: 'error', error: JobError }
 * )} ReplyPayload `requestJob`: the job that the client enqueued, its id as `enqueue` returned it; kept through
 *     forwarding. `correlation`: `replyTo.correlation` of the enqueue, or null. `replyNumber`: 1 for the address's
 *     first reply, +1 per reply, kept through forwarding: keep the reply with the highest one per `requestJob.id`.
 *     `result`: the handler's return value after a JSON round trip. `error`: why there is no result; never a `stack`.
 */
/**
 * The result in a reply: null for a handler that returns nothing; `any` for an untyped R. For "a result or nothing",
 * declare R as `X | null` and return null: a reply never holds undefined.
 * @template R
 * @typedef {IsAny<R> extends true ? any : [R] extends [void | undefined] ? null : Exclude<R, void | undefined>}
 *     ReplyResult
 */
/**
 * The result of `enqueue`, of each `enqueueMany` item, and of `schedules.runNow`. A dedupe hit: a job with this id
 * exists, in any status, so nothing is added and `created` is false; the call's settings, payload and `replyTo` are
 * ignored, the existing job keeps its own. The id is free again once the job is removed or cleaned up (retention).
 * @typedef {object} EnqueueResult
 * @property {string} id The job id: `<lane>:<dedupeKey>`, a new ULID without a `dedupeKey`, or the id of a schedule's
 *     job (`schedules.runNow`: `<lane>:schedule:<key>:run_now:<ULID>`).
 * @property {boolean} created True only when this call added the job. In `enqueueMany`, the first item with a dedupe
 *     key adds the job, later items with the same key get false. Always true for `runNow`: its id has a new ULID.
 */
/**
 * @typedef {object} JobInfo
 * @property {string} id The job id.
 * @property {string} lane The lane.
 * @property {number} attempt 1 for the first run.
 * @property {number} maxAttempts The most attempts of this job: set at enqueue; a `one_more` retry changes it.
 * @property {Date} enqueuedAt The time of the enqueue.
 * @property {readonly JobConcurrencyLimit[]} globalConcurrencyLimits Its global concurrency limits and keys, with their
 *     maxes, in lock order (by the full key `<limit>:<key>`).
 * @property {JobSchedule | null} schedule The schedule that added the job, from its id. Null: not a job of a schedule.
 * @property {Date} runAt The job's due time, as stored: its place in line. A retry, a release, a stall,
 *     `drain({ includeDelayed })`, `jobs.retry()` and `jobs.rerun()` set it; a block on a key, its unblock and a
 *     `RateLimitedError` on a global rate key keep it. So the start delay, `startedAt − runAt`, includes the time on a
 *     key and a rate-limited run. From the app's clock with the `runAt` option, until the first of these sets it.
 * @property {Date} startedAt The start of this run, by the database clock, as `JobRecord.startedAt` shows it.
 * @property {string | null} fairGroup Its fair group (the lane's `fairGroup` at enqueue), whatever path claimed it.
 *     Null: none.
 */
/**
 * @template [P=any]
 * @template [R=any] The result of the lane.
 * @typedef {object} HandlerContext
 * @property {P} payload As JSON gives it back.
 * @property {JobInfo} job The job: its id, lane, attempt, slot and keys.
 * @property {AbortSignal} signal Aborted with a `JobTimeoutError`, a `LeaseLostError` or a `ShutdownError`.
 * @property {<V>(value: V & NoInfer<Jsonable<V>>) => void} setProgress Sets the latest progress of this run; the
 *     latest value wins. Synchronous; never throws. JSON, at most `maxProgressBytes`: another value is dropped, with an
 *     `error` event.
 * @property {<J extends LaneDefinition<any, R>, P = JsonValue>(params: ForwardReplyParams<J, P>)
 *     => Promise<ForwardedReply<R>>} forwardReply Enqueues the next step of a pipeline and moves this job's reply
 *     address to it: the next step replies, this job does not. The next lane's R must be this lane's R; return its
 *     result from the handler. A job without a reply address just enqueues the next step. A short transaction of its
 *     own on the queue's pool; resolves once it has committed. A second call of the run throws an
 *     `InvalidParamsError`; its other errors are ordinary handler errors.
 */
/**
 * What a handler may return: its result, checked as JSON like a payload, or the proof that it forwarded its reply. A
 * lane without R accepts any value; a lane with R = void returns nothing. The value is checked only when the job holds
 * a reply address as it ends; an invalid one still completes the job, and its reply is an `InvalidResultError`.
 * @template R
 * @typedef {unknown extends R ? unknown : ([R] extends [void | undefined] ? void : Jsonable<R>) | ForwardedReply<R>}
 *     HandlerReturn
 */
/**
 * Runs a job. Its return value is the result of its reply; ignored for a job without a reply address. R defaults to
 * `any`: a bare `Handler<P>` accepts every handler of P.
 * @template [P=any]
 * @template [R=any] The result of the lane.
 * @typedef {(context: HandlerContext<P, R>) => HandlerReturn<R> | Promise<HandlerReturn<R>>} Handler
 */
/**
 * The params of `forwardReply()`: those of `enqueue()` without `connection`, `dedupeKey` and `replyTo`: the forward
 * never joins your transaction. Its dedupe key is always `fwd:` and a hash of this job's id and enqueue time: a retry
 * after a committed forward, or a rerun while the next job is kept, finds that job (`created: false`).
 * @template {LaneDefinition} J The next lane: its R must be the R of this job's lane.
 * @template [P=JsonValue] The payload of an untyped lane.
 * @typedef {{ lane: J } & PayloadField<J, P> & JobSettings} ForwardReplyParams
 */
declare const forwardedReplyBrand: unique symbol;
export type ForwardedReply<R = unknown> = {
    readonly nextJob: EnqueueResult;
    readonly [forwardedReplyBrand]: R;
};
export type HandlerSettings = {
    /**
     * 1–1000. The lane's share of the free slots of the runner.
     * Default: 1.
     */
    fairShareWeight?: number | undefined;
    /**
     * Limits that each runner counts for
     * its own jobs. A job starts only while every one of them has room.
     */
    localConcurrencyLimits?: readonly ConcurrencyLimit[] | undefined;
    /**
     * Rate limits that each runner counts for its own
     * starts: keyless.
     */
    localRateLimits?: readonly RateLimit[] | undefined;
};
export type HandlerOptions<J extends LaneDefinition = LaneDefinition> = {
    lane: J;
    handler: Handler<HandlerPayload<J>, HandlerResult<J>>;
} & HandlerSettings;
export type LaneHandler<P = any> = Readonly<{
    lane: LaneDefinition<P>;
    handler: Handler<P>;
}> & Readonly<HandlerSettings>;
export type ConcurrencyLimitOptions = {
    /**
     * Matches `^[a-z][a-z0-9_.-]{0,127}$`.
     */
    name: string;
    /**
     * 1–1000. The most jobs that hold the limit at once.
     */
    max: number;
};
export type ConcurrencyLimit = Readonly<ConcurrencyLimitOptions> & {
    readonly key: (value: string | number) => ConcurrencyLimitKey;
};
export type ConcurrencyLimitKey = Readonly<{
    limit: ConcurrencyLimit;
    key: string;
}>;
export type RateLimitOptions = {
    /**
     * Matches `^[a-z][a-z0-9_.-]{0,127}$`.
     */
    name: string;
    /**
     * 1–1,000,000. The most starts per `per`, on average: one every `per / max`.
     */
    max: number;
    /**
     * 1 ms to 7 d.
     */
    per: Duration;
    /**
     * 1–`max`. The starts that may come at once after a pause. Default: 1.
     */
    burst?: number;
};
export type RateLimit = Readonly<{
    name: string;
    max: number;
    per: number;
    burst: number;
}> & {
    readonly key: (value: string | number, options?: RateLimitKeyOptions) => RateLimitKey;
    readonly cost: (cost: number) => RateLimitKey;
};
export type RateLimitKeyOptions = {
    /**
     * The starts that a job takes: 1 to `burst`. Default: 1.
     */
    cost?: number;
};
export type RateLimitKey = Readonly<{
    limit: RateLimit;
    key: string | null;
    cost: number;
}>;
export type JobDefaults = {
    /**
     * The runs of a job before it fails for good. Default: 3.
     */
    maxAttempts?: number;
    /**
     * The stalls that a job survives. Default: 2.
     */
    maxStalls?: number;
    /**
     * The wait before the next attempt: a rule, or a function. Default:
     * `{ type: 'exponential', delay: '5s', maxDelay: '1h', jitter: 0.2 }`.
     */
    backoff?: Backoff;
    /**
     * How long a finished job is kept. Default: `{ completed: '1h', failed: '30d' }`.
     */
    retention?: Retention;
    /**
     * Aborts the handler's `signal` after it. No default.
     */
    timeout?: Duration;
};
export type Hint = {
    /**
     * Sends a message on a channel.
     */
    publish: (channel: string, message: string) => Promise<void>;
    /**
     *     Resolves to the unsubscribe function.
     */
    subscribe: (channel: string, onMessage: (message: string) => void) => Promise<() => Promise<void>>;
};
export type LogFn = (object: object, message?: string) => void;
export type Logger = {
    /**
     * Transient errors that sqlane retried at once.
     */
    debug: LogFn;
    /**
     * Recoveries, such as schedules that add their jobs again after a database error.
     */
    info: LogFn;
    /**
     * What sqlane works around: a clock skew, a server below the supported version.
     */
    warn: LogFn;
    /**
     * Failed operations, such as a failed job; also an `error` event.
     */
    error: LogFn;
};
export type JobEventScheduleFields = {
    /**
     * The schedule that added the job. Null: not a job of a schedule.
     */
    schedule: JobSchedule | null;
};
export type JobEvent = JobEventFields & JobEventScheduleFields;
export type ErrorOperation = 'after_commit' | 'backoff' | 'delete_expired_jobs' | 'dispatch' | 'drain' | 'error_details' | 'failure_job' | 'fold_schedule_ends' | 'hint_listen' | 'hint_message' | 'hint_publish' | 'hint_unsubscribe' | 'mark_timed_out' | 'progress_value' | 'progress_write' | 'read_payloads' | 'recover_stale_jobs' | 'release' | 'renew_leases' | 'reply_job' | 'resume' | 'run_job' | 'schedule_defined_in_database' | 'schedule_fire' | 'server_check' | 'start_job' | 'unblock' | 'write_result';
export type ErrorEvent = {
    /**
     * The event type.
     */
    type: 'error';
    /**
     * What failed.
     */
    operation: ErrorOperation;
    /**
     * The error.
     */
    error: unknown;
};
export type SqlaneEvent = JobEvent | ScheduleFiredEvent | ScheduleJobNotAddedEvent | ErrorEvent;
export type ScheduleJobNotAddedEvent = {
    /**
     * The event type.
     */
    type: 'schedule_job_not_added';
    /**
     * The lane of the schedule.
     */
    lane: string;
    /**
     * The key of the schedule.
     */
    scheduleKey: string;
    /**
     * The scheduled time whose job was refused.
     */
    scheduledAt: Date;
    /**
     * The refused tries of the runners in a row, this one included.
     */
    failedTriesInARow: number;
    /**
     * Why sqlane refused the job.
     */
    error: JobError;
};
export type ScheduleFiredEvent = {
    /**
     * The event type.
     */
    type: 'schedule_fired';
    /**
     * The lane of the schedule.
     */
    lane: string;
    /**
     * The key of the schedule.
     */
    scheduleKey: string;
    /**
     * The scheduled time.
     */
    scheduledAt: Date;
    /**
     * The job was added more than 1 minute after its due time (scheduled time + jitter offset).
     */
    late: boolean;
    /**
     * The job of the time. Null: `overlap: 'prevent'` dropped the time.
     */
    jobId: string | null;
};
export type JobSchedule = {
    /**
     * The schedule key; the schedule's lane is the job's lane.
     */
    key: string;
    /**
     * The scheduled time the job is for; for `'run_now'`, when it was added.
     */
    scheduledAt: Date;
    /**
     * What added the job.
     */
    addedBy: 'scheduled_time' | 'run_now';
};
export type CronTiming = {
    /**
     * 5 fields: minute, hour, day of month, month, day of week; or a macro such as `@daily`.
     */
    cron: string;
    /**
     * An IANA name. Default: `'UTC'`.
     */
    timeZone?: string;
    /**
     * Not with `cron`.
     */
    every?: never;
};
export type IntervalTiming = {
    /**
     * From `'1s'` to `'1d'`.
     */
    every: Duration;
    /**
     * Not with `every`.
     */
    cron?: never;
    /**
     * Not with `every`.
     */
    timeZone?: never;
};
export type ScheduleTiming = CronTiming | IntervalTiming;
export type StoredScheduleTiming = {
    /**
     * Normalized: `MON-FRI` is stored as `1-5`.
     */
    cron: string | null;
    /**
     * With `cron`: the IANA case; an alias is kept as given.
     */
    timeZone: string | null;
    /**
     * Milliseconds.
     */
    every: number | null;
    /**
     * With `every`: the scheduled times are `everyFrom + n × every`.
     */
    everyFrom: Date | null;
};
export type NextScheduledTimesParams = {
    /**
     * A timing as written, or as read back.
     */
    timing: ScheduleTiming | StoredScheduleTiming;
    /**
     * 1 to 100. Default: 1.
     */
    count?: number | undefined;
    /**
     * Default: now, by the clock of this process. An input `{ every }` counts from
     * `after`, as a write at that moment would.
     */
    after?: Date | undefined;
};
export type Labels = Readonly<Record<string, string>>;
export type CatchUp = 'latest' | 'none';
export type Overlap = 'allow' | 'prevent';
export type DefinedIn = 'code' | 'database';
export type ScheduleRef<L extends LaneDefinition | string = LaneDefinition | string> = {
    /**
     * The lane, or its definition.
     */
    lane: L;
    /**
     * 1–64 printable ASCII characters, no space at either end; case-sensitive.
     */
    key: string;
};
export type ScheduleSettings = {
    /**
     * Default: `{}`.
     */
    labels?: Labels | undefined;
    /**
     * Default: `'latest'`.
     */
    catchUp?: CatchUp | undefined;
    /**
     * Default: `'allow'`.
     */
    overlap?: Overlap | undefined;
    /**
     * Up to `'1d'`, and up to `every`. Each job waits a fixed offset
     * below it, set by the key. Default: none.
     */
    jitter?: Duration | null | undefined;
};
export type ScheduleOptions<J extends LaneDefinition = LaneDefinition, P = JsonValue> = {
    lane: J;
    key: string;
    timing: ScheduleTiming;
} & ScheduleSettings & PayloadField<J, P>;
export type ScheduleDefinition<P = any> = Readonly<{
    lane: LaneDefinition<P>;
    key: string;
    timing: Readonly<ScheduleTiming>;
    payload: P;
}> & Readonly<ScheduleDefinitionSettings>;
export type InvalidScheduleField = {
    /**
     * The item's index in the call; 0 for a single one.
     */
    itemIndex: number;
    /**
     * The item's key, when it is a string.
     */
    key: string | null;
    /**
     * A path such as `timing.timeZone`, `timing.cron`, `payload`, `labels.tenant`, `key`.
     */
    field: string;
    /**
     * Why.
     */
    message: string;
};
export type ScheduleChange<J extends LaneDefinition | string = LaneDefinition | string> = ScheduleRef<J> & ScheduleSettings & {
    timing?: ScheduleTiming;
    payload?: HandlerPayload<J>;
};
export type ScheduleGetParams<L extends LaneDefinition | string = LaneDefinition | string> = {
    readonly schedule: ScheduleRef<L> | ScheduleDefinition<any>;
};
export type ScheduleCreateParams<C = any, J extends LaneDefinition = LaneDefinition, P = JsonValue> = {
    readonly connection: C;
    readonly schedule: ScheduleOptions<J, P>;
    readonly ifExists?: 'throw' | 'keep';
};
export type ScheduleCreateManyParams<C = any, J extends LaneDefinition = LaneDefinition, P = JsonValue> = {
    readonly connection: C;
    readonly schedules: readonly (ScheduleOptions<J, P> | ([DeclaredPayload<J>] extends [never] ? {
        lane: J;
        key: string;
        timing: ScheduleTiming;
        payload: JsonValue | Partial<Record<string, JsonValue>>;
    } & ScheduleSettings : never))[];
    readonly ifExists?: 'throw' | 'keep';
    readonly ifInvalid?: 'throw' | 'report';
};
export type ScheduleUpsertParams<C = any, J extends LaneDefinition = LaneDefinition, P = JsonValue> = {
    readonly connection: C;
    readonly schedule: ScheduleOptions<J, P>;
};
export type ScheduleUpsertManyParams<C = any, J extends LaneDefinition = LaneDefinition, P = JsonValue> = {
    readonly connection: C;
    readonly schedules: readonly (ScheduleOptions<J, P> | ([DeclaredPayload<J>] extends [never] ? {
        lane: J;
        key: string;
        timing: ScheduleTiming;
        payload: JsonValue | Partial<Record<string, JsonValue>>;
    } & ScheduleSettings : never))[];
    readonly ifInvalid?: 'throw' | 'report';
};
export type ScheduleRunNowParams<C = any, J extends LaneDefinition = LaneDefinition> = {
    readonly connection: C;
    readonly schedule: ScheduleRef<J> | ScheduleDefinition<HandlerPayload<J>>;
};
export type ScheduleUpdateParams<C = any, J extends LaneDefinition | string = LaneDefinition | string> = {
    readonly connection: C;
    readonly schedule: ScheduleChange<J>;
    readonly ifNotFound?: 'throw' | 'report';
};
export type ScheduleUpdateManyParams<C = any, J extends LaneDefinition | string = LaneDefinition | string> = {
    readonly connection: C;
    readonly schedules: readonly ScheduleChange<J>[];
    readonly ifNotFound?: 'throw' | 'report';
    readonly ifInvalid?: 'throw' | 'report';
};
export type ScheduleField = 'timing' | 'payload' | 'labels' | 'catchUp' | 'overlap' | 'jitter';
export type ScheduleWriteOutcome = 'created' | 'updated' | 'unchanged' | 'kept_existing' | 'not_found' | 'defined_in_code' | 'invalid';
export type ScheduleWriteResult = {
    /**
     * The lane name.
     */
    lane: string;
    /**
     * The key of the item.
     */
    key: string;
    /**
     * What the call did with the item.
     */
    outcome: ScheduleWriteOutcome;
    /**
     * Non-empty only for `'updated'`.
     */
    changedFields: ScheduleField[];
    /**
     * The next scheduled time after the write, by the database clock. Null while
     * paused, and for `'not_found'`, `'defined_in_code'` and `'invalid'`.
     */
    nextScheduledAt: Date | null;
    /**
     * Non-empty only for `'invalid'`.
     */
    invalidFields: InvalidScheduleField[];
};
export type DatabaseScheduleFiringOptions<J extends LaneDefinition = LaneDefinition> = {
    /**
     * The lane definition, from `defineLane()`: its jobs get its options.
     */
    lane: J;
};
export type DatabaseScheduleFiring<P = any> = Readonly<{
    lane: LaneDefinition<P>;
}>;
export type ScheduleScope = {
    lane: LaneDefinition | string;
    labels?: Labels | undefined;
    definedIn?: DefinedIn | undefined;
} | {
    labels: Labels;
    lane?: LaneDefinition | string | undefined;
    definedIn?: DefinedIn | undefined;
};
export type ScheduleTargets<C = any> = (InTransaction<C> & {
    schedule: ScheduleRef;
    schedules?: undefined;
    matching?: undefined;
    ifNotFound?: 'throw' | 'report' | undefined;
}) | (InTransaction<C> & {
    schedules: readonly ScheduleRef[];
    schedule?: undefined;
    matching?: undefined;
    ifNotFound?: 'throw' | 'report' | undefined;
}) | ((InTransaction<C> | InBatches) & {
    matching: ScheduleScope;
    schedule?: undefined;
    schedules?: undefined;
    ifNotFound?: undefined;
});
export type SchedulePauseParams<C = any> = ScheduleTargets<C> & {
    reason: string;
};
export type ScheduleRemoveParams<C = any> = ScheduleTargets<C> & {
    allowCodeDefined?: boolean | undefined;
    cancelWaitingJobs?: boolean | undefined;
};
export type ScheduleBulkResult = {
    /**
     * The schedules named or matched that exist.
     */
    matchedCount: number;
    /**
     * Of those, the ones that the call changed (a pause with a reason already there
     * changes nothing).
     */
    affectedCount: number;
    /**
     * With `ifNotFound: 'report'`: the named schedules that do not
     * exist. Otherwise empty.
     */
    notFound: {
        lane: string;
        key: string;
    }[];
};
export type ScheduleRemoveResult = ScheduleBulkResult & {
    cancelledJobCount: number;
};
export type MoveToLaneParams<C = any> = (InTransaction<C> | InBatches) & {
    from: LaneDefinition | string;
    to: LaneDefinition;
};
export type MoveToLaneResult = {
    /**
     * The schedules moved.
     */
    movedCount: number;
    /**
     * Keys left in `from` because `to` has them: the first 1000.
     */
    conflictingKeys: string[];
    /**
     * All the keys left in `from` because `to` has them.
     */
    conflictingCount: number;
};
export type SchedulePause = {
    /**
     * Why: the reason of `schedules.pause()`; `'paused_globally'` for a pause that a schema
     * migration converted.
     */
    reason: string;
    /**
     * When.
     */
    pausedAt: Date;
};
export type ScheduleLastJob = {
    /**
     * The job id.
     */
    id: string;
    /**
     * Its scheduled time.
     */
    scheduledAt: Date;
    /**
     * Added more than 1 minute after its due time (scheduled time + jitter offset).
     */
    late: boolean;
    /**
     * Live while the job exists; after cleanup, the status it ended with;
     * `'removed'`: deleted unfinished. A cancelled job is `'failed'` with `error.name` `'JobCancelledError'`.
     */
    status: JobStatus | 'removed';
    /**
     * When it completed or failed for good; kept after cleanup.
     */
    finishedAt: Date | null;
    /**
     * The job's last error (also while it waits for a retry); kept after cleanup.
     */
    error: JobError | null;
};
export type FiringProblem = {
    reason: 'no_runner';
    lastRunnerSeenAt: Date | null;
} | {
    reason: 'job_not_added';
    since: Date;
    scheduledAt: Date;
    failedTriesInARow: number;
    error: JobError;
};
export type ScheduleRecord<P = any> = {
    /**
     * The lane.
     */
    lane: string;
    /**
     * The key.
     */
    key: string;
    /**
     * Where it is defined.
     */
    definedIn: DefinedIn;
    /**
     * Code-defined: as the runner that fired it last has it.
     */
    timing: StoredScheduleTiming;
    /**
     * Absent from `list` without `includePayload`, and while no runner has stored the definition
     * of a code-defined schedule.
     */
    payload?: P;
    /**
     * Its labels.
     */
    labels: Labels;
    /**
     * Its catch-up rule.
     */
    catchUp: CatchUp;
    /**
     * Its overlap rule.
     */
    overlap: Overlap;
    /**
     * Milliseconds, or null.
     */
    jitter: number | null;
    /**
     * `pauses.length > 0`.
     */
    paused: boolean;
    /**
     * Oldest first.
     */
    pauses: readonly SchedulePause[];
    /**
     * The next scheduled time (without the jitter offset); null while paused.
     */
    nextScheduledAt: Date | null;
    /**
     * Database time minus the next due time (scheduled time + jitter offset), once
     * positive; else and while paused null. A few seconds is normal.
     */
    overdueMs: number | null;
    /**
     * The latest scheduled time that runners handled (added its job, or dropped it
     * for `overlap`).
     */
    lastScheduledAt: Date | null;
    /**
     * The job of the latest handled time that added one.
     */
    lastJob: ScheduleLastJob | null;
    /**
     * Jobs of scheduled times (not run-now jobs) that failed for good since the last
     * one that completed, in the order they ended. A cancelled job does not count. Settles within seconds of a job's
     * end.
     */
    failedJobsInARow: number;
    /**
     * Why runners do not add its jobs now; null while they can, and while
     * paused.
     */
    firingProblem: FiringProblem | null;
    /**
     * When its row was created.
     */
    createdAt: Date;
};
export type ScheduleFilter = {
    /**
     * One lane or several.
     */
    lane?: LaneDefinition | string | readonly (LaneDefinition | string)[] | undefined;
    /**
     * Schedules with all these labels.
     */
    labels?: Readonly<Record<string, string>> | undefined;
    /**
     * Only the schedules defined there.
     */
    definedIn?: DefinedIn | undefined;
    /**
     * Only the paused schedules, or only those not paused.
     */
    paused?: boolean | undefined;
    /**
     * An integer from 1. 1: the latest ended scheduled job failed.
     */
    minFailedJobsInARow?: number | undefined;
    /**
     * Schedules overdue by at least this.
     */
    minOverdue?: Duration | undefined;
    /**
     * Schedules with this firing problem.
     */
    firingProblem?: FiringProblem['reason'] | undefined;
};
export type ScheduleListParams<L extends LaneDefinition | string = LaneDefinition | string> = {
    /**
     * Default: every schedule.
     */
    filter?: (Omit<ScheduleFilter, 'lane'> & {
        lane?: L | readonly (LaneDefinition | string)[] | undefined;
    }) | undefined;
    /**
     * The most schedules of a page: an integer from 1 to 1000. Default: 100.
     */
    pageSize?: number | undefined;
    /**
     * The `nextCursor` of the previous page.
     */
    cursor?: string | null | undefined;
    /**
     * Default `'laneAndKey'`: each schedule exactly
     * once while you page. `'nextScheduledAt'`: the soonest first, then those without a next time (paused) by lane
     * and key; a schedule whose next time moves while you page can show twice or not at all.
     */
    orderBy?: 'laneAndKey' | 'nextScheduledAt' | undefined;
    /**
     * Default: `false`.
     */
    includePayload?: boolean | undefined;
};
export type SchedulePage<P = any> = {
    /**
     * By lane, then key.
     */
    schedules: readonly ScheduleRecord<P>[];
    /**
     * The cursor of the next page. Null: the last page.
     */
    nextCursor: string | null;
};
export type Dialect = 'mysql' | 'mariadb' | 'postgres';
export type AdapterSettings<D extends Dialect = Dialect> = {
    /**
     * The database that the library talks to. The first `start()` or call of `schema.migrate()`,
     * `schema.rollback()` or `schema.drop()` checks it against the server.
     */
    dialect: D;
    /**
     * Runs on a server below the supported minimum, with a warning.
     * Default: false.
     */
    allowUnsupportedDbVersion?: boolean;
    /**
     * MySQL and MariaDB: runs with a `sql_mode` that lacks a required
     * flag, or has `ALLOW_INVALID_DATES`, with a warning. Never with `NO_BACKSLASH_ESCAPES`. Default: false.
     */
    allowUnsupportedDbConfiguration?: boolean;
};
export type Adapter<C> = {
    /**
     * The database, as the app named it. The first `start()` or call of `schema.migrate()`,
     * `schema.rollback()` or `schema.drop()` of an instance checks it against the server.
     */
    dialect: Dialect;
    /**
     * A server below the supported minimum (MySQL 8.4, MariaDB 10.11,
     * PostgreSQL 15) logs a warning instead of a `ConfigError`.
     */
    allowUnsupportedDbVersion?: boolean;
    /**
     * MySQL and MariaDB: a `sql_mode` that lacks a required flag,
     * or has `ALLOW_INVALID_DATES`, logs a warning instead of a `ConfigError`. `NO_BACKSLASH_ESCAPES` is always one.
     */
    allowUnsupportedDbConfiguration?: boolean;
    /**
     * Used by sqlane: wraps a connection given to `enqueue`.
     */
    wrap: (connection: C) => Executor;
    /**
     * Used by sqlane: the queue's own pool.
     */
    queue: Executor;
    /**
     * Used by sqlane: runs func on
     * one connection of the queue's pool, then releases it.
     */
    withConnection: <T>(func: (executor: Executor) => Promise<T>) => Promise<T>;
    /**
     * Used by sqlane: runs func
     * in a `READ COMMITTED` transaction on a connection of the queue's pool.
     */
    queueTransaction: <T>(func: (executor: Executor) => Promise<T>) => Promise<T>;
    /**
     * Used by sqlane:
     * a pool → func in a transaction of its own; a connection or a client → func on it, in the caller's transaction.
     */
    inTransaction: <T>(connection: C, func: (executor: Executor) => Promise<T>) => Promise<T>;
    /**
     * Used by sqlane,
     * PostgreSQL: runs func, which sends one statement: a pool → on the pool, outside a transaction (the statement is
     * atomic); a connection or a client → on it, in the caller's transaction. Without it: `inTransaction`.
     */
    inStatement?: <T>(connection: C, func: (executor: Executor) => Promise<T>) => Promise<T>;
    /**
     * Used by sqlane, by the bulk methods of `sqlane.jobs`: a pool (or an ORM instance outside a transaction) → func
     * in a READ COMMITTED transaction of sqlane's own on it, decided synchronously; a connection or a client in a
     * transaction → `null`. Without it, a pool given as `connection` runs as a caller's connection, through
     * `inTransaction`.
     */
    poolTransaction?: <T>(connection: C, func: (executor: Executor) => Promise<T>) => Promise<T> | null;
    /**
     * Used by sqlane, after an enqueue on the
     * connection: calls onCommit once its transaction commits (at once when it has committed: a pool), never when it
     * rolls back. Returns false when the adapter cannot tell (a connection in the caller's transaction): sqlane then
     * re-probes until it sees the job. A call of onCommit without a commit costs one probe.
     */
    afterCommit?: (connection: C, onCommit: () => void) => boolean;
    /**
     * `withConnection` runs func in a transaction (an ORM that has no
     * connection outside one): the migration of PostgreSQL does not begin and commit one of its own.
     */
    transactionalConnection?: boolean;
    /**
     * PostgreSQL: hints by LISTEN/NOTIFY.
     */
    notify?: boolean;
    /**
     * Used by
     * sqlane, with `notify`: LISTEN on a connection of its own; resolves to the unlisten function.
     */
    listen?: (channel: string, onMessage: (message: string) => void) => Promise<() => Promise<void>>;
};
export type Executor = {
    /**
     * Runs a
     * SELECT: its rows.
     */
    query: (sql: string, params: readonly unknown[]) => Promise<readonly Record<string, unknown>[]>;
    /**
     * Runs an INSERT, UPDATE or DELETE:
     * the number of rows it changed.
     */
    run: (sql: string, params: readonly unknown[]) => Promise<number>;
};
export type SqlaneOptions<C> = {
    /**
     * The adapter of your driver or ORM, over the queue's own small pool, e.g.
     * `pgAdapter(queuePool, { dialect: 'postgres' })`.
     */
    adapter: Adapter<C>;
    /**
     * Defaults of `maxAttempts`, `maxStalls`, `backoff`, `retention` and `timeout`. A
     * definition overrides them.
     */
    defaults?: JobDefaults;
    /**
     * Default: null: polling only.
     */
    hint?: Hint | null;
    /**
     * Default: no logs. The default logger of the runner too.
     */
    logger?: Logger;
    /**
     * Gets every event: the job lifecycle of the runner of this
     * sqlane, and the sqlane's own (`cancelled`, `error`). A throw is logged.
     */
    onEvent?: (event: SqlaneEvent) => void;
    /**
     * Default: `'sqlane_'`.
     */
    tablePrefix?: string;
    /**
     * How often a started runner looks for due jobs when nothing wakes it. Default:
     * `'5s'`.
     */
    pollInterval?: Duration;
    /**
     * Default: 256 KiB.
     */
    maxPayloadBytes?: number;
    /**
     * Built-in deletion of the expired jobs, by the started runners. Default: true.
     */
    cleanup?: boolean;
    /**
     * How often a runner writes the progress of its jobs: positive. Default:
     * `'5s'`.
     */
    progressInterval?: Duration;
    /**
     * The largest progress value, in UTF-8 bytes of its JSON: an integer, 1 to
     * `maxPayloadBytes`. Default: `min(4096, maxPayloadBytes)`.
     */
    maxProgressBytes?: number;
    /**
     * How long a runner owns a running job without renewing it: the jobs of a
     * process that died are due again at most `leaseDuration + 2.1 × C` after it died, with `C` the smaller of 30 s
     * and a quarter of it. From `'10s'` to `'1d'`. Default: `'4m'`.
     */
    leaseDuration?: Duration;
};
export type RunnerOptions = {
    /**
     * The sqlane, from `createSqlane()`: its database, hint and events.
     */
    sqlane: Sqlane<any>;
    /**
     * The handlers that run at the same time in this runner. Default: 10.
     */
    localMaxConcurrency?: number;
    /**
     * Default: the logger of the sqlane. The queries of the sqlane log to the sqlane's.
     */
    logger?: Logger;
};
export type RunnerPauseParams = {
    /**
     * A lane definition, or the name of a lane.
     */
    lane: LaneDefinition | string;
};
export type RunnerGetLaneStatusParams = {
    /**
     * A lane definition, or the name of a lane. An unknown name: `mounted: false`.
     */
    lane: LaneDefinition | string;
};
export type RunnerGetScheduleStatusParams = {
    /**
     * Its lane and key, or its definition.
     */
    schedule: ScheduleRef | ScheduleDefinition<any>;
};
export type RunnerLaneStatus = {
    /**
     * A handler of the lane is mounted in this runner.
     */
    mounted: boolean;
    /**
     * `runner.pauseLocally()` holds the lane in this runner.
     */
    pausedLocally: boolean;
    /**
     * Its jobs that run in this runner, by any of its handlers.
     */
    running: number;
    /**
     * This runner starts the jobs of the lane by fair group now: its handler's
     * definition has `fairGroup`, with or without global limits. False without one, and while jobs of the lane bring
     * global limits that the definition does not have: it then starts the oldest first.
     */
    claimsByFairGroup: boolean;
    /**
     * A handler of the lane or a `defineDatabaseScheduleFiring({ lane })` is
     * mounted here: this runner fires the lane's database-defined schedules.
     */
    firesDatabaseSchedules: boolean;
};
export type RunnerScheduleStatus = {
    /**
     * The schedule is mounted in this runner: it fires here. A database-defined schedule is
     * never mounted: `RunnerLaneStatus.firesDatabaseSchedules` shows its firing.
     */
    mounted: boolean;
};
export type RunnerDrainParams = {
    /**
     * Default: `'10s'`.
     */
    timeout?: Duration;
    /**
     * Also runs the delayed jobs and the retries in backoff at once.
     */
    includeDelayed?: boolean;
};
export type DrainResult = {
    /**
     * Jobs that completed.
     */
    completed: number;
    /**
     * Failed attempts that were retried.
     */
    retried: number;
    /**
     * Jobs that failed for good.
     */
    failed: number;
};
export type CloseParams = {
    /**
     * From the call. Default: `'30s'`.
     */
    deadline?: Duration;
    /**
     * Default: `'release'`.
     */
    mode?: 'release' | 'abandon';
    /**
     * From the call: the latest time the process exits, at least the deadline. Default: the
     * deadline plus 4 minutes (`'4m30s'` with the default deadline).
     */
    exitsBy?: Duration;
};
export type SchemaMigrateParams = {
    /**
     * `'X.Y.Z'`: only the migrations tagged at or below it. From `'6.0.0'` up to the
     * installed version. Default: every migration.
     */
    targetVersion?: string;
    /**
     * Default: `'10m'`.
     */
    lockTimeout?: Duration;
};
export type SchemaMigrateResult = {
    /**
     * The ids of the migrations that it applied, in order. Empty: none was missing.
     */
    applied: string[];
};
export type SchemaRollbackParams = {
    /**
     * `'X.Y.Z'`: the migrations tagged above it are reverted. From `'6.0.0'` up to the
     * installed version.
     */
    targetVersion: string;
    /**
     * For the migration lock, and for each lock of a table. Default: `'10m'`.
     */
    lockTimeout?: Duration;
};
export type SchemaRollbackResult = {
    /**
     * The ids of the migrations that it reverted, newest first.
     */
    reverted: string[];
};
export type MigrationStatus = {
    /**
     * `missingRequired` is empty.
     */
    ok: boolean;
    /**
     * Not recorded, tagged up to the base of the installed major (`X.0.0`): the
     * queries of this version need them.
     */
    missingRequired: string[];
    /**
     * Not recorded, tagged above `X.0.0`: only the features that they serve need
     * them.
     */
    missingOptional: string[];
    /**
     * Recorded, unknown to this version: a newer version migrated.
     */
    unknownApplied: string[];
};
export type SchemaIssue = 'missing_table' | 'missing_column' | 'wrong_type' | 'wrong_nullability' | 'missing_index' | 'wrong_index';
export type SchemaProblem = {
    /**
     * With its prefix.
     */
    table: string;
    /**
     * The column of a column issue.
     */
    column?: string;
    /**
     * The index of an index issue, with its prefix (MySQL's primary key: `PRIMARY`).
     */
    index?: string;
    /**
     * What is wrong.
     */
    issue: SchemaIssue;
    /**
     * For a wrong type, nullability or index: what this version expects.
     */
    expected?: string;
    /**
     * For a wrong type, nullability or index: what the catalog has.
     */
    found?: string;
    /**
     * False: from a migration tagged above the base of the installed major (`X.0.0`).
     */
    required: boolean;
};
export type SchemaProblems = {
    /**
     * No problem with `required: true`.
     */
    ok: boolean;
    /**
     * Every problem, required or not.
     */
    problems: SchemaProblem[];
};
export type SchemaDropParams = {
    /**
     * For the migration lock, and for the locks of the tables. Default: `'10m'`.
     */
    lockTimeout?: Duration;
};
export type SchemaDropResult = {
    /**
     * The tables that existed, in drop order: `<prefix>migrations` last.
     */
    dropped: string[];
};
export type LaneStatsResult = {
    /**
     * One entry per lane with jobs in any status, and per globally paused lane, sorted by
     * `lane`.
     */
    lanes: LaneStats[];
};
export type LaneStats = {
    /**
     * The name of the lane.
     */
    lane: string;
    /**
     * The jobs that wait for their run time or for a worker.
     */
    pending: number;
    /**
     * The due jobs that wait because one of their global limits is full.
     */
    blocked: number;
    /**
     * The pending jobs that are due now.
     */
    due: number;
    /**
     * The jobs that run now.
     */
    running: number;
    /**
     * Timed out, the handler has not settled.
     */
    stuck: number;
    /**
     * The failed jobs that sqlane still keeps.
     */
    failed: number;
    /**
     * The completed jobs that sqlane still keeps.
     */
    completed: number;
    /**
     * How long the oldest due pending job has waited, in ms. Null: no job is due.
     * A paused lane counts too: filter on `pausedGlobally` in alerts.
     */
    oldestDueAgeMs: number | null;
    /**
     * `lanes.pauseGlobally()` paused it: no process claims its jobs.
     */
    pausedGlobally: boolean;
};
export type JobError = {
    /**
     * The `name` of the error, as a string: not always an exported class (`StalledError`).
     */
    name: string;
    /**
     * The `message` of the error, or the thrown value as a string.
     */
    message: string;
    /**
     * At most 8,192 UTF-16 code units (`String#length`).
     */
    stack?: string;
    /**
     * The string `code` of the thrown error, if it had one.
     */
    code?: string;
    /**
     * The `details` of a `FatalJobError`: JSON, at most 16 KiB.
     */
    details?: JsonValue;
};
export type JobStatus = 'pending' | 'blocked' | 'running' | 'completed' | 'failed';
export type JobConcurrencyLimit = {
    /**
     * The name of the limit.
     */
    limit: string;
    /**
     * The key value, as `limit.key()` got it (`'42'` of `order.key(42)`). Null: the limit
     * itself, without a key.
     */
    key: string | null;
    /**
     * The max of the limit, frozen at enqueue.
     */
    max: number;
};
export type JobRateLimit = {
    /**
     * The name of the limit.
     */
    limit: string;
    /**
     * The key value. Null: the limit itself, without a key.
     */
    key: string | null;
    /**
     * The max of the limit, frozen at enqueue.
     */
    max: number;
    /**
     * Its period, in ms.
     */
    per: number;
    /**
     * Its burst.
     */
    burst: number;
    /**
     * The cost of this job.
     */
    cost: number;
};
export type BlockedOn = {
    type: 'concurrency';
    limit: string;
    key: string | null;
} | {
    type: 'rate';
    limit: string;
    key: string | null;
};
export type JobRecord<P = any> = {
    /**
     * The full job id.
     */
    id: string;
    /**
     * The lane.
     */
    lane: string;
    /**
     * The state when read. `blocked`: one of its global limits is full. `pending`: it waits
     * for its run time or for a worker. In a lane without a `fairGroup`, a job becomes `blocked` once a runner tries to
     * start it.
     */
    status: JobStatus;
    /**
     * The finished attempts: a completion, a retry or a failure each add one. A `reset`
     * retry and `jobs.rerun` set it to 0.
     */
    attemptsMade: number;
    /**
     * Set at enqueue; a `one_more` retry changes it.
     */
    maxAttempts: number;
    /**
     * The times its lease ended while it ran. A `reset` retry and `jobs.rerun` set it to 0.
     */
    stalls: number;
    /**
     * The stalls it survives: set at enqueue; a `one_more` retry changes it.
     */
    maxStalls: number;
    /**
     * When the job is due, or was: its place in line; a running or finished job, the due time of
     * its last run. A blocked job keeps it; after a `RateLimitedError` on a global rate key, the due time of the run
     * that was rate limited. `jobs.retry` and `jobs.rerun` set it to when the job is due again (truncated to the
     * millisecond on PostgreSQL); a cancelled job that never ran keeps its due time.
     */
    runAt: Date;
    /**
     * The time of the insert, not of the commit.
     */
    enqueuedAt: Date;
    /**
     * The start of its last run. Null: it never ran.
     */
    startedAt: Date | null;
    /**
     * When it completed or failed for good.
     */
    finishedAt: Date | null;
    /**
     * From when cleanup may delete the finished job.
     */
    expiresAt: Date | null;
    /**
     * The schedule that added the job, from its id. Null: not a job of a schedule.
     */
    schedule: JobSchedule | null;
    /**
     * Running and timed out, by the last state written.
     */
    stuck: boolean;
    /**
     * The last error written to the job: of a failed attempt, a stall, a
     * `RateLimitedError` on a global rate key of the job, or `jobs.cancel` (`JobCancelledError`). Kept when the job
     * later completes.
     */
    lastError: JobError | null;
    /**
     * Its global concurrency limits: the limit name and
     * the key value (null: the limit itself), with their maxes; sorted by the full key `<limit>:<key>` (the lock
     * order).
     */
    globalConcurrencyLimits: readonly JobConcurrencyLimit[];
    /**
     * Its rate limits: the limit name and the key value (null: the
     * limit itself), `per` in ms; sorted by the full rate key.
     */
    globalRateLimits: readonly JobRateLimit[];
    /**
     * What a blocked job waits for. Null when it is not blocked. Its `type` may
     * gain members in a minor.
     */
    blockedOn: BlockedOn | null;
    /**
     * Its reply address. Null: the job never had one. `type` may gain members in a minor: a `switch`
     * needs a `default`. `lane`: the reply lane. `correlation`: as given at enqueue, null when not given. `requestJob`:
     * the job that the client enqueued: this job, unless reached by forwarding. `forwardedToJobId`: the next step that
     * took over the reply, null if not forwarded. `lastReplyJobId`: the last reply job added, null before any.
     */
    replyTo: {
        type: 'lane';
        lane: string;
        correlation: JsonValue;
        requestJob: {
            id: string;
            lane: string;
        };
        forwardedToJobId: string | null;
        lastReplyJobId: string | null;
    } | null;
    /**
     * The latest progress of its current run, and the
     * database time of the write that stored it. Null unless the job is running and its run has written progress.
     */
    progress: {
        value: JsonValue;
        updatedAt: Date;
    } | null;
    /**
     * Absent when not asked for, or when the database holds no payload for the job.
     */
    payload?: P;
};
export type JobFilter<J extends LaneDefinition | string = LaneDefinition | string> = {
    lane: J;
    status?: JobStatus | readonly JobStatus[] | undefined;
    replyLane?: LaneDefinition | string | undefined;
    scheduleKey?: string | undefined;
} | {
    lane?: undefined;
    replyLane: LaneDefinition | string;
    status?: JobStatus | readonly JobStatus[] | undefined;
    scheduleKey?: undefined;
};
export type JobGetParams = {
    /**
     * The full id, as `enqueue` returns it: `<lane>:<dedupeKey>`, a schedule's job id, or a ULID.
     */
    jobId: string;
};
export type JobListParams<J extends LaneDefinition | string = LaneDefinition | string> = {
    /**
     * Which jobs: a lane, a reply lane, or both; their statuses.
     */
    filter: JobFilter<J>;
    /**
     * The most jobs of a page: an integer from 1 to 1000. Default: 100.
     */
    pageSize?: number | undefined;
    /**
     * The `nextCursor` of the previous page. Null or absent: the first page.
     */
    cursor?: string | null | undefined;
    /**
     * Default: `false`.
     */
    includePayload?: boolean | undefined;
};
export type JobPage<P = any> = {
    /**
     * Newest first.
     */
    jobs: JobRecord<P>[];
    /**
     * The cursor of the next page. Null: the last page.
     */
    nextCursor: string | null;
};
export type JobScope = {
    lane: LaneDefinition | string;
    status?: JobStatus | readonly JobStatus[] | undefined;
    replyLane?: LaneDefinition | string | undefined;
} | {
    lane?: undefined;
    replyLane: LaneDefinition | string;
    status?: JobStatus | readonly JobStatus[] | undefined;
};
export type InTransaction<C = any> = {
    /**
     * A client in your transaction: the write runs in it and its owner commits. Or a pool: a
     * READ COMMITTED transaction of sqlane's own on it. Required.
     */
    connection: C;
    /**
     * `'atomic'` (default): one transaction.
     */
    mode?: 'atomic' | undefined;
};
export type InBatches = {
    /**
     * Transactions of up to 1000 rows each, on sqlane's own pool.
     */
    mode: 'batches';
    /**
     * None: the batches run on sqlane's own pool.
     */
    connection?: undefined;
};
export type JobTargets<C = any> = (InTransaction<C> & {
    jobIds: readonly string[];
    matching?: undefined;
    ifIgnored?: 'report' | 'throw' | undefined;
}) | ((InTransaction<C> | InBatches) & {
    matching: JobScope;
    jobIds?: undefined;
    ifIgnored?: undefined;
});
export type BulkParams<C = any> = JobTargets<C> & {
    includeAffectedJobIds?: boolean | undefined;
};
export type RetryParams<C = any> = BulkParams<C> & {
    budget?: 'reset' | 'one_more' | undefined;
};
export type LanePauseParams<C = any> = {
    /**
     * A client in your transaction: the change commits with it. Or a pool: sqlane writes at once.
     * Required.
     */
    connection: C;
    /**
     * A lane definition, or the name of a lane.
     */
    lane: LaneDefinition | string;
};
export type BulkIgnoredJob = {
    /**
     * The id, as given.
     */
    jobId: string;
    /**
     * `not_found`: no such job. `status`: a status that the
     * operation does not change. `no_payload`: a job without a payload, which a retry or a rerun cannot run. More
     * reasons may come in a minor version.
     */
    reason: 'not_found' | 'status' | 'no_payload';
    /**
     * The status of the job, with `status` and `no_payload`.
     */
    status?: JobStatus;
};
export type BulkResult = {
    /**
     * The jobs that it changed.
     */
    affectedCount: number;
    /**
     * Their ids, in no order: with `includeAffectedJobIds`.
     */
    affectedJobIds?: string[];
    /**
     * With `jobIds`: one entry per distinct id that it did not change, in the
     * order of their first appearance. Empty for a filter.
     */
    ignoredJobs: BulkIgnoredJob[];
};
export type JobKeyStatsParams = {
    /**
     * Only the keys of this limit, its keyless row
     * too: a definition (of its type), or a limit name (of both types, unless `type` narrows it). A name that no key
     * uses returns no key. Default: every limit.
     */
    limit?: ConcurrencyLimit | RateLimit | string | undefined;
    /**
     * Only the keys of this type. Default: all types.
     */
    type?: 'concurrency' | 'rate' | undefined;
    /**
     * The most keys returned: 1 to 1000. Default: 100.
     */
    top?: number | undefined;
    /**
     * `blocked` (default): by the oldest blocked job. `held`: the
     * concurrency keys with held or lingering slots by their oldest slot, then the other concurrency keys, then the
     * rate keys, by their oldest blocked job. `held` rejects with `type: 'rate'` or a rate limit.
     */
    orderBy?: 'blocked' | 'held' | undefined;
};
export type KeyStats = {
    type: 'concurrency';
    limit: string;
    key: string | null;
    max: number | null;
    held: number;
    lingering: number;
    blocked: number;
    blockedTruncated: boolean;
    oldestBlockedAgeMs: number | null;
    oldestHeldAgeMs: number | null;
} | {
    type: 'rate';
    limit: string;
    key: string | null;
    blocked: number;
    blockedTruncated: boolean;
    oldestBlockedAgeMs: number;
    nextStartInMs: number;
};
export type JobKeyStatsResult = {
    /**
     * The keys that match `limit` and `type`, worst first by `orderBy`, at most `top`; ties by
     * the stored key in byte order.
     */
    keys: KeyStats[];
    /**
     * More keys matched than `top`.
     */
    truncated: boolean;
};
export type LaneFairGroupStatsParams = {
    /**
     * A lane definition, or the name of a lane.
     */
    lane: LaneDefinition | string;
    /**
     * The most groups returned: 1 to 1000. Default: 100.
     */
    top?: number | undefined;
    /**
     * `oldestDue` (default): by the oldest due job, the groups
     * without a due job last. `pending`: by the pending jobs.
     */
    orderBy?: 'oldestDue' | 'pending' | undefined;
};
export type FairGroupStats = {
    /**
     * The group; null: the jobs without one.
     */
    fairGroup: string | null;
    /**
     * Its pending jobs, due or not, not blocked.
     */
    pending: number;
    /**
     * Its pending jobs that are due now.
     */
    due: number;
    /**
     * Its due jobs that wait because one of their global limits is full.
     */
    blocked: number;
    /**
     * Its jobs that run now, in the whole cluster.
     */
    running: number;
    /**
     * How long its oldest due pending job has waited, in ms. Null: none due.
     */
    oldestDueAgeMs: number | null;
};
export type LaneFairGroupStatsResult = {
    /**
     * Worst first, by `orderBy`, at most `top`; ties by the group in byte order,
     * the null group last.
     */
    fairGroups: FairGroupStats[];
    /**
     * More groups matched than `top`.
     */
    truncated: boolean;
};
export type FailedJobPayload = {
    /**
     * The job that
     * failed for good. Its `maxAttempts`: set at enqueue; a `one_more` retry changes it.
     */
    job: {
        id: string;
        lane: string;
        payload: any;
        attempt: number;
        maxAttempts: number;
    };
    /**
     * The last error.
     */
    error: JobError;
};
export type Sqlane<C> = import('./sqlane.js').Sqlane<C>;
/**
 * The proof that a handler forwarded its reply: return it from the handler. Opaque; only `forwardReply()` creates one.
 * @template [R=unknown]
 * @typedef {{ readonly nextJob: EnqueueResult, readonly [forwardedReplyBrand]: R }} ForwardedReply `nextJob`: the next
 *     step's job; `created: false` when an earlier run of this job forwarded.
 */
/**
 * The settings of a lane in the process that runs it: those of `defineHandler()` beside `lane` and `handler`.
 * @typedef {object} HandlerSettings
 * @property {number | undefined} [fairShareWeight] 1–1000. The lane's share of the free slots of the runner.
 *     Default: 1.
 * @property {readonly ConcurrencyLimit[] | undefined} [localConcurrencyLimits] Limits that each runner counts for
 *     its own jobs. A job starts only while every one of them has room.
 * @property {readonly RateLimit[] | undefined} [localRateLimits] Rate limits that each runner counts for its own
 *     starts: keyless.
 */
/**
 * The input of `defineHandler()`: the lane, its handler, and the lane's settings in this process. The handler's payload
 * and result are typed by the lane, in any key order.
 * @template {LaneDefinition} [J=LaneDefinition] The lane definition.
 * @typedef {{ lane: J, handler: Handler<HandlerPayload<J>, HandlerResult<J>> } & HandlerSettings} HandlerOptions
 */
/**
 * The result of `defineHandler()`: how a process runs the jobs of a lane, with the fields of its input. Frozen.
 * @template [P=any] The payload of the lane.
 * @typedef {Readonly<{ lane: LaneDefinition<P>, handler: Handler<P> }> & Readonly<HandlerSettings>} LaneHandler
 */
/**
 * @typedef {object} ConcurrencyLimitOptions
 * @property {string} name Matches `^[a-z][a-z0-9_.-]{0,127}$`.
 * @property {number} max 1–1000. The most jobs that hold the limit at once.
 */
/**
 * The result of `defineConcurrencyLimit()`. Frozen.
 * @typedef {Readonly<ConcurrencyLimitOptions> & {
 *     readonly key: (value: string | number) => ConcurrencyLimitKey,
 * }} ConcurrencyLimit
 */
/**
 * A key of a global limit, `<limit name>:<value>`: each key counts its own jobs. The result of `limit.key()`.
 * @typedef {Readonly<{ limit: ConcurrencyLimit, key: string }>} ConcurrencyLimitKey
 */
/**
 * @typedef {object} RateLimitOptions
 * @property {string} name Matches `^[a-z][a-z0-9_.-]{0,127}$`.
 * @property {number} max 1–1,000,000. The most starts per `per`, on average: one every `per / max`.
 * @property {Duration} per 1 ms to 7 d.
 * @property {number} [burst] 1–`max`. The starts that may come at once after a pause. Default: 1.
 */
/**
 * The result of `defineRateLimit()`. Frozen.
 * @typedef {Readonly<{ name: string, max: number, per: number, burst: number }> & {
 *     readonly key: (value: string | number, options?: RateLimitKeyOptions) => RateLimitKey,
 *     readonly cost: (cost: number) => RateLimitKey,
 * }} RateLimit `per` in milliseconds. `key(value, { cost })`: a key of a global limit, each with its own count;
 *     `cost(n)`: the limit itself. A cost (1 to `burst`, default 1) is the starts that a job takes.
 */
/**
 * The options of `limit.key(value, options)` of a rate limit.
 * @typedef {object} RateLimitKeyOptions
 * @property {number} [cost] The starts that a job takes: 1 to `burst`. Default: 1.
 */
/**
 * A key of a global rate limit at a cost: the result of `limit.key()`, or of `limit.cost()` (`key` null: the limit
 * itself).
 * @typedef {Readonly<{ limit: RateLimit, key: string | null, cost: number }>} RateLimitKey
 */
/**
 * The instance defaults; a definition overrides them.
 * @typedef {object} JobDefaults
 * @property {number} [maxAttempts] The runs of a job before it fails for good. Default: 3.
 * @property {number} [maxStalls] The stalls that a job survives. Default: 2.
 * @property {Backoff} [backoff] The wait before the next attempt: a rule, or a function. Default:
 *     `{ type: 'exponential', delay: '5s', maxDelay: '1h', jitter: 0.2 }`.
 * @property {Retention} [retention] How long a finished job is kept. Default: `{ completed: '1h', failed: '30d' }`.
 * @property {Duration} [timeout] Aborts the handler's `signal` after it. No default.
 */
/**
 * A pub/sub that wakes the other processes. Only an optimization: a lost message delays a job until the next poll.
 * @typedef {object} Hint
 * @property {(channel: string, message: string) => Promise<void>} publish Sends a message on a channel.
 * @property {(channel: string, onMessage: (message: string) => void) => Promise<() => Promise<void>>} subscribe
 *     Resolves to the unsubscribe function.
 */
/**
 * A method of a `Logger`: the fields of the entry, then its message.
 * @typedef {(object: object, message?: string) => void} LogFn
 */
/**
 * A pino-compatible logger. An entry about an error has it in the field `err`, which pino serializes by default.
 * @typedef {object} Logger
 * @property {LogFn} debug Transient errors that sqlane retried at once.
 * @property {LogFn} info Recoveries, such as schedules that add their jobs again after a database error.
 * @property {LogFn} warn What sqlane works around: a clock skew, a server below the supported version.
 * @property {LogFn} error Failed operations, such as a failed job; also an `error` event.
 */
/**
 * The fields of every job event that come from its job's id.
 * @typedef {object} JobEventScheduleFields
 * @property {JobSchedule | null} schedule The schedule that added the job. Null: not a job of a schedule.
 */
/**
 * An event of a job, by `type`, as `onEvent` gets it: with its `schedule`.
 * @typedef {JobEventFields & JobEventScheduleFields} JobEvent
 */
/**
 * The operation of an `error` event: what failed (docs/api.md › Events says when each happens). May grow in a minor:
 * give a `switch` on it a `default` branch.
 * @typedef {'after_commit' | 'backoff' | 'delete_expired_jobs' | 'dispatch' | 'drain' | 'error_details'
 *     | 'failure_job' | 'fold_schedule_ends' | 'hint_listen' | 'hint_message' | 'hint_publish' | 'hint_unsubscribe'
 *     | 'mark_timed_out' | 'progress_value' | 'progress_write' | 'read_payloads' | 'recover_stale_jobs' | 'release'
 *     | 'renew_leases' | 'reply_job' | 'resume' | 'run_job' | 'schedule_defined_in_database' | 'schedule_fire'
 *     | 'server_check' | 'start_job' | 'unblock' | 'write_result'} ErrorOperation
 */
/**
 * An `error` event: an operation failed. sqlane logs it too; it never rejects a call of yours.
 * @typedef {object} ErrorEvent
 * @property {'error'} type The event type.
 * @property {ErrorOperation} operation What failed.
 * @property {unknown} error The error.
 */
/**
 * An event, by `type`: of a job, of a schedule, or an error.
 * @typedef {JobEvent | ScheduleFiredEvent | ScheduleJobNotAddedEvent | ErrorEvent} SqlaneEvent
 */
/**
 * A runner could not add the job of a scheduled time: sqlane refused it (a payload over `maxPayloadBytes`, a lane's
 * `fairGroup` or limit function that threw). The runner tries again, 5 s backing off to 60 s; the schedule shows
 * `firingProblem: 'job_not_added'` until a job is added.
 * @typedef {object} ScheduleJobNotAddedEvent
 * @property {'schedule_job_not_added'} type The event type.
 * @property {string} lane The lane of the schedule.
 * @property {string} scheduleKey The key of the schedule.
 * @property {Date} scheduledAt The scheduled time whose job was refused.
 * @property {number} failedTriesInARow The refused tries of the runners in a row, this one included.
 * @property {JobError} error Why sqlane refused the job.
 */
/**
 * A scheduled time was handled: once in the cluster, by the process that decided it.
 * @typedef {object} ScheduleFiredEvent
 * @property {'schedule_fired'} type The event type.
 * @property {string} lane The lane of the schedule.
 * @property {string} scheduleKey The key of the schedule.
 * @property {Date} scheduledAt The scheduled time.
 * @property {boolean} late The job was added more than 1 minute after its due time (scheduled time + jitter offset).
 * @property {string | null} jobId The job of the time. Null: `overlap: 'prevent'` dropped the time.
 */
/**
 * The schedule of a job, read from the job id.
 * @typedef {object} JobSchedule
 * @property {string} key The schedule key; the schedule's lane is the job's lane.
 * @property {Date} scheduledAt The scheduled time the job is for; for `'run_now'`, when it was added.
 * @property {'scheduled_time' | 'run_now'} addedBy What added the job.
 */
/**
 * Wall-clock times: a 5-field cron read on the clock of `timeZone`.
 * @typedef {object} CronTiming
 * @property {string} cron 5 fields: minute, hour, day of month, month, day of week; or a macro such as `@daily`.
 * @property {string} [timeZone] An IANA name. Default: `'UTC'`.
 * @property {never} [every] Not with `cron`.
 */
/**
 * Elapsed time: every `every`. No zone, no DST. Code-defined: counted from 1970-01-01T00:00Z, the same in every
 * process and release.
 * @typedef {object} IntervalTiming
 * @property {Duration} every From `'1s'` to `'1d'`.
 * @property {never} [cron] Not with `every`.
 * @property {never} [timeZone] Not with `every`.
 */
/**
 * When a schedule adds its jobs: exactly one form.
 * @typedef {CronTiming | IntervalTiming} ScheduleTiming
 */
/**
 * A timing as read back: flat and nullable. All of `cron` and `every` null: a form this version cannot read, or a
 * code-defined schedule whose definition no runner has stored yet, until a runner mounts it.
 * @typedef {object} StoredScheduleTiming
 * @property {string | null} cron Normalized: `MON-FRI` is stored as `1-5`.
 * @property {string | null} timeZone With `cron`: the IANA case; an alias is kept as given.
 * @property {number | null} every Milliseconds.
 * @property {Date | null} everyFrom With `every`: the scheduled times are `everyFrom + n × every`.
 */
/**
 * The params of `nextScheduledTimes()`.
 * @typedef {object} NextScheduledTimesParams
 * @property {ScheduleTiming | StoredScheduleTiming} timing A timing as written, or as read back.
 * @property {number | undefined} [count] 1 to 100. Default: 1.
 * @property {Date | undefined} [after] Default: now, by the clock of this process. An input `{ every }` counts from
 *     `after`, as a write at that moment would.
 */
/**
 * Names (1–64 characters: a letter, then letters, digits, `_`, `.`, `-`) to values (1–128 characters). At most 16.
 * @typedef {Readonly<Record<string, string>>} Labels
 */
/**
 * What a runner does with scheduled times that passed while no runner fired the schedule. `'latest'`: one job for the
 * latest of them, if at most 1 day old. `'none'`: no job for them.
 * @typedef {'latest' | 'none'} CatchUp
 */
/**
 * `'allow'`: jobs of one schedule may overlap. `'prevent'`: a scheduled time adds no job while any job of the schedule
 * is pending, blocked or running; that time is dropped.
 * @typedef {'allow' | 'prevent'} Overlap
 */
/**
 * Where a schedule is defined: by `defineSchedule()` in code, or stored as data.
 * @typedef {'code' | 'database'} DefinedIn
 */
/**
 * A schedule's name: the lane and the key. A `ScheduleDefinition` is accepted as one.
 * @template {LaneDefinition | string} [L=LaneDefinition | string]
 * @typedef {object} ScheduleRef
 * @property {L} lane The lane, or its definition.
 * @property {string} key 1–64 printable ASCII characters, no space at either end; case-sensitive.
 */
/**
 * The fields of a schedule other than its identity, timing and payload.
 * @typedef {object} ScheduleSettings
 * @property {Labels | undefined} [labels] Default: `{}`.
 * @property {CatchUp | undefined} [catchUp] Default: `'latest'`.
 * @property {Overlap | undefined} [overlap] Default: `'allow'`.
 * @property {Duration | null | undefined} [jitter] Up to `'1d'`, and up to `every`. Each job waits a fixed offset
 *     below it, set by the key. Default: none.
 */
/**
 * A schedule as code and the database take it: the input of `defineSchedule()`, and each schedule of
 * `schedules.create`, `createMany`, `upsert` and `upsertMany`. The same literal fits both: moving a schedule between
 * code and the database is a copy-paste.
 * @template {LaneDefinition} [J=LaneDefinition] The lane definition: it types the payload.
 * @template [P=JsonValue] The payload of an untyped lane.
 * @typedef {{ lane: J, key: string, timing: ScheduleTiming } & ScheduleSettings & PayloadField<J, P>} ScheduleOptions
 *     `key`: 1–64 printable ASCII characters, no space at either end. `payload`: required, `{}` for none; must survive
 *     JSON (within `maxPayloadBytes` for a database-defined one, checked against the lane's `fairGroup` and limit
 *     functions at the write).
 */
/**
 * The result of `defineSchedule()`: a timing that adds a job of its lane at each scheduled time. Frozen, its payload
 * too.
 * @template [P=any] The payload of each job.
 * @typedef {Readonly<{ lane: LaneDefinition<P>, key: string, timing: Readonly<ScheduleTiming>, payload: P }>
 *     & Readonly<ScheduleDefinitionSettings>} ScheduleDefinition
 */
/**
 * A field of a schedule that is not valid.
 * @typedef {object} InvalidScheduleField
 * @property {number} itemIndex The item's index in the call; 0 for a single one.
 * @property {string | null} key The item's key, when it is a string.
 * @property {string} field A path such as `timing.timeZone`, `timing.cron`, `payload`, `labels.tenant`, `key`.
 * @property {string} message Why.
 */
/**
 * The input of `update` and `updateMany`: the lane and key, and the fields to change. An omitted field keeps its value.
 * @template {LaneDefinition | string} [J=LaneDefinition | string]
 * @typedef {ScheduleRef<J> & ScheduleSettings & { timing?: ScheduleTiming, payload?: HandlerPayload<J> }}
 *     ScheduleChange `timing` and `payload`: replaced whole, never merged.
 */
/**
 * The params of `schedules.get()`.
 * @template {LaneDefinition | string} [L=LaneDefinition | string]
 * @typedef {{ readonly schedule: ScheduleRef<L> | ScheduleDefinition<any> }} ScheduleGetParams `schedule`: its lane
 *     and key, or its definition.
 */
/**
 * The params of `schedules.create()`.
 * @template [C=any]
 * @template {LaneDefinition} [J=LaneDefinition]
 * @template [P=JsonValue]
 * @typedef {{
 *     readonly connection: C,
 *     readonly schedule: ScheduleOptions<J, P>,
 *     readonly ifExists?: 'throw' | 'keep',
 * }} ScheduleCreateParams `ifExists`: when the lane has a schedule with the key, of either kind: `'throw'` (default,
 *     `ScheduleAlreadyExistsError`) or `'keep'` (outcome `'kept_existing'`).
 */
/**
 * The params of `schedules.createMany()`: 1 to 1000 schedules of one lane, with different keys. On an untyped lane a
 * schedule that does not fit the inferred `P` may have any JSON payload (see `EnqueueManyParams`).
 * @template [C=any]
 * @template {LaneDefinition} [J=LaneDefinition]
 * @template [P=JsonValue]
 * @typedef {{
 *     readonly connection: C,
 *     readonly schedules: readonly (ScheduleOptions<J, P> | ([DeclaredPayload<J>] extends [never]
 *         ? { lane: J, key: string, timing: ScheduleTiming, payload: JsonValue | Partial<Record<string, JsonValue>> }
 *             & ScheduleSettings
 *         : never))[],
 *     readonly ifExists?: 'throw' | 'keep',
 *     readonly ifInvalid?: 'throw' | 'report',
 * }} ScheduleCreateManyParams `ifInvalid`: `'throw'` (default: one invalid item rejects the call, nothing written) or
 *     `'report'` (outcome `'invalid'`, the others written).
 */
/**
 * The params of `schedules.upsert()`.
 * @template [C=any]
 * @template {LaneDefinition} [J=LaneDefinition]
 * @template [P=JsonValue]
 * @typedef {{ readonly connection: C, readonly schedule: ScheduleOptions<J, P> }} ScheduleUpsertParams
 */
/**
 * The params of `schedules.upsertMany()`: 1 to 1000 schedules of one lane, with different keys. On an untyped lane a
 * schedule that does not fit the inferred `P` may have any JSON payload (see `EnqueueManyParams`).
 * @template [C=any]
 * @template {LaneDefinition} [J=LaneDefinition]
 * @template [P=JsonValue]
 * @typedef {{
 *     readonly connection: C,
 *     readonly schedules: readonly (ScheduleOptions<J, P> | ([DeclaredPayload<J>] extends [never]
 *         ? { lane: J, key: string, timing: ScheduleTiming, payload: JsonValue | Partial<Record<string, JsonValue>> }
 *             & ScheduleSettings
 *         : never))[],
 *     readonly ifInvalid?: 'throw' | 'report',
 * }} ScheduleUpsertManyParams `ifInvalid`: `'throw'` (default) or `'report'` (outcome `'invalid'`, the others written).
 */
/**
 * The params of `schedules.runNow()`.
 * @template [C=any]
 * @template {LaneDefinition} [J=LaneDefinition]
 * @typedef {{
 *     readonly connection: C,
 *     readonly schedule: ScheduleRef<J> | ScheduleDefinition<HandlerPayload<J>>,
 * }} ScheduleRunNowParams `schedule`: its lane definition and key, or its definition.
 */
/**
 * The params of `schedules.update()`.
 * @template [C=any]
 * @template {LaneDefinition | string} [J=LaneDefinition | string]
 * @typedef {{
 *     readonly connection: C,
 *     readonly schedule: ScheduleChange<J>,
 *     readonly ifNotFound?: 'throw' | 'report',
 * }} ScheduleUpdateParams `ifNotFound`: `'throw'` (default, `ScheduleNotFoundError`) or `'report'` (outcome
 *     `'not_found'`).
 */
/**
 * The params of `schedules.updateMany()`: 1 to 1000 schedules of one lane, with different keys.
 * @template [C=any]
 * @template {LaneDefinition | string} [J=LaneDefinition | string]
 * @typedef {{
 *     readonly connection: C,
 *     readonly schedules: readonly ScheduleChange<J>[],
 *     readonly ifNotFound?: 'throw' | 'report',
 *     readonly ifInvalid?: 'throw' | 'report',
 * }} ScheduleUpdateManyParams `ifInvalid`: `'throw'` (default: one invalid item rejects the call, nothing written) or
 *     `'report'` (outcome `'invalid'`, the others written).
 */
/**
 * A field that a write changed. May gain members in a minor.
 * @typedef {'timing' | 'payload' | 'labels' | 'catchUp' | 'overlap' | 'jitter'} ScheduleField
 */
/**
 * What a write did to a schedule. May gain members in a minor. `'updated'`: a stored field changed (see
 * `changedFields`). `'unchanged'`: every given value equals the stored one, nothing written. `'kept_existing'`: create
 * with `ifExists: 'keep'` found the key. `'not_found'`: update with `ifNotFound: 'report'`. `'defined_in_code'`:
 * `upsertMany` or `updateMany` named a code-defined schedule, not written. `'invalid'`: `ifInvalid: 'report'`, not
 * written (see `invalidFields`).
 * @typedef {'created' | 'updated' | 'unchanged' | 'kept_existing' | 'not_found' | 'defined_in_code' | 'invalid'}
 *     ScheduleWriteOutcome
 */
/**
 * The result of a write of one schedule: one per item, in order.
 * @typedef {object} ScheduleWriteResult
 * @property {string} lane The lane name.
 * @property {string} key The key of the item.
 * @property {ScheduleWriteOutcome} outcome What the call did with the item.
 * @property {ScheduleField[]} changedFields Non-empty only for `'updated'`.
 * @property {Date | null} nextScheduledAt The next scheduled time after the write, by the database clock. Null while
 *     paused, and for `'not_found'`, `'defined_in_code'` and `'invalid'`.
 * @property {InvalidScheduleField[]} invalidFields Non-empty only for `'invalid'`.
 */
/**
 * The input of `defineDatabaseScheduleFiring()`.
 * @template {LaneDefinition} [J=LaneDefinition]
 * @typedef {object} DatabaseScheduleFiringOptions
 * @property {J} lane The lane definition, from `defineLane()`: its jobs get its options.
 */
/**
 * A mount part from `defineDatabaseScheduleFiring()`: the runner fires the database-defined schedules of the lane
 * without running its jobs. Frozen.
 * @template [P=any]
 * @typedef {Readonly<{ lane: LaneDefinition<P> }>} DatabaseScheduleFiring
 */
/**
 * Which schedules `matching` selects: `lane` or `labels` (non-empty), or both. Code-defined schedules are included
 * unless `definedIn` says otherwise.
 * @typedef {{
 *     lane: LaneDefinition | string,
 *     labels?: Labels | undefined,
 *     definedIn?: DefinedIn | undefined,
 * } | {
 *     labels: Labels,
 *     lane?: LaneDefinition | string | undefined,
 *     definedIn?: DefinedIn | undefined,
 * }} ScheduleScope
 */
/**
 * The schedules that `schedules.pause()`, `resume()` and `remove()` change, and where they write: exactly one of
 * `schedule`, `schedules` (1 to 1000, any lanes) and `matching`. `schedule` and `schedules` in one transaction on
 * `connection`, with `ifNotFound`: `'throw'` (default, `ScheduleNotFoundError`, nothing written) or `'report'` (listed
 * in `notFound`). `matching`: in one transaction on `connection`, or, with `mode: 'batches'` and no `connection`, in
 * transactions of 1000 on sqlane's own pool.
 * @template [C=any]
 * @typedef {(InTransaction<C> & {
 *     schedule: ScheduleRef,
 *     schedules?: undefined,
 *     matching?: undefined,
 *     ifNotFound?: 'throw' | 'report' | undefined,
 * }) | (InTransaction<C> & {
 *     schedules: readonly ScheduleRef[],
 *     schedule?: undefined,
 *     matching?: undefined,
 *     ifNotFound?: 'throw' | 'report' | undefined,
 * }) | ((InTransaction<C> | InBatches) & {
 *     matching: ScheduleScope,
 *     schedule?: undefined,
 *     schedules?: undefined,
 *     ifNotFound?: undefined,
 * })} ScheduleTargets
 */
/**
 * The params of `schedules.pause()` and `resume()`.
 * @template [C=any]
 * @typedef {ScheduleTargets<C> & { reason: string }} SchedulePauseParams `reason`: 1 to 64 printable ASCII
 *     characters, no space at either end. A schedule is paused while it has a reason; a resume removes one.
 */
/**
 * The params of `schedules.remove()`.
 * @template [C=any]
 * @typedef {ScheduleTargets<C> & {
 *     allowCodeDefined?: boolean | undefined,
 *     cancelWaitingJobs?: boolean | undefined,
 * }} ScheduleRemoveParams `allowCodeDefined`: lets the call remove code-defined schedules; without it, naming or
 *     matching one throws `ScheduleDefinedInCodeError` and nothing is removed. `cancelWaitingJobs`: also cancel their
 *     pending and blocked jobs (waiting for a retry included), as `jobs.cancel()` does, in the same transaction.
 */
/**
 * The result of `schedules.pause()`, `resume()` and `remove()`.
 * @typedef {object} ScheduleBulkResult
 * @property {number} matchedCount The schedules named or matched that exist.
 * @property {number} affectedCount Of those, the ones that the call changed (a pause with a reason already there
 *     changes nothing).
 * @property {{ lane: string, key: string }[]} notFound With `ifNotFound: 'report'`: the named schedules that do not
 *     exist. Otherwise empty.
 */
/**
 * The result of `schedules.remove()`.
 * @typedef {ScheduleBulkResult & { cancelledJobCount: number }} ScheduleRemoveResult `cancelledJobCount`: the jobs
 *     that `cancelWaitingJobs` cancelled.
 */
/**
 * The params of `schedules.moveToLane()`.
 * @template [C=any]
 * @typedef {(InTransaction<C> | InBatches) & { from: LaneDefinition | string, to: LaneDefinition }} MoveToLaneParams
 */
/**
 * The result of `schedules.moveToLane()`.
 * @typedef {object} MoveToLaneResult
 * @property {number} movedCount The schedules moved.
 * @property {string[]} conflictingKeys Keys left in `from` because `to` has them: the first 1000.
 * @property {number} conflictingCount All the keys left in `from` because `to` has them.
 */
/**
 * A pause of a schedule.
 * @typedef {object} SchedulePause
 * @property {string} reason Why: the reason of `schedules.pause()`; `'paused_globally'` for a pause that a schema
 *     migration converted.
 * @property {Date} pausedAt When.
 */
/**
 * The job of the latest handled scheduled time.
 * @typedef {object} ScheduleLastJob
 * @property {string} id The job id.
 * @property {Date} scheduledAt Its scheduled time.
 * @property {boolean} late Added more than 1 minute after its due time (scheduled time + jitter offset).
 * @property {JobStatus | 'removed'} status Live while the job exists; after cleanup, the status it ended with;
 *     `'removed'`: deleted unfinished. A cancelled job is `'failed'` with `error.name` `'JobCancelledError'`.
 * @property {Date | null} finishedAt When it completed or failed for good; kept after cleanup.
 * @property {JobError | null} error The job's last error (also while it waits for a retry); kept after cleanup.
 */
/**
 * Why runners do not add the schedule's jobs now. May gain members.
 * @typedef {{ reason: 'no_runner', lastRunnerSeenAt: Date | null }
 *     | { reason: 'job_not_added', since: Date, scheduledAt: Date, failedTriesInARow: number, error: JobError }}
 *     FiringProblem
 */
/**
 * A schedule as the database has it, from `sqlane.schedules.get()` and `list()`.
 * @template [P=any]
 * @typedef {object} ScheduleRecord
 * @property {string} lane The lane.
 * @property {string} key The key.
 * @property {DefinedIn} definedIn Where it is defined.
 * @property {StoredScheduleTiming} timing Code-defined: as the runner that fired it last has it.
 * @property {P} [payload] Absent from `list` without `includePayload`, and while no runner has stored the definition
 *     of a code-defined schedule.
 * @property {Labels} labels Its labels.
 * @property {CatchUp} catchUp Its catch-up rule.
 * @property {Overlap} overlap Its overlap rule.
 * @property {number | null} jitter Milliseconds, or null.
 * @property {boolean} paused `pauses.length > 0`.
 * @property {readonly SchedulePause[]} pauses Oldest first.
 * @property {Date | null} nextScheduledAt The next scheduled time (without the jitter offset); null while paused.
 * @property {number | null} overdueMs Database time minus the next due time (scheduled time + jitter offset), once
 *     positive; else and while paused null. A few seconds is normal.
 * @property {Date | null} lastScheduledAt The latest scheduled time that runners handled (added its job, or dropped it
 *     for `overlap`).
 * @property {ScheduleLastJob | null} lastJob The job of the latest handled time that added one.
 * @property {number} failedJobsInARow Jobs of scheduled times (not run-now jobs) that failed for good since the last
 *     one that completed, in the order they ended. A cancelled job does not count. Settles within seconds of a job's
 *     end.
 * @property {FiringProblem | null} firingProblem Why runners do not add its jobs now; null while they can, and while
 *     paused.
 * @property {Date} createdAt When its row was created.
 */
/**
 * Which schedules `sqlane.schedules.list()` reads: those that match every field given.
 * @typedef {object} ScheduleFilter
 * @property {LaneDefinition | string | readonly (LaneDefinition | string)[] | undefined} [lane] One lane or several.
 * @property {Readonly<Record<string, string>> | undefined} [labels] Schedules with all these labels.
 * @property {DefinedIn | undefined} [definedIn] Only the schedules defined there.
 * @property {boolean | undefined} [paused] Only the paused schedules, or only those not paused.
 * @property {number | undefined} [minFailedJobsInARow] An integer from 1. 1: the latest ended scheduled job failed.
 * @property {Duration | undefined} [minOverdue] Schedules overdue by at least this.
 * @property {FiringProblem['reason'] | undefined} [firingProblem] Schedules with this firing problem.
 */
/**
 * The params of `sqlane.schedules.list()`. Page with `list({ ...params, cursor: page.nextCursor })`.
 * @template {LaneDefinition | string} [L=LaneDefinition | string] The lane of `filter.lane`: it types the payloads.
 * @typedef {object} ScheduleListParams
 * @property {(Omit<ScheduleFilter, 'lane'> & { lane?: L | readonly (LaneDefinition | string)[] | undefined })
 *     | undefined} [filter] Default: every schedule.
 * @property {number | undefined} [pageSize] The most schedules of a page: an integer from 1 to 1000. Default: 100.
 * @property {string | null | undefined} [cursor] The `nextCursor` of the previous page.
 * @property {'laneAndKey' | 'nextScheduledAt' | undefined} [orderBy] Default `'laneAndKey'`: each schedule exactly
 *     once while you page. `'nextScheduledAt'`: the soonest first, then those without a next time (paused) by lane
 *     and key; a schedule whose next time moves while you page can show twice or not at all.
 * @property {boolean | undefined} [includePayload] Default: `false`.
 */
/**
 * A page of `sqlane.schedules.list()`.
 * @template [P=any]
 * @typedef {object} SchedulePage
 * @property {readonly ScheduleRecord<P>[]} schedules By lane, then key.
 * @property {string | null} nextCursor The cursor of the next page. Null: the last page.
 */
/**
 * The SQL dialect: the database family.
 * @typedef {'mysql' | 'mariadb' | 'postgres'} Dialect
 */
/**
 * The options that every adapter factory takes: each `<Lib>AdapterOptions` is `AdapterSettings<D>` and its own.
 * @template {Dialect} [D=Dialect] The dialects of the adapter.
 * @typedef {object} AdapterSettings
 * @property {D} dialect The database that the library talks to. The first `start()` or call of `schema.migrate()`,
 *     `schema.rollback()` or `schema.drop()` checks it against the server.
 * @property {boolean} [allowUnsupportedDbVersion] Runs on a server below the supported minimum, with a warning.
 *     Default: false.
 * @property {boolean} [allowUnsupportedDbConfiguration] MySQL and MariaDB: runs with a `sql_mode` that lacks a required
 *     flag, or has `ALLOW_INVALID_DATES`, with a warning. Never with `NO_BACKSLASH_ESCAPES`. Default: false.
 */
/**
 * Internal: may change in any release. The connections that `enqueue` accepts (C), and the queue's own pool. Made by
 * an adapter factory (`pgAdapter()`, `knexAdapter()`, …).
 * @template C
 * @typedef {object} Adapter
 * @property {Dialect} dialect The database, as the app named it. The first `start()` or call of `schema.migrate()`,
 *     `schema.rollback()` or `schema.drop()` of an instance checks it against the server.
 * @property {boolean} [allowUnsupportedDbVersion] A server below the supported minimum (MySQL 8.4, MariaDB 10.11,
 *     PostgreSQL 15) logs a warning instead of a `ConfigError`.
 * @property {boolean} [allowUnsupportedDbConfiguration] MySQL and MariaDB: a `sql_mode` that lacks a required flag,
 *     or has `ALLOW_INVALID_DATES`, logs a warning instead of a `ConfigError`. `NO_BACKSLASH_ESCAPES` is always one.
 * @property {(connection: C) => Executor} wrap Used by sqlane: wraps a connection given to `enqueue`.
 * @property {Executor} queue Used by sqlane: the queue's own pool.
 * @property {<T>(func: (executor: Executor) => Promise<T>) => Promise<T>} withConnection Used by sqlane: runs func on
 *     one connection of the queue's pool, then releases it.
 * @property {<T>(func: (executor: Executor) => Promise<T>) => Promise<T>} queueTransaction Used by sqlane: runs func
 *     in a `READ COMMITTED` transaction on a connection of the queue's pool.
 * @property {<T>(connection: C, func: (executor: Executor) => Promise<T>) => Promise<T>} inTransaction Used by sqlane:
 *     a pool → func in a transaction of its own; a connection or a client → func on it, in the caller's transaction.
 * @property {<T>(connection: C, func: (executor: Executor) => Promise<T>) => Promise<T>} [inStatement] Used by sqlane,
 *     PostgreSQL: runs func, which sends one statement: a pool → on the pool, outside a transaction (the statement is
 *     atomic); a connection or a client → on it, in the caller's transaction. Without it: `inTransaction`.
 * @property {<T>(connection: C, func: (executor: Executor) => Promise<T>) => Promise<T> | null} [poolTransaction]
 *     Used by sqlane, by the bulk methods of `sqlane.jobs`: a pool (or an ORM instance outside a transaction) → func
 *     in a READ COMMITTED transaction of sqlane's own on it, decided synchronously; a connection or a client in a
 *     transaction → `null`. Without it, a pool given as `connection` runs as a caller's connection, through
 *     `inTransaction`.
 * @property {(connection: C, onCommit: () => void) => boolean} [afterCommit] Used by sqlane, after an enqueue on the
 *     connection: calls onCommit once its transaction commits (at once when it has committed: a pool), never when it
 *     rolls back. Returns false when the adapter cannot tell (a connection in the caller's transaction): sqlane then
 *     re-probes until it sees the job. A call of onCommit without a commit costs one probe.
 * @property {boolean} [transactionalConnection] `withConnection` runs func in a transaction (an ORM that has no
 *     connection outside one): the migration of PostgreSQL does not begin and commit one of its own.
 * @property {boolean} [notify] PostgreSQL: hints by LISTEN/NOTIFY.
 * @property {(channel: string, onMessage: (message: string) => void) => Promise<() => Promise<void>>} [listen] Used by
 *     sqlane, with `notify`: LISTEN on a connection of its own; resolves to the unlisten function.
 */
/**
 * Internal: may change in any release. Runs SQL. Used by sqlane, through an adapter.
 * @typedef {object} Executor
 * @property {(sql: string, params: readonly unknown[]) => Promise<readonly Record<string, unknown>[]>} query Runs a
 *     SELECT: its rows.
 * @property {(sql: string, params: readonly unknown[]) => Promise<number>} run Runs an INSERT, UPDATE or DELETE:
 *     the number of rows it changed.
 */
/**
 * @template C
 * @typedef {object} SqlaneOptions
 * @property {Adapter<C>} adapter The adapter of your driver or ORM, over the queue's own small pool, e.g.
 *     `pgAdapter(queuePool, { dialect: 'postgres' })`.
 * @property {JobDefaults} [defaults] Defaults of `maxAttempts`, `maxStalls`, `backoff`, `retention` and `timeout`. A
 *     definition overrides them.
 * @property {Hint | null} [hint] Default: null: polling only.
 * @property {Logger} [logger] Default: no logs. The default logger of the runner too.
 * @property {(event: SqlaneEvent) => void} [onEvent] Gets every event: the job lifecycle of the runner of this
 *     sqlane, and the sqlane's own (`cancelled`, `error`). A throw is logged.
 * @property {string} [tablePrefix] Default: `'sqlane_'`.
 * @property {Duration} [pollInterval] How often a started runner looks for due jobs when nothing wakes it. Default:
 *     `'5s'`.
 * @property {number} [maxPayloadBytes] Default: 256 KiB.
 * @property {boolean} [cleanup] Built-in deletion of the expired jobs, by the started runners. Default: true.
 * @property {Duration} [progressInterval] How often a runner writes the progress of its jobs: positive. Default:
 *     `'5s'`.
 * @property {number} [maxProgressBytes] The largest progress value, in UTF-8 bytes of its JSON: an integer, 1 to
 *     `maxPayloadBytes`. Default: `min(4096, maxPayloadBytes)`.
 * @property {Duration} [leaseDuration] How long a runner owns a running job without renewing it: the jobs of a
 *     process that died are due again at most `leaseDuration + 2.1 × C` after it died, with `C` the smaller of 30 s
 *     and a quarter of it. From `'10s'` to `'1d'`. Default: `'4m'`.
 */
/**
 * The input of `createRunner()`.
 * @typedef {object} RunnerOptions
 * @property {Sqlane<any>} sqlane The sqlane, from `createSqlane()`: its database, hint and events.
 * @property {number} [localMaxConcurrency] The handlers that run at the same time in this runner. Default: 10.
 * @property {Logger} [logger] Default: the logger of the sqlane. The queries of the sqlane log to the sqlane's.
 */
/**
 * The params of `runner.pauseLocally()` and `resumeLocally()`.
 * @typedef {object} RunnerPauseParams
 * @property {LaneDefinition | string} lane A lane definition, or the name of a lane.
 */
/**
 * The params of `runner.getLaneStatus()`.
 * @typedef {object} RunnerGetLaneStatusParams
 * @property {LaneDefinition | string} lane A lane definition, or the name of a lane. An unknown name: `mounted: false`.
 */
/**
 * The params of `runner.getScheduleStatus()`.
 * @typedef {object} RunnerGetScheduleStatusParams
 * @property {ScheduleRef | ScheduleDefinition<any>} schedule Its lane and key, or its definition.
 */
/**
 * A lane in this process: `runner.getLaneStatus()`.
 * @typedef {object} RunnerLaneStatus
 * @property {boolean} mounted A handler of the lane is mounted in this runner.
 * @property {boolean} pausedLocally `runner.pauseLocally()` holds the lane in this runner.
 * @property {number} running Its jobs that run in this runner, by any of its handlers.
 * @property {boolean} claimsByFairGroup This runner starts the jobs of the lane by fair group now: its handler's
 *     definition has `fairGroup`, with or without global limits. False without one, and while jobs of the lane bring
 *     global limits that the definition does not have: it then starts the oldest first.
 * @property {boolean} firesDatabaseSchedules A handler of the lane or a `defineDatabaseScheduleFiring({ lane })` is
 *     mounted here: this runner fires the lane's database-defined schedules.
 */
/**
 * A schedule in this process: `runner.getScheduleStatus()`.
 * @typedef {object} RunnerScheduleStatus
 * @property {boolean} mounted The schedule is mounted in this runner: it fires here. A database-defined schedule is
 *     never mounted: `RunnerLaneStatus.firesDatabaseSchedules` shows its firing.
 */
/**
 * The params of `runner.drain()`.
 * @typedef {object} RunnerDrainParams
 * @property {Duration} [timeout] Default: `'10s'`.
 * @property {boolean} [includeDelayed] Also runs the delayed jobs and the retries in backoff at once.
 */
/**
 * @typedef {object} DrainResult
 * @property {number} completed Jobs that completed.
 * @property {number} retried Failed attempts that were retried.
 * @property {number} failed Jobs that failed for good.
 */
/**
 * The params of `runner.close()` and `sqlane.close()`.
 * @typedef {object} CloseParams
 * @property {Duration} [deadline] From the call. Default: `'30s'`.
 * @property {'release' | 'abandon'} [mode] Default: `'release'`.
 * @property {Duration} [exitsBy] From the call: the latest time the process exits, at least the deadline. Default: the
 *     deadline plus 4 minutes (`'4m30s'` with the default deadline).
 */
/**
 * The params of `schema.migrate()`.
 * @typedef {object} SchemaMigrateParams
 * @property {string} [targetVersion] `'X.Y.Z'`: only the migrations tagged at or below it. From `'6.0.0'` up to the
 *     installed version. Default: every migration.
 * @property {Duration} [lockTimeout] Default: `'10m'`.
 */
/**
 * The result of `schema.migrate()`.
 * @typedef {object} SchemaMigrateResult
 * @property {string[]} applied The ids of the migrations that it applied, in order. Empty: none was missing.
 */
/**
 * The params of `schema.rollback()`.
 * @typedef {object} SchemaRollbackParams
 * @property {string} targetVersion `'X.Y.Z'`: the migrations tagged above it are reverted. From `'6.0.0'` up to the
 *     installed version.
 * @property {Duration} [lockTimeout] For the migration lock, and for each lock of a table. Default: `'10m'`.
 */
/**
 * The result of `schema.rollback()`.
 * @typedef {object} SchemaRollbackResult
 * @property {string[]} reverted The ids of the migrations that it reverted, newest first.
 */
/**
 * What `schema.migrate()` would do, by the records of the migrations.
 * @typedef {object} MigrationStatus
 * @property {boolean} ok `missingRequired` is empty.
 * @property {string[]} missingRequired Not recorded, tagged up to the base of the installed major (`X.0.0`): the
 *     queries of this version need them.
 * @property {string[]} missingOptional Not recorded, tagged above `X.0.0`: only the features that they serve need
 *     them.
 * @property {string[]} unknownApplied Recorded, unknown to this version: a newer version migrated.
 */
/**
 * @typedef {'missing_table' | 'missing_column' | 'wrong_type' | 'wrong_nullability' | 'missing_index' | 'wrong_index'}
 *     SchemaIssue
 */
/**
 * @typedef {object} SchemaProblem
 * @property {string} table With its prefix.
 * @property {string} [column] The column of a column issue.
 * @property {string} [index] The index of an index issue, with its prefix (MySQL's primary key: `PRIMARY`).
 * @property {SchemaIssue} issue What is wrong.
 * @property {string} [expected] For a wrong type, nullability or index: what this version expects.
 * @property {string} [found] For a wrong type, nullability or index: what the catalog has.
 * @property {boolean} required False: from a migration tagged above the base of the installed major (`X.0.0`).
 */
/**
 * Whether the queries of this version find what they need, by the catalog.
 * @typedef {object} SchemaProblems
 * @property {boolean} ok No problem with `required: true`.
 * @property {SchemaProblem[]} problems Every problem, required or not.
 */
/**
 * The params of `schema.drop()`.
 * @typedef {object} SchemaDropParams
 * @property {Duration} [lockTimeout] For the migration lock, and for the locks of the tables. Default: `'10m'`.
 */
/**
 * The result of `schema.drop()`.
 * @typedef {object} SchemaDropResult
 * @property {string[]} dropped The tables that existed, in drop order: `<prefix>migrations` last.
 */
/**
 * The result of `sqlane.lanes.stats()`.
 * @typedef {object} LaneStatsResult
 * @property {LaneStats[]} lanes One entry per lane with jobs in any status, and per globally paused lane, sorted by
 *     `lane`.
 */
/**
 * The counts of one lane, from `sqlane.lanes.stats()`.
 * @typedef {object} LaneStats
 * @property {string} lane The name of the lane.
 * @property {number} pending The jobs that wait for their run time or for a worker.
 * @property {number} blocked The due jobs that wait because one of their global limits is full.
 * @property {number} due The pending jobs that are due now.
 * @property {number} running The jobs that run now.
 * @property {number} stuck Timed out, the handler has not settled.
 * @property {number} failed The failed jobs that sqlane still keeps.
 * @property {number} completed The completed jobs that sqlane still keeps.
 * @property {number | null} oldestDueAgeMs How long the oldest due pending job has waited, in ms. Null: no job is due.
 *     A paused lane counts too: filter on `pausedGlobally` in alerts.
 * @property {boolean} pausedGlobally `lanes.pauseGlobally()` paused it: no process claims its jobs.
 */
/**
 * An error as sqlane stores it: the last error of a job, and the error of a failure job.
 * @typedef {object} JobError
 * @property {string} name The `name` of the error, as a string: not always an exported class (`StalledError`).
 * @property {string} message The `message` of the error, or the thrown value as a string.
 * @property {string} [stack] At most 8,192 UTF-16 code units (`String#length`).
 * @property {string} [code] The string `code` of the thrown error, if it had one.
 * @property {JsonValue} [details] The `details` of a `FatalJobError`: JSON, at most 16 KiB.
 */
/**
 * The state of a job. `blocked`: due, but one of its global limits is full now. `pending`: it waits for its run time or
 * for a worker. New members come only in a major. A cancelled job is `failed`.
 * @typedef {'pending' | 'blocked' | 'running' | 'completed' | 'failed'} JobStatus
 */
/**
 * A global concurrency limit of a job, as `JobRecord` and `JobInfo` show it.
 * @typedef {object} JobConcurrencyLimit
 * @property {string} limit The name of the limit.
 * @property {string | null} key The key value, as `limit.key()` got it (`'42'` of `order.key(42)`). Null: the limit
 *     itself, without a key.
 * @property {number} max The max of the limit, frozen at enqueue.
 */
/**
 * A global rate limit of a job, as `JobRecord` shows it.
 * @typedef {object} JobRateLimit
 * @property {string} limit The name of the limit.
 * @property {string | null} key The key value. Null: the limit itself, without a key.
 * @property {number} max The max of the limit, frozen at enqueue.
 * @property {number} per Its period, in ms.
 * @property {number} burst Its burst.
 * @property {number} cost The cost of this job.
 */
/**
 * What a blocked job waits for: a key of a global concurrency limit, or of a global rate limit; each by its limit's
 * name and its key value (null: the limit itself, without a key). `type` may gain members in a minor: a `switch` needs
 * a `default`.
 * @typedef {{ type: 'concurrency', limit: string, key: string | null }
 *     | { type: 'rate', limit: string, key: string | null }} BlockedOn
 */
/**
 * A job as the database has it, from `sqlane.jobs`.
 * @template [P=any]
 * @typedef {object} JobRecord
 * @property {string} id The full job id.
 * @property {string} lane The lane.
 * @property {JobStatus} status The state when read. `blocked`: one of its global limits is full. `pending`: it waits
 *     for its run time or for a worker. In a lane without a `fairGroup`, a job becomes `blocked` once a runner tries to
 *     start it.
 * @property {number} attemptsMade The finished attempts: a completion, a retry or a failure each add one. A `reset`
 *     retry and `jobs.rerun` set it to 0.
 * @property {number} maxAttempts Set at enqueue; a `one_more` retry changes it.
 * @property {number} stalls The times its lease ended while it ran. A `reset` retry and `jobs.rerun` set it to 0.
 * @property {number} maxStalls The stalls it survives: set at enqueue; a `one_more` retry changes it.
 * @property {Date} runAt When the job is due, or was: its place in line; a running or finished job, the due time of
 *     its last run. A blocked job keeps it; after a `RateLimitedError` on a global rate key, the due time of the run
 *     that was rate limited. `jobs.retry` and `jobs.rerun` set it to when the job is due again (truncated to the
 *     millisecond on PostgreSQL); a cancelled job that never ran keeps its due time.
 * @property {Date} enqueuedAt The time of the insert, not of the commit.
 * @property {Date | null} startedAt The start of its last run. Null: it never ran.
 * @property {Date | null} finishedAt When it completed or failed for good.
 * @property {Date | null} expiresAt From when cleanup may delete the finished job.
 * @property {JobSchedule | null} schedule The schedule that added the job, from its id. Null: not a job of a schedule.
 * @property {boolean} stuck Running and timed out, by the last state written.
 * @property {JobError | null} lastError The last error written to the job: of a failed attempt, a stall, a
 *     `RateLimitedError` on a global rate key of the job, or `jobs.cancel` (`JobCancelledError`). Kept when the job
 *     later completes.
 * @property {readonly JobConcurrencyLimit[]} globalConcurrencyLimits Its global concurrency limits: the limit name and
 *     the key value (null: the limit itself), with their maxes; sorted by the full key `<limit>:<key>` (the lock
 *     order).
 * @property {readonly JobRateLimit[]} globalRateLimits Its rate limits: the limit name and the key value (null: the
 *     limit itself), `per` in ms; sorted by the full rate key.
 * @property {BlockedOn | null} blockedOn What a blocked job waits for. Null when it is not blocked. Its `type` may
 *     gain members in a minor.
 * @property {{
 *     type: 'lane',
 *     lane: string,
 *     correlation: JsonValue,
 *     requestJob: { id: string, lane: string },
 *     forwardedToJobId: string | null,
 *     lastReplyJobId: string | null,
 * } | null} replyTo Its reply address. Null: the job never had one. `type` may gain members in a minor: a `switch`
 *     needs a `default`. `lane`: the reply lane. `correlation`: as given at enqueue, null when not given. `requestJob`:
 *     the job that the client enqueued: this job, unless reached by forwarding. `forwardedToJobId`: the next step that
 *     took over the reply, null if not forwarded. `lastReplyJobId`: the last reply job added, null before any.
 * @property {{ value: JsonValue, updatedAt: Date } | null} progress The latest progress of its current run, and the
 *     database time of the write that stored it. Null unless the job is running and its run has written progress.
 * @property {P} [payload] Absent when not asked for, or when the database holds no payload for the job.
 */
/**
 * Which jobs `sqlane.jobs.list()` reads: one lane, optionally narrowed by `replyLane` or to the jobs of one of its
 * schedules (`scheduleKey`); or one reply lane across all lanes, so a client finds its jobs in the lanes of a
 * service's pipeline. Without `lane`, payloads are typed `any`.
 * @template {LaneDefinition | string} [J=LaneDefinition | string]
 * @typedef {{
 *     lane: J,
 *     status?: JobStatus | readonly JobStatus[] | undefined,
 *     replyLane?: LaneDefinition | string | undefined,
 *     scheduleKey?: string | undefined,
 * } | {
 *     lane?: undefined,
 *     replyLane: LaneDefinition | string,
 *     status?: JobStatus | readonly JobStatus[] | undefined,
 *     scheduleKey?: undefined,
 * }} JobFilter `lane`: a lane, or its definition. `status`: one status, or a non-empty list; default: every status.
 *     `replyLane`: a reply lane, or its definition: the jobs whose `replyTo.lane` it is, also after a forward.
 *     `scheduleKey`: with `lane`, the jobs of the lane's schedule with this key (not of a longer key).
 */
/**
 * The params of `sqlane.jobs.get()`.
 * @typedef {object} JobGetParams
 * @property {string} jobId The full id, as `enqueue` returns it: `<lane>:<dedupeKey>`, a schedule's job id, or a ULID.
 */
/**
 * The params of `sqlane.jobs.list()`. Page with `list({ ...params, cursor: page.nextCursor })`.
 * @template {LaneDefinition | string} [J=LaneDefinition | string]
 * @typedef {object} JobListParams
 * @property {JobFilter<J>} filter Which jobs: a lane, a reply lane, or both; their statuses.
 * @property {number | undefined} [pageSize] The most jobs of a page: an integer from 1 to 1000. Default: 100.
 * @property {string | null | undefined} [cursor] The `nextCursor` of the previous page. Null or absent: the first page.
 * @property {boolean | undefined} [includePayload] Default: `false`.
 */
/**
 * A page of `sqlane.jobs.list()`.
 * @template [P=any]
 * @typedef {object} JobPage
 * @property {JobRecord<P>[]} jobs Newest first.
 * @property {string | null} nextCursor The cursor of the next page. Null: the last page.
 */
/**
 * The jobs of a filter of a bulk method of `sqlane.jobs` (`matching`): as `jobs.list` takes them, one lane, optionally
 * narrowed by `replyLane`, or one reply lane across all lanes.
 * @typedef {{
 *     lane: LaneDefinition | string,
 *     status?: JobStatus | readonly JobStatus[] | undefined,
 *     replyLane?: LaneDefinition | string | undefined,
 * } | {
 *     lane?: undefined,
 *     replyLane: LaneDefinition | string,
 *     status?: JobStatus | readonly JobStatus[] | undefined,
 * }} JobScope `lane`: a lane, or its definition. `replyLane`: a reply lane, or its definition. `status`: one status, or
 *     a non-empty list, of those that the method changes; default: all of them.
 */
/**
 * A write in one transaction: the caller's, or sqlane's own on a pool. Shared by the writes that take a `connection`.
 * @template [C=any]
 * @typedef {object} InTransaction
 * @property {C} connection A client in your transaction: the write runs in it and its owner commits. Or a pool: a
 *     READ COMMITTED transaction of sqlane's own on it. Required.
 * @property {'atomic' | undefined} [mode] `'atomic'` (default): one transaction.
 */
/**
 * A write of many rows in short transactions of sqlane's own, on its own pool: not atomic. No `connection`.
 * @typedef {object} InBatches
 * @property {'batches'} mode Transactions of up to 1000 rows each, on sqlane's own pool.
 * @property {undefined} [connection] None: the batches run on sqlane's own pool.
 */
/**
 * The jobs that a bulk method of `sqlane.jobs` changes, and where it writes. `jobIds`: up to 1000 full job ids, in one
 * transaction on `connection`. `matching`: every job of a filter, in one transaction on `connection`, or, with
 * `mode: 'batches'` and no `connection`, in short transactions on sqlane's own pool.
 * @template [C=any]
 * @typedef {(InTransaction<C> & {
 *     jobIds: readonly string[],
 *     matching?: undefined,
 *     ifIgnored?: 'report' | 'throw' | undefined,
 * }) | ((InTransaction<C> | InBatches) & {
 *     matching: JobScope,
 *     jobIds?: undefined,
 *     ifIgnored?: undefined,
 * })} JobTargets `jobIds` or `matching`, one of them. `ifIgnored`, with `jobIds`: `'report'` (default): the result
 *     lists the ignored ids; `'throw'`: any id that would be ignored rejects the call with an `IgnoredJobsError`, and
 *     nothing changes. `matching` reports no ignored id.
 */
/**
 * The params of `jobs.cancel()`, `jobs.remove()` and `jobs.rerun()`.
 * @template [C=any]
 * @typedef {JobTargets<C> & { includeAffectedJobIds?: boolean | undefined }} BulkParams `includeAffectedJobIds`: the
 *     result lists the ids of the jobs it changed. Default: `false`.
 */
/**
 * The params of `jobs.retry()`.
 * @template [C=any]
 * @typedef {BulkParams<C> & { budget?: 'reset' | 'one_more' | undefined }} RetryParams `budget`: `'reset'` (default):
 *     attempts and stalls back to 0. `'one_more'`: one more attempt; the maxes of the job change for good.
 */
/**
 * The params of `sqlane.lanes.pauseGlobally()` and `resumeGlobally()`.
 * @template [C=any]
 * @typedef {object} LanePauseParams
 * @property {C} connection A client in your transaction: the change commits with it. Or a pool: sqlane writes at once.
 *     Required.
 * @property {LaneDefinition | string} lane A lane definition, or the name of a lane.
 */
/**
 * An id of a bulk call that it did not change.
 * @typedef {object} BulkIgnoredJob
 * @property {string} jobId The id, as given.
 * @property {'not_found' | 'status' | 'no_payload'} reason `not_found`: no such job. `status`: a status that the
 *     operation does not change. `no_payload`: a job without a payload, which a retry or a rerun cannot run. More
 *     reasons may come in a minor version.
 * @property {JobStatus} [status] The status of the job, with `status` and `no_payload`.
 */
/**
 * The result of a bulk method of `sqlane.jobs`.
 * @typedef {object} BulkResult
 * @property {number} affectedCount The jobs that it changed.
 * @property {string[]} [affectedJobIds] Their ids, in no order: with `includeAffectedJobIds`.
 * @property {BulkIgnoredJob[]} ignoredJobs With `jobIds`: one entry per distinct id that it did not change, in the
 *     order of their first appearance. Empty for a filter.
 */
/**
 * The params of `sqlane.jobs.keyStats()`.
 * @typedef {object} JobKeyStatsParams
 * @property {ConcurrencyLimit | RateLimit | string | undefined} [limit] Only the keys of this limit, its keyless row
 *     too: a definition (of its type), or a limit name (of both types, unless `type` narrows it). A name that no key
 *     uses returns no key. Default: every limit.
 * @property {'concurrency' | 'rate' | undefined} [type] Only the keys of this type. Default: all types.
 * @property {number | undefined} [top] The most keys returned: 1 to 1000. Default: 100.
 * @property {'blocked' | 'held' | undefined} [orderBy] `blocked` (default): by the oldest blocked job. `held`: the
 *     concurrency keys with held or lingering slots by their oldest slot, then the other concurrency keys, then the
 *     rate keys, by their oldest blocked job. `held` rejects with `type: 'rate'` or a rate limit.
 */
/**
 * A key of `sqlane.jobs.keyStats()`, by `type`. `type` may gain members in a minor: a `switch` needs a `default`.
 * @typedef {{
 *     type: 'concurrency',
 *     limit: string,
 *     key: string | null,
 *     max: number | null,
 *     held: number,
 *     lingering: number,
 *     blocked: number,
 *     blockedTruncated: boolean,
 *     oldestBlockedAgeMs: number | null,
 *     oldestHeldAgeMs: number | null,
 * } | {
 *     type: 'rate',
 *     limit: string,
 *     key: string | null,
 *     blocked: number,
 *     blockedTruncated: boolean,
 *     oldestBlockedAgeMs: number,
 *     nextStartInMs: number,
 * }} KeyStats A concurrency key: its limit's name and the key value (null: the limit itself, without a key); the max
 *     of its oldest blocked job, else of the job of its newest slot (null: neither, or that job no longer carries the
 *     key); its slots held by runs (orphans too, until the sweep) and its lingering slots; its blocked jobs, up to 1000
 *     (`blockedTruncated`: more); the age of its oldest blocked job (`now − runAt`) and of its oldest held or lingering
 *     slot (from when it was taken: a run's `startedAt`). A rate
 *     key: its limit and key (null for the limit itself), its blocked jobs, the age of the oldest, and the ms until it
 *     may start, by its own settings (0: now).
 */
/**
 * The result of `sqlane.jobs.keyStats()`.
 * @typedef {object} JobKeyStatsResult
 * @property {KeyStats[]} keys The keys that match `limit` and `type`, worst first by `orderBy`, at most `top`; ties by
 *     the stored key in byte order.
 * @property {boolean} truncated More keys matched than `top`.
 */
/**
 * The params of `sqlane.lanes.fairGroupStats()`.
 * @typedef {object} LaneFairGroupStatsParams
 * @property {LaneDefinition | string} lane A lane definition, or the name of a lane.
 * @property {number | undefined} [top] The most groups returned: 1 to 1000. Default: 100.
 * @property {'oldestDue' | 'pending' | undefined} [orderBy] `oldestDue` (default): by the oldest due job, the groups
 *     without a due job last. `pending`: by the pending jobs.
 */
/**
 * A fair group of a lane, by `sqlane.lanes.fairGroupStats()`.
 * @typedef {object} FairGroupStats
 * @property {string | null} fairGroup The group; null: the jobs without one.
 * @property {number} pending Its pending jobs, due or not, not blocked.
 * @property {number} due Its pending jobs that are due now.
 * @property {number} blocked Its due jobs that wait because one of their global limits is full.
 * @property {number} running Its jobs that run now, in the whole cluster.
 * @property {number | null} oldestDueAgeMs How long its oldest due pending job has waited, in ms. Null: none due.
 */
/**
 * The result of `sqlane.lanes.fairGroupStats()`.
 * @typedef {object} LaneFairGroupStatsResult
 * @property {FairGroupStats[]} fairGroups Worst first, by `orderBy`, at most `top`; ties by the group in byte order,
 *     the null group last.
 * @property {boolean} truncated More groups matched than `top`.
 */
/**
 * The payload of a failure job.
 * @typedef {object} FailedJobPayload
 * @property {{ id: string, lane: string, payload: any, attempt: number, maxAttempts: number }} job The job that
 *     failed for good. Its `maxAttempts`: set at enqueue; a `one_more` retry changes it.
 * @property {JobError} error The last error.
 */
/**
 * A sqlane, made by `createSqlane()`: the database side. Its methods and their docs are in sqlane.ts.
 * @template C The connections that `enqueue` accepts.
 * @typedef {import('./sqlane.js').Sqlane<C>} Sqlane
 */
export {};
