---
'@sqlane/core': patch
---

The README, the quick start and the examples with node-postgres now add the `error` listeners that every pg `Pool` needs.
Without them, a lost connection ends the process. Did you copy your pools from an older version? Add the listeners there
too.
