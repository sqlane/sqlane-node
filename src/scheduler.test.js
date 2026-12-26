import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { parseCron } from './cron.js';
import { resolveDefaults } from './defaults.js';
import { defineLane } from './define_lane.js';
import { checkSchedule, scheduleEntryOf } from './schedule.js';
import { dueOf } from './schedule_decision.js';
import { nextTime } from './schedule_timing.js';
import { createScheduler } from './scheduler.js';
import { runFire } from './store/fire_slots.js';
import { runRegister } from './store/schedule_rows.js';

/** @typedef {import('./store/fire_slots.js').ScheduleRow} ScheduleRow */
/** @typedef {import('./store/fire_slots.js').FireParams} FireParams */
/** @typedef {import('./store/fire_slots.js').FireResult} FireResult */
/** @typedef {import('./schedule.js').ScheduleEntry} ScheduleEntry */

const START = Date.parse('2026-06-01T12:00:00.000Z');
const SECOND_MS = 1000;
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

/**
 * The entry of a schedule of a lane, with the key `k` unless the options give one. `every`, `cron` and `timeZone` go
 * into `timing`.
 * @param {string} name
 * @param {Record<string, unknown>} options
 * @returns {ScheduleEntry}
 */
function entryOf(name, { every, cron, timeZone, ...rest }) {
    const lane = defineLane({ name });
    const timing = Object.fromEntries(Object.entries({ every, cron, timeZone })
        .filter(([, value]) => value !== undefined));

    return scheduleEntryOf(checkSchedule({ lane, key: 'k', timing, payload: {}, ...rest }), lane);
}

/**
 * @param {string} name
 * @param {Record<string, unknown>} options
 * @param {string} slot
 * @returns {number} The due time of the scheduled time: plus the jitter offset of the key.
 */
function dueTime(name, options, slot) {
    const entry = entryOf(name, options);
    const at = Date.parse(slot);

    return dueOf(at, entry.offsetMs, nextTime(entry.timing, at));
}

/**
 * @typedef {object} Coverage
 * @property {number} coveredSinceMs
 * @property {number | null} lastFiredMs
 */

/**
 * @typedef {object} FakeDatabase
 * @property {Map<string, ScheduleRow>} rows
 * @property {Map<string, Coverage>} coverage By `<lane>:<scope>`.
 * @property {Set<string>} locked The ids that another transaction holds.
 * @property {string[]} jobs The ids of the added jobs.
 * @property {Set<string>} unfinished The `<lane>:<key>` of the schedules with an unfinished job.
 * @property {FireParams[]} fires
 * @property {(string[] | null)[]} reads
 * @property {string[][]} registers
 * @property {string[][]} stamps The scopes of each stamp.
 * @property {number} rttMs The round trip of each statement, on the process clock.
 * @property {((params: FireParams) => Promise<FireResult> | FireResult) | null} failFire Replaces a fire.
 * @property {unknown} failRead Thrown by the reads.
 * @property {unknown} failStamp Thrown by the stamps.
 * @property {Promise<void> | null} holdRead Awaited by the reads of the rows.
 * @property {(params: FireParams) => Promise<FireResult>} fire The fire of the fake store.
 * @property {{ job: import('./new_job.js').NewJob, firedAt: number }[]} built The jobs added, when.
 */

/**
 * A store over rows in memory, with the steps of the real store (runRegister, runFire): its decisions. The database
 * clock is Date.now() (fake timers).
 * @param {() => number} now
 * @returns {{ database: FakeDatabase, store: import('./store/store.js').Store }}
 */
function fakeStore(now) {
    /** @type {FakeDatabase} */
    const database = {
        rows: new Map(),
        coverage: new Map(),
        locked: new Set(),
        jobs: [],
        unfinished: new Set(),
        fires: [],
        reads: [],
        registers: [],
        stamps: [],
        rttMs: 0,
        failFire: null,
        failRead: null,
        failStamp: null,
        holdRead: null,
        fire: async () => {
            throw new Error('set below');
        },
        built: [],
    };
    /** @returns {import('./store/fire_slots.js').ClockSample} */
    const clock = () => ({ dbNowMs: Date.now(), sentAt: now(), receivedAt: now() + database.rttMs });
    /**
     * @param {import('./store/schedule_rows.js').NewRow[]} rows
     */
    const insertRows = (rows) => {
        for (const row of rows) {
            if (!database.rows.has(row.id)) {
                database.rows.set(row.id, {
                    id: row.id, lane: row.lane, key: row.key, definedIn: 'code', lastSlotMs: null,
                    createdAtMs: row.createdAtMs, lastJobId: null, pausedAtMs: null, resumedAtMs: null,
                    labelsJson: row.copy.labelsJson, definitionHash: row.copy.hash, nextMs: row.nextMs,
                });
            }
        }
    };
    /** @type {import('./store/schedule_rows.js').RowStatements} */
    const ROWS = {
        readRows: async (_, __, ids) => ({
            clock: clock(),
            rows: ids.filter(id => database.rows.has(id))
                .map(id => structuredClone(/** @type {ScheduleRow} */ (database.rows.get(id)))),
        }),
        insertRows: async (_, __, rows) => insertRows(rows),
        rebuildLabels: async () => {},
        writeCopies: async (_, __, writes) => {
            for (const write of writes) {
                const row = /** @type {ScheduleRow} */ (database.rows.get(write.id));

                row.definitionHash = write.copy.hash;
                row.nextMs = row.pausedAtMs === null ? write.nextMs : row.nextMs;
            }
        },
        insertCoverage: async (_, __, scopes, nowMs) => {
            for (const { lane, scope } of scopes) {
                if (!database.coverage.has(`${lane}:${scope}`)) {
                    database.coverage.set(`${lane}:${scope}`, { coveredSinceMs: nowMs, lastFiredMs: nowMs });
                }
            }
        },
    };
    /** @type {import('./store/fire_slots.js').FireStatements} */
    const FIRE = {
        insertMissing: async (_, __, candidates) => insertRows(candidates.map(candidate => ({
            id: candidate.id,
            lane: candidate.lane,
            key: candidate.key,
            copy: candidate.copy,
            nextMs: candidate.nextMs,
            nextDueMs: candidate.nextDueMs,
            createdAtMs: candidate.slot - 1,
        }))),
        lockRows: async (_, __, ids) => {
            const rows = ids.filter(id => database.rows.has(id) && !database.locked.has(id)).map((id) => {
                const row = /** @type {ScheduleRow} */ (database.rows.get(id));

                return Object.assign(structuredClone(row), {
                    coverage: structuredClone(database.coverage.get(`${row.lane}:${row.key}`) ?? null),
                });
            });

            return { dbNowMs: Date.now(), rows };
        },
        findUnfinished: async (_, __, schedules) => new Set(schedules.map(({ lane, key }) => `${lane}:${key}`)
            .filter(id => database.unfinished.has(id))),
        insertJobs: async (_, __, jobs) => {
            const created = new Set();

            for (const job of jobs) {
                if (!database.jobs.includes(job.id)) {
                    database.jobs.push(job.id);
                    database.built.push({ job, firedAt: Date.now() });
                    created.add(job.id);
                }
            }

            return created;
        },
        updateRows: async (_, __, writes) => {
            for (const write of writes) {
                const row = /** @type {ScheduleRow} */ (database.rows.get(write.id));

                row.lastSlotMs = write.slot ?? row.lastSlotMs;
                row.nextMs = write.nextMs;
                row.lastJobId = write.job?.id ?? row.lastJobId;
                row.definitionHash = write.copy?.hash ?? row.definitionHash;
            }
        },
    };

    database.fire = params => runFire(/** @type {any} */ ({}), 'q_', FIRE, params);

    const store = /** @type {import('./store/store.js').Store} */ (/** @type {unknown} */ ({
        registerSchedules: async (/** @type {ScheduleEntry[]} */ entries) => {
            database.registers.push(entries.map(({ id }) => id));

            if (database.failRead) {
                throw database.failRead;
            }

            return runRegister({
                executor: /** @type {any} */ ({}),
                p: 'q_',
                statements: ROWS,
                inTransaction: func => func(/** @type {any} */ ({})),
            }, entries, now);
        },
        readSchedules: async (/** @type {string[]} */ ids) => {
            database.reads.push(ids);
            await database.holdRead;

            if (database.failRead) {
                throw database.failRead;
            }

            return ROWS.readRows(/** @type {any} */ ({}), 'q_', ids, now);
        },
        stampCoverage: async (
            /** @type {{ lane: string, scope: string }[]} */ scopes,
            /** @type {{ gapMs: number, minAgeMs: number }} */ { gapMs, minAgeMs },
        ) => {
            database.stamps.push(scopes.map(({ lane, scope }) => `${lane}:${scope}`));

            if (database.failStamp) {
                throw database.failStamp;
            }

            const nowMs = Date.now();

            for (const { lane, scope } of scopes) {
                const coverage = database.coverage.get(`${lane}:${scope}`);

                if (coverage && (coverage.lastFiredMs === null || coverage.lastFiredMs < nowMs - minAgeMs)) {
                    if (coverage.lastFiredMs === null || coverage.lastFiredMs < nowMs - gapMs) {
                        coverage.coveredSinceMs = nowMs;
                    }

                    coverage.lastFiredMs = nowMs;
                }
            }
        },
        fireSlots: async (/** @type {FireParams} */ params) => {
            database.fires.push(params);

            return database.failFire ? database.failFire(params) : database.fire(params);
        },
    }));

    return { database, store };
}

