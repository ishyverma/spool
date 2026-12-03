# scale-out-2-engines: 11080 steps/s sustained (p99 enqueue-to-start 955.2 ms); 7942 steps/s with p99 under 100 ms; next rate over capacity: backlog took 3310 ms to clear after the load stopped (allowed 1000 ms)

Commit `327a49916dbf`, 2026-12-03T12:24:50.891Z.
Apple M3, 8 cores, 8 GiB, darwin 27.2.0 arm64; Node v24.22.2; PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5) in Docker (8 CPUs).

M6 step 5 scale-out: 1, 2 and 4 engine processes on one Postgres, 4 worker processes spread across them, triggers round-robin. Same laptop (D23): every engine, worker, the load generator and Postgres (Docker Desktop, 8 CPUs) share 8 cores. Ramp starts at 800 runs/s, which one engine sustains.

![scale-out-2-engines](chart.svg)

| runs/s | offered steps/s | achieved steps/s | start p50 | p95 | p99 | max | step ack p50 | p99 | engine CPU | workers CPU | Postgres CPU |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 800 | 8000 | 7942 | 9.2 ms | 17.3 ms | 34.2 ms | 124.1 ms | 10.3 ms | 21.6 ms | 125% | 64% | 196% |
| 1000 | 10000 | 9499 | 588.0 ms | 757.1 ms | 785.9 ms | 806.5 ms | 16.5 ms | 54.8 ms | 131% | 72% | 190% |
| 1200 | 12000 | 11080 | 567.4 ms | 927.8 ms | 955.2 ms | 977.8 ms | 17.4 ms | 38.8 ms | 133% | 72% | 231% |
| 1500 | 15000 | 11265 | 2868.1 ms | 3323.7 ms | 3355.3 ms | 4234.3 ms | 15.7 ms | 36.6 ms | 135% | 69% | 204% |

Latency is enqueue-to-start: from the trigger's commit to the first step's start, both on the database clock. Throughput is every recorded step over the time from the first trigger to the last step's finish. CPU is percent of one core over the load window. Each point is the median of 3 runs by throughput.

## What limits it

- 8000 steps/s offered: the engine process: 125% of a core on its single JavaScript thread
- 10000 steps/s offered: the engine process: 131% of a core on its single JavaScript thread
- 12000 steps/s offered: the engine process: 133% of a core on its single JavaScript thread
- 15000 steps/s offered: the engine process: 135% of a core on its single JavaScript thread

Settings: durationMs=10000, warmupMs=2000, stepsPerRun=10, stepMs=0, workers=4, engines=2, concurrency=64, repeats=3, dbPoolSize=10, drainTimeoutMs=30000, p99LimitMs=100.
Postgres: checkpoint_timeout=300, fsync=on, max_connections=500, max_wal_size=1024, server_version=18.7 (Debian 18.7-1.pgdg13+5), shared_buffers=16384, synchronous_commit=on, wal_level=replica.
