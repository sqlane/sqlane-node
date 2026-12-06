export type Executor = import('../types.js').Executor;
export type Family = 'mysql' | 'postgres';
export type Db = {
    executor: Executor;
    family: Family;
    p: string;
};
export type LockedSchedule = {
    id: string;
    lane: string;
    key: string;
    definedIn: 'code' | 'database';
    labels: Record<string, string>;
    /**
     * Oldest first.
     */
    pauses: import('./schedule_labels.js').StoredPause[];
    pausedAtMs: number | null;
    cron: string | null;
    timeZone: string | null;
    everyMs: number | null;
    everyFromMs: number | null;
    offsetMs: number;
};
/**
 * A schedule's row, locked.
 * @typedef {object} LockedSchedule
 * @property {string} id
 * @property {string} lane
 * @property {string} key
 * @property {'code' | 'database'} definedIn
 * @property {Record<string, string>} labels
 * @property {import('./schedule_labels.js').StoredPause[]} pauses Oldest first.
 * @property {number | null} pausedAtMs
 * @property {string | null} cron
 * @property {string | null} timeZone
 * @property {number | null} everyMs
 * @property {number | null} everyFromMs
 * @property {number} offsetMs
 */
/**
 * The ids of these that exist: a plain read by primary key, no lock.
 * @param {Db} db
 * @param {readonly string[]} ids
 * @returns {Promise<string[]>}
 */
export declare function readNamed({ executor, family, p }: Db, ids: readonly string[]): Promise<string[]>;
/**
 * @param {Pick<Db, 'executor' | 'family'>} db
 * @returns {Promise<number>} The database time.
 */
export declare function readDbNow({ executor, family }: Pick<Db, 'executor' | 'family'>): Promise<number>;
export type Scope = {
    lane: string | null;
    /**
     * Non-empty, or null.
     */
    labels: Readonly<Record<string, string>> | null;
    definedIn: 'code' | 'database' | null;
};
/**
 * What `matching` selects.
 * @typedef {object} Scope
 * @property {string | null} lane
 * @property {Readonly<Record<string, string>> | null} labels Non-empty, or null.
 * @property {'code' | 'database' | null} definedIn
 */
/**
 * A page of the schedules of a scope, by lane and key: a plain read, no lock. With labels, from the label index
 * `(name, value, lane, key)` (one label's rows; the others by primary key); else the `(lane, key)` index.
 * @param {Db} db
 * @param {Scope} scope
 * @param {{ after: { lane: string, key: string } | null, limit: number }} page
 * @returns {Promise<{ id: string, lane: string, key: string }[]>}
 */
export declare function readScope({ executor, family, p }: Db, scope: Scope, { after, limit }: {
    after: {
        lane: string;
        key: string;
    } | null;
    limit: number;
}): Promise<{
    id: string;
    lane: string;
    key: string;
}[]>;
/**
 * Locks the rows of these ids that exist, by primary key in id order, and reads them as they are.
 * @param {Db} db `executor`: in a transaction.
 * @param {readonly string[]} ids Sorted, each found by a plain read.
 * @returns {Promise<LockedSchedule[]>} In id order.
 */
export declare function lockSchedules({ executor, family, p }: Db, ids: readonly string[]): Promise<LockedSchedule[]>;
export type PauseWrite = {
    id: string;
    /**
     * Empty: not paused.
     */
    pauses: import('./schedule_labels.js').StoredPause[];
    /**
     * Set at the resume of the last reason; null: kept.
     */
    resumedAtMs: number | null;
    nextMs: number | null;
    fireAtMs: number | null;
};
/**
 * The new pause state of a locked row.
 * @typedef {object} PauseWrite
 * @property {string} id
 * @property {import('./schedule_labels.js').StoredPause[]} pauses Empty: not paused.
 * @property {number | null} resumedAtMs Set at the resume of the last reason; null: kept.
 * @property {number | null} nextMs
 * @property {number | null} fireAtMs
 */
/**
 * Writes the pause state of locked rows: the reasons, `paused_at` (the oldest reason's time), the resume time, the
 * next time and the due time.
 * @param {Db} db `executor`: in the transaction of the lock.
 * @param {readonly PauseWrite[]} writes
 * @returns {Promise<void>}
 */
export declare function writePauses({ executor, family, p }: Db, writes: readonly PauseWrite[]): Promise<void>;
/**
 * Deletes locked rows.
 * @param {Db} db
 * @param {readonly string[]} ids Sorted.
 * @returns {Promise<void>}
 */
export declare function deleteSchedules({ executor, family, p }: Db, ids: readonly string[]): Promise<void>;
/**
 * The ids of the unfinished jobs of these schedules, read after their rows are locked: a job that a fire added while
 * the remove waited for its row is among them. PostgreSQL: a plain read (each statement sees the latest commits).
 * MySQL and MariaDB: a locking read in share mode, as a plain read under the caller's REPEATABLE READ sees its
 * snapshot, from before that fire. Its next-key locks cover only these schedules' rows, whose fires wait for the
 * schedule locks anyway. The jobs are locked next, by primary key.
 * @param {Db} db
 * @param {readonly { lane: string, key: string }[]} schedules
 * @returns {Promise<string[]>}
 */
export declare function readUnfinishedJobs({ executor, family, p }: Db, schedules: readonly {
    lane: string;
    key: string;
}[]): Promise<string[]>;
/**
 * The keys among these that a lane has: a plain read of the `(lane, key)` index.
 * @param {Db} db
 * @param {string} lane
 * @param {readonly string[]} keys
 * @returns {Promise<Set<string>>}
 */
export declare function readKeysOfLane({ executor, family, p }: Db, lane: string, keys: readonly string[]): Promise<Set<string>>;
/**
 * Moves locked rows to another lane: their id and lane; every other column stays.
 * @param {Db} db
 * @param {readonly string[]} ids Sorted.
 * @param {string} to
 * @returns {Promise<void>}
 */
export declare function moveSchedules({ executor, family, p }: Db, ids: readonly string[], to: string): Promise<void>;
/**
 * The stored payload of a schedule, its row locked in share mode (a write of the payload waits for the commit), and
 * the database time. MySQL and MariaDB: a plain read first, so that a missing key takes no lock.
 * @param {Db} db `executor`: in a transaction.
 * @param {string} id
 * @returns {Promise<{ dbNowMs: number, found: boolean, payloadJson: string | null }>}
 */
export declare function readForRun({ executor, family, p }: Db, id: string): Promise<{
    dbNowMs: number;
    found: boolean;
    payloadJson: string | null;
}>;
/**
 * PostgreSQL: the runners of these lanes read their schedules again, at the commit.
 * @param {Executor} executor
 * @param {string} channel
 * @param {readonly string[]} lanes
 * @returns {Promise<void>}
 */
export declare function notifyScheduleLanes(executor: Executor, channel: string, lanes: readonly string[]): Promise<void>;
