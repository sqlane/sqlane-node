// The codemod from @sqlane/core 10.x to 11.0: a jscodeshift transform. Not published in the package; run it from the
// tag of the release (docs/migrations/11.md › Codemod):
//
//   npx jscodeshift --parser=tsx --extensions=ts,tsx,js,mjs \
//       -t https://raw.githubusercontent.com/sqlane/sqlane-node/v11.0.0/scripts/codemod_11.js src
//
// It rewrites:
// - `defineSchedule(lane, { key, cron, timezone | every, missed, overlap, … })` to `{ key, timing: { cron, timeZone }
//   | { every }, catchUp, overlap: 'prevent', … }`;
// - `sqlane.schedules.pauseGlobally`, `resumeGlobally` and `remove` to `pause`, `resume` (reason `'paused_globally'`,
//   the reason of a 10.x pause; `ifNotFound: 'report'`, as 10.x threw no error for a schedule without a row) and
//   `remove({ …, allowCodeDefined: true, ifNotFound: 'report' })`; a string id `'<lane>:<key>'` to `{ lane, key }`;
// - `sqlane.jobs.retry`, `rerun`, `cancel`, `remove` and `sqlane.lanes.pauseGlobally`, `resumeGlobally` to one object
//   of named parameters: `jobIds` at the top, a filter in `matching`, the options beside them;
// - `job.scheduledAt`, and `x.scheduledAt` of an `x` from `jobs.get`, to `….schedule?.scheduledAt`;
// - the type names `BulkOptions`, `RetryOptions`, `JobSelector`, `ScheduleInfo` imported from '@sqlane/core'.
//
// What it cannot rewrite safely it marks with a `// TODO(sqlane 11): …` comment above the statement: a missing
// `connection` (10.x defaulted to sqlane's pool: pass your pool or your transaction), `schedules.runSlot`,
// `schedules.list()`, a selector or options that are not object literals, the one argument of `schedules.remove`,
// `jobs.*` and `lanes.*` when it is a variable that is not a definition of the file (10.x or 11.0: not rewritten),
// `event.scheduleId`, a string schedule id in `runner.getStatus`. TypeScript then reports what is left. A second run
// changes nothing.

/** @typedef {import('jscodeshift').API} API */
/** @typedef {import('jscodeshift').FileInfo} FileInfo */
/** @typedef {import('jscodeshift').JSCodeshift} JSCodeshift */
/** @typedef {import('jscodeshift').ASTPath<any>} AnyPath */

const TODO = 'TODO(sqlane 11):';
const NO_CONNECTION = 'pass `connection`: your pool or your transaction (10.x defaulted to sqlane\'s own pool).';
const JOB_METHODS = new Set(['retry', 'rerun', 'cancel', 'remove']);
const JOB_FILTERS = new Set(['lane', 'replyLane', 'status']);
const TYPE_RENAMES = new Map([
    ['BulkOptions', 'BulkParams'],
    ['RetryOptions', 'RetryParams'],
    ['JobSelector', 'JobTargets'],
    ['ScheduleInfo', 'ScheduleRecord'],
]);

const REMOVED_TYPES = new Map([
    ['PauseGloballyOptions', 'see `LanePauseParams` and `SchedulePauseParams`.'],
    ['RunSlotOptions', 'with `schedules.runSlot`; `schedules.runNow` takes `{ connection, schedule }`.'],
]);

/** The names that the file binds to `defineSchedule(…)` or `defineLane(…)`: a 10.x argument for sure */
/** @type {Set<string>} */
let definitions = new Set();
/** The names that the file binds to `[await] ….jobs.get(…)`: a `JobRecord` */
/** @type {Set<string>} */
let jobRecords = new Set();

/** The parser of the transform: TypeScript with JSX also reads plain JavaScript. */
export const parser = 'tsx';

/**
 * @param {FileInfo} file
 * @param {API} api
 * @returns {string | undefined} The new source; undefined: unchanged.
 */
