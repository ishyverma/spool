# throughput: no rate was sustained; next rate over capacity: backlog took 1128 ms to clear after the load stopped (allowed 1000 ms)

Commit `96ab1969d8a3` (with uncommitted changes), 2026-12-03T08:04:24.659Z.
Apple M3, 8 cores, 8 GiB, darwin 27.2.0 arm64; Node v24.22.2; PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5) in Docker (8 CPUs).

Diagnostic: SPOOL_DB_POOL_SIZE=40 at the first rate the baseline could not sustain.

![throughput](chart.svg)

| runs/s | offered steps/s | achieved steps/s | start p50 |      p95 |      p99 |      max | step ack p50 |      p99 | engine CPU | workers CPU | Postgres CPU |
| -----: | --------------: | ---------------: | --------: | -------: | -------: | -------: | -----------: | -------: | ---------: | ----------: | -----------: |
|    100 |            1000 |              899 |  151.8 ms | 284.4 ms | 317.6 ms | 334.0 ms |      61.4 ms | 151.3 ms |        33% |         17% |          36% |

Latency is enqueue-to-start: from the trigger's commit to the first step's start, both on the database clock. Throughput is every recorded step over the time from the first trigger to the last step's finish. CPU is percent of one core over the load window. Each point is the median of 3 runs by throughput.

## What limits it

- 1000 steps/s offered: no CPU saturated (engine 33% of a core, Postgres 36%): bound by per-step round trips and commit latency

Settings: durationMs=10000, warmupMs=2000, stepsPerRun=10, stepMs=0, workers=4, concurrency=64, repeats=3, dbPoolSize=40, drainTimeoutMs=30000, p99LimitMs=100.
Postgres: checkpoint_timeout=300, fsync=on, max_connections=500, max_wal_size=1024, server_version=18.7 (Debian 18.7-1.pgdg13+5), shared_buffers=16384, synchronous_commit=on, wal_level=replica.
