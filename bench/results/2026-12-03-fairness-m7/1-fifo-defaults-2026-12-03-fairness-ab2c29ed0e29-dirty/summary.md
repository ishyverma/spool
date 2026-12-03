# fairness: small tenants: p50 55327.9 ms, p99 66868.8 ms enqueue-to-start behind a 100000-run backlog (every small run started); noisy tenant 6683 steps/s meanwhile

Commit `ab2c29ed0e29` (with uncommitted changes), 2026-12-03T18:57:59.831Z.
Apple M3, 8 cores, 8 GiB, darwin 27.2.0 arm64; Node v24.22.2; PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5).

M7 fairness BEFORE D101 and D102: the engine at ab2c29e (claims take the queue's oldest tasks; admission sheds everyone when full), driven by the 5a38c75 harness, hence -dirty. PRD defaults: 4 workers, a 100,000-run backlog. 1 engine, 64 slots per worker, 10 no-op steps per run. Laptop (8 GiB): PostgreSQL 18 in Docker Desktop capped at 1.5 GiB.

While 50 small tenants triggered 1 run/s each for 60 s, the noisy tenant queued 100000 runs as fast as the engine took them, in 45.6 s (0 of its triggers shed and retried).

| Small tenants' runs | Accepted | Shed (429) | Never started | Start p50 | p95 | p99 | max |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 3000 | 3000 | 0 | 0 | 55327.9 ms | 65798.3 ms | 66868.8 ms | 67061.6 ms |

The noisy tenant recorded 6683 steps/s while the small tenants triggered, and had 59910 runs still queued or running when they stopped.

Enqueue-to-start is from the trigger's commit to the first step's start, both on the database clock.

Settings: durationMs=60000, warmupMs=2000, stepsPerRun=10, stepMs=0, workers=4, engines=1, concurrency=64, repeats=3, dbPoolSize=10, drainTimeoutMs=300000, backlogRuns=100000, smallTenants=50, smallRunsPerSec=1.
Postgres: checkpoint_timeout=300, fsync=on, max_connections=500, max_wal_size=1024, server_version=18.7 (Debian 18.7-1.pgdg13+5), shared_buffers=16384, synchronous_commit=on, wal_level=replica.
