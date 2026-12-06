import { describe, expect, test } from 'vitest';
import { InvalidOptionsError } from './errors.js';
import { checkWriteMode } from './validate.js';

const scope = { where: 'w', ErrorClass: InvalidOptionsError };
const pool = { pool: true };

describe('checkWriteMode', () => {
    test('atomic, explicit or by default, with a connection; batches without one', () => {
        expect(checkWriteMode({ connection: pool, mode: undefined }, scope)).toBe('atomic');
        expect(checkWriteMode({ connection: pool, mode: 'atomic' }, scope)).toBe('atomic');
        expect(checkWriteMode({ connection: undefined, mode: 'batches' }, scope)).toBe('batches');
        expect(checkWriteMode({ connection: pool, mode: undefined }, scope, { batches: false })).toBe('atomic');
    });

    const required = 'w: "connection" is required: a client in your transaction, or a pool';

    test.each([
        ['atomic without a connection', { connection: undefined, mode: undefined }, {},
            `${required}; or mode: 'batches' with "matching", on sqlane's own pool`],
        ['a connection of null', { connection: null, mode: 'atomic' }, {},
            `${required}; or mode: 'batches' with "matching", on sqlane's own pool`],
        ['no connection, without batches', { connection: undefined, mode: undefined }, { batches: false }, required],
        ['batches with a connection', { connection: pool, mode: 'batches' }, {},
            'w: mode \'batches\' runs on sqlane\'s own pool: it takes no "connection"'],
        ['an unknown mode', { connection: pool, mode: 'fast' }, {},
            'w: "mode" must be \'atomic\' or \'batches\', got \'fast\''],
        ['batches where not allowed', { connection: undefined, mode: 'batches' }, { batches: false },
            'w: "mode" must be \'atomic\', got \'batches\''],
    ])('%s: an InvalidOptionsError', (_, params, options, message) => {
        expect(() => checkWriteMode(params, scope, options)).toThrow(new InvalidOptionsError(message));
    });
});
