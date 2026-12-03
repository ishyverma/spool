# latency: latency at 25/50/75% of 9907 steps/s

Commit `5db3755256f5`, 2026-12-03T11:49:38.882Z.
Apple M3, 8 cores, 8 GiB, darwin 27.2.0 arm64; Node v24.22.2; PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5) in Docker (8 CPUs).

M6 step 3 (LISTEN/NOTIFY wake-ups; the engine is that of d370105, the harness sends load over node:http). Same setup as the baseline: laptop (D23), PostgreSQL 18 in Docker Desktop, default settings except max_connections=500.

![latency](chart.svg)

| runs/s | offered steps/s | achieved steps/s | start p50 | p95 | p99 | max | step ack p50 | p99 | engine CPU | workers CPU | Postgres CPU |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 248 | 2480 | 2472 | 5.0 ms | 7.5 ms | 11.3 ms | 20.4 ms | 4.5 ms | 9.0 ms | 53% | 34% | 82% |
| 495 | 4950 | 4926 | 5.1 ms | 7.9 ms | 10.2 ms | 14.0 ms | 5.7 ms | 10.5 ms | 65% | 52% | 108% |
| 743 | 7430 | 7391 | 6.6 ms | 12.2 ms | 17.9 ms | 78.3 ms | 7.6 ms | 14.9 ms | 75% | 64% | 122% |

Latency is enqueue-to-start: from the trigger's commit to the first step's start, both on the database clock. Throughput is every recorded step over the time from the first trigger to the last step's finish. CPU is percent of one core over the load window. Each point is the median of 3 runs by throughput.

## What limits it

- 2480 steps/s offered: no CPU saturated (engine 53% of a core, Postgres 82%): bound by per-step round trips and commit latency
- 4950 steps/s offered: no CPU saturated (engine 65% of a core, Postgres 108%): bound by per-step round trips and commit latency
- 7430 steps/s offered: no CPU saturated (engine 75% of a core, Postgres 122%): bound by per-step round trips and commit latency

Settings: durationMs=10000, warmupMs=2000, stepsPerRun=10, stepMs=0, workers=4, concurrency=64, repeats=3, dbPoolSize=10, drainTimeoutMs=30000, p99LimitMs=100.
Postgres: checkpoint_timeout=300, fsync=on, max_connections=500, max_wal_size=1024, server_version=18.7 (Debian 18.7-1.pgdg13+5), shared_buffers=16384, synchronous_commit=on, wal_level=replica.