/**
 * The row of a schedule of `<lane>:k` that a process wrote before, and the coverage of its scope.
 * @param {FakeDatabase} database
 * @param {string} lane
 * @param {Partial<ScheduleRow>} fields
 * @param {Partial<Coverage>} [coverage] Default: covered for long, last stamped just now.
 */
function seedRow(database, lane, fields, coverage = {}) {
    const entry = entryOf(lane, { every: '1m' });

    database.rows.set(`${lane}:k`, {
        id: `${lane}:k`, lane, key: 'k', definedIn: 'code', lastSlotMs: null, createdAtMs: 0, lastJobId: null,
        pausedAtMs: null, resumedAtMs: null, labelsJson: null, definitionHash: entry.copy.hash, nextMs: null,
        ...fields,
    });
    database.coverage.set(`${lane}:k`, { coveredSinceMs: 0, lastFiredMs: Date.now(), ...coverage });
}

/**
 * Fails the next fires of the fake store, then lets them through.
 * @param {FakeDatabase} database
 * @param {number} times
 * @param {(params: FireParams) => FireResult} failure Throws, or gives another result.
 */
function failNext(database, times, failure) {
    let left = times;

    database.failFire = (params) => {
        left--;

        return left >= 0 ? failure(params) : database.fire(params);
    };
}

/**
 * The database is down until a time.
 * @param {FakeDatabase} database
 * @param {number} until
 */
function failUntil(database, until) {
    database.failFire = (params) => {
        if (Date.now() < until) {
            throw Object.assign(new Error('down'), { code: 'ECONNREFUSED' });
        }

        return database.fire(params);
    };
}

/**
 * The first fire is busy (another process holds the row), then the database clock is behind the process by `behindMs`
 * for the fires that follow, so they are deferred until the database reaches the time.
 * @param {FakeDatabase} database
 * @param {number} behindMs
 */
function deferBehind(database, behindMs) {
    let fires = 0;

    database.failFire = (params) => {
        fires++;

        const dbNowMs = Date.now() - behindMs;
        const [candidate] = params.candidates;

        if (fires === 1) {
            return { clock: null, decided: [], busy: [candidate.id], deferred: [] };
        }

        if (candidate.due > dbNowMs + params.limits.futureMs) {
            const clock = { dbNowMs, sentAt: Date.now(), receivedAt: Date.now() + 100 };

            return { clock, decided: [], busy: [], deferred: [candidate.id] };
        }

        return database.fire(params);
    };
}

/**
 * Fails each fire of the fake store with a schedule, decides the others.
 * @param {FakeDatabase} database
 * @param {string} id
 * @returns {{ calls: number }}
 */
function failWith(database, id) {
    const counter = { calls: 0 };

    database.failFire = (params) => {
        counter.calls++;

        if (params.candidates.some(candidate => candidate.id === id)) {
            throw new Error('a constraint');
        }

        return database.fire(params);
    };

    return counter;
}

/**
 * @typedef {object} TestContext
 * @property {import('./scheduler.js').Scheduler} scheduler
 * @property {FakeDatabase} database
 * @property {import('./types.js').SqlaneEvent[]} events
 * @property {string[]} created The names of onCreated().
 * @property {{ debug: import('vitest').Mock, info: import('vitest').Mock, warn: import('vitest').Mock,
 *     error: import('vitest').Mock }} logger
 * @property {() => Promise<void>} start Registers and starts, as createSqlane.start() does.
 * @property {ScheduleEntry[]} entries
 */

/**
 * @param {{ schedules: [string, object][], localOffsetMs?: number, offset?: { ms: number }, timings?: object }} options
 *     `offset`: an offset of the process clock that the test changes.
 * @returns {TestContext}
 */
function setup({ schedules, localOffsetMs = 0, offset = { ms: localOffsetMs }, timings = {} }) {
    const now = () => Date.now() + offset.ms;
    const { database, store } = fakeStore(now);
    /** @type {import('./types.js').SqlaneEvent[]} */
    const events = [];
    /** @type {string[]} */
    const created = [];
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const scheduler = createScheduler({
        store,
        defaults: resolveDefaults(),
        maxPayloadBytes: 1024,
        notifyChannel: null,
        onCreated: name => created.push(name),
        emit: event => events.push(/** @type {import('./types.js').SqlaneEvent} */ (event)),
        logger,
        // The fake timers move Date.now() only: as the monotonic clock too, so setSystemTime() is a stall, not a step
        timings: { now, monotonic: () => Date.now(), ...timings },
    });
    const entries = schedules.map(([name, options]) => entryOf(name, /** @type {Record<string, unknown>} */ (options)));

    for (const entry of entries) {
        scheduler.add(entry);
    }

    /** Registers and starts, as createSqlane.start() does */
    const start = async () => {
        scheduler.start(await scheduler.register());
        await vi.advanceTimersByTimeAsync(0);
    };

    return { scheduler, database, events, created, logger, start, entries };
}

/**
 * @param {FakeDatabase} database
 * @returns {string[][]} The schedule ids and scheduled times of each fire.
 */
function firedSlots(database) {
    return database.fires.map(({ candidates }) => candidates.map(({ id, slot }) => `${id}@${new Date(slot).toISOString()}`));
}

/** @type {(() => Promise<void>)[]} */
let stops = [];

beforeEach(() => {
    vi.useFakeTimers({ now: START });
});

