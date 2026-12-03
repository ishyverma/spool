# throughput: 945 steps/s sustained (p99 enqueue-to-start 931.1 ms); no load met p99 under 100 ms; the highest rate tried was still sustained

Commit `96ab1969d8a3` (with uncommitted changes), 2026-12-03T08:05:11.431Z.
Apple M3, 8 cores, 8 GiB, darwin 27.2.0 arm64; Node v24.22.2; PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5) in Docker (8 CPUs).

Diagnostic only, not a supported setting: synchronous_commit=off (commits do not wait for WAL flush) at the first rate the baseline could not sustain, pool 10.

![throughput](chart.svg)

| runs/s | offered steps/s | achieved steps/s | start p50 |      p95 |      p99 |      max | step ack p50 |      p99 | engine CPU | workers CPU | Postgres CPU |
| -----: | --------------: | ---------------: | --------: | -------: | -------: | -------: | -----------: | -------: | ---------: | ----------: | -----------: |
|    100 |            1000 |              945 |  191.0 ms | 364.2 ms | 931.1 ms | 966.9 ms |      81.6 ms | 253.1 ms |        32% |         17% |          31% |

Latency is enqueue-to-start: from the trigger's commit to the first step's start, both on the database clock. Throughput is every recorded step over the time from the first trigger to the last step's finish. CPU is percent of one core over the load window. Each point is the median of 3 runs by throughput.

## What limits it

- 1000 steps/s offered: no CPU saturated (engine 32% of a core, Postgres 31%): bound by per-step round trips and commit latency

Settings: durationMs=10000, warmupMs=2000, stepsPerRun=10, stepMs=0, workers=4, concurrency=64, repeats=3, dbPoolSize=10, drainTimeoutMs=30000, p99LimitMs=100.
Postgres: checkpoint_timeout=300, fsync=on, max_connections=500, max_wal_size=1024, server_version=18.7 (Debian 18.7-1.pgdg13+5), shared_buffers=16384, synchronous_commit=off, wal_level=replica.
