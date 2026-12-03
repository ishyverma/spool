# scale-out-1-engines: 9888 steps/s sustained (p99 enqueue-to-start 29.3 ms); 9888 steps/s with p99 under 100 ms; next rate over capacity: backlog took 1366 ms to clear after the load stopped (allowed 1000 ms)

Commit `327a49916dbf`, 2026-12-03T12:22:10.272Z.
Apple M3, 8 cores, 8 GiB, darwin 27.2.0 arm64; Node v24.22.2; PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5) in Docker (8 CPUs).

M6 step 5 scale-out: 1, 2 and 4 engine processes on one Postgres, 4 worker processes spread across them, triggers round-robin. Same laptop (D23): every engine, worker, the load generator and Postgres (Docker Desktop, 8 CPUs) share 8 cores. Ramp starts at 800 runs/s, which one engine sustains.

![scale-out-1-engines](chart.svg)

| runs/s | offered steps/s | achieved steps/s | start p50 | p95 | p99 | max | step ack p50 | p99 | engine CPU | workers CPU | Postgres CPU |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 800 | 8000 | 7930 | 14.8 ms | 26.3 ms | 39.5 ms | 61.3 ms | 11.5 ms | 24.4 ms | 75% | 62% | 155% |
| 1000 | 10000 | 9888 | 13.4 ms | 23.3 ms | 29.3 ms | 53.2 ms | 12.2 ms | 22.4 ms | 81% | 76% | 116% |
| 1200 | 12000 | 10555 | 1124.0 ms | 1484.8 ms | 1549.3 ms | 1593.0 ms | 17.3 ms | 43.8 ms | 81% | 72% | 146% |

Latency is enqueue-to-start: from the trigger's commit to the first step's start, both on the database clock. Throughput is every recorded step over the time from the first trigger to the last step's finish. CPU is percent of one core over the load window. Each point is the median of 3 runs by throughput.

## What limits it

- 8000 steps/s offered: no CPU saturated (engine 75% of a core, Postgres 155%): bound by per-step round trips and commit latency
- 10000 steps/s offered: no CPU saturated (engine 81% of a core, Postgres 116%): bound by per-step round trips and commit latency
- 12000 steps/s offered: no CPU saturated (engine 81% of a core, Postgres 146%): bound by per-step round trips and commit latency

Settings: durationMs=10000, warmupMs=2000, stepsPerRun=10, stepMs=0, workers=4, engines=1, concurrency=64, repeats=3, dbPoolSize=10, drainTimeoutMs=30000, p99LimitMs=100.
Postgres: checkpoint_timeout=300, fsync=on, max_connections=500, max_wal_size=1024, server_version=18.7 (Debian 18.7-1.pgdg13+5), shared_buffers=16384, synchronous_commit=on, wal_level=replica.
