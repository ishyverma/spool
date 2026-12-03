# soak: 4948 steps/s for 3 min, throughput drift 4.2%; did not keep up: triggers not accepted (shed 0, failed 3, dropped 0)

Commit `f6a3b5742140`, 2026-12-03T15:37:35.406Z.
Apple M3, 8 cores, 8 GiB, darwin 27.2.0 arm64; Node v24.22.2; PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5).

![soak](chart.svg)

| runs/s | offered steps/s | achieved steps/s | start p50 | p95 | p99 | max | step ack p50 | p99 | engine CPU | workers CPU | Postgres CPU |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 495 | 4950 | 4948 | 7.5 ms | 1072.7 ms | 2547.8 ms | 3089.6 ms | 8.4 ms | 98.7 ms | 55% | 40% | – |

Latency is enqueue-to-start: from the trigger's commit to the first step's start, both on the database clock. Throughput is every recorded step over the time from the first trigger to the last step's finish. CPU is percent of one core over the load window. Each point is the median of 3 runs by throughput.

## What limits it

- 4950 steps/s offered: no CPU saturated (engine 55% of a core, Postgres CPU not measured): bound by per-step round trips and commit latency

Settings: durationMs=180000, warmupMs=2000, stepsPerRun=10, stepMs=0, workers=4, engines=1, concurrency=64, repeats=3, dbPoolSize=10, drainTimeoutMs=30000, p99LimitMs=100, ratePerSec=495, sampleEveryMs=30000.
Postgres: checkpoint_timeout=300, fsync=on, max_connections=500, max_wal_size=1024, server_version=18.7 (Debian 18.7-1.pgdg13+5), shared_buffers=16384, synchronous_commit=on, wal_level=replica.

## Over time

Throughput from the first quarter of the run to the last: 4.2%.

| at | steps/s | tasks rows | tasks size | tasks dead tuples | steps size | runs size |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 30 s | 4810 | 29 | 8.1 MiB | 14121 | 24.4 MiB | 2.9 MiB |
| 60 s | 4969 | 36 | 10.1 MiB | 193008 | 49.6 MiB | 5.7 MiB |
| 90 s | 4910 | 106 | 17.2 MiB | 370315 | 74.0 MiB | 8.5 MiB |
| 120 s | 4975 | 136 | 22.0 MiB | 95854 | 98.3 MiB | 11.5 MiB |
| 150 s | 5013 | 35 | 22.2 MiB | 276572 | 123.3 MiB | 14.3 MiB |
