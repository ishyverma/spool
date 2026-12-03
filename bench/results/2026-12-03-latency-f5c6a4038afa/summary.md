# latency: latency at 25/50/75% of 7914 steps/s

Commit `f5c6a4038afa`, 2026-12-03T11:01:46.748Z.
Apple M3, 8 cores, 8 GiB, darwin 27.2.0 arm64; Node v24.22.2; PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5) in Docker (8 CPUs).

M6 step 2 (group commit). Same setup as the baseline: laptop (D23), PostgreSQL 18 in Docker Desktop, default settings except max_connections=500.

![latency](chart.svg)

| runs/s | offered steps/s | achieved steps/s | start p50 | p95 | p99 | max | step ack p50 | p99 | engine CPU | workers CPU | Postgres CPU |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 198 | 1980 | 1948 | 116.0 ms | 227.5 ms | 244.0 ms | 253.0 ms | 7.6 ms | 16.7 ms | 39% | 19% | 28% |
| 396 | 3960 | 3924 | 39.4 ms | 92.1 ms | 107.9 ms | 120.9 ms | 6.1 ms | 11.9 ms | 50% | 29% | 63% |
| 594 | 5940 | 5869 | 20.3 ms | 111.7 ms | 147.1 ms | 173.8 ms | 7.5 ms | 18.3 ms | 62% | 41% | 100% |

Latency is enqueue-to-start: from the trigger's commit to the first step's start, both on the database clock. Throughput is every recorded step over the time from the first trigger to the last step's finish. CPU is percent of one core over the load window. Each point is the median of 3 runs by throughput.

## What limits it

- 1980 steps/s offered: no CPU saturated (engine 39% of a core, Postgres 28%): bound by per-step round trips and commit latency
- 3960 steps/s offered: no CPU saturated (engine 50% of a core, Postgres 63%): bound by per-step round trips and commit latency
- 5940 steps/s offered: no CPU saturated (engine 62% of a core, Postgres 100%): bound by per-step round trips and commit latency

Settings: durationMs=10000, warmupMs=2000, stepsPerRun=10, stepMs=0, workers=4, concurrency=64, repeats=3, dbPoolSize=10, drainTimeoutMs=30000, p99LimitMs=100.
Postgres: checkpoint_timeout=300, fsync=on, max_connections=500, max_wal_size=1024, server_version=18.7 (Debian 18.7-1.pgdg13+5), shared_buffers=16384, synchronous_commit=on, wal_level=replica.
