import { expect, test } from 'vitest';
import { isForwardedReply, markForwarded } from './forwarded_reply.js';

test('a marked value is a ForwardedReply', () => {
    const reply = { nextJob: { id: 'next', created: true } };

    markForwarded(reply);

    expect(isForwardedReply(reply)).toBe(true);
});

test('a value of the same shape that was not marked is not one', () => {
    expect(isForwardedReply({ nextJob: { id: 'next', created: true } })).toBe(false);
});

test.each([null, undefined, 1, 'a', true])('%s is not one', (value) => {
    expect(isForwardedReply(value)).toBe(false);
});
