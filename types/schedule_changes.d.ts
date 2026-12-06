export type CheckedItem = import('./schedule_fields.js').CheckedItem;
export type Timing = import('./schedule_timing.js').Timing;
export type ScheduleField = import('./types.js').ScheduleField;
export type StoredSchedule = {
    id: string;
    lane: string;
    key: string;
    definedIn: 'code' | 'database';
    cron: string | null;
    timeZone: string | null;
    everyMs: number | null;
    everyFromMs: number | null;
    /**
     * As the database gives it back.
     */
    payloadJson: string | null;
    labels: Record<string, string>;
    catchUp: 'latest' | 'none';
    overlap: 'allow' | 'prevent';
    jitterMs: number | null;
    offsetMs: number;
    nextMs: number | null;
    fireAtMs: number | null;
    paused: boolean;
    /**
     * Oldest first.
     */
    pauses: import('./store/schedule_labels.js').StoredPause[];
};
export type RowValues = {
    cron: string | null;
    timeZone: string | null;
    everyMs: number | null;
    everyFromMs: number | null;
    payloadJson: string;
    labels: Record<string, string>;
    /**
     * Canonical: `labelsJsonOf()`.
     */
    labelsJson: string;
    catchUp: 'latest' | 'none';
    overlap: 'allow' | 'prevent';
    jitterMs: number | null;
    offsetMs: number;
    /**
     * The next scheduled time; null while paused.
     */
    nextMs: number | null;
    /**
     * Its due time: plus the jitter offset.
     */
    fireAtMs: number | null;
};
export type RowChange = {
    changedFields: ScheduleField[];
    values: RowValues;
    problem?: undefined;
} | {
    problem: {
        field: string;
        message: string;
    };
    changedFields?: undefined;
    values?: undefined;
};
/**
 * The values of a new row, created at the database time of the write: its first scheduled time is the first after it.
 * @param {CheckedItem} item With `timing` and `payloadJson`.
 * @param {number} dbNowMs
 * @returns {RowValues}
 */
export declare function newRowValues(item: CheckedItem, dbNowMs: number): RowValues;
/**
 * The change of a stored database-defined row by the given fields of an item. An omitted field keeps its value and is
 * not compared. A changed timing starts from the write (an `every` counts again from it; restated, it keeps its
 * count); a changed jitter moves the due time, not the scheduled time. A paused row keeps no next time.
 * @param {CheckedItem} item
 * @param {StoredSchedule} stored
 * @param {number} dbNowMs
 * @returns {RowChange}
 */
export declare function rowChange(item: CheckedItem, stored: StoredSchedule, dbNowMs: number): RowChange;
