---
'@sqlane/core': minor
---

Two new backoffs. A list of waits: `backoff: { type: 'list', delays: ['10s', '1m', '10m', '1h'] }` waits each entry in
turn, then repeats the last one. A function: `backoff: ({ payload, job, error }) => '2m'` returns the wait of each
retry, used as is, without jitter; if it throws or returns no duration, the job retries after the default backoff, with
an `error` event (operation `backoff`). The new `backoffDelay({ rule, attempt })` gives the wait of a rule, for a
function that keeps a built-in curve for some errors.
