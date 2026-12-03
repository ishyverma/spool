# latency: latency at 25/50/75% of 484 steps/s

Commit `e12643f842a5`, 2026-12-03T08:10:50.964Z.
Apple M3, 8 cores, 8 GiB, darwin 27.2.0 arm64; Node v24.22.2; PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5) in Docker (8 CPUs).

Laptop benchmark (D23): engine, 4 worker processes and the load generator on the host; PostgreSQL 18 in Docker Desktop with default settings except max_connections=500.

![latency](chart.svg)

| runs/s | offered steps/s | achieved steps/s | start p50 |      p95 |      p99 |      max | step ack p50 |     p99 | engine CPU | workers CPU | Postgres CPU |
| -----: | --------------: | ---------------: | --------: | -------: | -------: | -------: | -----------: | ------: | ---------: | ----------: | -----------: |
|     12 |             120 |              120 |  147.6 ms | 249.1 ms | 267.1 ms | 267.1 ms |       8.7 ms | 31.8 ms |        18% |          7% |           9% |
|     24 |             240 |              236 |  141.0 ms | 246.6 ms | 255.3 ms | 256.6 ms |      12.1 ms | 36.6 ms |        24% |         10% |           8% |
|     36 |             360 |              354 |  141.9 ms | 241.0 ms | 252.5 ms | 260.4 ms |      16.7 ms | 37.9 ms |        29% |         13% |          11% |

Latency is enqueue-to-start: from the trigger's commit to the first step's start, both on the database clock. Throughput is every recorded step over the time from the first trigger to the last step's finish. CPU is percent of one core over the load window. Each point is the median of 3 runs by throughput.

## What limits it

- 120 steps/s offered: no CPU saturated (engine 18% of a core, Postgres 9%): bound by per-step round trips and commit latency
- 240 steps/s offered: no CPU saturated (engine 24% of a core, Postgres 8%): bound by per-step round trips and commit latency
- 360 steps/s offered: no CPU saturated (engine 29% of a core, Postgres 11%): bound by per-step round trips and commit latency

Settings: durationMs=10000, warmupMs=2000, stepsPerRun=10, stepMs=0, workers=4, concurrency=64, repeats=3, dbPoolSize=10, drainTimeoutMs=30000, p99LimitMs=100.
Postgres: checkpoint_timeout=300, fsync=on, max_connections=500, max_wal_size=1024, server_version=18.7 (Debian 18.7-1.pgdg13+5), shared_buffers=16384, synchronous_commit=on, wal_level=replica.
