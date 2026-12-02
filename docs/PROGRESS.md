# Progress

## Done

- M0 step 1: pnpm workspace, strict TypeScript, ESLint, Prettier, Vitest, Makefile, CI workflow, validated engine config.
- M0 step 2: Compose with PostgreSQL 18, schema and migrations, lock-protected migration runner, Testcontainers integration tests, `make up`.
- M1 step 1: `claimTasks` (batched `SKIP LOCKED` claims with leases on the database clock) and `releaseExpiredLeases`; 32 concurrent claimers over 2,000 tasks and 8 concurrent reapers; plans in `docs/QUERY_PLANS.md`.
- M1 step 2: `RunService.TriggerRun` over ConnectRPC, Zod validation, typed errors, and a service that writes the idempotency key, run and task in one transaction. 100 concurrent triggers with one key create one run.
- Hardening: property-based, hostile-input, fuzz and chaos tests for everything above (`docs/TESTING.md`). Found and fixed: 8 kinds of client input answered as INTERNAL, JSON `null` rejected, and a driver that could crash or break transactions when a connection drops (D31).
- M1 step 3: runnable engine (`make dev`), validated config, API key, load shedding with 429 and `Retry-After`, graceful shutdown with a drain deadline; tested by spawning the built engine. Verified by hand with curl. `make up` broke in this step (drizzle-kit loaded the full engine config, which requires `SPOOL_API_KEY`) and was fixed with a test that runs the migrate command with only `DATABASE_URL`.
- Audit of M0 and M1 against the PRD: one port for HTTP/1.1, HTTP/2, gRPC and gRPC-Web (D41); outages reported as retryable UNAVAILABLE (D42); configurable, visible pool (D43); `make chaos`; `docs/FAQ.md`; casts and duplicated helpers removed from tests.

- M1 step 4: walking skeleton. Temporary unary `WorkerService.ClaimTasks` and `CompleteTask` (D18). Completion is fenced on owner, attempt and a live lease in one `DELETE ... RETURNING`, and moves the run to succeeded in the same transaction (D47); stale completions are rejected with `FAILED_PRECONDITION` and counted in `spool_fenced_completions_total`. Run status changes follow one table in `domain/run-status.ts`, which the store's UPDATE guard uses too. A test worker triggers, claims, runs a hardcoded step and completes over the real API, including plain HTTP/1.1 JSON. 16 completers racing per lease, and 16 workers with 1 ms zombie leases plus 4 reapers (with and without killed connections) finish every run exactly once by its newest attempt, checked by a database-side ledger. M1 is complete.

- M2 step 1: lease reaper loop. Every engine returns expired leases to the queue every `SPOOL_REAPER_INTERVAL_MS` (500 ms), up to 20 batches per sweep, and counts them in `spool_lease_expired_total` (D50). Outages are logged as warnings and retried on the next tick; other failures as errors. Proven against the built engine: a run whose worker dies is claimed by another worker (attempt 2) within lease + 1 s, the dead worker's late completion is rejected, and SIGTERM still exits 0. Four reapers releasing 400 leases at once release each exactly once; with connections killed every 5 ms, 400 leases arriving in waves are each released once.

## Next

- M2 step 2: step journal. A fenced `ReportStep` (temporary unary, like D18) that in one transaction checks the lease, inserts the step into `steps` with `ON CONFLICT (run_id, seq) DO NOTHING`, moves the run to `running`, and extends the lease. `ClaimTasks` returns each run's completed steps so a worker can replay. Proof: a replayed report of the same `seq` changes nothing and is acknowledged (so a retry after a lost reply succeeds); a stale report is rejected; a step name that differs from the journal at the same `seq` is rejected; concurrent reports of one step store one row. Not yet: the SDK, the stream, failed-step retries (M3).

## Not verified

- Claiming has not been measured for throughput; plans were taken at 20,000 tasks only.
- Recovery time is lease + reaper interval + the next claim; measured only in a test on a laptop (under 2 s with a 1 s lease), not benchmarked.
- A completion whose reply was lost and is retried gets `FAILED_PRECONDITION` even though the first attempt committed. Harmless for the skeleton; the M2 step journal makes step reports idempotent.
- `spool_fenced_completions_total` and `spool_lease_expired_total` are counted but not exposed: there is no `/metrics` endpoint until M8 (D48).
- Any API key holder can complete any task by presenting its owner and attempt (D14 single key).
- Postgres restarts are simulated by killing connections, not by restarting the server process.
- `make bench` does not exist yet (D44).
- The lease-expiry cap (D9) is designed but not enforced: nothing fails a task whose worker keeps crashing. A task whose worker keeps crashing is reclaimed forever. It arrives with retries (M3).

## Constraints

- One week from 2026-12-01 (deadline 2026-12-08), about 5 hours a day. Scope: M0–M5 (D22).
- Free services only; laptop benchmarks (D23).

## Open questions

- None.
