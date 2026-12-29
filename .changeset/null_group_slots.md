---
'@sqlane/core': patch
---

In a lane with `fairGroup`, the jobs without a group now get as many slots as a named group. A claim started at most 2 of
them, however many slots were free: with 10 free slots, jobs of a group `a` and jobs without a group got 8 and 2 slots,
now 5 and 5. A lane with only jobs without a group fills its free slots in one claim, not in several.
