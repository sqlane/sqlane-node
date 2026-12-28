---
"@sqlane/core": patch
---

A flood of due jobs on one full key of a global limit no longer holds up the other jobs of its lane. A runner went
through 500 of these jobs per poll interval: with 3,000 of them, a job of another key waited 25 seconds. It now goes on
at once.
