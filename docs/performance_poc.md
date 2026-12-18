# Performance POC: the chart of the new comparison

> [!WARNING]
> Proof of concept with **synthetic data**: the numbers come from a toy model
> ([bench/compare/poc/synthetic.mjs](../bench/compare/poc/synthetic.mjs)), nothing is measured. This page shows how the
> results will look, not what they are.

The matrix: 10–10,000 lanes × a target rate of 1–50,000 jobs/s × 1 or 4 worker processes, with 4 concurrent jobs per
lane in each worker process. Each job: 1 kB payload, about 2 ms of CPU, then 20 ms of sleep. Each step runs for 1 minute,
in 5 s windows; the first 15 s are the warm-up. Pick a step, and a metric; click a library in the legend to hide it.

<PerfChart src="/bench/poc/" />

## Tables

The same results for GitHub, where the chart does not render: data in
[windows.csv](public/bench/poc/windows.csv) and [steps.csv](public/bench/poc/steps.csv).

<!-- generated:medians -->

Each cell: processed jobs/s · p99 latency, medians of the 5 s windows after the warm-up. ⚠ overloaded, ⓟ
producer-bound, — skipped after a lower rate overloaded, ¹ no per-lane limit: global concurrency, at most 256.

#### 10 lanes, 1 worker

| Library              | 1.0/s        | 10/s        | 100/s          | 1.0k/s          | 10k/s            | 50k/s |
| -------------------- | ------------ | ----------- | -------------- | --------------- | ---------------- | ----- |
| sqlane               | 1.0 · 5.6 ms | 10 · 6.3 ms | 100 · 5.9 ms   | 1.0k · 6.0 ms   | 1.8k · 203k ms ⚠ | —     |
| BullMQ on Redis      | 1.0 · 5.8 ms | 10 · 5.9 ms | 100 · 5.5 ms   | 1.0k · 5.8 ms   | 1.8k · 225k ms ⚠ | —     |
| BullMQ on PostgreSQL | 1.0 · 4.4 ms | 10 · 4.0 ms | 100 · 4.4 ms   | 1.0k · 4.5 ms   | 1.8k · 218k ms ⚠ | —     |
| pg-boss              | 1.0 · 148 ms | 10 · 156 ms | 100 · 153 ms   | 1.0k · 135 ms   | 1.8k · 222k ms ⚠ | —     |
| Graphile Worker ¹    | 1.0 · 6.0 ms | 10 · 6.0 ms | 100 · 5.8 ms   | 996 · 6.0 ms    | 1.7k · 233k ms ⚠ | —     |
| River ¹              | 1.0 · 8.7 ms | 10 · 8.7 ms | 100 · 9.2 ms   | 999 · 9.6 ms    | 1.8k · 221k ms ⚠ | —     |
| Sidequest            | 1.0 · 91 ms  | 10 · 88 ms  | 100 · 89 ms    | 139 · 309k ms ⚠ | —                | —     |
| Boring Node Queue ¹  | 1.0 · 21 ms  | 10 · 22 ms  | 90 · 5.3k ms ⚠ | —               | —                | —     |

#### 100 lanes, 1 worker

