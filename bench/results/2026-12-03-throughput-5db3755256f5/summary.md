# throughput: 9907 steps/s sustained (p99 enqueue-to-start 41.2 ms); 9907 steps/s with p99 under 100 ms; next rate over capacity: backlog took 2036 ms to clear after the load stopped (allowed 1000 ms)

Commit `5db3755256f5`, 2026-12-03T11:47:35.433Z.
Apple M3, 8 cores, 8 GiB, darwin 27.2.0 arm64; Node v24.22.2; PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5) in Docker (8 CPUs).

M6 step 3 (LISTEN/NOTIFY wake-ups; the engine is that of d370105, the harness sends load over node:http). Same setup as the baseline: laptop (D23), PostgreSQL 18 in Docker Desktop, default settings except max_connections=500.

![throughput](chart.svg)

| runs/s | offered steps/s | achieved steps/s | start p50 | p95 | p99 | max | step ack p50 | p99 | engine CPU | workers CPU | Postgres CPU |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 100 | 101 | 6.9 ms | 10.0 ms | 20.6 ms | 20.6 ms | 4.0 ms | 8.5 ms | 22% | 7% | 9% |
| 25 | 250 | 250 | 3.5 ms | 4.2 ms | 5.0 ms | 7.0 ms | 2.7 ms | 4.6 ms | 32% | 13% | 11% |
| 50 | 500 | 500 | 2.6 ms | 4.2 ms | 5.0 ms | 9.1 ms | 1.9 ms | 4.2 ms | 33% | 14% | 20% |
| 100 | 1000 | 997 | 5.4 ms | 7.7 ms | 10.0 ms | 12.7 ms | 4.8 ms | 9.3 ms | 49% | 27% | 68% |
| 150 | 1500 | 1497 | 4.3 ms | 6.5 ms | 8.0 ms | 10.3 ms | 3.8 ms | 7.2 ms | 44% | 22% | 63% |
| 200 | 2000 | 1994 | 4.3 ms | 6.9 ms | 10.1 ms | 64.3 ms | 4.1 ms | 8.1 ms | 48% | 25% | 67% |
| 300 | 3000 | 2990 | 4.6 ms | 6.8 ms | 8.8 ms | 12.8 ms | 4.6 ms | 8.8 ms | 54% | 36% | 85% |
| 400 | 4000 | 3983 | 6.7 ms | 11.5 ms | 19.3 ms | 79.8 ms | 6.4 ms | 14.5 ms | 61% | 47% | 117% |
| 600 | 6000 | 5963 | 6.0 ms | 9.9 ms | 12.3 ms | 19.6 ms | 6.6 ms | 12.0 ms | 69% | 56% | 126% |
| 800 | 8000 | 7952 | 8.4 ms | 15.1 ms | 19.6 ms | 31.0 ms | 8.6 ms | 16.5 ms | 76% | 64% | 136% |
| 1000 | 10000 | 9907 | 20.7 ms | 34.8 ms | 41.2 ms | 56.4 ms | 14.5 ms | 27.2 ms | 83% | 73% | 145% |
| 1200 | 12000 | 9966 | 719.5 ms | 2168.4 ms | 2252.4 ms | 2298.2 ms | 18.0 ms | 34.6 ms | 83% | 72% | 137% |

Latency is enqueue-to-start: from the trigger's commit to the first step's start, both on the database clock. Throughput is every recorded step over the time from the first trigger to the last step's finish. CPU is percent of one core over the load window. Each point is the median of 3 runs by throughput.

## What limits it

- 100 steps/s offered: no CPU saturated (engine 22% of a core, Postgres 9%): bound by per-step round trips and commit latency
- 250 steps/s offered: no CPU saturated (engine 32% of a core, Postgres 11%): bound by per-step round trips and commit latency
- 500 steps/s offered: no CPU saturated (engine 33% of a core, Postgres 20%): bound by per-step round trips and commit latency
- 1000 steps/s offered: no CPU saturated (engine 49% of a core, Postgres 68%): bound by per-step round trips and commit latency
- 1500 steps/s offered: no CPU saturated (engine 44% of a core, Postgres 63%): bound by per-step round trips and commit latency
- 2000 steps/s offered: no CPU saturated (engine 48% of a core, Postgres 67%): bound by per-step round trips and commit latency
- 3000 steps/s offered: no CPU saturated (engine 54% of a core, Postgres 85%): bound by per-step round trips and commit latency
- 4000 steps/s offered: no CPU saturated (engine 61% of a core, Postgres 117%): bound by per-step round trips and commit latency
- 6000 steps/s offered: no CPU saturated (engine 69% of a core, Postgres 126%): bound by per-step round trips and commit latency
- 8000 steps/s offered: no CPU saturated (engine 76% of a core, Postgres 136%): bound by per-step round trips and commit latency
- 10000 steps/s offered: no CPU saturated (engine 83% of a core, Postgres 145%): bound by per-step round trips and commit latency
- 12000 steps/s offered: no CPU saturated (engine 83% of a core, Postgres 137%): bound by per-step round trips and commit latency

Settings: durationMs=10000, warmupMs=2000, stepsPerRun=10, stepMs=0, workers=4, concurrency=64, repeats=3, dbPoolSize=10, drainTimeoutMs=30000, p99LimitMs=100.
Postgres: checkpoint_timeout=300, fsync=on, max_connections=500, max_wal_size=1024, server_version=18.7 (Debian 18.7-1.pgdg13+5), shared_buffers=16384, synchronous_commit=on, wal_level=replica.
