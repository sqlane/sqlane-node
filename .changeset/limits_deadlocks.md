---
'@sqlane/core': patch
---

MySQL and MariaDB: far fewer lock conflicts between workers that run jobs with global limits. With 12 worker processes
and 3 limit keys per job, MySQL had about 100 deadlocks in 12 seconds, and now has fewer than 10. MariaDB had about 30 errors
("Deadlock found", "Record has changed since last read"), and now has none. sqlane tried these claims again, so no job
was lost: you saw them in the debug log and in the metrics of the database. Which jobs start, and in which order, does
not change. PostgreSQL did not have the problem.
