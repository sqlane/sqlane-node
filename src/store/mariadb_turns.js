// The statements of a turn on MariaDB: those of MySQL (mysql_turns.js), but for a few that it writes differently.
import { JOB_COLUMNS, limitsOfTime } from './mysql_turns.js';

/**
 * The oldest jobs of each group. MariaDB has no LATERAL: a subquery per job finds its id, by an ordered read of the
 * index with an offset. The derived table keeps them (its LIMIT), then each id is a lookup of its row.
 * @type {import('./mysql_turns.js').TurnSql['jobsOfGroups']}
 */
function jobsOfGroups({ n, groups, groupsParams, table, index, place, placeParams, depth }) {
    const offsets = Array.from({ length: depth }, (_, offset) => offset);
    const ids = offsets.map(offset => `(SELECT o.id FROM ${table} o FORCE INDEX (${index})
                 WHERE ${place('o.')} AND o.fair_group = u.grp ORDER BY o.fair_group, o.run_at, o.id LIMIT 1 OFFSET ${offset}) AS id${offset}`);
    const numbers = offsets.map(offset => `SELECT ${offset + 1} AS k`).join(' UNION ALL ');
    const isOne = depth === 1;

    return {
        sql: `SELECT ${n} AS n, g.grp, ${JOB_COLUMNS}, NULL AS s FROM (
                 SELECT u.grp, ${ids.join(', ')} FROM (${groups}) AS u LIMIT 1000000
             ) AS g${isOne ? '' : ` STRAIGHT_JOIN (${numbers}) AS x`}
             STRAIGHT_JOIN ${table} j FORCE INDEX (PRIMARY)
                ON j.id = ${isOne ? 'g.id0' : `ELT(x.k, ${offsets.map(offset => `g.id${offset}`).join(', ')})`}`,
        params: [...offsets.flatMap(() => placeParams), ...groupsParams],
    };
}

/** @type {import('./mysql_turns.js').TurnSql} */
export const MARIADB = {
    // Ends a silent session only in a transaction. `tx_isolation`: 10.11 has no other name for it
    limits: limitsOfTime('idle_transaction_timeout', 'tx_isolation'),
    jobsOfGroups,
    newRow: '',
    newValue: column => `VALUES(${column})`,
};
