# soak: 4946 steps/s for 3 min, throughput drift 3.5%; kept up throughout

Commit `5372ae70e5b7`, 2026-12-03T15:40:38.697Z.
Apple M3, 8 cores, 8 GiB, darwin 27.2.0 arm64; Node v24.22.2; PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5).

![soak](chart.svg)

| runs/s | offered steps/s | achieved steps/s | start p50 | p95 | p99 | max | step ack p50 | p99 | engine CPU | workers CPU | Postgres CPU |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 495 | 4950 | 4946 | 6.5 ms | 16.5 ms | 156.0 ms | 641.2 ms | 7.1 ms | 32.0 ms | 54% | 41% | – |

Latency is enqueue-to-start: from the trigger's commit to the first step's start, both on the database clock. Throughput is every recorded step over the time from the first trigger to the last step's finish. CPU is percent of one core over the load window. Each point is the median of 3 runs by throughput.

## What limits it

- 4950 steps/s offered: no CPU saturated (engine 54% of a core, Postgres CPU not measured): bound by per-step round trips and commit latency

Settings: durationMs=180000, warmupMs=2000, stepsPerRun=10, stepMs=0, workers=4, engines=1, concurrency=64, repeats=3, dbPoolSize=10, drainTimeoutMs=30000, p99LimitMs=100, ratePerSec=495, sampleEveryMs=30000.
Postgres: checkpoint_timeout=300, fsync=on, max_connections=500, max_wal_size=1024, server_version=18.7 (Debian 18.7-1.pgdg13+5), shared_buffers=16384, synchronous_commit=on, wal_level=replica.

## Over time

Throughput from the first quarter of the run to the last: 3.5%.

| at | steps/s | tasks rows | tasks size | tasks dead tuples | steps size | runs size |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 30 s | 4786 | 190 | 6.9 MiB | 119875 | 24.4 MiB | 2.9 MiB |
| 60 s | 4951 | 34 | 14.5 MiB | 298456 | 49.8 MiB | 5.7 MiB |
| 90 s | 4961 | 33 | 16.8 MiB | 119894 | 75.0 MiB | 8.5 MiB |
| 120 s | 4963 | 43 | 18.2 MiB | 298715 | 99.9 MiB | 11.3 MiB |
| 150 s | 4954 | 37 | 19.8 MiB | 114928 | 125.0 MiB | 14.0 MiB |