| Library              | 1.0/s        | 10/s        | 100/s          | 1.0k/s          | 10k/s            | 50k/s |
| -------------------- | ------------ | ----------- | -------------- | --------------- | ---------------- | ----- |
| sqlane               | 1.0 · 5.7 ms | 10 · 5.7 ms | 100 · 6.2 ms   | 1.0k · 6.0 ms   | 2.7k · 117k ms ⚠ | —     |
| BullMQ on Redis      | 1.0 · 5.7 ms | 10 · 6.1 ms | 100 · 5.7 ms   | 1000 · 6.3 ms   | 6.7k · 25k ms ⚠  | —     |
| BullMQ on PostgreSQL | 1.0 · 4.3 ms | 10 · 4.4 ms | 100 · 4.5 ms   | 996 · 4.7 ms    | 3.0k · 110k ms ⚠ | —     |
| pg-boss              | 1.0 · 149 ms | 10 · 143 ms | 100 · 153 ms   | 1.0k · 154 ms   | 4.0k · 72k ms ⚠  | —     |
| Graphile Worker ¹    | 1.0 · 5.7 ms | 10 · 6.4 ms | 100 · 5.6 ms   | 1.0k · 6.5 ms   | 1.7k · 249k ms ⚠ | —     |
| River ¹              | 1.0 · 8.9 ms | 10 · 9.9 ms | 100 · 8.8 ms   | 1.0k · 9.3 ms   | 3.6k · 96k ms ⚠  | —     |
| Sidequest            | 1.0 · 96 ms  | 10 · 95 ms  | 100 · 87 ms    | 141 · 293k ms ⚠ | —                | —     |
| Boring Node Queue ¹  | 1.0 · 21 ms  | 10 · 19 ms  | 90 · 4.8k ms ⚠ | —               | —                | —     |

#### 500 lanes, 1 worker

| Library              | 1.0/s        | 10/s        | 100/s          | 1.0k/s          | 10k/s            | 50k/s |
| -------------------- | ------------ | ----------- | -------------- | --------------- | ---------------- | ----- |
| sqlane               | 1.0 · 5.8 ms | 10 · 6.0 ms | 100 · 6.5 ms   | 997 · 5.8 ms    | 2.7k · 124k ms ⚠ | —     |
| BullMQ on Redis      | 1.0 · 6.0 ms | 10 · 6.2 ms | 100 · 5.7 ms   | 993 · 6.0 ms    | 6.9k · 24k ms ⚠  | —     |
| BullMQ on PostgreSQL | 1.0 · 4.9 ms | 10 · 4.3 ms | 100 · 4.4 ms   | 1.0k · 4.6 ms   | 3.0k · 111k ms ⚠ | —     |
| pg-boss              | 1.0 · 144 ms | 10 · 156 ms | 100 · 138 ms   | 999 · 154 ms    | 4.0k · 71k ms ⚠  | —     |
| Graphile Worker ¹    | 1.0 · 6.2 ms | 10 · 5.8 ms | 100 · 6.2 ms   | 997 · 5.7 ms    | 1.7k · 225k ms ⚠ | —     |
| River ¹              | 1.0 · 9.3 ms | 10 · 9.0 ms | 100 · 8.4 ms   | 998 · 9.4 ms    | 3.6k · 83k ms ⚠  | —     |
| Sidequest            | 1.0 · 90 ms  | 10 · 85 ms  | 100 · 93 ms    | 139 · 295k ms ⚠ | —                | —     |
| Boring Node Queue ¹  | 1.0 · 21 ms  | 10 · 23 ms  | 90 · 4.8k ms ⚠ | —               | —                | —     |

#### 1000 lanes, 1 worker

| Library              | 1.0/s        | 10/s        | 100/s          | 1.0k/s          | 10k/s            | 50k/s |
| -------------------- | ------------ | ----------- | -------------- | --------------- | ---------------- | ----- |
| sqlane               | 1.0 · 6.5 ms | 10 · 6.0 ms | 100 · 5.9 ms   | 1.0k · 6.3 ms   | 2.7k · 138k ms ⚠ | —     |
| BullMQ on Redis      | 1.0 · 6.4 ms | 10 · 5.5 ms | 100 · 6.1 ms   | 1.0k · 6.1 ms   | 6.7k · 25k ms ⚠  | —     |
| BullMQ on PostgreSQL | 1.0 · 4.6 ms | 10 · 4.6 ms | 100 · 4.3 ms   | 1.0k · 4.2 ms   | 3.0k · 114k ms ⚠ | —     |
| pg-boss              | 1.0 · 133 ms | 10 · 140 ms | 100 · 149 ms   | 998 · 150 ms    | 4.0k · 74k ms ⚠  | —     |
| Graphile Worker ¹    | 1.0 · 5.9 ms | 10 · 6.2 ms | 100 · 6.0 ms   | 1.0k · 5.5 ms   | 1.7k · 230k ms ⚠ | —     |
| River ¹              | 1.0 · 8.7 ms | 10 · 9.1 ms | 100 · 9.8 ms   | 997 · 9.2 ms    | 3.6k · 89k ms ⚠  | —     |
| Sidequest            | 1.0 · 91 ms  | 10 · 84 ms  | 100 · 83 ms    | 139 · 281k ms ⚠ | —                | —     |
| Boring Node Queue ¹  | 1.0 · 21 ms  | 10 · 22 ms  | 88 · 4.6k ms ⚠ | —               | —                | —     |