export default function transform(file, api) {
    const j = api.jscodeshift;
    const root = j(file.source);
    let changed = false;

    definitions = definitionsOf(j, root);
    jobRecords = jobRecordsOf(j, root);

    /** @type {Array<(j: JSCodeshift, path: AnyPath) => boolean>} */
    const callRewrites = [rewriteDefineSchedule, rewriteSchedulesCall, rewriteJobsCall, rewriteLanesCall,
        markGetStatus];

    for (const path of root.find(j.CallExpression).paths()) {
        changed = callRewrites.some(rewrite => rewrite(j, path)) || changed;
    }

    for (const path of root.find(j.MemberExpression).paths()) {
        changed = rewriteMember(j, path) || changed;
    }
    changed = renameTypes(j, root) || changed;

    return changed ? root.toSource({ quote: 'single' }) : undefined;
}

/**
 * @param {any} node
 * @returns {any} The node under an `await`.
 */
function awaited(node) {
    return node?.type === 'AwaitExpression' ? node.argument : node;
}

/**
 * @param {JSCodeshift} j
 * @param {import('jscodeshift').Collection<any>} root
 * @returns {Set<string>}
 */
function definitionsOf(j, root) {
    return new Set(root.find(j.VariableDeclarator).paths()
        .filter(({ node }) => node.id.type === 'Identifier' && node.init?.type === 'CallExpression'
            && node.init.callee.type === 'Identifier' && ['defineSchedule', 'defineLane'].includes(node.init.callee.name))
        .map(({ node }) => String(/** @type {any} */ (node.id).name)));
}

/**
 * @param {JSCodeshift} j
 * @param {import('jscodeshift').Collection<any>} root
 * @returns {Set<string>}
 */
function jobRecordsOf(j, root) {
    return new Set(root.find(j.VariableDeclarator).paths()
        .filter(({ node }) => node.id.type === 'Identifier' && awaited(node.init)?.type === 'CallExpression'
            && methodOf(awaited(node.init).callee, 'jobs') === 'get')
        .map(({ node }) => String(/** @type {any} */ (node.id).name)));
}

/**
 * @param {any} node The one argument of a method that 10.x and 11.0 both have.
 * @returns {boolean} It may be the params object of 11.0: a name, a member or a call that is not a definition of the
 *     file.
 */
function mayBeParams(node) {
    return ['Identifier', 'MemberExpression', 'CallExpression', 'AwaitExpression'].includes(node.type)
        && !(node.type === 'Identifier' && definitions.has(node.name));
}

/**
 * @param {any} node
 * @returns {string | null} The name of an identifier or string key.
 */
function keyName(node) {
    if (node?.type === 'Identifier') {
        return node.name;
    }

    return node?.type === 'StringLiteral' || node?.type === 'Literal' ? String(node.value) : null;
}

/**
 * @param {any} node An object expression.
 * @returns {{ props: Map<string, any>, plain: boolean }} Its properties by name; `plain`: no spread, method or
 *     computed key.
 */
function propertiesOf(node) {
    /** @type {Map<string, any>} */
    const props = new Map();
    let plain = true;

    for (const entry of node.properties) {
        const name = (entry.type === 'ObjectProperty' || entry.type === 'Property') && !entry.computed
            ? keyName(entry.key)
            : null;

        if (name === null) {
            plain = false;
        } else {
            props.set(name, entry);
        }
    }

    return { props, plain };
}

/**
 * @param {any} node
 * @returns {string | null} The value of a string literal.
 */
function stringOf(node) {
    return node?.type === 'StringLiteral' || (node?.type === 'Literal' && typeof node.value === 'string')
        ? node.value
        : null;
}

/**
 * Adds a TODO comment above the statement of the path, once.
 * @param {JSCodeshift} j
 * @param {AnyPath} path
 * @param {string} text
 */
