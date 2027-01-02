# Upgrading

Each major version of sqlane has an upgrade guide in the repository: who must act, how to update the code and the
database, what may break, and how to roll back. The database column names the schema migrations that a major
requires: `schema.migrate()` applies them. To cross several majors, follow each guide on the way, the oldest
first. The [changelog](../CHANGELOG.md) lists every change of every version.

A minor version needs no guide, with one exception: to use a lane with a `fairGroup` and global limits, new in 12.5,
follow [these steps](migrations/12.md#upgrade-to-use-fair-groups-with-global-limits).

| Upgrade                                   | What changes                                                                       | Database                   |
| ----------------------------------------- | ---------------------------------------------------------------------------------- | -------------------------- |
| [11.x&nbsp;→&nbsp;12.0](migrations/12.md) | Every call takes one object of named parameters; types renamed by one rule         | No&nbsp;migration          |
| [10.x&nbsp;→&nbsp;11.0](migrations/11.md) | Schedules as data, replies and progress; a codemod updates most calls              | `0011`&nbsp;to&nbsp;`0014` |
| [9.x&nbsp;→&nbsp;10.0](migrations/10.md)  | The API splits in two: the sqlane acts on the database, a runner on its process    | `0010`                     |
| [8.x&nbsp;→&nbsp;9.0](migrations/9.md)    | The job name becomes the lane, in the API and in the database                      | `0009`                     |
| [7.x&nbsp;→&nbsp;8.0](migrations/8.md)    | The schema moves to `sqlane.schema`, the stats to `sqlane.jobs.stats()`            | `0008`&nbsp;(7.1.0)        |
| [6.x&nbsp;→&nbsp;7.0](migrations/7.md)    | Every adapter takes `dialect`, and the first start checks the server               | No&nbsp;migration          |
| [5.x&nbsp;→&nbsp;6.0](migrations/6.md)    | Concurrency limits replace mutex keys and concurrency groups                       | `0005`&nbsp;to&nbsp;`0007` |
| [4.x&nbsp;→&nbsp;5.0](migrations/5.md)    | The free slots of a process are shared by weight; concurrency groups replace lanes | No&nbsp;migration          |
