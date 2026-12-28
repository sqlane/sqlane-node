---
'@sqlane/core': patch
---

PostgreSQL: lanes with global limits stay fast behind a deep backlog. With 100,000 waiting jobs, each claim took 250 to
500 ms of database time, most of it to compile the statement, and each end of a job could read the whole jobs table. A
claim now takes a few milliseconds, and the end of a job reads only the jobs that it unblocks. Which jobs start, and in
which order, does not change. MySQL and MariaDB did not have the problem.