afterEach(async () => {
    await Promise.all(stops.map(stop => stop()));
    stops = [];
    vi.useRealTimers();
});

/**
 * @param {Parameters<typeof setup>[0]} options
 * @returns {ReturnType<typeof setup>}
 */
function started(options) {
    const context = setup(options);

    stops.push(context.scheduler.stop);

    return context;
}

describe('start', () => {
    test('with no schedules: no statement, no timer', async () => {
        const { scheduler, database } = started({ schedules: [] });

        scheduler.start(null);
        await vi.advanceTimersByTimeAsync(10 * MINUTE_MS);

        expect(vi.getTimerCount()).toBe(0);
        expect([database.registers, database.reads, database.fires, database.stamps]).toStrictEqual([[], [], [], []]);
    });

    test('a new row: no time before the registration; its definition copy and coverage written', async () => {
        const { database, start, entries } = started({ schedules: [['tick', { every: '1m' }]] });

        await start();

        expect(database.registers).toStrictEqual([['tick:k']]);
        expect(database.rows.get('tick:k')).toMatchObject({
            createdAtMs: START, definitionHash: entries[0].copy.hash, nextMs: START + MINUTE_MS,
        });
        expect(database.coverage.get('tick:k')).toStrictEqual({ coveredSinceMs: START, lastFiredMs: START });
        expect(database.fires).toStrictEqual([]);
        await vi.advanceTimersByTimeAsync(MINUTE_MS);
        expect(firedSlots(database)).toStrictEqual([['tick:k@2026-06-01T12:01:00.000Z']]);
    });

    test('a changed definition: the registration writes its copy and the next time from the last handled one',
        async () => {
            const { database, start, entries } = started({ schedules: [['tick', { every: '1h' }]] });

            seedRow(database, 'tick', { definitionHash: 'old', lastSlotMs: START, nextMs: START + MINUTE_MS });
            await start();

            expect(database.rows.get('tick:k')).toMatchObject({
                definitionHash: entries[0].copy.hash, nextMs: START + HOUR_MS,
            });
        });

    test('a restart: a time missed briefly is added; one missed with no runner, by catchUp', async () => {
        const { database, start } = started({
            schedules: [
                ['on_time', { every: '1m' }],
                ['brief', { every: '1h', catchUp: 'none' }],
                ['latest', { every: '1h' }],
                ['none', { every: '1h', catchUp: 'none' }],
                ['done', { every: '1m' }],
            ],
        });

        vi.setSystemTime(START + (2 * MINUTE_MS));
        // The process before stopped stamping at 12:00:30; another one stamped `brief` 30 s ago
        seedRow(database, 'on_time', { lastSlotMs: START - MINUTE_MS }, { lastFiredMs: START + (30 * SECOND_MS) });
        seedRow(database, 'brief', { lastSlotMs: START - HOUR_MS }, { lastFiredMs: START + (90 * SECOND_MS) });
        seedRow(database, 'latest', { lastSlotMs: START - HOUR_MS }, { lastFiredMs: START + (30 * SECOND_MS) });
        seedRow(database, 'none', { lastSlotMs: START - HOUR_MS }, { lastFiredMs: START + (30 * SECOND_MS) });
        seedRow(database, 'done', { lastSlotMs: START + (2 * MINUTE_MS) });
        await start();

        expect(firedSlots(database)).toStrictEqual([[
            'brief:k@2026-06-01T12:00:00.000Z',
            'latest:k@2026-06-01T12:00:00.000Z',
            'none:k@2026-06-01T12:00:00.000Z',
            'on_time:k@2026-06-01T12:02:00.000Z',
        ]]);
        expect(database.jobs).toStrictEqual([
            'brief:schedule:k:2026-06-01T12:00:00.000Z',
            'latest:schedule:k:2026-06-01T12:00:00.000Z',
            'on_time:schedule:k:2026-06-01T12:02:00.000Z',
        ]);
        // Skipped: the next time moves on, the handled one stays
        expect(database.rows.get('none:k')).toMatchObject({ lastSlotMs: START - HOUR_MS, nextMs: START + HOUR_MS });
    });

    test('a schedule whose lane and key a database-defined schedule holds: not fired, one error event', async () => {
        const { database, start, events, logger } = started({ schedules: [['tick', { every: '1m' }]] });

        seedRow(database, 'tick', { definedIn: 'database' });
        await start();
        await vi.advanceTimersByTimeAsync(5 * MINUTE_MS);

        expect(database.fires).toStrictEqual([]);
        expect(database.stamps.flat()).not.toContain('tick:k');
        expect(events).toStrictEqual([{ type: 'error', operation: 'schedule_defined_in_database', error: expect.any(Error) }]);
        expect(logger.error).toHaveBeenCalledTimes(1);
    });

    test('a row that becomes database-defined after the start: reported once at its fire, then not fired', async () => {
        const { database, start, events } = started({ schedules: [['tick', { every: '1m' }]] });

        await start();
        /** @type {ScheduleRow} */ (database.rows.get('tick:k')).definedIn = 'database';
        await vi.advanceTimersByTimeAsync(5 * MINUTE_MS);

        expect(database.fires).toHaveLength(1);
        expect(database.jobs).toStrictEqual([]);
        expect(events.map(event => event.type)).toStrictEqual(['error']);
    });
});

describe('coverage', () => {
    test('stamped before the first fire, then at least every 15 s while a schedule is mounted', async () => {
        const { database, start } = started({ schedules: [['a', { every: '1h' }], ['b', { cron: '0 0 * * *' }]] });

        await start();
        expect(database.stamps).toStrictEqual([['a:k', 'b:k']]);
        await vi.advanceTimersByTimeAsync(MINUTE_MS);
        expect(database.stamps).toHaveLength(5);
        expect(database.coverage.get('a:k')).toStrictEqual({ coveredSinceMs: START, lastFiredMs: START + MINUTE_MS });
    });

    test('at most once per 5 s: a schedule each second stamps every 5 s', async () => {
        const { database, start } = started({ schedules: [['tick', { every: '1s' }]] });

        await start();
        await vi.advanceTimersByTimeAsync(20 * SECOND_MS);

        expect(database.stamps).toHaveLength(5);
        expect(database.jobs).toHaveLength(20);
    });

    test('1200 schedules: chunks of 500', async () => {
        const schedules = /** @type {[string, object][]} */ (
            Array.from({ length: 1200 }, (_, index) => [`job_${String(index).padStart(4, '0')}`, { every: '1h' }])
        );
        const { database, start } = started({ schedules });

        await start();

        expect(database.stamps.map(scopes => scopes.length)).toStrictEqual([500, 500, 200]);
    });

    test('a failed stamp: logged once, tried again at the next tick', async () => {
        const { database, start, logger, events } = started({ schedules: [['tick', { every: '1h' }]] });

        database.failStamp = Object.assign(new Error('down'), { code: 'ECONNREFUSED' });
        await start();
        await vi.advanceTimersByTimeAsync(15 * SECOND_MS);
        expect(database.stamps).toHaveLength(2);
        expect(logger.error).toHaveBeenCalledTimes(1);
        expect(events).toMatchObject([{ type: 'error', operation: 'schedule_fire' }]);
        database.failStamp = null;
        await vi.advanceTimersByTimeAsync(15 * SECOND_MS);
        expect(database.stamps).toHaveLength(3);
    });
});

