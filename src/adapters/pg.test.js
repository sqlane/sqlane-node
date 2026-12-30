import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { ConfigError } from '../errors.js';
import { pgAdapter } from './pg.js';

const pool = /** @type {any} */ ({ totalCount: 0, connect: () => {}, query: () => {} });

test('dialect postgres', () => {
    expect(pgAdapter(pool, { dialect: 'postgres' })).toMatchObject({
        dialect: 'postgres',
        allowUnsupportedDbVersion: false,
        allowUnsupportedDbConfiguration: false,
    });
});

test.each([
    { label: 'no options', options: undefined, message: 'pgAdapter: "dialect" is required: "postgres"' },
    { label: 'no dialect', options: { notify: true }, message: 'pgAdapter: "dialect" is required: "postgres"' },
    {
        label: 'the alias postgresql',
        options: { dialect: 'postgresql' },
        message: 'pgAdapter: "dialect" must be "postgres", not "postgresql"',
    },
    { label: 'MySQL', options: { dialect: 'mysql' }, message: 'pgAdapter: "dialect" must be "postgres", not "mysql"' },
    {
        label: 'a non-boolean allowUnsupportedDbVersion',
        options: { dialect: 'postgres', allowUnsupportedDbVersion: 1 },
        message: 'pgAdapter: "allowUnsupportedDbVersion" must be a boolean',
    },
    {
        label: 'a non-boolean allowUnsupportedDbConfiguration',
        options: { dialect: 'postgres', allowUnsupportedDbConfiguration: 1 },
        message: 'pgAdapter: "allowUnsupportedDbConfiguration" must be a boolean',
    },
    {
        label: 'an unknown option',
        options: { dialect: 'postgres', prepared: true },
        message: 'pgAdapter: unknown options: prepared',
    },
    {
        label: 'an unknown option set to undefined',
        options: { dialect: 'postgres', dialet: undefined },
        message: 'pgAdapter: unknown options: dialet',
    },
])('$label: a ConfigError', ({ options, message }) => {
    expect(() => pgAdapter(pool, /** @type {any} */ (options))).toThrow(ConfigError);
    expect(() => pgAdapter(pool, /** @type {any} */ (options))).toThrow(message);
});

test('allowUnsupportedDbVersion and allowUnsupportedDbConfiguration: true', () => {
    expect(pgAdapter(pool, { dialect: 'postgres', allowUnsupportedDbVersion: true }))
        .toMatchObject({ allowUnsupportedDbVersion: true, allowUnsupportedDbConfiguration: false });
    expect(pgAdapter(pool, { dialect: 'postgres', allowUnsupportedDbConfiguration: true }))
        .toMatchObject({ allowUnsupportedDbVersion: false, allowUnsupportedDbConfiguration: true });
});

/**
 * A pool of fake clients: each an EventEmitter that records its releases.
 * @returns {{ pool: any, clients: any[], fail: { with: 'error' | 'lost connection' | null } }} `fail`: how the next
 *     statements fail; null: they work.
 */
function fakePool() {
    /** @type {any[]} */
    const clients = [];
    /** @type {{ with: 'error' | 'lost connection' | null }} */
    const fail = { with: null };

    /** @param {(error: undefined, client: any) => void} callback */
    function connect(callback) {
        const client = Object.assign(new EventEmitter(), {
            /** @type {unknown[]} */
            releases: [],
            release: (/** @type {unknown} */ broken) => {
                client.releases.push(broken);
            },
            query: async () => {
                if (fail.with === 'lost connection') {
                    client.emit('error', new Error('lost'));
                }

                if (fail.with) {
                    throw new Error(fail.with);
                }
            },
        });

        clients.push(client);
        callback(undefined, client);
    }

    return { clients, fail, pool: { totalCount: 0, query: () => {}, connect } };
}

/**
 * A pool that loses each connection as it hands it over.
 * @returns {{ pool: any, clients: any[] }}
 */
function losingPool() {
    const { pool: fake, clients, fail } = fakePool();
    const { connect } = fake;

    fail.with = 'error';

    /** @param {(error: undefined, client: any) => void} callback */
    function connectAndLose(callback) {
        connect((/** @type {undefined} */ error, /** @type {any} */ client) => {
            callback(error, client);
            // Throws when nobody listens
            client.emit('error', new Error('lost'));
        });
    }

    return { clients, pool: { ...fake, connect: connectAndLose } };
}

/**
 * @param {any} fake
 * @returns {Promise<() => Promise<void>>} Unlisten.
 */
async function listenOn(fake) {
    const { listen } = pgAdapter(fake, { dialect: 'postgres', notify: true });

    return /** @type {NonNullable<typeof listen>} */ (listen)('ready', () => {});
}

describe('a connection lost right when the pool hands it over, before an await of connect() goes on', () => {
    test('a transaction: it rejects, and the client leaves the pool', async () => {
        const { pool: fake, clients } = losingPool();

        await expect(pgAdapter(fake, { dialect: 'postgres' }).queueTransaction(async () => {})).rejects.toThrow('error');
        expect(clients.map(({ releases }) => releases)).toStrictEqual([[true]]);
        expect(clients[0].eventNames()).toStrictEqual([]);
    });

    test('LISTEN: it rejects, and the client leaves the pool', async () => {
        const { pool: fake, clients } = losingPool();

        await expect(listenOn(fake)).rejects.toThrow('error');
        expect(clients.map(({ releases }) => releases)).toStrictEqual([[true]]);
        expect(clients[0].eventNames()).toStrictEqual([]);
    });
});

describe('listen', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    test('a server that refuses LISTEN: the client leaves the pool, one new try each second', async () => {
        const { pool: fake, clients, fail } = fakePool();
        const unlisten = await listenOn(fake);

        fail.with = 'error';
        clients[0].emit('error', new Error('lost'));
        await vi.advanceTimersByTimeAsync(3000);

        expect(clients.map(({ releases }) => releases)).toStrictEqual([[true], [true], [true], [true]]);
        expect(clients.flatMap(client => client.eventNames())).toStrictEqual([]);

        fail.with = null;
        await vi.advanceTimersByTimeAsync(1000);
        await unlisten();

        expect(clients).toHaveLength(5);
        expect(clients[4].releases).toStrictEqual([false]);
        expect(clients[4].eventNames()).toStrictEqual([]);
    });

    test('a connection lost during the LISTEN of a new try: one listener after it, not two', async () => {
        const { pool: fake, clients, fail } = fakePool();

        await listenOn(fake);
        fail.with = 'lost connection';
        clients[0].emit('error', new Error('lost'));
        await vi.advanceTimersByTimeAsync(1000);
        fail.with = null;
        await vi.advanceTimersByTimeAsync(5000);

        expect(clients.map(({ releases }) => releases)).toStrictEqual([[true], [true], []]);
    });

    test('unlisten while no connection listens: no new one', async () => {
        const { pool: fake, clients } = fakePool();
        const unlisten = await listenOn(fake);

        clients[0].emit('error', new Error('lost'));
        await unlisten();
        await vi.advanceTimersByTimeAsync(5000);

        expect(clients).toHaveLength(1);
    });
});
