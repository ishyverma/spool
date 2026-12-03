# scale-out-4-engines: no rate was sustained; next rate over capacity: backlog took 2104 ms to clear after the load stopped (allowed 1000 ms)

Commit `327a49916dbf`, 2026-12-03T12:25:33.802Z.
Apple M3, 8 cores, 8 GiB, darwin 27.2.0 arm64; Node v24.22.2; PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5) in Docker (8 CPUs).

M6 step 5 scale-out: 1, 2 and 4 engine processes on one Postgres, 4 worker processes spread across them, triggers round-robin. Same laptop (D23): every engine, worker, the load generator and Postgres (Docker Desktop, 8 CPUs) share 8 cores. Ramp starts at 800 runs/s, which one engine sustains.

![scale-out-4-engines](chart.svg)

| runs/s | offered steps/s | achieved steps/s | start p50 | p95 | p99 | max | step ack p50 | p99 | engine CPU | workers CPU | Postgres CPU |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 800 | 8000 | 6606 | 43.3 ms | 87.1 ms | 114.8 ms | 1886.8 ms | 19.5 ms | 46.9 ms | 174% | 63% | 225% |

Latency is enqueue-to-start: from the trigger's commit to the first step's start, both on the database clock. Throughput is every recorded step over the time from the first trigger to the last step's finish. CPU is percent of one core over the load window. Each point is the median of 3 runs by throughput.

## What limits it

- 8000 steps/s offered: the engine process: 174% of a core on its single JavaScript thread

Settings: durationMs=10000, warmupMs=2000, stepsPerRun=10, stepMs=0, workers=4, engines=4, concurrency=64, repeats=3, dbPoolSize=10, drainTimeoutMs=30000, p99LimitMs=100.
Postgres: checkpoint_timeout=300, fsync=on, max_connections=500, max_wal_size=1024, server_version=18.7 (Debian 18.7-1.pgdg13+5), shared_buffers=16384, synchronous_commit=on, wal_level=replica.