describe('tick', () => {
    test('the schedules due at the same instant go in one fire; nextAt advances', async () => {
        const { database, start, events, created, entries } = started({
            schedules: [['a', { every: '1m' }], ['b', { cron: '* * * * *' }], ['c', { every: '1h' }]],
        });

        await start();
        await vi.advanceTimersByTimeAsync(2 * MINUTE_MS);

        expect(firedSlots(database)).toStrictEqual([
            ['a:k@2026-06-01T12:01:00.000Z', 'b:k@2026-06-01T12:01:00.000Z'],
            ['a:k@2026-06-01T12:02:00.000Z', 'b:k@2026-06-01T12:02:00.000Z'],
        ]);
        expect(events.filter(({ type }) => type === 'schedule_fired')).toHaveLength(4);
        expect(events[0]).toStrictEqual({
            type: 'schedule_fired',
            lane: 'a',
            scheduleKey: 'k',
            scheduledAt: new Date('2026-06-01T12:01:00.000Z'),
            late: false,
            jobId: 'a:schedule:k:2026-06-01T12:01:00.000Z',
        });
        expect(created).toStrictEqual(['a', 'b', 'a', 'b']);
        expect(entries.map(entry => entry.nextAt)).toStrictEqual([
            START + (3 * MINUTE_MS), START + (3 * MINUTE_MS), START + HOUR_MS,
        ]);
        expect(database.rows.get('a:k')).toMatchObject({
            lastSlotMs: START + (2 * MINUTE_MS),
            nextMs: START + (3 * MINUTE_MS),
            lastJobId: 'a:schedule:k:2026-06-01T12:02:00.000Z',
        });
    });

    test('on-time jobs are due at their time, late ones now', async () => {
        const { database, start } = started({ schedules: [['tick', { every: '1m' }]] });

        await start();

        const fireParams = /** @type {FireParams[]} */ ([]);

        database.failFire = (params) => {
            fireParams.push(params);

            return { clock: null, decided: [], busy: [], deferred: [] };
        };
        await vi.advanceTimersByTimeAsync(MINUTE_MS);

        const [candidate] = fireParams[0].candidates;

        expect(fireParams[0].buildJob(candidate, false)).toMatchObject({
            id: 'tick:schedule:k:2026-06-01T12:01:00.000Z',
            runAt: new Date('2026-06-01T12:01:00.000Z'),
            payloadJson: '{}',
        });
        expect(fireParams[0].buildJob(candidate, true)).toMatchObject({ runAt: null, delayMs: 0 });
    });

    test('a stall of 30 s on every 1s adds the latest time, once', async () => {
        const { database, start } = started({ schedules: [['tick', { every: '1s' }]] });

        await start();
        // The event loop blocks: the clock moves, no timer runs
        vi.setSystemTime(Date.now() + (29 * SECOND_MS));
        await vi.advanceTimersByTimeAsync(SECOND_MS);

        expect(firedSlots(database)).toStrictEqual([['tick:k@2026-06-01T12:00:30.000Z']]);
        expect(database.jobs).toStrictEqual(['tick:schedule:k:2026-06-01T12:00:30.000Z']);
    });

    test.each([
        ['latest', ['tick:schedule:k:2026-06-01T15:00:00.000Z']],
        ['none', []],
    ])('a stall of 3.5 h (no runner then), catchUp %s', async (catchUp, expected) => {
        const { database, start } = started({ schedules: [['tick', { every: '1h', catchUp }]] });

        await start();
        vi.setSystemTime(Date.now() + (3.5 * HOUR_MS) - MINUTE_MS);
        await vi.advanceTimersByTimeAsync(MINUTE_MS);

        expect(database.jobs).toStrictEqual(expected);
    });

    test('a deferred time keeps its next time, and fires when the database reaches it', async () => {
        const { database, start } = started({ schedules: [['tick', { every: '1m' }]] });

        await start();
        // The database clock is behind the time, once
        failNext(database, 1, params => ({
            clock: null, decided: [], busy: [], deferred: params.candidates.map(({ id }) => id),
        }));
        await vi.advanceTimersByTimeAsync(MINUTE_MS);

        expect(firedSlots(database)).toStrictEqual([['tick:k@2026-06-01T12:01:00.000Z']]);
        expect(database.jobs).toStrictEqual([]);
        await vi.advanceTimersByTimeAsync(100);
        expect(firedSlots(database).flat()).toStrictEqual(['tick:k@2026-06-01T12:01:00.000Z', 'tick:k@2026-06-01T12:01:00.000Z']);
        expect(database.jobs).toStrictEqual(['tick:schedule:k:2026-06-01T12:01:00.000Z']);
    });

    test('overlap prevent: a time handled without a job while a job is unfinished; its event has no job', async () => {
        const { database, start, events, created } = started({ schedules: [['tick', { every: '1m', overlap: 'prevent' }]] });

        await start();
        await vi.advanceTimersByTimeAsync(MINUTE_MS);
        database.unfinished.add('tick:k');
        await vi.advanceTimersByTimeAsync(MINUTE_MS);

        /** @type {import('./types.js').ScheduleFiredEvent[]} */
        const fired = /** @type {any[]} */ (events);

        expect(fired.map(event => event.jobId)).toStrictEqual(['tick:schedule:k:2026-06-01T12:01:00.000Z', null]);
        expect(created).toStrictEqual(['tick']);
        expect(database.rows.get('tick:k')).toMatchObject({
            lastSlotMs: START + (2 * MINUTE_MS), lastJobId: 'tick:schedule:k:2026-06-01T12:01:00.000Z',
        });
    });

    test('a time 30 days away: the timer sleeps 15 s at most, for the stamps', async () => {
        const { start } = started({ schedules: [['monthly', { cron: '0 0 1 * *' }]] });

        await start();
        await vi.advanceTimersToNextTimerAsync();

        expect(Date.now() - START).toBe(15 * SECOND_MS);
    });

    test('a schedule with no time within the horizon is left out of the timer', async () => {
        const { database, start, entries } = started({ schedules: [['never', { cron: '0 0 1 1 *' }]] });

        // As if the cron had no time within the horizon
        Object.assign(entries[0].timing, { cron: parseCron('0 0 30 2 *') });
        await start();
        await vi.advanceTimersByTimeAsync(10 * MINUTE_MS);

        expect(database.fires).toStrictEqual([]);
        expect(entries[0].nextAt).toBeNull();
    });
});

