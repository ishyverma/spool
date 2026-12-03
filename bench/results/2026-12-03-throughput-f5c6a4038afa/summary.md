# throughput: 7914 steps/s sustained (p99 enqueue-to-start 306.3 ms); no load met p99 under 100 ms; next rate over capacity: backlog took 3280 ms to clear after the load stopped (allowed 1000 ms)

Commit `f5c6a4038afa`, 2026-12-03T10:59:41.840Z.
Apple M3, 8 cores, 8 GiB, darwin 27.2.0 arm64; Node v24.22.2; PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5) in Docker (8 CPUs).

M6 step 2 (group commit). Same setup as the baseline: laptop (D23), PostgreSQL 18 in Docker Desktop, default settings except max_connections=500. Ramp extended past 800 runs/s, which the default ramp ends at.

![throughput](chart.svg)

| runs/s | offered steps/s | achieved steps/s | start p50 | p95 | p99 | max | step ack p50 | p99 | engine CPU | workers CPU | Postgres CPU |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 100 | 99 | 139.8 ms | 252.4 ms | 262.5 ms | 262.5 ms | 5.0 ms | 19.2 ms | 17% | 6% | 10% |
| 25 | 250 | 249 | 143.5 ms | 259.2 ms | 264.3 ms | 266.8 ms | 5.4 ms | 19.2 ms | 25% | 10% | 16% |
| 50 | 500 | 490 | 141.9 ms | 246.8 ms | 258.1 ms | 261.5 ms | 6.1 ms | 16.9 ms | 30% | 12% | 18% |
| 100 | 1000 | 982 | 101.8 ms | 208.5 ms | 219.2 ms | 223.6 ms | 6.6 ms | 13.4 ms | 38% | 17% | 23% |
| 150 | 1500 | 1479 | 98.9 ms | 207.1 ms | 221.9 ms | 229.1 ms | 6.9 ms | 15.7 ms | 38% | 17% | 25% |
| 200 | 2000 | 1970 | 97.1 ms | 224.4 ms | 246.9 ms | 274.2 ms | 7.4 ms | 16.9 ms | 41% | 20% | 29% |
| 300 | 3000 | 2970 | 44.3 ms | 116.9 ms | 132.1 ms | 140.3 ms | 5.3 ms | 11.1 ms | 43% | 21% | 45% |
| 400 | 4000 | 3959 | 56.9 ms | 182.0 ms | 297.2 ms | 505.1 ms | 9.9 ms | 93.7 ms | 59% | 37% | 72% |
| 600 | 6000 | 5905 | 40.9 ms | 154.3 ms | 192.7 ms | 213.4 ms | 8.2 ms | 23.1 ms | 60% | 41% | 87% |
| 800 | 8000 | 7914 | 51.1 ms | 221.5 ms | 306.3 ms | 360.8 ms | 11.2 ms | 39.0 ms | 70% | 56% | 98% |
| 1000 | 10000 | 7533 | 282.7 ms | 2786.6 ms | 2890.4 ms | 2934.5 ms | 16.8 ms | 69.1 ms | 79% | 69% | 98% |

Latency is enqueue-to-start: from the trigger's commit to the first step's start, both on the database clock. Throughput is every recorded step over the time from the first trigger to the last step's finish. CPU is percent of one core over the load window. Each point is the median of 3 runs by throughput.

## What limits it

- 100 steps/s offered: no CPU saturated (engine 17% of a core, Postgres 10%): bound by per-step round trips and commit latency
- 250 steps/s offered: no CPU saturated (engine 25% of a core, Postgres 16%): bound by per-step round trips and commit latency
- 500 steps/s offered: no CPU saturated (engine 30% of a core, Postgres 18%): bound by per-step round trips and commit latency
- 1000 steps/s offered: no CPU saturated (engine 38% of a core, Postgres 23%): bound by per-step round trips and commit latency
- 1500 steps/s offered: no CPU saturated (engine 38% of a core, Postgres 25%): bound by per-step round trips and commit latency
- 2000 steps/s offered: no CPU saturated (engine 41% of a core, Postgres 29%): bound by per-step round trips and commit latency
- 3000 steps/s offered: no CPU saturated (engine 43% of a core, Postgres 45%): bound by per-step round trips and commit latency
- 4000 steps/s offered: no CPU saturated (engine 59% of a core, Postgres 72%): bound by per-step round trips and commit latency
- 6000 steps/s offered: no CPU saturated (engine 60% of a core, Postgres 87%): bound by per-step round trips and commit latency
- 8000 steps/s offered: no CPU saturated (engine 70% of a core, Postgres 98%): bound by per-step round trips and commit latency
- 10000 steps/s offered: no CPU saturated (engine 79% of a core, Postgres 98%): bound by per-step round trips and commit latency

Settings: durationMs=10000, warmupMs=2000, stepsPerRun=10, stepMs=0, workers=4, concurrency=64, repeats=3, dbPoolSize=10, drainTimeoutMs=30000, p99LimitMs=100.
Postgres: checkpoint_timeout=300, fsync=on, max_connections=500, max_wal_size=1024, server_version=18.7 (Debian 18.7-1.pgdg13+5), shared_buffers=16384, synchronous_commit=on, wal_level=replica.
