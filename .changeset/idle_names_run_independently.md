---
'@sqlane/core': patch
---

The README's performance table measures idle work with 1000 names that run independently: each name runs at most 4 jobs
at once and the worker at most 100, so 100 long jobs of one name never keep the others' jobs waiting. Libraries that
cannot limit a name are left out of the idle comparison, which now counts the worker and a producer that sends no jobs
too: sqlane's worker, producer and database use 2.0 M instructions per second idle, the other qualifying libraries'
5.3–1,364 M. Izi Queue now runs with its default poll of 1 s in every run, not 100 ms. The performance page adds the
network and the disk: bytes exchanged with the database and written to its log per job, dead rows per job, storage per
waiting job, and the idle network and log. The code does not change.