describe('the clock of the database', () => {
    test.each([
        ['30 s behind', -30_000],
        ['30 s ahead', 30_000],
        ['1 h ahead', 3_600_000],
    ])('a process clock %s fires at the time of the database', async (_, localOffsetMs) => {
        const { database, start, logger } = started({ schedules: [['tick', { every: '1m' }]], localOffsetMs });

        await start();
        await vi.advanceTimersByTimeAsync(MINUTE_MS - 1);
        expect(database.fires).toStrictEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        expect(firedSlots(database)).toStrictEqual([['tick:k@2026-06-01T12:01:00.000Z']]);
        expect(database.jobs).toStrictEqual(['tick:schedule:k:2026-06-01T12:01:00.000Z']);
        await vi.advanceTimersByTimeAsync(5 * MINUTE_MS);
        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith(
            { skewMs: -localOffsetMs },
            'sqlane: the clock of this process differs from the database clock',
        );
    });

    test('a sample with a round trip over 50 ms does not move a known skew, and gives no warning', async () => {
        const { database, start, logger } = started({ schedules: [['tick', { every: '1m' }]], localOffsetMs: -3000 });

        await start();
        // Then each statement waits 2 s for a lock
        database.rttMs = 2000;
        // 9 minutes: the good sample of the start stays in its window of 10 minutes
        await vi.advanceTimersByTimeAsync((9 * MINUTE_MS) + 100);

        expect(database.fires.map(({ candidates }) => candidates[0].slot - START))
            .toStrictEqual(Array.from({ length: 9 }, (_, index) => (index + 1) * MINUTE_MS));
        expect(database.jobs).toHaveLength(9);
        expect(logger.warn).not.toHaveBeenCalled();
    });

    test('the registration seeds the skew, even with a slow round trip: a deferred time at start still fires',
        async () => {
            const { database, start, logger } = started({ schedules: [['tick', { every: '1m' }]], localOffsetMs: 5000 });

            seedRow(database, 'tick', { lastSlotMs: START - MINUTE_MS });
            database.rttMs = 60;
            vi.setSystemTime(START + (59.5 * SECOND_MS));
            await start();
            await vi.advanceTimersByTimeAsync(2 * MINUTE_MS);

            expect(database.jobs.slice(0, 2)).toStrictEqual([
                'tick:schedule:k:2026-06-01T12:00:00.000Z',
                'tick:schedule:k:2026-06-01T12:01:00.000Z',
            ]);
            expect(logger.warn).not.toHaveBeenCalled();
        });
});

describe('paused rows', () => {
    test('a time of a paused row is decided, not added: no job, no event; the next time is tried at its time',
        async () => {
            const { database, start, events } = started({ schedules: [['tick', { every: '1m' }]] });

            await start();
            /** @type {ScheduleRow} */ (database.rows.get('tick:k')).pausedAtMs = Date.now();
            await vi.advanceTimersByTimeAsync(3 * MINUTE_MS);

            expect(firedSlots(database)).toStrictEqual([
                ['tick:k@2026-06-01T12:01:00.000Z'],
                ['tick:k@2026-06-01T12:02:00.000Z'],
                ['tick:k@2026-06-01T12:03:00.000Z'],
            ]);
            expect(database.jobs).toStrictEqual([]);
            expect(events).toStrictEqual([]);
        });

    test('a paused row at start: no fire of its missed time', async () => {
        const { database, start } = started({ schedules: [['tick', { every: '1h' }]] });

        seedRow(database, 'tick', { lastSlotMs: START - HOUR_MS, pausedAtMs: START - HOUR_MS });
        await start();

        expect(database.fires).toStrictEqual([]);
    });
});

describe('busy rows', () => {
    test('a busy row is read again after 1 s: the holder took the time', async () => {
        const { database, start, events } = started({ schedules: [['tick', { every: '1m' }]] });

        await start();
        database.locked.add('tick:k');
        await vi.advanceTimersByTimeAsync(MINUTE_MS);
        // The holder handles the time, and commits
        /** @type {ScheduleRow} */ (database.rows.get('tick:k')).lastSlotMs = START + MINUTE_MS;
        database.locked.delete('tick:k');
        await vi.advanceTimersByTimeAsync(SECOND_MS);

        expect(database.reads).toStrictEqual([['tick:k']]);
        expect(database.fires).toHaveLength(1);
        expect(events).toStrictEqual([]);
    });

    test('the holder rolled back: the recheck fires the time again', async () => {
        const { database, start } = started({ schedules: [['tick', { every: '1m' }]] });

        await start();
        database.locked.add('tick:k');
        await vi.advanceTimersByTimeAsync(MINUTE_MS);
        database.locked.delete('tick:k');
        await vi.advanceTimersByTimeAsync(SECOND_MS);

        expect(firedSlots(database)).toStrictEqual([
            ['tick:k@2026-06-01T12:01:00.000Z'],
            ['tick:k@2026-06-01T12:01:00.000Z'],
        ]);
        expect(database.jobs).toStrictEqual(['tick:schedule:k:2026-06-01T12:01:00.000Z']);
    });

    test('a missing row: on time, fired with insertMissing', async () => {
        const { database, start } = started({ schedules: [['tick', { every: '1m' }]] });

        await start();
        database.rows.delete('tick:k');
        await vi.advanceTimersByTimeAsync(MINUTE_MS + SECOND_MS);

        expect(database.fires.map(({ candidates }) => candidates[0].insertMissing)).toStrictEqual([undefined, true]);
        expect(database.jobs).toStrictEqual(['tick:schedule:k:2026-06-01T12:01:00.000Z']);
    });

    test('a row paused while busy: the recheck reads it paused, and drops the time: no fire again', async () => {
        const { database, start, events } = started({ schedules: [['tick', { every: '1m' }]] });

        await start();
        database.locked.add('tick:k');
        await vi.advanceTimersByTimeAsync(MINUTE_MS);
        /** @type {ScheduleRow} */ (database.rows.get('tick:k')).pausedAtMs = Date.now();
        database.locked.delete('tick:k');
        await vi.advanceTimersByTimeAsync(10 * SECOND_MS);

        expect(database.reads).toStrictEqual([['tick:k']]);
        expect(database.fires).toHaveLength(1);
        expect(database.jobs).toStrictEqual([]);
        expect(events).toStrictEqual([]);
    });

    test('a missing row of a schedule each second, whose fires take 5 ms: the next times do not put its recheck off',
        async () => {
            const { database, start } = started({ schedules: [['tick', { every: '1s' }]] });

            await start();
            database.rows.delete('tick:k');
            database.failFire = async (params) => {
                const result = await database.fire(params);

                // The fire took 5 ms: the clock is past its time when the scheduler applies it
                vi.setSystemTime(Date.now() + 5);

                return result;
            };
            await vi.advanceTimersByTimeAsync(5 * SECOND_MS);

            expect(database.reads).toHaveLength(1);
            expect(database.rows.has('tick:k')).toBe(true);
            expect(database.jobs.length).toBeGreaterThanOrEqual(3);
        });

    test('a row that stays busy: the rechecks back off, up to 60 s, and warn once past 60 s', async () => {
        const { database, start, logger } = started({ schedules: [['daily', { cron: '0 0 * * *' }]] });
        const firedAt = /** @type {number[]} */ ([]);

        vi.setSystemTime(Date.parse('2026-06-01T23:59:00Z'));
        await start();
        database.failFire = (params) => {
            firedAt.push(Date.now());

            return { clock: null, decided: [], busy: params.candidates.map(({ id }) => id), deferred: [] };
        };
        await vi.advanceTimersByTimeAsync(11 * MINUTE_MS);

        const gaps = firedAt.slice(1).map((at, index) => (at - firedAt[index]) / SECOND_MS);

        expect(new Date(firedAt[0]).toISOString()).toBe('2026-06-02T00:00:00.000Z');
        expect(gaps.slice(0, 8)).toStrictEqual([1, 2, 4, 8, 16, 32, 60, 60]);
        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith(
            expect.objectContaining({ scheduleId: 'daily:k' }),
            'sqlane: the row of a schedule stays locked by another transaction',
        );
    });
});

