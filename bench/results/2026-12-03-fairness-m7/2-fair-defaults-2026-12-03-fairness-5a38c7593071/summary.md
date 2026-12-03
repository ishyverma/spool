# fairness: small tenants: p50 68.1 ms, p99 494.2 ms enqueue-to-start behind a 100000-run backlog (every small run started); noisy tenant 5814 steps/s meanwhile

Commit `5a38c7593071`, 2026-12-03T18:59:04.176Z.
Apple M3, 8 cores, 8 GiB, darwin 27.2.0 arm64; Node v24.22.2; PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5).

M7 fairness after D101 (claims take turns across tenants) and D102 (a full queue sheds only the tenants holding it). PRD defaults: 4 workers, a 100,000-run backlog. 1 engine, 64 slots per worker, 10 no-op steps per run. Laptop (8 GiB): PostgreSQL 18 in Docker Desktop capped at 1.5 GiB.

While 50 small tenants triggered 1 run/s each for 60 s, the noisy tenant queued 100000 runs as fast as the engine took them, in 48.2 s (0 of its triggers shed and retried).

| Small tenants' runs | Accepted | Shed (429) | Never started | Start p50 | p95 | p99 | max |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 3000 | 3000 | 0 | 0 | 68.1 ms | 171.7 ms | 494.2 ms | 824.9 ms |

The noisy tenant recorded 5814 steps/s while the small tenants triggered, and had 65296 runs still queued or running when they stopped.

Enqueue-to-start is from the trigger's commit to the first step's start, both on the database clock.

Settings: durationMs=60000, warmupMs=2000, stepsPerRun=10, stepMs=0, workers=4, engines=1, concurrency=64, repeats=3, dbPoolSize=10, drainTimeoutMs=300000, backlogRuns=100000, smallTenants=50, smallRunsPerSec=1.
Postgres: checkpoint_timeout=300, fsync=on, max_connections=500, max_wal_size=1024, server_version=18.7 (Debian 18.7-1.pgdg13+5), shared_buffers=16384, synchronous_commit=on, wal_level=replica.
