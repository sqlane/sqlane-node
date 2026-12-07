---
'@sqlane/core': patch
---

A lane over a local rate limit no longer waits for the next poll when its quota frees while the runner reads it: the
check of the room and the timer of the next start now read the clock once. Before, the job waited up to `pollInterval`.
