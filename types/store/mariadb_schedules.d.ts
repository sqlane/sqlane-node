export { insertCoverage, readAllDatabaseLanes, readSchedules, registerSchedules, stampCoverage, } from './mysql_schedules.js';
/** @type {import('./mysql_schedules.js').FireSlots} */
export declare const fireSlots: import('./mysql_schedules.js').FireSlots;
/** @type {import('./mysql_schedules.js').FireDatabaseSlots} */
export declare const fireDatabaseSlots: import('./mysql_schedules.js').FireDatabaseSlots;
/** Below `in_predicate_conversion_threshold` (1000): 500 lanes per statement */
export declare const readDatabaseLanes: import("./mysql_schedules.js").ReadDatabaseLanes;
