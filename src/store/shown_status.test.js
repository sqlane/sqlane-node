import { describe, expect, test } from 'vitest';
import { withShown } from './shown_status.js';

/**
 * @param {Partial<import('./store.js').LaneCounts>} counts
 * @returns {import('./store.js').LaneCounts}
 */
const row = counts => ({
    lane: 'a', pending: 0, blocked: 0, due: 0, running: 2, stuck: 0, failed: 1, completed: 9, oldestDueAgeMs: null, ...counts,
});

describe('withShown: the waiting jobs of the first read, split by the second', () => {
    test('the delayed jobs stay pending, and the other counts are those of the first read', () => {
        // 5 delayed, 10 due
        expect(withShown(row({ pending: 5, blocked: 10 }), row({ due: 4, pending: 4, blocked: 6, oldestDueAgeMs: 70 })))
            .toStrictEqual(row({ pending: 9, due: 4, blocked: 6, oldestDueAgeMs: 70 }));
    });

    test('jobs started between the reads: each job counts once', () => {
        expect(withShown(row({ blocked: 10 }), row({ due: 1, blocked: 6, oldestDueAgeMs: 70 })))
            .toStrictEqual(row({ pending: 4, due: 4, blocked: 6, oldestDueAgeMs: 70 }));
        expect(withShown(row({ pending: 10, due: 10, oldestDueAgeMs: 80 }), row({ blocked: 6 })))
            .toStrictEqual(row({ blocked: 10 }));
    });

    test('jobs added between them: no count is negative', () => {
        expect(withShown(row({ blocked: 3 }), row({ due: 2, blocked: 6, oldestDueAgeMs: 70 })))
            .toStrictEqual(row({ blocked: 3 }));
    });

    test('all of them started: the first read stays', () => {
        expect(withShown(row({ blocked: 3 }))).toStrictEqual(row({ blocked: 3 }));
    });
});
