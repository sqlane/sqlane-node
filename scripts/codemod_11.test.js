import { applyTransform } from 'jscodeshift/src/testUtils.js';
import { describe, expect, test } from 'vitest';
import transform, { parser } from './codemod_11.js';

/**
 * @param {string} source
 * @returns {string} The source after the codemod.
 */
function codemod(source) {
    // Empty: unchanged
    return applyTransform({ default: transform, parser }, {}, { source, path: 'app.ts' }) || source;
}

/**
 * The fixtures: 10.x source, and the source after the codemod. One per row of the upgrade table of
 * docs/migrations/11.md.
 * @type {[string, string, string][]}
 */
const FIXTURES = [
    [
        'defineSchedule: cron and timezone into timing',
        `export const nightly = defineSchedule(buildReport, { key: 'nightly', cron: '0 3 * * *', timezone: 'Europe/Berlin', payload: { id: 1 } });`,
        `export const nightly = defineSchedule(buildReport, {
  key: 'nightly',

  timing: {
    cron: '0 3 * * *',
    timeZone: 'Europe/Berlin'
  },

  payload: { id: 1 }
});`,
    ],
    [
        'defineSchedule: every, missed and overlap',
        `const sync = defineSchedule(syncTenant, { key: 'acme', every: '15m', missed: 'skip', overlap: 'skip', jitter: '1m' });`,
        `const sync = defineSchedule(syncTenant, { key: 'acme', timing: {
  every: '15m'
}, catchUp: 'none', overlap: 'prevent', jitter: '1m' });`,
    ],
    [
        'defineSchedule: missed once, a shorthand timezone',
        `const daily = defineSchedule(lane, { key, cron, timezone, missed: 'once' });`,
        `const daily = defineSchedule(lane, {
  key,

  timing: {
    cron,
    timeZone: timezone
  },

  catchUp: 'latest'
});`,
    ],
    [
        'defineSchedule: options that are not a literal get a TODO',
        `const daily = defineSchedule(lane, options);`,
        `// TODO(sqlane 11): check the options of defineSchedule (not rewritten): 10.x \`cron\`, \`timezone\`, \`every\` go in \`timing: { cron, timeZone } | { every }\`, \`missed\` is \`catchUp\`, \`overlap: 'skip'\` is \`'prevent'\`.
const daily = defineSchedule(lane, options);`,
    ],
    [
        'schedules.pauseGlobally and resumeGlobally: pause and resume with a reason',
        `await sqlane.schedules.pauseGlobally(nightly, { connection: tx });
await sqlane.schedules.resumeGlobally('build_report:nightly', { connection: tx });`,
        `await sqlane.schedules.pause({
  connection: tx,
  schedule: nightly,
  reason: 'paused_globally',
  ifNotFound: 'report'
});
await sqlane.schedules.resume({
  connection: tx,

  schedule: {
    lane: 'build_report',
    key: 'nightly'
  },

  reason: 'paused_globally',
  ifNotFound: 'report'
});`,
    ],
    [
        'schedules.pauseGlobally without a connection: a TODO; options not a literal: spread',
        `await sqlane.schedules.pauseGlobally(nightly);
await sqlane.schedules.resumeGlobally(nightly, options);`,
        `// TODO(sqlane 11): pass \`connection\`: your pool or your transaction (10.x defaulted to sqlane's own pool).
await sqlane.schedules.pause({
  schedule: nightly,
  reason: 'paused_globally',
  ifNotFound: 'report'
});
await sqlane.schedules.resume({
  ...options,
  schedule: nightly,
  reason: 'paused_globally',
  ifNotFound: 'report'
});`,
    ],
    [
        'schedules.remove: allowCodeDefined, ifNotFound report; a used result gets a TODO',
        `await sqlane.schedules.remove(nightly, { connection: pool });
const { removed } = await sqlane.schedules.remove('build_report:old');`,
        `await sqlane.schedules.remove({
  connection: pool,
  schedule: nightly,
  allowCodeDefined: true,
  ifNotFound: 'report'
});
// TODO(sqlane 11): pass \`connection\`: your pool or your transaction (10.x defaulted to sqlane's own pool).
// TODO(sqlane 11): \`schedules.remove\` returns \`{ matchedCount, affectedCount, notFound, cancelledJobCount }\`: \`removed\` is \`affectedCount > 0\`.
const { removed } = await sqlane.schedules.remove({
  schedule: {
    lane: 'build_report',
    key: 'old'
  },

  allowCodeDefined: true,
  ifNotFound: 'report'
});`,
    ],
    [
        'schedules.runSlot and schedules.list(): TODOs',
        `await sqlane.schedules.runSlot(nightly, { at });
const all = await sqlane.schedules.list();`,
        `// TODO(sqlane 11): \`schedules.runSlot\` is removed: \`schedules.runNow({ connection, schedule })\` adds an extra job now; to test a handler, enqueue a job of its lane.
await sqlane.schedules.runSlot(nightly, { at });
// TODO(sqlane 11): \`schedules.list()\` returns a page \`{ schedules, nextCursor }\` of \`ScheduleRecord\` (\`timing\`, \`nextScheduledAt\`, \`lastScheduledAt\`, \`lastJob\`, \`pauses\`): page with \`cursor\`.
const all = await sqlane.schedules.list();`,
    ],
    [
        'jobs.retry with jobIds and options',
        `await sqlane.jobs.retry({ jobIds: [id] }, { connection: pool, budget: 'one_more' });`,
        `await sqlane.jobs.retry({
  connection: pool,
  jobIds: [id],
  budget: 'one_more'
});`,
    ],
    [
        'jobs.cancel and remove with a filter: matching; batches without a connection',
        `await sqlane.jobs.cancel({ lane: sendEmail, status: 'blocked' }, { connection: tx });
await sqlane.jobs.remove({ replyLane: invoiceRendered }, { mode: 'batches' });`,
        `await sqlane.jobs.cancel({
  connection: tx,

  matching: {
    lane: sendEmail,
    status: 'blocked'
  }
});
await sqlane.jobs.remove({
  matching: {
    replyLane: invoiceRendered
  },

  mode: 'batches'
});`,
    ],
    [
        'jobs.rerun without options: a TODO for the connection',
        `await sqlane.jobs.rerun({ jobIds });`,
        `// TODO(sqlane 11): pass \`connection\`: your pool or your transaction (10.x defaulted to sqlane's own pool).
await sqlane.jobs.rerun({
  jobIds
});`,
    ],
    [
        'jobs.retry with a selector that is not a literal: a TODO',
        `await sqlane.jobs.retry(selector, options);`,
        `// TODO(sqlane 11): \`jobs.retry\` takes one object: \`jobIds\` at the top, a filter in \`matching\`, the options beside them, and \`connection\`.
await sqlane.jobs.retry(selector, options);`,
    ],
    [
        'lanes.pauseGlobally and resumeGlobally',
        `const sendEmail = defineLane({ name: 'send_email' });
await sqlane.lanes.pauseGlobally(sendEmail);
await sqlane.lanes.resumeGlobally('send_email', { connection: tx });`,
        `const sendEmail = defineLane({ name: 'send_email' });
// TODO(sqlane 11): pass \`connection\`: your pool or your transaction (10.x defaulted to sqlane's own pool).
await sqlane.lanes.pauseGlobally({
  lane: sendEmail
});
await sqlane.lanes.resumeGlobally({
  connection: tx,
  lane: 'send_email'
});`,
    ],
    [
        'job.scheduledAt',
        `defineHandler(lane, async ({ job }) => report(job.scheduledAt, ctx.job.scheduledAt));`,
        `defineHandler(lane, async ({ job }) => report(job.schedule?.scheduledAt, ctx.job.schedule?.scheduledAt));`,
    ],
    [
        'event.scheduleId and getStatus of a string id: TODOs',
        `log(event.scheduleId);
runner.getStatus('build_report:nightly');`,
        `// TODO(sqlane 11): \`schedule_fired\` has \`lane\` and \`scheduleKey\` instead of \`scheduleId\`.
log(event.scheduleId);
// TODO(sqlane 11): \`getStatus\` takes the schedule definition: a string is a lane.
runner.getStatus('build_report:nightly');`,
    ],
    [
        'types imported from @sqlane/core',
        `import type { BulkOptions, ScheduleInfo } from '@sqlane/core';
const options: BulkOptions = {};
let rows: ScheduleInfo[] = [];`,
        `// TODO(sqlane 11): renamed types: \`ScheduleInfo\` → \`ScheduleRecord\`, \`JobSelector\` → \`JobTargets\`, \`BulkOptions\` → \`BulkParams\`, \`RetryOptions\` → \`RetryParams\`; their fields changed.
import type { BulkParams, ScheduleRecord } from '@sqlane/core';
const options: BulkParams = {};
let rows: ScheduleRecord[] = [];`,
    ],
    [
        'one argument that is a variable, not a definition of the file: a TODO, not rewritten (10.x or 11.0 params)',
        `await sqlane.schedules.remove(params);
await sqlane.lanes.pauseGlobally(lanePause);
await sqlane.jobs.cancel(targets);`,
        `// TODO(sqlane 11): check \`schedules.remove\` (not rewritten): 10.x \`remove(schedule, options)\` is \`remove({ connection, schedule, allowCodeDefined: true, ifNotFound: 'report' })\`.
await sqlane.schedules.remove(params);
// TODO(sqlane 11): check \`lanes.pauseGlobally\` (not rewritten): 10.x \`pauseGlobally(lane, options)\` is \`pauseGlobally({ connection, lane })\`.
await sqlane.lanes.pauseGlobally(lanePause);
// TODO(sqlane 11): check \`jobs.cancel\` (not rewritten): 10.x \`cancel(selector, options)\` takes one object in 11.0: \`jobIds\` at the top, a filter in \`matching\`, the options beside them, and \`connection\`.
await sqlane.jobs.cancel(targets);`,
    ],
    [
        'export const with a TODO: above the export',
        `export const viaVar = defineSchedule(ping, opts);
export const dyn = defineSchedule(ping, { key: 'd', ...base, missed: mode });`,
        `// TODO(sqlane 11): check the options of defineSchedule (not rewritten): 10.x \`cron\`, \`timezone\`, \`every\` go in \`timing: { cron, timeZone } | { every }\`, \`missed\` is \`catchUp\`, \`overlap: 'skip'\` is \`'prevent'\`.
export const viaVar = defineSchedule(ping, opts);
// TODO(sqlane 11): \`missed\` is \`catchUp\`: 'once' → 'latest', 'skip' → 'none'.
// TODO(sqlane 11): defineSchedule takes \`timing: { cron, timeZone } | { every }\`, \`catchUp\` for \`missed\`.
export const dyn = defineSchedule(ping, { key: 'd', ...base, catchUp: mode });`,
    ],
    [
        'jobs.retry with options that are not a literal: spread; a second run keeps it',
        `await sqlane.jobs.retry({ jobIds: ids }, opts);`,
        `await sqlane.jobs.retry({
  ...opts,
  jobIds: ids
});`,
    ],
    [
        'scheduledAt of a JobRecord from jobs.get',
        `const rec = await sqlane.jobs.get(id);
console.log(rec.scheduledAt, event.scheduledAt);`,
        `const rec = await sqlane.jobs.get(id);
console.log(rec.schedule?.scheduledAt, event.scheduledAt);`,
    ],
    [
        'removed types: each its TODO',
        `import type { PauseGloballyOptions, RunSlotOptions } from '@sqlane/core';`,
        `// TODO(sqlane 11): \`PauseGloballyOptions\` is removed: see \`LanePauseParams\` and \`SchedulePauseParams\`.
// TODO(sqlane 11): \`RunSlotOptions\` is removed: with \`schedules.runSlot\`; \`schedules.runNow\` takes \`{ connection, schedule }\`.
import type { PauseGloballyOptions, RunSlotOptions } from '@sqlane/core';`,
    ],
];

describe('codemod_11', () => {
    test.each(FIXTURES)('%s', (_name, input, output) => {
        expect(codemod(input)).toBe(output);
    });

    test.each(FIXTURES)('%s: a second run changes nothing but the TODOs it left', (_name, input) => {
        const once = codemod(input);

        expect(codemod(once)).toBe(once);
        expect(codemod(codemod(once))).toBe(once);
    });

    test('11.0 calls stay as they are', () => {
        const source = `const daily = defineSchedule(lane, { key: 'daily', timing: { cron: '0 8 * * *' } });
await sqlane.schedules.pause({ connection: tx, schedule: daily, reason: 'holiday' });
await sqlane.schedules.remove({ connection: tx, matching: { labels: { tenant: '812' } } });
await sqlane.jobs.retry({ connection: pool, jobIds: [id] });
await sqlane.jobs.cancel({ mode: 'batches', matching: { lane: sendEmail } });
await sqlane.lanes.pauseGlobally({ connection: pool, lane: sendEmail });
const page = await sqlane.schedules.list({ filter: { lane: sendEmail } });
log(job.schedule?.scheduledAt, event.scheduledAt, record.lastJob.scheduledAt);`;

        expect(codemod(source)).toBe(source);
    });
});
