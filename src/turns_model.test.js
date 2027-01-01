import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { playTurns, randomOf, randomRound } from '../test/support/turn_model.js';

// What a process says to the others ("my lane waits for this key") or remembers ("this key has no room before then") is
// wrong a moment later. Each of these stood still because of one that nobody took back
beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(() => {
    vi.useRealTimers();
});

test.each([
    ['two lanes that leave each other a slot, at two keys', [139, 158, 2006, 2036, 2046, 4001]],
    ['the wait for the quota of one key, noted at another one', [219, 351, 2345, 4476, 4493]],
    ['more', Array.from({ length: 60 }, (_, i) => 10_000 + i)],
])('whatever the lanes and the order of the turns, no job waits for nothing: %s', async (_name, seeds) => {
    const rounds = [];

    for (const seed of seeds) {
        // oxlint-disable-next-line no-await-in-loop -- the clock is one
        rounds.push({ seed, ...await playTurns({
            ...randomRound(seed), jobs: 20, mostMs: 60_000, setNow: ms => vi.setSystemTime(ms),
        }) });
    }

    expect(rounds.filter(({ over }) => over > 0)).toStrictEqual([]);
    expect(rounds.filter(({ mostIdleMs }) => mostIdleMs > 2500)).toStrictEqual([]);
});

test('two lanes at a shared key that is never free for long: each has its part from the start', async () => {
    const passed = [];

    for (let seed = 1; seed <= 20; seed++) {
        // oxlint-disable-next-line no-await-in-loop -- the clock is one
        const round = await playTurns({
            limits: { k: { max: 1 } }, lanes: ['a', 'b'].map(name => ({ name, keys: ['k'] })),
            processes: ['a', 'b'].map(name => ({ slots: 10, lanes: [name] })), jobs: 40, jobMs: 300,
            random: randomOf(seed * 7919), setNow: ms => vi.setSystemTime(ms),
        });

        passed.push(...Object.values(round.passed));
    }

    // A lane that only looked when the key was free by chance came after all the 40 jobs of the other one
    expect(Math.max(...passed)).toBeLessThan(20);
});
