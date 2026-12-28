---
'@sqlane/core': patch
---

PostgreSQL: lanes with global limits stay fast behind a deep backlog. With 100,000 waiting jobs, 4 workers with 10 slots
each now run about 4 times as many jobs per second with a concurrency limit, and about 45 times as many with a shared
rate limit. With 100,000 jobs blocked on one key, the end of a job read the whole jobs table (about 300 ms); it now reads
the jobs that it unblocks (1 ms). Which jobs start, and in which order, does not change. MySQL and MariaDB did not have
the problem.
