---
'@sqlane/core': patch
---

Due jobs of a lane with global limits no longer wait for the next poll (5 seconds by default) after a job that shares
their key. A claim that found several due jobs of one key started one, and forgot the others when no blocked job was
left on the key. They now start as soon as the key has room.