#### 10000 lanes, 1 worker

| Library              | 1.0/s        | 10/s        | 100/s          | 1.0k/s          | 10k/s            | 50k/s  |
| -------------------- | ------------ | ----------- | -------------- | --------------- | ---------------- | ------ |
| sqlane               | 1.0 · 6.0 ms | 10 · 5.7 ms | 100 · 6.4 ms   | 999 · 6.2 ms    | 2.7k · 123k ms ⚠ | —      |
| BullMQ on Redis      | failed       | failed      | failed         | failed          | failed           | failed |
| BullMQ on PostgreSQL | 1.0 · 4.3 ms | 10 · 4.5 ms | 100 · 4.2 ms   | 998 · 4.6 ms    | 3.0k · 120k ms ⚠ | —      |
| pg-boss              | 1.0 · 138 ms | 10 · 150 ms | 100 · 146 ms   | 998 · 148 ms    | 4.0k · 81k ms ⚠  | —      |
| Graphile Worker ¹    | 1.0 · 5.7 ms | 10 · 5.7 ms | 100 · 6.0 ms   | 1.0k · 5.7 ms   | 1.7k · 240k ms ⚠ | —      |
| River ¹              | 1.0 · 8.3 ms | 10 · 8.7 ms | 100 · 9.1 ms   | 1.0k · 9.2 ms   | 3.6k · 92k ms ⚠  | —      |
| Sidequest            | 1.0 · 92 ms  | 10 · 81 ms  | 100 · 85 ms    | 139 · 295k ms ⚠ | —                | —      |
| Boring Node Queue ¹  | 1.0 · 21 ms  | 10 · 21 ms  | 90 · 5.5k ms ⚠ | —               | —                | —      |

#### 10 lanes, 4 workers

| Library              | 1.0/s        | 10/s        | 100/s        | 1.0k/s          | 10k/s           | 50k/s |
| -------------------- | ------------ | ----------- | ------------ | --------------- | --------------- | ----- |
| sqlane               | 1.0 · 6.3 ms | 10 · 6.0 ms | 100 · 5.5 ms | 996 · 6.0 ms    | 7.3k · 18k ms ⚠ | —     |
| BullMQ on Redis      | 1.0 · 6.5 ms | 10 · 5.6 ms | 100 · 6.1 ms | 998 · 5.8 ms    | 7.3k · 19k ms ⚠ | —     |
| BullMQ on PostgreSQL | 1.0 · 4.8 ms | 10 · 4.1 ms | 100 · 4.5 ms | 997 · 4.2 ms    | 7.4k · 17k ms ⚠ | —     |
| pg-boss              | 1.0 · 143 ms | 10 · 162 ms | 100 · 149 ms | 999 · 140 ms    | 7.3k · 18k ms ⚠ | —     |
| Graphile Worker ¹    | 1.0 · 6.2 ms | 10 · 6.1 ms | 100 · 5.9 ms | 996 · 6.1 ms    | 5.4k · 37k ms ⚠ | —     |
| River ¹              | 1.0 · 9.6 ms | 10 · 9.4 ms | 100 · 10 ms  | 1000 · 8.9 ms   | 7.3k · 18k ms ⚠ | —     |
| Sidequest            | 1.0 · 88 ms  | 10 · 93 ms  | 100 · 93 ms  | 450 · 60k ms ⚠  | —               | —     |
| Boring Node Queue ¹  | 1.0 · 21 ms  | 10 · 20 ms  | 100 · 19 ms  | 283 · 119k ms ⚠ | —               | —     |