describe('errors', () => {
    const transient = Object.assign(new Error('deadlock'), { code: '40P01' });
    const connection = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });

    test('a transient error retries the chunk once, at once', async () => {
        const { database, start } = started({ schedules: [['tick', { every: '1m' }]] });

        await start();
        failNext(database, 1, () => {
            throw transient;
        });
        await vi.advanceTimersByTimeAsync(MINUTE_MS);

        expect(database.fires).toHaveLength(2);
        expect(database.jobs).toStrictEqual(['tick:schedule:k:2026-06-01T12:01:00.000Z']);
    });

    test('a connection error with 500 due times: one fire per backoff step, one error, then recovery', async () => {
        const schedules = /** @type {[string, object][]} */ (
            Array.from({ length: 500 }, (_, index) => [`job_${String(index).padStart(3, '0')}`, { every: '1m' }])
        );
        const { database, start, logger, events, scheduler } = started({ schedules });

        await start();
        database.failFire = () => {
            throw connection;
        };
        await vi.advanceTimersByTimeAsync(MINUTE_MS);
        expect(database.fires).toHaveLength(1);
        expect(database.fires[0].candidates).toHaveLength(100);

        // The backoff
        for (const [index, seconds] of [5, 10, 20, 40, 60, 60].entries()) {
            // oxlint-disable-next-line no-await-in-loop -- one step after the other
            await vi.advanceTimersByTimeAsync((seconds * SECOND_MS) - 1);
            expect(database.fires).toHaveLength(index + 1);
            // oxlint-disable-next-line no-await-in-loop -- one step after the other
            await vi.advanceTimersByTimeAsync(1);
            expect(database.fires).toHaveLength(index + 2);
        }

        expect(logger.error).toHaveBeenCalledTimes(1);
        expect(events.filter(({ type }) => type === 'error')).toMatchObject([{ operation: 'schedule_fire' }]);
        expect(logger.debug).toHaveBeenCalledTimes(6);

        database.failFire = null;
        await vi.advanceTimersByTimeAsync(60 * SECOND_MS);

        expect(database.jobs).toHaveLength(500);
        expect(logger.info).toHaveBeenCalledTimes(1);
        expect(logger.info).toHaveBeenCalledWith({ late: 0 }, 'sqlane: schedules enqueue their slots again');

        // close() during an outage: resolves after the fire in flight, and none comes after it
        database.failFire = () => {
            throw connection;
        };
        await vi.advanceTimersByTimeAsync(5 * MINUTE_MS);

        const fires = database.fires.length;

        await scheduler.stop();
        await vi.advanceTimersByTimeAsync(10 * MINUTE_MS);
        expect(database.fires).toHaveLength(fires);
        expect(vi.getTimerCount()).toBe(0);
    });

    test('another error of one schedule in a chunk of 100: the bisect finds it, the 99 others are added', async () => {
        const schedules = /** @type {[string, object][]} */ (
            Array.from({ length: 100 }, (_, index) => [`job_${String(index).padStart(3, '0')}`, { every: '1m' }])
        );
        const { database, start, logger } = started({ schedules });

        await start();

        const counter = failWith(database, 'job_042:k');

        await vi.advanceTimersByTimeAsync(MINUTE_MS);

        expect(counter.calls).toBeLessThanOrEqual(15);
        // One error for the bad schedule, not a second one for the outage
        expect(logger.error).toHaveBeenCalledTimes(1);
        expect(database.jobs).toHaveLength(99);
        expect(logger.error).toHaveBeenCalledWith(
            expect.objectContaining({ err: expect.any(Error), scheduleId: 'job_042:k' }),
            'sqlane: a schedule could not enqueue its slot',
        );
    });

    test('a schedule that keeps failing logs one error and one event, and no recovery, until it succeeds', async () => {
        const schedules = /** @type {[string, object][]} */ ([['bad', { every: '1m' }], ['good', { every: '1m' }]]);
        const { database, start, logger, events } = started({ schedules });

        await start();
        failWith(database, 'bad:k');
        await vi.advanceTimersByTimeAsync(5 * MINUTE_MS);

        expect(logger.error).toHaveBeenCalledTimes(1);
        expect(events.filter(({ type }) => type === 'error')).toHaveLength(1);
        expect(logger.info).not.toHaveBeenCalled();
        expect(database.jobs.filter(id => id.startsWith('good:'))).toHaveLength(5);

        // It succeeds, then fails again: a new error
        database.failFire = null;
        await vi.advanceTimersByTimeAsync(MINUTE_MS);
        failWith(database, 'bad:k');
        await vi.advanceTimersByTimeAsync(MINUTE_MS);

        expect(logger.error).toHaveBeenCalledTimes(2);
    });

    test('a failure after fires that were only busy logs an error again', async () => {
        const { database, start, logger } = started({ schedules: [['tick', { every: '1m' }]] });

        await start();
        failNext(database, 1, () => {
            throw Object.assign(new Error('down'), { code: 'ECONNREFUSED' });
        });
        await vi.advanceTimersByTimeAsync(MINUTE_MS);
        // The next fires succeed, but another process takes the times
        database.locked.add('tick:k');
        await vi.advanceTimersByTimeAsync(2 * MINUTE_MS);
        database.locked.delete('tick:k');
        failNext(database, 1, () => {
            throw Object.assign(new Error('down'), { code: 'ECONNREFUSED' });
        });
        await vi.advanceTimersByTimeAsync(MINUTE_MS);

        expect(logger.error).toHaveBeenCalledTimes(2);
    });
});

describe('stop', () => {
    test('waits for the fire in flight; no fire comes after it', async () => {
        const { database, start, scheduler } = started({ schedules: [['tick', { every: '1m' }]] });

        await start();

        const { promise, resolve: release } = /** @type {PromiseWithResolvers<FireResult>} */ (Promise.withResolvers());

        database.failFire = () => promise;
        await vi.advanceTimersByTimeAsync(MINUTE_MS);

        let stopped = false;
        const stopping = (async () => {
            await scheduler.stop();
            stopped = true;
        })();

        await vi.advanceTimersByTimeAsync(0);
        expect(stopped).toBe(false);
        release({ clock: null, decided: [], busy: [], deferred: [] });
        await stopping;
        await vi.advanceTimersByTimeAsync(10 * MINUTE_MS);

        expect(database.fires).toHaveLength(1);
        expect(vi.getTimerCount()).toBe(0);
    });

    test('a stop before start(): no timer, no fire', async () => {
        const { database, scheduler } = started({ schedules: [['tick', { every: '1m' }]] });
        const read = await scheduler.register();

        await scheduler.stop();
        scheduler.start(read);
        await vi.advanceTimersByTimeAsync(10 * MINUTE_MS);

        expect(database.fires).toStrictEqual([]);
        expect(vi.getTimerCount()).toBe(0);
    });

    test('a failed registration retries in the background', async () => {
        const { database, scheduler } = started({ schedules: [['tick', { every: '1m' }]] });

        database.failRead = Object.assign(new Error('down'), { code: 'ECONNREFUSED' });
        // As runner.start() does when its registration fails
        scheduler.reportFailure(database.failRead);
        scheduler.start(null);
        await vi.advanceTimersByTimeAsync(15 * SECOND_MS);
        expect(database.registers).toHaveLength(2);
        database.failRead = null;
        await vi.advanceTimersByTimeAsync(20 * SECOND_MS);
        expect(database.registers).toHaveLength(3);
        await vi.advanceTimersByTimeAsync(MINUTE_MS);
        expect(database.jobs).toHaveLength(1);
    });
});

test('a second schedule with the same lane and key throws', () => {
    const { scheduler } = setup({ schedules: [['tick', { every: '1m' }]] });

    expect(() => scheduler.add(entryOf('tick', { every: '1h' })))
        .toThrow('mount(): the schedule "k" of lane "tick" is mounted here already');
    expect(() => scheduler.add(entryOf('tick', { every: '1h', key: 'other' }))).not.toThrow();
});

