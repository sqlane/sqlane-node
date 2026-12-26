---
'@sqlane/core': minor
---

sqlane logs errors under the field `err`, not `error`. pino serializes an `Error` only under `err` by default, so with
`logger: pino()` each entry about an error had `"error":{}`: it now has the type, the message and the stack. If you read
`error` from the log entries of sqlane, read `err`; a pino serializer for `error` that you set for sqlane can go. The
`error` field of the events that `onEvent` gets does not change.
