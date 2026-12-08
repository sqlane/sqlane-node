import { expect, test } from 'vitest';
import { backoffDelay, getBackoffMs } from './backoff.js';
import { InvalidParamsError } from './errors.js';

const noJitter = () => 0;
const almostOne = () => 1 - Number.EPSILON;

test('exponential: doubles each attempt, up to maxDelay', () => {
    const backoff = /** @type {const} */ ({ type: 'exponential', delay: '5s', maxDelay: '1m' });

    expect([1, 2, 3, 4, 5, 30].map(attempt => getBackoffMs(backoff, attempt, noJitter)))
        .toStrictEqual([5000, 10_000, 20_000, 40_000, 60_000, 60_000]);
});

test('exponential without maxDelay is not capped', () => {
    expect(getBackoffMs({ type: 'exponential', delay: 1000 }, 11, noJitter)).toBe(1_024_000);
});

test('fixed: the same delay each attempt', () => {
    expect([1, 5].map(attempt => getBackoffMs({ type: 'fixed', delay: '30s' }, attempt, noJitter)))
        .toStrictEqual([30_000, 30_000]);
});

test('jitter: reduces the delay by up to its fraction, default 0.2', () => {
    expect(getBackoffMs({ type: 'fixed', delay: 10_000 }, 1, almostOne)).toBe(8000);
    expect(getBackoffMs({ type: 'fixed', delay: 10_000, jitter: 0.5 }, 1, () => 0.5)).toBe(7500);
    expect(getBackoffMs({ type: 'fixed', delay: 10_000, jitter: 0 }, 1, almostOne)).toBe(10_000);
});

test('list: the entry of the attempt, then the last one again', () => {
    const backoff = /** @type {const} */ ({ type: 'list', delays: ['10s', '1m', 0, '1h'] });

    expect([1, 2, 3, 4, 5, 30].map(attempt => getBackoffMs(backoff, attempt, noJitter)))
        .toStrictEqual([10_000, 60_000, 0, 3_600_000, 3_600_000, 3_600_000]);
});

test('list: jitter as for the other rules, default 0.2', () => {
    expect(getBackoffMs({ type: 'list', delays: [10_000] }, 1, almostOne)).toBe(8000);
    expect(getBackoffMs({ type: 'list', delays: [10_000], jitter: 0 }, 1, almostOne)).toBe(10_000);
});

test('backoffDelay: the wait of the rule after the attempt, with its jitter', () => {
    expect(backoffDelay({ rule: { type: 'exponential', delay: '5s', maxDelay: '1m', jitter: 0 }, attempt: 4 }))
        .toBe(40_000);
    expect(backoffDelay({ rule: { type: 'list', delays: ['1m', '5m'], jitter: 0 }, attempt: 3 })).toBe(300_000);

    const jittered = backoffDelay({ rule: { type: 'fixed', delay: '10s' }, attempt: 1 });

    expect(jittered).toBeGreaterThan(8000);
    expect(jittered).toBeLessThanOrEqual(10_000);
    expect(Number.isInteger(jittered)).toBe(true);
});

test.each([
    ['params that are not an object', 'rule'],
    ['no rule', { attempt: 1 }],
    ['no attempt', { rule: { type: 'fixed', delay: '1s' } }],
    ['an unknown key', { rule: { type: 'fixed', delay: '1s' }, attempt: 1, random: 0 }],
    ['a function as the rule', { rule: () => '1s', attempt: 1 }],
    ['an empty list', { rule: { type: 'list', delays: [] }, attempt: 1 }],
    ['an unknown type', { rule: { type: 'linear', delay: '1s' }, attempt: 1 }],
    ['attempt 0', { rule: { type: 'fixed', delay: '1s' }, attempt: 0 }],
    ['attempt 1.5', { rule: { type: 'fixed', delay: '1s' }, attempt: 1.5 }],
    ['attempt as a string', { rule: { type: 'fixed', delay: '1s' }, attempt: '1' }],
])('backoffDelay rejects %s with an InvalidParamsError', (_, params) => {
    expect(() => backoffDelay(/** @type {any} */ (params))).toThrow(InvalidParamsError);
    expect(() => backoffDelay(/** @type {any} */ (params))).toThrow(/^backoffDelay/);
});

test('backoffDelay(params, x): an InvalidParamsError', () => {
    /** @type {any} */
    const loose = backoffDelay;

    expect(() => loose({ rule: { type: 'fixed', delay: '1s' }, attempt: 1 }, {}))
        .toThrow(new InvalidParamsError('backoffDelay(): takes one object: backoffDelay({ rule, attempt })'));
});
