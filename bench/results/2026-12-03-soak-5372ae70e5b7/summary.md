# soak: 4949 steps/s for 8 min, throughput drift 0.9%; did not keep up: triggers not accepted (shed 0, failed 0, dropped 38)

Commit `5372ae70e5b7`, 2026-12-03T14:14:34.194Z.
Apple M3, 8 cores, 8 GiB, darwin 27.2.0 arm64; Node v24.22.2; PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5) in Docker (8 CPUs).

M6 step 6 soak: 7.5 minutes at 495 runs/s (50% of the 9,907 steps/s maximum), one engine, 4 workers, sampled every 30 s. Shorter and lighter than the PRD's 60 minutes at 70%: a 30-minute run at 70% was stopped when this 8 GB laptop ran low on memory. PostgreSQL 18 in Docker Desktop, container capped at 1.5 GiB, default settings except max_connections=500.

![soak](chart.svg)

| runs/s | offered steps/s | achieved steps/s | start p50 | p95 | p99 | max | step ack p50 | p99 | engine CPU | workers CPU | Postgres CPU |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 495 | 4950 | 4949 | 6.7 ms | 39.5 ms | 702.6 ms | 1404.7 ms | 7.5 ms | 35.1 ms | 52% | 41% | 156% |

Latency is enqueue-to-start: from the trigger's commit to the first step's start, both on the database clock. Throughput is every recorded step over the time from the first trigger to the last step's finish. CPU is percent of one core over the load window. Each point is the median of 3 runs by throughput.

## What limits it

- 4950 steps/s offered: no CPU saturated (engine 52% of a core, Postgres 156%): bound by per-step round trips and commit latency

Settings: durationMs=450000, warmupMs=2000, stepsPerRun=10, stepMs=0, workers=4, engines=1, concurrency=64, repeats=3, dbPoolSize=10, drainTimeoutMs=60000, p99LimitMs=100, ratePerSec=495, sampleEveryMs=30000.
Postgres: checkpoint_timeout=300, fsync=on, max_connections=500, max_wal_size=1024, server_version=18.7 (Debian 18.7-1.pgdg13+5), shared_buffers=16384, synchronous_commit=on, wal_level=replica.

## Over time

Throughput from the first quarter of the run to the last: 0.9%.

| at | steps/s | tasks rows | tasks size | tasks dead tuples | steps size | runs size |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 30 s | 4901 | 35 | 7.8 MiB | 146527 | 25.2 MiB | 2.9 MiB |
| 60 s | 4868 | 30 | 15.0 MiB | 322211 | 50.4 MiB | 5.7 MiB |
| 90 s | 4951 | 33 | 16.9 MiB | 139399 | 75.2 MiB | 8.5 MiB |
| 120 s | 4959 | 38 | 17.0 MiB | 318142 | 100.1 MiB | 11.3 MiB |
| 150 s | 4951 | 47 | 17.4 MiB | 139692 | 125.4 MiB | 14.0 MiB |
| 180 s | 4965 | 34 | 17.4 MiB | 318554 | 150.4 MiB | 16.8 MiB |
| 210 s | 4937 | 49 | 18.4 MiB | 138361 | 175.1 MiB | 19.6 MiB |
| 240 s | 4886 | 216 | 19.8 MiB | 314445 | 199.2 MiB | 22.5 MiB |
| 270 s | 5069 | 28 | 19.5 MiB | 137631 | 224.2 MiB | 25.2 MiB |
| 300 s | 4954 | 35 | 19.5 MiB | 316081 | 249.3 MiB | 28.0 MiB |
| 330 s | 4932 | 35 | 20.7 MiB | 131317 | 274.3 MiB | 30.7 MiB |
| 360 s | 4964 | 65 | 20.7 MiB | 310121 | 298.5 MiB | 33.6 MiB |
| 390 s | 4934 | 39 | 19.8 MiB | 135122 | 323.3 MiB | 36.2 MiB |
| 420 s | 4959 | 32 | 19.8 MiB | 313723 | 348.4 MiB | 39.0 MiB |
