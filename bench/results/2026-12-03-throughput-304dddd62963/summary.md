# throughput: 1946 steps/s sustained (p99 enqueue-to-start 94.9 ms); 1946 steps/s with p99 under 100 ms; next rate over capacity: backlog took 5309 ms to clear after the load stopped (allowed 1000 ms)

Commit `304dddd62963`, 2026-12-03T10:25:17.056Z.
Apple M3, 8 cores, 8 GiB, darwin 27.2.0 arm64; Node v24.22.2; PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5) in Docker (8 CPUs).

M6 step 1 (stream concurrency). Same setup as the baseline: laptop (D23), PostgreSQL 18 in Docker Desktop, default settings except max_connections=500.

![throughput](chart.svg)

| runs/s | offered steps/s | achieved steps/s | start p50 | p95 | p99 | max | step ack p50 | p99 | engine CPU | workers CPU | Postgres CPU |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 100 | 98 | 134.4 ms | 251.1 ms | 261.5 ms | 261.5 ms | 3.9 ms | 12.3 ms | 14% | 4% | 7% |
| 25 | 250 | 245 | 131.9 ms | 244.8 ms | 259.3 ms | 260.0 ms | 4.9 ms | 16.6 ms | 23% | 8% | 14% |
| 50 | 500 | 493 | 75.2 ms | 187.4 ms | 199.8 ms | 204.1 ms | 5.0 ms | 10.8 ms | 30% | 11% | 22% |
| 100 | 1000 | 993 | 40.3 ms | 121.4 ms | 202.1 ms | 245.8 ms | 5.1 ms | 30.8 ms | 41% | 17% | 45% |
| 150 | 1500 | 1492 | 33.9 ms | 94.9 ms | 172.4 ms | 209.1 ms | 5.2 ms | 20.2 ms | 46% | 18% | 52% |
| 200 | 2000 | 1946 | 31.0 ms | 68.1 ms | 94.9 ms | 124.0 ms | 13.7 ms | 42.9 ms | 51% | 23% | 94% |
| 300 | 3000 | 1946 | 2979.4 ms | 4628.2 ms | 4913.7 ms | 5004.5 ms | 88.7 ms | 295.0 ms | 53% | 22% | 113% |

Latency is enqueue-to-start: from the trigger's commit to the first step's start, both on the database clock. Throughput is every recorded step over the time from the first trigger to the last step's finish. CPU is percent of one core over the load window. Each point is the median of 3 runs by throughput.

## What limits it

- 100 steps/s offered: no CPU saturated (engine 14% of a core, Postgres 7%): bound by per-step round trips and commit latency
- 250 steps/s offered: no CPU saturated (engine 23% of a core, Postgres 14%): bound by per-step round trips and commit latency
- 500 steps/s offered: no CPU saturated (engine 30% of a core, Postgres 22%): bound by per-step round trips and commit latency
- 1000 steps/s offered: no CPU saturated (engine 41% of a core, Postgres 45%): bound by per-step round trips and commit latency
- 1500 steps/s offered: no CPU saturated (engine 46% of a core, Postgres 52%): bound by per-step round trips and commit latency
- 2000 steps/s offered: no CPU saturated (engine 51% of a core, Postgres 94%): bound by per-step round trips and commit latency
- 3000 steps/s offered: no CPU saturated (engine 53% of a core, Postgres 113%): bound by per-step round trips and commit latency

Settings: durationMs=10000, warmupMs=2000, stepsPerRun=10, stepMs=0, workers=4, concurrency=64, repeats=3, dbPoolSize=10, drainTimeoutMs=30000, p99LimitMs=100.
Postgres: checkpoint_timeout=300, fsync=on, max_connections=500, max_wal_size=1024, server_version=18.7 (Debian 18.7-1.pgdg13+5), shared_buffers=16384, synchronous_commit=on, wal_level=replica.
