# agent-realistic: peak 11867 runs running at once (target 10000), enqueue-to-start p50 3928.6 ms, p99 7703.9 ms; between steps p50 52.3 ms, p99 5765.9 ms; 0 runs unfinished, 339 triggers not accepted

Commit `033ac79b8031`, 2026-12-04T08:05:41.053Z.
Apple M3, 8 cores, 8 GiB, darwin 27.2.0 arm64; Node v24.22.2; PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5) in Docker (8 CPUs).

8 GiB laptop, everything on one machine

![agent-realistic](chart.svg)

| runs/s | offered steps/s | achieved steps/s | start p50 | p95 | p99 | max | step ack p50 | p99 | engine CPU | workers CPU | Postgres CPU |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 384.6 | 3846.2 | 2159 | 3928.6 ms | 6683.6 ms | 7703.9 ms | 8344.4 ms | 52.3 ms | 5765.9 ms | 50% | 73% | 115% |

Latency is enqueue-to-start: from the trigger's commit to the first step's start, both on the database clock. Throughput is every recorded step over the time from the first trigger to the last step's finish. CPU is percent of one core over the load window. The point ran once.

## What limits it

- the steps' own work (a 26.0 s mean run): the rate is sized to it, so steps/s follow the offered load, not Spool's capacity, and read below it because they include the climb to the target and the drain (44.9 s). No CPU saturated (engine 50% of a core, workers 73%, Postgres 115%).

Settings: durationMs=60000, warmupMs=30000, stepsPerRun=10, stepMs=200, workers=12, engines=1, concurrency=1000, repeats=1, dbPoolSize=10, drainTimeoutMs=150000, p99LimitMs=100, targetRunning=10000, stepMinMs=200, stepMaxMs=5000, ratePerSec=384.61538461538464.
Postgres: checkpoint_timeout=300, fsync=on, max_connections=100, max_wal_size=1024, server_version=18.7 (Debian 18.7-1.pgdg13+5), shared_buffers=16384, synchronous_commit=on, wal_level=replica.
