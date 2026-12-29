---
'@sqlane/core': patch
---

MySQL and MariaDB: far fewer lock conflicts between workers that run jobs with global limits. Rate limits gain the most:
with 12 worker processes, MySQL had 127 to 237 deadlocks per test run, and now has 0 or 1; MariaDB 11.8 had 58 to 182,
and had none in the same test. With 3 concurrency keys per job, MySQL had about 100 deadlocks in 12 seconds, and now has
fewer than 10. "Record has changed since last read" on MariaDB is much rarer too. No job was lost by these errors: you
saw most of them in the debug log and in the metrics of the database, and some as `error` events. A few can still come.
Which jobs start, and in which order, does not change. PostgreSQL did not have the problem.

During a rolling deploy on MySQL, while old and new workers run together, jobs with both rate limits and concurrency
limits can cause more deadlocks than before: sqlane tries them again, and it ends when the last old worker stops.
