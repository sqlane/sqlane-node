# sqlane docs

The user docs of `@sqlane/core`. The website [node.sqlane.com](https://node.sqlane.com) renders these files, with a
version switcher and search; they also read as they are, here on GitHub.

- [Home](index.md): what sqlane is, and its main features
- Get started
    - [Quick start](quick_start.md): an app that enqueues and runs a job
- Learn: how sqlane behaves
    - [How sqlane works](learn/how_sqlane_works.md): the pieces, the path of a job, the guarantees
    - [Lanes, enqueue and runners](learn/lanes_enqueue_and_runners.md) ·
      [Job lifecycle](learn/job_lifecycle.md) · [Limits and fair share](learn/limits_and_fair_share.md) ·
      [Schedules](learn/schedules.md) · [Replies and progress](learn/replies_and_progress.md)
    - [Glossary](learn/glossary.md): sqlane's own words
- Guides: one task each
    - [Troubleshooting](guides/troubleshooting.md): from a symptom to its cause and fix
    - [Production checklist](guides/production_checklist.md): before the first deploy
    - [Run workers in a separate process](guides/run_workers_in_a_separate_process.md) ·
      [Test code that enqueues and handles jobs](guides/test_code_that_enqueues_and_handles_jobs.md) ·
      [Let users schedule their own jobs](guides/let_users_schedule_their_own_jobs.md) ·
      [Move a code-defined schedule to the database](guides/move_a_code_defined_schedule_to_the_database.md) ·
      [Build an admin page](guides/build_an_admin_page.md) ·
      [Monitor queues and alert on stuck jobs](guides/monitor_queues_and_alert_on_stuck_jobs.md)
- Reference
    - [API](api.md): every function, option, type, error and event
    - [Adapters](adapters.md): each driver and ORM, the dialect and the server check
- Compare
    - [Features vs other libraries](features_vs_other_libs.md), with which queue to choose
    - [Benchmark](benchmark.md): throughput and cost, and its [full report](benchmark_full.md)
- [Upgrading](upgrading.md): the upgrade guide to each major
    - [11.x → 12.0](migrations/12.md) · [10.x → 11.0](migrations/11.md) · [9.x → 10.0](migrations/10.md) ·
      [8.x → 9.0](migrations/9.md) · [7.x → 8.0](migrations/8.md) · [6.x → 7.0](migrations/7.md) ·
      [5.x → 6.0](migrations/6.md) · [4.x → 5.0](migrations/5.md)
- Internals
    - [Design](design.md): how sqlane works inside, and why

Not on the website:

- [Benchmarks](contributing/benchmarks.md) and [releasing](contributing/releasing.md), for maintainers
- [The guide for writing the API docs](for_agents/guide_for_writing_user_faced_api_docs.md), for anyone who edits them
- [snippets/](snippets): parts of pages that the website's theme imports, such as the code of the home page
