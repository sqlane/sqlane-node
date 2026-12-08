---
'@sqlane/core': patch
---

Perf: a runner's read of the database-defined schedules no longer costs one index lookup per handled lane at every
poll. From 16 handled lanes, the read skips from one lane that has database-defined schedules to the next, without a
list of lanes, so the lanes without them cost nothing: with 1000 handled lanes and no database-defined schedule, the
database does a few index reads per poll instead of 1000. When the table has more such lanes than a cap (about a
quarter of the handled lanes on PostgreSQL, 4 times them on MySQL and MariaDB, rounded down to a power of two, 16 or
more: with 1000 handled lanes, 128 on PostgreSQL), the runner reads the soonest time of each of its lanes, as before,
and tries the skip again a minute later. No schema change.
