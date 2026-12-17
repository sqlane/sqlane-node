---
'@sqlane/core': patch
---

A runner with many busy lanes claims faster. A claim of several lanes locked up to all the free slots of each lane, to
start at most that many jobs: with 100 free slots, 100 rows in each of 100 lanes (10,000) to start 100. Each lane now
locks at most twice its share of the free slots, and at least one row. The lanes and the jobs a claim starts do not
change, except when a lane has fewer due jobs than its cap, other processes hold them, or lanes share a local limit: the
slots that it leaves go to the others' next rows, up to their own share again, then, in the same turn, to the lanes that
used up their caps.

Local concurrency limits with room for all the free slots are left out of a claim, as they cannot bind in it: on
PostgreSQL its rows are then taken in one order, not one at a time.