function addTodo(j, path, text) {
    let statement = path;

    while (statement.parent && !/Statement|Declaration$/.test(statement.node.type)) {
        statement = statement.parent;
    }

    // `export const x = …`: above the export, where a second parse finds it
    if (/^Export(Named|Default)Declaration$/.test(statement.parent?.node.type ?? '')) {
        statement = statement.parent;
    }

    const { node } = statement;
    const comment = ` ${TODO} ${text}`;
    const comments = node.comments ?? (node.comments = []);

    if (!comments.some((/** @type {any} */ existing) => existing.value === comment)) {
        comments.push(j.commentLine(comment, true, false));
    }
}

/**
 * @param {JSCodeshift} j
 * @param {string} name
 * @param {any} value
 * @returns {any} A property `name: value`.
 */
function property(j, name, value) {
    return j.objectProperty(j.identifier(name), value);
}

/**
 * @param {any} callee
 * @param {string} namespace `jobs`, `lanes` or `schedules`.
 * @returns {string | null} The method of `<anything>.<namespace>.<method>`.
 */
function methodOf(callee, namespace) {
    if (callee?.type !== 'MemberExpression' || callee.computed || callee.property.type !== 'Identifier') {
        return null;
    }

    const { object } = callee;

    return object?.type === 'MemberExpression' && !object.computed && keyName(object.property) === namespace
        ? callee.property.name
        : null;
}

/**
 * @param {any} node
 * @param {string[]} keys
 * @returns {boolean} An object literal with one of the keys: a call of the 11.0 form.
 */
function hasAnyKey(node, keys) {
    return node?.type === 'ObjectExpression' && keys.some(key => propertiesOf(node).props.has(key));
}

/**
 * The `connection` of 10.x options, as properties of the new object: the property itself, the options spread when
 * they are not a literal (their only field was `connection`), none with a TODO.
 * @param {JSCodeshift} j
 * @param {AnyPath} path
 * @param {any} options
 * @param {{ batches?: boolean }} [allowed] `batches`: the options may name `mode: 'batches'` (no connection).
 * @returns {any[]}
 */
function connectionOf(j, path, options, { batches = false } = {}) {
    if (options && options.type !== 'ObjectExpression') {
        return [j.spreadElement(options)];
    }

    const connection = options ? propertiesOf(options).props.get('connection') : undefined;
    const mode = options ? stringOf(propertiesOf(options).props.get('mode')?.value) : null;

    if (connection) {
        return [connection];
    }

    if (!(batches && mode === 'batches')) {
        addTodo(j, path, NO_CONNECTION);
    }

    return [];
}

/**
 * `defineSchedule(lane, { key, cron, timezone, every, missed, overlap, … })`.
 * @param {JSCodeshift} j
 * @param {AnyPath} path
 * @returns {boolean}
 */
