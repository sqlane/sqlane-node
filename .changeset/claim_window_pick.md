---
'@sqlane/core': patch
---

On PostgreSQL, a claim of many lanes with a local concurrency limit each (`localConcurrencyLimits`) is faster: it took
its rows one at a time, each step sorting all the locked rows again, so a claim of 1,000 busy lanes with 200 free slots
took about 0.7 s. When no lane has more than one local limit, the claim now takes its rows in one window function and
one sort: about 15 ms for the same claim. The jobs it starts do not change. Lanes with several local limits keep the
row-by-row walk.
