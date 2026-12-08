import { expect, test } from 'vitest';
import { defineConcurrencyLimit } from './define_concurrency_limit.js';
import { defineHandler, isLaneHandler } from './define_handler.js';
import { defineLane } from './define_lane.js';
import { defineRateLimit } from './define_rate_limit.js';
import { ConfigError } from './errors.js';

const report = defineLane({ name: 'report' });
const noop = () => {};

test('gives a frozen handler of the lane, with frozen copies of its local limits', () => {
    const heavy = defineConcurrencyLimit({ name: 'heavy', max: 2 });
    const disk = defineRateLimit({ name: 'disk', max: 50, per: '1s' });
    const options = { localConcurrencyLimits: [heavy], localRateLimits: [disk], fairShareWeight: 3 };
    const handler = defineHandler({ lane: report, handler: noop, ...options });

    expect(handler).toStrictEqual({ lane: report, handler: noop, ...options });
    expect(Object.isFrozen(handler)).toBe(true);
    expect(Object.isFrozen(handler.localConcurrencyLimits)).toBe(true);
    expect(handler.localConcurrencyLimits).not.toBe(options.localConcurrencyLimits);
    expect(Object.isFrozen(handler.localRateLimits)).toBe(true);
    expect(isLaneHandler(handler)).toBe(true);
});

test('without options: the lane and the function only', () => {
    expect(defineHandler({ lane: report, handler: noop })).toStrictEqual({ lane: report, handler: noop });
});

test('isLaneHandler: false for a lane, a copy that is not frozen, a schedule-like object', () => {
    const handler = defineHandler({ lane: report, handler: noop });

    expect(isLaneHandler(report)).toBe(false);
    expect(isLaneHandler({ ...handler })).toBe(false);
    expect(isLaneHandler(Object.freeze({ lane: report, id: 'report:a', key: 'a' }))).toBe(false);
    expect(isLaneHandler(null)).toBe(false);
});

test.each([
    ['a lane name', () => defineHandler({ lane: /** @type {any} */ ('report'), handler: noop }),
        '"lane" must be a lane definition, from defineLane()'],
    ['a lane that is not frozen', () => defineHandler({ lane: /** @type {any} */ ({ name: 'report' }), handler: noop }),
        '"lane" must be a lane definition'],
    ['no function', () => defineHandler({ lane: report, handler: /** @type {any} */ (null) }),
        '"handler" must be a function'],
    ['an unknown option', () => defineHandler(/** @type {any} */ ({ lane: report, handler: noop, maxAttempts: 3 })),
        'unknown options: maxAttempts'],
    ['a frozen options object with a name (not a bare lane)',
        () => defineHandler(/** @type {any} */ (Object.freeze({ lane: report, handler: noop, name: 'x' }))),
        'unknown options: name'],
    ['an unknown option: weight', () => defineHandler(/** @type {any} */ ({ lane: report, handler: noop, weight: 2 })),
        'unknown options: weight'],
    ['fairShareWeight 0', () => defineHandler({ lane: report, handler: noop, fairShareWeight: 0 }),
        '"fairShareWeight" must be an integer from 1 to 1000'],
    ['fairShareWeight 1001', () => defineHandler({ lane: report, handler: noop, fairShareWeight: 1001 }),
        '"fairShareWeight"'],
    ['a local limit that is not from defineConcurrencyLimit()', () => defineHandler({
        lane: report,
        handler: noop,
        localConcurrencyLimits: /** @type {any} */ ([{ name: 'b', max: 1 }]),
    }), '"localConcurrencyLimits" must be an array of limits from defineConcurrencyLimit()'],
    ['a local limit twice', () => defineHandler({
        lane: report,
        handler: noop,
        localConcurrencyLimits: [
            defineConcurrencyLimit({ name: 'b', max: 1 }),
            defineConcurrencyLimit({ name: 'b', max: 2 }),
        ],
    }), '"localConcurrencyLimits" names a limit twice'],
    ['a key of a local rate limit', () => defineHandler({
        lane: report,
        handler: noop,
        localRateLimits: /** @type {any} */ ([defineRateLimit({ name: 'b', max: 1, per: '1s' }).key('k')]),
    }), '"localRateLimits" must be an array of limits from defineRateLimit()'],
    ['a local rate limit twice', () => defineHandler({
        lane: report,
        handler: noop,
        localRateLimits: [
            defineRateLimit({ name: 'b', max: 1, per: '1s' }),
            defineRateLimit({ name: 'b', max: 2, per: '1s' }),
        ],
    }), '"localRateLimits" names a limit twice'],
])('rejects %s with a ConfigError', (_, func, message) => {
    expect(func).toThrow(ConfigError);
    expect(func).toThrow(`defineHandler(`);
    expect(func).toThrow(message);
});

test('the fields of the handler are the keys of its input, in either order', () => {
    const handler = defineHandler({ handler: noop, fairShareWeight: 2, lane: report });

    expect(handler).toStrictEqual({ lane: report, handler: noop, fairShareWeight: 2 });
    expect(defineHandler({ ...handler })).toStrictEqual(handler);
});

test('a positional call, a lane passed bare, or more arguments: a ConfigError that names the one-object form', () => {
    const message = 'defineHandler(): takes one object: defineHandler({ lane, handler, ...settings })';
    const call = /** @type {(...args: unknown[]) => unknown} */ (defineHandler);

    expect(() => call(report, noop)).toThrow(new ConfigError(message));
    expect(() => call(report, noop, { fairShareWeight: 2 })).toThrow(new ConfigError(message));
    expect(() => call(report)).toThrow(new ConfigError(message));
    expect(() => call({ lane: report, handler: noop }, {})).toThrow(new ConfigError(message));
    expect(() => call(undefined)).toThrow(new ConfigError(message));
    expect(() => call(noop)).toThrow(new ConfigError(message));
});
