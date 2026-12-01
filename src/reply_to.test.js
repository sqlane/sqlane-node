import { expect, test } from 'vitest';
import { defineConcurrencyLimit } from './define_concurrency_limit.js';
import { defineLane } from './define_lane.js';
import { defineRateLimit } from './define_rate_limit.js';
import { InvalidOptionsError } from './errors.js';
import { checkReplyTo } from './reply_to.js';

const WHERE = 'enqueue("build_report")';
const reportDone = defineLane({ name: 'report_done' });

/**
 * @param {unknown} replyTo
 * @returns {import('./reply_to.js').CheckedReplyTo | null}
 */
function check(replyTo) {
    return checkReplyTo(replyTo, 'build_report', WHERE);
}

test.each([null, undefined])('%s: no address', (replyTo) => {
    expect(check(replyTo)).toBeNull();
});

test('the lane and the correlation as JSON; null when not given', () => {
    expect(check({ lane: reportDone, correlation: { orderId: 'o1' } }))
        .toStrictEqual({ lane: reportDone, correlationJson: '{"orderId":"o1"}' });
    expect(check({ lane: reportDone })).toStrictEqual({ lane: reportDone, correlationJson: 'null' });
    expect(check({ lane: reportDone, correlation: undefined })).toStrictEqual({ lane: reportDone, correlationJson: 'null' });
});

test.each([0, false, '', 'a', [1, { b: null }], { at: new Date(0) }])('a correlation of JSON: %j', (correlation) => {
    expect(check({ lane: reportDone, correlation })?.correlationJson).toBe(JSON.stringify(correlation));
});

test('a correlation of 4 KiB of JSON, in UTF-8 bytes', () => {
    expect(check({ lane: reportDone, correlation: 'x'.repeat(4094) })?.correlationJson).toHaveLength(4096);
    expect(check({ lane: reportDone, correlation: 'é'.repeat(2047) })).not.toBeNull();
});

const cycle = /** @type {Record<string, unknown>} */ ({});

cycle.self = cycle;

test.each([
    ['not an object', 'report_done', '"replyTo" options must be an object'],
    ['an array', [reportDone], '"replyTo" options must be an object'],
    ['an unknown option', { lane: reportDone, dedupeKey: 'a' }, 'unknown "replyTo" options: dedupeKey'],
    ['no lane', { correlation: 1 }, '"replyTo.lane" must be a lane definition, from defineLane()'],
    ['a lane name', { lane: 'report_done' }, '"replyTo.lane" must be a lane definition, from defineLane()'],
    ['a lane not from defineLane()', { lane: { name: 'report_done' } },
        '"replyTo.lane" must be a lane definition, from defineLane()'],
    ['the job\'s own lane', { lane: defineLane({ name: 'build_report' }) },
        '"replyTo.lane" must not be the job\'s own lane'],
    ['a lane with global concurrency limits',
        { lane: defineLane({ name: 'done', globalConcurrencyLimits: () => [defineConcurrencyLimit({ name: 'c', max: 1 })] }) },
        '"replyTo.lane" "done": a reply lane may not have global limits or a fair group'],
    ['a lane with global rate limits',
        { lane: defineLane({ name: 'done', globalRateLimits: () => [defineRateLimit({ name: 'r', max: 1, per: '1s' })] }) },
        '"replyTo.lane" "done": a reply lane may not have global limits or a fair group'],
    ['a lane with a fair group', { lane: defineLane({ name: 'done', fairGroup: () => 'a' }) },
        '"replyTo.lane" "done": a reply lane may not have global limits or a fair group'],
    ['a bigint correlation', { lane: reportDone, correlation: 1n }, '"replyTo.correlation" is not JSON'],
    ['a correlation with a cycle', { lane: reportDone, correlation: cycle }, '"replyTo.correlation" is not JSON'],
    ['a function as the correlation', { lane: reportDone, correlation: () => {} }, '"replyTo.correlation" is not JSON'],
    ['a correlation with a NUL character', { lane: reportDone, correlation: 'a\0' },
        '"replyTo.correlation" has a NUL character (\\u0000)'],
    ['a correlation with a lone surrogate', { lane: reportDone, correlation: '\uD800' },
        '"replyTo.correlation" has a string that is not well-formed UTF-16'],
    ['a correlation above 4 KiB', { lane: reportDone, correlation: 'x'.repeat(4095) },
        '"replyTo.correlation" has 4097 bytes of JSON, at most 4096'],
    ['a correlation above 4 KiB in UTF-8 bytes', { lane: reportDone, correlation: 'é'.repeat(2048) },
        '"replyTo.correlation" has 4098 bytes of JSON, at most 4096'],
])('rejects %s: an InvalidOptionsError', (_, replyTo, message) => {
    expect(() => check(replyTo)).toThrow(new InvalidOptionsError(`${WHERE}: ${message}`));
});
