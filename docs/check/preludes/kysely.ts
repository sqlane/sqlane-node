// The names of an example on Kysely: your app's instance and the queue's own.
import type { Kysely } from 'kysely';
import type { Database } from './database.js';

declare const db: Kysely<Database>;
declare const queueDb: Kysely<Database>;
