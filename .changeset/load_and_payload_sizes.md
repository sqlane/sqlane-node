---
'@sqlane/core': patch
---

The performance page compares the libraries under load and with large payloads. Under load: 50, 200 and 800 jobs per
second, with empty jobs and with a realistic one (SHA-256 of 512 KiB of fresh random bytes, a write to a business table,
a wait of 20 ms), each after 90 s at its rate and a `VACUUM ANALYZE`, as after minutes of running. Payloads of 1 kB and
100 kB: bytes over the network and into the database's log per job. The README's table is measured again: sqlane uses
3.3 M CPU instructions per job against 3.9–29.3 M, 1.8 M per second idle against 5.2–1,365 M, and starts a job 4 / 6 ms
(p50 / p99) after its enqueue against 3–60 / 4–213 ms. The code does not change.
