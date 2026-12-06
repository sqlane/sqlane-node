import { expect, test } from 'vitest';
import { defineLane } from './define_lane.js';
import { defineScheduleFiring, isScheduleFiring } from './define_schedule_firing.js';
import { ConfigError } from './errors.js';

test('defineScheduleFiring() makes a frozen part of the lane; refuses what is not a lane definition', () => {
    const lane = defineLane({ name: 'reports' });
    const firing = defineScheduleFiring(lane);

    expect(firing.lane).toBe(lane);
    expect(Object.isFrozen(firing)).toBe(true);
    expect(isScheduleFiring(firing)).toBe(true);
    expect(isScheduleFiring({ lane })).toBe(false);
    expect(isScheduleFiring(Object.freeze({ lane }))).toBe(false);
    expect(() => defineScheduleFiring(/** @type {any} */ ('reports'))).toThrow(ConfigError);
});
