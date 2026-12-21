---
'@sqlane/core': patch
---

On PostgreSQL, a claim of several lanes with deep backlogs is faster. The planner estimated the rows that a claim
locks in each lane at a tenth of the lane's pending jobs, so with about 35,000 pending jobs a lane the claim's cost
passed `jit_above_cost` and PostgreSQL JIT compiled each claim: about 35 ms for a few jobs. A drain of 1M jobs over 10
lanes ran 1.8k jobs/s; it now runs 8k–13k jobs/s, as with JIT off. The estimate is now the free slots of the claim.
