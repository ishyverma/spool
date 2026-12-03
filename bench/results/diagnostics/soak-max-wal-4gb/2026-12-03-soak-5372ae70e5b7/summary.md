# soak: 4897 steps/s for 8 min, throughput drift 1.0%; did not keep up: triggers not accepted (shed 0, failed 0, dropped 40)

Commit `5372ae70e5b7`, 2026-12-03T14:23:02.770Z.
Apple M3, 8 cores, 8 GiB, darwin 27.2.0 arm64; Node v24.22.2; PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5) in Docker (8 CPUs).

Diagnostic: the M6 soak (7.5 minutes at 495 runs/s) with max_wal_size=4GB instead of the default 1GB, to test whether WAL-triggered checkpoints cause its latency tail. Otherwise as the soak: container capped at 1.5 GiB, max_connections=500.

![soak](chart.svg)

| runs/s | offered steps/s | achieved steps/s | start p50 | p95 | p99 | max | step ack p50 | p99 | engine CPU | workers CPU | Postgres CPU |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 495 | 4950 | 4897 | 6.8 ms | 1440.3 ms | 5411.6 ms | 6335.0 ms | 7.9 ms | 66.9 ms | 52% | 41% | 169% |

Latency is enqueue-to-start: from the trigger's commit to the first step's start, both on the database clock. Throughput is every recorded step over the time from the first trigger to the last step's finish. CPU is percent of one core over the load window. Each point is the median of 3 runs by throughput.

## What limits it

- 4950 steps/s offered: no CPU saturated (engine 52% of a core, Postgres 169%): bound by per-step round trips and commit latency

Settings: durationMs=450000, warmupMs=2000, stepsPerRun=10, stepMs=0, workers=4, engines=1, concurrency=64, repeats=3, dbPoolSize=10, drainTimeoutMs=60000, p99LimitMs=100, ratePerSec=495, sampleEveryMs=30000.
Postgres: checkpoint_timeout=300, fsync=on, max_connections=500, max_wal_size=4096, server_version=18.7 (Debian 18.7-1.pgdg13+5), shared_buffers=16384, synchronous_commit=on, wal_level=replica.

## Over time

Throughput from the first quarter of the run to the last: 1.0%.

| at | steps/s | tasks rows | tasks size | tasks dead tuples | steps size | runs size |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 30 s | 4816 | 34 | 5.9 MiB | 61407 | 24.9 MiB | 2.9 MiB |
| 60 s | 4949 | 120 | 12.9 MiB | 239794 | 49.8 MiB | 5.7 MiB |
| 90 s | 4946 | 41 | 18.9 MiB | 61575 | 74.8 MiB | 8.5 MiB |
| 120 s | 4958 | 39 | 18.9 MiB | 240202 | 100.0 MiB | 11.2 MiB |
| 150 s | 4958 | 40 | 19.1 MiB | 60645 | 125.1 MiB | 14.0 MiB |
| 180 s | 4962 | 118 | 19.7 MiB | 239348 | 149.8 MiB | 16.8 MiB |
| 210 s | 4925 | 40 | 20.1 MiB | 58705 | 174.5 MiB | 19.5 MiB |
| 240 s | 4960 | 84 | 20.1 MiB | 237327 | 199.3 MiB | 22.3 MiB |
| 270 s | 5043 | 39 | 20.5 MiB | 62509 | 223.8 MiB | 25.1 MiB |
| 300 s | 4842 | 32 | 21.7 MiB | 237267 | 249.0 MiB | 27.9 MiB |
| 330 s | 4964 | 29 | 22.0 MiB | 54482 | 273.9 MiB | 30.6 MiB |
| 360 s | 4959 | 70 | 22.0 MiB | 233136 | 298.9 MiB | 33.4 MiB |
| 390 s | 4957 | 184 | 22.4 MiB | 55796 | 323.0 MiB | 36.1 MiB |
| 420 s | 4936 | 50 | 22.4 MiB | 233729 | 348.5 MiB | 39.0 MiB |
