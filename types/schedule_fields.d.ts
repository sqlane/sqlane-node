import { InvalidScheduleError } from './errors.js';
export type InvalidScheduleField = import('./types.js').InvalidScheduleField;
export type Timing = import('./schedule_timing.js').Timing;
export type CheckedItem = {
    /**
     * In the call.
     */
    index: number;
    lane: string;
    key: string;
    /**
     * `<lane>:<key>`: the primary key of its row.
     */
    id: string;
    /**
     * An interval counts from 0 here: the write sets its start.
     */
    timing: Timing | undefined;
    payloadJson: string | undefined;
    labels: Record<string, string> | undefined;
    catchUp: 'latest' | 'none' | undefined;
    overlap: 'allow' | 'prevent' | undefined;
    /**
     * Null: none.
     */
    jitterMs: number | null | undefined;
};
export type CheckedItems = {
    /**
     * The lane of the call.
     */
    lane: string;
    /**
     * In the order of the call; null: an invalid item.
     */
    items: (CheckedItem | null)[];
    /**
     * The invalid fields of each item, in the order of the call.
     */
    invalid: InvalidScheduleField[][];
};
export type ItemRules = {
    /**
     * The method, for the messages: `schedules.createMany`.
     */
    where: string;
    /**
     * `timing` and `payload` are required (create, upsert); else only `lane` and `key` (update).
     */
    full: boolean;
    /**
     * `lane` may be a lane name (update); else a lane definition.
     */
    laneName: boolean;
    defaults: import('./defaults.js').ResolvedDefaults;
    maxPayloadBytes: number;
};
/**
 * Checks the shape of a call: an array of 1 to 1000 objects without unknown fields, of one lane, each key once.
 * @param {unknown} given
 * @param {string} where
 * @param {string} label The parameter: `schedules`.
 * @returns {Record<string, unknown>[]}
 */
export declare function checkItemsShape(given: unknown, where: string, label: string): Record<string, unknown>[];
/**
 * Checks that an item is an object without unknown fields: an unknown field is rejected even when it is `undefined`
 * too; a known field set to `undefined` counts as absent.
 * @param {unknown} item
 * @param {string} where
 * @returns {Record<string, unknown>}
 */
export declare function checkItemShape(item: unknown, where: string): Record<string, unknown>;
/**
 * Checks the fields of the items of a call. A field problem is an `InvalidScheduleField`; the shape of the call
 * (`checkItemsShape`), two lanes or a repeated key an `InvalidParamsError`.
 * @param {Record<string, unknown>[]} given
 * @param {ItemRules} rules
 * @returns {CheckedItems}
 */
export declare function checkItems(given: Record<string, unknown>[], rules: ItemRules): CheckedItems;
/**
 * @param {string} where
 * @param {readonly InvalidScheduleField[]} fields At least one.
 * @returns {InvalidScheduleError}
 */
export declare function invalidScheduleError(where: string, fields: readonly InvalidScheduleField[]): InvalidScheduleError;
