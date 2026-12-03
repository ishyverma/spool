# soak: 4938 steps/s for 8 min, throughput drift 1.2%; kept up throughout

Commit `d5676e129799`, 2026-12-03T14:59:36.004Z.
Apple M3, 8 cores, 8 GiB, darwin 27.2.0 arm64; Node v24.22.2; PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5) in Docker (8 CPUs).

M6 step 6 soak after D98 (notify after the commit): 7.5 minutes at 495 runs/s (50% of the 9,907 steps/s maximum), one engine, 4 workers, sampled every 30 s. Shorter and lighter than the PRD's 60 minutes at 70%, to fit this 8 GB laptop's memory. PostgreSQL 18 in Docker Desktop, container capped at 1.5 GiB, default settings except max_connections=500.

![soak](chart.svg)

| runs/s | offered steps/s | achieved steps/s | start p50 | p95 | p99 | max | step ack p50 | p99 | engine CPU | workers CPU | Postgres CPU |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 495 | 4950 | 4938 | 8.6 ms | 338.3 ms | 1325.7 ms | 2933.6 ms | 8.8 ms | 53.9 ms | 53% | 41% | 193% |

Latency is enqueue-to-start: from the trigger's commit to the first step's start, both on the database clock. Throughput is every recorded step over the time from the first trigger to the last step's finish. CPU is percent of one core over the load window. Each point is the median of 3 runs by throughput.

## What limits it

- 4950 steps/s offered: no CPU saturated (engine 53% of a core, Postgres 193%): bound by per-step round trips and commit latency

Settings: durationMs=450000, warmupMs=2000, stepsPerRun=10, stepMs=0, workers=4, engines=1, concurrency=64, repeats=3, dbPoolSize=10, drainTimeoutMs=60000, p99LimitMs=100, ratePerSec=495, sampleEveryMs=30000.
Postgres: checkpoint_timeout=300, fsync=on, max_connections=500, max_wal_size=1024, server_version=18.7 (Debian 18.7-1.pgdg13+5), shared_buffers=16384, synchronous_commit=on, wal_level=replica.

## Over time

Throughput from the first quarter of the run to the last: 1.2%.

| at | steps/s | tasks rows | tasks size | tasks dead tuples | steps size | runs size |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 30 s | 4810 | 45 | 7.3 MiB | 143252 | 24.9 MiB | 2.9 MiB |
| 60 s | 4863 | 456 | 14.8 MiB | 318610 | 48.3 MiB | 5.7 MiB |
| 90 s | 5032 | 44 | 16.8 MiB | 138667 | 73.7 MiB | 8.5 MiB |
| 120 s | 4962 | 77 | 17.2 MiB | 317469 | 97.9 MiB | 11.3 MiB |
| 150 s | 4961 | 41 | 18.1 MiB | 138155 | 122.6 MiB | 14.0 MiB |
| 180 s | 4913 | 122 | 19.6 MiB | 315251 | 147.4 MiB | 17.0 MiB |
| 210 s | 5010 | 42 | 21.2 MiB | 136097 | 172.1 MiB | 19.6 MiB |
| 240 s | 4902 | 61 | 21.2 MiB | 312325 | 196.1 MiB | 22.5 MiB |
| 270 s | 4965 | 102 | 21.2 MiB | 134667 | 220.2 MiB | 25.2 MiB |
| 300 s | 5062 | 53 | 21.2 MiB | 317139 | 244.4 MiB | 28.1 MiB |
| 330 s | 4823 | 166 | 21.3 MiB | 129443 | 268.7 MiB | 30.8 MiB |
| 360 s | 4970 | 37 | 21.3 MiB | 308416 | 293.3 MiB | 33.6 MiB |
| 390 s | 4957 | 35 | 22.0 MiB | 130745 | 318.0 MiB | 36.5 MiB |
| 420 s | 4949 | 34 | 22.0 MiB | 308984 | 343.3 MiB | 39.3 MiB |
