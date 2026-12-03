# throughput: 484 steps/s sustained (p99 enqueue-to-start 437.7 ms); no load met p99 under 100 ms; next rate over capacity: backlog took 2334 ms to clear after the load stopped (allowed 1000 ms)

Commit `96ab1969d8a3`, 2026-12-03T08:03:22.157Z.
Apple M3, 8 cores, 8 GiB, darwin 27.2.0 arm64; Node v24.22.2; PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5) in Docker (8 CPUs).

Laptop benchmark (D23): engine, 4 worker processes and the load generator on the host; PostgreSQL 18 in Docker Desktop with default settings except max_connections=500.

![throughput](chart.svg)

| runs/s | offered steps/s | achieved steps/s | start p50 |       p95 |       p99 |       max | step ack p50 |      p99 | engine CPU | workers CPU | Postgres CPU |
| -----: | --------------: | ---------------: | --------: | --------: | --------: | --------: | -----------: | -------: | ---------: | ----------: | -----------: |
|     10 |             100 |              100 |  140.4 ms |  247.3 ms |  261.3 ms |  261.3 ms |       9.4 ms |  25.3 ms |        21% |          8% |          10% |
|     25 |             250 |              247 |   69.8 ms |  191.2 ms |  212.4 ms |  257.7 ms |      11.3 ms | 100.6 ms |        27% |         13% |          12% |
|     50 |             500 |              484 |  181.4 ms |  370.7 ms |  437.7 ms |  457.7 ms |      71.1 ms | 371.8 ms |        34% |         17% |          28% |
|    100 |            1000 |              813 | 1087.1 ms | 1511.8 ms | 1601.8 ms | 1647.5 ms |     217.6 ms | 382.4 ms |        38% |         23% |          53% |

Latency is enqueue-to-start: from the trigger's commit to the first step's start, both on the database clock. Throughput is every recorded step over the time from the first trigger to the last step's finish. CPU is percent of one core over the load window. Each point is the median of 3 runs by throughput.

## What limits it

- 100 steps/s offered: no CPU saturated (engine 21% of a core, Postgres 10%): bound by per-step round trips and commit latency
- 250 steps/s offered: no CPU saturated (engine 27% of a core, Postgres 12%): bound by per-step round trips and commit latency
- 500 steps/s offered: no CPU saturated (engine 34% of a core, Postgres 28%): bound by per-step round trips and commit latency
- 1000 steps/s offered: no CPU saturated (engine 38% of a core, Postgres 53%): bound by per-step round trips and commit latency

Settings: durationMs=10000, warmupMs=2000, stepsPerRun=10, stepMs=0, workers=4, concurrency=64, repeats=3, dbPoolSize=10, drainTimeoutMs=30000, p99LimitMs=100.
Postgres: checkpoint_timeout=300, fsync=on, max_connections=500, max_wal_size=1024, server_version=18.7 (Debian 18.7-1.pgdg13+5), shared_buffers=16384, synchronous_commit=on, wal_level=replica.
