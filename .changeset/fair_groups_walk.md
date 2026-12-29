---
'@sqlane/core': patch
---

Lanes with `fairGroup` stay fast with many groups. A claim read every group with pending jobs; it now reads only the next
ones that it needs. Jobs per second of a lane with 100,000 waiting jobs, with 4 workers of 10 slots each and empty
handlers:

| Groups | PostgreSQL 18 | MySQL 8.4     | MariaDB 11.8  |
| ------ | ------------- | ------------- | ------------- |
| 10     | 4,750 → 4,850 | 2,110 → 2,210 | 2,740 → 3,070 |
| 1,000  | 1,350 → 4,250 | 1,680 → 1,790 | 2,840 → 3,560 |
| 10,000 | 270 → 4,950   | 660 → 1,740   | 1,160 → 3,700 |

On PostgreSQL, a job added to a lane where 10,000 groups wait for later jobs starts after about 4 ms instead of 180 ms.

One case hardly gains on MySQL and MariaDB: a backlog of due jobs in a few groups, next to thousands of groups with only
delayed jobs. With 5 and 10,000 such groups, MySQL runs 830 jobs per second instead of 780, MariaDB 1,250 instead of
1,180, and PostgreSQL 1,900 instead of 280.

The order in which the groups take turns does not change. No migration.
