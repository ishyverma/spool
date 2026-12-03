# fairness: small tenants: p50 15.8 ms, p99 195.4 ms enqueue-to-start behind a 100000-run backlog (every small run started); noisy tenant 11288 steps/s meanwhile

Commit `af88c5f6272e`, 2026-12-03T18:35:24.726Z.
Apple M3, 8 cores, 8 GiB, darwin 27.2.0 arm64; Node v24.22.2; PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5).

M7 step 1 fairness, fair claims (D101), default engine settings: 1 engine, 4 workers x 64 slots, 10 no-op steps per run. Laptop: PostgreSQL 18 in Docker Desktop capped at 1.5 GiB.

The noisy tenant queued 100000 runs in 52.1 s (0 triggers shed and retried). Then 50 small tenants triggered 1 run/s each for 60 s.

| Small tenants' runs | Accepted | Shed (429) | Never started | Start p50 | p95 | p99 | max |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 3000 | 3000 | 0 | 0 | 15.8 ms | 66.5 ms | 195.4 ms | 483.9 ms |

The noisy tenant recorded 11288 steps/s while the small tenants triggered, and had 11546 runs still queued or running when they stopped.

Enqueue-to-start is from the trigger's commit to the first step's start, both on the database clock.

Settings: durationMs=60000, warmupMs=2000, stepsPerRun=10, stepMs=0, workers=4, engines=1, concurrency=64, repeats=3, dbPoolSize=10, drainTimeoutMs=300000, backlogRuns=100000, smallTenants=50, smallRunsPerSec=1.
Postgres: checkpoint_timeout=300, fsync=on, max_connections=500, max_wal_size=1024, server_version=18.7 (Debian 18.7-1.pgdg13+5), shared_buffers=16384, synchronous_commit=on, wal_level=replica.
