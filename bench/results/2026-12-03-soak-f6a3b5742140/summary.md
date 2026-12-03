# soak: 4949 steps/s for 8 min, throughput drift 6.5%; kept up throughout

Commit `f6a3b5742140`, 2026-12-03T15:23:06.523Z.
Apple M3, 8 cores, 8 GiB, darwin 27.2.0 arm64; Node v24.22.2; PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5) in Docker (8 CPUs).

M6 step 6 soak after D98 (notify after the commit) and D99 (heartbeats lock in id order): 7.5 minutes at 495 runs/s (50% of the 9,907 steps/s maximum), one engine, 4 workers, sampled every 30 s. Shorter and lighter than the PRD's 60 minutes at 70%, to fit this 8 GB laptop's memory. PostgreSQL 18 in Docker Desktop, container capped at 1.5 GiB, default settings except max_connections=500.

![soak](chart.svg)

| runs/s | offered steps/s | achieved steps/s | start p50 | p95 | p99 | max | step ack p50 | p99 | engine CPU | workers CPU | Postgres CPU |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 495 | 4950 | 4949 | 9.7 ms | 1077.9 ms | 4297.9 ms | 6005.3 ms | 9.7 ms | 61.7 ms | 53% | 41% | 202% |

Latency is enqueue-to-start: from the trigger's commit to the first step's start, both on the database clock. Throughput is every recorded step over the time from the first trigger to the last step's finish. CPU is percent of one core over the load window. Each point is the median of 3 runs by throughput.

## What limits it

- 4950 steps/s offered: no CPU saturated (engine 53% of a core, Postgres 202%): bound by per-step round trips and commit latency

Settings: durationMs=450000, warmupMs=2000, stepsPerRun=10, stepMs=0, workers=4, engines=1, concurrency=64, repeats=3, dbPoolSize=10, drainTimeoutMs=60000, p99LimitMs=100, ratePerSec=495, sampleEveryMs=30000.
Postgres: checkpoint_timeout=300, fsync=on, max_connections=500, max_wal_size=1024, server_version=18.7 (Debian 18.7-1.pgdg13+5), shared_buffers=16384, synchronous_commit=on, wal_level=replica.

## Over time

Throughput from the first quarter of the run to the last: 6.5%.

| at | steps/s | tasks rows | tasks size | tasks dead tuples | steps size | runs size |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 30 s | 4858 | 65 | 8.8 MiB | 175293 | 24.3 MiB | 2.9 MiB |
| 60 s | 4897 | 120 | 17.9 MiB | 351990 | 48.5 MiB | 5.8 MiB |
| 90 s | 4967 | 45 | 18.8 MiB | 175532 | 73.3 MiB | 8.5 MiB |
| 120 s | 4938 | 74 | 19.5 MiB | 353485 | 97.3 MiB | 11.3 MiB |
| 150 s | 4962 | 32 | 19.6 MiB | 174334 | 122.3 MiB | 14.0 MiB |
| 180 s | 4961 | 69 | 19.6 MiB | 353051 | 147.2 MiB | 16.8 MiB |
| 210 s | 4965 | 68 | 19.6 MiB | 173683 | 171.8 MiB | 19.5 MiB |
| 240 s | 4956 | 76 | 19.6 MiB | 352324 | 195.8 MiB | 22.3 MiB |
| 270 s | 4959 | 32 | 19.6 MiB | 174247 | 220.8 MiB | 25.1 MiB |
| 300 s | 4963 | 126 | 19.8 MiB | 353026 | 245.0 MiB | 27.9 MiB |
| 330 s | 4007 | 3100 | 20.9 MiB | 134187 | 264.4 MiB | 30.5 MiB |
| 360 s | 5927 | 45 | 21.7 MiB | 347982 | 293.5 MiB | 33.7 MiB |
| 390 s | 4910 | 51 | 20.4 MiB | 167810 | 317.9 MiB | 36.3 MiB |
| 420 s | 4846 | 189 | 20.8 MiB | 342698 | 341.8 MiB | 39.1 MiB |