function rewriteDefineSchedule(j, path) {
    const { node } = path;

    if (node.callee.type !== 'Identifier' || node.callee.name !== 'defineSchedule' || node.arguments.length < 2) {
        return false;
    }

    const options = node.arguments[1];

    if (options.type !== 'ObjectExpression') {
        addTodo(j, path, 'check the options of defineSchedule (not rewritten): 10.x `cron`, `timezone`, `every` go in '
        + '`timing: { cron, timeZone } | { every }`, `missed` is `catchUp`, `overlap: \'skip\'` is `\'prevent\'`.');

        return true;
    }

    const { props, plain } = propertiesOf(options);

    if (props.has('timing')) {
        return false;
    }

    /** @type {any[]} */
    const timing = [];
    /** @type {any[]} */
    const rest = [];
    let timingAt = -1;

    for (const prop of options.properties) {
        const name = prop.type === 'ObjectProperty' || prop.type === 'Property' ? keyName(prop.key) : null;

        if (name === 'cron' || name === 'every' || name === 'timezone') {
            timingAt = timingAt === -1 ? rest.length : timingAt;
            timing.push(name === 'timezone' ? property(j, 'timeZone', prop.value) : prop);
        } else if (name === 'missed') {
            const missed = stringOf(prop.value);

            if (missed === null) {
                addTodo(j, path, '`missed` is `catchUp`: \'once\' → \'latest\', \'skip\' → \'none\'.');
                rest.push(property(j, 'catchUp', prop.value));
            } else {
                rest.push(property(j, 'catchUp', j.stringLiteral(missed === 'skip' ? 'none' : 'latest')));
            }
        } else if (name === 'overlap' && stringOf(prop.value) === 'skip') {
            rest.push(property(j, 'overlap', j.stringLiteral('prevent')));
        } else {
            if (name === 'overlap' && stringOf(prop.value) === null) {
                addTodo(j, path, '`overlap: \'skip\'` is `\'prevent\'`.');
            }

            rest.push(prop);
        }
    }

    if (!plain) {
        addTodo(j, path, 'defineSchedule takes `timing: { cron, timeZone } | { every }`, `catchUp` for `missed`.');
    }

    if (timing.length) {
        rest.splice(timingAt, 0, property(j, 'timing', j.objectExpression(timing)));
    }

    options.properties = rest;

    return true;
}

/**
 * A schedule of 10.x: a definition, or a string id `'<lane>:<key>'`.
 * @param {JSCodeshift} j
 * @param {AnyPath} path
 * @param {any} schedule
 * @returns {any}
 */
function scheduleRefOf(j, path, schedule) {
    const id = stringOf(schedule);

    if (id === null) {
        if (schedule.type === 'TemplateLiteral') {
            addTodo(j, path, 'a schedule is a definition or `{ lane, key }`, not a `\'<lane>:<key>\'` string.');
        }

        return schedule;
    }

    const colon = id.indexOf(':');

    if (colon === -1) {
        addTodo(j, path, 'keyless 9.x schedules are deleted by the 11.0 migration: remove this call.');

        return schedule;
    }

    return j.objectExpression([property(j, 'lane', j.stringLiteral(id.slice(0, colon))),
        property(j, 'key', j.stringLiteral(id.slice(colon + 1)))]);
}

/**
 * @param {AnyPath} path A call.
 * @returns {boolean} Its value is used: not a statement of its own (awaited or not).
 */
function resultUsed(path) {
    const parent = path.parent?.node;
    const holder = parent?.type === 'AwaitExpression' ? path.parent.parent?.node : parent;

    return holder?.type !== 'ExpressionStatement';
}

/**
 * `sqlane.schedules.pauseGlobally`, `resumeGlobally`, `remove`, `runSlot`, `list`.
 * @param {JSCodeshift} j
 * @param {AnyPath} path
 * @returns {boolean}
 */
