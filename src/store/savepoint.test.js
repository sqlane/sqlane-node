import { describe, expect, test } from 'vitest';
import { underSavepoint } from './savepoint.js';

/**
 * @param {{ savepoint?: boolean }} [options] savepoint: the executor runs savepoints itself (as postgres.js), each
 *     recorded as `savepoint` and its statements after it.
 * @returns {{ executor: import('./savepoint.js').SavepointExecutor, sent: string[] }}
 */
function recordingExecutor({ savepoint = false } = {}) {
    /** @type {string[]} */
    const sent = [];
    /** @type {import('../types.js').Executor} */
    const plain = {
        query: async (sql) => {
            sent.push(sql);

            return [];
        },
        run: async (sql) => {
            sent.push(sql);

            return 0;
        },
    };

    if (!savepoint) {
        return { executor: plain, sent };
    }

    return {
        executor: {
            ...plain,
            savepoint: async (func) => {
                sent.push('savepoint');
                await func(plain);
            },
        },
        sent,
    };
}

const refused = new Error('refused');

describe('underSavepoint', () => {
    test('by SQL: func on the same executor; its error rolled back to the savepoint, released, returned', async () => {
        const { executor, sent } = recordingExecutor();

        await expect(underSavepoint(executor, 'sp', async (inner) => {
            expect(inner).toBe(executor);
            await inner.run('INSERT 1', []);
        })).resolves.toBeNull();
        await expect(underSavepoint(executor, 'sp', async () => {
            throw refused;
        })).resolves.toBe(refused);
        expect(sent).toStrictEqual([
            'SAVEPOINT sp', 'INSERT 1', 'RELEASE SAVEPOINT sp',
            'SAVEPOINT sp', 'ROLLBACK TO SAVEPOINT sp', 'RELEASE SAVEPOINT sp',
        ]);
    });

    test('by SQL: an error to rethrow is thrown, without a rollback to the savepoint', async () => {
        const { executor, sent } = recordingExecutor();

        await expect(underSavepoint(executor, 'sp', async () => {
            throw refused;
        }, { rethrow: error => error === refused })).rejects.toBe(refused);
        expect(sent).toStrictEqual(['SAVEPOINT sp']);
    });

    test('an executor that runs savepoints: func on its executor, no SQL of savepoints; its error returned or rethrown',
        async () => {
            const { executor, sent } = recordingExecutor({ savepoint: true });

            await expect(underSavepoint(executor, 'sp', async (inner) => {
                expect(inner).not.toBe(executor);
                await inner.run('INSERT 1', []);
            })).resolves.toBeNull();
            await expect(underSavepoint(executor, 'sp', async () => {
                throw refused;
            })).resolves.toBe(refused);
            await expect(underSavepoint(executor, 'sp', async () => {
                throw refused;
            }, { rethrow: () => true })).rejects.toBe(refused);
            expect(sent).toStrictEqual(['savepoint', 'INSERT 1', 'savepoint', 'savepoint']);
        });
});