#### 100 lanes, 4 workers

| Library              | 1.0/s        | 10/s        | 100/s        | 1.0k/s          | 10k/s            | 50k/s            |
| -------------------- | ------------ | ----------- | ------------ | --------------- | ---------------- | ---------------- |
| sqlane               | 1.0 · 5.8 ms | 10 · 5.7 ms | 100 · 6.0 ms | 1.0k · 5.7 ms   | 8.7k · 7.7k ms ⚠ | —                |
| BullMQ on Redis      | 1.0 · 5.7 ms | 10 · 6.2 ms | 100 · 6.0 ms | 999 · 6.1 ms    | 10k · 5.7 ms     | 22k · 40k ms ⚠   |
| BullMQ on PostgreSQL | 1.0 · 4.6 ms | 10 · 4.4 ms | 100 · 4.8 ms | 1.0k · 4.5 ms   | 9.6k · 2.4k ms   | 9.8k · 130k ms ⚠ |
| pg-boss              | 1.0 · 156 ms | 10 · 149 ms | 100 · 144 ms | 1.0k · 141 ms   | 10k · 149 ms     | 13k · 77k ms ⚠   |
| Graphile Worker ¹    | 1.0 · 6.1 ms | 10 · 6.4 ms | 100 · 6.5 ms | 999 · 5.5 ms    | 5.5k · 38k ms ⚠  | —                |
| River ¹              | 1.0 · 9.1 ms | 10 · 9.5 ms | 100 · 9.4 ms | 995 · 9.2 ms    | 10k · 9.2 ms     | 12k · 91k ms ⚠   |
| Sidequest            | 1.0 · 85 ms  | 10 · 82 ms  | 100 · 88 ms  | 443 · 55k ms ⚠  | —                | —                |
| Boring Node Queue ¹  | 1.0 · 19 ms  | 10 · 20 ms  | 100 · 21 ms  | 287 · 118k ms ⚠ | —                | —                |

#### 500 lanes, 4 workers

| Library              | 1.0/s        | 10/s        | 100/s        | 1.0k/s          | 10k/s            | 50k/s            |
| -------------------- | ------------ | ----------- | ------------ | --------------- | ---------------- | ---------------- |
| sqlane               | 1.0 · 5.9 ms | 10 · 6.0 ms | 100 · 5.9 ms | 1.0k · 6.3 ms   | 8.7k · 7.5k ms ⚠ | —                |
| BullMQ on Redis      | 1.0 · 5.8 ms | 10 · 5.9 ms | 100 · 6.3 ms | 1.0k · 6.1 ms   | 9.9k · 5.7 ms    | 22k · 52k ms ⚠   |
| BullMQ on PostgreSQL | 1.0 · 4.6 ms | 10 · 4.4 ms | 100 · 4.5 ms | 999 · 4.7 ms    | 9.5k · 1.7k ms   | 9.8k · 124k ms ⚠ |
| pg-boss              | 1.0 · 148 ms | 10 · 151 ms | 100 · 148 ms | 995 · 159 ms    | 10k · 163 ms     | 13k · 84k ms ⚠   |
| Graphile Worker ¹    | 1.0 · 5.7 ms | 10 · 5.6 ms | 100 · 5.9 ms | 998 · 5.7 ms    | 5.5k · 37k ms ⚠  | —                |
| River ¹              | 1.0 · 9.3 ms | 10 · 9.9 ms | 100 · 8.8 ms | 995 · 8.9 ms    | 10k · 8.8 ms     | 12k · 104k ms ⚠  |
| Sidequest            | 1.0 · 96 ms  | 10 · 88 ms  | 100 · 86 ms  | 447 · 61k ms ⚠  | —                | —                |
| Boring Node Queue ¹  | 1.0 · 21 ms  | 10 · 20 ms  | 100 · 22 ms  | 284 · 102k ms ⚠ | —                | —                |

