# soak: 4945 steps/s for 3 min, throughput drift 6.4%; did not keep up: triggers not accepted (shed 0, failed 6, dropped 0)

Commit `5372ae70e5b7`, 2026-12-03T15:34:31.227Z.
Apple M3, 8 cores, 8 GiB, darwin 27.2.0 arm64; Node v24.22.2; PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5).

![soak](chart.svg)

| runs/s | offered steps/s | achieved steps/s | start p50 | p95 | p99 | max | step ack p50 | p99 | engine CPU | workers CPU | Postgres CPU |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 495 | 4950 | 4945 | 17.6 ms | 2278.6 ms | 2918.1 ms | 3754.2 ms | 13.6 ms | 120.1 ms | 54% | 40% | – |

Latency is enqueue-to-start: from the trigger's commit to the first step's start, both on the database clock. Throughput is every recorded step over the time from the first trigger to the last step's finish. CPU is percent of one core over the load window. Each point is the median of 3 runs by throughput.

## What limits it

- 4950 steps/s offered: no CPU saturated (engine 54% of a core, Postgres CPU not measured): bound by per-step round trips and commit latency

Settings: durationMs=180000, warmupMs=2000, stepsPerRun=10, stepMs=0, workers=4, engines=1, concurrency=64, repeats=3, dbPoolSize=10, drainTimeoutMs=30000, p99LimitMs=100, ratePerSec=495, sampleEveryMs=30000.
Postgres: checkpoint_timeout=300, fsync=on, max_connections=500, max_wal_size=1024, server_version=18.7 (Debian 18.7-1.pgdg13+5), shared_buffers=16384, synchronous_commit=on, wal_level=replica.

## Over time

Throughput from the first quarter of the run to the last: 6.4%.

| at | steps/s | tasks rows | tasks size | tasks dead tuples | steps size | runs size |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 30 s | 4827 | 55 | 8.7 MiB | 163303 | 25.0 MiB | 2.9 MiB |
| 60 s | 4991 | 73 | 16.3 MiB | 342769 | 49.0 MiB | 5.8 MiB |
| 90 s | 4890 | 35 | 17.8 MiB | 162760 | 73.7 MiB | 8.6 MiB |
| 120 s | 4831 | 407 | 20.3 MiB | 337046 | 97.3 MiB | 12.0 MiB |
| 150 s | 5134 | 49 | 19.9 MiB | 159355 | 122.3 MiB | 14.5 MiB |
