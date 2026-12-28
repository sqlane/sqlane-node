---
'@sqlane/core': patch
---

Two long waits of jobs with global limits are gone:

- A flood of due jobs on one full key no longer holds up the other jobs of its lane. A runner went through 500 of these
  jobs per poll interval: with 3,000 of them, a job of another key waited 25 seconds. It now goes on at once.
- A job with several keys can get its turn on one key, and then still have to wait for another. The next job of the first
  key started up to 30 seconds later: it now starts at once. Behind many such jobs, it waits about 0.1 seconds for each
  of them.
