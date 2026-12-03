# fairness: small tenants: p50 66.4 ms, p99 360.4 ms enqueue-to-start behind a 150000-run backlog (every small run started); noisy tenant 3300 steps/s meanwhile

Commit `af88c5f6272e` (with uncommitted changes), 2026-12-03T19:00:54.192Z.
Apple M3, 8 cores, 8 GiB, darwin 27.2.0 arm64; Node v24.22.2; PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5).

M7 fairness with a full queue, BEFORE D102: the engine at af88c5f (claims take turns, admission sheds everyone when full), driven by the 5a38c75 harness, hence -dirty. One worker, so a 150,000-run backlog holds the default 100,000-task limit full. 1 engine, 64 slots per worker, 10 no-op steps per run. Laptop (8 GiB): PostgreSQL 18 in Docker Desktop capped at 1.5 GiB.

While 50 small tenants triggered 1 run/s each for 60 s, the noisy tenant queued 150000 runs as fast as the engine took them, in 106.1 s (34977 of its triggers shed and retried).

| Small tenants' runs | Accepted | Shed (429) | Never started | Start p50 | p95 | p99 | max |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 2038 | 2038 | 962 | 0 | 66.4 ms | 112.8 ms | 360.4 ms | 550.2 ms |

The noisy tenant recorded 3300 steps/s while the small tenants triggered, and had 101213 runs still queued or running when they stopped.

Enqueue-to-start is from the trigger's commit to the first step's start, both on the database clock.

Settings: durationMs=60000, warmupMs=2000, stepsPerRun=10, stepMs=0, workers=1, engines=1, concurrency=64, repeats=3, dbPoolSize=10, drainTimeoutMs=300000, backlogRuns=150000, smallTenants=50, smallRunsPerSec=1.
Postgres: checkpoint_timeout=300, fsync=on, max_connections=500, max_wal_size=1024, server_version=18.7 (Debian 18.7-1.pgdg13+5), shared_buffers=16384, synchronous_commit=on, wal_level=replica.