function rewriteSchedulesCall(j, path) {
    const { node } = path;
    const method = methodOf(node.callee, 'schedules');
    const [schedule, options] = node.arguments;

    if (method === 'runSlot') {
        addTodo(j, path, '`schedules.runSlot` is removed: `schedules.runNow({ connection, schedule })` adds an extra '
        + 'job now; to test a handler, enqueue a job of its lane.');

        return true;
    }

    if (method === 'list' && node.arguments.length === 0 && resultUsed(path)) {
        addTodo(j, path, '`schedules.list()` returns a page `{ schedules, nextCursor }` of `ScheduleRecord` '
        + '(`timing`, `nextScheduledAt`, `lastScheduledAt`, `lastJob`, `pauses`): page with `cursor`.');

        return true;
    }

    if ((method !== 'pauseGlobally' && method !== 'resumeGlobally' && method !== 'remove') || !schedule
        || hasAnyKey(schedule, ['schedule', 'schedules', 'matching', 'reason', 'connection', 'mode'])) {
        return false;
    }

    // `remove(x)`: the 11.0 params, or a 10.x schedule without options
    if (method === 'remove' && node.arguments.length === 1 && mayBeParams(schedule)) {
        addTodo(j, path, 'check `schedules.remove` (not rewritten): 10.x `remove(schedule, options)` is '
        + '`remove({ connection, schedule, allowCodeDefined: true, ifNotFound: \'report\' })`.');

        return true;
    }

    const connection = connectionOf(j, path, options);
    const ref = property(j, 'schedule', scheduleRefOf(j, path, schedule));

    if (method === 'remove') {
        node.arguments = [j.objectExpression([...connection, ref, property(j, 'allowCodeDefined', j.booleanLiteral(true)),
            property(j, 'ifNotFound', j.stringLiteral('report'))])];

        if (resultUsed(path)) {
            addTodo(j, path, '`schedules.remove` returns `{ matchedCount, affectedCount, notFound, cancelledJobCount }`:'
            + ' `removed` is `affectedCount > 0`.');
        }

        return true;
    }

    // ifNotFound 'report': as 10.x, no error for a schedule without a row (a code-defined one before its first mount)
    node.callee.property = j.identifier(method === 'pauseGlobally' ? 'pause' : 'resume');
    node.arguments = [j.objectExpression([...connection, ref,
        property(j, 'reason', j.stringLiteral('paused_globally')),
        property(j, 'ifNotFound', j.stringLiteral('report'))])];

    return true;
}

/**
 * `sqlane.jobs.retry`, `rerun`, `cancel`, `remove` `(selector, options?)`.
 * @param {JSCodeshift} j
 * @param {AnyPath} path
 * @returns {boolean}
 */
function rewriteJobsCall(j, path) {
    const { node } = path;
    const method = methodOf(node.callee, 'jobs');
    const [selector, options] = node.arguments;

    if (!method || !JOB_METHODS.has(method) || !selector
        || (node.arguments.length === 1 && hasAnyKey(selector, ['connection', 'matching', 'mode']))
        // `{ ...options, jobIds }`: the 11.0 form, as a first run writes it
        || (node.arguments.length === 1 && selector.type === 'ObjectExpression' && !propertiesOf(selector).plain
            && hasAnyKey(selector, ['jobIds']))) {
        return false;
    }

    if (node.arguments.length === 1 && mayBeParams(selector)) {
        addTodo(j, path, `check \`jobs.${method}\` (not rewritten): 10.x \`${method}(selector, options)\` takes one `
        + 'object in 11.0: `jobIds` at the top, a filter in `matching`, the options beside them, and `connection`.');

        return true;
    }

    if (selector.type !== 'ObjectExpression' || !propertiesOf(selector).plain) {
        addTodo(j, path, `\`jobs.${method}\` takes one object: \`jobIds\` at the top, a filter in \`matching\`, `
        + 'the options beside them, and `connection`.');

        return true;
    }

    /** @type {any[]} */
    const targets = [];
    /** @type {any[]} */
    const filter = [];

    for (const prop of selector.properties) {
        (JOB_FILTERS.has(String(keyName(prop.key))) ? filter : targets).push(prop);
    }

    if (filter.length) {
        targets.push(property(j, 'matching', j.objectExpression(filter)));
    }

    const connection = connectionOf(j, path, options, { batches: true });
    const rest = options?.type === 'ObjectExpression'
        ? options.properties.filter((/** @type {any} */ prop) => keyName(prop.key) !== 'connection')
        : [];

    node.arguments = [j.objectExpression([...connection, ...targets, ...rest])];

    return true;
}

/**
 * `sqlane.lanes.pauseGlobally`, `resumeGlobally` `(lane, options?)`.
 * @param {JSCodeshift} j
 * @param {AnyPath} path
 * @returns {boolean}
 */
