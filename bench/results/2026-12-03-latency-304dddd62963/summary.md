# latency: latency at 25/50/75% of 1946 steps/s

Commit `304dddd62963`, 2026-12-03T10:27:35.342Z.
Apple M3, 8 cores, 8 GiB, darwin 27.2.0 arm64; Node v24.22.2; PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5) in Docker (8 CPUs).

M6 step 1 (stream concurrency). Same setup as the baseline: laptop (D23), PostgreSQL 18 in Docker Desktop, default settings except max_connections=500.

![latency](chart.svg)

| runs/s | offered steps/s | achieved steps/s | start p50 | p95 | p99 | max | step ack p50 | p99 | engine CPU | workers CPU | Postgres CPU |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 49 | 490 | 484 | 128.8 ms | 240.3 ms | 254.5 ms | 258.6 ms | 6.2 ms | 13.8 ms | 31% | 11% | 24% |
| 97 | 970 | 962 | 44.5 ms | 95.3 ms | 102.4 ms | 105.5 ms | 4.6 ms | 9.4 ms | 45% | 16% | 33% |
| 146 | 1460 | 1451 | 39.9 ms | 104.4 ms | 179.4 ms | 226.4 ms | 5.9 ms | 21.2 ms | 44% | 16% | 57% |

Latency is enqueue-to-start: from the trigger's commit to the first step's start, both on the database clock. Throughput is every recorded step over the time from the first trigger to the last step's finish. CPU is percent of one core over the load window. Each point is the median of 3 runs by throughput.

## What limits it

- 490 steps/s offered: no CPU saturated (engine 31% of a core, Postgres 24%): bound by per-step round trips and commit latency
- 970 steps/s offered: no CPU saturated (engine 45% of a core, Postgres 33%): bound by per-step round trips and commit latency
- 1460 steps/s offered: no CPU saturated (engine 44% of a core, Postgres 57%): bound by per-step round trips and commit latency

Settings: durationMs=10000, warmupMs=2000, stepsPerRun=10, stepMs=0, workers=4, concurrency=64, repeats=3, dbPoolSize=10, drainTimeoutMs=30000, p99LimitMs=100.
Postgres: checkpoint_timeout=300, fsync=on, max_connections=500, max_wal_size=1024, server_version=18.7 (Debian 18.7-1.pgdg13+5), shared_buffers=16384, synchronous_commit=on, wal_level=replica.
