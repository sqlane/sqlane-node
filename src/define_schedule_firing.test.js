import { expect, test } from 'vitest';
import { defineLane } from './define_lane.js';
import { defineDatabaseScheduleFiring, isDatabaseScheduleFiring } from './define_schedule_firing.js';
import { ConfigError } from './errors.js';

const lane = defineLane({ name: 'reports' });

test('defineDatabaseScheduleFiring() makes a frozen part of the lane; refuses what is not a lane definition', () => {
    const firing = defineDatabaseScheduleFiring({ lane });

    expect(firing).toStrictEqual({ lane });
    expect(Object.isFrozen(firing)).toBe(true);
    expect(isDatabaseScheduleFiring(firing)).toBe(true);
    expect(isDatabaseScheduleFiring({ lane })).toBe(false);
    expect(isDatabaseScheduleFiring(Object.freeze({ lane }))).toBe(false);
    expect(() => defineDatabaseScheduleFiring({ lane: /** @type {any} */ ('reports') })).toThrow(new ConfigError(
        'defineDatabaseScheduleFiring(): "lane" must be a lane definition, from defineLane()',
    ));
    expect(() => defineDatabaseScheduleFiring(/** @type {any} */ ({ lane, key: 'a' }))).toThrow(new ConfigError(
        'defineDatabaseScheduleFiring(): unknown options: key',
    ));
    // A frozen options object with a name is not a bare lane
    expect(() => defineDatabaseScheduleFiring(/** @type {any} */ (Object.freeze({ lane, name: 'x' })))).toThrow(
        new ConfigError('defineDatabaseScheduleFiring(): unknown options: name'),
    );
});

test('a lane passed bare, or more arguments: a ConfigError that names the one-object form', () => {
    const message = 'defineDatabaseScheduleFiring(): takes one object: defineDatabaseScheduleFiring({ lane })';
    const call = /** @type {(...args: unknown[]) => unknown} */ (defineDatabaseScheduleFiring);

    expect(() => call(lane)).toThrow(new ConfigError(message));
    expect(() => call({ lane }, {})).toThrow(new ConfigError(message));
    expect(() => call(undefined)).toThrow(new ConfigError(message));
});