#### 1000 lanes, 4 workers

| Library              | 1.0/s        | 10/s        | 100/s        | 1.0k/s          | 10k/s            | 50k/s            |
| -------------------- | ------------ | ----------- | ------------ | --------------- | ---------------- | ---------------- |
| sqlane               | 1.0 · 5.7 ms | 10 · 6.3 ms | 99 · 6.2 ms  | 1000 · 5.6 ms   | 8.5k · 7.3k ms ⚠ | —                |
| BullMQ on Redis      | 1.0 · 5.8 ms | 10 · 5.9 ms | 100 · 6.3 ms | 1.0k · 5.8 ms   | 10.0k · 6.3 ms   | 22k · 54k ms ⚠   |
| BullMQ on PostgreSQL | 1.0 · 4.8 ms | 10 · 4.4 ms | 100 · 4.8 ms | 1000 · 4.2 ms   | 9.6k · 1.9k ms   | 9.8k · 121k ms ⚠ |
| pg-boss              | 1.0 · 150 ms | 10 · 135 ms | 100 · 140 ms | 1.0k · 143 ms   | 10k · 147 ms     | 13k · 86k ms ⚠   |
| Graphile Worker ¹    | 1.0 · 5.7 ms | 10 · 5.7 ms | 100 · 6.2 ms | 998 · 5.7 ms    | 5.4k · 45k ms ⚠  | —                |
| River ¹              | 1.0 · 9.5 ms | 10 · 8.6 ms | 100 · 9.1 ms | 996 · 9.2 ms    | 10.0k · 8.8 ms   | 11k · 93k ms ⚠   |
| Sidequest            | 1.0 · 94 ms  | 10 · 87 ms  | 100 · 94 ms  | 445 · 60k ms ⚠  | —                | —                |
| Boring Node Queue ¹  | 1.0 · 20 ms  | 10 · 22 ms  | 100 · 21 ms  | 285 · 105k ms ⚠ | —                | —                |

#### 10000 lanes, 4 workers

| Library              | 1.0/s        | 10/s        | 100/s         | 1.0k/s          | 10k/s            | 50k/s            |
| -------------------- | ------------ | ----------- | ------------- | --------------- | ---------------- | ---------------- |
| sqlane               | 1.0 · 6.0 ms | 10 · 6.2 ms | 100 · 6.5 ms  | 995 · 5.7 ms    | 8.7k · 7.4k ms ⚠ | —                |
| BullMQ on Redis      | failed       | failed      | failed        | failed          | failed           | failed           |
| BullMQ on PostgreSQL | 1.0 · 4.8 ms | 10 · 4.6 ms | 100 · 4.5 ms  | 999 · 4.3 ms    | 9.8k · 1.7k ms   | 9.4k · 144k ms ⚠ |
| pg-boss              | 1.0 · 145 ms | 10 · 142 ms | 100 · 151 ms  | 1.0k · 143 ms   | 10.0k · 155 ms   | 13k · 73k ms ⚠   |
| Graphile Worker ¹    | 1.0 · 5.7 ms | 10 · 6.0 ms | 100 · 6.3 ms  | 996 · 6.0 ms    | 5.4k · 35k ms ⚠  | —                |
| River ¹              | 1.0 · 9.3 ms | 10 · 8.4 ms | 100 · 10.0 ms | 1.0k · 8.8 ms   | 10k · 9.3 ms     | 12k · 105k ms ⚠  |
| Sidequest            | 1.0 · 88 ms  | 10 · 89 ms  | 100 · 84 ms   | 453 · 58k ms ⚠  | —                | —                |
| Boring Node Queue ¹  | 1.0 · 20 ms  | 10 · 22 ms  | 100 · 21 ms   | 284 · 123k ms ⚠ | —                | —                |

<!-- /generated:medians -->