function rewriteLanesCall(j, path) {
    const { node } = path;
    const method = methodOf(node.callee, 'lanes');
    const [lane, options] = node.arguments;

    if ((method !== 'pauseGlobally' && method !== 'resumeGlobally') || !lane || lane.type === 'ObjectExpression') {
        return false;
    }

    if (node.arguments.length === 1 && mayBeParams(lane)) {
        addTodo(j, path, `check \`lanes.${method}\` (not rewritten): 10.x \`${method}(lane, options)\` is `
        + `\`${method}({ connection, lane })\`.`);

        return true;
    }

    node.arguments = [j.objectExpression([...connectionOf(j, path, options), property(j, 'lane', lane)])];

    return true;
}

/**
 * `runner.getStatus('<lane>:<key>')`: a string is a lane in 11.0.
 * @param {JSCodeshift} j
 * @param {AnyPath} path
 * @returns {boolean}
 */
function markGetStatus(j, path) {
    const { node } = path;
    const id = stringOf(node.arguments[0]);

    if (node.callee.type !== 'MemberExpression' || keyName(node.callee.property) !== 'getStatus' || !id?.includes(':')) {
        return false;
    }

    addTodo(j, path, '`getStatus` takes the schedule definition: a string is a lane.');

    return true;
}

/**
 * `job.scheduledAt` → `job.schedule?.scheduledAt`; `event.scheduleId` marked.
 * @param {JSCodeshift} j
 * @param {AnyPath} path
 * @returns {boolean}
 */
function rewriteMember(j, path) {
    const { node } = path;

    if (node.computed) {
        return false;
    }

    const name = keyName(node.property);

    if (name === 'scheduleId') {
        addTodo(j, path, '`schedule_fired` has `lane` and `scheduleKey` instead of `scheduleId`.');

        return true;
    }

    const { object } = node;
    const isJob = (object.type === 'Identifier' && (object.name === 'job' || jobRecords.has(object.name)))
        || (object.type === 'MemberExpression' && !object.computed && keyName(object.property) === 'job');

    if (name !== 'scheduledAt' || !isJob) {
        return false;
    }

    path.replace(j.optionalMemberExpression(j.memberExpression(object, j.identifier('schedule')),
        j.identifier('scheduledAt'), false, true));

    return true;
}

/**
 * Renames the types of 10.x imported from '@sqlane/core', and their uses.
 * @param {JSCodeshift} j
 * @param {import('jscodeshift').Collection<any>} root
 * @returns {boolean}
 */
function renameTypes(j, root) {
    /** @type {Map<string, string>} */
    const renamed = new Map();
    let marked = false;
    const imports = root.find(j.ImportDeclaration).filter(path => path.node.source.value === '@sqlane/core').paths();

    for (const path of imports) {
        for (const specifier of /** @type {any[]} */ (path.node.specifiers ?? [])) {
            const imported = specifier.type === 'ImportSpecifier' ? String(specifier.imported.name) : '';
            const to = TYPE_RENAMES.get(imported);

            if (to && (specifier.local?.name ?? imported) === imported) {
                specifier.imported = j.identifier(to);
                specifier.local = j.identifier(to);
                renamed.set(imported, to);
            } else if (REMOVED_TYPES.has(imported)) {
                addTodo(j, path, `\`${imported}\` is removed: ${REMOVED_TYPES.get(imported)}`);
                marked = true;
            }
        }
    }

    if (!renamed.size) {
        return marked;
    }

    for (const path of root.find(j.Identifier).paths()) {
        const to = renamed.get(path.node.name);
        const parent = path.parent?.node;
        const isKey = (parent?.type === 'MemberExpression' && parent.property === path.node && !parent.computed)
            || (parent?.type === 'ObjectProperty' && parent.key === path.node && !parent.computed);

        if (to && !isKey && parent?.type !== 'ImportSpecifier') {
            path.node.name = to;
        }
    }

    for (const path of imports) {
        addTodo(j, path, 'renamed types: `ScheduleInfo` → `ScheduleRecord`, `JobSelector` → `JobTargets`, '
        + '`BulkOptions` → `BulkParams`, `RetryOptions` → `RetryParams`; their fields changed.');
    }

    return true;
}
