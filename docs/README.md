# sqlane docs

The user docs of `@sqlane/core`. The website [node.sqlane.com](https://node.sqlane.com) renders these files, with a
version switcher and search; they also read as they are, here on GitHub.

- [Home](index.md#why-sqlane): why sqlane, its status, and when it is a good fit
- Get started
    - [Quick start](quick_start.md): an app that enqueues and runs a job
- Reference
    - [API](api.md): every function, option, type, error and event
    - [Adapters](adapters.md): each driver and ORM, the dialect and the server check
- Compare
    - [Features vs other libraries](features_vs_other_libs.md), with which queue to choose
    - [Performance vs other libraries](performance_vs_other_libs.md)
- Upgrade: the migration guide to each major
    - [11.x → 12.0](migrations/12.md) · [10.x → 11.0](migrations/11.md) · [9.x → 10.0](migrations/10.md) ·
      [8.x → 9.0](migrations/9.md) · [7.x → 8.0](migrations/8.md) · [6.x → 7.0](migrations/7.md) ·
      [5.x → 6.0](migrations/6.md) · [4.x → 5.0](migrations/5.md)
- Internals
    - [Design](design.md): how sqlane works inside, and why

Not on the website:

- [Benchmarks](contributing/benchmarks.md) and [releasing](contributing/releasing.md), for maintainers
- [The guide for writing the API docs](for_agents/guide_for_writing_user_faced_api_docs.md), for anyone who edits them
- [snippets/](snippets): parts of pages that the website's theme imports, such as the code of the home page