describe('jitter', () => {
    // job_0:k, every 1h, jitter 59m: a fixed offset of the key
    const hourly = { every: '1h', jitter: '59m' };

    test.each(['latest', 'none'])('a restart inside the window, catchUp %s: the time fires at its due time, on time',
        async (catchUp) => {
            const options = { ...hourly, catchUp };
            const { database, start, entries } = started({ schedules: [['job_0', options]] });
            const due = dueTime('job_0', options, '2026-06-01T10:00:00Z');

            vi.setSystemTime(Date.parse('2026-06-01T10:20:00Z'));
            seedRow(database, 'job_0', { lastSlotMs: Date.parse('2026-06-01T09:00:00Z') });
            await start();

            expect(database.fires).toStrictEqual([]);
            expect(entries[0].nextAt).toBe(Date.parse('2026-06-01T10:00:00Z'));
            await vi.advanceTimersByTimeAsync(due - Date.now());

            expect(database.built).toStrictEqual([{
                job: expect.objectContaining({ id: 'job_0:schedule:k:2026-06-01T10:00:00.000Z', runAt: new Date(due) }),
                firedAt: due,
            }]);
        });

    test('a fire that retries past the next time: the next time still fires at its due time', async () => {
        const { database, start } = started({ schedules: [['job_0', hourly]] });
        const due10 = dueTime('job_0', hourly, '2026-06-01T10:00:00Z');
        const due11 = dueTime('job_0', hourly, '2026-06-01T11:00:00Z');

        vi.setSystemTime(Date.parse('2026-06-01T09:59:00Z'));
        await start();
        failUntil(database, Date.parse('2026-06-01T11:00:30Z'));
        await vi.advanceTimersByTimeAsync(2 * HOUR_MS);

        expect(database.built.map(({ job, firedAt }) => [job.id, job.delayMs, firedAt === due11])).toStrictEqual([
            ['job_0:schedule:k:2026-06-01T10:00:00.000Z', due10 - Date.parse('2026-06-01T10:00:00Z'), false],
            ['job_0:schedule:k:2026-06-01T11:00:00.000Z', 0, true],
        ]);
    });

    test('a gap below the jitter: 0,5 * * * * with jitter 10m fires every time, in order, at its due time', async () => {
        const options = { cron: '0,5 * * * *', jitter: '10m' };
        const { database, start } = started({ schedules: [['report', options]] });

        await start();
        await vi.advanceTimersByTimeAsync(12 * HOUR_MS);

        // 12:05, then :00 and :05 of 13:00 to 23:00
        const slots = ['2026-06-01T12:05:00.000Z', ...Array.from({ length: 22 }, (_, index) => new Date(
            START + ((Math.floor(index / 2) + 1) * HOUR_MS) + ((index % 2) * 300_000),
        ).toISOString())];

        expect(database.built.map(({ job, firedAt }) => [job.id, firedAt])).toStrictEqual(
            slots.map(slot => [`report:schedule:k:${slot}`, dueTime('report', options, slot)]),
        );
    });

    test('a late catch-up keeps its offset as a delay', async () => {
        const { database, start } = started({ schedules: [['job_0', hourly]] });

        // After the due time of 10:00, more than 1 minute: late
        vi.setSystemTime(Date.parse('2026-06-01T10:59:30Z'));
        seedRow(database, 'job_0', { lastSlotMs: Date.parse('2026-06-01T08:00:00Z') });
        await start();

        expect(database.built.map(({ job }) => [job.id, job.delayMs, job.runAt])).toStrictEqual([[
            'job_0:schedule:k:2026-06-01T10:00:00.000Z',
            dueTime('job_0', hourly, '2026-06-01T10:00:00Z') - Date.parse('2026-06-01T10:00:00Z'),
            null,
        ]]);
    });

    test('a deferred time at start stays tracked', async () => {
        const { database, start } = started({ schedules: [['job_0', hourly]] });
        const due = dueTime('job_0', hourly, '2026-06-01T10:00:00Z');

        vi.setSystemTime(due + 500);
        seedRow(database, 'job_0', { lastSlotMs: Date.parse('2026-06-01T09:00:00Z') });
        failNext(database, 1, params => ({
            clock: null, decided: [], busy: [], deferred: params.candidates.map(({ id }) => id),
        }));
        await start();
        await vi.advanceTimersByTimeAsync(SECOND_MS);

        expect(database.jobs).toStrictEqual(['job_0:schedule:k:2026-06-01T10:00:00.000Z']);
    });

    test('the row: its next time and due time (fire_at)', async () => {
        const { database, start, entries } = started({ schedules: [['job_0', hourly]] });

        await start();

        expect(database.rows.get('job_0:k')?.nextMs).toBe(START + HOUR_MS);
        expect(entries[0].copy).toMatchObject({ jitterMs: 59 * MINUTE_MS, offsetMs: entries[0].offsetMs });
    });
});

describe('the clock of the process', () => {
    test('a busy time whose recheck comes back deferred waits: no read and fire in a loop', async () => {
        const { database, start } = started({ schedules: [['tick', { every: '1m' }]] });

        await start();
        deferBehind(database, 3000);
        await vi.advanceTimersByTimeAsync(MINUTE_MS + (5 * SECOND_MS));

        // The busy fire, the recheck read and its deferred fire, the fire at the time of the database
        expect(database.fires.length).toBeLessThanOrEqual(4);
        expect(database.reads.length).toBeLessThanOrEqual(2);
        expect(database.jobs).toStrictEqual(['tick:schedule:k:2026-06-01T12:01:00.000Z']);
    });

    test('a step of the process clock moves the skew: the next time fires on time', async () => {
        const offset = { ms: 0 };
        const { database, start } = started({ schedules: [['tick', { every: '1m', catchUp: 'none' }]], offset });

        await start();
        await vi.advanceTimersByTimeAsync(MINUTE_MS);
        // NTP steps the process clock back 2 minutes; later statements have a slower round trip than the old samples
        offset.ms = -2 * MINUTE_MS;
        database.rttMs = 10;
        await vi.advanceTimersByTimeAsync((2 * MINUTE_MS) + SECOND_MS);

        // Each within a round trip of its time
        const lateness = database.built.map(({ job, firedAt }) => firedAt - Date.parse(job.id.slice(-24)));

        expect(database.built.map(({ job }) => job.id)).toStrictEqual([
            'tick:schedule:k:2026-06-01T12:01:00.000Z',
            'tick:schedule:k:2026-06-01T12:02:00.000Z',
            'tick:schedule:k:2026-06-01T12:03:00.000Z',
        ]);
        expect(Math.max(...lateness)).toBeLessThan(100);
    });

    test('a suspend (the monotonic clock stops, the wall clock goes on): the first time after it fires', async () => {
        const suspended = { ms: 0 };
        const { database, start } = started({
            schedules: [['tick', { every: '1m', catchUp: 'none' }]],
            timings: { monotonic: () => Date.now() - suspended.ms },
        });

        await start();
        // The host sleeps 10 min 50 s: no timer runs, the monotonic clock stands still
        vi.setSystemTime(Date.now() + (10 * MINUTE_MS) + (50 * SECOND_MS));
        suspended.ms += (10 * MINUTE_MS) + (50 * SECOND_MS);
        // The timer runs late, after the resume; then the next time
        await vi.advanceTimersByTimeAsync(2 * MINUTE_MS);

        expect(database.built.map(({ job }) => job.id).slice(0, 2)).toStrictEqual([
            'tick:schedule:k:2026-06-01T12:11:00.000Z',
            'tick:schedule:k:2026-06-01T12:12:00.000Z',
        ]);
    });

    test('a forward step of the process clock keeps every time of a short period', async () => {
        // The process clock is 10 s behind the database, with good samples; then NTP steps it forward
        const offset = { ms: -10_000 };
        const { database, start } = started({ schedules: [['tick', { every: '2s', catchUp: 'none' }]], offset });

        await start();
        await vi.advanceTimersByTimeAsync(5 * SECOND_MS);
        offset.ms = 0;
        await vi.advanceTimersByTimeAsync(20 * SECOND_MS);

        const slots = database.jobs.map(id => Date.parse(id.slice(-24)));
        const gaps = slots.slice(1).map((slot, index) => slot - slots[index]);

        expect(slots.length).toBeGreaterThanOrEqual(11);
        expect(gaps.filter(gap => gap !== 2 * SECOND_MS)).toStrictEqual([]);
    });
});

