// The schedules on MariaDB: the SQL of MySQL (mysql_schedules.js), with the insert of the jobs of MariaDB.
import { insertJobsMariadb } from './mariadb_enqueue.js';
import { fireDatabaseSlotsWith, fireSlotsWith, readDatabaseLanesBy } from './mysql_schedules.js';

export {
    insertCoverage,
    readAllDatabaseLanes,
    readSchedules,
    registerSchedules,
    stampCoverage,
} from './mysql_schedules.js';

/** @type {import('./mysql_schedules.js').FireSlots} */
export const fireSlots = fireSlotsWith(insertJobsMariadb);

/** @type {import('./mysql_schedules.js').FireDatabaseSlots} */
export const fireDatabaseSlots = fireDatabaseSlotsWith(insertJobsMariadb);

/** Below `in_predicate_conversion_threshold` (1000): 500 lanes per statement */
export const readDatabaseLanes = readDatabaseLanesBy(500);
