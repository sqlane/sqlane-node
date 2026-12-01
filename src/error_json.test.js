import { expect, test, vi } from 'vitest';
import { MAX_DETAILS_BYTES, MAX_STACK_LENGTH, toErrorJson } from './error_json.js';
import { FatalJobError, InvalidResultError, JobRemovedError } from './errors.js';

test('keeps the name, the message, the stack and a string code', () => {
    const error = new FatalJobError('gone');

    expect(toErrorJson(error)).toStrictEqual({
        name: 'FatalJobError',
        message: 'gone',
        stack: error.stack,
        code: 'FATAL_JOB',
    });
});

test('cuts the stack', () => {
    const error = new Error('long');

    error.stack = 'x'.repeat(MAX_STACK_LENGTH + 10);

    expect(toErrorJson(error).stack).toHaveLength(MAX_STACK_LENGTH);
});

test('a thrown non-Error becomes its string', () => {
    expect(toErrorJson('boom')).toStrictEqual({ name: 'Error', message: 'boom' });
    expect(toErrorJson(undefined)).toStrictEqual({ name: 'Error', message: 'undefined' });
});

test('a NUL and a lone surrogate become U+FFFD, in every text', () => {
    const error = new Error('a\0b\uD800');

    error.name = 'Bad\uDC00';
    error.stack = 'at \0';
    Object.assign(error, { code: 'C\0' });

    expect(toErrorJson(error)).toStrictEqual({
        name: 'Bad�',
        message: 'a�b�',
        stack: 'at �',
        code: 'C�',
    });
    expect(toErrorJson('x\0')).toStrictEqual({ name: 'Error', message: 'x�' });
});

test('a surrogate pair at the cut of the stack is dropped whole', () => {
    const error = new Error('long');

    error.stack = `${'x'.repeat(MAX_STACK_LENGTH - 1)}\u{1F600}`;
    expect(toErrorJson(error).stack).toBe('x'.repeat(MAX_STACK_LENGTH - 1));

    error.stack = `${'x'.repeat(MAX_STACK_LENGTH - 2)}\u{1F600}yy`;
    expect(toErrorJson(error).stack).toBe(`${'x'.repeat(MAX_STACK_LENGTH - 2)}\u{1F600}`);
});

test('no details key without details, and for an error that is not a FatalJobError', () => {
    const onDroppedDetails = vi.fn();
    const other = Object.assign(new Error('other'), { details: { a: 1 } });

    expect(toErrorJson(new FatalJobError('x'), { onDroppedDetails })).not.toHaveProperty('details');
    expect(toErrorJson(new FatalJobError('x', { details: undefined }), { onDroppedDetails })).not.toHaveProperty('details');
    expect(toErrorJson(other, { onDroppedDetails })).not.toHaveProperty('details');
    expect(onDroppedDetails).not.toHaveBeenCalled();
});

test.each([
    ['an object', { fields: ['email'], n: 1, ok: true, none: null }, { fields: ['email'], n: 1, ok: true, none: null }],
    ['null', null, null],
    ['a string', 'bad', 'bad'],
    ['a Date, as its JSON', { at: new Date(0) }, { at: '1970-01-01T00:00:00.000Z' }],
    ['undefined inside, dropped as by JSON', { a: undefined, b: [undefined] }, { b: [null] }],
])('keeps the details of a FatalJobError: %s', (_, details, expected) => {
    const onDroppedDetails = vi.fn();
    const json = toErrorJson(new FatalJobError('invalid', { details }), { onDroppedDetails });

    expect(json.details).toStrictEqual(expected);
    expect(onDroppedDetails).not.toHaveBeenCalled();
});

test('the details are a copy', () => {
    const details = { fields: ['email'] };
    const json = toErrorJson(new FatalJobError('invalid', { details }));

    expect(json.details).not.toBe(details);
    details.fields.push('name');
    expect(json.details).toStrictEqual({ fields: ['email'] });
});

const cycle = /** @type {Record<string, unknown>} */ ({});

cycle.self = cycle;

test.each([
    ['a bigint', { n: 1n }],
    ['a cycle', cycle],
    ['a function', () => {}],
    ['a lone surrogate', { s: '\uD800' }],
    ['a NUL', { s: 'a\0b' }],
    ['more than 16 KiB', 'x'.repeat(MAX_DETAILS_BYTES - 1)],
])('drops the details of a FatalJobError with %s, and calls onDroppedDetails', (_, details) => {
    const onDroppedDetails = vi.fn();
    const error = new FatalJobError('invalid', { details });
    const json = toErrorJson(error, { onDroppedDetails });

    expect(json).toStrictEqual({ name: 'FatalJobError', message: 'invalid', stack: error.stack, code: 'FATAL_JOB' });
    expect(onDroppedDetails.mock.calls).toStrictEqual([[error]]);
    expect(toErrorJson(error)).not.toHaveProperty('details');
});

test('details of exactly 16 KiB of JSON are kept', () => {
    const details = 'x'.repeat(MAX_DETAILS_BYTES - 2);

    expect(MAX_DETAILS_BYTES).toBe(16_384);
    expect(toErrorJson(new FatalJobError('x', { details })).details).toBe(details);
});

test.each([
    [new InvalidResultError('bad value'), 'InvalidResultError', 'INVALID_RESULT'],
    [new JobRemovedError('Removed by jobs.remove()'), 'JobRemovedError', 'JOB_REMOVED'],
])('%o: name and code', (error, name, code) => {
    expect(toErrorJson(error)).toMatchObject({ name, code, message: error.message });
});