describe('runtime add and remove', () => {
    test('an add while start() has no schedule to register: registered at once, not after a backoff', async () => {
        const { database, scheduler } = started({ schedules: [] });

        // As runner.start() does: it found no schedule to register, then a mount came during its start
        scheduler.add(entryOf('tick', { every: '1m', key: 'a' }));
        scheduler.start(null);
        await vi.advanceTimersByTimeAsync(0);
        expect(database.registers).toStrictEqual([['tick:a']]);
    });

    test('an add during the registration of start(): registered after it, its rows read, not fired as busy',
        async () => {
            const { database, scheduler } = started({ schedules: [['old', { every: '1m' }]] });
            const read = await scheduler.register();

            scheduler.add(entryOf('tick', { every: '1m', key: 'a' }));
            scheduler.start(read);
            await vi.advanceTimersByTimeAsync(MINUTE_MS);
            expect(database.registers).toStrictEqual([['old:k'], ['tick:a']]);
            expect(firedSlots(database)).toStrictEqual([['old:k@2026-06-01T12:01:00.000Z', 'tick:a@2026-06-01T12:01:00.000Z']]);
            expect(database.reads).toStrictEqual([]);
        });

    test('a remove and an add of the same id during the read of a recheck: the old candidate is not fired', async () => {
        const { database, scheduler, start, entries } = started({ schedules: [['tick', { every: '1m' }]] });
        const held = Promise.withResolvers();

        await start();
        database.locked.add('tick:k');
        await vi.advanceTimersByTimeAsync(MINUTE_MS);
        database.locked.delete('tick:k');
        database.holdRead = /** @type {Promise<any>} */ (held.promise);
        await vi.advanceTimersByTimeAsync(SECOND_MS);
        expect(database.reads).toStrictEqual([['tick:k']]);
        scheduler.remove(entries[0]);

        const next = entryOf('tick', { every: '2m' });

        scheduler.add(next);
        held.resolve(undefined);
        await vi.advanceTimersByTimeAsync(0);
        // The candidate of the old entry (every 1m, the time 12:01) is gone with it
        expect(database.fires.slice(1).flatMap(({ candidates }) => candidates.map(({ copy }) => copy.hash)))
            .not.toContain(entries[0].copy.hash);
    });

    test('the first schedule after a start with none: registered at once, then fired', async () => {
        const { database, scheduler } = started({ schedules: [] });

        // As createSqlane.start() does: no registration without a schedule
        scheduler.start(null);
        scheduler.add(entryOf('tick', { every: '1m', key: 'a' }));
        await vi.advanceTimersByTimeAsync(0);
        expect(database.registers).toStrictEqual([['tick:a']]);
        await vi.advanceTimersByTimeAsync(MINUTE_MS);
        expect(firedSlots(database)).toStrictEqual([['tick:a@2026-06-01T12:01:00.000Z']]);
    });

    test('an add during a failed check of the server (not started yet) registers once the check passes', async () => {
        const { database, scheduler } = started({ schedules: [['old', { every: '1m' }]] });

        scheduler.add(entryOf('tick', { every: '1m', key: 'a' }));
        await vi.advanceTimersByTimeAsync(MINUTE_MS);
        expect(database.registers).toStrictEqual([]);
        scheduler.startRegistering();
        await vi.advanceTimersByTimeAsync(0);
        expect(database.registers).toStrictEqual([['old:k', 'tick:a']]);
    });

    test('an add during a failing registration waits for its next try, which registers both', async () => {
        const { database, scheduler } = started({ schedules: [['old', { every: '1m' }]] });

        database.failRead = Object.assign(new Error('down'), { code: 'ECONNREFUSED' });
        // As runner.start() does when its registration fails
        scheduler.reportFailure(database.failRead);
        scheduler.start(null);
        await vi.advanceTimersByTimeAsync(SECOND_MS);
        scheduler.add(entryOf('tick', { every: '1m', key: 'a' }));
        await vi.advanceTimersByTimeAsync(0);
        expect(database.registers).toStrictEqual([]);
        database.failRead = null;
        await vi.advanceTimersByTimeAsync(4 * SECOND_MS);
        expect(database.registers).toStrictEqual([['old:k', 'tick:a']]);
    });

    test('a remove during a fire: the fire completes with its entry; no fire after it', async () => {
        const { database, scheduler, start, entries, events } = started({ schedules: [['tick', { every: '1m' }]] });

        await start();

        const { promise, resolve: release } = /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers());

        database.failFire = async (params) => {
            await promise;

            return database.fire(params);
        };
        await vi.advanceTimersByTimeAsync(MINUTE_MS);
        scheduler.remove(entries[0]);
        release();
        await vi.advanceTimersByTimeAsync(0);
        expect(database.jobs).toStrictEqual(['tick:schedule:k:2026-06-01T12:01:00.000Z']);
        expect(events.map(({ type }) => type)).toStrictEqual(['schedule_fired']);
        await vi.advanceTimersByTimeAsync(5 * MINUTE_MS);
        expect(database.fires).toHaveLength(1);
        expect(scheduler.has('tick:k')).toBe(false);
    });

    test('a remove during a recheck: no read and no fire after it', async () => {
        const { database, scheduler, start, entries } = started({ schedules: [['tick', { every: '1m' }]] });

        await start();
        database.locked.add('tick:k');
        await vi.advanceTimersByTimeAsync(MINUTE_MS);
        expect(database.fires).toHaveLength(1);
        scheduler.remove(entries[0]);
        await vi.advanceTimersByTimeAsync(5 * MINUTE_MS);
        expect(database.reads).toStrictEqual([]);
        expect(database.fires).toHaveLength(1);
    });

    test('a remove, then an add of the same id: the new entry registers and fires; a remove of the old one does nothing',
        async () => {
            const { database, scheduler, start, entries } = started({ schedules: [['tick', { every: '1m' }]] });

            await start();
            scheduler.remove(entries[0]);
            scheduler.add(entryOf('tick', { every: '1m' }));
            scheduler.remove(entries[0]);
            await vi.advanceTimersByTimeAsync(MINUTE_MS);
            expect(database.registers).toStrictEqual([['tick:k'], ['tick:k']]);
            expect(firedSlots(database)).toStrictEqual([['tick:k@2026-06-01T12:01:00.000Z']]);
        });
});
